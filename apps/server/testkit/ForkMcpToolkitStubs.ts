import * as Layer from "effect/Layer";

import { FactoryService } from "../src/factories/FactoryService.ts";
import { FactorySkillStore } from "../src/factories/FactorySkillStore.ts";
import { notHomeLayer } from "../src/home/HomeTestkit.ts";
import { JiraIdentities } from "../src/jira/JiraIdentities.ts";
import { JiraProposals } from "../src/jira/JiraProposals.ts";
import { JiraService } from "../src/jira/JiraService.ts";

/** Services the fork's MCP toolkits (Home, Jira, factories) need, never called. */
export const layerForkMcpToolkitStubs = Layer.mergeAll(
  notHomeLayer,
  Layer.mock(FactoryService)({}),
  Layer.mock(FactorySkillStore)({}),
  Layer.mock(JiraIdentities)({ configured: false, list: [], services: [] }),
  Layer.mock(JiraProposals)({}),
  Layer.mock(JiraService)({}),
);
