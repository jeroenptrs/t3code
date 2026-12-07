import {
  JIRA_ISSUE_KEY_PATTERN,
  JiraError,
  type JiraCapabilities,
  type JiraFiltersInput,
  type JiraFiltersResult,
  type JiraIssueSummary,
  type JiraCreateMeta,
  type JiraCreateMetaInput,
  type JiraComment,
} from "@t3tools/contracts/jira";
import type { AuthUserId } from "@t3tools/contracts/authUser";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";

import type { JiraServerIdentity } from "./JiraConfig.ts";
import * as JiraApi from "./JiraApi.ts";
import * as JiraIdentities from "./JiraIdentities.ts";
import * as JiraReadCache from "./JiraReadCache.ts";
import * as JiraUserCredentials from "./JiraUserCredentials.ts";
import {
  toComment,
  toFilterView,
  toIssueSummary,
  toJiraUser,
  SUMMARY_FIELDS,
} from "./issueMapping.ts";

/** Who a UI request is for. */
export interface JiraRequestOptions {
  /**
   * The signed-in portal user making a UI read. When they stored a personal token for the site,
   * the read goes out as them; otherwise as the configured service identity. Only the WebSocket
   * handlers pass it: background workers and agents always read as the service identities.
   */
  readonly actingUserId?: AuthUserId | undefined;
}

const BULK_FETCH_CHUNK = 100;
/** Comments a watch reads per changed issue; more since the last read are left to jtk. */
const WATCH_COMMENT_LIMIT = 20;
const FILTER_SEARCH_LIMIT = 50;
/**
 * How long, and how many, comments T3 Code posted are remembered so a watch does not count them.
 * A watch reads a changed issue within minutes, so a few hours covers a slow or paused sweep.
 */
const POSTED_COMMENT_TTL = Duration.hours(4);
const POSTED_COMMENT_CAPACITY = 2000;

export class JiraService extends Context.Service<
  JiraService,
  {
    /** Never fails: a reader Jira refuses is reported as `readerError`. */
    readonly capabilities: (options?: JiraRequestOptions) => Effect.Effect<JiraCapabilities>;
    /**
     * For a JQL trigger's picker: with a query, filters whose name matches; without, the reader's
     * favourites and own filters.
     */
    readonly filters: (
      input: JiraFiltersInput,
      options?: JiraRequestOptions,
    ) => Effect.Effect<JiraFiltersResult, JiraError>;
    /**
     * Rows for many keys on one site; issues the identity cannot see are absent. They feed state
     * every user shares, so this always reads as the service identity.
     */
    readonly issuesByKeys: (
      site: string,
      keys: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<JiraIssueSummary>, JiraError>;
    /**
     * What a watch reads once an issue's `updated` moved: its newest comments, newest first; the
     * accounts every configured service identity comments as, agents' included; and which of
     * the comments T3 Code posted itself. Neither kind ever wakes an agent. Always the service
     * identity and never cached, like `issuesByKeys`.
     */
    readonly watchComments: (
      site: string,
      key: string,
    ) => Effect.Effect<
      {
        readonly comments: ReadonlyArray<JiraComment>;
        readonly ownAccountIds: ReadonlySet<string>;
        readonly ownCommentIds: ReadonlySet<string>;
      },
      JiraError
    >;
    /**
     * Remembers a comment T3 Code posted, such as an approved proposal's or one written on the
     * Issues page, so a watch on the issue does not wake its agent for it.
     */
    readonly recordPostedComment: (
      site: string,
      key: string,
      commentId: string,
    ) => Effect.Effect<void>;
    /** The issue types the caller may create in a project, for editing a proposal's drafts. */
    readonly createMeta: (
      input: JiraCreateMetaInput,
      options?: JiraRequestOptions,
    ) => Effect.Effect<JiraCreateMeta, JiraError>;
  }
>()("t3/jira/JiraService") {}

const annotateActingUser = (options: JiraRequestOptions | undefined) =>
  options?.actingUserId === undefined
    ? Effect.void
    : Effect.annotateCurrentSpan("jira.actingUserId", options.actingUserId);

const chunk = <A>(items: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, index * size + size),
  );

