/**
 * Upstream's Jira tracker as a server with Jira identities serves it. The tracker holds no token:
 * it asks `IssueTrackerHost.credentials` on every request, and `hostLayer` answers there with the
 * signed-in user's personal token when they stored one for the reader's site, else the reader
 * identity. `serve` then makes a read as the reader identity read-only, keeps the fork's site as
 * the tracker's host, and records the comments it posts so Jira watches skip them. A server
 * without Jira identities gets upstream's tracker and its Settings connection unchanged.
 */
import { IssueTrackerKind, type IssueViewerPermissions } from "@t3tools/contracts/issue";
import {
  JIRA_ISSUE_TRACKER_KIND,
  parseJiraIssueUrl,
  type JiraError,
} from "@t3tools/contracts/jira";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as IssueTrackerHostLive from "../issue/IssueTrackerHostLive.ts";
import { JiraActingUser } from "./JiraActingUser.ts";
import * as JiraApi from "./JiraApi.ts";
import type { JiraServerIdentity } from "./JiraConfig.ts";
import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraReadCache from "./JiraReadCache.ts";
import * as JiraService from "./JiraService.ts";
import * as JiraUserCredentials from "./JiraUserCredentials.ts";

const KIND = IssueTrackerKind.make(JIRA_ISSUE_TRACKER_KIND);

const NO_PERMISSIONS: IssueViewerPermissions = {
  setState: false,
  comment: false,
  edit: false,
  labels: false,
  assignees: false,
};

const REASONS: Record<JiraError["reason"], IssueTrackerError["reason"]> = {
  "not-configured": "missing-tool",
  "personal-token-required": "unauthenticated",
  unauthorized: "unauthenticated",
  forbidden: "failed",
  "not-found": "not-found",
  invalid: "failed",
  unavailable: "failed",
};

const toTrackerError = (operation: string) => (error: JiraError) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason: REASONS[error.reason],
    detail: error.message,
    cause: error,
  });

/** An identity as the credential upstream's Jira client signs with. */
export function toCredential(identity: JiraServerIdentity): IssueTrackerCredential {
  return {
    token: Redacted.value(identity.token),
    fields: {
      site: identity.site,
      ...(identity.authMethod === "basic" && identity.email !== undefined
        ? { email: identity.email }
        : {}),
      ...(identity.cloudId === undefined ? {} : { cloudId: identity.cloudId }),
    },
  };
}

/**
 * Who a Jira call runs as: the acting user's personal token for the reader's site, else the
 * reader identity. A user whose stored secret is gone fails rather than reading as the reader.
 */
const actingIdentity = Effect.fn("JiraServerTracker.actingIdentity")(
  function* (operation: string) {
    const identities = yield* JiraIdentities.JiraIdentities;
    const credentials = yield* JiraUserCredentials.JiraUserCredentials;
    const reader = yield* identities.reader;
    const userId = yield* JiraActingUser;
    if (userId === null) return reader;
    return (yield* credentials.identityFor(userId, reader.site)) ?? reader;
  },
  (effect, operation) => Effect.mapError(effect, toTrackerError(operation)),
);

/**
 * The server's credentials, with Jira's chosen per call on a server with Jira identities. Every
 * other tracker, and Jira on a server without identities, reads what Settings stored.
 */
export const hostLayer = Layer.effect(
  IssueTrackerHost.IssueTrackerHost,
  Effect.gen(function* () {
    const stored = yield* IssueTrackerHost.IssueTrackerHost;
    const identities = yield* JiraIdentities.JiraIdentities;
    const context = yield* Effect.context<
      JiraIdentities.JiraIdentities | JiraUserCredentials.JiraUserCredentials
    >();
    return IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: (tracker) =>
          tracker !== KIND || !identities.configured
            ? stored.credentials.get(tracker)
            : actingIdentity("readCredential").pipe(
                Effect.map((identity) => Option.some(toCredential(identity))),
                Effect.provideContext(context),
              ),
      },
    });
  }),
).pipe(Layer.provide(IssueTrackerHostLive.layer));

const COMMENT_PATH = /\/rest\/api\/3\/issue\/([^/]+)\/comment$/u;
const decodePostedComment = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
);

/**
 * Records each comment posted through this client, so a Jira watch does not wake its agent for
 * a comment T3 Code wrote. The body is read here, so the response is handed on rebuilt from it.
 */
const recordingComments = (
  client: HttpClient.HttpClient,
  record: (key: string, commentId: string) => Effect.Effect<void>,
) =>
  HttpClient.transform(client, (response, request) => {
    const key = request.method === "POST" ? COMMENT_PATH.exec(new URL(request.url).pathname) : null;
    if (key === null) return response;
    return response.pipe(
      Effect.filterOrElse(
        (answer) => answer.status < 200 || answer.status >= 300,
        Effect.fnUntraced(function* (answer) {
          const bytes = yield* answer.arrayBuffer;
          const posted = decodePostedComment(new TextDecoder().decode(bytes));
          if (Option.isSome(posted)) {
            yield* record(decodeURIComponent(key[1]!).toUpperCase(), posted.value.id);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(bytes, { status: answer.status, headers: { ...answer.headers } }),
          );
        }),
      ),
    );
  });

