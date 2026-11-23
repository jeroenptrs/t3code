import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isWebhookDedupeTemplate,
  parseFactoryId,
  type ScheduledTaskTimeSchedule,
  type Trigger,
  type TriggerFilterSourceKind,
} from "@t3tools/contracts";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  DEFAULT_POLL_INTERVAL_MS,
  EnvironmentId,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MIN_POLL_INTERVAL_MS,
  type ProjectId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskSchedule,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
  type FactoryId,
  scheduledTaskThreadMode,
  type ModelSelection,
  type PollTriggerStart,
  type RuntimeMode,
  type ProviderInteractionMode,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_TRIGGER_PROMPT,
  parseTriggerFilterDrafts,
  splitEventTypeFilter,
  triageDraft,
  triggerEventTypes,
  triggerFilterDrafts,
  triggerFilterDraftsChanged,
  triggerFiltersSummary,
  withEventTypeDrafts,
  type TriageDraft,
  type TriggerFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-trigger";
import {
  DEFAULT_WEBHOOK_PROMPT,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, type Msg, plural, part } from "gt-react";

import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  formatDateTimeTimestamp,
  formatRelativeTime,
  formatTimeOfDay,
} from "../../timestampFormat";

import type { ResolvedSettingsScope } from "./settingsScope";

/** Abbreviated weekday name, 0 = Sunday. */
export function weekdayShortLabel(day: number, locale: string = getActiveLocale()): string {
  // 2024-01-07 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(2024, 0, 7 + day)),
  );
}

export function scheduleLabel(
  schedule: ScheduledTaskSchedule,
  timestampFormat: TimestampFormat,
  timeZone?: string,
  runAt?: string | null,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string {
  if (schedule.type === "interval" || schedule.type === "fixed_time" || schedule.type === "once") {
    return timeScheduleLabel(schedule, timestampFormat, timeZone, runAt, resolve, locale);
  }
  if (schedule.type === "webhook") return resolve(msg("On webhook"));
  if (schedule.type === "manual") return SCHEDULE_MODE_LABELS.manual;
  const count = schedule.filters?.length ?? 0;
  const label = SCHEDULE_MODE_LABELS[schedule.type];
  return count === 0 ? label : `${label} · ${count} filter${count === 1 ? "" : "s"}`;
}

export function matchesScheduledTaskScope(
  scope: ResolvedSettingsScope,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): boolean {
  if (scope.kind === "unavailable" || !scope.environmentIds.includes(environmentId)) return false;
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.some(
      (member) => member.environmentId === environmentId && member.id === projectId,
    );
  }
  return true;
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeScheduledTaskId = Schema.decodeUnknownOption(ScheduledTaskId);

export function validateScheduledTasksSearch(raw: Record<string, unknown>): {
  environmentId?: EnvironmentId | undefined;
  taskId?: ScheduledTaskId | undefined;
} {
  // A present but invalid key decodes to explicit undefined so the router's search merge cannot
  // keep the raw value; an absent key stays absent so retainSettingsScope still carries the scope.
  return {
    ...(Object.hasOwn(raw, "environmentId")
      ? { environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)) }
      : {}),
    ...(Object.hasOwn(raw, "taskId")
      ? { taskId: Option.getOrUndefined(decodeScheduledTaskId(raw.taskId)) }
      : {}),
  };
}

export type ScheduleMode =
  | "fixed"
  | "once"
  | "interval"
  | "webhook"
  | "jira"
  | "gitlab"
  | "slack"
  | "manual"
  | "jira_query"
  | "gitlab_projects"
  | "issues"
  | "pull_requests";

export const SCHEDULE_MODE_LABELS: Record<ScheduleMode, string> = {
  fixed: "At a time",
  once: "Once",
  interval: "Every interval",
  webhook: "On webhook",
  jira: "On Jira change",
  gitlab: "On GitLab change",
  slack: "On Slack message",
  manual: "Manual",
  jira_query: "On Jira query",
  gitlab_projects: "On GitLab projects",
  issues: "On issues",
  pull_requests: "On pull requests",
};

