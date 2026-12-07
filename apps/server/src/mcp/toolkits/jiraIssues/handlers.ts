import { CommandId, type ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, threadIssueKeysEqual } from "@t3tools/contracts/issue";
import {
  JIRA_ISSUE_KEY_PATTERN,
  JIRA_ISSUE_TRACKER_KIND,
  jiraProjectKeyOf,
  parseJiraIssueUrl,
} from "@t3tools/contracts/jira";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as JiraIdentities from "../../../jira/JiraIdentities.ts";
import * as JiraProposals from "../../../jira/JiraProposals.ts";
import * as JiraService from "../../../jira/JiraService.ts";
import { browseUrl } from "../../../jira/issueMapping.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  JiraIssuesToolkit,
  JiraIssueWatchFailedError,
  JiraIssueWatchFromSubagentError,
  JiraIssueWatchUnavailableError,
  JiraThreadNotFoundError,
  JiraThreadRequiredError,
  type JiraProposalToolResult,
  JiraIssueTargetIncompleteError,
  JiraIssueTargetNotJiraError,
} from "./tools.ts";
import * as IssueService from "../../../issue/IssueService.ts";

interface JiraTargetInput {
  readonly url?: string | undefined;
  readonly key?: string | undefined;
  readonly projectId?: ProjectId | undefined;
}

/** What each tool tells an agent to use for an issue on another tracker. */
const NEUTRAL_INSTEAD = {
  watch_issue: "Other trackers' issues cannot be watched; link it with link_issue instead.",
  unwatch_issue: "Other trackers' issues are never watched.",
  propose_issue_comment: "Call comment_on_issue for an issue on another tracker.",
  propose_issue_state: "Call set_issue_state for an issue on another tracker.",
  propose_issue_labels:
    "Read and change labels on another tracker with read_issue and its own tools.",
} as const;