/**
 * Upstream's Jira tracker for a server with Jira identities. Only a call for a signed-in user with
 * a personal token writes, as that user, and sees their permissions; a call as the reader reads
 * with every permission off and refuses every write.
 */
const make = Effect.fn("JiraServerTracker.make")(function* (
  build: Effect.Effect<
    StandaloneIssueTrackerApi,
    never,
    HttpClient.HttpClient | IssueTrackerHost.IssueTrackerHost
  >,
) {
  const reader = yield* Effect.orDie((yield* JiraIdentities.JiraIdentities).reader);
  const credentials = yield* JiraUserCredentials.JiraUserCredentials;
  const jira = yield* JiraService.JiraService;
  const client = yield* HttpClient.HttpClient;
  const context = yield* Effect.context<
    JiraIdentities.JiraIdentities | JiraUserCredentials.JiraUserCredentials
  >();
  const upstream = yield* build.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      recordingComments(client, (key, commentId) =>
        jira.recordPostedComment(reader.site, key, commentId),
      ),
    ),
  );

  /** Runs a call as the acting identity; a personal token Jira refuses is recorded on it. */
  const as = <A>(
    operation: string,
    call: (personal: boolean) => Effect.Effect<A, IssueTrackerError>,
  ): Effect.Effect<A, IssueTrackerError> =>
    actingIdentity(operation).pipe(
      Effect.provideContext(context),
      Effect.flatMap((identity) =>
        identity.personal === undefined
          ? call(false)
          : call(true).pipe(
              Effect.catchIf(
                (error) => error.reason === "unauthenticated",
                (error) =>
                  credentials.recordRejected(identity, error.detail).pipe(
                    Effect.ignore,
                    Effect.andThen(
                      Effect.fail(
                        new IssueTrackerError({
                          tracker: KIND,
                          operation,
                          reason: "unauthenticated",
                          detail:
                            "Jira rejected your personal Jira token. Update or remove it in Settings → Account.",
                          cause: error,
                        }),
                      ),
                    ),
                  ),
              ),
            ),
      ),
    );

  const refused = (operation: string) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: "failed",
      detail: JiraService.personalTokenRequired.message,
    });

  /** A write, made only as the signed-in user's own token. */
  const writing =
    <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueTrackerError>) =>
    (input: I) =>
      as(operation, (personal) => (personal ? call(input) : Effect.fail(refused(operation))));

  const { create, comment, update, setState, listCandidates } = upstream;
  // Named one by one, so a method upstream adds later is not served unguarded.
  return {
    kind: upstream.kind,
    capabilities: upstream.capabilities,
    standalone: {
      ...upstream.standalone,
      // Fork: the site is the host, as every stored Jira link and trigger observation names it.
      host: reader.site,
      credential: { label: "Server identity", helpUrl: null },
      serverManaged: true,
    },
    parseIssueUrl: (url) => parseJiraIssueUrl(url, reader.site),
    // The reader identity is the connection, whatever credential Settings passes.
    probeCredential: () => upstream.probeCredential(toCredential(reader)),
    getViewer: (input) => as("getViewer", () => upstream.getViewer(input)),
    listIssues: (input) => as("listIssues", () => upstream.listIssues(input)),
    getComments: (input) => as("getComments", () => upstream.getComments(input)),
    getIssue: (input) =>
      as("getIssue", (personal) =>
        personal
          ? upstream.getIssue(input)
          : // The reader is a server account, not the person looking at the issue.
            upstream.getIssue(input).pipe(
              Effect.map((issue) => ({
                ...issue,
                viewer: null,
                viewerPermissions: NO_PERMISSIONS,
              })),
            ),
      ),
    ...(create === undefined ? {} : { create: writing("create", create) }),
    ...(comment === undefined ? {} : { comment: writing("comment", comment) }),
    ...(update === undefined ? {} : { update: writing("update", update) }),
    ...(setState === undefined ? {} : { setState: writing("setState", setState) }),
    ...(listCandidates === undefined
      ? {}
      : { listCandidates: (input) => as("listCandidates", () => listCandidates(input)) }),
  } satisfies StandaloneIssueTrackerApi as StandaloneIssueTrackerApi;
});

/** A standalone tracker as this server serves it: Jira through its identities where configured. */
export const serve = Effect.fn("JiraServerTracker.serve")(function* (
  kind: IssueTrackerKind,
  build: Effect.Effect<
    StandaloneIssueTrackerApi,
    never,
    HttpClient.HttpClient | IssueTrackerHost.IssueTrackerHost
  >,
) {
  const identities = yield* JiraIdentities.JiraIdentities;
  return kind === KIND && identities.configured ? yield* make(build) : yield* build;
});

/**
 * What the tracker is built from. These are the instances the Jira services build, by layer
 * memoization, so a comment posted here is one a Jira watch knows T3 Code posted.
 */
export const layerDependencies = JiraService.layer.pipe(
  Layer.provideMerge(JiraUserCredentials.layer),
  Layer.provideMerge(JiraApi.layer),
  Layer.provide(JiraReadCache.layer),
  Layer.provideMerge(JiraIdentities.layer),
);
