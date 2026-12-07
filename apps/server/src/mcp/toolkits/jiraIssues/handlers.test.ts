import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { JiraIssueSummary, ThreadIssueWatch } from "@t3tools/contracts/jira";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ServerCommand as OrchestrationCommand } from "@t3tools/contracts/orchestrationV2";
import {
  IssueTrackerKind,
  IssueUnavailableError,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import type * as Tool from "effect/ai/Tool";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as JiraIdentities from "../../../jira/JiraIdentities.ts";
import * as JiraProposals from "../../../jira/JiraProposals.ts";
import { jiraConfig, OTHER_SITE, SITE } from "../../../jira/JiraLinks.testkit.ts";
import * as JiraService from "../../../jira/JiraService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as JiraIssuesHandlers from "./handlers.ts";
import { JiraIssuesToolkit } from "./tools.ts";
import * as IssueService from "../../../issue/IssueService.ts";

const THREAD_ID = ThreadId.make("thread-1");

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
};

const testRandom = SecureRandom.make((size) => new Uint8Array(size).fill(7));

const issue = (key: string, summary: string): JiraIssueSummary => ({
  site: SITE,
  key,
  url: `https://${SITE}/browse/${key}`,
  labels: [],
  summary,
  status: "In Progress",
  statusCategory: "in-progress",
  issueType: "Story",
  parentKey: null,
  priority: null,
  assignee: null,
  updated: null,
});

interface HarnessOptions {
  readonly links?: ReadonlyArray<ThreadIssueLink>;
  readonly issuesByKeys?: JiraService.JiraService["Service"]["issuesByKeys"];
  /** The tracker the thread's project is bound to; none by default. */
  readonly projectTracker?: {
    readonly tracker: string;
    readonly host: string;
    readonly scope: string;
  };
  readonly subagent?: boolean;
}

const jiraLink = (key: string, site = SITE): ThreadIssueLink => ({
  tracker: IssueTrackerKind.make("jira"),
  host: site,
  scope: key.split("-")[0]!,
  key,
  projectId: ProjectId.make("project-1"),
  url: `https://${site}/browse/${key}`,
  displayKey: key,
  title: key,
  source: "manual",
  linkedAt: "2026-10-01T00:00:00.000Z",
});

const WATCH = {
  startedAt: "2026-10-01T00:00:00.000Z",
  updatedThrough: null,
  statusCategory: null,
  assigneeAccountId: null,
  commentsThrough: "2026-10-01T00:00:00.000Z",
  wakes: 0,
};

/** What the orchestrator does with a link or watch command, enough for the tool to read back. */
const apply = (
  thread: {
    readonly issues: ReadonlyArray<ThreadIssueLink>;
    readonly issueWatches: ReadonlyArray<ThreadIssueWatch>;
  },
  command: OrchestrationCommand,
) => {
  if (command.type === "thread.issue.link") {
    const { type: _type, commandId: _commandId, threadId: _threadId, ...link } = command;
    return { ...thread, issues: [...thread.issues, { ...link, linkedAt: WATCH.startedAt }] };
  }
  if (command.type !== "thread.issue.watch") return thread;
  const { tracker, host, scope, key } = command;
  const others = thread.issueWatches.filter((watch) => watch.key !== key || watch.host !== host);
  return {
    ...thread,
    issueWatches: command.watching ? [...others, { tracker, host, scope, key, ...WATCH }] : others,
  };
};

const makeHarness = Effect.fn("makeJiraIssuesToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const proposed = yield* Ref.make<
    ReadonlyArray<Parameters<JiraProposals.JiraProposals["Service"]["propose"]>[0]>
  >([]);
  const thread = {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: null,
      ...(options.subagent
        ? {
            lineage: {
              rootThreadId: ThreadId.make("thread-root"),
              parentThreadId: ThreadId.make("thread-root"),
              relationshipToParent: "subagent" as const,
            },
          }
        : {}),
    }),
    issues: options.links ?? [],
    issueWatches: [] as ReadonlyArray<ThreadIssueWatch>,
  };
  let current = thread;
  const layerDependencies = Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) => Effect.sync(() => (id === THREAD_ID ? current : null)),
      dispatch: (command) =>
        Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              current = { ...current, ...apply(current, command) };
            }),
          ),
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
    }),
    Layer.mock(JiraService.JiraService)({
      issuesByKeys: options.issuesByKeys ?? (() => Effect.succeed([])),
    }),
    Layer.succeed(JiraIdentities.JiraIdentities, JiraIdentities.make(jiraConfig)),
    Layer.mock(IssueService.IssueService)({
      projectScope: (projectId) =>
        options.projectTracker === undefined
          ? Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }))
          : Effect.succeed({
              projectId,
              ...options.projectTracker,
              tracker: IssueTrackerKind.make(options.projectTracker.tracker),
            }),
    }),
    Layer.mock(JiraProposals.JiraProposals)({
      propose: (input) =>
        Ref.update(proposed, (recorded) => [...recorded, input]).pipe(
          Effect.as({
            proposalId: TurnItemId.make("turn-item:jira-proposal:1"),
            status: "applied" as const,
            result: {
              issues: [{ site: SITE, key: "ABC-1", url: `https://${SITE}/browse/ABC-1` }],
              addedLabels: ["needs-info"],
            },
            error: null,
          }),
        ),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testRandom),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* JiraIssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(JiraIssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof JiraIssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      // Failure mode is "error", so a delivered result is always the success shape.
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof JiraIssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerDependencies),
    );
  return { commands, proposed, call };
});

