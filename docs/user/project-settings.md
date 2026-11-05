# Project settings and scheduled tasks

Use the Settings filter to select a machine or project. **All environments** changes connected machines only. **Mixed** means they disagree. Choose the layers icon to inspect overrides. **Inherit** falls back from project to environment, then [`t3.json`](./t3-json.md), then built-in defaults. Appearance and confirmations stay on this device.

In **Settings → Projects** pin, archive or restore a project (under **Organize** on mobile). Connect every machine with that project first. Archiving keeps threads, files and settings.

## Worktree settings

In **Settings → Worktrees**, choose branch naming, submodule depth and the location for new worktrees. If a folder inside another repo can't start a worktree, add the repo root or initialize and commit a separate repo there.

For sparse checkout set `worktreeSparsePatternsPath` in `t3.json` to a repo-relative file of non-cone Git patterns (Git 2.35+). Select **Skip** for submodules to avoid initializing excluded ones. See [multi-repo projects](./multi-repo-projects.md).

### Storage cleanup

**Settings → Worktrees → Cleanup** is off by default. Choose inactivity, settlement or merge rules. **Settings → Maintenance → Cleanup → Delete now** runs them immediately. Active sessions and shared worktrees are protected.

- **Uncommitted changes** protects tracked edits and untracked files. **Edited tracked files** protects only tracked edits. To keep ignored files like `.env` choose **Any local files**. Even protected worktrees can lose ignored `node_modules` and, except under **Any local files**, tagged caches. Reinstall dependencies manually.
- Sending another message recreates a removed worktree on its branch or commit. **Scratch files have no Git recovery.** Inactivity and settlement rules also apply to scratch folders unless they contain a repository or enabled scheduled task.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** for clean default branches with an upstream. Local changes or commits block the fast-forward, and so does an ignored file that the new commits would replace.

## Scheduled tasks and webhooks

Open **Settings → Scheduled tasks**. Choose a new thread each run, continue one conversation or start fresh in the same thread. **Queue** waits for an active turn. **Steer or start** sends during it where supported. Settle the target to hide it. Archiving blocks runs and deleting it deletes bound tasks.

- **Once** uses your local time and catches up when the server returns. Recurring fixed times use the environment's time zone unless the task pins one (web and desktop; new mobile tasks use the phone's zone). A slot more than ten minutes late is missed.
- Use **Run now** to test (except webhooks). Pause or resume from the list. Successful silent checks can settle without a notification.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). Copy the URL from the editor after saving. It is public with a [T3 Connect](./remote-access.md) tunnel; without one, a server deployed with a public URL (`T3CODE_PUBLIC_URL`, see [the portal deployment](./slack-conversation-portal-deployment.md)) builds the URL on that address. Click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.

## Event triggers

In **Settings → Scheduled tasks**, four more schedules start a task without a
clock or a URL:

- **On Jira change** runs when a Jira issue changes status, labels, or assignee.
- **On GitLab change** runs when a GitLab merge request opens, changes, merges,
  or closes, or when its pipeline fails or passes.
- **On Slack message** runs when the [Slack integration](integrations/slack.md)
  passes a message to the environment.
- **Manual** never runs on its own. It runs when you choose **Run now** or an
  agent starts it.

Jira and GitLab events come from the issues and merge requests T3 Code already
keeps up to date for linked threads, so a change shows up within a few minutes.
An issue or merge request that no thread links raises no events. For those, use
a [webhook](#webhook-automations) instead. The first time T3 Code sees an issue,
it only records it. A merge request that is already open the first time counts
as opened. Like webhook tasks, event tasks run only when their event arrives,
so **Run now** is not offered for them.

To run only for some events, add **Filters**. Each filter picks a field the
source sends, such as **Status** or **Labels**, a test, and a value. For
example, **Event type** equals `issue.status_changed` and **Status** equals
`In Progress` together run the task when an issue moves into In Progress. A task
runs only when every filter matches. Values compare as text. A list field, such
as **Labels** or **Added labels**, passes when any item matches. For a list,
**does not equal** passes only when no item equals the value, and **exists**
passes only when the list has an item. A field with no value, such as
**Assignee** on an unassigned issue, fails every test, **exists** included. Separate **is one of** values with commas.

The event types are:

- Jira: `issue.status_changed`, `issue.labels_changed`, and
  `issue.assignee_changed`.
- GitLab: `merge_request.opened`, `merge_request.updated`,
  `merge_request.merged`, `merge_request.closed`, `pipeline.failed`, and
  `pipeline.passed`.
- Slack: `message`.

In the prompt, `{{event.<field>}}` inserts one field, such as `{{event.key}}`
or `{{event.summary}}`, and `{{event}}` inserts every field. Choosing a source
on a task with an empty prompt fills in a starting prompt for it. Event values
reach the agent wrapped and marked as untrusted data, the same way as webhook
values.

### Trigger templates

A trigger template is a saved trigger: a source, filters, and a prompt, with
placeholders such as `{{status}}` that you fill in when you use it. Each
template is a file in the project at `.t3/triggers/<name>.md`, so you can commit
it and share it with everyone who works in the repository.

Templates appear under **Trigger templates** below the task list. Pick a
project to see its templates. Operators can see and use templates. Only
administrators can create, edit, or delete them.

To use a template, choose **Use**. Fill in its values and choose **Create
task**. A value with a default starts filled in, and a value without one is
required. The task editor then opens with the template's schedule, filters,
prompt, and project. Review the task and save it. Changing a template later
doesn't change tasks made from it.
