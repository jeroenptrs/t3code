import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { IssueTrackerKind, type ThreadIssueLinkSource } from "@t3tools/contracts/issue";
import { JIRA_ISSUE_TRACKER_KIND, jiraProjectKeyOf } from "@t3tools/contracts/jira";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { JiraConfig } from "./JiraConfig.ts";

export const SITE = "acme.atlassian.net";
export const OTHER_SITE = "beta.atlassian.net";

export const jiraConfig: JiraConfig = {
  reader: "bot",
  identities: [
    {
      name: "bot",
      site: SITE,
      authMethod: "scoped-token",
      token: Redacted.make("token"),
      cloudId: "cloud-1",
    },
    {
      name: "beta",
      site: OTHER_SITE,
      authMethod: "scoped-token",
      token: Redacted.make("token"),
      cloudId: "cloud-2",
    },
  ],
};

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Jira links open no provider session"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;

/** Real orchestration on an in-memory database, for Jira code that reads and writes thread links. */
export const layerOrchestration = (name: string) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );

const PROJECT_ID = ProjectId.make("project:jira");

/** The neutral key of a Jira issue on `site`. */
export const jiraKey = (key: string, site = SITE) => ({
  tracker: IssueTrackerKind.make(JIRA_ISSUE_TRACKER_KIND),
  host: site,
  scope: jiraProjectKeyOf(key),
  key,
});

let commandCount = 0;
const nextCommandId = (label: string) => CommandId.make(`test:${label}:${++commandCount}`);

export const createThread = (threadId: ThreadId, branch: string | null = null) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: nextCommandId("create"),
      threadId,
      projectId: PROJECT_ID,
      title: "Started",
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

export const archiveThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.archive",
      commandId: nextCommandId("archive"),
      threadId,
    }),
  );

export const deleteThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({ type: "thread.delete", commandId: nextCommandId("delete"), threadId }),
  );

export const linkIssue = (
  threadId: ThreadId,
  key: string,
  source: ThreadIssueLinkSource = "manual",
  site = SITE,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.link",
      commandId: nextCommandId("link"),
      threadId,
      ...jiraKey(key, site),
      projectId: PROJECT_ID,
      url: `https://${site}/browse/${key}`,
      displayKey: key,
      title: key,
      source,
    }),
  );

export const unlinkIssue = (threadId: ThreadId, key: string, site = SITE) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.unlink",
      commandId: nextCommandId("unlink"),
      threadId,
      ...jiraKey(key, site),
    }),
  );

export const watchIssue = (threadId: ThreadId, key: string, watching = true, site = SITE) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.issue.watch",
      commandId: nextCommandId("watch"),
      threadId,
      ...jiraKey(key, site),
      watching,
    }),
  );

export const threadLinks = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThread(threadId).pipe(Effect.map((thread) => thread.issues ?? [])),
  );

export const threadWatches = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThread(threadId).pipe(Effect.map((thread) => thread.issueWatches ?? [])),
  );

/** Accepted commands whose id starts with `prefix`, so a test sees what a worker sent. */
export const jiraCommandIds = (prefix: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_command_receipts
      WHERE status = 'accepted' AND command_id LIKE ${`${prefix}%`}
      ORDER BY result_sequence, command_id
    `.pipe(Effect.map((rows) => rows.map((row) => row.command_id))),
  );
