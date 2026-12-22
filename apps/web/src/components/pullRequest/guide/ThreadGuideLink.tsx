import { projectChangeRequestUrl } from "@t3tools/client-runtime/change-request-links";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";

import { useOpenPullRequestGuide } from "../../../lib/openPullRequestLink";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../../rightPanelStore";
import {
  readThreadShell,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
} from "../../../state/entities";
import { isThreadRoutePathname } from "../../../threadRoutes";
import {
  hasLegacyGuideParam,
  isLegacyThreadDiffLink,
  readThreadGuideLink,
  resolveOpenGuideUrl,
  shownThreadGuideLink,
  threadGuideLinkKey,
  withThreadGuideLink,
  type ThreadGuideLink as Link,
} from "./openGuide.logic";

/**
 * Keeps `?guide` in a thread's URL naming the review guide its right panel shows, and opens the
 * one a link names. Mount it keyed by thread, so a new thread starts from its own URL.
 */
export function ThreadGuideLink({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const navigate = useNavigate();
  const location = useLocation({
    select: (current) => ({ pathname: current.pathname, search: current.searchStr }),
    structuralSharing: true,
  });
  const projects = useProjects();
  const projectsKnown = useAllEnvironmentShellsBootstrapped();
  const openPullRequestGuide = useOpenPullRequestGuide();
  const activeSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, threadRef),
  );
  const maximized = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).maximized === true,
  );
  const pullRequestProject =
    activeSurface?.kind === "pull-request"
      ? projects.find(
          (project) =>
            project.id === activeSurface.projectId &&
            project.environmentId === (activeSurface.environmentId ?? threadRef.environmentId),
        )
      : undefined;
  // The canonical URL, so a link carries no anchor the panel would reveal again.
  const pullRequestUrl =
    activeSurface?.kind === "pull-request"
      ? (projectChangeRequestUrl(
          pullRequestProject?.repositoryIdentity,
          activeSurface.repository,
          activeSurface.number,
        ) ??
        activeSurface.url ??
        null)
      : null;
  const shown = shownThreadGuideLink({ activeSurface, pullRequestUrl, maximized });
  const shownKey = threadGuideLinkKey(shown);
  // The last URL value the panel and the URL agreed on. A different one came from a link.
  const synced = useRef<string | null>(null);

  const open = (link: Link, search: string): "opened" | "nothing" | "pending" => {
    if (isLegacyThreadDiffLink(search)) {
      useRightPanelStore.getState().open(threadRef, "diff");
      return "nothing";
    }
    let url: string | null = link.guide;
    if (!URL.canParse(url)) {
      const thread = readThreadShell(threadRef);
      if (thread === null) return "pending";
      url = resolveOpenGuideUrl(thread);
    }
    if (url === null) return "nothing";
    // Projects still loading may yet resolve the pull request.
    if (!openPullRequestGuide(threadRef, url)) return projectsKnown ? "nothing" : "pending";
    if (link.expanded) useRightPanelStore.getState().setMaximized(threadRef, true);
    return "opened";
  };

  // Takes what changed as arguments; `open` reads `projectsKnown` too, since a link to a pull
  // request waits for the projects that resolve it.
  const sync = useEffectEvent(
    (pathname: string, search: string, shownKey: string, _projectsKnown: boolean) => {
      // A pending navigation shows the next location while the params still name this thread.
      if (!isThreadRoutePathname(pathname, threadRef)) return;
      const asked = readThreadGuideLink(search);
      const askedKey = threadGuideLinkKey(asked);
      if (askedKey === shownKey) {
        synced.current = askedKey;
        // A legacy param that names the shown guide is rewritten as `?guide` below.
        if (!hasLegacyGuideParam(search)) return;
      } else if (asked !== null && askedKey !== synced.current) {
        const result = open(asked, search);
        if (result === "pending") return;
        synced.current = askedKey;
        // The panel catches up with what was opened; a link with no guide leaves the URL now.
        if (result === "opened") return;
      }
      synced.current = shownKey;
      void navigate({ href: `${pathname}${withThreadGuideLink(search, shown)}`, replace: true });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the shown guide into the router URL, and opens the one a link names
  useEffect(
    () => sync(location.pathname, location.search, shownKey, projectsKnown),
    [location.pathname, location.search, projectsKnown, shownKey],
  );

  return null;
}
