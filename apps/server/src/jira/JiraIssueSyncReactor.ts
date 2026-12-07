import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type JiraIssueSummary,
  IssueWatchState,
  type ThreadIssueWatch,
} from "@t3tools/contracts/jira";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as TriggerSources from "../triggers/TriggerSources.ts";
import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraService from "./JiraService.ts";
import { browseUrl } from "./issueMapping.ts";
import { evaluateJiraWatch, jiraWatchLostMessage, jiraWatchMessage } from "./jiraWatch.ts";
import { listActiveThreadJiraLinks } from "./localLinks.ts";

const SYNC_INTERVAL = Duration.minutes(2);
/** A site that keeps failing is retried after 1, 2, 4, 8, then every 16 intervals. */
const MAX_BACKOFF_INTERVALS = 16;

type LinkRow = Effect.Success<ReturnType<typeof listActiveThreadJiraLinks>>[number];

const watchesEqual = Schema.toEquivalence(IssueWatchState);

/**
 * Reads every Jira issue linked to an active thread, once per site every two minutes, for the
 * Jira triggers and for watches. A watched issue whose `updated` moved has its newest comments
 * read, once per issue however many threads watch it, and each watch records what it saw and
 * wakes its agent on a change. A watched issue the reader no longer sees ends its watches, and
 * so does a watch on a site with no identity, which is never read. Everything is read as the
 * site's service identity. Without Jira configured, one pass at start ends any watches left.
 */
export class JiraIssueSyncReactor extends Context.Service<
  JiraIssueSyncReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** One sweep over every link; resolves once it has run. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/jira/JiraIssueSyncReactor") {}

