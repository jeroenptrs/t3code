import { describe, expect, it } from "@effect/vitest";
import { AuthUserId } from "@t3tools/contracts/authUser";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { JiraError } from "@t3tools/contracts/jira";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as JiraDriver from "@t3tools/issue-tracker-jira/server/driver";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { encodeIssueTrackerCredential } from "../issue/IssueTrackerHostLive.ts";
import { JiraActingUser } from "./JiraActingUser.ts";
import type { JiraConfig, JiraServerIdentity } from "./JiraConfig.ts";
import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraServerTracker from "./JiraServerTracker.ts";
import * as JiraService from "./JiraService.ts";
import * as JiraUserCredentials from "./JiraUserCredentials.ts";

const KIND = IssueTrackerKind.make("jira");
const SITE = "acme.atlassian.net";
const GATEWAY = "https://api.atlassian.com";
/** A scoped token: no email, so it goes through the gateway as a bearer token. */
const config: JiraConfig = {
  reader: "bot",
  identities: [
    {
      name: "bot",
      site: SITE,
      authMethod: "scoped-token",
      token: Redacted.make("bot-token"),
      cloudId: "cloud-1",
    },
  ],
};

const ADA = AuthUserId.make("ada");
/** Signed in, but stored no personal token. */
const LIN = AuthUserId.make("lin");
/** Stored a token whose secret has since gone. */
const GONE = AuthUserId.make("gone");
const ada: JiraServerIdentity = {
  name: "user:ada:v1",
  site: SITE,
  authMethod: "basic",
  email: "ada@acme.test",
  token: Redacted.make("ada-token"),
  personal: { userId: ADA, createdAt: "v1" },
};

const status = { name: "In Progress", statusCategory: { key: "indeterminate" } };
const issue = {
  id: "10001",
  key: "ABC-12",
  fields: {
    summary: "Fix the login",
    status,
    project: { key: "ABC" },
    created: "2026-09-30T08:00:00.000+0000",
    updated: "2026-10-01T08:00:00.000+0000",
  },
  transitions: [
    { id: "11", name: "Finish", to: { name: "Done", statusCategory: { key: "done" } } },
  ],
};

interface Seen {
  readonly route: string;
  readonly origin: string;
  readonly authorization: string | undefined;
}

/** A Jira that answers what the detail and a comment read, wherever the request was sent. */
function fakeJira() {
  const requests: Seen[] = [];
  const answers: Record<string, unknown> = {
    "GET /rest/api/3/issue/ABC-12": issue,
    "GET /rest/api/3/issue/ABC-12/comment": { comments: [], total: 0 },
    "GET /rest/api/3/mypermissions": {
      permissions: {
        TRANSITION_ISSUES: { havePermission: true },
        ADD_COMMENTS: { havePermission: true },
        EDIT_ISSUES: { havePermission: false },
        ASSIGN_ISSUES: { havePermission: true },
      },
    },
    "GET /rest/api/3/myself": { accountId: "acc", displayName: "Someone" },
    "POST /rest/api/3/issue/ABC-12/comment": { id: "900" },
  };
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/ex\/jira\/[^/]+/u, "");
      const route = `${request.method} ${path}`;
      requests.push({ route, origin: url.origin, authorization: request.headers.authorization });
      const answer = route in answers ? answers[route] : undefined;
      return HttpClientResponse.fromWeb(
        request,
        answer === undefined
          ? Response.json({ errorMessages: [`No answer for ${route}`] }, { status: 400 })
          : Response.json(answer, { status: request.method === "POST" ? 201 : 200 }),
      );
    }),
  );
  return { http, requests };
}

const serve = (jira: JiraConfig | undefined, stored: Option.Option<Uint8Array> = Option.none()) => {
  const { http, requests } = fakeJira();
  const posted: Array<string> = [];
  const services = JiraServerTracker.hostLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(JiraIdentities.JiraIdentities, JiraIdentities.make(jira)),
        Layer.mock(JiraUserCredentials.JiraUserCredentials)({
          identityFor: (userId) =>
            userId === GONE
              ? Effect.fail(new JiraError({ reason: "unauthorized", message: "Token gone." }))
              : Effect.succeed(userId === ADA ? ada : undefined),
          recordRejected: () => Effect.void,
        }),
        Layer.mock(JiraService.JiraService)({
          recordPostedComment: (site, key, id) =>
            Effect.sync(() => void posted.push(`${site} ${key} ${id}`)),
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeed(stored) }),
        Layer.succeed(HttpClient.HttpClient, http),
      ),
    ),
  );
  const tracker = JiraServerTracker.serve(KIND, JiraDriver.make).pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<Pick<StandaloneIssueTrackerApi, "create" | "comment" | "update" | "setState">>,
    ),
    Effect.provide(services),
  );
  return { tracker, requests, posted };
};

