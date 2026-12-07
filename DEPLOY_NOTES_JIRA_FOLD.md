# Deploy notes: Jira folded into the neutral issue model

Take a consistent backup of `statev2.sqlite` before the new server starts. The first start rewrites stored thread data and drops two tables, and the old build cannot run on the result. The only rollback is a restore from that backup.

## What changes for a deployed server

- Jira thread links move from the fork's `jiraIssues` field to upstream's neutral `issues` field. Jira watches move to the fork field `issueWatches`.
- Stored events get the same rewrite. The stored event type `thread.jira-issues-synced` becomes `thread.issue-synced`.
- The tables `fork_projection_thread_jira_issues` and `fork_jira_breakdowns` are dropped.
- Sprint planning, issue breakdown, sprint and story point fields, and the fork's Jira issue page are gone.
- Several Jira MCP tools are renamed or removed. Prompts and instructions outside this repo that name them need edits.
- No `T3CODE_JIRA_*` variable changes.

## Before you deploy

The database is `<T3 home>/userdata/statev2.sqlite`. The T3 home is `~/.t3` unless the server runs with another base directory. The database runs in WAL mode, so recent writes can sit in `statev2.sqlite-wal` until a checkpoint.

To back up while the old server still runs, make a snapshot through SQLite. Never copy the three files with `cp` while the server runs.

1. Pick a backup path outside the T3 home, for example `/var/backups/t3/statev2-before-jira-fold.sqlite`.
2. If the `sqlite3` CLI is installed, run `sqlite3 'file:<T3 home>/userdata/statev2.sqlite?mode=ro' ".backup '<backup path>'"`.
3. If it is not, run this with Node 22.5 or later:

   ```sh
   node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1],{readOnly:true});db.prepare("VACUUM INTO ?").run(process.argv[2]);db.close()' '<T3 home>/userdata/statev2.sqlite' '<backup path>'
   ```

4. Run `chmod 600 '<backup path>'`. The file holds every thread and message.

To back up after the old server stops, copy `statev2.sqlite`, `statev2.sqlite-wal`, and `statev2.sqlite-shm` together into one backup folder. Copy all three or none.

Copy `<T3 home>/userdata/secrets` and `<T3 home>/userdata/settings.json` too if you want a full restore point. The migrations do not touch them.

Record these counts on the backup, to compare after the deploy:

```sql
SELECT COUNT(*) FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.jiraIssues') l
WHERE json_extract(l.value, '$.source') <> 'branch-dismissed';
SELECT COUNT(*) FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.jiraIssues') l
WHERE json_type(l.value, '$.watch') = 'object';
SELECT MAX(migration_id) FROM fork_sql_migrations;
```

The last query must return 27. If it returns less, the database skipped fork releases, and the deploy also runs the fork migrations in between. If it returns more than 27, stop: the database ran a fork build newer than `jeroen/dev` at `11f2c3338fd`, and 28 and 29 would be skipped.

## Deploy order

1. Stop the old server.
2. Take the backup if you did not take one while it ran.
3. Start the new server build.
4. Confirm the migration as described in the next section.
5. Ship the desktop and mobile builds from the same commit. The web client that this server serves updates when users reload.

Older clients can connect to the new server. These parts of an older client break until it updates:

- Its Jira issue page, saved filter views, JQL search, sprint planning, and breakdown buttons call RPCs the new server no longer has. Each call fails.
- It does not show Jira links in its Jira section, because the server no longer sends `jiraIssues`. It shows them in its neutral issue links, if that build shows neutral links.
- Its Jira link, unlink, and watch actions send command types the server rejects.
- It cannot decode an issue-creation proposal the new server records, or the issue list of a Jira query trigger, because those no longer carry sprint and story point fields that the old client requires.

A new client that connects to a server still on the old build does not show that server's Jira links, and its watch actions fail. Update the server first.

## First start

