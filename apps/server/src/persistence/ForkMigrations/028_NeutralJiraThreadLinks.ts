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
  readonly snapshot?: { readonly summary?: unknown } | null;
  readonly watch?: Record<string, unknown>;
}

type Json = Record<string, unknown>;

const JIRA_KEY = /^([A-Z][A-Z0-9_]+)-[1-9]\d*$/;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOldLink = (value: unknown): value is OldJiraLink =>
  isObject(value) &&
  typeof value.site === "string" &&
  value.site.trim() !== "" &&
  typeof value.key === "string" &&
  JIRA_KEY.test(value.key) &&
  typeof value.source === "string" &&
  typeof value.linkedAt === "string" &&
  (value.watch === undefined || isObject(value.watch));

/**
 * The thread's links as this migration reads them, or null when `jiraIssues` is not the fork's
 * link list. Null leaves the payload as it is rather than failing every later start.
 */
function oldLinksOf(thread: Json): ReadonlyArray<OldJiraLink> | null {
  const links = thread.jiraIssues;
  return Array.isArray(links) && links.every(isOldLink) ? links : null;
}

const hostOf = (link: OldJiraLink) => link.site.trim().toLowerCase();

const keyOf = (link: OldJiraLink) => ({
  tracker: "jira",
  host: hostOf(link),
  scope: JIRA_KEY.exec(link.key)![1]!,
  key: link.key,
});

/** Compared as `threadIssueKeyOf` compares a thread's links. */
const sameIssue = (entry: Json, link: OldJiraLink) =>
  entry.tracker === "jira" &&
  typeof entry.host === "string" &&
  entry.host.trim().toLowerCase() === hostOf(link) &&
  typeof entry.key === "string" &&
  entry.key.trim() === link.key;

/**
 * A thread's `jiraIssues` folded into its neutral `issues` and `issueWatches`. A dismissed
 * branch link becomes nothing here; the branch table remembers it instead. An issue the thread
 * already links or watches keeps its existing entry.
 */
function foldThread(thread: Json, links: ReadonlyArray<OldJiraLink>, projectId: string): Json {
  const { jiraIssues: _, ...rest } = thread;
  const issues: Array<Json> = Array.isArray(rest.issues) ? [...(rest.issues as Array<Json>)] : [];
  const watches: Array<Json> = Array.isArray(rest.issueWatches)
    ? [...(rest.issueWatches as Array<Json>)]
    : [];
  for (const link of links) {
    if (link.source === "branch-dismissed") continue;
    if (!issues.some((issue) => sameIssue(issue, link))) {
      const summary = typeof link.snapshot?.summary === "string" ? link.snapshot.summary : "";
      issues.push({
        ...keyOf(link),
        projectId,
        url: `https://${hostOf(link)}/browse/${link.key}`,
        displayKey: link.key,
        title: summary.trim() || link.key,
        source: link.source === "agent" ? "agent" : "manual",
        linkedAt: link.linkedAt,
      });
    }
    if (link.watch !== undefined && !watches.some((watch) => sameIssue(watch, link))) {
      watches.push({ ...keyOf(link), ...link.watch });
    }
  }
  return { ...rest, issues, issueWatches: watches };
}

/**
 * Moves `jiraIssues` onto neutral `issues` and `issueWatches` in thread projections and in the
 * stored thread events that carry the thread as their payload, renames the old sync event, and
 * records every key a link named so the branch detector never links it again.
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
    const thread = yield* decodeJson(row.payload);
    const links = isObject(thread) ? oldLinksOf(thread) : null;
    if (!isObject(thread) || links === null) continue;
    for (const link of links) {
      yield* sql`
        INSERT OR IGNORE INTO fork_thread_branch_issue_keys (thread_id, site, issue_key)
        VALUES (${row.threadId}, ${hostOf(link)}, ${link.key})
      `;
    }
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${yield* encodeJson(foldThread(thread, links, row.projectId))}
      WHERE thread_id = ${row.threadId}
    `;
  }

  // Thread events carry the thread itself as the payload. `instr` keeps `json_type` off every
  // other event, and a nested `jiraIssues`, such as a tool's input, is not a thread's.
  const events = yield* sql<{ readonly sequence: number; readonly payload: string }>`
    SELECT sequence, payload_json AS payload FROM orchestration_events
    WHERE aggregate_kind = 'thread'
      AND instr(payload_json, '"jiraIssues"') > 0
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.jiraIssues') = 'array'
  `;
  for (const row of events) {
    const thread = yield* decodeJson(row.payload);
    const links = isObject(thread) ? oldLinksOf(thread) : null;
    if (!isObject(thread) || links === null || typeof thread.projectId !== "string") continue;
    yield* sql`
      UPDATE orchestration_events
      SET payload_json = ${yield* encodeJson(foldThread(thread, links, thread.projectId))}
      WHERE sequence = ${row.sequence}
    `;
  }
  yield* sql`
    UPDATE orchestration_events SET event_type = 'thread.issue-synced'
    WHERE event_type = 'thread.jira-issues-synced'
  `;
});
