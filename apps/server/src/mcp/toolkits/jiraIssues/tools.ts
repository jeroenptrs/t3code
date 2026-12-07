import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  JiraCommentProposal,
  JiraError,
  JiraIssueDraft,
  JiraProposalResult,
  JiraProposalStatus,
  JiraLabelsProposal,
} from "@t3tools/contracts/jira";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  JiraProposalRecordError,
  JiraProposalRunInactiveError,
} from "../../../jira/JiraProposals.ts";
import { IssueTargetInput } from "../issues/tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
];

/** Every single-issue tool here takes the neutral issue target, resolved to a Jira issue. */
const JiraIssueTargetInput = Schema.Struct({
  ...IssueTargetInput.fields,
  key: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "The issue's key, for example ABC-123. Read on the Jira site the project's tracker uses, or else the site T3 Code reads Jira from.",
    }),
  ),
});

const ThreadTargetInput = Schema.Struct({
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Thread to act on. Omit for this thread." }),
  ),
});

export class JiraIssueTargetIncompleteError extends Schema.TaggedError<JiraIssueTargetIncompleteError>()(
  "JiraIssueTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass either url or key.";
  }
}

/** The target is not a Jira issue T3 Code reads; the message names the neutral tool to use. */
export class JiraIssueTargetNotJiraError extends Schema.TaggedError<JiraIssueTargetNotJiraError>()(
  "JiraIssueTargetNotJiraError",
  { tool: Schema.String, instead: Schema.String },
) {
  override get message(): string {
    return `${this.tool} works only on Jira issues on a site T3 Code reads. ${this.instead}`;
  }
}

export class JiraThreadRequiredError extends Schema.TaggedError<JiraThreadRequiredError>()(
  "JiraThreadRequiredError",
  {},
) {
  override get message(): string {
    return "Pass threadId: this MCP client is not running inside a T3 thread.";
  }
}

export class JiraThreadNotFoundError extends Schema.TaggedError<JiraThreadNotFoundError>()(
  "JiraThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class JiraIssueWatchFailedError extends Schema.TaggedError<JiraIssueWatchFailedError>()(
  "JiraIssueWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change whether the Jira issue is watched.";
  }
}

export class JiraIssueWatchFromSubagentError extends Schema.TaggedError<JiraIssueWatchFromSubagentError>()(
  "JiraIssueWatchFromSubagentError",
  {},
) {
  override get message(): string {
    return "This thread is a subagent, so it cannot watch Jira issues. Its parent thread owns the issue: finish your task and report back instead.";
  }
}

export class JiraIssueWatchUnavailableError extends Schema.TaggedError<JiraIssueWatchUnavailableError>()(
  "JiraIssueWatchUnavailableError",
  { site: Schema.String },
) {
  override get message(): string {
    return `T3 Code does not read Jira on ${this.site}, so it cannot watch issues there.`;
  }
}

export const JiraIssueToolError = Schema.Union([
  OrchestratorMcpFailure,
  JiraIssueTargetIncompleteError,
  JiraIssueTargetNotJiraError,
  JiraThreadRequiredError,
  JiraThreadNotFoundError,
  JiraIssueWatchFailedError,
  JiraIssueWatchFromSubagentError,
  JiraIssueWatchUnavailableError,
]);

export const WatchIssueResult = Schema.Struct({
  site: Schema.String,
  key: Schema.String,
  watching: Schema.Boolean.annotate({ description: "Whether T3 Code watches it now." }),
  wasWatching: Schema.Boolean.annotate({
    description: "Whether T3 Code watched it for this thread before the call.",
  }),
});
export type WatchIssueResult = typeof WatchIssueResult.Type;

const WatchIssueTool = Tool.make("watch_issue", {
  description:
    "Have T3 Code watch a Jira issue for this thread, linking it first if needed. Only Jira issues can be watched. T3 Code checks it every two minutes and wakes you with a message when someone else comments on it, its status moves to another category (To Do, In Progress, Done), or its assignee changes. Use this to follow an issue instead of polling, sleeping, or running a watcher. Only changes after this call wake you, so read the issue with jtk and handle what is already there first, then end your turn. While T3 Code watches, the thread stays in the user's Working list, not their inbox. When you hand the work back to the user, call unwatch_issue first so the thread returns to their inbox. Watching ends when the thread settles or is archived, when the user stops this thread, when the issue is unlinked or T3 Code can no longer see it, after 10 wakes in a row that bring only comments, or when you call unwatch_issue. Unsettle the thread before starting a new watch. A subagent cannot watch: its parent thread owns the issue.",
  parameters: Schema.Struct({ ...JiraIssueTargetInput.fields, ...ThreadTargetInput.fields }),
  success: WatchIssueResult,
  failure: JiraIssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Watch Jira issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const UnwatchIssueTool = Tool.make("unwatch_issue", {
  description:
    "Stop T3 Code from watching a Jira issue for this thread. The issue stays linked. Unwatching an issue that is not watched succeeds with wasWatching=false.",
  parameters: Schema.Struct({ ...JiraIssueTargetInput.fields, ...ThreadTargetInput.fields }),
  success: WatchIssueResult,
  failure: JiraIssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop watching Jira issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const PROPOSAL_RULES =
  "The user reviews it in T3 Code, may edit it, and approves or rejects it; it is never applied automatically. Once approved, the user's own Jira account makes the change, not yours. Do not also make the same change with jtk. When the result is still pending the card stays open for the user, so do not propose it again; tell the user it is waiting for them.";

const ProposalSite = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description:
      "Jira site host, for example acme.atlassian.net. Defaults to the site T3 Code reads Jira from.",
  }),
);

const ProposalWait = {
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60 * 60 * 1_000 })),
  ).annotate({
    description:
      "How long to wait for the user's decision. Default 10 minutes. The card stays open after it.",
  }),
  clientRequestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))).annotate({
    description:
      "Reuse when retrying a call that lost its result, so the user sees one card and its outcome is returned again. Without one, proposing the same change again in this turn finds the same card.",
  }),
};

