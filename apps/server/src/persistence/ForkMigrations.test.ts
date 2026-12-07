import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { DiffWalkthrough } from "@t3tools/contracts/diffWalkthrough";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadIssueWatch } from "@t3tools/contracts/jira";
import * as Schema from "effect/Schema";

import { forkMigrationManifest, forkMigrationsTable, runForkMigrations } from "./ForkMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const decodeWalkthrough = Schema.decodeUnknownEffect(DiffWalkthrough);
const encodeWalkthrough = Schema.encodeEffect(DiffWalkthrough);
const decodeIssueLink = Schema.decodeUnknownEffect(ThreadIssueLink);
const decodeIssueWatch = Schema.decodeUnknownEffect(ThreadIssueWatch);

const memoryDatabase = () => NodeSqliteClient.layer({ filename: ":memory:" });

const readLedger = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map(({ migration_id, name }) => [migration_id, name] as const);
  });

const assertEntraSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('auth_users', 'auth_user_access_changes')
    ORDER BY name
  `;
  assert.deepStrictEqual(
    tables.map(({ name }) => name),
    ["auth_user_access_changes", "auth_users"],
  );
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(auth_sessions)`;
  assert.ok(columns.some(({ name }) => name === "user_id"));
});

const assertScheduledTaskAuditSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
  const names = new Set(columns.map(({ name }) => name));
  for (const column of [
    "created_by_user_id",
    "webhook_token_rotated_by_user_id",
    "webhook_token_rotated_at",
    "fork_target_json",
  ]) {
    assert.ok(names.has(column), column);
  }
});

const assertDiffWalkthroughSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string; readonly pk: number }>`
    PRAGMA table_info(fork_diff_walkthroughs)
  `;
  assert.deepStrictEqual(
    columns.map(({ name, pk }) => [name, pk]),
    [
      ["target_key", 1],
      ["target_kind", 0],
      ["thread_id", 0],
      ["walkthrough_json", 0],
      ["updated_at", 0],
    ],
  );
});

const assertRetiredJiraTablesDropped = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const retired = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (
      'fork_projection_thread_jira_issues', 'idx_fork_projection_thread_jira_issues_issue',
      'fork_jira_breakdowns', 'idx_fork_jira_breakdowns_issue'
    )
  `;
  assert.deepStrictEqual(retired, []);
});

const assertJiraRemoteLinksSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string; readonly pk: number }>`
    PRAGMA table_info(fork_jira_remote_links)
  `;
  assert.deepStrictEqual(
    columns.map(({ name, pk }) => [name, pk]),
    [
      ["site", 1],
      ["issue_key", 2],
      ["thread_id", 3],
      ["global_id", 0],
      ["title", 0],
      ["written_at", 0],
    ],
  );
});

const assertInsightsSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name LIKE 'fork_insights_%'
    ORDER BY name
  `;
  assert.deepStrictEqual(
    tables.map(({ name }) => name),
    [
      "fork_insights_commits",
      "fork_insights_contributor_emails",
      "fork_insights_contributors",
      "fork_insights_jira_issues",
      "fork_insights_merge_requests",
      "fork_insights_mr_reviews",
      "fork_insights_projects",
      "fork_insights_settings",
    ],
  );
  // The pending gate is enforced by the schema too.
  const rejected = yield* sql`
    INSERT INTO fork_insights_contributors (contributor_id, status, first_seen_at)
    VALUES ('c-1', 'approved', '2026-10-22T00:00:00.000Z')
  `.pipe(Effect.flip);
  assert.ok(rejected);
  const jiraColumns = yield* sql<{ readonly name: string; readonly pk: number }>`
    PRAGMA table_info(fork_insights_jira_issues)
  `;
  assert.deepStrictEqual(
    jiraColumns.map(({ name, pk }) => [name, pk]),
    [
      ["site", 1],
      ["key", 2],
      ["issue_type", 0],
      ["status_category", 0],
      ["parent_key", 0],
      ["summary", 0],
      ["fetched_at", 0],
    ],
  );
});

const assertFactoryThreadsSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string; readonly pk: number }>`
    PRAGMA table_info(fork_factory_threads)
  `;
  assert.deepStrictEqual(
    columns.map(({ name, pk }) => [name, pk]),
    [
      ["factory_id", 0],
      ["thread_id", 1],
      ["role", 0],
      ["created_at", 0],
    ],
  );
  const indexes = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'orchestration_v2_projection_messages'
      AND name = 'idx_fork_messages_scheduled_task'
  `;
  assert.equal(indexes.length, 1);
  const workItemTables = yield* Effect.forEach(
    [
      "fork_factory_work_items",
      "fork_factory_work_item_threads",
      "fork_factory_work_item_transitions",
    ],
    (table) =>
      sql<{ readonly name: string; readonly pk: number }>`
        SELECT name, pk FROM pragma_table_info(${table})
      `.pipe(Effect.map((rows) => rows.map(({ name, pk }) => (pk === 0 ? name : `${name}*${pk}`)))),
  );
  assert.deepStrictEqual(workItemTables, [
    [
      "work_item_id*1",
      "factory_id",
      "title",
      "source_json",
      "stage",
      "gate_json",
      "foreman_thread_id",
      "foreman_run_id",
      "created_at",
      "updated_at",
      "dispatched_at",
      "failure_dismissed_at",
      "foreman_result_json",
      "foreman_result_run_id",
    ],
    ["work_item_id*1", "thread_id*2", "role", "created_at"],
    ["transition_id*1", "work_item_id", "from_stage", "to_stage", "actor_json", "note", "at"],
  ]);
});

it.effect("server startup records upstream and fork migrations in separate ledgers", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* readLedger("effect_sql_migrations"), migrationManifest);
    assert.deepStrictEqual(yield* readLedger(forkMigrationsTable), forkMigrationManifest);
    yield* assertEntraSchema;
    yield* assertScheduledTaskAuditSchema;
    yield* assertDiffWalkthroughSchema;
    yield* assertRetiredJiraTablesDropped;
    yield* assertJiraRemoteLinksSchema;
    yield* assertInsightsSchema;
    yield* assertFactoryThreadsSchema;
    assert.deepStrictEqual(yield* runForkMigrations(), []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("adds fork migrations to a database already at upstream's latest", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    assert.deepStrictEqual(yield* runForkMigrations(), [
      [1, "AuthUsers"],
      [2, "AuthSessionUsers"],
      [3, "ScheduledTaskUserAudit"],
      [4, "WebhookDeliveryDispatchedAt"],
      [5, "DiffWalkthroughs"],
      [6, "DiffWalkthroughGuideShape"],
      [7, "ProjectionThreadJiraIssues"],
      [8, "JiraUserCredentials"],
      [9, "JiraProposals"],
      [10, "ProjectionThreadJiraIssueWatch"],
      [11, "JiraRemoteLinks"],
      [12, "JiraBreakdowns"],
      [13, "Insights"],
      [14, "InsightsJiraIssues"],
      [15, "AuthStepUpBindings"],
      [16, "FactoryThreads"],
      [17, "TriggerObservations"],
      [18, "ScheduledTaskTriage"],
      [19, "FactoryWorkItems"],
      [20, "FactoryWorkItemDispatch"],
      [21, "FactoryWorkItemQueued"],
      [22, "ScheduledTaskTarget"],
      [23, "PollTriggerStart"],
      [24, "FactoryWorkItemRuns"],
      [25, "FactoryStaleWorkItems"],
      [26, "FactoryWorkItemWorking"],
      [27, "FactoryForemanResult"],
      [28, "NeutralJiraThreadLinks"],
      [29, "DropRetiredJiraTables"],
    ]);
    assert.deepStrictEqual(yield* readLedger("effect_sql_migrations"), migrationManifest);
    yield* assertEntraSchema;
    yield* assertScheduledTaskAuditSchema;
    yield* assertDiffWalkthroughSchema;
    yield* assertRetiredJiraTablesDropped;
    yield* assertJiraRemoteLinksSchema;
    yield* assertInsightsSchema;
    yield* assertFactoryThreadsSchema;
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("leaves scheduled tasks created before the audit columns without a user", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
        last_run_status, last_run_error, run_count, webhook_token, webhook_secret
      ) VALUES (
        'scheduled-task:old', 'Old hook', 'Prompt', 1, '{"type":"webhook","signature":null}',
        'project-1', NULL, '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', 'user', 'web', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', NULL, NULL, 'never', NULL, 0, 'token', NULL
      )
    `;
    yield* runForkMigrations();
    const rows = yield* sql<{
      readonly created_by_user_id: string | null;
      readonly webhook_token_rotated_by_user_id: string | null;
      readonly webhook_token_rotated_at: string | null;
    }>`
      SELECT created_by_user_id, webhook_token_rotated_by_user_id, webhook_token_rotated_at
      FROM scheduled_tasks WHERE task_id = 'scheduled-task:old'
    `;
    assert.deepStrictEqual(rows, [
      {
        created_by_user_id: null,
        webhook_token_rotated_by_user_id: null,
        webhook_token_rotated_at: null,
      },
    ]);
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect(
  "marks work items sent before the dispatch column as sent, and the rest undispatched",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* runForkMigrations({ toMigrationInclusive: 19 });
      for (const [id, runId] of [
        ["work-item:sent", "run-1"],
        ["work-item:unsent", null],
      ] as const) {
        yield* sql`
        INSERT INTO fork_factory_work_items (
          work_item_id, factory_id, title, source_json, stage, gate_json,
          foreman_thread_id, foreman_run_id, created_at, updated_at
        ) VALUES (
          ${id}, 'factory:project-1:triage', ${id}, '{"kind":"manual","text":"Fix it."}', 'new',
          '{"state":"none"}', NULL, ${runId}, '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z'
        )
      `;
      }
      yield* runForkMigrations({ toMigrationInclusive: 20 });
      const rows = yield* sql<{
        readonly id: string;
        readonly stage: string;
        readonly dispatchedAt: string | null;
      }>`
      SELECT work_item_id AS "id", stage, dispatched_at AS "dispatchedAt"
      FROM fork_factory_work_items ORDER BY work_item_id
    `;
      assert.deepStrictEqual(rows, [
        { id: "work-item:sent", stage: "new", dispatchedAt: "2026-10-01T00:00:00.000Z" },
        { id: "work-item:unsent", stage: "new", dispatchedAt: null },
      ]);
    }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("drops queued work items with a note instead of starting them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 23 });
    for (const [id, stage, dispatchedAt] of [
      ["work-item:queued", "queued", null],
      ["work-item:running", "implement", "2026-10-01T00:00:00.000Z"],
    ] as const) {
      yield* sql`
        INSERT INTO fork_factory_work_items (
          work_item_id, factory_id, title, source_json, stage, gate_json,
          foreman_thread_id, foreman_run_id, dispatched_at, created_at, updated_at
        ) VALUES (
          ${id}, 'factory:project-1:triage', ${id}, '{"kind":"manual","text":"Fix it."}', ${stage},
          '{"state":"none"}', NULL, NULL, ${dispatchedAt}, '2026-10-01T00:00:00.000Z',
          '2026-10-02T00:00:00.000Z'
        )
      `;
    }
    for (const [id, itemId, from, to] of [
      ["t-1", "work-item:queued", "new", "queued"],
      ["t-2", "work-item:running", "queued", "new"],
      ["t-3", "work-item:running", "new", "implement"],
    ] as const) {
      yield* sql`
        INSERT INTO fork_factory_work_item_transitions (
          transition_id, work_item_id, from_stage, to_stage, actor_json, note, at
        ) VALUES (
          ${id}, ${itemId}, ${from}, ${to}, '{"kind":"server"}', NULL, '2026-10-01T00:00:00.000Z'
        )
      `;
    }
    yield* runForkMigrations({ toMigrationInclusive: 24 });
    const items = yield* sql<{
      readonly id: string;
      readonly stage: string;
      readonly dispatchedAt: string | null;
      readonly dismissedAt: string | null;
    }>`
      SELECT work_item_id AS "id", stage, dispatched_at AS "dispatchedAt",
        failure_dismissed_at AS "dismissedAt"
      FROM fork_factory_work_items ORDER BY work_item_id
    `;
    assert.deepStrictEqual(items, [
      { id: "work-item:queued", stage: "dropped", dispatchedAt: null, dismissedAt: null },
      {
        id: "work-item:running",
        stage: "implement",
        dispatchedAt: "2026-10-01T00:00:00.000Z",
        dismissedAt: null,
      },
    ]);
    const transitions = yield* sql<{
      readonly workItemId: string;
      readonly from: string;
      readonly to: string;
      readonly actor: string;
      readonly note: string | null;
    }>`
      SELECT work_item_id AS "workItemId", from_stage AS "from", to_stage AS "to",
        actor_json AS "actor", note
      FROM fork_factory_work_item_transitions
      WHERE transition_id <> 't-3' OR work_item_id <> 'work-item:running'
      ORDER BY work_item_id, at
    `;
    assert.deepStrictEqual(transitions, [
      {
        workItemId: "work-item:queued",
        from: "new",
        to: "dropped",
        actor: '{"kind":"server"}',
        note: "Dropped without a run: it was queued before each work item got its own run.",
      },
    ]);
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("drops items migration 024 left unstarted, and keeps newer ones for dispatch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 24 });
    // A server that ran 024 as it first shipped moved its queued items back to `new`.
    yield* sql`
      UPDATE ${sql(forkMigrationsTable)} SET created_at = '2026-11-18 12:00:00'
      WHERE migration_id = 24
    `;
    for (const [id, dispatchedAt, createdAt] of [
      ["work-item:stale", null, "2026-11-01T00:00:00.000Z"],
      ["work-item:started", "2026-11-01T00:00:01.000Z", "2026-11-01T00:00:00.000Z"],
      ["work-item:fresh", null, "2026-11-18T12:00:01.000Z"],
    ] as const) {
      yield* sql`
        INSERT INTO fork_factory_work_items (
          work_item_id, factory_id, title, source_json, stage, gate_json,
          foreman_thread_id, foreman_run_id, dispatched_at, created_at, updated_at
        ) VALUES (
          ${id}, 'factory:project-1:triage', ${id}, '{"kind":"manual","text":"Fix it."}', 'new',
          '{"state":"none"}', NULL, NULL, ${dispatchedAt}, ${createdAt}, ${createdAt}
        )
      `;
    }
    yield* runForkMigrations();
    const items = yield* sql<{ readonly id: string; readonly stage: string }>`
      SELECT work_item_id AS "id", stage FROM fork_factory_work_items ORDER BY work_item_id
    `;
    assert.deepStrictEqual(items, [
      { id: "work-item:fresh", stage: "new" },
      { id: "work-item:stale", stage: "dropped" },
      { id: "work-item:started", stage: "new" },
    ]);
    const notes = yield* sql<{ readonly workItemId: string; readonly note: string | null }>`
      SELECT work_item_id AS "workItemId", note FROM fork_factory_work_item_transitions
    `;
    assert.deepStrictEqual(notes, [
      {
        workItemId: "work-item:stale",
        note: "Dropped without a run: it was queued before each work item got its own run.",
      },
    ]);
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("moves items at a role's stage to working, and keeps the role in their history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 25 });
    for (const [id, stage, gate] of [
      ["work-item:review", "review", '{"state":"none"}'],
      [
        "work-item:gated",
        "waiting",
        '{"state":"waiting","question":"Ship?","resumeStage":"review","askedAt":"2026-11-01T00:00:00.000Z"}',
      ],
      [
        "work-item:done",
        "done",
        '{"state":"answered","question":"Merge?","decision":"approved","note":"","answeredAt":"2026-11-01T00:00:00.000Z","resumeStage":"done"}',
      ],
    ] as const) {
      yield* sql`
        INSERT INTO fork_factory_work_items (
          work_item_id, factory_id, title, source_json, stage, gate_json,
          foreman_thread_id, foreman_run_id, dispatched_at, created_at, updated_at
        ) VALUES (
          ${id}, 'factory:project-1:triage', ${id}, '{"kind":"manual","text":"Fix it."}', ${stage},
          ${gate}, NULL, NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
          '2026-11-01T00:00:00.000Z'
        )
      `;
    }
    for (const [id, from, to, note] of [
      ["t-1", "new", "implement", "Delegated the fix."],
      ["t-2", "implement", "implement", "Applied the implement role's binding."],
      ["t-3", "implement", "review", null],
      ["t-4", "review", "done", null],
    ] as const) {
      yield* sql`
        INSERT INTO fork_factory_work_item_transitions (
          transition_id, work_item_id, from_stage, to_stage, actor_json, note, at
        ) VALUES (
          ${id}, 'work-item:done', ${from}, ${to}, '{"kind":"server"}', ${note}, ${`2026-11-01T00:00:0${id.slice(2)}.000Z`}
        )
      `;
    }
    yield* runForkMigrations();
    const items = yield* sql<{
      readonly id: string;
      readonly stage: string;
      readonly gate: string;
    }>`
      SELECT work_item_id AS "id", stage, gate_json AS "gate"
      FROM fork_factory_work_items ORDER BY work_item_id
    `;
    assert.deepStrictEqual(
      items.map(({ id, stage, gate }) => ({ id, stage, resume: JSON.parse(gate).resumeStage })),
      [
        { id: "work-item:done", stage: "done", resume: "done" },
        { id: "work-item:gated", stage: "waiting", resume: "working" },
        { id: "work-item:review", stage: "working", resume: undefined },
      ],
    );
    const transitions = yield* sql<{
      readonly from: string;
      readonly to: string;
      readonly note: string | null;
    }>`
      SELECT from_stage AS "from", to_stage AS "to", note
      FROM fork_factory_work_item_transitions ORDER BY at
    `;
    assert.deepStrictEqual(transitions, [
      { from: "new", to: "working", note: "Moved to implement. Delegated the fix." },
      { from: "working", to: "working", note: "Applied the implement role's binding." },
      { from: "working", to: "working", note: "Moved to review." },
      { from: "working", to: "done", note: null },
    ]);
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("keeps GitLab projects triggers raising open merge requests on their first poll", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 22 });
    for (const [id, schedule] of [
      [
        "gitlab",
        '{"type":"gitlab_projects","host":"gitlab.com","projects":["acme/app"],"everyMs":900000}',
      ],
      ["jira", '{"type":"jira_query","site":"acme.atlassian.net","jql":"x","everyMs":900000}'],
    ] as const) {
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count, webhook_token, webhook_secret
        ) VALUES (
          ${id}, 'Trigger', 'Prompt', 1, ${schedule}, 'project-1', NULL, '{"type":"root"}',
          '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', 'user', 'web',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL, 'never', NULL, 0,
          NULL, NULL
        )
      `;
    }
    yield* runForkMigrations();
    const rows = yield* sql<{ readonly id: string; readonly start: string | null }>`
      SELECT task_id AS "id", json_extract(schedule_json, '$.start') AS "start"
      FROM scheduled_tasks ORDER BY task_id
    `;
    assert.deepStrictEqual(rows, [
      { id: "gitlab", start: "current" },
      { id: "jira", start: null },
    ]);
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("rewrites stored walkthroughs into the guided review vocabulary", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 5 });
    const stored = {
      target: {
        kind: "thread-diff",
        threadId: "thread-1",
        fromTurnCount: 0,
        toTurnCount: 1,
      },
      groups: [
        {
          id: "storage",
          title: "Storage",
          summary: "Where walkthroughs live.",
          files: ["src/a.ts", "src/b.ts"],
        },
      ],
      notes: [
        {
          groupId: "storage",
          path: "src/a.ts",
          side: "additions",
          startLine: 3,
          endLine: 7,
          summary: "Adds the table.",
        },
        {
          groupId: "storage",
          path: "src/b.ts",
          side: "deletions",
          startLine: 1,
          endLine: 1,
          summary: "Drops the cache.",
          body: "It was never read.",
        },
      ],
      generatedAt: "2026-10-01T00:00:00.000Z",
      author: {},
    };
    yield* sql`
      INSERT INTO fork_diff_walkthroughs (
        target_key, target_kind, thread_id, walkthrough_json, updated_at
      ) VALUES (
        'thread-diff:thread-1:0-1', 'thread-diff', 'thread-1', ${JSON.stringify(stored)},
        '2026-10-01T00:00:00.000Z'
      )
    `;
    assert.deepStrictEqual(yield* runForkMigrations({ toMigrationInclusive: 6 }), [
      [6, "DiffWalkthroughGuideShape"],
    ]);
    const rows = yield* sql<{ readonly walkthroughJson: string }>`
      SELECT walkthrough_json AS "walkthroughJson" FROM fork_diff_walkthroughs
    `;
    const json: unknown = JSON.parse(rows[0]!.walkthroughJson);
    const walkthrough = yield* decodeWalkthrough(json);
    assert.deepStrictEqual(walkthrough.groups, [
      {
        id: "storage",
        title: "Storage",
        summary: "Where walkthroughs live.",
        attention: null,
        files: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
        questions: [],
      },
    ]);
    assert.deepStrictEqual(walkthrough.notes, [
      {
        groupId: "storage",
        path: "src/a.ts",
        side: "new",
        start: 3,
        end: 7,
        summary: "Adds the table.",
      },
      {
        groupId: "storage",
        path: "src/b.ts",
        side: "old",
        start: 1,
        end: 1,
        summary: "Drops the cache.",
        body: "It was never read.",
      },
    ]);
    // The stored document is explicit, not reliant on decoding defaults.
    assert.deepStrictEqual(json, yield* encodeWalkthrough(walkthrough));
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("still runs upstream's next migration after fork migrations were applied", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations();

    const nextId = migrationManifest.length + 1;
    // Applied migrations never rerun, so their bodies do not matter here.
    const nextUpstream = Migrator.fromRecord({
      ...Object.fromEntries(migrationManifest.map(([id, name]) => [`${id}_${name}`, Effect.void])),
      [`${nextId}_HypotheticalUpstream`]: sql`CREATE TABLE hypothetical_upstream (id TEXT)`,
    });
    assert.deepStrictEqual(yield* Migrator.make({})({ loader: nextUpstream }), [
      [nextId, "HypotheticalUpstream"],
    ]);
    const tables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hypothetical_upstream'
    `;
    assert.equal(tables.length, 1);
    assert.deepStrictEqual(yield* runForkMigrations(), []);
  }).pipe(Effect.provide(memoryDatabase())),
);

