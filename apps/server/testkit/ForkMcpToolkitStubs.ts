import * as Layer from "effect/Layer";

import { CheckpointDiffQuery } from "../src/checkpointing/CheckpointDiffQuery.ts";
import { DiffWalkthroughService } from "../src/diffWalkthrough/DiffWalkthroughService.ts";
import { DiffWalkthroughWriter } from "../src/diffWalkthrough/DiffWalkthroughWriter.ts";
import { FactoryService } from "../src/factories/FactoryService.ts";
import { FactorySkillStore } from "../src/factories/FactorySkillStore.ts";
import { notHomeLayer } from "../src/home/HomeTestkit.ts";
import { JiraIdentities } from "../src/jira/JiraIdentities.ts";
import { JiraProposals } from "../src/jira/JiraProposals.ts";
import { JiraService } from "../src/jira/JiraService.ts";
import { PullRequestAutoWalkthrough } from "../src/orchestration-v2/PullRequestAutoWalkthrough.ts";
import { ReviewService } from "../src/review/ReviewService.ts";

/** Services the fork's MCP toolkits (Home, Jira, diff walkthroughs, factories) and the PR sync reactor need, never called. */
export const layerForkMcpToolkitStubs = Layer.mergeAll(
  notHomeLayer,
  Layer.mock(CheckpointDiffQuery)({}),
  Layer.mock(DiffWalkthroughService)({}),
  Layer.mock(DiffWalkthroughWriter)({}),
  Layer.mock(FactoryService)({}),
  Layer.mock(FactorySkillStore)({}),
  Layer.mock(JiraIdentities)({ configured: false, list: [], services: [] }),
  Layer.mock(JiraProposals)({}),
  Layer.mock(JiraService)({}),
  Layer.mock(PullRequestAutoWalkthrough)({}),
  Layer.mock(ReviewService)({}),
);