/** Source picker entries: the schedule kinds sit under "Schedule", the event sources beside it. */
export const TRIGGER_SOURCE_LABELS: Record<Trigger["source"]["kind"], string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  jira: "Jira",
  gitlab: "GitLab",
  slack: "Slack",
  manual: "Manual",
  jira_query: "Jira query",
  gitlab_projects: "GitLab projects",
  issues: "Issues",
  pull_requests: "Pull requests",
};

export const TIME_SCHEDULE_MODES = ["fixed", "once", "interval"] as const;

export function triggerSourceOfMode(mode: ScheduleMode): Trigger["source"]["kind"] {
  return mode === "fixed" || mode === "once" || mode === "interval" ? "schedule" : mode;
}

/** `timeZone` is the server's, which a fixed-time schedule without its own zone runs in. */
export function timeScheduleLabel(
  schedule: ScheduledTaskTimeSchedule,
  timestampFormat: TimestampFormat = "locale",
  timeZone?: string,
  runAt?: string | null,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string {
  if (schedule.type === "once") {
    return resolve(
      msg`Once, ${{ time: formatDateTimeTimestamp(schedule.runAt, timestampFormat) }}`,
    );
  }
  if (schedule.type === "interval") {
    const minutes = schedule.everyMs / 60_000;
    return Number.isInteger(minutes)
      ? resolve(
          msg`${plural(
            { minutes },
            {
              "=1": "Every minute",
              other: part`Every ${{ minutes }} minutes`,
            },
          )}`,
        )
      : resolve(msg`Every ${{ seconds: Math.round(schedule.everyMs / 1000) }} seconds`);
  }
  const weekdays = [...new Set(schedule.weekdays ?? [])]
    .filter((day) => day >= 0 && day <= 6)
    .toSorted((a, b) => a - b);
  const time = formatTimeOfDay(schedule.timeOfDay, timestampFormat);
  const zone = scheduleTimeZoneLabel(schedule.timeZone ?? timeZone, runAt);
  if (weekdays.length === 0 || weekdays.length === 7) {
    return zone === undefined
      ? resolve(msg`Daily at ${{ time }}`)
      : resolve(msg`Daily at ${{ time }} ${{ zone }}`);
  }
  if (weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5)) {
    return zone === undefined
      ? resolve(msg`Weekdays at ${{ time }}`)
      : resolve(msg`Weekdays at ${{ time }} ${{ zone }}`);
  }
  const days = weekdays.map((day) => weekdayShortLabel(day, locale)).join(", ");
  return zone === undefined
    ? resolve(msg`${{ days }} at ${{ time }}`)
    : resolve(msg`${{ days }} at ${{ time }} ${{ zone }}`);
}

/**
 * One line per trigger: its source, then what it filters on, such as "Jira · Status equals Done",
 * and the factory a work item trigger feeds.
 */
export function triggerSummary(
  trigger: Pick<Trigger, "source" | "filters"> & { readonly target?: Trigger["target"] },
  timestampFormat: TimestampFormat = "locale",
  timeZone?: string,
  runAt?: string | null,
): string {
  const summary = triggerSourceSummary(trigger, timestampFormat, timeZone, runAt);
  const { target } = trigger;
  if (target?.type !== "work_item") return summary;
  return `${summary} → ${parseFactoryId(target.factoryId)?.name ?? target.factoryId}`;
}

function triggerSourceSummary(
  trigger: Pick<Trigger, "source" | "filters">,
  timestampFormat: TimestampFormat = "locale",
  timeZone?: string,
  runAt?: string | null,
): string {
  const { source, filters } = trigger;
  if (source.kind === "schedule") {
    return timeScheduleLabel(source.schedule, timestampFormat, timeZone, runAt);
  }
  const label = TRIGGER_SOURCE_LABELS[source.kind];
  if (
    source.kind === "jira_query" ||
    source.kind === "gitlab_projects" ||
    source.kind === "issues" ||
    source.kind === "pull_requests"
  ) {
    const parts = [label];
    if ((source.kind === "issues" || source.kind === "pull_requests") && source.query) {
      parts.push(`"${source.query}"`);
    }
    if (source.kind === "gitlab_projects") {
      const count = source.projects.length;
      if (count > 0) parts.push(`${count} project${count === 1 ? "" : "s"}`);
      if (source.group !== undefined) parts.push(`group ${source.group}`);
    }
    parts.push(`every ${Math.round(source.everyMs / 60_000)} minutes`);
    parts.push(triggerFiltersSummary(source.kind, filters));
    return parts.filter((part) => part !== "").join(" · ");
  }
  if (source.kind === "manual" || filters.length === 0) return label;
  if (source.kind === "webhook") {
    return `${label} · ${filters.length} filter${filters.length === 1 ? "" : "s"}`;
  }
  return [label, triggerFiltersSummary(source.kind, filters)]
    .filter((part) => part !== "")
    .join(" · ");
}

