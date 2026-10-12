import {
  DiffWalkthrough,
  DiffWalkthroughAttention,
  DiffWalkthroughAttentionKind,
  DiffWalkthroughGroup,
  DiffWalkthroughGroupFile,
  DiffWalkthroughNote,
  DiffWalkthroughTarget,
} from "@t3tools/contracts/diffWalkthrough";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  PullRequestHostRequiredError,
  PullRequestRepositoryInvalidError,
  PullRequestTargetIncompleteError,
  PullRequestUrlInvalidError,
  PullRequestUrlUnavailableError,
} from "../../../pullRequest/pullRequestTarget.ts";
import { PullRequestTargetInput } from "../pullRequests/tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

/** The service refused or failed to store the walkthrough; the message says what to fix. */
export class DiffWalkthroughRejectedError extends Schema.TaggedError<DiffWalkthroughRejectedError>()(
  "DiffWalkthroughRejectedError",
  { message: Schema.String },
) {}

/** The thread's checkout has no branch range to walk, or it could not be read. */
export class BranchRangeUnavailableError extends Schema.TaggedError<BranchRangeUnavailableError>()(
  "BranchRangeUnavailableError",
  { message: Schema.String },
) {}

export class ThreadDiffReadFailedError extends Schema.TaggedError<ThreadDiffReadFailedError>()(
  "ThreadDiffReadFailedError",
  { message: Schema.String },
) {}

const TurnCountFields = {
  fromTurnCount: NonNegativeInt.annotate({
    description: "Turn count the diff starts from. 0 is the thread's starting point.",
  }),
  toTurnCount: NonNegativeInt.annotate({
    description: "Turn count the diff ends at, at least fromTurnCount.",
  }),
};

const WalkthroughPullRequestTargetInput = Schema.Struct({
  kind: Schema.Literal("pull-request"),
  ...PullRequestTargetInput.fields,
  threadId: Schema.optional(
    ThreadId.annotate({
      description: "Thread whose project the pull request belongs to. Omit for this thread.",
    }),
  ),
  headSha: TrimmedNonEmptyString.annotate({
    description:
      "Full SHA of the pull request head commit you read, for example from `gh pr view <number> --json headRefOid`.",
  }),
});

const WalkthroughThreadDiffTargetInput = Schema.Struct({
  kind: Schema.Literal("thread-diff"),
  threadId: Schema.optional(
    ThreadId.annotate({
      description: "Thread whose checkpoint diff this is. Omit for this thread.",
    }),
  ),
  ...TurnCountFields,
});

/** The branch, merge base and HEAD are read from the thread's checkout, never supplied. */
const WalkthroughBranchRangeTargetInput = Schema.Struct({
  kind: Schema.Literal("branch-range"),
  threadId: Schema.optional(
    ThreadId.annotate({
      description:
        "Thread whose checkout's current branch this is, from its merge base to HEAD. Omit for this thread.",
    }),
  ),
});

export const WriteDiffWalkthroughInput = Schema.Struct({
  target: Schema.Union([
    WalkthroughPullRequestTargetInput,
    WalkthroughThreadDiffTargetInput,
    WalkthroughBranchRangeTargetInput,
  ]),
  summary: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(2000)).annotate({
      description: "The change as a whole, in a short paragraph.",
    }),
  ),
  groups: Schema.Array(
    Schema.Struct({
      id: DiffWalkthroughGroup.fields.id.annotate({
        description: "Short id that notes refer to, for example storage.",
      }),
      title: DiffWalkthroughGroup.fields.title,
      summary: DiffWalkthroughGroup.fields.summary.annotate({
        description: "The intent behind these files, in a sentence or two.",
      }),
      attention: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            kind: DiffWalkthroughAttentionKind.annotate({
              description:
                "tradeoff: a cost taken for a gain. contract: an interface, schema or wire shape others depend on. product: a user-facing behavior someone should agree with. risk: something that could break and is hard to see from the diff. accessibility: a call affecting keyboard, screen reader or contrast use.",
            }),
            note: DiffWalkthroughAttention.fields.note.annotate({
              description: "A sentence on what the reader should weigh.",
            }),
          }),
        ).annotate({
          description:
            "Set only when this group holds a call the diff cannot settle by itself. Omit or null otherwise; most groups have none.",
        }),
      ),
      files: Schema.Array(
        Schema.Struct({
          path: DiffWalkthroughGroupFile.fields.path.annotate({
            description: "Changed file path as the diff names it; the new path for a rename.",
          }),
          note: Schema.optionalKey(
            DiffWalkthroughGroupFile.fields.note.annotate({
              description:
                "Optional one line on what this file adds to the group when the diff does not say, for example: same rename as the Codex driver.",
            }),
          ),
        }),
      ),
      questions: Schema.optionalKey(
        Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500)))
          .check(Schema.isMaxLength(2))
          .annotate({
            description:
              "0 to 2 questions about intent a reader might ask here, for a follow-up conversation. Never ask the reader to review or check something.",
          }),
      ),
    }),
  ).annotate({ description: "In suggested reading order." }),
  notes: Schema.Array(
    Schema.Struct({
      groupId: DiffWalkthroughNote.fields.groupId,
      path: DiffWalkthroughNote.fields.path,
      side: DiffWalkthroughNote.fields.side.annotate({
        description:
          "new: line numbers of the new file, for added or changed code. old: line numbers of the old file, for removed code.",
      }),
      start: DiffWalkthroughNote.fields.start,
      end: DiffWalkthroughNote.fields.end,
      summary: DiffWalkthroughNote.fields.summary.annotate({
        description: "One line: what this hunk does.",
      }),
      body: Schema.optional(
        Schema.String.check(Schema.isMaxLength(8000)).annotate({
          description: "Optional markdown: why or how, relative to the surrounding code.",
        }),
      ),
    }),
  ).annotate({ description: "In reading order within each file." }),
});
export type WriteDiffWalkthroughInput = typeof WriteDiffWalkthroughInput.Type;