const IssueDraftInput = Schema.Struct({
  projectKey: JiraIssueDraft.fields.projectKey.annotate({ description: "Project key, e.g. ABC." }),
  issueType: JiraIssueDraft.fields.issueType.annotate({
    description: "Issue type name as the project names it, e.g. Story, Task, Bug or Sub-task.",
  }),
  summary: JiraIssueDraft.fields.summary,
  description: Schema.optional(JiraIssueDraft.fields.description).annotate({
    description: "Markdown.",
  }),
  parentKey: Schema.optional(JiraIssueDraft.fields.parentKey).annotate({
    description: "Epic or parent issue key; Jira requires one for a sub-task.",
  }),
  labels: Schema.optional(JiraIssueDraft.fields.labels),
  assigneeAccountId: Schema.optional(JiraIssueDraft.fields.assigneeAccountId).annotate({
    description: "Jira account id of the assignee.",
  }),
});

const ProposeIssuesInput = Schema.Struct({
  site: ProposalSite,
  issues: Schema.Array(IssueDraftInput).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  ...ProposalWait,
});

const ProposeIssueCommentInput = Schema.Struct({
  ...JiraIssueTargetInput.fields,
  body: JiraCommentProposal.fields.body.annotate({ description: "The comment, in Markdown." }),
  ...ProposalWait,
});

const ProposeIssueStateInput = Schema.Struct({
  ...JiraIssueTargetInput.fields,
  transition: TrimmedNonEmptyString.check(Schema.isMaxLength(255)).annotate({
    description:
      "The transition's name or id, or the name of the status it leads to, e.g. 'In Review'. An unknown one fails with the issue's available transitions.",
  }),
  comment: Schema.optional(Schema.NullOr(JiraCommentProposal.fields.body)).annotate({
    description: "Markdown comment posted after the transition.",
  }),
  ...ProposalWait,
});

const ProposeIssueLabelsInput = Schema.Struct({
  ...JiraIssueTargetInput.fields,
  labels: JiraLabelsProposal.fields.labels.annotate({
    description: "Labels to add. A label has no spaces.",
  }),
  ...ProposalWait,
});

export const JiraProposalToolResult = Schema.Struct({
  proposalId: Schema.String,
  status: JiraProposalStatus.annotate({
    description:
      "pending: waiting for the user, the card stays open. approved: the user approved it and it is being written. applied: done. rejected: the user declined. failed: error says why; the user may approve it again.",
  }),
  issues: Schema.optional(JiraProposalResult.fields.issues).annotate({
    description: "Issues written: the created ones, or the issue commented on, moved or labeled.",
  }),
  addedLabels: Schema.optional(JiraProposalResult.fields.addedLabels).annotate({
    description: "Labels added. Labels the issue already had are left out.",
  }),
  error: Schema.optional(Schema.String),
});
export type JiraProposalToolResult = typeof JiraProposalToolResult.Type;

const JiraProposalToolError = Schema.Union([
  OrchestratorMcpFailure,
  JiraError,
  JiraIssueTargetIncompleteError,
  JiraIssueTargetNotJiraError,
  JiraProposalRunInactiveError,
  JiraProposalRecordError,
]);

const proposalTool = <Name extends string, Parameters extends Schema.Top>(
  name: Name,
  title: string,
  description: string,
  parameters: Parameters,
) =>
  Tool.make(name, {
    description: `${description} ${PROPOSAL_RULES}`,
    parameters,
    success: JiraProposalToolResult,
    failure: JiraProposalToolError,
    dependencies,
  })
    .annotate(Tool.Title, title)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ProposeIssuesTool = proposalTool(
  "propose_issues",
  "Propose Jira issues",
  "Propose creating Jira issues for the user, shown as a card in this thread, and wait for their decision. Use it when the user wants Jira issues created on their behalf; create_issue files issues on other trackers.",
  ProposeIssuesInput,
);

const ProposeIssueCommentTool = proposalTool(
  "propose_issue_comment",
  "Propose a Jira comment",
  "Propose posting a comment on a Jira issue for the user, shown as a card in this thread, and wait for their decision. Use it when the user wants a comment posted on their behalf; comment_on_issue comments on other trackers.",
  ProposeIssueCommentInput,
);

const ProposeIssueStateTool = proposalTool(
  "propose_issue_state",
  "Propose moving a Jira issue",
  "Propose moving a Jira issue through its workflow (a transition), optionally with a comment, for the user, shown as a card in this thread, and wait for their decision. Use it when the user wants an issue moved on their behalf; set_issue_state changes issues on other trackers.",
  ProposeIssueStateInput,
);

const ProposeIssueLabelsTool = proposalTool(
  "propose_issue_labels",
  "Propose Jira labels",
  "Propose adding labels to a Jira issue for the user, shown as a card in this thread, and wait for their decision. Use it when the user wants labels added on their behalf. Labels are only added, never removed.",
  ProposeIssueLabelsInput,
);

export const JiraIssuesToolkit = Toolkit.make(
  WatchIssueTool,
  UnwatchIssueTool,
  ProposeIssuesTool,
  ProposeIssueCommentTool,
  ProposeIssueStateTool,
  ProposeIssueLabelsTool,
);
