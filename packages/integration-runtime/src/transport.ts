import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiClient,
  makeRpcSessionFactory,
  layerRemoteHttpClient,
  type RemoteEnvironmentRequestError,
} from "@t3tools/client-runtime/rpc";
import {
  fetchRemoteSessionState,
  resolveRemoteWebSocketConnectionUrl,
} from "@t3tools/client-runtime/authorization";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { ConnectionAttemptError } from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  type OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadLaunchResult,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsStatusInput,
  VcsStatusStreamEvent,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "@t3tools/contracts/git";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { AuthSessionState } from "@t3tools/contracts/authUser";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

const DEFAULT_TIMEOUT_MS = 10_000;

export type T3TransportErrorKind =
  | "authentication"
  | "authorization"
  | "invalid-request"
  | "not-found"
  | "internal"
  | "timeout"
  | "unavailable";

export class T3TransportError extends Error {
  readonly _tag = "T3TransportError";
  readonly kind: T3TransportErrorKind;
  override readonly cause: unknown;

  constructor(kind: T3TransportErrorKind, message: string, cause: unknown) {
    super(message);
    this.name = "T3TransportError";
    this.kind = kind;
    this.cause = cause;
  }
}

export interface T3Transport {
  readonly close: () => Effect.Effect<void>;
  readonly validateSession: () => Effect.Effect<AuthSessionState, T3TransportError>;
  readonly getShellSnapshot: () => Effect.Effect<OrchestrationV2ShellSnapshot, T3TransportError>;
  readonly subscribeShell: (
    input: OrchestrationV2SubscribeShellInput,
  ) => Stream.Stream<OrchestrationV2ShellStreamItem, T3TransportError>;
  readonly getThreadSnapshot: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadDetailSnapshot | null, T3TransportError>;
  /** Idempotent by `commandId`: a retry resumes the launch its first attempt recorded. */
  readonly launchThread: (
    input: OrchestrationV2ThreadLaunchInput,
  ) => Effect.Effect<OrchestrationV2ThreadLaunchResult, T3TransportError>;
  readonly getServerConfig: () => Effect.Effect<ServerConfig, T3TransportError>;
  readonly listRefs: (
    input: VcsListRefsInput,
  ) => Effect.Effect<VcsListRefsResult, T3TransportError>;
  readonly subscribeVcsStatus: (
    input: VcsStatusInput,
  ) => Stream.Stream<VcsStatusStreamEvent, T3TransportError>;
  readonly switchRef: (
    input: VcsSwitchRefInput,
  ) => Effect.Effect<VcsSwitchRefResult, T3TransportError>;
}

export interface LiveT3TransportOptions {
  readonly httpBaseUrl: string;
  readonly readBearerCredential: Effect.Effect<string, CredentialReadError>;
  readonly timeoutMs?: number;
}

export class CredentialReadError extends Error {
  readonly _tag = "CredentialReadError";
  override readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "CredentialReadError";
    this.cause = cause;
  }
}

export interface ServerConfigConnection {
  readonly getConfig: Effect.Effect<ServerConfig, T3TransportError>;
  readonly subscribeShell: (
    input: OrchestrationV2SubscribeShellInput,
  ) => Stream.Stream<OrchestrationV2ShellStreamItem, T3TransportError>;
  readonly listRefs: (
    input: VcsListRefsInput,
  ) => Effect.Effect<VcsListRefsResult, T3TransportError>;
  readonly subscribeVcsStatus: (
    input: VcsStatusInput,
  ) => Stream.Stream<VcsStatusStreamEvent, T3TransportError>;
  readonly switchRef: (
    input: VcsSwitchRefInput,
  ) => Effect.Effect<VcsSwitchRefResult, T3TransportError>;
  readonly launchThread: (
    input: OrchestrationV2ThreadLaunchInput,
  ) => Effect.Effect<OrchestrationV2ThreadLaunchResult, T3TransportError>;
  readonly closed: Effect.Effect<never, Error>;
  readonly close: Effect.Effect<void>;
}

