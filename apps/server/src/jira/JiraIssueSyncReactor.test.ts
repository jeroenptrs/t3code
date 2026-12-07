import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  JiraError,
  type JiraIssueSummary,
  type JiraStatusCategory,
  type JiraComment,
} from "@t3tools/contracts/jira";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraIssueSyncReactor from "./JiraIssueSyncReactor.ts";
import {
  OTHER_SITE,
  SITE,
  archiveThread,
  createThread,
  jiraCommandIds,
  jiraConfig,
  layerOrchestration,
  linkIssue,
  threadLinks,
  unlinkIssue,
  threadWatches,
  watchIssue as startWatch,
} from "./JiraLinks.testkit.ts";
import * as JiraService from "./JiraService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";

interface FakeIssue {
  readonly summary: string;
  readonly statusCategory: JiraStatusCategory;
  readonly updated?: string;
}

const toSummary = (site: string, key: string, issue: FakeIssue): JiraIssueSummary => ({
  site,
  key,
  url: `https://${site}/browse/${key}`,
  labels: [],
  summary: issue.summary,
  status: issue.statusCategory,
  statusCategory: issue.statusCategory,
  issueType: null,
  parentKey: null,
  priority: null,
  assignee: null,
  updated: issue.updated ?? null,
});

/** A Jira that answers from `issues` by site and key, recording every batched read. */
const makeJira = () => {
  const issues = new Map<string, FakeIssue>();
  const failingSites = new Set<string>();
  const calls: Array<{ readonly site: string; readonly keys: ReadonlyArray<string> }> = [];
  const comments = new Map<string, ReadonlyArray<JiraComment>>();
  const commentReads: Array<string> = [];
  const layer = Layer.mock(JiraService.JiraService)({
    watchComments: (site, key) =>
      Effect.sync(() => {
        commentReads.push(`${site}/${key}`);
        return {
          comments: comments.get(`${site}/${key}`) ?? [],
          ownAccountIds: new Set(["acc-bot"]),
          ownCommentIds: new Set<string>(),
        };
      }),
    issuesByKeys: (site, keys) =>
      Effect.suspend(() => {
        calls.push({ site, keys: keys.toSorted() });
        if (failingSites.has(site)) {
          return Effect.fail(new JiraError({ reason: "unavailable", message: "Jira is down." }));
        }
        return Effect.succeed(
          keys.flatMap((key) => {
            const issue = issues.get(`${site}/${key}`);
            return issue === undefined ? [] : [toSummary(site, key, issue)];
          }),
        );
      }),
  });
  return { issues, failingSites, calls, comments, commentReads, layer };
};

/** `configured: false` runs the reactor as if Jira were not configured. */
const layerTest = (jira: ReturnType<typeof makeJira>, options = { configured: true }) =>
  JiraIssueSyncReactor.layer.pipe(
    Layer.provide(jira.layer),
    Layer.provide(
      Layer.succeed(
        JiraIdentities.JiraIdentities,
        JiraIdentities.make(options.configured ? jiraConfig : undefined),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(layerOrchestration("jira-issue-sync")),
  );

const callsSince = (jira: ReturnType<typeof makeJira>, from: number) =>
  jira.calls.slice(from).toSorted((left, right) => left.site.localeCompare(right.site));

it.effect("reads each configured site once per sweep over active threads' links", () => {
  const jira = makeJira();
  jira.issues.set(`${SITE}/ABC-1`, { summary: "Ship it", statusCategory: "in-progress" });
  jira.issues.set(`${OTHER_SITE}/XYZ-1`, { summary: "Elsewhere", statusCategory: "todo" });
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const one = ThreadId.make("thread:one");
    const two = ThreadId.make("thread:two");
    const other = ThreadId.make("thread:other");
    const archived = ThreadId.make("thread:archived");
    const unlinked = ThreadId.make("thread:unlinked");
    yield* createThread(one);
    yield* linkIssue(one, "ABC-1", "manual");
    yield* createThread(two);
    yield* linkIssue(two, "ABC-1", "agent");
    // Jira does not show ABC-2 to the reader.
    yield* linkIssue(two, "ABC-2", "manual");
    yield* createThread(other);
    yield* linkIssue(other, "XYZ-1", "manual", OTHER_SITE);
    // No identity is configured for this site, so it is never read.
    yield* linkIssue(other, "QQ-1", "manual", "gamma.atlassian.net");
    yield* createThread(archived);
    yield* linkIssue(archived, "ABC-3", "manual");
    yield* archiveThread(archived);
    yield* createThread(unlinked);
    yield* linkIssue(unlinked, "ABC-4", "manual");
    yield* unlinkIssue(unlinked, "ABC-4");

    yield* reactor.sweep;
    assert.deepStrictEqual(callsSince(jira, 0), [
      { site: SITE, keys: ["ABC-1", "ABC-2"] },
      { site: OTHER_SITE, keys: ["XYZ-1"] },
    ]);
    // Reading changes nothing on the thread: a link keeps the title it was made with.
    assert.deepStrictEqual(
      (yield* threadLinks(one)).map((link) => [link.key, link.title]),
      [["ABC-1", "ABC-1"]],
    );

    yield* reactor.sweep;
    assert.lengthOf(jira.calls, 4);
  }).pipe(Effect.provide(layerTest(jira)));
});

