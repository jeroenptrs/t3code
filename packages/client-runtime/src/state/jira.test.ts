import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { JIRA_NOT_CONFIGURED, jiraIssueUrl, resolveJiraCapabilities } from "./jira.ts";

const SITE = "acme.atlassian.net";

describe("jiraIssueUrl", () => {
  it("links to the issue's browse page", () => {
    expect(jiraIssueUrl({ site: SITE, key: "ABC-1" })).toBe(
      "https://acme.atlassian.net/browse/ABC-1",
    );
  });
});

describe("resolveJiraCapabilities", () => {
  const configured = { ...JIRA_NOT_CONFIGURED, configured: true };

  it("is unknown until the server first answers", () => {
    expect(resolveJiraCapabilities(AsyncResult.initial(true))).toBeNull();
  });

  it("treats a failure, such as a server that predates Jira, as not configured", () => {
    expect(resolveJiraCapabilities(AsyncResult.failure(Cause.die("unknown method")))).toEqual(
      JIRA_NOT_CONFIGURED,
    );
  });

  it("keeps the last answer through a later failure", () => {
    const previous = Option.some(AsyncResult.success(configured));
    expect(
      resolveJiraCapabilities(AsyncResult.failureWithPrevious(Cause.die("offline"), { previous })),
    ).toEqual(configured);
  });
});
