import { JiraError, JIRA_ISSUE_TRACKER_KIND, ThreadIssueWatch } from "@t3tools/contracts/jira";
import { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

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

const localReadFailed = (what: string) => () =>
  new JiraError({ reason: "unavailable", message: `Could not load ${what}.` });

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
