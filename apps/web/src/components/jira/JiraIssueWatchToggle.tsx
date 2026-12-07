import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { JIRA_ISSUE_TRACKER_KIND, type ThreadIssueWatch } from "@t3tools/contracts/jira";
import { threadIssueKeysEqual, type ThreadIssueKey } from "@t3tools/contracts/issue";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { EyeIcon, EyeOffIcon } from "lucide-react";

import { jiraWatchControl } from "~/hooks/jiraWatchControl";
import { useJiraCapabilities } from "~/state/jira";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * Starts or stops the server watching a Jira issue the thread links, for the thread's agent.
 * Nothing for any other tracker, or where the session can neither change nor see a watch.
 */
export function JiraIssueWatchToggle({
  environmentId,
  thread,
  issueKey,
}: {
  environmentId: EnvironmentId;
  thread: {
    readonly id: ThreadId;
    readonly issueWatches?: ReadonlyArray<ThreadIssueWatch> | undefined;
  };
  issueKey: ThreadIssueKey;
}) {
  const gt = useGT();
  const capabilities = useJiraCapabilities(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const watch = useAtomCommand(threadEnvironment.watchIssue, { reportFailure: true });
  if (issueKey.tracker !== JIRA_ISSUE_TRACKER_KIND) return null;
  const watching = (thread.issueWatches ?? []).some((entry) =>
    threadIssueKeysEqual(entry, issueKey),
  );
  const control = jiraWatchControl({
    site: issueKey.host,
    watching,
    canOperate,
    identities: capabilities?.identities ?? [],
  });
  if (control === "none") return null;
  const label = watching
    ? gt`Watching: the agent wakes on new comments, status and assignee changes`
    : gt`Watch for changes: wake the agent on new comments, status and assignee changes`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          className="group/watch"
          aria-label={watching ? gt`Stop watching` : gt`Watch for changes`}
          aria-pressed={watching}
          disabled={control === "indicator"}
          onClick={() =>
            void watch({
              environmentId,
              input: { threadId: thread.id, ...issueKey, watching: !watching },
            })
          }
        />
      }
      label={label}
    >
      {watching && control === "stop" ? (
        <>
          <EyeIcon aria-hidden className="size-3.5 group-hover/watch:hidden" />
          <EyeOffIcon aria-hidden className="hidden size-3.5 group-hover/watch:block" />
        </>
      ) : (
        <EyeIcon aria-hidden className="size-3.5" />
      )}
    </SharedTooltipTrigger>
  );
}
