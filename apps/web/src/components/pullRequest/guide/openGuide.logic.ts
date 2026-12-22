import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";

import { savedPullRequestDetailTab, type RightPanelSurface } from "../../../rightPanelStore";

/**
 * The pull request "Open review guide" takes a thread to: the one its details row shows, or null
 * when the thread has none.
 */
export function resolveOpenGuideUrl(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): string | null {
  return (
    resolveThreadCurrentPullRequestLink(thread.pullRequests ?? [])?.url ??
    thread.linkedPullRequest?.url ??
    thread.branchPullRequest?.url ??
    null
  );
}

/**
 * A guide named in a thread's URL: a pull request's URL for its Guide tab, or any other value for
 * the pull request "Open review guide" picks.
 */
export interface ThreadGuideLink {
  readonly guide: string;
  readonly expanded: boolean;
}

// The fork's removed walkthroughs were linked as `?walkthrough=<pull request URL>`, which now
// opens that pull request's guide, and as `?walkthrough=diff` for a thread's own diff.
const LEGACY_PARAM = "walkthrough";
const LEGACY_THREAD_DIFF = "diff";

/** True for a URL that still names its guide the old way, to be rewritten as `?guide`. */
export function hasLegacyGuideParam(search: string): boolean {
  return new URLSearchParams(search).has(LEGACY_PARAM);
}

/** True for a link to a thread diff walkthrough, which has no guide: it opens the Diff panel. */
export function isLegacyThreadDiffLink(search: string): boolean {
  const params = new URLSearchParams(search);
  return !params.has("guide") && params.get(LEGACY_PARAM) === LEGACY_THREAD_DIFF;
}

export function readThreadGuideLink(search: string): ThreadGuideLink | null {
  const params = new URLSearchParams(search);
  const guide = params.get("guide") ?? params.get(LEGACY_PARAM);
  if (guide === null) return null;
  const expanded = params.get("expanded");
  return { guide, expanded: expanded === "true" || expanded === "" };
}

/** The search string with `link` in place of whatever guide it named, other params kept. */
export function withThreadGuideLink(search: string, link: ThreadGuideLink | null): string {
  const params = new URLSearchParams(search);
  params.delete("guide");
  params.delete(LEGACY_PARAM);
  params.delete("expanded");
  if (link !== null) {
    params.set("guide", link.guide);
    if (link.expanded) params.set("expanded", "true");
  }
  const next = params.toString();
  return next === "" ? "" : `?${next}`;
}

export function threadGuideLinkKey(link: ThreadGuideLink | null): string {
  return link === null ? "" : `${link.guide}\u0000${link.expanded}`;
}

/**
 * The guide a thread's right panel shows, as its URL names it. A pull request without a URL to
 * name it by has no link.
 */
export function shownThreadGuideLink(input: {
  readonly activeSurface: RightPanelSurface | null;
  readonly pullRequestUrl: string | null;
  readonly maximized: boolean;
}): ThreadGuideLink | null {
  const surface = input.activeSurface;
  return surface?.kind === "pull-request" &&
    savedPullRequestDetailTab(surface.detailTab) === "guide" &&
    input.pullRequestUrl !== null
    ? { guide: input.pullRequestUrl, expanded: input.maximized }
    : null;
}

/**
 * The link "Copy link" hands out for the guide on screen, read from the URL that already names
 * it. A thread's goes through the hosted app, which offers every client, as copied thread links
 * do.
 */
export function guideShareUrl(input: {
  readonly href: string;
  readonly origin: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly hostedAppUrl: string;
}): string {
  const url = new URL(input.href, input.origin);
  // A page opened from an old link still names its guide the old way until its URL is rewritten.
  const legacy = url.searchParams.get(LEGACY_PARAM);
  if (legacy !== null) {
    url.searchParams.delete(LEGACY_PARAM);
    if (!url.searchParams.has("guide") && legacy !== LEGACY_THREAD_DIFF) {
      url.searchParams.set("guide", legacy);
    }
  }
  if (input.threadRef === null) return url.toString();
  return `${hostedThreadLink(input.threadRef, input.hostedAppUrl)}${url.search}`;
}
