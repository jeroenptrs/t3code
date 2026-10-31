// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no RSA signature verification or sync hashing.
import * as NodeCrypto from "node:crypto";

import {
  AuthUserIdentity,
  EntraSignInFailureReason,
  type AuthUserId,
} from "@t3tools/contracts/authUser";
import type { AuthClientMetadata, ServerAuthSessionMethod } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Signature from "effect/crypto/Signature";
import * as JoseError from "effect/jose/JoseError";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as UserRegistry from "./UserRegistry.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "./utils.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

const ENTRA_AUTHORITY = "https://login.microsoftonline.com";
const FLOW_SIGNING_SECRET_NAME = "entra-sign-in-flow-key";
const FLOW_TTL = Duration.minutes(10);
/** Sign-in sessions end on their own; the user signs in again through Entra. */
const ENTRA_SESSION_TTL = Duration.hours(12);
/** Entra rotates keys; an unknown `kid` refetches, at most this often. */
const KEYS_REFRESH_COOLDOWN = Duration.minutes(1);
/** Keys older than this are refetched before use, so a key Entra removed stops being trusted. */
const KEYS_MAX_AGE = Duration.hours(24);
/** OAuth error codes are short snake_case words; anything else is not logged verbatim. */
const PROVIDER_ERROR_CODE = /^[a-z0-9_]{1,64}$/;
const ID_TOKEN_CLOCK_TOLERANCE = Duration.seconds(60);
const MAX_RETURN_PATH_LENGTH = 2048;

export class EntraSignInDisabledError extends Schema.TaggedError<EntraSignInDisabledError>()(
  "EntraSignInDisabledError",
  {},
) {
  override get message(): string {
    return "Entra sign-in is not configured on this server.";
  }
}

