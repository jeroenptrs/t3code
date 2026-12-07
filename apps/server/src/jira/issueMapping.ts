import type {
  JiraComment,
  JiraFilterView,
  JiraIssueSummary,
  JiraStatusCategory,
  JiraTransition,
  JiraUser,
} from "@t3tools/contracts/jira";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { adfToMarkdown, markdownToAdf, type AdfNode } from "@t3tools/issue-tracker-jira/server/adf";

import type { JiraRawComment, JiraRawFilter, JiraRawIssue, JiraRawTransition } from "./JiraApi.ts";

const openable = (href: unknown) =>
  typeof href === "string" && /^(?:https?|mailto):/iu.test(href) && URL.canParse(href);

/** A link Jira cannot open, such as `./README.md`, as its text and target. */
function withOpenableLinks(node: AdfNode): AdfNode {
  const link = node.marks?.find((mark) => mark.type === "link");
  if (node.type === "text" && link !== undefined && !openable(link.attrs?.["href"])) {
    const { marks = [], ...rest } = node;
    const kept = marks.filter((mark) => mark !== link);
    return {
      ...rest,
      text: `${node.text ?? ""} (${String(link.attrs?.["href"] ?? "")})`,
      ...(kept.length === 0 ? {} : { marks: kept }),
    };
  }
  return node.content === undefined
    ? node
    : { ...node, content: node.content.map(withOpenableLinks) };
}

/**
 * A single newline in a paragraph as a hard break. Upstream's converter keeps it inside one text
 * node, which Jira renders as joined lines; agents write one line per sentence or item.
 */
function withHardBreaks(node: AdfNode): AdfNode {
  if (node.type === "codeBlock" || node.content === undefined) return node;
  return {
    ...node,
    content: node.content.flatMap((child): AdfNode[] => {
      if (child.type !== "text" || child.text?.includes("\n") !== true) {
        return [withHardBreaks(child)];
      }
      return child.text
        .split("\n")
        .flatMap((line, index): AdfNode[] => [
          ...(index === 0 ? [] : [{ type: "hardBreak" }]),
          ...(line.length === 0 ? [] : [{ ...child, text: line }]),
        ]);
    }),
  };
}

/**
 * Markdown as the ADF a fork write sends. Jira refuses a whole comment or issue over one link it
 * cannot open, and agents link files in the repository by relative path.
 */
export const markdownToJiraAdf = (markdown: string) =>
  withHardBreaks(withOpenableLinks(markdownToAdf(markdown)));

/** Fields a row needs. */
export const SUMMARY_FIELDS: ReadonlyArray<string> = [
  "summary",
  "status",
  "issuetype",
  "parent",
  "priority",
  "assignee",
  "updated",
  "labels",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringOrNull = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/** Jira writes offsets as `+0000`; clients get a strict ISO string. */
export const toIsoDateTime = (value: unknown): string | null =>
  typeof value === "string"
    ? Option.getOrNull(Option.map(DateTime.make(value), DateTime.formatIso))
    : null;

/** Workflows differ per project, so only the status category is generic. */
const toStatusCategory = (key: unknown): JiraStatusCategory => {
  switch (key) {
    case "indeterminate":
      return "in-progress";
    case "done":
      return "done";
    default:
      return "todo";
  }
};

export const toJiraUser = (user: unknown): JiraUser | null => {
  if (!isRecord(user)) return null;
  const accountId = stringOrNull(user.accountId);
  if (accountId === null) return null;
  const avatars = isRecord(user.avatarUrls) ? user.avatarUrls : {};
  return {
    accountId,
    displayName: typeof user.displayName === "string" ? user.displayName : "",
    avatarUrl: stringOrNull(avatars["48x48"]) ?? stringOrNull(avatars["32x32"]),
  };
};

/**
 * Jira translates status and issue type names into the reading account's language, and keeps the
 * name the admin gave it as `untranslatedName` on the objects that have one.
 */
const nameOf = (value: unknown) =>
  isRecord(value) ? (stringOrNull(value.untranslatedName) ?? stringOrNull(value.name)) : null;

/** The issue's page on its site. */
export const browseUrl = (site: string, key: string) => `https://${site}/browse/${key}`;

/** One raw issue as a row. `site` is the lowercase host the issue was read from. */
export const toIssueSummary = (
  issue: JiraRawIssue,
  context: { readonly site: string },
): JiraIssueSummary => {
  const fields = issue.fields ?? {};
  const status = isRecord(fields.status) ? fields.status : {};
  return {
    site: context.site,
    key: issue.key,
    url: browseUrl(context.site, issue.key),
    summary: typeof fields.summary === "string" ? fields.summary : "",
    status: nameOf(status) ?? "",
    statusCategory: toStatusCategory(
      isRecord(status.statusCategory) ? status.statusCategory.key : undefined,
    ),
    issueType: nameOf(fields.issuetype),
    parentKey: isRecord(fields.parent) ? stringOrNull(fields.parent.key) : null,
    priority: nameOf(fields.priority),
    assignee: toJiraUser(fields.assignee),
    updated: toIsoDateTime(fields.updated),
    labels: Array.isArray(fields.labels)
      ? fields.labels.filter((label): label is string => stringOrNull(label) !== null)
      : [],
  };
};

/** Null when the description is absent or converts to nothing. */
export const toDescription = (issue: JiraRawIssue): string | null => {
  const description = issue.fields?.description;
  if (description === null || description === undefined) return null;
  const markdown = adfToMarkdown(description).trim();
  return markdown.length > 0 ? markdown : null;
};

export const toComment = (comment: JiraRawComment): JiraComment | null => {
  const created = toIsoDateTime(comment.created);
  if (created === null || comment.id.trim().length === 0) return null;
  return {
    id: comment.id,
    author: toJiraUser(comment.author),
    body: comment.body === undefined || comment.body === null ? "" : adfToMarkdown(comment.body),
    created,
    updated: toIsoDateTime(comment.updated),
  };
};

export const toTransition = (transition: JiraRawTransition): JiraTransition => ({
  id: transition.id,
  name: transition.name,
  toStatus: transition.to?.untranslatedName ?? transition.to?.name ?? transition.name,
  toStatusCategory: toStatusCategory(transition.to?.statusCategory?.key),
});

export const toFilterView = (filter: JiraRawFilter, site: string): JiraFilterView => ({
  site,
  id: filter.id,
  name: filter.name,
  jql: filter.jql ?? "",
  owner: stringOrNull(filter.owner?.displayName),
  favourite: filter.favourite ?? false,
  url: `https://${site}/issues/?filter=${encodeURIComponent(filter.id)}`,
});
