import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import type { FactoryRoleInstructions } from "@t3tools/provider-core/server/mcpSession";
import {
  buildFactoryRoleInstructions,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
  /** Its brief comes with its messages, so it gets none of the general sections. */
  readonly captain?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly mcpCapabilities?: ReadonlySet<string> | undefined;
  readonly factoryRole?: FactoryRoleInstructions | undefined;
}

/** Cuts at the last line break that fits, else at the last whole character that fits. */
const splitUtf8 = (text: string, maxBytes: number): ReadonlyArray<string> => {
  const chunks: Array<string> = [];
  let rest = text;
  while (Buffer.byteLength(rest, "utf8") > maxBytes) {
    let end = 0;
    let bytes = 0;
    for (const character of rest) {
      bytes += Buffer.byteLength(character, "utf8");
      if (bytes > maxBytes) break;
      end += character.length;
    }
    const lineBreak = rest.lastIndexOf("\n", end - 1);
    const cut = lineBreak > 0 ? lineBreak + 1 : end;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
};

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const captain = availability.captain === true;
  const tools = captain ? "" : toolInstructions(availability);
  const { factoryRole, ...rest } = runtime;
  const role =
    factoryRole === undefined
      ? []
      : splitUtf8(
          buildFactoryRoleInstructions(factoryRole),
          CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        );
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      (captain
        ? []
        : t3CodeOrchestrationSections(availability.nativeSubagents, {
            themeRouting: true,
            widgetRouting: availability.homeWidgets === true,
          })
      ).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({
        harness: "Codex",
        ...rest,
        pullRequestLinking: !captain,
      }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
    ...Object.fromEntries(
      role.map((part, index) => [
        `t3_code_factory_role_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: part },
      ]),
    ),
  };
}