The server runs upstream migrations first. This branch adds none. Then it runs fork migrations 28 and 29 in one SQLite transaction, together with their rows in the fork ledger `fork_sql_migrations`. A crash or error leaves the database as it was before, and the next start runs them again. The database layer finishes the migrations before any service uses the database.

Fork migration 28 does this:

1. It creates `fork_thread_branch_issue_keys`.
2. It moves each thread's `jiraIssues` into `issues` and `issueWatches` in `orchestration_v2_projection_threads`.
3. It records every key a link named in `fork_thread_branch_issue_keys`, so the branch detector never links a dismissed key again.
4. It makes the same move in every stored thread event whose payload is the thread.
5. It renames the stored event type `thread.jira-issues-synced` to `thread.issue-synced`.

Fork migration 29 drops `fork_projection_thread_jira_issues` and `fork_jira_breakdowns`.

Expect a few seconds at most. On a 2.3 GB copy with 1,508 threads, 28,573 events, and synthetic Jira links on 502 threads, migrations 28 and 29 took 0.53 seconds. The cost grows with the number of thread events, which the server's replay window keeps bounded.

To confirm success:

1. Find the log line `Fork migrations ran successfully` with `migrations` set to `28_NeutralJiraThreadLinks` and `29_DropRetiredJiraTables`.
2. Check that the log has no `Fork migration history diverges from this build` warning.
3. Run these queries against the live database, read-only:

   ```sql
   SELECT migration_id, name FROM fork_sql_migrations WHERE migration_id >= 28;
   -- 28 NeutralJiraThreadLinks, 29 DropRetiredJiraTables
   SELECT COUNT(*) FROM orchestration_v2_projection_threads
   WHERE json_type(payload_json, '$.jiraIssues') IS NOT NULL;
   -- 0
   SELECT COUNT(*) FROM orchestration_events WHERE event_type = 'thread.jira-issues-synced';
   -- 0
   SELECT name FROM sqlite_master
   WHERE name IN ('fork_projection_thread_jira_issues', 'fork_jira_breakdowns');
   -- no rows
   SELECT COUNT(*) FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.issues') l
   WHERE json_extract(l.value, '$.tracker') = 'jira';
   -- the first backup count
   SELECT COUNT(*) FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.issueWatches') w;
   -- the second backup count
   ```

If the `jiraIssues` count is not 0, those threads held link lists that did not match the fork's link shape. The migration left them as they were. Report the thread ids. Do not edit the rows by hand.

The link counts can be lower than the backup counts only when a thread already had a neutral link or watch for the same Jira issue. The migration keeps the existing entry in that case.

## Rollback

The old build cannot run safely on a migrated database. It starts, because its fork ledger skips the ids 28 and 29 with a warning. Then it fails in these ways:

- It writes `fork_projection_thread_jira_issues` when a thread is deleted, and that table is gone.
- Its breakdown service reads `fork_jira_breakdowns`, and that table is gone.
- It reads Jira links only from `jiraIssues`, which is now empty.
- It cannot decode issue-creation proposals and Jira query trigger observations that the new build wrote.

If the old build runs on the migrated database anyway, links it makes go into `jiraIssues`. A later upgrade does not move them, because the ledger already records 28.

To roll back:

1. Stop the new server.
2. Move `statev2.sqlite`, `statev2.sqlite-wal`, and `statev2.sqlite-shm` out of `<T3 home>/userdata` into a folder named for the failed deploy.
3. Copy the backup to `<T3 home>/userdata/statev2.sqlite`. If you backed up the three files after a stop, copy all three.
4. Run `chmod 600` on the restored files.
5. Start the old build.

Everything written after the deploy is lost by the restore: threads, messages, links, and proposal approvals. Proposals approved after the deploy stay in Jira.

## Configuration

No `T3CODE_JIRA_*` variable changed meaning, became required, or became unused. `apps/server/src/jira/JiraConfig.ts` is unchanged on this branch.