export function isTriggerFilterSource(mode: string): mode is TriggerFilterSourceKind {
  return (
    mode === "jira" ||
    mode === "gitlab" ||
    mode === "slack" ||
    mode === "jira_query" ||
    mode === "gitlab_projects" ||
    mode === "issues" ||
    mode === "pull_requests"
  );
}

const DEFAULT_PROMPTS = new Set<string>([
  DEFAULT_WEBHOOK_PROMPT,
  ...Object.values(DEFAULT_TRIGGER_PROMPT),
]);

/** A blank prompt, or one still at another mode's default, takes the new mode's default. */
export function promptForScheduleMode(mode: ScheduleMode, prompt: string): string {
  if (prompt.trim() !== "" && !DEFAULT_PROMPTS.has(prompt)) return prompt;
  if (mode === "webhook") return DEFAULT_WEBHOOK_PROMPT;
  if (isTriggerFilterSource(mode)) return DEFAULT_TRIGGER_PROMPT[mode];
  return "";
}

/** The zone new fixed-time schedules start in: wherever the person editing is. */
export const localTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
export type WorkspaceMode = "root" | "worktree" | "existing_worktree";

export interface DraftState {
  readonly editingId: string | null;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly scheduleMode: ScheduleMode;
  readonly intervalMinutes: string;
  readonly timeOfDay: string;
  /** Local date and time as a `datetime-local` input value, such as 2026-11-02T15:00. */
  readonly runAt: string;
  /** The stored ISO run time, sent back unchanged when the field was not edited. */
  readonly savedRunAt: string;
  /** IANA zone for `timeOfDay`; empty means the server's local zone. */
  readonly timeZone: string;
  readonly weekdays: ReadonlySet<number>;
  readonly projectId: string;
  readonly threadId: string;
  /** The thread the form opened with, so a save can tell a cleared destination from an unbound one. */
  readonly savedThreadId: string;
  readonly threadMode: ScheduledTaskThreadMode;
  /** A factory the trigger creates work items in; empty for a thread target. */
  readonly factoryId: string;
  readonly workspaceMode: WorkspaceMode;
  readonly baseRef: string;
  readonly startFromOrigin: boolean;
  readonly existingWorktreePath: string;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly signatureEnabled: boolean;
  readonly signatureHeader: string;
  readonly signatureEncoding: "hex" | "base64";
  readonly signaturePrefix: string;
  /** Write-only: empty keeps the secret already stored on the server. */
  readonly signatureSecret: string;
  readonly maxDeliveryAgeMinutes: string;
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
  /** Event filters for the Jira, GitLab, and Slack modes; paths are fields of that source. */
  readonly triggerFilters: ReadonlyArray<TriggerFilterDraft>;
  /** The "Act on" picker, saved as an `event.type in` filter in front of `triggerFilters`. */
  readonly eventTypes: ReadonlyArray<string>;
  /** The rows the form opened with, the picker's filter included. */
  readonly savedTriggerFilters: ReadonlyArray<TriggerFilterDraft>;
  /** Jira query mode: the site, a JQL or saved filter, and the poll interval. */
  readonly jiraSite: string;
  readonly jiraQueryKind: "jql" | "filter";
  readonly jql: string;
  readonly jiraFilterId: string;
  readonly jiraPollMinutes: string;
  /** GitLab projects mode: the host, project paths one per line, a group, and the interval. */
  readonly gitlabHost: string;
  readonly gitlabProjects: string;
  readonly gitlabGroup: string;
  readonly gitlabPollMinutes: string;
  /** Issues and pull requests modes: free text, labels (issues only), and the interval. */
  readonly neutralQuery: string;
  readonly neutralLabels: string;
  readonly neutralPollMinutes: string;
  /** Polled modes: what the first poll raises. Chosen when creating. */
  readonly pollStart: PollTriggerStart;
  readonly triage: TriageDraft;
}

