import { expect, it } from "@effect/vitest";
import { AuthUserId } from "@t3tools/contracts/authUser";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as UrlParams from "effect/http/UrlParams";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { JiraConfig } from "./JiraConfig.ts";
import * as JiraApi from "./JiraApi.ts";
import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraReadCache from "./JiraReadCache.ts";
import { SITE } from "./JiraLinks.testkit.ts";
import * as JiraService from "./JiraService.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as JiraUserCredentials from "./JiraUserCredentials.ts";

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const config: JiraConfig = {
  reader: "bot",
  identities: [
    {
      name: "bot",
      site: "acme.atlassian.net",
      authMethod: "scoped-token",
      token: Redacted.make("secret-token"),
      cloudId: "cloud-1",
    },
  ],
};

const issue = (key: string) => ({
  id: key,
  key,
  fields: {
    summary: `Issue ${key}`,
    status: { name: "Done", statusCategory: { key: "done" } },
  },
});

/** A fake Jira answering by path and authorization; every request is recorded. */
const makeJira = (
  respond: (
    path: string,
    body: unknown,
    authorization: string | undefined,
    url: URL,
  ) => { status: number; body: unknown },
) => {
  const requests: Array<Recorded> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      url.search = UrlParams.toString(request.urlParams);
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({
        method: request.method,
        url: request.url,
        query: url.searchParams,
        authorization: request.headers.authorization,
        body,
      });
      const path = url.pathname.replace("/ex/jira/cloud-1", "");
      const answer = respond(path, body, request.headers.authorization, url);
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(answer.body), { status: answer.status }),
      );
    }),
  );
  return { requests, client };
};

/** Personal tokens live in memory; everything else is the real service. */
const memorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const entries = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(entries.get(name))),
    set: (name, value) => Effect.sync(() => void entries.set(name, value)),
    create: (name, value) => Effect.sync(() => void entries.set(name, value)),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void entries.delete(name)),
  });
});

const serviceLayer = (jiraConfig: JiraConfig | undefined, client: HttpClient.HttpClient) =>
  JiraService.layer.pipe(
    Layer.provideMerge(JiraUserCredentials.layer),
    Layer.provide(memorySecretStore),
    Layer.provide(JiraApi.layer),
    Layer.provide(JiraReadCache.layer),
    Layer.provide(Layer.succeed(JiraIdentities.JiraIdentities, JiraIdentities.make(jiraConfig))),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const run = <A, E>(
  jiraConfig: JiraConfig | undefined,
  client: HttpClient.HttpClient,
  effect: Effect.Effect<
    A,
    E,
    JiraService.JiraService | JiraUserCredentials.JiraUserCredentials | SqlClient.SqlClient
  >,
) => effect.pipe(Effect.provide(serviceLayer(jiraConfig, client)));

it.effect("capabilities says unconfigured without touching Jira", () => {
  const jira = makeJira(() => ({ status: 500, body: null }));
  return run(
    undefined,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      expect(yield* service.capabilities()).toEqual({
        configured: false,
        identities: [],
        reader: null,
        viewer: null,
        readerError: null,
        personalTokens: false,
        personalCredential: null,
      });
      expect((yield* service.filters({}).pipe(Effect.flip)).reason).toBe("not-configured");
      expect(jira.requests).toEqual([]);
    }),
  );
});

it.effect("capabilities reports a rejected reader instead of failing", () => {
  const jira = makeJira(() => ({ status: 401, body: { errorMessages: ["Unauthorized"] } }));
  return run(
    config,
    jira.client,
    Effect.gen(function* () {
      const capabilities = yield* (yield* JiraService.JiraService).capabilities();
      expect(capabilities.configured).toBe(true);
      expect(capabilities.reader).toEqual({
        name: "bot",
        site: "acme.atlassian.net",
        authMethod: "scoped-token",
        reader: true,
      });
      expect(capabilities.viewer).toBeNull();
      expect(capabilities.readerError).toContain("bot");
      expect(jira.requests[0]).toMatchObject({
        url: "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/myself",
        authorization: "Bearer secret-token",
      });
    }),
  );
});

it.effect("fetches many keys in one request per hundred, dropping malformed keys", () => {
  const jira = makeJira((_path, body) => {
    const keys = (body as { issueIdsOrKeys: ReadonlyArray<string> }).issueIdsOrKeys;
    // ABC-2 is not visible to the reader, so Jira leaves it out.
    return {
      status: 200,
      body: { issues: keys.filter((key) => key !== "ABC-2").map(issue), issueErrors: [] },
    };
  });
  return run(
    config,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      const keys = Array.from({ length: 150 }, (_, index) => `ABC-${index + 1}`);
      const summaries = yield* service.issuesByKeys("acme.atlassian.net", [
        ...keys,
        "ABC-1",
        "not a key",
      ]);
      expect(summaries.length).toBe(149);
      expect(summaries.some((summary) => summary.key === "ABC-2")).toBe(false);
      const bulk = jira.requests.filter((request) => request.url.endsWith("/issue/bulkfetch"));
      expect(
        bulk.map(
          (request) => (request.body as { issueIdsOrKeys: unknown[] }).issueIdsOrKeys.length,
        ),
      ).toEqual([100, 50]);
    }),
  );
});

