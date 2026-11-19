import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, NodeId } from "@t3tools/contracts/baseSchemas";
import {
  type Factory,
  FactoryId,
  type WorkItem,
  WorkItemError,
  WorkItemId,
} from "@t3tools/contracts/factories";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as FactoryService from "../../../factories/FactoryService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as FactoriesHandlers from "./handlers.ts";
import { FactoriesToolkit } from "./tools.ts";
import * as FactorySkillStore from "../../../factories/FactorySkillStore.ts";
import { rolePresets } from "../../../factories/roles/index.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const supervisedThreadId = ThreadId.make("thread:supervised");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const shells = new Map([
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const readOnlyClient: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access: "read-only" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const factory: Factory = {
  id: FactoryId.make("factory:project-1:triage"),
  projectId: ProjectId.make("project-1"),
  name: "triage",
  definition: { version: 2, name: "triage", projects: [], triggers: [], roles: {} },
  projects: [],
  roles: [
    {
      role: "foreman",
      path: null,
      source: "builtin",
      fileBinding: {},
      binding: rolePresets.foreman.binding,
      description: rolePresets.foreman.description,
      enabled: true,
      body: rolePresets.foreman.body,
      bodySource: "builtin",
      skills: [],
    },
  ],
  rolePresets: [],
  skills: [],
  issues: [],
  scheduledTaskIds: [],
  threads: [],
  attention: { gatesWaiting: 0, failedRuns: 0, questions: 0, total: 0 },
};

// The full-access thread is the work item's Foreman; the service decides that.
const foremanThreadId = fullAccessThreadId;
const workItem: WorkItem = {
  id: WorkItemId.make("work-item:1"),
  factoryId: factory.id,
  title: "Fix the login bug",
  source: { kind: "manual", text: "SSO fails." },
  stage: "new",
  gate: { state: "none" },
  foremanThreadId,
  foremanRunId: null,
  dispatchedAt: null,
  failureDismissedAt: null,
  failedByUser: false,
  threads: [],
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
  transitions: [],
};
const foremanOnly = (threadId: ThreadId, call: string, calls: Array<string>) =>
  threadId === foremanThreadId
    ? Effect.sync(() => calls.push(call)).pipe(Effect.as(workItem))
    : Effect.fail(new WorkItemError({ code: "not_foreman", message: "Not this item's Foreman." }));

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Calls one tool and reports the failure code, or "ran" with the service calls it made. */
const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown>,
) => {
  const calls: Array<string> = [];
  const service = Layer.mock(FactoryService.FactoryService)({
    list: () => Effect.sync(() => calls.push("list")).pipe(Effect.as({ factories: [] })),
    read: () => Effect.sync(() => calls.push("read")).pipe(Effect.as(factory)),
    save: () => Effect.sync(() => calls.push("save")).pipe(Effect.as(factory)),
    delete: (factoryId) => Effect.sync(() => calls.push("delete")).pipe(Effect.as({ factoryId })),
    listWorkItems: () =>
      Effect.sync(() => calls.push("listWorkItems")).pipe(Effect.as({ workItems: [] })),
    createWorkItem: () => Effect.sync(() => calls.push("createWorkItem")).pipe(Effect.as(workItem)),
    advanceWorkItem: (threadId) => foremanOnly(threadId, "advanceWorkItem", calls),
    gateWorkItem: (threadId) => foremanOnly(threadId, "gateWorkItem", calls),
    setWorkItemFailureDismissed: () =>
      Effect.sync(() => calls.push("setWorkItemFailureDismissed")).pipe(Effect.as(workItem)),
    dropWorkItem: () => Effect.sync(() => calls.push("dropWorkItem")).pipe(Effect.as(workItem)),
  });
  // Records the role the delegate path reads; only the Foreman's run may delegate.
  const orchestrator = Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
    delegateTask: (callerScope, input) =>
      Effect.gen(function* () {
        const named = yield* FactoryService.FactoryDelegationRole;
        if (callerScope.thread?.threadId !== foremanThreadId) {
          return yield* new OrchestratorMcpFailure({ code: "parent_not_active", message: "" });
        }
        calls.push(`delegateTask:${named?.workItemId}:${named?.role}:${input.task}`);
        return {
          taskId: NodeId.make("node-1"),
          childThreadId: null,
          childRunId: null,
          childNodeId: NodeId.make("node-1"),
          status: "starting",
          workState: "working",
          hasPendingChildRuns: false,
          latestTerminalRunId: null,
          latestTerminalStatus: null,
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          model: null,
          summary: null,
          resultContextTransferId: null,
          hasPendingQuestion: false,
          pendingApproval: null,
          waitTimedOut: false,
        } as const;
      }),
  });
  const skillStore = Layer.mock(FactorySkillStore.FactorySkillStore)({
    list: () => Effect.sync(() => calls.push("skills.list")).pipe(Effect.as({ skills: [] })),
    save: ({ name, source }) =>
      Effect.sync(() => calls.push("skills.save")).pipe(
        Effect.as({ skill: { name, source, description: "", replaces: null } }),
      ),
    delete: ({ name, source }) =>
      Effect.sync(() => calls.push("skills.delete")).pipe(Effect.as({ name, source })),
  });
  return McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) =>
      typeof outcome.code === "string" ? [outcome.code] : ["ran", ...calls],
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(
      McpHttpServer.toolkitRegistration(FactoriesToolkit, FactoriesHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.merge(service, skillStore)),
        Layer.provideMerge(orchestrator),
        Layer.provideMerge(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
          }),
        ),
      ),
    ),
  );
};