export const WriteDiffWalkthroughResult = Schema.Struct({
  target: DiffWalkthroughTarget,
  groupCount: Schema.Int,
  noteCount: Schema.Int.annotate({ description: "Notes stored, after any were dropped." }),
  heldToChange: Schema.Boolean.annotate({
    description:
      "Whether notes were checked against the lines the change touched. false when the change could not be read; confirmation says why.",
  }),
  droppedNotes: Schema.Array(Schema.String).annotate({
    description: "Notes that covered no changed line, as path:start-end, and were not stored.",
  }),
  narrowedNotes: Schema.Array(Schema.String).annotate({
    description: "Notes cut down to the changed lines they cover, as path:start-end to start-end.",
  }),
  confirmation: Schema.String,
});
export type WriteDiffWalkthroughResult = typeof WriteDiffWalkthroughResult.Type;

/** The same targets write_diff_walkthrough takes for a thread's diff, so one can be passed to both. */
export const ReadThreadDiffInput = Schema.Struct({
  target: Schema.Union([WalkthroughThreadDiffTargetInput, WalkthroughBranchRangeTargetInput]),
  ignoreWhitespace: Schema.optional(
    Schema.Boolean.annotate({ description: "Hide whitespace-only changes. Defaults to true." }),
  ),
});
export type ReadThreadDiffInput = typeof ReadThreadDiffInput.Type;

const DiffBodyFields = {
  diff: Schema.String.annotate({ description: "Unified diff, whole files only." }),
  truncated: Schema.Boolean,
  omittedFiles: Schema.Array(Schema.String).annotate({
    description: "Files left out of diff because it reached the size limit.",
  }),
};

export const ReadThreadDiffResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("thread-diff"),
    threadId: ThreadId,
    fromTurnCount: Schema.Int,
    toTurnCount: Schema.Int,
    ...DiffBodyFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("branch-range"),
    threadId: ThreadId,
    branch: Schema.String,
    baseRef: Schema.NullOr(Schema.String).annotate({
      description:
        "Branch the range starts from, or null when there is none and it starts at HEAD.",
    }),
    baseSha: Schema.String,
    headSha: Schema.String,
    includesUncommittedChanges: Schema.Boolean.annotate({
      description:
        "The diff runs to the working tree, and the checkout has changes not yet committed. They are not part of the branch's revision; a walkthrough should describe committed work.",
    }),
    ...DiffBodyFields,
  }),
]);
export type ReadThreadDiffResult = typeof ReadThreadDiffResult.Type;

const ReadWalkthroughPullRequestTargetInput = WalkthroughPullRequestTargetInput.mapFields(
  ({ headSha: _headSha, ...fields }) => fields,
);

export const ReadDiffWalkthroughInput = Schema.Struct({
  target: Schema.Union([
    ReadWalkthroughPullRequestTargetInput,
    WalkthroughThreadDiffTargetInput,
    WalkthroughBranchRangeTargetInput,
  ]),
});
export type ReadDiffWalkthroughInput = typeof ReadDiffWalkthroughInput.Type;