const ALICE = AuthUserId.make("alice");
const BOB = AuthUserId.make("bob");
const basic = (who: string) =>
  `Basic ${Buffer.from(`${who}@acme.test:${who}-token`).toString("base64")}`;

/** Jira as three accounts: the bot's bearer token and Alice's and Bob's personal tokens. */
const makePeopleJira = (rejected: Set<string>) =>
  makeJira((path, _body, authorization) => {
    if (path === "/_edge/tenant_info") return { status: 200, body: { cloudId: "cloud-1" } };
    const who =
      authorization === "Bearer secret-token"
        ? "bot"
        : ["alice", "bob"].find((name) => authorization === basic(name));
    if (who === undefined || rejected.has(who)) return { status: 401, body: null };
    switch (path) {
      case "/rest/api/3/myself":
        return { status: 200, body: { accountId: `acc-${who}`, displayName: who } };
      case "/rest/api/3/filter/search":
        return {
          status: 200,
          body: { values: [{ id: "10000", name: `Seen by ${who}`, jql: "x" }] },
        };
      default:
        return { status: 404, body: null };
    }
  });

const storeToken = (userId: AuthUserId, who: string) =>
  Effect.gen(function* () {
    const credentials = yield* JiraUserCredentials.JiraUserCredentials;
    yield* credentials.set(userId, { email: `${who}@acme.test`, token: `${who}-token` });
  });

it.effect("reads as the acting user's own token, and as the reader for everyone else", () => {
  const jira = makePeopleJira(new Set());
  return run(
    config,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      yield* storeToken(ALICE, "alice");
      yield* storeToken(BOB, "bob");
      const filterReads = () =>
        jira.requests.filter((request) => request.url.endsWith("/filter/search")).length;
      const nameFor = (actingUserId?: AuthUserId) =>
        service
          .filters({ query: "Seen" }, { actingUserId })
          .pipe(Effect.map((result) => result.filters[0]?.name));

      expect(yield* nameFor(ALICE)).toBe("Seen by alice");
      expect(yield* nameFor(BOB)).toBe("Seen by bob");
      expect(yield* nameFor()).toBe("Seen by bot");
      expect(yield* nameFor(AuthUserId.make("carol"))).toBe("Seen by bot");
      expect(filterReads()).toBe(3);
      // Each account's read is cached for that account only.
      expect(yield* nameFor(ALICE)).toBe("Seen by alice");
      expect(filterReads()).toBe(3);

      const capabilities = yield* service.capabilities({ actingUserId: ALICE });
      expect(capabilities.personalTokens).toBe(true);
      expect(capabilities.personalCredential?.account?.accountId).toBe("acc-alice");
      expect(capabilities.viewer?.accountId).toBe("acc-bot");
      expect(yield* service.capabilities()).toMatchObject({
        personalTokens: false,
        personalCredential: null,
      });
    }),
  );
});

it.effect("a personal token Jira rejects is recorded and never falls back to the reader", () => {
  const rejected = new Set<string>();
  const jira = makePeopleJira(rejected);
  return run(
    config,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      yield* storeToken(ALICE, "alice");
      rejected.add("alice");
      const count = jira.requests.length;

      const error = yield* service
        .filters({ query: "Seen" }, { actingUserId: ALICE })
        .pipe(Effect.flip);
      expect(error.reason).toBe("unauthorized");
      expect(error.message).toContain("Settings → Account");
      expect(
        jira.requests.slice(count).map((request) => request.authorization === basic("alice")),
      ).toEqual([true]);

      const capabilities = yield* service.capabilities({ actingUserId: ALICE });
      expect(capabilities.personalCredential?.error).toBe(
        "Jira rejected your personal Jira token.",
      );
    }),
  );
});

it.effect("offers a project's issue types for editing a proposal, as the caller", () => {
  const people = makeJira((path, _body, authorization) => {
    if (path === "/_edge/tenant_info") return { status: 200, body: { cloudId: "cloud-1" } };
    if (authorization !== basic("alice") && authorization !== "Bearer secret-token") {
      return { status: 401, body: null };
    }
    switch (path) {
      case "/rest/api/3/myself":
        return { status: 200, body: { accountId: "acc-alice", displayName: "alice" } };
      case "/rest/api/3/issue/createmeta/ABC/issuetypes":
        return {
          status: 200,
          body: {
            issueTypes: [
              { id: "1", name: "Geschichte", untranslatedName: "Story", subtask: false },
              { id: "2", name: "Sub-task", subtask: true },
            ],
          },
        };
      default:
        return { status: 404, body: null };
    }
  });
  return run(
    config,
    people.client,
    Effect.gen(function* () {
      yield* storeToken(ALICE, "alice");
      const service = yield* JiraService.JiraService;
      const meta = yield* service.createMeta(
        { site: "acme.atlassian.net", projectKey: "ABC" },
        { actingUserId: ALICE },
      );
      expect(meta).toEqual({
        issueTypes: [
          { id: "1", name: "Story", subtask: false },
          { id: "2", name: "Sub-task", subtask: true },
        ],
      });
      const reads = people.requests.filter((request) => request.url.includes("createmeta"));
      expect(reads.map((request) => request.authorization)).toEqual([basic("alice")]);
    }),
  );
});

