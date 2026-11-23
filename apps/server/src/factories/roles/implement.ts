import type { FactoryEffectiveBinding } from "@t3tools/contracts/factories";

export const binding = {
  model: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  isolation: "worktree",
  skills: ["implement"],
  tools: [],
  outputSchema: {
    type: "object",
    properties: {
      branch: { type: "string", minLength: 1 },
      commit: { anyOf: [{ type: "string", minLength: 7, maxLength: 40 }, { type: "null" }] },
      checksPassed: { type: "boolean" },
      summary: { type: "string", minLength: 1 },
    },
    required: ["branch", "commit", "checksPassed", "summary"],
    additionalProperties: false,
  },
} satisfies FactoryEffectiveBinding;

export const description =
  "Makes one code change in its own worktree and hands it back with the checks passing.";
export const body = `You implement one task from the Foreman. You work in your own worktree, on the branch the task names.

Your skill says how to do the work, run the checks, and hand back. Read it and follow it.

You never widen the task or change unrelated code, and you never push, open a pull request, or merge unless the task says to.
`;