export const makeServerConfigConnectionManager = Effect.fn(
  "integrationRuntime.makeServerConfigConnectionManager",
)(function* (connect: () => Effect.Effect<ServerConfigConnection, T3TransportError>) {
  const mutex = yield* Semaphore.make(1);
  const managerClosed = yield* Deferred.make<void>();
  let generation = 0;
  let terminal = false;
  let closing = false;
  let current: {
    readonly generation: number;
    readonly connection: ServerConfigConnection;
    readonly close: Effect.Effect<void>;
  } | null = null;
  let pending: {
    readonly generation: number;
    readonly result: Deferred.Deferred<ServerConfigConnection, T3TransportError>;
    readonly fiber: Fiber.Fiber<void>;
  } | null = null;

  const closedError = (): T3TransportError =>
    new T3TransportError("unavailable", "T3 transport is closed.", null);

  const finishConnectionAttempt = (
    connectionGeneration: number,
    result: Deferred.Deferred<ServerConfigConnection, T3TransportError>,
    exit: Exit.Exit<ServerConfigConnection, T3TransportError>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const cleanup: { readonly close: Effect.Effect<void> } | null = yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          if (pending?.generation !== connectionGeneration) {
            return Exit.isSuccess(exit) ? { close: exit.value.close } : null;
          }
          pending = null;
          if (Exit.isFailure(exit)) {
            yield* Deferred.done(result, exit);
            return null;
          }
          if (terminal) {
            yield* Deferred.fail(result, closedError());
            return { close: exit.value.close };
          }

          const connection = exit.value;
          let connectionClosed = false;
          const close = Effect.suspend(() => {
            if (connectionClosed) return Effect.void;
            connectionClosed = true;
            return connection.close;
          });
          current = { generation: connectionGeneration, connection, close };
          yield* connection.closed.pipe(
            Effect.exit,
            Effect.andThen(
              mutex.withPermits(1)(
                Effect.sync(() => {
                  if (current?.generation === connectionGeneration) current = null;
                }),
              ),
            ),
            Effect.ensuring(close),
            Effect.forkDetach,
          );
          yield* Deferred.succeed(result, connection);
          return null;
        }),
      );
      if (cleanup !== null) yield* cleanup.close;
    });

  const getConnection = Effect.gen(function* () {
    const acquired = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if (terminal) return yield* Effect.fail(closedError());
        if (current !== null) {
          return { _tag: "connected" as const, connection: current.connection };
        }
        if (pending !== null) return { _tag: "pending" as const, result: pending.result };

        const result = yield* Deferred.make<ServerConfigConnection, T3TransportError>();
        const connectionGeneration = ++generation;
        const fiber = yield* Effect.uninterruptibleMask((restore) =>
          restore(connect()).pipe(
            Effect.exit,
            Effect.flatMap((exit) => finishConnectionAttempt(connectionGeneration, result, exit)),
          ),
        ).pipe(Effect.forkDetach);
        pending = { generation: connectionGeneration, result, fiber };
        return { _tag: "pending" as const, result };
      }),
    );
    return acquired._tag === "connected"
      ? acquired.connection
      : yield* Deferred.await(acquired.result);
  });

  const withConnection = <A>(
    use: (connection: ServerConfigConnection) => Effect.Effect<A, T3TransportError>,
  ) => getConnection.pipe(Effect.flatMap((connection) => use(connection)));

  const close = Effect.suspend(() => {
    if (closing) return Deferred.await(managerClosed);
    closing = true;
    terminal = true;
    return Effect.gen(function* () {
      const targets = yield* mutex.withPermits(1)(
        Effect.sync(() => {
          const targets = { pending, close: current?.close ?? null };
          pending = null;
          current = null;
          return targets;
        }),
      );
      if (targets.pending !== null) {
        yield* Deferred.fail(targets.pending.result, closedError());
        yield* Fiber.interrupt(targets.pending.fiber);
      }
      if (targets.close !== null) yield* targets.close;
    }).pipe(Effect.ensuring(Deferred.succeed(managerClosed, undefined)));
  });

  return {
    close,
    getConfig: withConnection((connection) => connection.getConfig),
    subscribeShell: (input: OrchestrationV2SubscribeShellInput) =>
      Stream.unwrap(
        getConnection.pipe(Effect.map((connection) => connection.subscribeShell(input))),
      ),
    listRefs: (input: VcsListRefsInput) =>
      withConnection((connection) => connection.listRefs(input)),
    subscribeVcsStatus: (input: VcsStatusInput) =>
      Stream.unwrap(
        getConnection.pipe(Effect.map((connection) => connection.subscribeVcsStatus(input))),
      ),
    switchRef: (input: VcsSwitchRefInput) =>
      withConnection((connection) => connection.switchRef(input)),
    launchThread: (input: OrchestrationV2ThreadLaunchInput) =>
      withConnection((connection) => connection.launchThread(input)),
  } as const;
});

