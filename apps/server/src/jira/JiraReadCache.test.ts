import { expect, it } from "@effect/vitest";
import { JiraError } from "@t3tools/contracts/jira";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as JiraReadCache from "./JiraReadCache.ts";

it.effect("reuses a read until its kind's TTL passes", () =>
  Effect.gen(function* () {
    const cache = yield* JiraReadCache.make;
    const reads = yield* Ref.make(0);
    const lookup = Ref.updateAndGet(reads, (count) => count + 1);

    expect(yield* cache.get("issues", "bot:ABC-1", lookup)).toBe(1);
    expect(yield* cache.get("issues", "bot:ABC-1", lookup)).toBe(1);
    // A different key, and the same key under another kind, are separate entries.
    expect(yield* cache.get("issues", "bot:ABC-2", lookup)).toBe(2);
    expect(yield* cache.get("filters", "bot:ABC-1", lookup)).toBe(3);

    yield* TestClock.adjust("59 seconds");
    expect(yield* cache.get("issues", "bot:ABC-1", lookup)).toBe(1);
    yield* TestClock.adjust("1 second");
    expect(yield* cache.get("issues", "bot:ABC-1", lookup)).toBe(4);
    // Filters live for five minutes.
    expect(yield* cache.get("filters", "bot:ABC-1", lookup)).toBe(3);
    yield* TestClock.adjust("4 minutes");
    expect(yield* cache.get("filters", "bot:ABC-1", lookup)).toBe(5);
  }),
);

it.effect("does not cache failures", () =>
  Effect.gen(function* () {
    const cache = yield* JiraReadCache.make;
    const reads = yield* Ref.make(0);
    const failing = Ref.update(reads, (count) => count + 1).pipe(
      Effect.andThen(Effect.fail(new JiraError({ reason: "unavailable", message: "Down." }))),
    );

    yield* cache.get("myself", "bot", failing).pipe(Effect.flip);
    yield* cache.get("myself", "bot", failing).pipe(Effect.flip);
    expect(yield* Ref.get(reads)).toBe(2);
  }),
);

it.effect("concurrent reads of one key share a single lookup", () =>
  Effect.gen(function* () {
    const cache = yield* JiraReadCache.make;
    const reads = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const lookup = Ref.updateAndGet(reads, (count) => count + 1).pipe(
      Effect.tap(() => Deferred.await(release)),
    );

    const first = yield* cache.get("myself", "bot", lookup).pipe(Effect.forkChild);
    const second = yield* cache.get("myself", "bot", lookup).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    expect([yield* Fiber.join(first), yield* Fiber.join(second)]).toEqual([1, 1]);
    expect(yield* Ref.get(reads)).toBe(1);
  }),
);
