import {
  authScopeRequiredResponse,
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthGrantScope,
  mcpClientScopes,
  type AuthEnvironmentScope,
  AuthAccessReadScope,
} from "@t3tools/contracts/auth";
import type { DpopFailureReason } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpForbiddenError,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentConnectApprovalPendingError,
  EnvironmentHttpApi,
  EnvironmentInternalError,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type EnvironmentAuthCredentialFailureReason,
  type EnvironmentAuthInvalidReason,
  type EnvironmentInternalErrorReason,
  type EnvironmentRequestInvalidReason,
  type EnvironmentResourceNotFoundReason,
  EnvironmentUserAccessConflictError,
  type EnvironmentUserAccessConflictReason,
  type EnvironmentOperationForbiddenReason,
} from "@t3tools/contracts/environmentHttp";
import {
  ENTRA_SIGN_IN_ERROR_PARAM,
  ENTRA_SIGN_IN_RETURN_TO_PARAM,
  ENTRA_SIGN_IN_START_PATH,
  type AuthUserAccessActor,
  type AuthUserId,
  type EntraSignInFailureReason,
} from "@t3tools/contracts/authUser";
import { parseOAuthScope } from "@t3tools/shared/oauthScope";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Result from "effect/Result";

import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ConnectRenewal from "./ConnectRenewal.ts";
import { traceAuthenticatedRelayRequest, traceRelayRequest } from "../cloud/traceRelayRequest.ts";
import { deriveAuthClientMetadata } from "./utils.ts";
import { checkRequestDpopProof } from "./dpop.ts";
import { requestUrl } from "../requestUrl.ts";
import * as EntraSignIn from "./EntraSignIn.ts";
import * as UserRegistry from "./UserRegistry.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, CREDENTIAL_RESPONSE_HEADERS)),
);

const appendDpopChallengeHeader = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")),
);

const appendDpopChallengeOnUnauthorized =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (error: EnvironmentAuthInvalidError) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const usesDpop =
      (request.originalUrl.startsWith("/oauth/token") && request.headers.dpop !== undefined) ||
      /^DPoP /i.test(request.headers.authorization ?? "");
    if (usesDpop) {
      yield* appendDpopChallengeHeader;
    }
    return yield* error;
  });

const currentEnvironmentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const annotateEnvironmentRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (endpoint: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const traceId = yield* currentEnvironmentTraceId;

    // A client that drops the connection interrupts the request; that is not a failure.
    yield* Effect.addFinalizer((exit) =>
      exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.logWarning("environment api request failed", {
            endpoint,
            traceId,
            errorTag: causeErrorTag(exit.cause),
            cause: exit.cause,
          })
        : Effect.void,
    );
    yield* Effect.annotateLogsScoped({ "environment.endpoint": endpoint, traceId });
    yield* Effect.annotateCurrentSpan({
      "environment.endpoint": endpoint,
      "http.request.method": request.method,
      "url.path": url._tag === "Some" ? url.value.pathname : "unknown",
    });
  });

export function failEnvironmentAuthInvalid(
  reason: EnvironmentAuthInvalidReason,
  dpopFailureReason?: DpopFailureReason,
  credentialFailureReason?: EnvironmentAuthCredentialFailureReason,
) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason,
          ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
          ...(dpopFailureReason === undefined ? {} : { dpopFailureReason }),
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentInvalidRequest(
  reason: EnvironmentRequestInvalidReason,
  detail?: string,
) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentRequestInvalidError({
          code: "invalid_request",
          reason,
          ...(detail === undefined ? {} : { detail }),
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentScopeRequired(requiredScope: AuthEnvironmentScope) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          ...authScopeRequiredResponse(requiredScope),
          traceId,
        }),
      ),
    ),
  );
}

function failEnvironmentOperationForbidden(reason: EnvironmentOperationForbiddenReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentOperationForbiddenError({
          code: "operation_forbidden",
          reason,
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentNotFound(reason: EnvironmentResourceNotFoundReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentResourceNotFoundError({ code: "not_found", reason, traceId })),
    ),
  );
}