const make = Effect.gen(function* () {
  const identities = yield* JiraIdentities.JiraIdentities;
  const api = yield* JiraApi.JiraApi;
  const cache = yield* JiraReadCache.JiraReadCache;
  const credentials = yield* JiraUserCredentials.JiraUserCredentials;

  /**
   * The identity a UI read of `site` (the reader's when absent) runs as: the acting user's
   * personal token when they stored one for that site, else the service identity.
   */
  const readIdentity = (site: string | undefined, options: JiraRequestOptions | undefined) =>
    Effect.gen(function* () {
      const service = yield* site === undefined ? identities.reader : identities.forSite(site);
      if (options?.actingUserId === undefined) return service;
      const personal = yield* credentials.identityFor(options.actingUserId, service.site);
      return personal ?? service;
    });

  /**
   * A personal token Jira rejects is recorded and reported; the read never falls back to the
   * service identity, which would show the user what their own account cannot see.
   */
  const asIdentity =
    (identity: JiraServerIdentity) =>
    <A>(effect: Effect.Effect<A, JiraError>): Effect.Effect<A, JiraError> =>
      identity.personal === undefined
        ? effect
        : effect.pipe(
            Effect.catchTags({
              JiraError: (error) =>
                error.reason !== "unauthorized"
                  ? Effect.fail(error)
                  : credentials.recordRejected(identity, error.message).pipe(
                      Effect.ignore,
                      Effect.andThen(
                        Effect.fail(
                          new JiraError({
                            reason: "unauthorized",
                            message:
                              "Jira rejected your personal Jira token. Update or remove it in Settings → Account.",
                          }),
                        ),
                      ),
                    ),
            }),
          );

  const cacheKey = (identity: JiraServerIdentity, ...parts: ReadonlyArray<unknown>) =>
    JSON.stringify([identity.name, ...parts]);

  const myself = (identity: JiraServerIdentity) =>
    cache.get("myself", cacheKey(identity), api.myself(identity));

  // In insertion order, which with one TTL is also expiry order.
  const postedComments = new Map<string, number>();
  const postedCommentId = (site: string, key: string, commentId: string) =>
    `${site.toLowerCase()}\u0000${key.toUpperCase()}\u0000${commentId}`;

  const recordPostedComment: JiraService["Service"]["recordPostedComment"] = (
    site,
    key,
    commentId,
  ) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) => {
      for (const [id, expiresAtMs] of postedComments) {
        if (expiresAtMs > nowMs && postedComments.size < POSTED_COMMENT_CAPACITY) break;
        postedComments.delete(id);
      }
      const id = postedCommentId(site, key, commentId);
      postedComments.delete(id);
      postedComments.set(id, nowMs + Duration.toMillis(POSTED_COMMENT_TTL));
    });

  /**
   * The accounts the service identities comment as. One that Jira refuses is left out, so its
   * comments may wake an agent, unless it is the identity the watch reads as, whose read fails.
   */
  const serviceAccountIds = (reading: JiraServerIdentity) =>
    Effect.forEach(
      identities.services,
      (service) => {
        const accountId = myself(service).pipe(
          Effect.map((user) => toJiraUser(user)?.accountId ?? null),
        );
        return service.name === reading.name
          ? accountId
          : accountId.pipe(
              Effect.catchTags({
                JiraError: (error) =>
                  Effect.logWarning("Could not read a Jira identity's account for watches", {
                    identity: service.name,
                    reason: error.reason,
                  }).pipe(Effect.as(null)),
              }),
            );
      },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(
        (accountIds) =>
          new Set(accountIds.filter((accountId): accountId is string => accountId !== null)),
      ),
    );

  const capabilities: JiraService["Service"]["capabilities"] = Effect.fn(
    "JiraService.capabilities",
  )(function* (options) {
    yield* annotateActingUser(options);
    if (!identities.configured) {
      return {
        configured: false,
        identities: [],
        reader: null,
        viewer: null,
        readerError: null,
        personalTokens: false,
        personalCredential: null,
      };
    }
    const reader = identities.list.find((identity) => identity.reader) ?? null;
    const viewer = yield* identities.reader.pipe(
      Effect.flatMap(myself),
      Effect.map((user) => ({ viewer: toJiraUser(user), readerError: null })),
      Effect.catchTags({
        JiraError: (error) => Effect.succeed({ viewer: null, readerError: error.message }),
      }),
    );
    const userId = options?.actingUserId;
    const personalCredential =
      userId === undefined
        ? null
        : yield* credentials.get(userId).pipe(
            Effect.catchTags({
              JiraError: (error) =>
                Effect.logWarning("could not read a personal Jira token", {
                  message: error.message,
                }).pipe(Effect.as(null)),
            }),
          );
    return {
      configured: true,
      identities: identities.list,
      reader,
      ...viewer,
      personalTokens: userId !== undefined,
      personalCredential,
    };
  });

  const filters: JiraService["Service"]["filters"] = Effect.fn("JiraService.filters")(
    function* (input, options) {
      yield* annotateActingUser(options);
      const reader = yield* readIdentity(undefined, options);
      const found = yield* cache
        .get(
          "filters",
          cacheKey(reader, input.query ?? null),
          Effect.gen(function* () {
            if (input.query !== undefined) {
              return yield* api.searchFilters(reader, {
                filterName: input.query,
                maxResults: FILTER_SEARCH_LIMIT,
              });
            }
            const accountId = toJiraUser(yield* myself(reader))?.accountId;
            const [favourites, own] = yield* Effect.all(
              [
                api.favouriteFilters(reader),
                accountId === undefined
                  ? Effect.succeed([])
                  : api.searchFilters(reader, { accountId, maxResults: FILTER_SEARCH_LIMIT }),
              ],
              { concurrency: "unbounded" },
            );
            return [...favourites, ...own];
          }).pipe(
            Effect.map((raw) =>
              [...new Map(raw.map((filter) => [filter.id, filter])).values()].map((filter) =>
                toFilterView(filter, reader.site),
              ),
            ),
          ),
        )
        .pipe(asIdentity(reader));
      return { filters: found };
    },
  );

  const issuesByKeys: JiraService["Service"]["issuesByKeys"] = Effect.fn(
    "JiraService.issuesByKeys",
  )(function* (site, keys) {
    const valid = [...new Set(keys.filter((key) => JIRA_ISSUE_KEY_PATTERN.test(key)))].toSorted();
    if (valid.length === 0) return [];
    const identity = yield* identities.forSite(site);
    const chunks = yield* Effect.forEach(
      chunk(valid, BULK_FETCH_CHUNK),
      (batch) =>
        cache.get(
          "issues",
          cacheKey(identity, batch),
          api
            .bulkFetch(identity, { keys: batch, fields: SUMMARY_FIELDS })
            .pipe(
              Effect.map((issues) =>
                issues.map((issue) => toIssueSummary(issue, { site: identity.site })),
              ),
            ),
        ),
      { concurrency: 4 },
    );
    return chunks.flat();
  });

  const watchComments: JiraService["Service"]["watchComments"] = Effect.fn(
    "JiraService.watchComments",
  )(function* (site, key) {
    const identity = yield* identities.forSite(site);
    const [raw, ownAccountIds] = yield* Effect.all(
      [
        api.getComments(identity, key, { maxResults: WATCH_COMMENT_LIMIT, orderBy: "-created" }),
        serviceAccountIds(identity),
      ],
      { concurrency: "unbounded" },
    );
    const comments = (raw.comments ?? []).flatMap((comment) => {
      const mapped = toComment(comment);
      return mapped === null ? [] : [mapped];
    });
    const nowMs = yield* Clock.currentTimeMillis;
    const ownCommentIds = new Set(
      comments
        .filter(
          (comment) =>
            (postedComments.get(postedCommentId(identity.site, key, comment.id)) ?? 0) > nowMs,
        )
        .map((comment) => comment.id),
    );
    return { comments, ownAccountIds, ownCommentIds };
  });

  const createMeta: JiraService["Service"]["createMeta"] = Effect.fn("JiraService.createMeta")(
    function* (input, options) {
      yield* annotateActingUser(options);
      const identity = yield* readIdentity(input.site, options);
      const issueTypes = yield* cache
        .get(
          "createMeta",
          cacheKey(identity, input.projectKey),
          api.createMetaIssueTypes(identity, input.projectKey).pipe(
            Effect.map((types) =>
              types.map((type) => ({
                id: type.id,
                name: type.untranslatedName ?? type.name,
                subtask: type.subtask ?? false,
              })),
            ),
          ),
        )
        .pipe(asIdentity(identity));
      return { issueTypes };
    },
  );

  return JiraService.of({
    capabilities,
    filters,
    issuesByKeys,
    watchComments,
    recordPostedComment,
    createMeta,
  });
});

export const layer = Layer.effect(JiraService, make);