describe("Jira issue toolkit handlers", () => {
  it.effect("watches as the agent, linking the issue on the reader's site when needed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        issuesByKeys: (site, keys) =>
          Effect.succeed(site === SITE && keys.includes("ABC-1") ? [issue("ABC-1", "Login")] : []),
      });
      expect(yield* harness.call("watch_issue", { key: "abc-1" })).toEqual({
        site: SITE,
        key: "ABC-1",
        watching: true,
        wasWatching: false,
      });
      // Watching again changes nothing the agent can see.
      expect(yield* harness.call("watch_issue", { key: "ABC-1" })).toMatchObject({
        watching: true,
        wasWatching: true,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.issue.link",
          tracker: "jira",
          host: SITE,
          scope: "ABC",
          key: "ABC-1",
          url: `https://${SITE}/browse/ABC-1`,
          title: "Login",
          source: "agent",
        },
        { type: "thread.issue.watch", host: SITE, key: "ABC-1", watching: true, source: "agent" },
      ]);
    }),
  );

  it.effect("watches and unwatches the issue a URL names, on any site T3 Code reads", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ links: [jiraLink("ABC-2", OTHER_SITE)] });
      const url = `https://${OTHER_SITE}/browse/ABC-2`;
      expect(yield* harness.call("watch_issue", { url })).toMatchObject({
        site: OTHER_SITE,
        watching: true,
      });
      expect(yield* harness.call("unwatch_issue", { url })).toEqual({
        site: OTHER_SITE,
        key: "ABC-2",
        watching: false,
        wasWatching: true,
      });
      // Unwatching what is not watched sends nothing.
      expect(yield* harness.call("unwatch_issue", { url })).toMatchObject({
        watching: false,
        wasWatching: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.issue.watch", host: OTHER_SITE, watching: true },
        { type: "thread.issue.watch", host: OTHER_SITE, watching: false },
      ]);
    }),
  );

  it.effect("refuses a subagent, and an issue on another tracker naming the neutral tool", () =>
    Effect.gen(function* () {
      const subagent = yield* makeHarness({ subagent: true });
      expect(yield* subagent.call("watch_issue", { key: "ABC-3" }).pipe(Effect.flip)).toMatchObject(
        { _tag: "JiraIssueWatchFromSubagentError" },
      );

      const linear = yield* makeHarness({
        projectTracker: { tracker: "linear", host: "linear.app", scope: "ENG" },
      });
      for (const input of [
        { url: "https://github.com/acme/app/issues/12" },
        { key: "12" },
        { key: "ENG-4" },
      ]) {
        const error = yield* linear.call("watch_issue", input).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "JiraIssueTargetNotJiraError" });
        expect(error.message).toContain("link_issue");
      }
      const comment = yield* linear
        .call("propose_issue_comment", { key: "ENG-4", body: "Done." })
        .pipe(Effect.flip);
      expect(comment.message).toContain("comment_on_issue");

      const elsewhere = yield* makeHarness({
        projectTracker: { tracker: "jira", host: "gamma.atlassian.net", scope: "ABC" },
      });
      expect(
        yield* elsewhere.call("watch_issue", { key: "ABC-3" }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "JiraIssueWatchUnavailableError", site: "gamma.atlassian.net" });
      for (const harness of [subagent, linear, elsewhere]) {
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* Ref.get(harness.proposed)).toEqual([]);
      }
    }),
  );

  it.effect("proposes on the site of the project's Jira tracker and reports the labels added", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projectTracker: { tracker: "jira", host: OTHER_SITE, scope: "ABC" },
      });
      const result = yield* harness.call("propose_issue_labels", {
        key: "ABC-1",
        labels: ["triage", "needs-info"],
        clientRequestId: "label-1",
      });
      expect(result).toEqual({
        proposalId: "turn-item:jira-proposal:1",
        status: "applied",
        issues: [{ site: SITE, key: "ABC-1", url: `https://${SITE}/browse/ABC-1` }],
        addedLabels: ["needs-info"],
      });
      expect(yield* Ref.get(harness.proposed)).toEqual([
        {
          threadId: THREAD_ID,
          providerInstanceId: ProviderInstanceId.make("codex"),
          request: {
            kind: "labels",
            site: OTHER_SITE,
            key: "ABC-1",
            labels: ["triage", "needs-info"],
          },
          clientRequestId: "label-1",
          timeoutMs: undefined,
        },
      ]);
    }),
  );
});