/**
 * `<img>` and WebSocket cannot set headers, so media routes (device hub, preview stream)
 * authenticate the way the `/ws` upgrade does: a cookie for browser sessions, or a short-lived
 * `wsTicket` minted over authenticated HTTP for bearer and DPoP clients.
 */
export const authenticateMediaRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (requiredScope: AuthEnvironmentScope) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateWebSocketUpgrade(request, "media").pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (EnvironmentAuth.isServerAuthCredentialError(error)) {
            return yield* failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
              EnvironmentAuth.serverAuthCredentialFailureReason(error),
            );
          }
          return yield* failEnvironmentInternal("internal_error", error);
        }),
      ),
    );
    if (!session.scopes.includes(requiredScope)) {
      return yield* failEnvironmentScopeRequired(requiredScope);
    }
    return session;
  });
function failUserAccessConflict(reason: EnvironmentUserAccessConflictReason, userId: AuthUserId) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentUserAccessConflictError({
          code: "user_access_conflict",
          reason,
          userId,
          traceId,
        }),
      ),
    ),
  );
}

export const failEnvironmentInternal =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    reason: EnvironmentInternalErrorReason,
    error?: unknown,
    detail?: string,
  ) {
    const traceId = yield* currentEnvironmentTraceId;
    if (error !== undefined) {
      yield* Effect.logError("environment api operation failed", {
        reason,
        traceId,
        cause: error,
      });
    }
    return yield* new EnvironmentInternalError({
      code: "internal_error",
      reason,
      traceId,
      ...(detail === undefined ? {} : { detail }),
    });
  });

// Plaintext LAN servers still need the cookie; TLS arrives through a proxy that sets X-Forwarded-Proto.
const sessionCookieOptions = (request: HttpServerRequest.HttpServerRequest) => ({
  httpOnly: true,
  path: "/",
  sameSite: "lax" as const,
  secure: Option.exists(requestUrl(request), (url) => url.protocol === "https:"),
});

const appendSessionCookie = (
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
  token: string,
  expiresAt: DateTime.DateTime,
) =>
  Effect.fromResult(
    Cookies.set(Cookies.empty, cookieName, token, {
      ...sessionCookieOptions(request),
      expires: DateTime.toDate(expiresAt),
    }),
  ).pipe(
    Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
    Effect.flatMap((cookies) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      ),
    ),
  );

export const requireEnvironmentScope = Effect.fn("environment.auth.requireScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (!session.scopes.has(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

/**
 * Changing a user's access needs `access:write` and a session that is itself a
 * user, so the audit log names the administrator who made the change.
 */
const requireUserAdministrator = Effect.gen(function* () {
  const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
  if (session.userId === undefined) {
    return yield* failEnvironmentOperationForbidden("user_session_required");
  }
  return { type: "user", userId: session.userId } satisfies AuthUserAccessActor;
});

type UserAccessChangeError =
  | UserRegistry.AuthUserNotFoundError
  | UserRegistry.AuthUserTransitionError
  | UserRegistry.AuthUserRoleRequiredError
  | UserRegistry.LastAdministratorError
  | UserRegistry.UserRegistryPersistenceError;

const mapUserAccessErrors = <A>(effect: Effect.Effect<A, UserAccessChangeError>) =>
  effect.pipe(
    Effect.catchTags({
      AuthUserNotFoundError: () => failEnvironmentNotFound("user_not_found"),
      AuthUserTransitionError: (error: UserRegistry.AuthUserTransitionError) =>
        failUserAccessConflict("invalid_transition", error.userId),
      AuthUserRoleRequiredError: (error: UserRegistry.AuthUserRoleRequiredError) =>
        failUserAccessConflict("role_required", error.userId),
      LastAdministratorError: (error: UserRegistry.LastAdministratorError) =>
        failUserAccessConflict("last_administrator", error.userId),
      UserRegistryPersistenceError: (error: UserRegistry.UserRegistryPersistenceError) =>
        failEnvironmentInternal("user_access_change_failed", error),
    }),
  );

const expireSessionCookie = (cookieName: string) =>
  Effect.fromResult(
    Cookies.expireCookie(Cookies.empty, cookieName, {
      httpOnly: true,
      path: "/",
      sameSite: "lax",
    }),
  ).pipe(
    Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
    Effect.flatMap((cookies) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      ),
    ),
  );

