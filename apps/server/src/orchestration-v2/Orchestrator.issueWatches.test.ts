import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { JIRA_ISSUE_TRACKER_KIND, type IssueWatchState } from "@t3tools/contracts/jira";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Watching an issue opens no provider session"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-issue-watches" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const site = "acme.atlassian.net";
const projectId = ProjectId.make("project:thread-issue-watches");
let commandCount = 0;
const nextCommandId = (label: string) => CommandId.make(`${label}:${++commandCount}`);

const issueKey = (key: string, tracker = JIRA_ISSUE_TRACKER_KIND, host = site) => ({
  tracker: IssueTrackerKind.make(tracker),
  host,
  scope: key.split("-")[0] ?? key,
  key,
});

const createThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: nextCommandId("create"),
      threadId,
      projectId,
      title: "Started",
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const link = (threadId: ThreadId, key: ReturnType<typeof issueKey>) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.link",
      commandId: nextCommandId("link"),
      threadId,
      ...key,
      projectId,
      url: `https://${key.host}/browse/${key.key}`,
      displayKey: key.key,
      title: key.key,
      source: "agent",
    }),
  );

const unlink = (threadId: ThreadId, key: ReturnType<typeof issueKey>) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.unlink",
      commandId: nextCommandId("unlink"),
      threadId,
      ...key,
    }),
  );

const watch = (threadId: ThreadId, key: string, watching: boolean) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.watch",
      commandId: nextCommandId("watch"),
      threadId,
      ...issueKey(key),
      watching,
    }),
  );

const linkAndWatch = (threadId: ThreadId, key: string) =>
  link(threadId, issueKey(key)).pipe(Effect.andThen(watch(threadId, key, true)));

const readThread = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThread(threadId),
  );

