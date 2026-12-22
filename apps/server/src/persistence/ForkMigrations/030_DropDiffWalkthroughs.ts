import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Drops the table of the removed diff walkthroughs, which upstream's review guides replace.
 * Migrations 005 and 006 stay, because the ledger skips ids it recorded and a fresh install runs
 * them before this one.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_diff_walkthroughs`;
});