const JIRA_SITE = "acme.atlassian.net";

const insertThread = (threadId: string, payload: unknown) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, 'project-1', 'Jira thread', 'codex', 'full-access', 'default',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', ${JSON.stringify(payload)}
      )
    `;
  });

const insertEvent = (eventId: string, streamId: string, type: string, payload: unknown) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${eventId}, 'thread', ${streamId},
        (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = ${streamId}),
        ${type}, '2026-11-01T00:00:00.000Z', 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
  });

const readEvent = (eventId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [event] = yield* sql<{ readonly type: string; readonly payload: string }>`
      SELECT event_type AS type, payload_json AS payload FROM orchestration_events
      WHERE event_id = ${eventId}
    `;
    return { type: event?.type, payload: JSON.parse(event?.payload ?? "null") };
  });

const readThreadPayload = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
    `;
    return JSON.parse(row?.payload ?? "null");
  });

const oldJiraThread = () => {
  const watch = {
    startedAt: "2026-11-02T10:00:00.000Z",
    updatedThrough: "2026-11-02T10:05:00.000Z",
    statusCategory: "in-progress",
    assigneeAccountId: null,
    commentsThrough: "2026-11-02T10:05:00.000Z",
    wakes: 2,
  };
  const snapshot = (summary: string) => ({
    summary,
    statusCategory: "todo",
    syncedAt: "2026-11-02T09:00:00.000Z",
  });
  return {
    watch,
    thread: {
      id: "thread-jira",
      projectId: "project-1",
      title: "Jira thread",
      jiraIssues: [
        {
          site: JIRA_SITE,
          key: "ABC-1",
          source: "branch-dismissed",
          linkedAt: "2026-11-01T00:00:00.000Z",
          snapshot: snapshot("Dismissed"),
        },
        {
          site: JIRA_SITE,
          key: "ABC-2",
          source: "agent",
          linkedAt: "2026-11-01T00:01:00.000Z",
          linkedByUserId: "user-ada",
          snapshot: snapshot(" Fix login "),
          watch,
        },
        {
          site: JIRA_SITE,
          key: "ABC-3",
          source: "branch",
          linkedAt: "2026-11-01T00:02:00.000Z",
          snapshot: null,
        },
      ],
    },
  };
};

