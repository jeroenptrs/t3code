import { FactoryId } from "@t3tools/contracts/factories";
import { describe, expect, it } from "vite-plus/test";

import {
  validateWorkItemSearch,
  workItemListInput,
  workItemStageBadgeVariant,
} from "./workItems.logic";

const factoryId = FactoryId.make("factory:project-api:nightly-triage");

describe("workItemListInput", () => {
  it.each([
    { raw: {}, expected: { factoryId } },
    {
      raw: { stage: "waiting", outcome: "active" },
      expected: { factoryId, stage: "waiting", outcome: "active" },
    },
    // Roles are open, so any role name is a stage.
    { raw: { stage: "triage", role: "triage" }, expected: { factoryId, stage: "triage" } },
    { raw: { stage: "Shipped!", outcome: 3 }, expected: { factoryId } },
    { raw: { outcome: "done", stage: "" }, expected: { factoryId, outcome: "done" } },
  ])("reads $raw from the search params", ({ raw, expected }) => {
    expect(workItemListInput(factoryId, validateWorkItemSearch(raw))).toEqual(expected);
  });
});

describe("workItemStageBadgeVariant", () => {
  it.each([
    ["new", "default"],
    ["implement", "default"],
    ["review", "default"],
    ["waiting", "warning"],
    ["done", "outline"],
    ["failed", "destructive"],
    ["dropped", "default"],
  ] as const)("maps %s to %s", (stage, variant) => {
    expect(workItemStageBadgeVariant(stage)).toBe(variant);
  });

  it("shows a dismissed failure as outline", () => {
    expect(workItemStageBadgeVariant("failed", true)).toBe("outline");
    expect(workItemStageBadgeVariant("waiting", true)).toBe("warning");
  });
});
