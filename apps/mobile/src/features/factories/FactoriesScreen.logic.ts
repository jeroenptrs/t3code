import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactorySummary } from "@t3tools/contracts/factories";
import { msg, plural, part, mSource } from "gt-react-native";
import { type MessageResolver } from "../../i18n/messages";

export interface EnvironmentFactoryList {
  readonly environmentId: EnvironmentId;
  readonly factories: ReadonlyArray<FactorySummary>;
}

export interface FactoryListSection {
  readonly environmentId: EnvironmentId;
  /** Null while only one environment can report factories. */
  readonly title: string | null;
  readonly rows: ReadonlyArray<{
    readonly factory: FactorySummary;
    readonly projectTitle: string | null;
  }>;
}

export function factoryListSections(input: {
  readonly lists: ReadonlyArray<EnvironmentFactoryList>;
  readonly environmentLabel: (environmentId: EnvironmentId) => string;
  readonly projectTitle: (environmentId: EnvironmentId, projectId: ProjectId) => string | null;
}): ReadonlyArray<FactoryListSection> {
  const grouped = input.lists.length > 1;
  return input.lists
    .filter((list) => list.factories.length > 0)
    .map((list) => ({
      environmentId: list.environmentId,
      title: grouped ? input.environmentLabel(list.environmentId) : null,
      rows: list.factories.map((factory) => ({
        factory,
        projectTitle: input.projectTitle(list.environmentId, factory.projectId),
      })),
    }));
}

export function hasFactories(lists: ReadonlyArray<EnvironmentFactoryList>): boolean {
  return lists.some((list) => list.factories.length > 0);
}

export function factoryAttentionTotal(lists: ReadonlyArray<EnvironmentFactoryList>): number {
  let total = 0;
  for (const list of lists) for (const factory of list.factories) total += factory.attention.total;
  return total;
}

/** What waits on a person, or null when nothing does. */
export function describeFactoryAttention(
  attention: FactorySummary["attention"],
  resolve: MessageResolver = mSource,
): string | null {
  if (attention.total === 0) return null;
  return resolve(
    msg`${plural(
      { gates: attention.gatesWaiting },
      {
        one: part`${{ gates: attention.gatesWaiting }} gate waiting`,
        other: part`${{ gates: attention.gatesWaiting }} gates waiting`,
      },
    )}, ${plural(
      { failed: attention.failedRuns },
      {
        one: part`${{ failed: attention.failedRuns }} failed run`,
        other: part`${{ failed: attention.failedRuns }} failed runs`,
      },
    )}, ${plural(
      { questions: attention.questions },
      {
        one: part`${{ questions: attention.questions }} question`,
        other: part`${{ questions: attention.questions }} questions`,
      },
    )}`,
  );
}