export const ReadDiffWalkthroughResult = Schema.Struct({
  walkthrough: Schema.NullOr(DiffWalkthrough).annotate({
    description: "The stored walkthrough, whichever revision it was written for, or null.",
  }),
  stale: Schema.NullOr(Schema.Boolean).annotate({
    description:
      "Whether the diff has moved since the walkthrough was written. null when not known: for a pull request, compare walkthrough.target.headSha with the live head.",
  }),
});
export type ReadDiffWalkthroughResult = typeof ReadDiffWalkthroughResult.Type;

const WriteDiffWalkthroughTool = Tool.make("write_diff_walkthrough", {
  description: [
    "Store a walkthrough (code tour) of a pull request, a thread's checkpoint diff, or a thread's branch. T3 Code shows it as a guided view of the diff, and it replaces any earlier walkthrough for the same pull request, turn range, or branch.",
    "groups are in suggested reading order, and each states the intent behind its files. Put EVERY changed file in exactly one group; files you leave out show under Other. A file can carry a one-line note when the diff does not say what it adds. Set a group's attention only for a call the diff cannot settle (a tradeoff, contract, product, risk or accessibility call), and give it 0 to 2 questions about intent, never requests to review something.",
    "notes anchor to a start-end line range of one file in its group, numbered on the new side unless they describe deleted code (old). The range must cover lines the change touched: a note on unchanged lines only is dropped, and one reaching past the changed lines is narrowed to them. A note's summary is ONE line on what the hunk does: behavior, not style. body is optional markdown on why or how relative to the surrounding codebase; add it only when it says something the summary and the diff do not.",
    "For a pull request, headSha must be the head commit you actually read (`gh pr view <number> --json headRefOid`): T3 Code marks the walkthrough stale when the pull request head moves.",
    "For a thread diff, use read_thread_diff to read the same turn range first.",
    "For a branch (before a pull request exists), use read_thread_diff with kind branch-range first; T3 Code reads the branch, merge base and HEAD from the thread's checkout, and marks the walkthrough stale when either commit moves. Commit first: uncommitted changes are not part of it.",
  ].join(" "),
  parameters: WriteDiffWalkthroughInput,
  success: WriteDiffWalkthroughResult,
  failure: Schema.Union([
    OrchestratorMcpFailure,
    PullRequestUrlInvalidError,
    PullRequestTargetIncompleteError,
    PullRequestHostRequiredError,
    PullRequestRepositoryInvalidError,
    PullRequestUrlUnavailableError,
    BranchRangeUnavailableError,
    DiffWalkthroughRejectedError,
  ]),
  dependencies,
})
  .annotate(Tool.Title, "Write diff walkthrough")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ReadThreadDiffTool = Tool.make("read_thread_diff", {
  description: [
    "Read a thread's diff as a unified diff. Target kind thread-diff reads a checkpoint pair: turn counts number the thread's completed turns, so turn N's changes are fromTurnCount N-1 to toTurnCount N, and the whole thread's changes are 0 to the latest turn.",
    "Target kind branch-range reads the thread checkout's current branch from its merge base with the base branch, as T3 Code's Changes view shows it, including uncommitted changes.",
    "Large diffs are cut at a file boundary and list the files left out. Pairs with write_diff_walkthrough for a walkthrough of the same diff.",
  ].join(" "),
  parameters: ReadThreadDiffInput,
  success: ReadThreadDiffResult,
  failure: Schema.Union([
    OrchestratorMcpFailure,
    ThreadDiffReadFailedError,
    BranchRangeUnavailableError,
  ]),
  dependencies,
})
  .annotate(Tool.Title, "Read thread diff")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ReadDiffWalkthroughTool = Tool.make("read_diff_walkthrough", {
  description:
    "Read the walkthrough stored for a pull request, a thread's checkpoint diff, or a thread's branch, as written by write_diff_walkthrough, and whether the diff has moved since it was written. Returns a null walkthrough when none is stored.",
  parameters: ReadDiffWalkthroughInput,
  success: ReadDiffWalkthroughResult,
  failure: Schema.Union([
    OrchestratorMcpFailure,
    PullRequestUrlInvalidError,
    PullRequestTargetIncompleteError,
    PullRequestHostRequiredError,
    PullRequestRepositoryInvalidError,
    PullRequestUrlUnavailableError,
    BranchRangeUnavailableError,
    DiffWalkthroughRejectedError,
  ]),
  dependencies,
})
  .annotate(Tool.Title, "Read diff walkthrough")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const DiffWalkthroughToolkit = Toolkit.make(
  WriteDiffWalkthroughTool,
  ReadThreadDiffTool,
  ReadDiffWalkthroughTool,
);