/** What a propose tool reports from the proposal's outcome. */
const proposalResult = (outcome: JiraProposals.JiraProposalOutcome): JiraProposalToolResult => ({
  proposalId: outcome.proposalId,
  status: outcome.status,
  ...(outcome.result === null || outcome.result.issues.length === 0
    ? {}
    : { issues: outcome.result.issues }),
  ...(outcome.result?.addedLabels === undefined ? {} : { addedLabels: outcome.result.addedLabels }),
  ...(outcome.error === null ? {} : { error: outcome.error }),
});

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const proposals = yield* JiraProposals.JiraProposals;
  const jira = yield* JiraService.JiraService;
  const issues = yield* IssueService.IssueService;
  const identities = yield* JiraIdentities.JiraIdentities;
  const random = yield* SecureRandom.SecureRandom;
  const readerSite = identities.list.find((identity) => identity.reader)?.site ?? null;
  const readSites = new Set(identities.list.map((identity) => identity.site));

  const commandId = (tag: string, threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:${tag}:${threadId}:${uuid}`)),
    );

  const requireThread = Effect.fn("JiraIssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new JiraThreadRequiredError();
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new JiraIssueWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new JiraThreadNotFoundError({ threadId });
    }
    return thread;
  });

  /**
   * The Jira issue a neutral target names. A URL must be an issue page on a site T3 Code reads.
   * A key is read on the site of the project's Jira tracker, or on the reader's site when the
   * project has none; a key in the scope of the project's other tracker is not a Jira issue.
   */
  const resolveTarget = Effect.fn("JiraIssuesToolkit.resolveTarget")(function* (
    tool: keyof typeof NEUTRAL_INSTEAD,
    input: JiraTargetInput,
    callerProjectId: ProjectId | undefined,
  ) {
    const notJira = new JiraIssueTargetNotJiraError({ tool, instead: NEUTRAL_INSTEAD[tool] });
    if (input.url !== undefined) {
      const url = URL.parse(input.url);
      if (url === null) return yield* notJira;
      for (const site of readSites) {
        const parsed = parseJiraIssueUrl(url, site);
        if (parsed !== null) return { site, key: parsed.key };
      }
      return yield* notJira;
    }
    if (input.key === undefined) return yield* new JiraIssueTargetIncompleteError();
    const key = input.key.toUpperCase();
    if (!JIRA_ISSUE_KEY_PATTERN.test(key)) return yield* notJira;
    const projectId = input.projectId ?? callerProjectId;
    const scope =
      projectId === undefined
        ? null
        : yield* issues.projectScope(projectId, { key }).pipe(Effect.orElseSucceed(() => null));
    if (scope?.tracker === JIRA_ISSUE_TRACKER_KIND) return { site: scope.host, key };
    if (scope !== null && scope.scope.toUpperCase() === jiraProjectKeyOf(key)) {
      return yield* notJira;
    }
    if (readerSite === null) return yield* notJira;
    return { site: readerSite, key };
  });

  const neutralKey = (site: string, key: string) => ({
    tracker: IssueTrackerKind.make(JIRA_ISSUE_TRACKER_KIND),
    host: site,
    scope: jiraProjectKeyOf(key),
    key,
  });

  /**
   * A propose tool: records the card in the calling thread's live run and waits for the user.
   * Nothing here can approve one; only a signed-in user deciding it from a client does.
   */
  const proposes = <
    P extends {
      readonly timeoutMs?: number | undefined;
      readonly clientRequestId?: string | undefined;
    },
  >(
    tool: string,
    request: (
      params: P,
      caller: { readonly projectId: ProjectId | undefined },
    ) => Effect.Effect<
      JiraProposals.JiraProposalRequest,
      JiraIssueTargetIncompleteError | JiraIssueTargetNotJiraError
    >,
  ) =>
    McpToolAccess.actsAsCaller((params: P) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, tool);
        const shell = yield* engine
          .getThreadShell(caller.thread.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const outcome = yield* proposals.propose({
          threadId: caller.thread.threadId,
          providerInstanceId: caller.thread.providerInstanceId,
          request: yield* request(params, { projectId: shell?.projectId }),
          clientRequestId: params.clientRequestId,
          timeoutMs: params.timeoutMs,
        });
        return proposalResult(outcome);
      }),
    );

  /**
   * Starts or stops a watch. Starting links the issue as the agent when the thread does not link
   * it, and the result is the state the thread holds after.
   */
  const setWatching = Effect.fn("JiraIssuesToolkit.setWatching")(function* (
    input: JiraTargetInput & { readonly threadId?: ThreadId | undefined },
    watching: boolean,
  ) {
    const thread = yield* requireThread(input.threadId);
    const target = yield* resolveTarget(
      watching ? "watch_issue" : "unwatch_issue",
      input,
      thread.projectId,
    );
    const key = neutralKey(target.site, target.key);
    const wasWatching =
      thread.issueWatches?.some((watch) => threadIssueKeysEqual(watch, key)) === true;
    const result = { site: target.site, key: target.key };
    if (watching === wasWatching) return { ...result, watching, wasWatching };
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new JiraIssueWatchFromSubagentError();
    }
    // The sweep reads only sites with an identity, so a watch anywhere else would never wake.
    if (watching && !readSites.has(target.site)) {
      return yield* new JiraIssueWatchUnavailableError({ site: target.site });
    }
    const failed = <E>(cause: Cause.Cause<E>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(new JiraIssueWatchFailedError({ cause }));
    if (watching && !thread.issues?.some((link) => threadIssueKeysEqual(link, key))) {
      const read = yield* jira
        .issuesByKeys(target.site, [target.key])
        .pipe(Effect.orElseSucceed(() => []));
      yield* engine
        .dispatch({
          type: "thread.issue.link",
          commandId: yield* commandId("mcp-jira-link", thread.id),
          threadId: thread.id,
          ...key,
          projectId: thread.projectId,
          url: browseUrl(target.site, target.key),
          displayKey: target.key,
          title: read.find((issue) => issue.key === target.key)?.summary.trim() || target.key,
          source: "agent",
        })
        .pipe(Effect.catchCause(failed));
    }
    yield* engine
      .dispatch({
        type: "thread.issue.watch",
        commandId: yield* commandId("mcp-jira-watch", thread.id),
        threadId: thread.id,
        ...key,
        watching,
        ...(watching ? { source: "agent" as const } : {}),
      })
      .pipe(Effect.catchCause(failed));
    const after = yield* requireThread(thread.id);
    return {
      ...result,
      watching: after.issueWatches?.some((watch) => threadIssueKeysEqual(watch, key)) === true,
      wasWatching,
    };
  });

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

  return {
    watch_issue: writesThread((input) => setWatching(input, true)),
    unwatch_issue: writesThread((input) => setWatching(input, false)),
    propose_issues: proposes("propose_issues", (input) =>
      Effect.succeed({ kind: "create-issues" as const, site: input.site, issues: input.issues }),
    ),
    propose_issue_comment: proposes("propose_issue_comment", (input, caller) =>
      resolveTarget("propose_issue_comment", input, caller.projectId).pipe(
        Effect.map((target) => ({ kind: "comment" as const, ...target, body: input.body })),
      ),
    ),
    propose_issue_state: proposes("propose_issue_state", (input, caller) =>
      resolveTarget("propose_issue_state", input, caller.projectId).pipe(
        Effect.map((target) => ({
          kind: "transition" as const,
          ...target,
          transition: input.transition,
          comment: input.comment,
        })),
      ),
    ),
    propose_issue_labels: proposes("propose_issue_labels", (input, caller) =>
      resolveTarget("propose_issue_labels", input, caller.projectId).pipe(
        Effect.map((target) => ({ kind: "labels" as const, ...target, labels: input.labels })),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof JiraIssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(JiraIssuesToolkit, make);