const transportError = (cause: unknown): T3TransportError => {
  const tag = typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : null;
  switch (tag) {
    case "EnvironmentAuthInvalidError":
      return new T3TransportError("authentication", "T3 authentication failed.", cause);
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
    case "EnvironmentAuthorizationError":
    case "ConnectionBlockedError":
      return new T3TransportError("authorization", "T3 authorization failed.", cause);
    case "EnvironmentRequestInvalidError":
      return new T3TransportError("invalid-request", "T3 rejected an invalid request.", cause);
    case "EnvironmentResourceNotFoundError":
      return new T3TransportError("not-found", "The requested T3 resource was not found.", cause);
    case "EnvironmentInternalError":
    case "OrchestrationV2ThreadLaunchError":
      return new T3TransportError("internal", "T3 could not complete the operation.", cause);
    case "RemoteEnvironmentAuthTimeoutError":
      return new T3TransportError("timeout", "The T3 request timed out.", cause);
    default:
      return new T3TransportError("unavailable", "T3 is unavailable.", cause);
  }
};

const endpointUrl = (baseUrl: string, pathname: string): string => {
  const url = new URL(baseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};

const protocolHeaders = (credential: string) =>
  ({
    authorization: `Bearer ${credential}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  }) as const;

const websocketBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const makeLiveT3Transport = Effect.fn("integrationRuntime.makeLiveT3Transport")(function* (
  options: LiveT3TransportOptions,
) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const httpLayer = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));
  const rpcSessions = yield* makeRpcSessionFactory().pipe(
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
  );
  let closed = false;

  const closedError = (): T3TransportError =>
    new T3TransportError("unavailable", "T3 transport is closed.", null);
  const whileOpen = <A>(operation: () => Effect.Effect<A, T3TransportError>) =>
    Effect.suspend(() => (closed ? Effect.fail(closedError()) : operation()));
  const streamWhileOpen = <A>(
    operation: () => Stream.Stream<A, T3TransportError>,
  ): Stream.Stream<A, T3TransportError> =>
    Stream.unwrap(whileOpen(() => Effect.succeed(operation())));

  const withCredential = <A>(
    use: (
      credential: string,
    ) => Effect.Effect<
      A,
      RemoteEnvironmentRequestError | ConnectionAttemptError | CredentialReadError
    >,
  ): Effect.Effect<A, T3TransportError> =>
    Effect.gen(function* () {
      const credential = yield* options.readBearerCredential;
      const trimmed = credential.trim();
      if (trimmed.length === 0) {
        return yield* Effect.fail(
          new CredentialReadError("The T3 bearer credential file is empty."),
        );
      }
      return yield* use(trimmed);
    }).pipe(Effect.mapError(transportError));

  const getShellSnapshot = () =>
    withCredential((credential) =>
      Effect.gen(function* () {
        const client = yield* makeEnvironmentHttpApiClient(options.httpBaseUrl);
        return yield* executeEnvironmentHttpRequest(
          endpointUrl(options.httpBaseUrl, "/api/orchestration/shell"),
          timeoutMs,
          client.orchestration.shellSnapshot({ query: {}, headers: protocolHeaders(credential) }),
        );
      }).pipe(Effect.provide(httpLayer)),
    ).pipe(
      // Only a `resumeFrom` query answers `resumable`, and this transport never sends one.
      Effect.filterOrFail(
        (answer) => !("resumable" in answer),
        () => new T3TransportError("internal", "T3 answered without a shell snapshot.", null),
      ),
      Effect.map((answer): OrchestrationV2ShellSnapshot => {
        const { projectIdentities: _, ...snapshot } = answer as OrchestrationV2ShellHttpSnapshot;
        return snapshot;
      }),
    );

  const validateSession = () =>
    withCredential((credential) =>
      fetchRemoteSessionState({
        httpBaseUrl: options.httpBaseUrl,
        bearerToken: credential,
        timeoutMs,
      }).pipe(Effect.provide(httpLayer)),
    );

  const getThreadSnapshot = (threadId: ThreadId) =>
    withCredential((credential) =>
      Effect.gen(function* () {
        const client = yield* makeEnvironmentHttpApiClient(options.httpBaseUrl);
        return yield* executeEnvironmentHttpRequest(
          endpointUrl(
            options.httpBaseUrl,
            `/api/orchestration/threads/${encodeURIComponent(threadId)}`,
          ),
          timeoutMs,
          client.orchestration.threadSnapshot({
            headers: protocolHeaders(credential),
            params: { threadId },
          }),
        ).pipe(
          Effect.map((snapshot): OrchestrationV2ThreadDetailSnapshot | null => snapshot),
          Effect.catch((error: RemoteEnvironmentRequestError) =>
            error._tag === "EnvironmentResourceNotFoundError"
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        );
      }).pipe(Effect.provide(httpLayer)),
    );

  // The entire credential and ticket exchange stays inside the retained
  // connection factory so every replacement session re-reads renewable
  // credentials and requests a fresh one-use WebSocket ticket.
  const configManager = yield* makeServerConfigConnectionManager(() =>
    withCredential((credential) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make("sequential");
        const connect = Effect.gen(function* () {
          const environment = yield* fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: options.httpBaseUrl,
            timeoutMs,
          });
          const socketUrl = yield* resolveRemoteWebSocketConnectionUrl({
            wsBaseUrl: websocketBaseUrl(options.httpBaseUrl),
            httpBaseUrl: options.httpBaseUrl,
            bearerToken: credential,
            timeoutMs,
          });
          const versionedSocketUrl = new URL(socketUrl);
          versionedSocketUrl.searchParams.set(
            ORCHESTRATION_PROTOCOL_QUERY_PARAM,
            ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          );
          const connection: PreparedConnection = {
            environmentId: environment.environmentId,
            label: environment.label,
            httpBaseUrl: options.httpBaseUrl,
            socketUrl: versionedSocketUrl.toString(),
            httpAuthorization: { _tag: "Bearer", token: credential },
            target: {
              _tag: "PrimaryConnectionTarget",
              environmentId: environment.environmentId,
              label: environment.label,
              httpBaseUrl: options.httpBaseUrl,
              wsBaseUrl: websocketBaseUrl(options.httpBaseUrl),
            },
          };
          const session = yield* rpcSessions
            .connect(connection)
            .pipe(Effect.provideService(Scope.Scope, scope));
          yield* session.ready;
          const request = <A, E>(effect: Effect.Effect<A, E>) =>
            effect.pipe(
              Effect.mapError(transportError),
              Effect.timeout(timeoutMs),
              Effect.catchTags({
                TimeoutError: (cause) =>
                  Effect.fail(new T3TransportError("timeout", "The T3 request timed out.", cause)),
              }),
            );
          return {
            getConfig: request(session.client[WS_METHODS.serverGetConfig]({})),
            subscribeShell: (input) =>
              session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell](input).pipe(
                Stream.mapError(transportError),
              ),
            listRefs: (input) => request(session.client[WS_METHODS.vcsListRefs](input)),
            subscribeVcsStatus: (input) =>
              session.client[WS_METHODS.subscribeVcsStatus](input).pipe(
                Stream.mapError(transportError),
              ),
            switchRef: (input) => request(session.client[WS_METHODS.vcsSwitchRef](input)),
            // Launch returns once the thread and first message are durable;
            // worktree preparation continues on the server.
            launchThread: (input) =>
              request(session.client[ORCHESTRATION_V2_WS_METHODS.launchThread](input)),
            closed: session.closed,
            close: Scope.close(scope, Exit.void),
          } satisfies ServerConfigConnection;
        });
        return yield* connect.pipe(
          Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
        );
      }).pipe(Effect.provide(httpLayer)),
    ),
  );

  const getServerConfig = () => configManager.getConfig;
  const subscribeShell = (input: OrchestrationV2SubscribeShellInput) =>
    configManager.subscribeShell(input);
  const listRefs = (input: VcsListRefsInput) => configManager.listRefs(input);
  const subscribeVcsStatus = (input: VcsStatusInput) => configManager.subscribeVcsStatus(input);
  const switchRef = (input: VcsSwitchRefInput) => configManager.switchRef(input);
  const launchThread = (input: OrchestrationV2ThreadLaunchInput) =>
    configManager.launchThread(input);

  return {
    close: () =>
      Effect.sync(() => {
        closed = true;
      }).pipe(Effect.andThen(configManager.close)),
    validateSession: () => whileOpen(validateSession),
    getShellSnapshot: () => whileOpen(getShellSnapshot),
    subscribeShell: (input) => streamWhileOpen(() => subscribeShell(input)),
    getThreadSnapshot: (threadId) => whileOpen(() => getThreadSnapshot(threadId)),
    getServerConfig: () => whileOpen(getServerConfig),
    listRefs: (input) => whileOpen(() => listRefs(input)),
    subscribeVcsStatus: (input) => streamWhileOpen(() => subscribeVcsStatus(input)),
    switchRef: (input) => whileOpen(() => switchRef(input)),
    launchThread: (input) => whileOpen(() => launchThread(input)),
  } satisfies T3Transport;
});

export const REQUIRED_T3_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
] as const;
