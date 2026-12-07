import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Drops fork tables nothing reads since 028: the reverse lookup of each thread's Jira links,
 * whose rows 028 folded from the thread payloads they mirrored, and the removed issue breakdowns.
 * Migrations 007, 010 and 012 stay, because the ledger skips ids it recorded and a fresh install
 * runs them before this one.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS idx_fork_projection_thread_jira_issues_issue`;
  yield* sql`DROP TABLE IF EXISTS fork_projection_thread_jira_issues`;
  yield* sql`DROP INDEX IF EXISTS idx_fork_jira_breakdowns_issue`;
  yield* sql`DROP TABLE IF EXISTS fork_jira_breakdowns`;
});