const save = { projectId: "project-1", definition: factory.definition };
const remove = { factoryId: factory.id };
const skillSave = {
  name: "run-checks",
  source: "home",
  file: { body: "---\nname: run-checks\n---\n" },
};
const skillDelete = { name: "run-checks", source: "home", file: null };
const create = { factoryId: factory.id, title: "Fix the login bug", text: "SSO fails." };
const advance = { workItemId: workItem.id, stage: "done" };
const delegate = { workItemId: workItem.id, role: "implement", task: "Fix the SSO callback." };
const gate = { workItemId: workItem.id, question: "Ship it?", resumeStage: "done" };
const dismiss = { workItemId: workItem.id, dismissed: true };

it.effect.each([
  ["t3_factory_list", threadCaller(supervisedThreadId), {}, ["ran", "list"]],
  ["t3_factory_read", readOnlyClient, { factoryId: factory.id }, ["ran", "read"]],
  ["t3_factory_save", threadCaller(supervisedThreadId), save, ["capability_denied"]],
  ["t3_factory_save", readOnlyClient, save, ["capability_denied"]],
  ["t3_factory_save", threadCaller(fullAccessThreadId), save, ["ran", "save"]],
  ["t3_factory_delete", threadCaller(supervisedThreadId), remove, ["capability_denied"]],
  ["t3_factory_delete", threadCaller(fullAccessThreadId), remove, ["ran", "delete"]],
  ["t3_factory_skill_list", readOnlyClient, {}, ["ran", "skills.list"]],
  ["t3_factory_skill_save", threadCaller(supervisedThreadId), skillSave, ["capability_denied"]],
  ["t3_factory_skill_save", readOnlyClient, skillDelete, ["capability_denied"]],
  ["t3_factory_skill_save", threadCaller(fullAccessThreadId), skillSave, ["ran", "skills.save"]],
  [
    "t3_factory_skill_save",
    threadCaller(fullAccessThreadId),
    skillDelete,
    ["ran", "skills.delete"],
  ],
  ["t3_work_item_list", threadCaller(supervisedThreadId), {}, ["ran", "listWorkItems"]],
  // The Foreman runs full access, above a supervised caller.
  [
    "t3_work_item_create",
    threadCaller(supervisedThreadId),
    create,
    ["runtime_mode_escalation_denied"],
  ],
  ["t3_work_item_create", readOnlyClient, create, ["capability_denied"]],
  [
    "t3_work_item_create",
    threadCaller(fullAccessThreadId),
    create,
    ["ran", "read", "createWorkItem"],
  ],
  [
    "t3_factory_delegate",
    threadCaller(foremanThreadId),
    delegate,
    ["ran", "delegateTask:work-item:1:implement:Fix the SSO callback."],
  ],
  ["t3_work_item_advance", threadCaller(foremanThreadId), advance, ["ran", "advanceWorkItem"]],
  ["t3_work_item_advance", threadCaller(supervisedThreadId), advance, ["capability_denied"]],
  ["t3_work_item_gate", threadCaller(supervisedThreadId), gate, ["capability_denied"]],
  ["t3_work_item_dismiss_failure", readOnlyClient, dismiss, ["capability_denied"]],
  [
    "t3_work_item_dismiss_failure",
    threadCaller(supervisedThreadId),
    dismiss,
    ["ran", "setWorkItemFailureDismissed"],
  ],
] as const)("%s from %o: %o", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(Effect.map((outcome) => expect(outcome).toEqual(expected))),
);
