import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JiraFilterView } from "@t3tools/contracts/jira";
import { useState } from "react";

import { useJiraCapabilities, jiraEnvironment } from "~/state/jira";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Field } from "./scheduledTaskFields";
import type { DraftState } from "./scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ChevronDownIcon, CodeIcon, FilterIcon, SearchIcon, StarIcon } from "lucide-react";

type JiraQueryDraft = Pick<
  DraftState,
  "jiraSite" | "jiraQueryKind" | "jql" | "jiraFilterId" | "jiraPollMinutes"
>;

/** Long enough that typing a name is one request, short enough to feel answered. */
const FILTER_SEARCH_DEBOUNCE_MS = 250;

/**
 * Picks one of the reader's Jira saved filters, starred first, or any filter found by name.
 * Filters are only listed while the picker is open. JQL sits at the bottom.
 */
function JiraFilterPicker({
  environmentId,
  label,
  selectedFilterId,
  onSelectFilter,
  onUseJql,
}: {
  environmentId: EnvironmentId;
  label: string;
  selectedFilterId: string | null;
  onSelectFilter: (filterId: string, filter: JiraFilterView | undefined) => void;
  onUseJql: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const sentQuery = useDebouncedValue(query.trim().slice(0, 200), FILTER_SEARCH_DEBOUNCE_MS);
  const filtersQuery = useEnvironmentQuery(
    open
      ? jiraEnvironment.filters({
          environmentId,
          input: sentQuery.length > 0 ? { query: sentQuery } : {},
        })
      : null,
  );
  const filters = (filtersQuery.data?.filters ?? []).toSorted(
    (left, right) =>
      Number(right.favourite) - Number(left.favourite) ||
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger render={<Button variant="outline" />} aria-label={`Query: ${label}`}>
        <FilterIcon aria-hidden />
        <span className="max-w-64 truncate">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom">
        <div className="p-1 pb-2">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              autoFocus
              size="compact"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "Escape") event.stopPropagation();
              }}
              placeholder="Search Jira filters"
              aria-label="Search Jira filters"
            />
          </InputGroup>
        </div>
        {filters.length > 0 ? (
          <MenuRadioGroup
            value={selectedFilterId ?? ""}
            onValueChange={(next) => {
              if (typeof next === "string" && next.length > 0) {
                onSelectFilter(
                  next,
                  filters.find((filter) => filter.id === next),
                );
              }
            }}
          >
            {filters.map((filter) => (
              <MenuRadioItem key={filter.id} value={filter.id}>
                <span className="flex min-w-0 items-center gap-2">
                  {filter.favourite ? (
                    <StarIcon aria-label="Starred" className="size-3.5" />
                  ) : (
                    <FilterIcon aria-hidden className="size-3.5" />
                  )}
                  <span className="min-w-0 max-w-72 truncate">{filter.name}</span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        ) : (
          <MenuItem disabled>
            {filtersQuery.data === null && filtersQuery.error === null
              ? "Loading filters…"
              : filtersQuery.data === null
                ? (filtersQuery.error ?? "Could not list filters.")
                : sentQuery.length > 0
                  ? "No filters match"
                  : "Search for a filter by name"}
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem onClick={onUseJql}>
          <CodeIcon aria-hidden />
          Use JQL…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/**
 * The site, query, and interval of a Jira query trigger. Saved filters are listed as the reader
 * identity sees them, so the picker shows only for the reader's site; elsewhere JQL is the way.
 */
export function JiraQueryTriggerFields({
  environmentId,
  draft,
  onChange,
}: {
  environmentId: EnvironmentId;
  draft: JiraQueryDraft;
  onChange: (patch: Partial<JiraQueryDraft>) => void;
}) {
  const capabilities = useJiraCapabilities(environmentId);
  const [filterName, setFilterName] = useState<string | null>(null);
  const sites = [...new Set(capabilities?.identities.map((identity) => identity.site) ?? [])];
  if (draft.jiraSite && !sites.includes(draft.jiraSite)) sites.push(draft.jiraSite);
  const offersFilters = capabilities?.reader?.site === draft.jiraSite;
  const usesFilter = draft.jiraQueryKind === "filter";
  return (
    <div className="space-y-4">
      <Field label="Site" htmlFor="scheduled-task-jira-site">
        <Select
          value={draft.jiraSite}
          onValueChange={(site) => {
            if (typeof site !== "string") return;
            onChange({ jiraSite: site, jiraFilterId: "", jiraQueryKind: "jql" });
            setFilterName(null);
          }}
        >
          <SelectTrigger id="scheduled-task-jira-site" size="sm">
            <SelectValue>
              {draft.jiraSite || (sites.length === 0 ? "No Jira sites configured" : "Pick a site")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {sites.map((site) => (
              <SelectItem key={site} value={site}>
                {site}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
      {usesFilter || offersFilters ? (
        <div className="flex flex-wrap items-center gap-2">
          <Label>Query</Label>
          <JiraFilterPicker
            environmentId={environmentId}
            label={
              usesFilter
                ? (filterName ?? `Saved filter ${draft.jiraFilterId}`)
                : "JQL, or pick a saved filter"
            }
            selectedFilterId={usesFilter ? draft.jiraFilterId : null}
            onSelectFilter={(filterId, filter) => {
              onChange({ jiraQueryKind: "filter", jiraFilterId: filterId });
              setFilterName(filter?.name ?? null);
            }}
            onUseJql={() => onChange({ jiraQueryKind: "jql" })}
          />
        </div>
      ) : null}
      {usesFilter ? null : (
        <Field label="JQL" htmlFor="scheduled-task-jql">
          <Textarea
            id="scheduled-task-jql"
            placeholder="project = PROJ AND labels = agent"
            value={draft.jql}
            onChange={(event) => onChange({ jql: event.target.value })}
          />
        </Field>
      )}
      <div className="flex items-center gap-2">
        <Label htmlFor="scheduled-task-jira-poll">Check every</Label>
        <Input
          type="number"
          id="scheduled-task-jira-poll"
          nativeInput
          min={5}
          step={1}
          className="w-24"
          value={draft.jiraPollMinutes}
          onChange={(event) => onChange({ jiraPollMinutes: event.target.value })}
        />
        <span className="text-xs text-muted-foreground">minutes</span>
      </div>
    </div>
  );
}