it.effect("reads a watched issue's newest comments as the service identity, never cached", () => {
  const jira = makeJira((path, _body, authorization) => {
    // Alice's token only verifies; the watch must never read with it.
    if (path === "/_edge/tenant_info") return { status: 200, body: { cloudId: "cloud-1" } };
    if (authorization === basic("alice") && path === "/rest/api/3/myself") {
      return { status: 200, body: { accountId: "acc-alice", displayName: "Alice" } };
    }
    if (authorization !== "Bearer secret-token") return { status: 401, body: null };
    switch (path) {
      case "/rest/api/3/myself":
        return { status: 200, body: { accountId: "acc-bot", displayName: "Bot" } };
      case "/rest/api/3/issue/ABC-1/comment":
        return {
          status: 200,
          body: {
            total: 1,
            comments: [
              {
                id: "100",
                author: { accountId: "acc-ada", displayName: "Ada" },
                created: "2026-10-14T10:00:00.000+0000",
              },
            ],
          },
        };
      default:
        return { status: 404, body: null };
    }
  });
  return run(
    config,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      yield* storeToken(ALICE, "alice");
      const read = yield* service.watchComments(SITE, "ABC-1");
      expect([...read.ownAccountIds]).toEqual(["acc-bot"]);
      expect(read.comments.map((comment) => [comment.id, comment.author?.accountId])).toEqual([
        ["100", "acc-ada"],
      ]);
      yield* service.watchComments(SITE, "ABC-1");
      const commentReads = jira.requests.filter((request) =>
        new URL(request.url).pathname.endsWith("/issue/ABC-1/comment"),
      );
      expect(commentReads).toHaveLength(2);
      expect(new Set(commentReads.map((request) => request.authorization))).toEqual(
        new Set(["Bearer secret-token"]),
      );
    }),
  );
});

it.effect("tells a watch which comments T3 Code posted and which accounts are its own", () => {
  const agentConfig: JiraConfig = {
    reader: "bot",
    identities: [
      ...config.identities,
      {
        name: "agent",
        site: SITE,
        authMethod: "scoped-token",
        token: Redacted.make("agent-token"),
        cloudId: "cloud-1",
      },
    ],
  };
  const comment = (id: string, accountId: string) => ({
    id,
    author: { accountId, displayName: accountId },
    created: "2026-10-14T10:00:00.000+0000",
  });
  const jira = makeJira((path, body, authorization) => {
    if (path === "/_edge/tenant_info") return { status: 200, body: { cloudId: "cloud-1" } };
    if (path === "/rest/api/3/myself") {
      const accountId =
        authorization === "Bearer secret-token"
          ? "acc-bot"
          : authorization === "Bearer agent-token"
            ? "acc-agent"
            : authorization === basic("alice")
              ? "acc-alice"
              : null;
      return accountId === null
        ? { status: 401, body: null }
        : { status: 200, body: { accountId, displayName: accountId } };
    }
    if (path !== "/rest/api/3/issue/ABC-1/comment") return { status: 404, body: null };
    if (body !== undefined) return { status: 201, body: comment("10001", "acc-alice") };
    return {
      status: 200,
      body: {
        comments: [
          comment("10003", "acc-ada"),
          comment("10002", "acc-agent"),
          comment("10001", "acc-alice"),
        ],
      },
    };
  });
  return run(
    agentConfig,
    jira.client,
    Effect.gen(function* () {
      const service = yield* JiraService.JiraService;
      // Comments T3 Code posted, such as an approved proposal's or one from the Issues page.
      yield* service.recordPostedComment(SITE, "ABC-1", "10001");
      yield* service.recordPostedComment(SITE, "ABC-1", "10003");

      const read = yield* service.watchComments(SITE, "ABC-1");
      expect([...read.ownAccountIds].toSorted()).toEqual(["acc-agent", "acc-bot"]);
      expect([...read.ownCommentIds].toSorted()).toEqual(["10001", "10003"]);

      // Remembered for a few hours, which covers a watch's next read.
      yield* TestClock.adjust("5 hours");
      expect([...(yield* service.watchComments(SITE, "ABC-1")).ownCommentIds]).toEqual([]);
    }),
  );
});
