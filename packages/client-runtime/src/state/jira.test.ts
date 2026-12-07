import type { JiraIssueInput } from "@t3tools/contracts/jira";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "vite-plus/test";

import {
  JIRA_NOT_CONFIGURED,
  jiraIssueUrl,
  resolveJiraCapabilities,
  createJiraEnvironmentAtoms,
} from "./jira.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { it as effectIt } from "@effect/vitest";

const SITE = "acme.atlassian.net";

describe("jiraIssueUrl", () => {
  it("links to the issue's browse page", () => {
    expect(jiraIssueUrl({ site: SITE, key: "ABC-1" })).toBe(
      "https://acme.atlassian.net/browse/ABC-1",
    );
  });
});

describe("resolveJiraCapabilities", () => {
  const configured = { ...JIRA_NOT_CONFIGURED, configured: true };

  it("is unknown until the server first answers", () => {
    expect(resolveJiraCapabilities(AsyncResult.initial(true))).toBeNull();
  });

  it("treats a failure, such as a server that predates Jira, as not configured", () => {
    expect(resolveJiraCapabilities(AsyncResult.failure(Cause.die("unknown method")))).toEqual(
      JIRA_NOT_CONFIGURED,
    );
  });

  it("keeps the last answer through a later failure", () => {
    const previous = Option.some(AsyncResult.success(configured));
    expect(
      resolveJiraCapabilities(AsyncResult.failureWithPrevious(Cause.die("offline"), { previous })),
    ).toEqual(configured);
  });
});

describe("Jira issue reads", () => {
  const TARGET = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("jira-environment"),
    label: "Jira environment",
    httpBaseUrl: "https://jira-environment.example.test",
    wsBaseUrl: "wss://jira-environment.example.test",
  });

  effectIt.effect("skip the server's cache only for an explicit refresh", () =>
    Effect.gen(function* () {
      const sent: Array<JiraIssueInput> = [];
      const client = {
        [WS_METHODS.jiraIssue]: (input: JiraIssueInput) =>
          Effect.sync(() => {
            sent.push(input);
            return { site: input.site, key: input.key };
          }),
      } as unknown as WsRpcProtocolClient;
      const session = { client } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _id,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const atoms = createJiraEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
      );
      const registry = AtomRegistry.make();
      const target = {
        environmentId: TARGET.environmentId,
        input: { site: SITE, key: "ABC-1" },
      };
      const atom = atoms.issue(target);
      const unmount = registry.mount(atom);
      const settled = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });

      yield* settled;
      registry.refresh(atom);
      yield* settled;
      atoms.refreshIssue(registry, target);
      yield* settled;
      registry.refresh(atom);
      yield* settled;

      expect(sent).toEqual([
        { site: SITE, key: "ABC-1" },
        { site: SITE, key: "ABC-1" },
        { site: SITE, key: "ABC-1", refresh: true },
        { site: SITE, key: "ABC-1" },
      ]);
      unmount();
      registry.dispose();
    }),
  );
});