const make = Effect.gen(function* () {
  const identities = yield* JiraIdentities.JiraIdentities;
  const jira = yield* JiraService.JiraService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const triggerSources = yield* Effect.serviceOption(TriggerSources.TriggerSources);
  const configuredSites = new Set(identities.list.map((identity) => identity.site));

  const failures = new Map<string, { readonly count: number; readonly retryAtMs: number }>();

  /**
   * Records what a watch saw, waking the agent when `wake` is set. The orchestrator applies it
   * only while the same watch is on, so a stop or restart that lands during the read wins.
   */
  const recordWatch = (
    row: LinkRow,
    watch: ThreadIssueWatch,
    next: IssueWatchState | null,
    wake?: { readonly text: string; readonly notification: OrchestrationV2Notification },
  ) =>
    Effect.gen(function* () {
      const uuid = yield* random.uuidV4();
      yield* orchestrator.dispatch({
        type: "thread.issue-watch.sync",
        commandId: CommandId.make(`server:jira-watch:${row.threadId}:${uuid}`),
        threadId: row.threadId,
        tracker: watch.tracker,
        host: watch.host,
        scope: watch.scope,
        key: watch.key,
        startedAt: watch.startedAt,
        watch: next,
        ...(wake === undefined
          ? {}
          : { wake: { ...wake, messageId: MessageId.make(`message:jira-watch:${uuid}`) } }),
      });
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Jira issue watch update skipped", {
            threadId: row.threadId,
            key: row.key,
            cause: Cause.pretty(cause),
          }),
      ),
    );

  const syncWatches = Effect.fn("JiraIssueSyncReactor.syncWatches")(function* (
    site: string,
    rows: ReadonlyArray<LinkRow>,
    byKey: ReadonlyMap<string, JiraIssueSummary>,
  ) {
    const comments = new Map<
      string,
      Effect.Success<ReturnType<JiraService.JiraService["Service"]["watchComments"]>> | null
    >();
    for (const row of rows) {
      const watch = row.watch;
      if (watch === null) continue;
      const issue = byKey.get(row.key);
      if (issue === undefined) {
        yield* recordWatch(
          row,
          watch,
          null,
          jiraWatchLostMessage({ key: row.key, url: browseUrl(site, row.key) }),
        );
        continue;
      }
      // A status or assignee change and a new comment all move `updated`.
      if (
        watch.updatedThrough !== null &&
        issue.updated !== null &&
        Date.parse(issue.updated) <= Date.parse(watch.updatedThrough)
      ) {
        continue;
      }
      if (!comments.has(row.key)) {
        comments.set(
          row.key,
          yield* jira.watchComments(site, row.key).pipe(
            Effect.catchTags({
              JiraError: (error) =>
                Effect.logWarning("Jira issue watch read failed", {
                  site,
                  key: row.key,
                  reason: error.reason,
                }).pipe(Effect.as(null)),
            }),
          ),
        );
      }
      // An unread issue is read again on the next sweep.
      const read = comments.get(row.key);
      if (read == null) continue;
      const report = evaluateJiraWatch(watch, { issue, ...read });
      if (report.changes.length === 0) {
        if (!watchesEqual(report.next, watch)) yield* recordWatch(row, watch, report.next);
        continue;
      }
      yield* recordWatch(
        row,
        watch,
        report.exhausted ? null : report.next,
        jiraWatchMessage({ key: row.key, summary: issue.summary, url: issue.url, report }),
      );
    }
  });

  const syncSite = Effect.fn("JiraIssueSyncReactor.syncSite")(function* (
    site: string,
    rows: ReadonlyArray<LinkRow>,
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const failure = failures.get(site);
    if (failure !== undefined && failure.retryAtMs > nowMs) return;
    const issues = yield* jira.issuesByKeys(site, [...new Set(rows.map((row) => row.key))]).pipe(
      Effect.catchTags({
        JiraError: (error) => {
          const count = (failure?.count ?? 0) + 1;
          const intervals = Math.min(2 ** (count - 1), MAX_BACKOFF_INTERVALS);
          failures.set(site, {
            count,
            retryAtMs: nowMs + intervals * Duration.toMillis(SYNC_INTERVAL),
          });
          return Effect.logWarning("Jira issue sync failed", {
            site,
            reason: error.reason,
            failures: count,
          }).pipe(Effect.as(null));
        },
      }),
    );
    if (issues === null) return;
    failures.delete(site);
    if (Option.isSome(triggerSources)) {
      yield* triggerSources.value.observeJiraIssues(site, issues).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Jira trigger observation failed", {
              site,
              cause: Cause.pretty(cause),
            }),
        ),
      );
    }
    const byKey = new Map(issues.map((issue) => [issue.key, issue]));
    yield* syncWatches(site, rows, byKey);
  });

  const run = Effect.fn("JiraIssueSyncReactor.run")(function* () {
    const rows = yield* listActiveThreadJiraLinks().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    // Nothing reads a site without an identity, so its watches would keep the thread working.
    yield* Effect.forEach(
      rows,
      (row) =>
        row.watch !== null && !configuredSites.has(row.site)
          ? recordWatch(row, row.watch, null)
          : Effect.void,
      { discard: true },
    );
    const bySite = Map.groupBy(
      rows.filter((row) => configuredSites.has(row.site)),
      (row) => row.site,
    );
    // A site with no links left starts over without a backoff once one is linked again.
    for (const site of failures.keys()) if (!bySite.has(site)) failures.delete(site);
    const now = yield* DateTime.now;
    yield* Effect.forEach(bySite, ([site, siteRows]) => syncSite(site, siteRows, now), {
      concurrency: 4,
      discard: true,
    });
  });

  const worker = yield* makeDrainableWorker((_: void) =>
    run().pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Jira issue sync sweep failed", { cause: Cause.pretty(cause) }),
      ),
    ),
  );

  const sweep: JiraIssueSyncReactor["Service"]["sweep"] = worker
    .enqueue(undefined)
    .pipe(Effect.andThen(worker.drain));

  const start: JiraIssueSyncReactor["Service"]["start"] = Effect.fn("JiraIssueSyncReactor.start")(
    function* () {
      // Configuration is fixed for the process, so one pass ends what an earlier one left.
      if (!identities.configured) return yield* forkParked(sweep);
      yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SYNC_INTERVAL)), Effect.asVoid));
    },
  );

  return JiraIssueSyncReactor.of({ start, sweep });
});

export const layer = Layer.effect(JiraIssueSyncReactor, make);
