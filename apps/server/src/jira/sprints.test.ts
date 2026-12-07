import type { JiraProjectSprint } from "@t3tools/contracts/jira";
import { describe, expect, it } from "@effect/vitest";

import {
  mergeProjectSprints,
  parseSprintSuggestion,
  sprintNameHasPrefix,
  sprintSuggestionPrefixes,
} from "./sprints.ts";

const sprint = (
  id: number,
  state: JiraProjectSprint["state"],
  dates: Partial<Pick<JiraProjectSprint, "startDate" | "endDate" | "completeDate">> = {},
): JiraProjectSprint => ({
  id,
  name: `Sprint ${id}`,
  state,
  startDate: null,
  endDate: null,
  completeDate: null,
  ...dates,
});

describe("parseSprintSuggestion", () => {
  it("strips Jira's highlighting, entities and the trailing id", () => {
    expect(
      parseSprintSuggestion({ value: "42", displayName: "<b>ABC</b> R&amp;D &quot;Q4&quot; (42)" }),
    ).toEqual({ id: 42, name: 'ABC R&D "Q4"' });
    expect(
      parseSprintSuggestion({ value: "7", displayName: "Tom&#39;s &lt;b&gt; sprint (7)" }),
    ).toEqual({ id: 7, name: "Tom's <b> sprint" });
  });

  it("keeps a trailing number in parentheses that is not the id", () => {
    expect(parseSprintSuggestion({ value: "42", displayName: "<b>Team</b> Phoenix (3)" })).toEqual({
      id: 42,
      name: "Team Phoenix (3)",
    });
  });

  it("rejects values that are not sprint ids", () => {
    for (const value of ["", "abc", "0", "-3", "1.5", "99999999999999999999"]) {
      expect(parseSprintSuggestion({ value, displayName: "Sprint" })).toBeNull();
    }
    expect(parseSprintSuggestion({ value: "5", displayName: "<b></b> (5)" })).toBeNull();
  });
});

describe("sprintSuggestionPrefixes", () => {
  it("asks for the project key, then each sprint name without its number, never a bare Sprint", () => {
    expect(
      sprintSuggestionPrefixes(
        "ABC",
        [
          { name: "Team Phoenix 23" },
          { name: "Team Phoenix 24" },
          { name: "42" },
          { name: "Sprint 7" },
          { name: "Q4" },
        ],
        3,
      ),
    ).toEqual(["ABC", "Team Phoenix", "Q"]);
  });
});

describe("sprintNameHasPrefix", () => {
  it("matches the prefix only as whole words of the name", () => {
    expect(sprintNameHasPrefix("ABC Sprint 3", "ABC")).toBe(true);
    expect(sprintNameHasPrefix("Board abc 3", "ABC")).toBe(true);
    expect(sprintNameHasPrefix("ABCD Sprint 3", "ABC")).toBe(false);
    expect(sprintNameHasPrefix("Team Phoenix 24", "Team Phoenix")).toBe(true);
    expect(sprintNameHasPrefix("Team Phoenixes 2", "Team Phoenix")).toBe(false);
    expect(sprintNameHasPrefix("Q4 (a+b) 1", "Q4 (a+b)")).toBe(true);
  });
});

describe("mergeProjectSprints", () => {
  it("keeps issue-known sprints, adds suggestion-only ones as future, and drops closed", () => {
    const merged = mergeProjectSprints(
      [
        sprint(5, "future", { startDate: "2026-11-02T00:00:00.000Z" }),
        sprint(3, "closed"),
        sprint(4, "active", { startDate: "2026-10-19T00:00:00.000Z" }),
        sprint(6, "future", { startDate: "2026-10-26T00:00:00.000Z" }),
      ],
      [
        { id: 4, name: "Renamed in autocomplete" },
        { id: 3, name: "Sprint 3" },
        { id: 9, name: "Empty sprint" },
        { id: 8, name: "Another empty" },
      ],
    );
    expect(merged.map(({ id, state, name }) => ({ id, state, name }))).toEqual([
      { id: 4, state: "active", name: "Sprint 4" },
      { id: 6, state: "future", name: "Sprint 6" },
      { id: 5, state: "future", name: "Sprint 5" },
      { id: 8, state: "future", name: "Another empty" },
      { id: 9, state: "future", name: "Empty sprint" },
    ]);
    expect(merged.at(-1)).toEqual({
      id: 9,
      name: "Empty sprint",
      state: "future",
      startDate: null,
      endDate: null,
      completeDate: null,
    });
  });
});
