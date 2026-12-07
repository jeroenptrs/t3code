import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const JsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(JsonString);
const encodeJson = Schema.encodeEffect(JsonString);

interface OldJiraLink {
  readonly site: string;
  readonly key: string;
  readonly source: string;
  readonly linkedAt: string;
  readonly snapshot?: { readonly summary?: string } | null;
  readonly watch?: Record<string, unknown>;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A thread's `jiraIssues` folded into its neutral `issues` and `issueWatches`. A dismissed
 * branch link becomes nothing here; the branch table remembers it instead.
 */
function foldThread(thread: Json, projectId: unknown): Json {
  const { jiraIssues, ...rest } = thread;
  const old = (jiraIssues as ReadonlyArray<OldJiraLink>).filter(
    (link) => link.source !== "branch-dismissed",
  );
  const issues = Array.isArray(rest.issues) ? (rest.issues as ReadonlyArray<Json>) : [];
  const watches = Array.isArray(rest.issueWatches)
    ? (rest.issueWatches as ReadonlyArray<Json>)
    : [];
  const keyOf = (link: OldJiraLink) => {
    const host = link.site.trim().toLowerCase();
    return {
      tracker: "jira",
      host,
      scope: link.key.slice(0, link.key.lastIndexOf("-")).toUpperCase(),
      key: link.key,
    };
  };
  const linked = (link: OldJiraLink) =>
    issues.some(
      (issue) =>
        issue.tracker === "jira" &&
        String(issue.host).toLowerCase() === link.site.trim().toLowerCase() &&
        issue.key === link.key,
    );
  const added = old.filter((link) => !linked(link));
  return {
    ...rest,
    issues: [
      ...issues,
      ...added.map((link) => ({
        ...keyOf(link),
        projectId,
        url: `https://${link.site}/browse/${link.key}`,
        displayKey: link.key,
        title: link.snapshot?.summary?.trim() || link.key,
        source: link.source === "agent" ? "agent" : "manual",
        linkedAt: link.linkedAt,
      })),
    ],
    issueWatches: [
      ...watches,
      ...old.flatMap((link) =>
        link.watch === undefined ? [] : [{ ...keyOf(link), ...link.watch }],
      ),
    ],
  };
}

/** Every object under `value` that carries `jiraIssues`, folded; events nest the thread. */
function foldAll(value: unknown, projectId?: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => foldAll(entry, projectId));
  if (!isObject(value)) return value;
  const ownProjectId = value.projectId ?? projectId;
  const folded = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "jiraIssues" ? entry : foldAll(entry, ownProjectId),
    ]),
  );
  return Array.isArray(folded.jiraIssues) ? foldThread(folded, ownProjectId) : folded;
}

/**
 * Moves the fork's Jira thread links onto upstream's neutral issue links. Each thread's
 * `jiraIssues` becomes `issues` entries and `issueWatches`, and every key a link ever named is
 * recorded so the branch detector never links it again. Stored events get the same fold, and the
 * removed `thread.jira-issues-synced` type becomes `thread.issue-synced`. The old
 * `fork_projection_thread_jira_issues` table stays, unread.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_thread_branch_issue_keys (
      thread_id TEXT NOT NULL,
      site TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      PRIMARY KEY (thread_id, site, issue_key)
    )
  `;

  const threads = yield* sql<{
    readonly threadId: string;
    readonly projectId: string;
    readonly payload: string;
  }>`
    SELECT thread_id AS "threadId", project_id AS "projectId", payload_json AS payload
    FROM orchestration_v2_projection_threads
    WHERE json_type(payload_json, '$.jiraIssues') = 'array'
  `;
  for (const row of threads) {
    const thread = (yield* decodeJson(row.payload)) as Json;
    for (const link of thread.jiraIssues as ReadonlyArray<OldJiraLink>) {
      yield* sql`
        INSERT OR IGNORE INTO fork_thread_branch_issue_keys (thread_id, site, issue_key)
        VALUES (${row.threadId}, ${link.site.trim().toLowerCase()}, ${link.key})
      `;
    }
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${yield* encodeJson(foldThread(thread, row.projectId))}
      WHERE thread_id = ${row.threadId}
    `;
  }

  const events = yield* sql<{ readonly sequence: number; readonly payload: string }>`
    SELECT sequence, payload_json AS payload FROM orchestration_events
    WHERE instr(payload_json, '"jiraIssues"') > 0
  `;
  for (const row of events) {
    const payload = yield* encodeJson(foldAll(yield* decodeJson(row.payload)));
    if (payload === row.payload) continue;
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${payload} WHERE sequence = ${row.sequence}
    `;
  }
  yield* sql`
    UPDATE orchestration_events SET event_type = 'thread.issue-synced'
    WHERE event_type = 'thread.jira-issues-synced'
  `;
});