export class EntraSignInError extends Schema.TaggedError<EntraSignInError>()("EntraSignInError", {
  reason: EntraSignInFailureReason,
  /** Safe for logs: never contains tokens, codes, or secrets. */
  detail: Schema.String,
  /** The callback belonged to a step-up, so there is no browser session to return to. */
  stepUp: Schema.optionalKey(Schema.Literal(true)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Entra sign-in failed (${this.reason}).`;
  }
}

export class EntraStepUpRefusedError extends Schema.TaggedError<EntraStepUpRefusedError>()(
  "EntraStepUpRefusedError",
  { reason: Schema.Literals(["session_already_bound", "browser_sign_in_required"]) },
) {
  override get message(): string {
    return this.reason === "session_already_bound"
      ? "This session is already signed in as a user."
      : "Browser sessions sign in through the Entra sign-in page.";
  }
}

const fail = (reason: EntraSignInFailureReason, detail: string, cause?: unknown) =>
  new EntraSignInError({ reason, detail, ...(cause === undefined ? {} : { cause }) });

export interface EntraSignInStart {
  readonly authorizationUrl: string;
  /** Binds the callback to this browser. HttpOnly, scoped to `callbackPath`. */
  readonly flowCookie: string;
  readonly flowCookieMaxAge: Duration.Duration;
}

export type EntraSignInCompleted =
  | {
      readonly kind: "browser";
      readonly session: SessionStore.IssuedSession;
      readonly returnTo: string;
    }
  | {
      /** An existing session was bound to the user; no cookie is set. */
      readonly kind: "stepUp";
      readonly userLabel: string;
    };

export class EntraSignIn extends Context.Service<
  EntraSignIn,
  {
    readonly enabled: boolean;
    readonly flowCookieName: string;
    /** Where Entra returns the browser. The flow cookie is scoped to it. */
    readonly callbackPath: `/${string}`;
    /** True when the public URL is HTTPS, so cookies set by these routes are `Secure`. */
    readonly secureCookies: boolean;
    /** Starts an authorization code flow with PKCE against the configured tenant. */
    readonly start: (input: {
      readonly returnTo: string | null;
    }) => Effect.Effect<EntraSignInStart, EntraSignInDisabledError>;
    /**
     * Starts a flow that binds the calling session, one with no user such as
     * a T3 Connect link, to whoever signs in. The flow is held server-side by
     * its state, because the sign-in finishes in a browser the session's
     * client does not control.
     */
    readonly startStepUp: (session: {
      readonly sessionId: AuthSessionId;
      readonly method: ServerAuthSessionMethod;
      readonly userId?: AuthUserId;
      /** A DPoP client's key; the binding then outlives this session's renewals. */
      readonly proofKeyThumbprint?: string;
    }) => Effect.Effect<
      { readonly authorizationUrl: string },
      EntraSignInDisabledError | EntraStepUpRefusedError
    >;
    /**
     * Validates the callback against the flow cookie or a pending step-up,
     * redeems the code, verifies the ID token, and records the sign-in. A
     * browser flow issues a session bound to the user; a step-up binds the
     * user to the session that started it.
     */
    readonly complete: (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
      readonly flowCookie: string | undefined;
      readonly client: AuthClientMetadata;
    }) => Effect.Effect<EntraSignInCompleted, EntraSignInDisabledError | EntraSignInError>;
  }
>()("t3/auth/EntraSignIn") {}

/**
 * Returns a same-origin path to land on after sign-in, or `/`. Only relative
 * paths are honored, so a crafted link cannot send a freshly signed-in browser
 * to another site.
 */
export function sanitizeReturnPath(value: string | null | undefined): string {
  if (
    !value ||
    value.length > MAX_RETURN_PATH_LENGTH ||
    !value.startsWith("/") ||
    // Browsers read `\` as `/`, so `/\evil.example` is protocol-relative too.
    Array.from(value).some(
      (char) => char === "\\" || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f,
    ) ||
    value.startsWith("//")
  ) {
    return "/";
  }
  const base = "http://return-path.invalid";
  if (!URL.canParse(value, base)) {
    return "/";
  }
  const url = new URL(value, base);
  if (url.origin !== base) {
    return "/";
  }
  // Parsing collapses dot segments, so `/.//evil.example` normalizes to a
  // protocol-relative path. Check the result, not only the input.
  const path = `${url.pathname}${url.search}${url.hash}`;
  return path.startsWith("//") ? "/" : path;
}

const FlowClaims = Schema.Struct({
  v: Schema.Literal(1),
  state: Schema.String,
  nonce: Schema.String,
  verifier: Schema.String,
  returnTo: Schema.String,
  exp: Schema.Number,
});
type FlowClaims = typeof FlowClaims.Type;
const encodeFlowClaims = Schema.encodeSync(Schema.fromJsonString(FlowClaims));
const decodeFlowClaims = Schema.decodeUnknownOption(Schema.fromJsonString(FlowClaims));

interface StepUpFlow {
  readonly sessionId: AuthSessionId;
  readonly proofKeyThumbprint?: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly exp: number;
}

const TokenResponse = Schema.Struct({ id_token: Schema.String });
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponse);
const TokenErrorResponse = Schema.Struct({
  error: Schema.optional(Schema.String),
  error_codes: Schema.optional(Schema.Array(Schema.Number)),
});
const decodeTokenErrorResponse = Schema.decodeUnknownOption(TokenErrorResponse);
const decodeKeySetResponse = Schema.decodeUnknownEffect(Jwks.KeySet);
const IdTokenClaims = Schema.Struct({
  nonce: Schema.String,
  tid: Schema.String,
  oid: Schema.String,
  email: Schema.optionalKey(Schema.Unknown),
  preferred_username: Schema.optionalKey(Schema.Unknown),
  name: Schema.optionalKey(Schema.Unknown),
});
const decodeIdentity = Schema.decodeUnknownOption(AuthUserIdentity);

const randomToken = () => NodeCrypto.randomBytes(32).toString("base64url");
const pkceChallenge = (verifier: string) =>
  NodeCrypto.createHash("sha256").update(verifier).digest("base64url");

const label = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const disabled = EntraSignIn.of({
  enabled: false,
  flowCookieName: "t3_entra_flow",
  callbackPath: ServerConfig.DEFAULT_ENTRA_CALLBACK_PATH,
  secureCookies: false,
  start: () => Effect.fail(new EntraSignInDisabledError()),
  startStepUp: () => Effect.fail(new EntraSignInDisabledError()),
  complete: () => Effect.fail(new EntraSignInDisabledError()),
});

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const config = serverConfig.entraSignIn;
  const sessions = yield* SessionStore.SessionStore;
  const users = yield* UserRegistry.UserRegistry;
  const http = yield* HttpClient.HttpClient;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  if (config === undefined) {
    return disabled;
  }

  const flowSigningKey = yield* secretStore.getOrCreateRandom(FLOW_SIGNING_SECRET_NAME, 32);
  const tenantBase = `${ENTRA_AUTHORITY}/${config.tenantId}`;
  const issuer = `${tenantBase}/v2.0`;
  const redirectUri = new URL(config.callbackPath, config.publicUrl).toString();
  const flowCookieName = `${sessions.cookieName}_entra_flow`;
  const signature = yield* Signature.Signature;
  const keysRef = yield* Ref.make<{ keys: Jwks.KeySet; fetchedAt: number } | null>(null);
  // Keyed by state. One pending step-up per session, so the map stays as
  // small as the set of sessions; a restart forgets them, and the person
  // starts again.
  const stepUpsRef = yield* Ref.make(new Map<string, StepUpFlow>());

  const flowSigner = yield* PayloadSigner.fromSecret(flowSigningKey);

  const signFlow = Effect.fn("EntraSignIn.signFlow")(function* (claims: FlowClaims) {
    const payload = base64UrlEncode(encodeFlowClaims(claims));
    const signature = yield* flowSigner.sign(payload);
    return `${payload}.${signature}`;
  });

  const readFlow = Effect.fn("EntraSignIn.readFlow")(function* (
    cookie: string | undefined,
    now: number,
  ) {
    const [payload, signature] = cookie?.split(".") ?? [];
    if (!payload || !signature) {
      return Option.none<FlowClaims>();
    }
    if (!(yield* flowSigner.verify(payload, signature))) {
      return Option.none<FlowClaims>();
    }
    return decodeFlowClaims(base64UrlDecodeUtf8(payload)).pipe(
      Option.filter((claims) => claims.exp > now),
    );
  });

  const authorizationUrl = (flow: {
    readonly state: string;
    readonly nonce: string;
    readonly verifier: string;
  }) => {
    const url = new URL(`${tenantBase}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      response_mode: "query",
      scope: "openid profile email",
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: pkceChallenge(flow.verifier),
      code_challenge_method: "S256",
    }).toString();
    return url.toString();
  };

  const start: EntraSignIn["Service"]["start"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const claims: FlowClaims = {
        v: 1,
        state: randomToken(),
        nonce: randomToken(),
        verifier: randomToken(),
        returnTo: sanitizeReturnPath(input.returnTo),
        exp: now + Duration.toMillis(FLOW_TTL),
      };
      return {
        authorizationUrl: authorizationUrl(claims),
        flowCookie: yield* signFlow(claims),
        flowCookieMaxAge: FLOW_TTL,
      } satisfies EntraSignInStart;
    }).pipe(Effect.withSpan("EntraSignIn.start"));

  const startStepUp: EntraSignIn["Service"]["startStepUp"] = Effect.fn("EntraSignIn.startStepUp")(
    function* (session) {
      if (session.method === "browser-session-cookie") {
        return yield* new EntraStepUpRefusedError({ reason: "browser_sign_in_required" });
      }
      if (session.userId !== undefined) {
        return yield* new EntraStepUpRefusedError({ reason: "session_already_bound" });
      }
      const now = yield* Clock.currentTimeMillis;
      const state = randomToken();
      const flow: StepUpFlow = {
        sessionId: session.sessionId,
        ...(session.proofKeyThumbprint ? { proofKeyThumbprint: session.proofKeyThumbprint } : {}),
        nonce: randomToken(),
        verifier: randomToken(),
        exp: now + Duration.toMillis(FLOW_TTL),
      };
      yield* Ref.update(stepUpsRef, (current) => {
        const next = new Map(
          Array.from(current).filter(
            ([, pending]) => pending.exp > now && pending.sessionId !== session.sessionId,
          ),
        );
        next.set(state, flow);
        return next;
      });
      return { authorizationUrl: authorizationUrl({ ...flow, state }) };
    },
  );

  /** Removes the step-up for `state`, so each one completes at most once. */
  const takeStepUp = (state: string | null) =>
    Ref.modify(stepUpsRef, (current): [StepUpFlow | undefined, Map<string, StepUpFlow>] => {
      const flow = state === null ? undefined : current.get(state);
      if (flow === undefined || state === null) return [undefined, current];
      const next = new Map(current);
      next.delete(state);
      return [flow, next];
    });

  const redeemCode = (code: string, verifier: string) =>
    Effect.gen(function* () {
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${tenantBase}/oauth2/v2.0/token`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyUrlParams({
              client_id: config.clientId,
              client_secret: Redacted.value(config.clientSecret),
              grant_type: "authorization_code",
              code,
              redirect_uri: redirectUri,
              code_verifier: verifier,
              scope: "openid profile email",
            }),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            fail("token_exchange_failed", "Could not reach the Entra token endpoint.", cause),
          ),
        );
      const body = yield* response.json.pipe(
        Effect.mapError((cause) =>
          fail("token_exchange_failed", "Entra returned an unreadable token response.", cause),
        ),
      );
      if (response.status !== 200) {
        // Entra's error code and AADSTS numbers identify the problem without
        // echoing anything secret.
        const error = decodeTokenErrorResponse(body);
        return yield* fail(
          "token_exchange_failed",
          `Entra rejected the authorization code (HTTP ${response.status}${Option.match(error, {
            onNone: () => "",
            onSome: (value) =>
              `, ${value.error ?? "unknown_error"}${value.error_codes ? ` ${value.error_codes.join(",")}` : ""}`,
          })}).`,
        );
      }
      return yield* decodeTokenResponse(body).pipe(
        Effect.map((tokens) => tokens.id_token),
        Effect.mapError((cause) =>
          fail("token_exchange_failed", "Entra's token response has no ID token.", cause),
        ),
      );
    });

  const keysUnavailable = (cause: unknown) =>
    fail("invalid_id_token", "Could not load the tenant's signing keys.", cause);

  const fetchKeys = Effect.gen(function* () {
    const response = yield* http
      .get(`${tenantBase}/discovery/v2.0/keys`)
      .pipe(Effect.mapError(keysUnavailable));
    if (response.status !== 200) {
      return yield* keysUnavailable(`HTTP ${response.status}`);
    }
    const keySet = yield* response.json.pipe(
      Effect.flatMap(decodeKeySetResponse),
      Effect.mapError(keysUnavailable),
    );
    const entry = {
      keys: keySet,
      fetchedAt: yield* Clock.currentTimeMillis,
    };
    yield* Ref.set(keysRef, entry);
    return entry;
  });

  const verifyWithKeys = (idToken: string, keys: Jwks.KeySet) =>
    Jwks.makeLocal(keys).pipe(
      Effect.flatMap((jwks) =>
        Jwt.verifyWithKeySet(IdTokenClaims, idToken, {
          issuer,
          audience: config.clientId,
          algorithms: ["RS256"],
          clockTolerance: ID_TOKEN_CLOCK_TOLERANCE,
          requiredClaims: ["exp", "iat"],
        }).pipe(
          Effect.provideService(Jwks.Jwks, jwks),
          Effect.provideService(Signature.Signature, signature),
        ),
      ),
    );

  const verifyIdToken = (idToken: string, nonce: string) =>
    Effect.gen(function* () {
      const cached = yield* Ref.get(keysRef);
      const now = yield* Clock.currentTimeMillis;
      const keys =
        cached === null || now - cached.fetchedAt >= Duration.toMillis(KEYS_MAX_AGE)
          ? yield* fetchKeys
          : cached;
      const verified = yield* verifyWithKeys(idToken, keys.keys).pipe(
        Effect.catchIf(
          (error) =>
            JoseError.isJoseError(error) &&
            error.reason._tag === "KeyNotFound" &&
            now - keys.fetchedAt >= Duration.toMillis(KEYS_REFRESH_COOLDOWN),
          () => fetchKeys.pipe(Effect.flatMap((fresh) => verifyWithKeys(idToken, fresh.keys))),
        ),
        Effect.mapError((error) =>
          fail(
            "invalid_id_token",
            `ID token rejected (${JoseError.isJoseError(error) ? error.reason._tag : "invalid claims"}).`,
            error,
          ),
        ),
      );
      const claims = verified.claims;
      if (claims.nonce !== nonce) {
        return yield* fail("invalid_id_token", "ID token nonce does not match this sign-in.");
      }
      const identity = decodeIdentity({ tenantId: claims.tid, objectId: claims.oid });
      if (Option.isNone(identity) || identity.value.tenantId !== config.tenantId) {
        return yield* fail("invalid_id_token", "ID token is not for the configured tenant.");
      }
      return {
        identity: identity.value,
        email: label(claims.email) ?? label(claims.preferred_username),
        displayName: label(claims.name),
      };
    });

  /** Checks the callback's outcome, redeems the code, and records who signed in. */
  const recordCallbackSignIn = Effect.fn("EntraSignIn.recordCallbackSignIn")(function* (
    input: { readonly code: string | null; readonly error: string | null },
    flow: { readonly verifier: string; readonly nonce: string },
  ) {
    if (input.error !== null) {
      return yield* fail(
        "provider_error",
        `Entra returned ${PROVIDER_ERROR_CODE.test(input.error) ? input.error : "an error"}.`,
      );
    }
    if (input.code === null) {
      return yield* fail("provider_error", "Entra returned no authorization code.");
    }
    const idToken = yield* redeemCode(input.code, flow.verifier);
    const signedIn = yield* verifyIdToken(idToken, flow.nonce);
    return yield* users
      .recordSignIn(signedIn)
      .pipe(
        Effect.mapError((cause) => fail("internal_error", "Could not record the sign-in.", cause)),
      );
  });

  const completeStepUp = Effect.fn("EntraSignIn.completeStepUp")(
    function* (
      input: { readonly code: string | null; readonly error: string | null },
      flow: StepUpFlow,
      now: number,
    ) {
      if (flow.exp <= now) {
        return yield* fail("invalid_state", "The step-up flow expired.");
      }
      const user = yield* recordCallbackSignIn(input, flow);
      const bound = yield* sessions
        .bindUser({
          sessionId: flow.sessionId,
          userId: user.userId,
          ttl: ENTRA_SESSION_TTL,
          ...(flow.proofKeyThumbprint ? { proofKeyThumbprint: flow.proofKeyThumbprint } : {}),
        })
        .pipe(
          Effect.mapError((cause) =>
            fail("internal_error", "Could not bind the session to the user.", cause),
          ),
        );
      if (!bound) {
        return yield* fail(
          "invalid_state",
          "The session that started this step-up has ended or is already bound.",
        );
      }
      return {
        kind: "stepUp",
        userLabel: user.displayName ?? user.email ?? "your account",
      } satisfies EntraSignInCompleted;
    },
    Effect.mapError(
      (error) =>
        new EntraSignInError({
          reason: error.reason,
          detail: error.detail,
          stepUp: true,
          ...(error.cause === undefined ? {} : { cause: error.cause }),
        }),
    ),
  );

  const complete: EntraSignIn["Service"]["complete"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const stepUp = yield* takeStepUp(input.state);
      if (stepUp !== undefined) {
        return yield* completeStepUp(input, stepUp, now);
      }
      const flow = yield* readFlow(input.flowCookie, now);
      if (Option.isNone(flow)) {
        return yield* fail("invalid_state", "Sign-in flow cookie is missing, expired, or invalid.");
      }
      if (input.state === null || input.state !== flow.value.state) {
        return yield* fail("invalid_state", "Callback state does not match this browser's flow.");
      }
      const user = yield* recordCallbackSignIn(input, flow.value);
      const session = yield* sessions
        .issue({
          method: "browser-session-cookie",
          subject: `entra:${user.userId}`,
          ttl: ENTRA_SESSION_TTL,
          user: {
            userId: user.userId,
            status: user.status,
            role: user.role,
            email: user.email,
            displayName: user.displayName,
          },
          client: {
            ...input.client,
            label: user.displayName ?? user.email ?? "Entra user",
          },
        })
        .pipe(
          Effect.mapError((cause) =>
            fail("internal_error", "Could not issue the browser session.", cause),
          ),
        );
      return {
        kind: "browser",
        session,
        returnTo: flow.value.returnTo,
      } satisfies EntraSignInCompleted;
    }).pipe(Effect.withSpan("EntraSignIn.complete"));

  return EntraSignIn.of({
    enabled: true,
    flowCookieName,
    callbackPath: config.callbackPath,
    secureCookies: config.publicUrl.protocol === "https:",
    start,
    startStepUp,
    complete,
  });
});

export const layer = Layer.effect(EntraSignIn, make);
