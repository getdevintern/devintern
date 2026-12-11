# Configure recurring automations

Use `[[automations]]` in the selected `workspace.toml` for recurring prompt-based work. Each occurrence runs the normal task pipeline in the registered repository's persistent base worktree with shared workspace and repo environment layers. It does not create a tracker ticket or receive team-specific tracker credentials. An automation-only workspace can omit the task query and tracker credentials; the workspace schema still requires `[defaults].tracker` to name a supported tracker. Unattended execution needs worker automation access and a configured agent.

Read the [recurring automation guide](https://devintern.com/docs/code/automations) for product behavior and [How occurrences run](https://devintern.com/docs/code/automations#how-occurrences-run) for execution context. In a source checkout, use `docs/code/automations.md`, `docs/code/workspaces.md`, and `packages/code/src/lib/automation/config.ts`. Installed skills must work without that checkout.

## Start from a bundled pack when one fits

For common repository maintenance (CI fixes on the default branch, dependency security or freshness, flaky or slow tests, docs drift, recurring review feedback turned into agent instructions), check `devintern automations list` first. When a pack matches the request, install it with `devintern automations add <pack> --repo <name>` (`--id` for a second copy, `--disabled` for a paused draft), then edit the installed entry for the requested schedule, and its prompt file (`prompts/<id>.md` in the workspace home) for project-specific commands. See the [automation packs guide](https://devintern.com/docs/code/automation-packs). Write a prompt from scratch only when no pack fits.

## Translate the request into an entry

Identify the registered repository, desired outcome, cadence, output destination, and whether the result should open a PR. Infer these from the request and existing configuration where possible; ask only about choices that materially change behavior. A request to add an automation authorizes configuring that schedule, but does not by itself request an immediate trial run.

- Match the destination to an existing `[[repos]].name`. Set `repo` explicitly for clarity; it is required with multiple repositories, even for disabled entries. Repository names, not remote URLs or local checkout paths, belong in this field. Work that writes outside the repository still needs a repository execution context.
- Use a stable, unique `id`, starting with a letter or digit and containing only letters, digits, `.`, `_`, or `-`. Preserve the ID when editing an existing automation: schedule state and run history use it. Set boolean `enabled` explicitly. Use `false` when the user requests a draft or paused schedule; otherwise enable the requested recurring work.
- Set exactly one of `cron` or `interval`. Cron has five fields and uses the **worker host's timezone**, not the user's browser or chat timezone. Verify the worker host timezone before translating a wall-clock request. There is no per-automation timezone field; do not invent one or silently change the host timezone. Intervals are positive whole minutes, hours, or days such as `15m`, `6h`, or `1d`; `30s` and `1h30m` are unsupported. An interval is elapsed cadence, not a promise to run at a particular wall-clock time.
- Set `open_pr = true` when the requested repository changes should become a reviewable PR. It defaults to `false`: PR/review flags are stripped and `--no-git` is applied, so no branch, push, or PR is created. A prompt asking for a PR or inherited `--create-pr` cannot enable it. For reports or drafts written elsewhere, keep it false and specify the output destination. This setting controls git workflow, not whether the agent can edit files or call external services.
- A PR-opening run that commits nothing fails with `Implementation was not committed`, unless its agent reports `status=noop`. Set `allow_no_changes = true` (default `false`) only when the prompt explicitly allows "make no changes and report".
- Optional `harness`, `model`, and `effort` choose the agent for this entry. `model` alone keeps the `AGENT_HARNESS` failover chain; `harness` pins one agent and opts out of failover. `on_usage_limit` is `catch_up` (default: one rerun of the whole prompt after the limit resets) or `skip`; use `skip` for prompts that are not safe to repeat, such as ones that post messages. See [budgets and limits](budgets-and-limits.md#per-job-agent-selection). Set these only when the user asks for a specific agent or behavior.

Automations bypass `[worker.schedule]` task pickup windows. Encode requested hours in the automation's cron rather than changing quiet hours or assuming they constrain recurring work. Scheduled estimation queries belong in `[[estimations]]`; one-off implementation handoffs use `worker add`, not a recurring entry.

## Write the task prompt

Put the task description in a Markdown file in the workspace home's `prompts/` directory, next to `workspace.toml`, named after the automation ID (`prompts/<id>.md`), and point the entry at it with `prompt_file = "prompts/<id>.md"`. Relative paths start at the workspace home, not the repository; `~` is expanded. Set exactly one of `prompt_file` or inline `prompt`. Inline `prompt` still works and suits a one-line task; leave existing inline entries inline unless the user asks to move them. `prompt_file` needs DevIntern Code 2.36.0 or newer: check `devintern --version`, and use inline `prompt` on older versions. Do not create prompt files under `automations/`, which holds per-run copies that are safe to delete.

To change an existing prompt file when the `devintern` MCP tools `get_automation_prompt` and `propose_automation_prompt_change` are available (the dashboard assistant, which cannot write the workspace home), read it with the first and propose the full new text with the second; a person applies it. Name every automation in the returned `automationIds`, since the change affects all of them. Do not hand the user a file to copy over. The tools only cover existing files under `prompts/`.

The prompt is the task description. Include the necessary context, one bounded unit of work per occurrence, acceptance criteria, verification commands appropriate to the repository, and when to stop or make no changes. Prefer concrete recurring maintenance over broad instructions such as "improve the codebase."

Make repeat runs useful: check whether the work or output already exists, avoid duplicate changes, and state the outcome when nothing needs doing. For external output, use a destination available on the worker host and define whether to append, replace, or create a dated file. Do not assume a local path or file from the current chat exists on a remote worker. Check existing sandbox access if the output is outside the repository; do not broaden permissions as an incidental config edit. Include only external publishing or messaging actions covered by the user's request.

Keep PR policy in `open_pr`, rather than asking the prompt to override it. Do not change shared `[defaults].worker_task_args` to tune one automation: those flags also affect polled tasks and other PR-enabled automations. Store credentials in the existing environment layers, never in the prompt.

For example, replace the repository and test command with actual values:

```toml
[[automations]]
id = "dependency-health"
enabled = true
repo = "web-app"
cron = "0 9 * * 1"
open_pr = true
prompt_file = "prompts/dependency-health.md"
```

with `prompts/dependency-health.md` in the workspace home:

```markdown
Check for outdated dependencies and upgrade at most one within its current major version.
Check whether an existing open PR already covers the upgrade; skip it if so.
Run bun test. If verification fails, revert this run's upgrade and report the failure.
Do not change unrelated dependencies or production behavior.
Done means one verified upgrade with a summary, or an explanation that no eligible upgrade remains.
```

Write the prompt file before saving the entry that references it, and do not overwrite an existing prompt file another automation uses. For an inline `prompt`, use TOML multiline strings and escape their delimiters or backslashes correctly. Do not invent per-entry task flags or other undocumented fields.

## Validate and activate

Preserve unrelated TOML and existing automation entries. Validate syntax plus the entry's fields, unique ID, registered repo, schedule, and that its `prompt_file` exists and is not empty before saving to a running workspace. Disabled entries are still validated. In a source checkout, `parseWorkspaceConfig` validates the schema; also check repository selection with `resolveFleetAutomations` in `packages/code/src/lib/workspace/worker-reload.ts`, because the parser alone does not reject a missing repo in a multi-repo automation. Neither requires starting a daemon. With only an installed CLI, inspect help for a validator; do not invent `worker validate`. Report syntax/documented-constraint validation honestly if schema validation is unavailable. `devintern worker doctor` reports a missing or empty `prompt_file`; the parser does not read the file.

Automation edits live-reload for subsequent work. A prompt file is read when each occurrence starts, so prompt edits need no reload. Inspect existing worker logs for a successful reload and, when available, the dashboard's Automations table for the entry, schedule, repository, and PR setting. An invalid reload leaves the last valid configuration running. If the worker is stopped, the entry is configured but will not execute until it starts; do not launch a second daemon to validate. Follow the workspace skill's restart guidance when the change also involves startup-only settings.

Adding or changing a schedule sets its next due time; saving an entry does not immediately execute it. Unchanged schedules retain their interval anchor. Disabling or removing an entry stops future scheduling but lets an active occurrence finish. Missed occurrences coalesce to at most one run after startup; overlapping or repository-busy occurrences are skipped rather than replayed. Do not promise execution at an exact minute when the worker or repository is busy.

When the user requests an immediate trial, use the dashboard's **Automations → Run now** action if available. It uses the same repository, environment, PR policy, and overlap lease as scheduled work; it performs real work and may create a PR. Do not invent an automation CLI subcommand or use `worker run-now`, which drains task pickup rather than selecting an automation. Inspect the resulting run and artifacts before reporting success.

Report the config path, prompt file path, automation ID, repository, enabled state, cadence with host timezone, PR policy or output destination, validation performed, and evidence of reload or the remaining activation step. Distinguish a configured schedule from a successfully executed occurrence.
