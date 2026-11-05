import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ScheduledTaskSchedule,
  ScheduledTaskTriage,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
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

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("WebhookFilterPath", () => {
  it.each(["body", "headers.x-event", "body.items[].name", "body.[].id"])(
    "accepts valid filter path %s",
    (path) => {
      expect(decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] })).toEqual({
        type: "webhook",
        filters: [{ path, op: "exists" }],
      });
    },
  );

  it.each(["body.", "body..action", "body.action.", "query.", "body.a. .b", "unknown.action"])(
    "rejects invalid filter path %s on save",
    (path) => {
      expect(() =>
        decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] }),
      ).toThrow();
    },
  );

  it.each(["body..action", "body.action."])("keeps legacy filter path %s readable", (path) => {
    expect(
      decodeSchedule({ type: "webhook", signature: null, filters: [{ path, op: "exists" }] }),
    ).toEqual({
      type: "webhook",
      signature: null,
      filters: [{ path, op: "exists" }],
    });
  });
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
    expect(acceptsEvent(type, [{ path: "event.status", op: "equals", value: "Done" }])).toBe(true);
    expect(acceptsEvent(type, [{ path: "body.action", op: "exists" }])).toBe(false);
    expect(acceptsEvent(type, [{ path: "event.issue.key", op: "exists" }])).toBe(false);
  }
  expect(decodeUpsertSchedule({ type: "manual", filters: [] })).toEqual({ type: "manual" });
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