it.effect("backs off a failing site without holding up the others", () => {
  const jira = makeJira();
  jira.issues.set(`${SITE}/ABC-1`, { summary: "Ship it", statusCategory: "todo" });
  jira.issues.set(`${OTHER_SITE}/XYZ-1`, { summary: "Elsewhere", statusCategory: "todo" });
  jira.failingSites.add(SITE);
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const one = ThreadId.make("thread:one");
    yield* createThread(one);
    yield* linkIssue(one, "ABC-1", "manual");
    yield* linkIssue(one, "XYZ-1", "manual", OTHER_SITE);
    const siteReads = (site: string) => jira.calls.filter((call) => call.site === site).length;

    yield* reactor.sweep;
    assert.strictEqual(siteReads(SITE), 1);
    assert.strictEqual(siteReads(OTHER_SITE), 1);

    // The first failure waits one interval, the second two.
    yield* reactor.sweep;
    assert.strictEqual(siteReads(SITE), 1);
    assert.strictEqual(siteReads(OTHER_SITE), 2);
    yield* TestClock.adjust("2 minutes");
    yield* reactor.sweep;
    assert.strictEqual(siteReads(SITE), 2);

    jira.failingSites.delete(SITE);
    yield* TestClock.adjust("2 minutes");
    yield* reactor.sweep;
    assert.strictEqual(siteReads(SITE), 2);
    yield* TestClock.adjust("2 minutes");
    yield* reactor.sweep;
    assert.strictEqual(siteReads(SITE), 3);
  }).pipe(Effect.provide(layerTest(jira)));
});

/** Links the issue and starts the agent's watch on it, as `watch_issue` does. */
const watchIssue = (threadId: ThreadId, key: string, site = SITE) =>
  linkIssue(threadId, key, "agent", site).pipe(
    Effect.andThen(startWatch(threadId, key, true, site)),
  );

const watchOf = (threadId: ThreadId, key: string) =>
  Effect.map(threadWatches(threadId), (watches) => watches.find((watch) => watch.key === key));

const wakes = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator
      .getThreadRecords(threadId, ["messages"])
      .pipe(
        Effect.map((records) =>
          records.messages.map((message) => message.notification?.summary ?? null),
        ),
      ),
  );

const comment = (id: string, created: string, accountId: string): JiraComment => ({
  id,
  author: { accountId, displayName: accountId, avatarUrl: null },
  body: `Comment ${id}`,
  created,
  updated: null,
});

