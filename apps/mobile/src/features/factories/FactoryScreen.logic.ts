import type { ModelSelection, ServerProvider } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

/** The model a role runs, by its name where the provider lists it. */
export function factoryModelLabel(
  model: ModelSelection | null,
  providers: ReadonlyArray<{
    readonly instanceId: ServerProvider["instanceId"];
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>,
  resolve: MessageResolver = mSource,
): string {
  if (model === null) return resolve(msg({ context: "model" })`Project default`);
  const provider = providers.find((candidate) => candidate.instanceId === model.instanceId);
  return provider?.models.find((candidate) => candidate.slug === model.model)?.name ?? model.model;
}
