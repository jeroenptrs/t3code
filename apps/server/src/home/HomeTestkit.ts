import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FleetBroker from "./FleetBroker.ts";
import * as FleetService from "./FleetService.ts";
import * as HomeService from "./HomeService.ts";

/** Home services for tests whose caller is never Home. */
export const notHomeLayer = Layer.mergeAll(
  Layer.mock(HomeService.HomeService)({
    available: false,
    isHome: () => Effect.succeed(false),
  }),
  Layer.mock(FleetService.FleetService)({}),
  Layer.mock(FleetBroker.FleetBroker)({}),
);

/** Home services for tests whose caller is the Home thread given, with its watches and fleet. */
export const homeCallerLayer = (options: {
  readonly homeThreadId: ThreadId;
  readonly updateWatches: HomeService.HomeService["Service"]["updateWatches"];
  readonly execute: FleetService.FleetService["Service"]["execute"];
}) =>
  Layer.mergeAll(
    Layer.mock(HomeService.HomeService)({
      available: true,
      isHome: (threadId) => Effect.succeed(threadId === options.homeThreadId),
      updateWatches: options.updateWatches,
    }),
    Layer.mock(FleetService.FleetService)({ execute: options.execute }),
    Layer.mock(FleetBroker.FleetBroker)({}),
  );