const neutralJiraKey = (key: string) => ({
  tracker: "jira",
  host: JIRA_SITE,
  scope: key.slice(0, key.lastIndexOf("-")),
  key,
});

it.effect("moves Jira thread links onto neutral issue links, in projections and events", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 27 });
    const { thread, watch } = oldJiraThread();
    yield* insertThread("thread-jira", thread);
    yield* insertEvent("event:jira", "thread-jira", "thread.jira-issues-synced", thread);
    // Folded already, as by an earlier link: the issue keeps its existing link and watch.
    const existingLink = {
      ...neutralJiraKey("ABC-2"),
      host: "ACME.atlassian.net",
      projectId: "project-1",
      url: `https://${JIRA_SITE}/browse/ABC-2`,
      displayKey: "ABC-2",
      title: "Linked before",
      source: "manual",
      linkedAt: "2026-10-01T00:00:00.000Z",
    };
    const existingWatch = { ...neutralJiraKey("ABC-2"), ...watch, wakes: 0 };
    yield* insertThread("thread-partial", {
      ...thread,
      id: "thread-partial",
      issues: [existingLink],
      issueWatches: [existingWatch],
    });
    // Not the fork's link list: left as it is, and the migration still succeeds.
    const malformed = { ...thread, id: "thread-malformed", jiraIssues: [{ key: 1 }] };
    yield* insertThread("thread-malformed", malformed);
    const toolInput = { id: "item-1", input: { jiraIssues: [{ site: JIRA_SITE }] } };
    yield* insertEvent("event:tool", "thread-jira", "turn-item.updated", toolInput);

    yield* runForkMigrations({ toMigrationInclusive: 28 });

    const moved = yield* readThreadPayload("thread-jira");
    assert.deepStrictEqual(moved, {
      id: "thread-jira",
      projectId: "project-1",
      title: "Jira thread",
      issues: [
        {
          ...neutralJiraKey("ABC-2"),
          projectId: "project-1",
          url: `https://${JIRA_SITE}/browse/ABC-2`,
          displayKey: "ABC-2",
          title: "Fix login",
          source: "agent",
          linkedAt: "2026-11-01T00:01:00.000Z",
        },
        {
          ...neutralJiraKey("ABC-3"),
          projectId: "project-1",
          url: `https://${JIRA_SITE}/browse/ABC-3`,
          displayKey: "ABC-3",
          title: "ABC-3",
          source: "manual",
          linkedAt: "2026-11-01T00:02:00.000Z",
        },
      ],
      issueWatches: [{ ...neutralJiraKey("ABC-2"), ...watch }],
    });
    const event = yield* readEvent("event:jira");
    assert.equal(event.type, "thread.issue-synced");
    assert.deepStrictEqual(event.payload, moved);
    for (const link of moved.issues) yield* decodeIssueLink(link);
    yield* decodeIssueWatch(moved.issueWatches[0]);

    const partial = yield* readThreadPayload("thread-partial");
    assert.deepStrictEqual(partial.issues, [existingLink, moved.issues[1]]);
    assert.deepStrictEqual(partial.issueWatches, [existingWatch]);
    assert.deepStrictEqual(yield* readThreadPayload("thread-malformed"), malformed);
    assert.deepStrictEqual(yield* readEvent("event:tool"), {
      type: "turn-item.updated",
      payload: toolInput,
    });

    // The dismissed branch link stays dismissed: every key a link named is recorded.
    const handled = yield* sql<{ readonly key: string }>`
      SELECT issue_key AS key FROM fork_thread_branch_issue_keys
      WHERE thread_id = 'thread-jira' AND site = ${JIRA_SITE} ORDER BY issue_key
    `;
    assert.deepStrictEqual(
      handled.map(({ key }) => key),
      ["ABC-1", "ABC-2", "ABC-3"],
    );
  }).pipe(Effect.provide(memoryDatabase())),
);

it.effect("leaves every Jira link as it was when moving them fails part way", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* runForkMigrations({ toMigrationInclusive: 27 });
    const { thread } = oldJiraThread();
    yield* insertThread("thread-jira", thread);
    yield* insertEvent("event:jira", "thread-jira", "thread.jira-issues-synced", thread);
    // The projection is rewritten first, so this fails the migration after it.
    yield* sql`
      CREATE TRIGGER fail_event_rewrite BEFORE UPDATE ON orchestration_events
      BEGIN SELECT RAISE(ABORT, 'event rewrite failed'); END
    `;

    const failed = yield* runForkMigrations().pipe(Effect.flip);
    assert.ok(failed);

    assert.deepStrictEqual(yield* readThreadPayload("thread-jira"), thread);
    assert.deepStrictEqual(yield* readEvent("event:jira"), {
      type: "thread.jira-issues-synced",
      payload: thread,
    });
    const created = yield* sql`
      SELECT name FROM sqlite_master WHERE name = 'fork_thread_branch_issue_keys'
    `;
    assert.deepStrictEqual(created, []);
    const ledger = yield* readLedger(forkMigrationsTable);
    assert.equal(ledger.at(-1)?.[0], 27);
  }).pipe(Effect.provide(memoryDatabase())),
);