export const layerAuthenticatedAuth = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const startTime = yield* Clock.currentTimeNanos;
        const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
              EnvironmentAuth.serverAuthCredentialFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        const endTime = yield* Clock.currentTimeNanos;
        const handler = httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes: new Set(session.scopes),
          }),
        );
        return yield* session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT
          ? traceAuthenticatedRelayRequest(handler, { startTime, endTime })
          : handler;
      }).pipe(Effect.catchTags({ EnvironmentAuthInvalidError: appendDpopChallengeOnUnauthorized }));
  }),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const connectRenewal = yield* ConnectRenewal.ConnectRenewal;
    const users = yield* UserRegistry.UserRegistry;

    return (
      handlers
        .handle(
          "session",
          Effect.fn("environment.auth.session")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const request = yield* HttpServerRequest.HttpServerRequest;
              const result = yield* serverAuth.getSessionState(request);
              const credential = EnvironmentAuth.selectRequestCredential(
                request,
                sessions.cookieName,
                sessions.legacyCookieName,
              );
              if (
                credential?.source === "legacy-cookie" &&
                result.authenticated &&
                result.sessionMethod === "browser-session-cookie" &&
                result.expiresAt
              ) {
                yield* appendSessionCookie(
                  request,
                  sessions.cookieName,
                  credential.token,
                  result.expiresAt,
                );
                yield* appendCredentialResponseHeaders;
              }
              return result;
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("internal_error", error),
            ),
          ),
        )
        .handle(
          "browserSession",
          Effect.fn("environment.auth.browserSession")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const request = yield* HttpServerRequest.HttpServerRequest;
              const previousCredential = EnvironmentAuth.selectRequestCredential(
                request,
                sessions.cookieName,
                sessions.legacyCookieName,
              );
              const result = yield* serverAuth.createBrowserSession(
                args.payload.credential,
                deriveAuthClientMetadata({ request }),
                previousCredential &&
                  EnvironmentAuth.isBrowserCookieCredential(previousCredential.source)
                  ? previousCredential.token
                  : undefined,
              );
              const cookieName = result.cookieName ?? sessions.cookieName;
              const selectedCookie = yield* Effect.fromResult(
                Cookies.set(Cookies.empty, cookieName, result.sessionToken, {
                  ...sessionCookieOptions(request),
                  expires: DateTime.toDate(result.response.expiresAt),
                }),
              ).pipe(Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")));
              const sessionCookies = result.expireNormalCookie
                ? yield* Effect.fromResult(
                    Cookies.expireCookie(
                      selectedCookie,
                      sessions.cookieName,
                      sessionCookieOptions(request),
                    ),
                  ).pipe(
                    Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
                  )
                : selectedCookie;

              yield* HttpEffect.appendPreResponseHandler((_request, response) =>
                Effect.succeed(HttpServerResponse.mergeCookies(response, sessionCookies)),
              );
              yield* appendCredentialResponseHeaders;
              return result.response;
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
              failEnvironmentAuthInvalid(
                EnvironmentAuth.serverAuthCredentialReason(error),
                EnvironmentAuth.serverAuthDpopFailureReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("browser_session_issuance_failed", error),
            ),
          ),
        )
        .handle(
          "token",
          Effect.fn("environment.auth.token")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const request = yield* HttpServerRequest.HttpServerRequest;
              const requestedScopes =
                args.payload.scope === undefined
                  ? undefined
                  : (parseOAuthScope(args.payload.scope)?.filter(Schema.is(AuthGrantScope)) ??
                    null);
              if (requestedScopes === null || requestedScopes?.length === 0) {
                return yield* failEnvironmentInvalidRequest("invalid_scope");
              }
              // Only renewable pairing-link exchanges record the proof; other bootstrap keys are not always trusted.
              const proof =
                args.headers.dpop !== undefined
                  ? yield* checkRequestDpopProof({ request }).pipe(
                      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
                        appendDpopChallengeHeader.pipe(
                          Effect.andThen(
                            failEnvironmentAuthInvalid(
                              "invalid_credential",
                              EnvironmentAuth.serverAuthDpopFailureReason(error),
                            ),
                          ),
                        ),
                      ),
                      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
                        failEnvironmentInternal("access_token_issuance_failed", error),
                      ),
                    )
                  : undefined;
              yield* appendCredentialResponseHeaders;
              const requestMetadata = deriveAuthClientMetadata({
                request,
                presented: {
                  ...(args.payload.client_label ? { label: args.payload.client_label } : {}),
                  ...(args.payload.client_device_type
                    ? { deviceType: args.payload.client_device_type }
                    : {}),
                  ...(args.payload.client_os ? { os: args.payload.client_os } : {}),
                },
              });
              if (args.payload.subject_token_type === AuthAccessTokenType) {
                if (requestedScopes !== undefined) {
                  return yield* failEnvironmentInvalidRequest("invalid_scope");
                }
                if (!proof) {
                  yield* appendDpopChallengeHeader;
                  return yield* failEnvironmentAuthInvalid("invalid_credential");
                }
                if (args.payload.account_token !== undefined) {
                  return yield* connectRenewal.renew({
                    accessToken: args.payload.subject_token,
                    accountToken: args.payload.account_token,
                    proofKeyThumbprint: proof.thumbprint,
                    consumeProof: proof.consume,
                    requestMetadata,
                  });
                }
                return yield* serverAuth.renewAccessToken(
                  args.payload.subject_token,
                  proof.thumbprint,
                  proof.consume,
                );
              }
              return yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
                args.payload.subject_token,
                requestedScopes,
                requestMetadata,
                proof
                  ? {
                      proofKeyThumbprint: proof.thumbprint,
                      consumeProof: proof.consume,
                      ...(args.payload.account_session === undefined
                        ? {}
                        : {
                            connectApproval: {
                              approvedAt: yield* Clock.currentTimeMillis,
                              signInId: args.payload.account_session,
                            },
                          }),
                    }
                  : undefined,
              );
            },
            traceRelayRequest,
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
              failEnvironmentAuthInvalid(
                EnvironmentAuth.serverAuthCredentialReason(error),
                EnvironmentAuth.serverAuthDpopFailureReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              ),
            ),
            Effect.catchTags({
              ServerAuthConnectApprovalPendingError: () =>
                currentEnvironmentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new EnvironmentConnectApprovalPendingError({
                        code: "connect_approval_pending",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInvalidRequestError, (error) =>
              failEnvironmentInvalidRequest(EnvironmentAuth.serverAuthInvalidRequestReason(error)),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("access_token_issuance_failed", error),
            ),
          ),
        )
        .handle(
          "webSocketTicket",
          Effect.fn("environment.auth.webSocketTicket")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const session = yield* EnvironmentAuthenticatedPrincipal;
              yield* appendCredentialResponseHeaders;
              return yield* serverAuth.issueWebSocketTicket(session);
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("websocket_ticket_issuance_failed", error),
            ),
          ),
        )
        .handle(
          "webSocketTicketFor",
          Effect.fn("environment.auth.webSocketTicketFor")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const session = yield* EnvironmentAuthenticatedPrincipal;
              yield* appendCredentialResponseHeaders;
              return yield* serverAuth.issueWebSocketTicket(session, { use: args.params.use });
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("websocket_ticket_issuance_failed", error),
            ),
          ),
        )
        .handle(
          "pairingCredential",
          Effect.fn("environment.auth.pairingCredential")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
              // A pairing credential becomes a service token that is not bound to
              // the user who minted it and would outlive their access. With Entra
              // on, a signed-in user cannot mint one; service sessions, which then
              // descend only from the host CLI, still can (Slack's rotator does).
              if (
                session.userId !== undefined &&
                (yield* serverAuth.getDescriptor()).entraSignIn === true
              ) {
                return yield* failEnvironmentOperationForbidden("host_cli_required");
              }
              const delegatedScopes = args.payload.access
                ? mcpClientScopes(args.payload.access)
                : (args.payload.scopes ?? AuthStandardClientScopes);
              if (
                delegatedScopes.length === 0 ||
                new Set<AuthEnvironmentScope>(delegatedScopes).size !== delegatedScopes.length
              ) {
                return yield* failEnvironmentInvalidRequest("invalid_scope");
              }
              for (const delegatedScope of delegatedScopes) {
                if (!session.scopes.has(delegatedScope)) {
                  return yield* failEnvironmentScopeRequired(delegatedScope);
                }
              }
              const bindToSessionKey =
                args.payload.purpose !== "peer-link" && args.payload.bindToSessionKey === true;
              if (bindToSessionKey && !session.proofKeyThumbprint) {
                return yield* failEnvironmentInvalidRequest("session_key_required");
              }
              return yield* serverAuth.issuePairingCredential(
                args.payload,
                bindToSessionKey ? session.proofKeyThumbprint : undefined,
                session.sessionId,
              );
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
              failEnvironmentAuthInvalid(
                EnvironmentAuth.serverAuthCredentialReason(error),
                EnvironmentAuth.serverAuthDpopFailureReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("pairing_credential_issuance_failed", error),
            ),
            Effect.catchTags({
              ManagedPolicyRefusedError: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
          ),
        )
        .handle(
          "revokePairingLink",
          Effect.fn("environment.auth.revokePairingLink")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              yield* requireEnvironmentScope(AuthAccessWriteScope);
              const revoked = yield* serverAuth.revokePairingLink(args.payload.id);
              return { revoked };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("pairing_link_revoke_failed", error),
            ),
          ),
        )
        // Kept for the Slack credential rotator; see the route in contracts.
        .handle(
          "clients",
          Effect.fn("environment.auth.clients")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              const session = yield* requireEnvironmentScope(AuthAccessReadScope);
              return yield* serverAuth.listClientSessions(session.sessionId);
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("client_sessions_load_failed", error),
            ),
          ),
        )
        .handle(
          "revokeClient",
          Effect.fn("environment.auth.revokeClient")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
              const revoked = yield* serverAuth.revokeClientSession(
                session.sessionId,
                args.payload.sessionId,
              );
              return { revoked };
            },
            Effect.catchTags({
              ServerAuthForbiddenOperationError: () =>
                failEnvironmentOperationForbidden("current_session_revoke_not_allowed"),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("client_session_revoke_failed", error),
            ),
          ),
        )
        .handle(
          "approveConnectDevice",
          Effect.fn("environment.auth.approveConnectDevice")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              yield* requireEnvironmentScope(AuthAccessWriteScope);
              const approved = yield* serverAuth.approveConnectDevice(args.payload.pairingLinkId);
              return { approved };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("connect_device_approve_failed", error),
            ),
          ),
        )
        .handle(
          "revokeConnectDevice",
          Effect.fn("environment.auth.revokeConnectDevice")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              yield* requireEnvironmentScope(AuthAccessWriteScope);
              const revoked = yield* serverAuth.revokeConnectDevice(
                args.payload.proofKeyThumbprint,
              );
              return { revoked };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("connect_device_revoke_failed", error),
            ),
          ),
        )
        .handle(
          "revokeOtherClients",
          Effect.fn("environment.auth.revokeOtherClients")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.identifier);
              const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
              const revokedCount = yield* serverAuth.revokeOtherClientSessions(session.sessionId);
              return { revokedCount };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("client_session_revoke_failed", error),
            ),
          ),
        )
        .handle(
          "signOut",
          Effect.fn("environment.auth.signOut")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              const request = yield* HttpServerRequest.HttpServerRequest;
              const result = yield* serverAuth.signOut(request);
              for (const cookieName of result.cookieNames) {
                yield* expireSessionCookie(cookieName);
              }
              yield* appendCredentialResponseHeaders;
              return { signedOut: result.signedOut };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("sign_out_failed", error),
            ),
          ),
        )
        .handle(
          "entraStepUp",
          Effect.fn("environment.auth.entraStepUp")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              const session = yield* EnvironmentAuthenticatedPrincipal;
              // Test servers without the Entra service read as Entra off.
              const entra = yield* Effect.serviceOption(EntraSignIn.EntraSignIn);
              if (Option.isNone(entra)) {
                return yield* failEnvironmentOperationForbidden("entra_sign_in_disabled");
              }
              yield* appendCredentialResponseHeaders;
              return yield* entra.value.startStepUp(session);
            },
            Effect.catchTags({
              EntraSignInDisabledError: () =>
                failEnvironmentOperationForbidden("entra_sign_in_disabled"),
              EntraStepUpRefusedError: (error) => failEnvironmentOperationForbidden(error.reason),
            }),
          ),
        )
        .handle(
          "users",
          Effect.fn("environment.auth.users")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              yield* requireEnvironmentScope(AuthAccessReadScope);
              return yield* users.list();
            },
            Effect.catchTags({
              UserRegistryPersistenceError: (error) =>
                failEnvironmentInternal("users_load_failed", error),
            }),
          ),
        )
        .handle(
          "userAccessChanges",
          Effect.fn("environment.auth.userAccessChanges")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              yield* requireEnvironmentScope(AuthAccessReadScope);
              return yield* users.listAccessChanges(args.query);
            },
            Effect.catchTags({
              UserRegistryPersistenceError: (error) =>
                failEnvironmentInternal("users_load_failed", error),
            }),
          ),
        )
        .handle(
          "approveUser",
          Effect.fn("environment.auth.approveUser")(function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const actor = yield* requireUserAdministrator;
            return yield* mapUserAccessErrors(users.approve({ ...args.payload, actor }));
          }),
        )
        .handle(
          "changeUserRole",
          Effect.fn("environment.auth.changeUserRole")(function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const actor = yield* requireUserAdministrator;
            return yield* mapUserAccessErrors(users.changeRole({ ...args.payload, actor }));
          }),
        )
        .handle(
          "disableUser",
          Effect.fn("environment.auth.disableUser")(function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const actor = yield* requireUserAdministrator;
            return yield* mapUserAccessErrors(users.disable({ ...args.payload, actor }));
          }),
        )
        .handle(
          "enableUser",
          Effect.fn("environment.auth.enableUser")(function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const actor = yield* requireUserAdministrator;
            return yield* mapUserAccessErrors(users.enable({ ...args.payload, actor }));
          }),
        )
        .handle(
          "revokeUserSessions",
          Effect.fn("environment.auth.revokeUserSessions")(
            function* (args) {
              yield* annotateEnvironmentRequest(args.endpoint.name);
              yield* requireUserAdministrator;
              const revokedCount = yield* serverAuth.revokeUserSessions(args.payload.userId);
              return { revokedCount };
            },
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("user_sessions_revoke_failed", error),
            ),
          ),
        )
    );
  }),
);