it.effect("reads a watched issue's comments only when it changed, once for every watcher", () => {
  const jira = makeJira();
  const at = (minute: number) => `2026-10-14T10:0${minute}:00.000Z`;
  jira.issues.set(`${SITE}/ABC-1`, {
    summary: "Ship it",
    statusCategory: "in-progress",
    updated: at(1),
  });
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const one = ThreadId.make("thread:watch-one");
    const two = ThreadId.make("thread:watch-two");
    for (const threadId of [one, two]) {
      yield* createThread(threadId);
      yield* watchIssue(threadId, "ABC-1");
    }

    // The first read takes the issue as it is, without waking anyone.
    yield* reactor.sweep;
    assert.deepStrictEqual(jira.commentReads, [`${SITE}/ABC-1`]);
    assert.equal((yield* watchOf(one, "ABC-1"))?.updatedThrough, at(1));
    assert.equal((yield* watchOf(two, "ABC-1"))?.updatedThrough, at(1));
    assert.lengthOf(yield* jiraCommandIds("server:jira-watch:"), 2);

    // Nothing moved: no comment read and nothing recorded.
    yield* reactor.sweep;
    assert.lengthOf(jira.commentReads, 1);
    assert.lengthOf(yield* jiraCommandIds("server:jira-watch:"), 2);

    // Someone comments; the reader's own comment never wakes.
    jira.issues.set(`${SITE}/ABC-1`, {
      summary: "Ship it",
      statusCategory: "in-progress",
      updated: at(3),
    });
    jira.comments.set(`${SITE}/ABC-1`, [
      comment("2", at(3), "acc-bot"),
      comment("1", at(2), "acc-ada"),
    ]);
    yield* reactor.sweep;
    assert.lengthOf(jira.commentReads, 2);
    assert.deepStrictEqual(yield* wakes(one), ["ABC-1: new comments"]);
    assert.deepStrictEqual(yield* wakes(two), ["ABC-1: new comments"]);
    const recorded = yield* watchOf(one, "ABC-1");
    assert.deepStrictEqual(
      [recorded?.updatedThrough, recorded?.commentsThrough, recorded?.wakes],
      [at(3), at(3), 1],
    );
  }).pipe(Effect.provide(layerTest(jira)));
});

it.effect("ends a watch on an issue the reader can no longer see, and tells the agent", () => {
  const jira = makeJira();
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const threadId = ThreadId.make("thread:watch-lost");
    yield* createThread(threadId);
    yield* watchIssue(threadId, "ABC-9");
    yield* reactor.sweep;
    assert.isUndefined(yield* watchOf(threadId, "ABC-9"));
    assert.deepStrictEqual(yield* wakes(threadId), ["ABC-9: stopped watching, cannot see it"]);
    assert.deepStrictEqual(jira.commentReads, []);
  }).pipe(Effect.provide(layerTest(jira)));
});

it.effect("ends a watch on a site with no identity without waking the agent", () => {
  const jira = makeJira();
  jira.issues.set(`${SITE}/ABC-1`, { summary: "Ship it", statusCategory: "todo" });
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const threadId = ThreadId.make("thread:watch-unread-site");
    yield* createThread(threadId);
    yield* watchIssue(threadId, "QQ-1", "gamma.atlassian.net");
    yield* watchIssue(threadId, "ABC-1");
    yield* reactor.sweep;
    assert.isUndefined(yield* watchOf(threadId, "QQ-1"));
    // The link stays, and a watch on a site that is read keeps going.
    assert.deepStrictEqual(
      (yield* threadLinks(threadId)).map((link) => link.key),
      ["QQ-1", "ABC-1"],
    );
    assert.isDefined(yield* watchOf(threadId, "ABC-1"));
    assert.deepStrictEqual(yield* wakes(threadId), []);
    assert.isFalse(jira.calls.some((call) => call.site === "gamma.atlassian.net"));
  }).pipe(Effect.provide(layerTest(jira)));
});

it.effect("ends every watch once Jira is no longer configured", () => {
  const jira = makeJira();
  return Effect.gen(function* () {
    const reactor = yield* JiraIssueSyncReactor.JiraIssueSyncReactor;
    const threadId = ThreadId.make("thread:watch-unconfigured");
    yield* createThread(threadId);
    yield* watchIssue(threadId, "ABC-1");
    yield* reactor.sweep;
    assert.isUndefined(yield* watchOf(threadId, "ABC-1"));
    assert.deepStrictEqual(yield* wakes(threadId), []);
    assert.deepStrictEqual(jira.calls, []);
  }).pipe(Effect.provide(layerTest(jira, { configured: false })));
});