export const JIRA_QUERY_DRAFT_DEFAULTS = {
  jiraSite: "",
  jiraQueryKind: "jql",
  jql: "",
  jiraFilterId: "",
  jiraPollMinutes: String(DEFAULT_POLL_INTERVAL_MS / 60_000),
} as const;

export const GITLAB_PROJECTS_DRAFT_DEFAULTS = {
  gitlabHost: "",
  gitlabProjects: "",
  gitlabGroup: "",
  gitlabPollMinutes: String(DEFAULT_POLL_INTERVAL_MS / 60_000),
} as const;

export const NEUTRAL_POLL_DRAFT_DEFAULTS = {
  neutralQuery: "",
  neutralLabels: "",
  neutralPollMinutes: String(DEFAULT_POLL_INTERVAL_MS / 60_000),
} as const;

const neutralLabelList = (text: string) =>
  text
    .split(/[,\n]/)
    .map((label) => label.trim())
    .filter((label) => label.length > 0);

/** Polled sources pick what their first poll raises when they are created. */
export const isPolledMode = (mode: ScheduleMode) =>
  mode === "jira_query" ||
  mode === "gitlab_projects" ||
  mode === "issues" ||
  mode === "pull_requests";

const MIN_POLL_MINUTES = MIN_POLL_INTERVAL_MS / 60_000;

const gitlabProjectPaths = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

const invalidPollInterval = (value: string) => {
  const minutes = Number(value);
  return !Number.isInteger(minutes) || minutes < MIN_POLL_MINUTES
    ? [
        {
          title: "Invalid interval",
          description: `Poll every ${MIN_POLL_MINUTES} minutes or more, in whole minutes.`,
        },
      ]
    : [];
};

export const WEBHOOK_SIGNATURE_DEFAULTS = {
  signatureHeader: "x-hub-signature-256",
  signatureEncoding: "hex",
  signaturePrefix: "sha256=",
} as const;

