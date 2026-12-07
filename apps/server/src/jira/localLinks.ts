import {
  JiraError,
  type JiraIssueKey,
  type JiraLinkedPullRequest,
  JIRA_ISSUE_TRACKER_KIND,
  ThreadIssueWatch,
  jiraProjectKeyOf,
} from "@t3tools/contracts/jira";
import { PullRequestState } from "@t3tools/contracts/pullRequest";
import { type ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { jiraIssueKeyFromBranch, parseJiraIssueKeysFrom } from "./issueKeys.ts";
import { listLinkedIssueThreads } from "../issue/linkedThreads.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const decodeThreadBranches = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      projectId: ProjectId,
      branch: Schema.String,
      linkedKeys: Schema.fromJsonString(Schema.Array(Schema.String)),
      handledKeys: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
);
const decodeActiveLinks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      site: Schema.String,
      key: Schema.String,
      watch: Schema.NullOr(Schema.fromJsonString(ThreadIssueWatch)),
    }),
  ),
);
const isPullRequestState = Schema.is(PullRequestState);

const localReadFailed = (what: string) => () =>
  new JiraError({ reason: "unavailable", message: `Could not load ${what}.` });

/** Threads linked to the issue, most recently updated first, as the neutral issue panel lists them. */
export const listJiraIssueLinkedThreads = (input: JiraIssueKey) =>
  listLinkedIssueThreads({
    tracker: IssueTrackerKind.make(JIRA_ISSUE_TRACKER_KIND),
    host: input.site,
    scope: jiraProjectKeyOf(input.key),
    key: input.key,
  }).pipe(
    Effect.map(({ threads }) =>
      threads.map(({ id, projectId, title, archivedAt }) => ({ id, projectId, title, archivedAt })),
    ),
    Effect.mapError(localReadFailed("the threads linked to this issue")),
  );

/**
 * Branches of threads that are neither archived nor deleted, one thread or all of them, each with
 * the Jira keys it links on `site` and the keys its branch already named, which the branch
 * detector never links again.
 */
export const listThreadBranchesForJira = Effect.fn("listThreadBranchesForJira")(
  function* (site: string, threadId: ThreadId | null) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      SELECT t.thread_id AS "threadId", t.project_id AS "projectId",
        json_extract(t.payload_json, '$.branch') AS branch,
        (
          SELECT json_group_array(json_extract(link.value, '$.key'))
          FROM json_each(t.payload_json, '$.issues') AS link
          WHERE json_extract(link.value, '$.tracker') = ${JIRA_ISSUE_TRACKER_KIND}
            AND json_extract(link.value, '$.host') = ${site}
        ) AS "linkedKeys",
        (
          SELECT json_group_array(handled.issue_key)
          FROM fork_thread_branch_issue_keys AS handled
          WHERE handled.thread_id = t.thread_id AND handled.site = ${site}
        ) AS "handledKeys"
      FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND json_extract(t.payload_json, '$.branch') IS NOT NULL${
          threadId === null ? sql`` : sql` AND t.thread_id = ${threadId}`
        }
    `;
    return yield* decodeThreadBranches(rows);
  },
  Effect.mapError(localReadFailed("thread branches")),
);

/** Records that a thread's branch named the key, so the branch detector leaves it alone after. */
export const recordBranchIssueKey = Effect.fn("recordBranchIssueKey")(
  function* (threadId: ThreadId, site: string, key: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO fork_thread_branch_issue_keys (thread_id, site, issue_key)
      VALUES (${threadId}, ${site}, ${key})
    `;
  },
  Effect.mapError(localReadFailed("thread branches")),
);