const ENTRA_NO_STORE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const describeStepUpFailure = (reason: EntraSignInFailureReason): string => {
  switch (reason) {
    case "provider_error":
      return "Microsoft sign-in was cancelled or refused.";
    case "invalid_state":
      return "This sign-in expired, was already used, or the T3 Code session that started it has ended.";
    case "token_exchange_failed":
    case "invalid_id_token":
      return "Microsoft did not complete the sign-in.";
    case "internal_error":
      return "T3 Code could not record the sign-in.";
  }
};

/** Redirects the browser to Entra. 404 when Entra sign-in is not configured. */
const entraSignInStartRoute = HttpRouter.add(
  "GET",
  ENTRA_SIGN_IN_START_PATH,
  Effect.gen(function* () {
    const entra = yield* EntraSignIn.EntraSignIn;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    const started = yield* entra.start({
      returnTo: Option.isSome(url)
        ? url.value.searchParams.get(ENTRA_SIGN_IN_RETURN_TO_PARAM)
        : null,
    });
    return yield* HttpServerResponse.redirect(started.authorizationUrl, {
      headers: ENTRA_NO_STORE_HEADERS,
    }).pipe(
      HttpServerResponse.setCookie(entra.flowCookieName, started.flowCookie, {
        httpOnly: true,
        secure: entra.secureCookies,
        sameSite: "lax",
        path: entra.callbackPath,
        maxAge: started.flowCookieMaxAge,
      }),
    );
  }).pipe(
    Effect.catchTags({
      EntraSignInDisabledError: () =>
        Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 })),
      CookiesError: () =>
        Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
    }),
  ),
);

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

