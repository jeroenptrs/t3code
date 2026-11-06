import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { buildFactoryRoleInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

const factoryRole = {
  factoryId: "factory:project-1:triage",
  role: "foreman",
  body: "Route 🦊 each work item to implement, then review.\n".repeat(300),
  skills: [{ name: "implement", description: "Takes one 🦊 task to a commit." }],
};

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
    { model: "factory-model", factoryRole },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex factory role context", () => {
  it("sends the whole role block in entries of its own, after the runtime entry", () => {
    const context = buildCodexAdditionalContext({ model: "gpt-6.1-sol", factoryRole });
    const keys = Object.keys(context);
    const roleKeys = keys.filter((key) => key.startsWith("t3_code_factory_role_"));

    NodeAssert.ok(roleKeys.length > 1);
    NodeAssert.ok(keys.indexOf(roleKeys[0]!) > keys.indexOf("t3_code_runtime"));
    NodeAssert.equal(
      roleKeys.map((key) => context[key]!.value).join(""),
      buildFactoryRoleInstructions(factoryRole),
    );
    NodeAssert.ok(!context.t3_code_runtime!.value.includes("<factory_role"));
  });
});