const target = { cwd: "/repo", host: SITE, scope: "ABC", key: "ABC-12" };
const as = (userId: AuthUserId) => Effect.provideService(JiraActingUser, userId);

describe("JiraServerTracker", () => {
  it.effect("reads as the reader through the gateway, read-only, with links on the site", () =>
    Effect.gen(function* () {
      const { tracker, requests, posted } = serve(config);
      const api = yield* tracker;
      expect(api.standalone).toMatchObject({ host: SITE, serverManaged: true });
      expect(api.parseIssueUrl(new URL(`https://${SITE}/browse/ABC-12`))).toMatchObject({
        host: SITE,
        key: "ABC-12",
      });

      // A signed-in user without a token reads as the reader, as an agent does.
      for (const read of [api.getIssue(target), api.getIssue(target).pipe(as(LIN))]) {
        const detail = yield* read;
        expect(detail).toMatchObject({
          url: `https://${SITE}/browse/ABC-12`,
          viewer: null,
          viewerPermissions: {
            setState: false,
            comment: false,
            edit: false,
            labels: false,
            assignees: false,
          },
        });
      }
      expect(new Set(requests.map((request) => request.origin))).toEqual(new Set([GATEWAY]));
      expect(new Set(requests.map((request) => request.authorization))).toEqual(
        new Set(["Bearer bot-token"]),
      );

      const reads = requests.length;
      const writes = [
        api.comment({ ...target, body: "Hi" }),
        api.setState({ ...target, state: "Done" }),
        api.update({ ...target, title: "New" }),
        api.create({ ...target, title: "New", body: "", labels: [], assignees: [] }).pipe(as(LIN)),
      ];
      for (const write of writes) {
        expect(yield* Effect.flip(write)).toMatchObject({
          reason: "failed",
          detail: expect.stringContaining("Settings → Account"),
        });
      }
      expect([requests.length, posted]).toEqual([reads, []]);
    }),
  );

  it.effect("reads and writes as a signed-in user's own token, and records what it posts", () =>
    Effect.gen(function* () {
      const { tracker, requests, posted } = serve(config);
      const api = yield* tracker;
      const detail = yield* api.getIssue(target).pipe(as(ADA));
      expect(detail.viewer).toBe("Someone");
      expect(detail.viewerPermissions).toMatchObject({ comment: true, edit: false });
      yield* api.comment({ ...target, body: "Looks good" }).pipe(as(ADA));
      const basic = `Basic ${Buffer.from("ada@acme.test:ada-token").toString("base64")}`;
      expect(
        new Set(requests.map((request) => `${request.origin} ${request.authorization}`)),
      ).toEqual(new Set([`https://${SITE} ${basic}`]));
      expect(requests.map((request) => request.route)).toContain(
        "POST /rest/api/3/issue/ABC-12/comment",
      );
      // A watch skips it: the comment is T3 Code's own.
      expect(posted).toEqual([`${SITE} ABC-12 900`]);

      // A token whose secret is gone fails, rather than reading as the reader.
      const before = requests.length;
      expect(yield* Effect.flip(api.getIssue(target).pipe(as(GONE)))).toMatchObject({
        reason: "unauthenticated",
        detail: "Token gone.",
      });
      expect(requests.length).toBe(before);
    }),
  );

  it.effect("leaves upstream's tracker and its stored credential alone without identities", () =>
    Effect.gen(function* () {
      const stored = encodeIssueTrackerCredential({
        token: "saved",
        fields: { site: "beta", email: "me@beta.test" },
      });
      const { tracker, requests } = serve(undefined, Option.some(stored));
      const api = yield* tracker;
      expect(api.standalone.host).toBe("atlassian.net");
      expect(api.standalone.serverManaged).toBeUndefined();
      yield* api.getIssue({ ...target, host: "atlassian.net" }).pipe(as(ADA));
      expect(new Set(requests.map((request) => request.origin))).toEqual(
        new Set(["https://beta.atlassian.net"]),
      );
    }),
  );
});