/** The step-up finished in a browser that is not the app, so it only says so. */
const stepUpPage = (title: string, message: string, status: number) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem"><h1 style="font-size: 1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`,
    {
      status,
      contentType: "text/html; charset=utf-8",
      headers: {
        ...ENTRA_NO_STORE_HEADERS,
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      },
    },
  );

/**
 * Finishes sign-in: sets the session cookie and returns to the requested
 * page, or lands on `/?signInError=<reason>` when anything fails. A step-up
 * sets no cookie and answers with a page telling the person to go back.
 */
const handleEntraSignInCallback = (entra: EntraSignIn.EntraSignIn["Service"]) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const callbackResponse = (
      result: Result.Result<
        EntraSignIn.EntraSignInCompleted,
        EntraSignIn.EntraSignInError | EntraSignIn.EntraSignInDisabledError
      >,
    ) => {
      if (Result.isFailure(result)) {
        const reason =
          result.failure._tag === "EntraSignInError" ? result.failure.reason : "internal_error";
        if (result.failure._tag === "EntraSignInError" && result.failure.stepUp === true) {
          return Effect.succeed(
            stepUpPage(
              "Sign-in did not finish",
              `${describeStepUpFailure(reason)} Return to T3 Code and sign in with Microsoft again.`,
              400,
            ),
          );
        }
        return Effect.succeed(
          HttpServerResponse.redirect(
            `/?${new URLSearchParams({ [ENTRA_SIGN_IN_ERROR_PARAM]: reason }).toString()}`,
            { headers: ENTRA_NO_STORE_HEADERS },
          ),
        );
      }
      if (result.success.kind === "stepUp") {
        return Effect.succeed(
          stepUpPage(
            "Signed in",
            `T3 Code is now signed in as ${result.success.userLabel}. You can close this page and return to T3 Code.`,
            200,
          ),
        );
      }
      return HttpServerResponse.redirect(result.success.returnTo, {
        headers: ENTRA_NO_STORE_HEADERS,
      }).pipe(
        HttpServerResponse.setCookie(sessions.cookieName, result.success.session.token, {
          httpOnly: true,
          secure: entra.secureCookies,
          sameSite: "lax",
          path: "/",
          expires: DateTime.toDate(result.success.session.expiresAt),
        }),
      );
    };
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = Option.match(HttpServerRequest.toURL(request), {
      onNone: () => new URLSearchParams(),
      onSome: (url) => url.searchParams,
    });
    const result = yield* entra
      .complete({
        code: params.get("code"),
        state: params.get("state"),
        error: params.get("error"),
        flowCookie: request.cookies[entra.flowCookieName],
        client: deriveAuthClientMetadata({ request }),
      })
      .pipe(Effect.result);
    if (Result.isFailure(result)) {
      const reason =
        result.failure._tag === "EntraSignInError" ? result.failure.reason : "internal_error";
      yield* Effect.logWarning("Entra sign-in failed.", {
        reason,
        detail: result.failure.message,
        ...(result.failure._tag === "EntraSignInError" ? { cause: result.failure.detail } : {}),
      });
      if (result.failure._tag === "EntraSignInDisabledError") {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const response = yield* callbackResponse(result);
    return yield* HttpServerResponse.expireCookie(response, entra.flowCookieName, {
      httpOnly: true,
      secure: entra.secureCookies,
      sameSite: "lax",
      path: entra.callbackPath,
    });
  }).pipe(
    Effect.catchTags({
      CookiesError: () =>
        Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
    }),
  );

/**
 * Registered on the configured callback path. The router tries static routes
 * before the `*` static and SPA fallback, so the callback is answered by the
 * server even outside `/api`.
 */
const entraSignInCallbackRoute = Layer.unwrap(
  Effect.gen(function* () {
    const entra = yield* EntraSignIn.EntraSignIn;
    return HttpRouter.add("GET", entra.callbackPath, handleEntraSignInCallback(entra));
  }),
);

export const layerEntraSignInRoute = Layer.mergeAll(
  entraSignInStartRoute,
  entraSignInCallbackRoute,
);
