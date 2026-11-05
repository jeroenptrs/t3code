import { fillTriggerTemplate, type TriggerTemplate } from "@t3tools/contracts/trigger";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { webhookFilterDrafts } from "@t3tools/client-runtime/scheduled-task-webhook";
import { triggerFilterDrafts } from "@t3tools/client-runtime/scheduled-task-trigger";

import { TRIGGER_SCHEDULE_LABELS } from "./scheduledTaskPresentation";
import { createDraft, DEFAULT_SCHEDULE, type ScheduledTaskDraft } from "./scheduledTaskDraft";

export const TRIGGER_TEMPLATE_SOURCE_LABELS = {
  ...TRIGGER_SCHEDULE_LABELS,
  schedule: "Schedule",
  webhook: "On webhook",
} as const satisfies Record<TriggerTemplate["source"], string>;

/** A new-task draft from a template, or an error naming the placeholders still unfilled. */
export function scheduledTaskDraftFromTemplate(
  template: TriggerTemplate,
  values: Readonly<Record<string, string>>,
  context: { readonly projectId: ProjectId; readonly modelSelection: ModelSelection | null },
): { readonly draft: ScheduledTaskDraft } | { readonly error: string } {
  const filled = fillTriggerTemplate(template, values);
  if (filled.missing.length > 0) {
    return { error: `Fill in ${filled.missing.join(", ")}.` };
  }
  const base = createDraft(context.projectId, context.modelSelection);
  const { source } = template;
  // Saved rows stay empty: the task is new, so the editor sends every filter.
  const schedule =
    source === "schedule"
      ? DEFAULT_SCHEDULE
      : source === "webhook"
        ? { ...DEFAULT_SCHEDULE, mode: source, filters: webhookFilterDrafts(filled.filters) }
        : source === "manual"
          ? { ...DEFAULT_SCHEDULE, mode: source }
          : {
              ...DEFAULT_SCHEDULE,
              mode: source,
              triggerFilters: triggerFilterDrafts(filled.filters),
            };
  return { draft: { ...base, title: template.title, prompt: filled.prompt, schedule } };
}
