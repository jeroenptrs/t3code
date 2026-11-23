import {
  scheduledTaskEffectiveIntervalMs,
  type ScheduledTaskTimeSchedule,
} from "@t3tools/contracts/scheduledTask";
import type { Trigger, TriggerSourceKind } from "@t3tools/contracts/trigger";
import { parseFactoryId } from "@t3tools/contracts/factories";
import { mSource, msg, plural, part, select } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { triggerFiltersSummary } from "@t3tools/client-runtime/scheduled-task-trigger";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_UNITS = [
  [
    7 * DAY,
    msg("Every week"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} week`,
          other: part`${{ count }} weeks`,
        },
      )}`,
  ],
  [
    DAY,
    msg("Every day"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} day`,
          other: part`${{ count }} days`,
        },
      )}`,
  ],
  [
    HOUR,
    msg("Every hour"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} hour`,
          other: part`${{ count }} hours`,
        },
      )}`,
  ],
  [
    MINUTE,
    msg("Every minute"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} minute`,
          other: part`${{ count }} minutes`,
        },
      )}`,
  ],
  [
    1_000,
    msg("Every second"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} second`,
          other: part`${{ count }} seconds`,
        },
      )}`,
  ],
  [
    1,
    msg("Every millisecond"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} millisecond`,
          other: part`${{ count }} milliseconds`,
        },
      )}`,
  ],
] as const;

export function formatScheduledTaskInterval(
  storedMs: number,
  resolve: MessageResolver = mSource,
): string {
  const everyMs = scheduledTaskEffectiveIntervalMs(storedMs);
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, every, amount] of INTERVAL_UNITS) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return resolve(every);
    parts.push(resolve(amount({ count })));
    remaining %= size;
  }
  return resolve(msg`Every ${{ duration: parts.join(" ") }}`);
}

function localCalendarDay(date: Date): number {
  // Compare calendar days, not 24-hour spans: DST days can have 23 or 25 hours.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

const WEEKDAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export function formatNextScheduledTaskRun(
  nextRunAt: string,
  now: number,
  resolve: MessageResolver = mSource,
): string {
  const next = new Date(nextRunAt);
  const current = new Date(now);
  const remaining = next.getTime() - now;
  if (!Number.isFinite(remaining)) return resolve(msg("Next run unavailable"));
  if (remaining <= 0) return resolve(msg("Next run due"));

  const days = localCalendarDay(next) - localCalendarDay(current);
  if (days === 0) {
    if (remaining < MINUTE) return resolve(msg("Next run in less than a minute"));
    const minutes = Math.round(remaining / MINUTE);
    if (minutes < 60) {
      return resolve(
        msg`${plural(
          { count: minutes },
          {
            one: part`Next run in ${{ count: minutes }} minute`,
            other: part`Next run in ${{ count: minutes }} minutes`,
          },
        )}`,
      );
    }
    return resolve(
      msg`${plural(
        { count: Math.round(remaining / HOUR) },
        {
          one: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hour`,
          other: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hours`,
        },
      )}`,
    );
  }

  const time = next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return resolve(msg`Next run tomorrow at ${{ time }}`);
  if (days <= 7) {
    return resolve(
      msg`${select(
        { day: WEEKDAY_KEYS[next.getDay()] ?? "saturday" },
        {
          sunday: part`Next run next Sunday at ${{ time }}`,
          monday: part`Next run next Monday at ${{ time }}`,
          tuesday: part`Next run next Tuesday at ${{ time }}`,
          wednesday: part`Next run next Wednesday at ${{ time }}`,
          thursday: part`Next run next Thursday at ${{ time }}`,
          friday: part`Next run next Friday at ${{ time }}`,
          other: part`Next run next Saturday at ${{ time }}`,
        },
      )}`,
    );
  }
  const date = next.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(next.getFullYear() !== current.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return resolve(msg`Next run ${{ date }} at ${{ time }}`);
}

export const TRIGGER_SOURCE_LABELS = {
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
} as const satisfies Record<TriggerSourceKind, string>;

/**
 * One line per trigger: its source, then what it filters on, such as "Jira · Status equals Done",
 * and the factory a work item trigger feeds.
 */
export function formatTriggerSummary(
  trigger: Pick<Trigger, "source" | "filters"> & { readonly target?: Trigger["target"] },
  formatSchedule: (schedule: ScheduledTaskTimeSchedule) => string,
): string {
  const summary = formatTriggerSource(trigger, formatSchedule);
  const { target } = trigger;
  if (target?.type !== "work_item") return summary;
  return `${summary} → ${parseFactoryId(target.factoryId)?.name ?? target.factoryId}`;
}

function formatTriggerSource(
  trigger: Pick<Trigger, "source" | "filters">,
  formatSchedule: (schedule: ScheduledTaskTimeSchedule) => string,
): string {
  const { source, filters } = trigger;
  if (source.kind === "schedule") return formatSchedule(source.schedule);
  const label = TRIGGER_SOURCE_LABELS[source.kind];
  if (
    source.kind === "jira_query" ||
    source.kind === "gitlab_projects" ||
    source.kind === "issues" ||
    source.kind === "pull_requests"
  ) {
    const parts: Array<string> = [label];
    if ((source.kind === "issues" || source.kind === "pull_requests") && source.query) {
      parts.push(`"${source.query}"`);
    }
    if (source.kind === "gitlab_projects") {
      const count = source.projects.length;
      if (count > 0) parts.push(`${count} project${count === 1 ? "" : "s"}`);
      if (source.group !== undefined) parts.push(`group ${source.group}`);
    }
    parts.push(`every ${Math.round(source.everyMs / MINUTE)} minutes`);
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