- `T3CODE_JIRA_IDENTITIES` and the per-identity `SITE`, `TOKEN`, `EMAIL`, and `CLOUD_ID` variables still configure the identities.
- `T3CODE_JIRA_READER` still names the identity that serves reads.
- Identities that are not the reader still serve watches, Jira query triggers, and remote links on their sites.

The Issues page reads Jira only on the reader's site. A link to an issue on another configured site stays on its thread, but opening it fails. On the old build, the Jira page read other configured sites too.

## What users notice

- Sprint planning, issue breakdown, sprint and story point fields, and the Jira issue page with its saved filter views and JQL search are gone. Saved filters and JQL still drive Jira query triggers.
- Jira issues show on the Issues page with each project's other issues. A project lists Jira issues only after someone picks Jira projects for it under Settings, Source control and issues, Jira.
- A user with a personal Jira token can comment, change status, edit, change labels, and change assignees on the Issues page, as themselves. Readers without a token cannot change issues.
- Jira links show and unlink as neutral issue links in the thread.
- There is no action to start a thread from an issue, and no command palette entry to open a Jira issue by key.
- Who linked an issue is no longer kept. The old link's `linkedByUserId` does not survive the move.

MCP tools for agents:

| Old tool                  | New tool                |
| ------------------------- | ----------------------- |
| `link_jira_issue`         | `link_issue`            |
| `unlink_jira_issue`       | `unlink_issue`          |
| `list_thread_jira_issues` | `list_thread_issues`    |
| `watch_jira_issue`        | `watch_issue`           |
| `unwatch_jira_issue`      | `unwatch_issue`         |
| `propose_jira_issues`     | `propose_issues`        |
| `propose_jira_comment`    | `propose_issue_comment` |
| `propose_jira_transition` | `propose_issue_state`   |
| `propose_jira_labels`     | `propose_issue_labels`  |

The single-issue tools take the neutral target: `url`, or `key` with `projectId`. They no longer take `site`. `propose_issues` still takes `site`.

## Fix these outside this repo

Search every project repo, factory file, skill, saved prompt, scheduled task prompt, and trigger instruction for the old names:

```sh
grep -rnE 'link_jira_issue|unlink_jira_issue|list_thread_jira_issues|watch_jira_issue|unwatch_jira_issue|propose_jira_(issues|comment|transition|labels)' .
```

1. Replace each old name with the new one from the table.
2. Where an instruction passes `site` and a key to a single-issue tool, pass the issue URL instead, or the key with `projectId`.
3. Check scheduled task and trigger prompts in Settings on the server too. They live in the database, not in a repo.

Agent sessions started before the deploy still hold the old tool names. A call to an old name fails as an unknown tool. Tell those agents the new names, or start new sessions.

## Open items that do not block the deploy

- The `mcp-tool-use` evals did not run, because the build machine has no `ANTHROPIC_API_KEY`. From `evals/`, run `pnpm mcp-tool-use --case work-on-issue-links-thread,read-only-issue-stays-unlinked,create-issue-in-named-team,create-issue-default-team,jsm-comment-stays-internal,jsm-reply-to-customer-is-public,trigger-acme-in-progress,trigger-fire-current-set,trigger-run-now-control,tt-jira-status-trigger-uses-trigger-save --out runs/jira-fold`. Then do one full run per model, as `evals/README.md` asks before a merge.
- The eval cases `jsm-comment-stays-internal` and `jsm-reply-to-customer-is-public` expect `comment_on_issue` on a Jira issue. This fork refuses direct agent writes to Jira and points the agent at `propose_issue_comment`, so these cases fail by design here.
- No eval case covers the renamed watch and proposal tools.

## What was not verified

- The old build was not started against a migrated database. The rollback failures above come from reading its code.
- The live database on the build machine is not a fork database and holds no Jira data. The migration run used a copy of it with synthetic Jira links, watches, breakdowns, and old event types.
- Thread transfer from a server on the old build into the new one was not tested. The new build ignores an incoming `jiraIssues` field, so those links would not arrive.
