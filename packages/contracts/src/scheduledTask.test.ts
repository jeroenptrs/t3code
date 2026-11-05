import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskSchedule,
  ScheduledTaskTriage,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";

const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
  });

  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

describe("ScheduledTaskUpsertSchedule", () => {
  it("accepts IANA time zones on fixed-time schedules and rejects unknown ones", () => {
    const fixedTime = { type: "fixed_time", timeOfDay: "09:00" };
    expect(decodeUpsertSchedule({ ...fixedTime, timeZone: "Europe/Amsterdam" })).toEqual({
      ...fixedTime,
      timeZone: "Europe/Amsterdam",
    });
    expect(() => decodeUpsertSchedule({ ...fixedTime, timeZone: "Mars/Olympus" })).toThrow();
  });
});

it.each([
  "literal",
  " ",
  "\t\n",
  "{{body.bad",
  "{{unknown.field}}",
  "{{body.issue..id}}",
  "{{body.issue. .id}}",
  "{{query.foo.}}",
  "{{query. }}",
])("rejects invalid dedupe template %s", (replayKey) => {
  expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
  expect(() =>
    decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
  ).toThrow();
});
it.each(["replayKey", "coalesceKey"])(
  "explains a %s without a placeholder instead of 'Expected <filter>'",
  (field) => {
    const decode = () => decodeUpsertSchedule({ type: "webhook", dedupe: { [field]: "links" } });
    expect(decode).toThrow(/placeholder/);
    expect(decode).toThrow(/\{\{body\.id\}\}/);
    expect(decode).not.toThrow(/Expected <filter>/);
  },
);
it("accepts dedupe templates whose key names contain spaces", () => {
  const dedupe = {
    replayKey: "{{query.pull request}}",
    coalesceKey: "pr-{{ body.pull request.id }}",
  };
  expect(decodeUpsertSchedule({ type: "webhook", dedupe })).toEqual({ type: "webhook", dedupe });
});
describe("webhook filters", () => {
  const accepts = (filters: unknown) => {
    try {
      decodeUpsertSchedule({ type: "webhook", filters });
      return true;
    } catch {
      return false;
    }
  };

  it("rejects empty or unknown paths, unknown ops, and values that do not fit the op", () => {
    expect(accepts([{ path: "", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "  ", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "request", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "header.x-github-event", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: "opened" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: [] }])).toBe(false);
    for (const value of ["", " opened", "opened ", "a,b"]) {
      expect(accepts([{ path: "body.action", op: "in", value: [value] }])).toBe(false);
    }
    expect(accepts([{ path: "body.label.name", op: "in", value: ["needs review"] }])).toBe(true);
    expect(accepts([{ path: "body.action", op: "equals" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "matches", value: "^opened$" }])).toBe(false);
  });

  it("takes only one-level event fields on event schedules, and none on manual", () => {
    const acceptsEvent = (type: string, filters: unknown) => {
      try {
        decodeUpsertSchedule({ type, filters });
        return true;
      } catch {
        return false;
      }
    };
    for (const type of ["jira", "gitlab", "slack"]) {
      expect(acceptsEvent(type, [{ path: "event.status", op: "equals", value: "Done" }])).toBe(
        true,
      );
      expect(acceptsEvent(type, [{ path: "body.action", op: "exists" }])).toBe(false);
      expect(acceptsEvent(type, [{ path: "event.issue.key", op: "exists" }])).toBe(false);
    }
    expect(decodeUpsertSchedule({ type: "manual", filters: [] })).toEqual({ type: "manual" });
  });
});

describe("ScheduledTaskTriage", () => {
  const decodeTriage = Schema.decodeUnknownSync(ScheduledTaskTriage);

  it("requires a label only for the label fallback", () => {
    expect(decodeTriage({ fallback: "ask" })).toEqual({ fallback: "ask" });
    expect(decodeTriage({ fallback: "label", label: "needs-triage" })).toEqual({
      fallback: "label",
      label: "needs-triage",
    });
    expect(() => decodeTriage({ fallback: "label" })).toThrow(/triage label is required/);
    expect(() => decodeTriage({ fallback: "label", label: "  " })).toThrow();
  });
});