/** Jira links on threads that are neither archived nor deleted, with the thread's title and the link's watch. */
export const listActiveThreadJiraLinks = Effect.fn("listActiveThreadJiraLinks")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      SELECT t.thread_id AS "threadId", t.title,
        json_extract(link.value, '$.host') AS site,
        json_extract(link.value, '$.key') AS key,
        (
          SELECT watch.value FROM json_each(t.payload_json, '$.issueWatches') AS watch
          WHERE json_extract(watch.value, '$.tracker') = ${JIRA_ISSUE_TRACKER_KIND}
            AND json_extract(watch.value, '$.host') = json_extract(link.value, '$.host')
            AND json_extract(watch.value, '$.key') = json_extract(link.value, '$.key')
        ) AS watch
      FROM orchestration_v2_projection_threads AS t
      JOIN json_each(t.payload_json, '$.issues') AS link
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND json_extract(link.value, '$.tracker') = ${JIRA_ISSUE_TRACKER_KIND}
    `.pipe(NodeSqliteClient.readOnly);
    return yield* decodeActiveLinks(rows);
  },
  Effect.mapError(localReadFailed("linked Jira issues")),
);

interface PullRequestLinkRow {
  readonly threadId: ThreadId;
  readonly host: string | null;
  readonly repository: string | null;
  readonly number: number | null;
  readonly url: string | null;
  readonly title: string | null;
  readonly headBranch: string | null;
  readonly state: string | null;
}

/**
 * Pull requests T3 already tracks whose head branch or title names the issue, one entry per
 * pull request with every thread that links it. SQL narrows to links whose title or branch
 * contains the key, case-insensitively; the exact key parse runs here. Only synced links carry
 * a title and branch, and pull request descriptions are not stored, so neither is searched.
 */
export const listJiraIssuePullRequests = Effect.fn("listJiraIssuePullRequests")(
  function* (input: JiraIssueKey) {
    const sql = yield* SqlClient.SqlClient;
    // A `_` in a project key is a LIKE wildcard, which only widens this narrowing; the exact
    // parse below decides.
    const pattern = `%${input.key}%`;
    const rows = yield* sql<PullRequestLinkRow>`
      SELECT t.thread_id AS "threadId",
        json_extract(link.value, '$.host') AS host,
        json_extract(link.value, '$.repository') AS repository,
        json_extract(link.value, '$.number') AS number,
        json_extract(link.value, '$.url') AS url,
        json_extract(link.value, '$.snapshot.title') AS title,
        json_extract(link.value, '$.snapshot.headBranch') AS "headBranch",
        json_extract(link.value, '$.snapshot.state') AS state
      FROM orchestration_v2_projection_threads AS t
      JOIN json_each(t.payload_json, '$.pullRequests') AS link
      WHERE t.deleted_at IS NULL
        AND json_extract(link.value, '$.source') != 'stack-dismissed'
        AND (
          json_extract(link.value, '$.snapshot.title') LIKE ${pattern}
          OR json_extract(link.value, '$.snapshot.headBranch') LIKE ${pattern}
        )
      ORDER BY t.updated_at DESC, t.thread_id ASC
    `;
    return groupPullRequests(rows, input.key);
  },
  Effect.mapError(localReadFailed("the pull requests for this issue")),
);

const groupPullRequests = (
  rows: ReadonlyArray<PullRequestLinkRow>,
  issueKey: string,
): Array<JiraLinkedPullRequest> => {
  const byKey = new Map<string, JiraLinkedPullRequest & { threadIds: Array<ThreadId> }>();
  for (const row of rows) {
    if (
      row.host === null ||
      row.repository === null ||
      row.number === null ||
      row.url === null ||
      row.title === null
    ) {
      continue;
    }
    const mentions =
      (row.headBranch !== null && jiraIssueKeyFromBranch(row.headBranch) === issueKey) ||
      parseJiraIssueKeysFrom([row.title]).includes(issueKey);
    if (!mentions) continue;
    const key = normalizeThreadPullRequestKey({
      host: row.host,
      repository: row.repository,
      number: row.number,
      url: row.url,
    });
    const id = `${key.host}\u0000${key.repository}\u0000${key.number}`;
    const existing = byKey.get(id);
    if (existing !== undefined) {
      if (!existing.threadIds.includes(row.threadId)) existing.threadIds.push(row.threadId);
      continue;
    }
    byKey.set(id, {
      host: row.host,
      repository: row.repository,
      number: row.number,
      url: row.url,
      title: row.title,
      state: isPullRequestState(row.state) ? row.state : null,
      headBranch: row.headBranch,
      threadIds: [row.threadId],
    });
  }
  return [...byKey.values()];
};