/** Formats a date as a `datetime-local` input value in the browser's time zone. */
export function toDateTimeLocalValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function scheduleDraftErrors(draft: DraftState, resolve: MessageResolver = m) {
  const invalidRunTime = (description: string) => [
    { title: resolve(msg("Invalid run time")), description },
  ];
  if (triggerEventTypes(draft.scheduleMode) !== null && draft.eventTypes.length === 0) {
    return [{ title: "Event type is required", description: "Pick at least one event to act on." }];
  }
  if (draft.scheduleMode === "once") {
    const runAt = new Date(draft.runAt);
    if (Number.isNaN(runAt.getTime())) return invalidRunTime(resolve(msg("Pick a date and time.")));
    // A time skipped by a daylight saving change parses to a different clock time.
    if (toDateTimeLocalValue(runAt) !== draft.runAt)
      return invalidRunTime(resolve(msg("That time does not exist in your time zone.")));
    return [];
  }
  if (draft.scheduleMode === "fixed" && !draft.timeOfDay)
    return invalidRunTime(resolve(msg("Pick a time.")));
  if (draft.scheduleMode === "gitlab_projects") {
    if (!draft.gitlabHost.trim())
      return [{ title: "GitLab host is required", description: "Pick the GitLab host to poll." }];
    if (gitlabProjectPaths(draft.gitlabProjects).length === 0 && !draft.gitlabGroup.trim())
      return [
        {
          title: "Projects are required",
          description: "Enter project paths, one per line, or a group.",
        },
      ];
    return invalidPollInterval(draft.gitlabPollMinutes);
  }
  if (draft.scheduleMode === "issues" || draft.scheduleMode === "pull_requests") {
    return invalidPollInterval(draft.neutralPollMinutes);
  }
  if (draft.scheduleMode === "jira_query") {
    if (!draft.jiraSite.trim())
      return [{ title: "Jira site is required", description: "Pick the Jira site to query." }];
    if (draft.jiraQueryKind === "jql" ? !draft.jql.trim() : !draft.jiraFilterId.trim())
      return [
        {
          title: "Jira query is required",
          description:
            draft.jiraQueryKind === "jql" ? "Enter a JQL query." : "Pick a saved filter.",
        },
      ];
    return invalidPollInterval(draft.jiraPollMinutes);
  }
  if (draft.scheduleMode !== "webhook") return [];
  if (parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes) === undefined)
    return [
      {
        title: resolve(msg("Invalid age limit")),
        description: resolve(
          msg`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
        ),
      },
    ];
  const errors: Array<{ title: string; description: string }> = [];
  for (const [description, value] of [
    [msg("Duplicate request key must contain a valid request placeholder."), draft.replayKey],
    [msg("Coalesce key must contain a valid request placeholder."), draft.coalesceKey],
  ] as const) {
    if (value.trim() && !isWebhookDedupeTemplate(value.trim()))
      errors.push({
        title: resolve(msg("Invalid webhook settings")),
        description: resolve(description),
      });
  }
  const window = draft.coalesceWindowSeconds.trim();
  if (window && (!Number.isInteger(Number(window)) || Number(window) < 10 || Number(window) > 3600))
    errors.push({
      title: resolve(msg("Invalid webhook settings")),
      description: resolve(msg("Coalesce window must be whole seconds from 10 to 3600.")),
    });
  return errors;
}

const WEBHOOK_DELIVERY_LABELS: Record<string, string | Msg> = {
  dispatch_failed: msg("Run failed"),
  duplicate: msg({ context: "webhook delivery outcome" })`Duplicate`,
  coalesced: msg("Coalesced"),
  filtered: msg({ context: "webhook delivery outcome" })`Filtered`,
  rejected_signature: msg("Bad signature"),
  disabled: msg("Task paused"),
  rate_limited: msg("Rate limited"),
  expired: msg("Too old"),
};

export function webhookDeliveryLabel(
  delivery: {
    readonly outcome: string;
    readonly pendingWindow?: boolean | undefined;
  },
  resolve: MessageResolver = m,
) {
  if (delivery.outcome === "accepted") {
    return delivery.pendingWindow
      ? resolve(msg("Opened window"))
      : resolve(msg({ context: "webhook delivery outcome" })`Ran`);
  }
  const label = WEBHOOK_DELIVERY_LABELS[delivery.outcome];
  return label ? resolve(label) : delivery.outcome.replaceAll("_", " ");
}

export function scheduleFromDraft(draft: DraftState): ScheduledTaskUpsertSchedule | null {
  if (scheduleDraftErrors(draft).length > 0) return null;
  if (draft.scheduleMode === "once") {
    const saved = draft.savedRunAt ? new Date(draft.savedRunAt) : null;
    if (saved !== null && toDateTimeLocalValue(saved) === draft.runAt)
      return { type: "once", runAt: draft.savedRunAt };
    // A `datetime-local` value has no offset. In an hour that repeats when clocks go
    // back, keep the saved time's offset; otherwise Date reads it as local time.
    const withSavedOffset =
      saved === null
        ? null
        : new Date(Date.parse(`${draft.runAt}Z`) + saved.getTimezoneOffset() * 60_000);
    return {
      type: "once",
      runAt:
        withSavedOffset !== null && toDateTimeLocalValue(withSavedOffset) === draft.runAt
          ? withSavedOffset.toISOString()
          : new Date(draft.runAt).toISOString(),
    };
  }
  if (draft.scheduleMode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    const coalesceWindowSeconds = draft.coalesceWindowSeconds.trim()
      ? Number(draft.coalesceWindowSeconds)
      : undefined;
    if (maxDeliveryAgeMinutes === undefined) return null;
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (!("filters" in parsedFilters)) return null;
    const secret = draft.signatureSecret.trim();
    return {
      type: "webhook",
      signature: draft.signatureEnabled
        ? {
            header: draft.signatureHeader.trim(),
            encoding: draft.signatureEncoding,
            prefix: draft.signaturePrefix,
            ...(secret ? { secret } : {}),
          }
        : null,
      maxDeliveryAgeMinutes,
      ...(replayKey || coalesceKey || coalesceWindowSeconds !== undefined
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : { dedupe: {} }),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
  }
  if (isTriggerFilterSource(draft.scheduleMode)) {
    const rows = withEventTypeDrafts(draft.scheduleMode, draft.eventTypes, draft.triggerFilters);
    const parsed = parseTriggerFilterDrafts(rows, draft.scheduleMode);
    if (!("filters" in parsed)) return null;
    const filters = triggerFilterDraftsChanged(draft.savedTriggerFilters, rows)
      ? { filters: parsed.filters }
      : {};
    if (draft.scheduleMode === "gitlab_projects") {
      const host = draft.gitlabHost.trim();
      const projects = gitlabProjectPaths(draft.gitlabProjects);
      const group = draft.gitlabGroup.trim();
      const everyMs = Number(draft.gitlabPollMinutes) * 60_000;
      if (!host || (projects.length === 0 && !group) || !(everyMs >= MIN_POLL_INTERVAL_MS)) {
        return null;
      }
      return {
        type: "gitlab_projects",
        host,
        projects,
        ...(group ? { group } : {}),
        everyMs,
        ...(draft.pollStart === "current" ? { start: "current" } : {}),
        ...filters,
      };
    }
    if (draft.scheduleMode === "jira_query") {
      return {
        type: "jira_query",
        site: draft.jiraSite.trim(),
        ...(draft.jiraQueryKind === "jql"
          ? { jql: draft.jql.trim() }
          : { filterId: draft.jiraFilterId.trim() }),
        everyMs: Number(draft.jiraPollMinutes) * 60_000,
        ...(draft.pollStart === "current" ? { start: "current" } : {}),
        ...filters,
      };
    }
    if (draft.scheduleMode === "issues" || draft.scheduleMode === "pull_requests") {
      const everyMs = Number(draft.neutralPollMinutes) * 60_000;
      if (!(everyMs >= MIN_POLL_INTERVAL_MS)) return null;
      const query = draft.neutralQuery.trim();
      const labels = neutralLabelList(draft.neutralLabels);
      const common = {
        everyMs,
        ...(query ? { query } : {}),
        ...(draft.pollStart === "current" ? { start: "current" as const } : {}),
        ...filters,
      };
      return draft.scheduleMode === "issues"
        ? { type: "issues", ...common, ...(labels.length > 0 ? { labels } : {}) }
        : { type: "pull_requests", ...common };
    }
    return {
      type: draft.scheduleMode,
      ...filters,
    };
  }
  if (draft.scheduleMode === "manual") return { type: "manual" };
  if (draft.scheduleMode === "interval") {
    const everyMs = Math.round(Number(draft.intervalMinutes) * 60_000);
    return { type: "interval", everyMs };
  }
  const selectedEveryDay = draft.weekdays.size === 0 || draft.weekdays.size === 7;
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(draft.timeZone ? { timeZone: draft.timeZone } : {}),
    ...(selectedEveryDay ? {} : { weekdays: [...draft.weekdays].toSorted() }),
  };
}

/**
 * The save's target: a work item target for a chosen factory, null to turn a stored one back into
 * a thread target, and nothing otherwise, so servers that predate targets accept the save.
 */
export function targetFromDraft(
  draft: Pick<DraftState, "factoryId">,
  projectId: ProjectId,
  stored: Pick<ScheduledTask, "target"> | null,
): Pick<ScheduledTaskUpsertInput, "target"> {
  if (draft.factoryId) {
    return { target: { type: "work_item", projectId, factoryId: draft.factoryId as FactoryId } };
  }
  return stored?.target === undefined ? {} : { target: null };
}

/** A new trigger made from a factory's page: its project, creating work items in it. */
export function draftForFactoryTrigger(factory: {
  readonly id: FactoryId;
  readonly projectId: ProjectId;
}): Pick<DraftState, "projectId" | "factoryId"> {
  return { projectId: factory.projectId, factoryId: factory.id };
}

export function taskToDraft(task: ScheduledTask): DraftState {
  const schedule = task.schedule;
  const filters = webhookFilterDrafts(schedule.type === "webhook" ? schedule.filters : undefined);
  const picked = splitEventTypeFilter(
    schedule.type,
    "filters" in schedule && schedule.type !== "webhook" ? (schedule.filters ?? []) : [],
  );
  const triggerFilters = triggerFilterDrafts(picked.filters);
  const weekdays =
    schedule.type === "fixed_time" && schedule.weekdays && schedule.weekdays.length > 0
      ? new Set(schedule.weekdays)
      : new Set([0, 1, 2, 3, 4, 5, 6]);
  return {
    editingId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    scheduleMode: schedule.type === "fixed_time" ? "fixed" : schedule.type,
    intervalMinutes:
      schedule.type === "interval" ? String(Math.max(1, schedule.everyMs / 60_000)) : "15",
    // A time input shows nothing for an unpadded hour such as 9:05, which agents may save.
    timeOfDay: schedule.type === "fixed_time" ? schedule.timeOfDay.padStart(5, "0") : "09:00",
    runAt: schedule.type === "once" ? toDateTimeLocalValue(new Date(schedule.runAt)) : "",
    savedRunAt: schedule.type === "once" ? schedule.runAt : "",
    timeZone: schedule.type === "fixed_time" ? (schedule.timeZone ?? "") : localTimeZone(),
    weekdays,
    projectId: task.projectId,
    threadId: task.threadId ?? "",
    savedThreadId: task.threadId ?? "",
    threadMode: scheduledTaskThreadMode(task),
    factoryId: task.target?.factoryId ?? "",
    workspaceMode: task.workspaceStrategy.type,
    baseRef: task.workspaceStrategy.type === "worktree" ? task.workspaceStrategy.baseRef : "",
    startFromOrigin:
      task.workspaceStrategy.type === "worktree"
        ? (task.workspaceStrategy.startFromOrigin ?? false)
        : true,
    existingWorktreePath:
      task.workspaceStrategy.type === "existing_worktree"
        ? task.workspaceStrategy.worktreePath
        : "",
    modelSelection: task.modelSelection,
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    ...(schedule.type === "webhook" && schedule.signature !== null
      ? {
          signatureEnabled: true,
          signatureHeader: schedule.signature.header,
          signatureEncoding: schedule.signature.encoding,
          signaturePrefix: schedule.signature.prefix,
        }
      : { signatureEnabled: false, ...WEBHOOK_SIGNATURE_DEFAULTS }),
    signatureSecret: "",
    replayKey: schedule.type === "webhook" ? (schedule.dedupe?.replayKey ?? "") : "",
    coalesceKey: schedule.type === "webhook" ? (schedule.dedupe?.coalesceKey ?? "") : "",
    coalesceWindowSeconds:
      schedule.type === "webhook" && schedule.dedupe?.coalesceWindowSeconds !== undefined
        ? String(schedule.dedupe.coalesceWindowSeconds)
        : "",
    maxDeliveryAgeMinutes:
      schedule.type === "webhook" && schedule.maxDeliveryAgeMinutes != null
        ? String(schedule.maxDeliveryAgeMinutes)
        : "",
    filters,
    savedFilters: filters,
    triggerFilters,
    eventTypes: picked.eventTypes,
    savedTriggerFilters: withEventTypeDrafts(schedule.type, picked.eventTypes, triggerFilters),
    ...(schedule.type === "jira_query"
      ? {
          jiraSite: schedule.site,
          jiraQueryKind: schedule.filterId === undefined ? "jql" : "filter",
          jql: schedule.jql ?? "",
          jiraFilterId: schedule.filterId ?? "",
          jiraPollMinutes: String(Math.round(schedule.everyMs / 60_000)),
        }
      : JIRA_QUERY_DRAFT_DEFAULTS),
    ...(schedule.type === "gitlab_projects"
      ? {
          gitlabHost: schedule.host,
          gitlabProjects: schedule.projects.join("\n"),
          gitlabGroup: schedule.group ?? "",
          gitlabPollMinutes: String(Math.round(schedule.everyMs / 60_000)),
        }
      : GITLAB_PROJECTS_DRAFT_DEFAULTS),
    ...(schedule.type === "issues" || schedule.type === "pull_requests"
      ? {
          neutralQuery: schedule.query ?? "",
          neutralLabels: schedule.type === "issues" ? (schedule.labels ?? []).join(", ") : "",
          neutralPollMinutes: String(Math.round(schedule.everyMs / 60_000)),
        }
      : NEUTRAL_POLL_DRAFT_DEFAULTS),
    pollStart:
      schedule.type === "jira_query" ||
      schedule.type === "gitlab_projects" ||
      schedule.type === "issues" ||
      schedule.type === "pull_requests"
        ? (schedule.start ?? "changes")
        : "changes",
    triage: triageDraft(task.triage),
  };
}

export function moveDraftToThread(
  draft: DraftState,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
): DraftState {
  return {
    ...draft,
    threadId: thread.id,
    projectId: thread.projectId,
    threadMode: draft.threadMode === "new_thread" ? "continue" : draft.threadMode,
  };
}

/** Leaves the thread but keeps the mode. Matches MCP: new threads stay out of the shared checkout. */
export function unbindDraftFromThread(draft: DraftState): DraftState {
  if (!draft.threadId) return draft;
  return {
    ...draft,
    threadId: "",
    ...(draft.workspaceMode === "root"
      ? { workspaceMode: "worktree" as const, startFromOrigin: true }
      : {}),
  };
}

export function changeDraftProject(draft: DraftState, projectId: string): DraftState {
  if (projectId === draft.projectId) return draft;
  return { ...unbindDraftFromThread(draft), projectId, baseRef: "", existingWorktreePath: "" };
}

/** Raw match too: composing a decomposed title ("Cafe\u0301") would hide it from "cafe". */
export function matchesDestinationQuery(title: string, query: string): boolean {
  const search = query.trim().toLocaleLowerCase();
  const lower = title.toLocaleLowerCase();
  return lower.includes(search) || lower.normalize("NFC").includes(search.normalize("NFC"));
}

/** Threads a task can move to. The current one is left out; the picker always shows it. */
export function scheduledTaskDestinationThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
    readonly currentThreadId: ThreadId | null;
    readonly query: string;
  },
): ReadonlyArray<EnvironmentThreadShell> {
  return filterSearchableThreads(threads)
    .filter(
      (thread) =>
        thread.environmentId === target.environmentId &&
        thread.projectId === target.projectId &&
        thread.id !== target.currentThreadId &&
        matchesDestinationQuery(thread.title, target.query),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function scheduledTaskDefaultModel(
  settings: ServerSettings,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
  entries: readonly ProviderInstanceEntry[],
): ModelSelection | null {
  const available = entries.filter(
    (entry) =>
      entry.enabled &&
      entry.installed &&
      entry.isAvailable &&
      entry.snapshot.auth.status !== "unauthenticated",
  );
  const configured = resolveProjectSettings(settings, project?.id ?? null, project).settings
    .defaultModelSelection;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (
      selection &&
      available.some(
        (entry) =>
          entry.instanceId === selection.instanceId &&
          entry.models.find((model) => model.slug === selection.model)?.isLegacy !== true,
      )
    )
      return selection;
  }
  const models = available.flatMap((entry) =>
    entry.models
      .filter((model) => !model.isLegacy)
      .map((model) => ({ instanceId: entry.instanceId, model })),
  );
  const fallback = models.find(({ model }) => model.isDefault) ?? models[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}

/**
 * A new task's project: a pinned open project, then any open one. An archived
 * project only when Settings is scoped to it, so that scope can still save.
 */
export function defaultScheduledTaskProjectId<
  TProject extends {
    readonly id: ProjectId;
    readonly pinnedAt?: string | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(scopedProjects: ReadonlyArray<TProject>, scope: ResolvedSettingsScope): ProjectId | "" {
  const open = scopedProjects.filter((project) => project.archivedAt == null);
  const scopedToProject = scope.kind === "project" || scope.kind === "checkout";
  return (
    (
      open.find((project) => project.pinnedAt != null) ??
      open[0] ??
      (scopedToProject ? scopedProjects[0] : undefined)
    )?.id ?? ""
  );
}

/** formatRelativeTime handles only the past; upcoming runs need future labels. */
export function scheduledRelativeLabel(
  value: string | null,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  if (!value) return resolve(msg("Not scheduled"));
  const diffMs = new Date(value).getTime() - nowMs;
  if (diffMs <= 0) {
    const relative = formatRelativeTime(value, nowMs, resolve);
    if (!relative) return resolve(msg("Not scheduled"));
    return relative.label;
  }
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 2) return resolve(msg("in under a minute"));
  if (minutes < 60) return resolve(msg`in ${{ minutes }}m`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return resolve(msg`in ${{ hours }}h`);
  return resolve(msg`in ${{ days: Math.round(hours / 24) }}d`);
}
