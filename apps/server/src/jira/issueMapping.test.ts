import { describe, expect, it } from "@effect/vitest";

import { markdownToJiraAdf, toIssueSummary, toTransition } from "./issueMapping.ts";

describe("toIssueSummary", () => {
  it("maps a full issue, keying status off its category", () => {
    expect(
      toIssueSummary(
        {
          id: "10001",
          key: "ABC-12",
          fields: {
            summary: "Fix the login",
            status: { name: "Code Review", statusCategory: { key: "indeterminate" } },
            issuetype: { name: "Bug" },
            parent: { id: "10000", key: "ABC-1", fields: { summary: "Login epic" } },
            priority: { name: "High" },
            assignee: {
              accountId: "acc-1",
              displayName: "Ada",
              avatarUrls: { "48x48": "https://avatar/48", "24x24": "https://avatar/24" },
            },
            updated: "2026-10-01T12:34:56.789+0200",
            labels: ["backend", "", 7, "agent"],
          },
        },
        { site: "acme.atlassian.net" },
      ),
    ).toEqual({
      site: "acme.atlassian.net",
      key: "ABC-12",
      url: "https://acme.atlassian.net/browse/ABC-12",
      summary: "Fix the login",
      status: "Code Review",
      statusCategory: "in-progress",
      issueType: "Bug",
      parentKey: "ABC-1",
      priority: "High",
      assignee: { accountId: "acc-1", displayName: "Ada", avatarUrl: "https://avatar/48" },
      updated: "2026-10-01T10:34:56.789Z",
      labels: ["backend", "agent"],
    });
  });

  it("maps status categories and tolerates missing optional fields", () => {
    const summary = (category: string | undefined) =>
      toIssueSummary(
        {
          id: "1",
          key: "ABC-1",
          fields: {
            summary: "S",
            status: { name: "X", statusCategory: { key: category } },
            assignee: null,
            priority: null,
          },
        },
        { site: "acme.atlassian.net" },
      );
    expect(summary("new").statusCategory).toBe("todo");
    expect(summary("indeterminate").statusCategory).toBe("in-progress");
    expect(summary("done").statusCategory).toBe("done");
    expect(summary(undefined).statusCategory).toBe("todo");

    const bare = summary("done");
    expect(bare.assignee).toBeNull();
    expect(bare.priority).toBeNull();
    expect(bare.issueType).toBeNull();
    expect(bare.parentKey).toBeNull();
    expect(bare.updated).toBeNull();
    expect(bare.labels).toEqual([]);
  });

  it("prefers the untranslated status and issue type names over the profile language's", () => {
    const summary = toIssueSummary(
      {
        id: "1",
        key: "ABC-1",
        fields: {
          status: {
            name: "待办",
            untranslatedName: "To Do",
            statusCategory: { key: "new" },
          },
          issuetype: { name: "缺陷", untranslatedName: "Bug" },
        },
      },
      { site: "acme.atlassian.net" },
    );
    expect([summary.status, summary.issueType]).toEqual(["To Do", "Bug"]);

    const untranslated = toIssueSummary(
      { id: "1", key: "ABC-1", fields: { status: { name: "待办" }, issuetype: { name: "任务" } } },
      { site: "acme.atlassian.net" },
    );
    expect([untranslated.status, untranslated.issueType]).toEqual(["待办", "任务"]);

    expect(
      toTransition({ id: "11", name: "Start", to: { name: "进行中", untranslatedName: "Doing" } })
        .toStatus,
    ).toBe("Doing");
  });
});

describe("markdownToJiraAdf", () => {
  it("keeps a single newline as a hard break, except in a code block", () => {
    expect(markdownToJiraAdf("First line\n**second** line\n\n```\na\nb\n```").content).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "First line" },
          { type: "hardBreak" },
          { type: "text", text: "second", marks: [{ type: "strong" }] },
          { type: "text", text: " line" },
        ],
      },
      { type: "codeBlock", content: [{ type: "text", text: "a\nb" }] },
    ]);
  });


  it("keeps a link Jira cannot open as text, so the whole write is not refused", () => {
    expect(
      markdownToJiraAdf("See [readme](./README.md) and **[docs](https://example.com/d)**.").content,
    ).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "See " },
          { type: "text", text: "readme (./README.md)" },
          { type: "text", text: " and " },
          {
            type: "text",
            text: "docs",
            marks: expect.arrayContaining([
              { type: "link", attrs: { href: "https://example.com/d" } },
            ]),
          },
          { type: "text", text: "." },
        ],
      },
    ]);
  });
});