const recordWatch = (
  threadId: ThreadId,
  key: string,
  startedAt: string,
  next: IssueWatchState | null,
  wakeText?: string,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const commandId = nextCommandId("watch-sync");
    yield* orchestrator.dispatch({
      type: "thread.issue-watch.sync",
      commandId,
      threadId,
      ...issueKey(key),
      startedAt,
      watch: next,
      ...(wakeText === undefined
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:${commandId}`),
              text: wakeText,
              notification: {
                source: { kind: "monitor" as const },
                outcome: "updated" as const,
                summary: `${key}: new comments`,
              },
            },
          }),
    });
  });

/** The watch's state, without the key it shares with the link. */
const watchOf = (threadId: ThreadId, key: string) =>
  Effect.map(readThread(threadId), (thread) => {
    const found = thread.issueWatches?.find((entry) => entry.key === key);
    if (found === undefined) return undefined;
    const { tracker: _tracker, host: _host, scope: _scope, key: _key, ...state } = found;
    return state;
  });

const messagesOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator
      .getThreadRecords(threadId, ["messages"])
      .pipe(Effect.map((records) => records.messages)),
  );

it.effect("a watch records progress and stops, keeping the link", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:issue-watch");
    yield* createThread(threadId);
    yield* TestClock.adjust("1 second");
    yield* linkAndWatch(threadId, "ABC-10");
    const started = yield* watchOf(threadId, "ABC-10");
    if (started === undefined) return assert.fail("the watch did not start");
    assert.deepStrictEqual(started, {
      startedAt: started.startedAt,
      updatedThrough: null,
      statusCategory: null,
      assigneeAccountId: null,
      commentsThrough: started.startedAt,
      wakes: 0,
    });
    const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(threadId);
    assert.deepStrictEqual(shell?.pendingBackgroundTasks, [
      {
        taskId: `jira-issue-watch:${site}/ABC-10`,
        description: "Watching Jira issue ABC-10",
        kind: "monitor",
        awaited: true,
      },
    ]);
    assert.deepStrictEqual(shell?.issueWatches, (yield* readThread(threadId)).issueWatches);

    // Watching again keeps the running watch.
    yield* watch(threadId, "ABC-10", true);
    assert.deepStrictEqual(yield* watchOf(threadId, "ABC-10"), started);

    const before = yield* readThread(threadId);
    yield* TestClock.adjust("1 second");
    const recorded = {
      ...started,
      updatedThrough: "2026-10-14T10:00:00.000Z",
      statusCategory: "todo" as const,
      assigneeAccountId: "account-ada",
    };
    yield* recordWatch(threadId, "ABC-10", started.startedAt, recorded);
    assert.deepStrictEqual(yield* watchOf(threadId, "ABC-10"), recorded);
    // Recorded progress is bookkeeping, not thread activity.
    assert.deepStrictEqual((yield* readThread(threadId)).updatedAt, before.updatedAt);

    yield* watch(threadId, "ABC-10", false);
    assert.isUndefined(yield* watchOf(threadId, "ABC-10"));
    assert.deepStrictEqual(
      (yield* readThread(threadId)).issues?.map((entry) => entry.key),
      ["ABC-10"],
    );

    // A read from before the stop neither wakes the agent nor brings the watch back.
    const late = yield* recordWatch(
      threadId,
      "ABC-10",
      started.startedAt,
      { ...recorded, wakes: 1 },
      "Update",
    ).pipe(Effect.flip);
    assert.equal(late._tag, "OrchestratorDispatchError");
    assert.isUndefined(yield* watchOf(threadId, "ABC-10"));
    assert.deepStrictEqual(yield* messagesOf(threadId), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a watch on an issue the thread does not link or that is not Jira", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:issue-watch-refused");
    yield* createThread(threadId);
    const unlinked = yield* watch(threadId, "ABC-11", true).pipe(Effect.flip);
    assert.equal(unlinked._tag, "OrchestratorDispatchError");

    const github = issueKey("7", "github", "github.com");
    yield* link(threadId, github);
    const notJira = yield* Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "thread.issue.watch",
        commandId: nextCommandId("watch"),
        threadId,
        ...github,
        watching: true,
      }),
    ).pipe(Effect.flip);
    assert.equal(notJira._tag, "OrchestratorDispatchError");

    // Unlinking ends the watch; an unlinked issue is watched only by linking it again.
    yield* linkAndWatch(threadId, "ABC-11");
    yield* unlink(threadId, issueKey("ABC-11"));
    assert.isUndefined(yield* watchOf(threadId, "ABC-11"));
    const again = yield* watch(threadId, "ABC-11", true).pipe(Effect.flip);
    assert.equal(again._tag, "OrchestratorDispatchError");
    assert.deepStrictEqual((yield* readThread(threadId)).issueWatches ?? [], []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake queues a message for the agent with the watch it recorded", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:issue-watch-wake");
    yield* createThread(threadId);
    yield* linkAndWatch(threadId, "ABC-12");
    const started = yield* watchOf(threadId, "ABC-12");
    if (started === undefined) return assert.fail("the watch did not start");

    // A read for a watch that was restarted since is refused.
    const stale = yield* recordWatch(
      threadId,
      "ABC-12",
      "2026-01-01T00:00:00.000Z",
      started,
      "x",
    ).pipe(Effect.flip);
    assert.equal(stale._tag, "OrchestratorDispatchError");

    const next = { ...started, wakes: 1, commentsThrough: "2026-10-14T10:04:00.000Z" };
    yield* recordWatch(threadId, "ABC-12", started.startedAt, next, "Update on Jira issue ABC-12");
    assert.deepStrictEqual(yield* watchOf(threadId, "ABC-12"), next);
    const messages = yield* messagesOf(threadId);
    assert.deepStrictEqual(
      messages.map((message) => [message.text, message.createdBy, message.notification?.summary]),
      [["Update on Jira issue ABC-12", "agent", "ABC-12: new comments"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["archive", "settle", "stop"] as const)(
  "%s ends the thread's issue watches",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:issue-watch-${action}`);
      yield* createThread(threadId);
      yield* linkAndWatch(threadId, "ABC-13");
      yield* linkAndWatch(threadId, "ABC-14");
      const started = yield* watchOf(threadId, "ABC-13");
      if (started === undefined) return assert.fail("the watch did not start");

      yield* orchestrator.dispatch(
        action === "archive"
          ? { type: "thread.archive", commandId: nextCommandId(action), threadId }
          : action === "settle"
            ? { type: "thread.settle", commandId: nextCommandId(action), threadId }
            : { type: "thread.stop", commandId: nextCommandId(action), threadId },
      );
      const thread = yield* readThread(threadId);
      assert.deepStrictEqual(thread.issueWatches, []);
      assert.deepStrictEqual(
        thread.issues?.map((entry) => entry.key),
        ["ABC-13", "ABC-14"],
      );
      const late = yield* recordWatch(threadId, "ABC-13", started.startedAt, started, "x").pipe(
        Effect.flip,
      );
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.deepStrictEqual(yield* messagesOf(threadId), []);

      // A settled or archived thread takes no new watch; Stop only ends the running ones.
      if (action === "stop") return;
      const restart = yield* watch(threadId, "ABC-13", true).pipe(Effect.flip);
      assert.equal(restart._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layerTest)),
);
