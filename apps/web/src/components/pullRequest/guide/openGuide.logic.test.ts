import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  guideShareUrl,
  isLegacyThreadDiffLink,
  readThreadGuideLink,
  resolveOpenGuideUrl,
  shownThreadGuideLink,
  withThreadGuideLink,
} from "./openGuide.logic";

function link(
  number: number,
  state: "open" | "merged",
  source: ThreadPullRequestLink["source"] = "manual",
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/web",
    number,
    url: `https://github.com/acme/web/pull/${number}`,
    source,
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      state,
      title: `PR ${number}`,
      headBranch: `branch-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
      syncedAt: "2026-01-01T00:00:00.000Z",
    },
    stack: null,
  };
}

const legacy = (number: number) => ({
  projectId: ProjectId.make("project"),
  repository: "acme/web",
  number,
  url: `https://github.com/acme/web/pull/${number}`,
});

describe("resolveOpenGuideUrl", () => {
  it("opens the pull request the thread details row shows", () => {
    expect(
      resolveOpenGuideUrl({
        pullRequests: [link(1, "merged"), link(2, "open")],
        linkedPullRequest: legacy(7),
        branchPullRequest: legacy(8),
      }),
    ).toBe("https://github.com/acme/web/pull/2");
  });

  it("falls back to the legacy link, then the branch's pull request", () => {
    expect(
      resolveOpenGuideUrl({ linkedPullRequest: legacy(7), branchPullRequest: legacy(8) }),
    ).toBe("https://github.com/acme/web/pull/7");
    expect(resolveOpenGuideUrl({ pullRequests: [], branchPullRequest: legacy(8) })).toBe(
      "https://github.com/acme/web/pull/8",
    );
  });

  it("has nothing to open without a pull request", () => {
    expect(
      resolveOpenGuideUrl({
        pullRequests: [link(3, "open", "stack-dismissed")],
        linkedPullRequest: null,
        branchPullRequest: null,
      }),
    ).toBeNull();
    expect(resolveOpenGuideUrl({})).toBeNull();
  });
});

describe("thread guide links", () => {
  const prUrl = "https://github.com/acme/web/pull/2";

  it("round-trips a pull request's guide and keeps other params", () => {
    const search = withThreadGuideLink("?prompt=hi", { guide: prUrl, expanded: true });
    expect(readThreadGuideLink(search)).toEqual({ guide: prUrl, expanded: true });
    expect(new URLSearchParams(search).get("prompt")).toBe("hi");
    expect(withThreadGuideLink(search, null)).toBe("?prompt=hi");
  });

  it("reads a bare ?guide as a request for the thread's pull request", () => {
    expect(readThreadGuideLink("?guide")).toEqual({ guide: "", expanded: false });
    expect(readThreadGuideLink("?expanded=true")).toBeNull();
  });

  it("reads a walkthrough link as a guide link, and writes it back as one", () => {
    const legacySearch = `?walkthrough=${encodeURIComponent(prUrl)}&expanded=true`;
    const asked = readThreadGuideLink(legacySearch);
    expect(asked).toEqual({ guide: prUrl, expanded: true });
    expect(isLegacyThreadDiffLink(legacySearch)).toBe(false);
    expect(withThreadGuideLink(legacySearch, asked)).toBe(
      `?guide=${encodeURIComponent(prUrl)}&expanded=true`,
    );
  });

  it("tells a thread diff walkthrough link apart, and drops it from the URL", () => {
    expect(isLegacyThreadDiffLink("?walkthrough=diff&expanded=true")).toBe(true);
    expect(isLegacyThreadDiffLink("?guide=diff")).toBe(false);
    expect(withThreadGuideLink("?walkthrough=diff&expanded=true", null)).toBe("");
  });

  it("names only a guide the panel shows", () => {
    const base = { pullRequestUrl: prUrl, maximized: true };
    const pullRequest = {
      id: "pull-request:p:acme%2Fweb:2" as const,
      kind: "pull-request" as const,
      projectId: "p",
      repository: "acme/web",
      number: 2,
    };
    expect(
      shownThreadGuideLink({
        ...base,
        maximized: false,
        activeSurface: { ...pullRequest, detailTab: "guide" },
      }),
    ).toEqual({ guide: prUrl, expanded: false });
    expect(
      shownThreadGuideLink({ ...base, activeSurface: { ...pullRequest, detailTab: "code" } }),
    ).toBeNull();
    expect(
      shownThreadGuideLink({
        ...base,
        pullRequestUrl: null,
        activeSurface: { ...pullRequest, detailTab: "guide" },
      }),
    ).toBeNull();
    expect(
      shownThreadGuideLink({ ...base, activeSurface: { id: "diff", kind: "diff" } }),
    ).toBeNull();
    expect(shownThreadGuideLink({ ...base, activeSurface: null })).toBeNull();
  });

  it("shares a thread's guide through the hosted thread link", () => {
    const search = `?guide=${encodeURIComponent(prUrl)}&expanded=true`;
    expect(
      guideShareUrl({
        href: `/env-1/thread-1${search}`,
        origin: "http://localhost:3000",
        threadRef: {
          environmentId: EnvironmentId.make("env-1"),
          threadId: ThreadId.make("thread-1"),
        },
        hostedAppUrl: "https://app.t3.codes",
      }),
    ).toBe(`https://app.t3.codes/threads/env-1/thread-1${search}`);
    expect(
      guideShareUrl({
        href: "/pull-requests?number=2&guide=true",
        origin: "http://localhost:3000",
        threadRef: null,
        hostedAppUrl: "https://app.t3.codes",
      }),
    ).toBe("http://localhost:3000/pull-requests?number=2&guide=true");
    expect(
      guideShareUrl({
        href: "/pull-requests?number=2&walkthrough=true",
        origin: "http://localhost:3000",
        threadRef: null,
        hostedAppUrl: "https://app.t3.codes",
      }),
    ).toBe("http://localhost:3000/pull-requests?number=2&guide=true");
  });
});
