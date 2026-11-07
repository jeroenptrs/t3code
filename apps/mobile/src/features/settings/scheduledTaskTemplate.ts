import { fillTriggerTemplate, type TriggerTemplate } from "@t3tools/contracts/trigger";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { webhookFilterDrafts } from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  splitEventTypeFilter,
  triggerFilterDrafts,
} from "@t3tools/client-runtime/scheduled-task-trigger";

import { createDraft, DEFAULT_SCHEDULE, type ScheduledTaskDraft } from "./scheduledTaskDraft";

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
          : (() => {
              const picked = splitEventTypeFilter(source, filled.filters);
              return {
                ...DEFAULT_SCHEDULE,
                mode: source,
                triggerFilters: triggerFilterDrafts(picked.filters),
                eventTypes: picked.eventTypes,
              };
            })();
  return { draft: { ...base, title: template.title, prompt: filled.prompt, schedule } };
}
