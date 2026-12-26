---
name: devintern-workspace
description: Inspect or configure an existing DevIntern worker workspace, including repositories, teams, routing, recurring automations, estimations, Sentry and Datadog monitors, pipelines, auto-merge, budgets and usage limits, run-mode and PR policies, notifications, and dashboard access, and diagnose why the worker did or did not pick up or finish work. Use for ongoing workspace.toml changes, reloads, and worker-behavior questions. First-time installation, account connections, and worker activation belong to devintern-setup; task dispatch and DevIntern PM setup are separate workflows.
---

# Configure a DevIntern workspace

Workspace/worker mode is the recommended ongoing DevIntern setup, including for a single repository. The worker serves registered repositories from `~/.devintern/workspace.toml` by default. Honor an explicit `devintern worker --workspace /path/to/workspace.toml` selection and `DEVINTERN_WORKSPACE_DIR` when present; check command help before assuming setup subcommands accept the same flags.

For first-time installation, credentials, source-control/tracker authorization, or bringing a worker online, use `devintern-setup` when available. Otherwise send the user to the [quick start](https://devintern.com/docs/code/quick-start) and [relay guide](https://devintern.com/docs/code/relay). A repository/team entry does not establish account access. Use `devintern-delegate` when available for one-off task dispatch. This skill can configure the requested behavior without assuming either companion skill is installed.

## Inspect before editing

Read the existing TOML and identify the intended repository remotes, tracker sources, and requested behavior. Inspect credential variable names or presence without printing secret values. Preserve unrelated settings, comments, and existing repository names: names are routing identifiers as well as directory names.

The keys below and in `references/` are the source for this skill; the [workspace guide](https://devintern.com/docs/code/workspaces) is the user-facing reference. In the DevIntern source repository, read `docs/code/workspaces.md` and, for exact schema behavior, `packages/code/src/lib/workspace/config.ts` (field types are in `config-types.ts`). Installed skills must not assume that the source checkout is available.

## Read worker state

To see what the worker has done, read its state with the read-only `devintern worker` commands. Do not curl the dashboard or query `state/queue.db` with `sqlite3`. The commands need no dashboard port, running worker, or network, so they work inside a sandbox where `localhost:4400` is unreachable. With `--json`, each command prints exactly the body of the matching dashboard `GET /api/...` route.

- `devintern worker runs [--automation <id>] [--origin <o>] [--status <s>] [--task-key <k>] [--limit N] --json` lists runs. `runs show <id>` adds stages, retry eligibility, harness logs, and artifacts. `runs logs <id> [<name>]` and `runs artifacts <id> [<artifact-id>]` read transcripts and outputs.
- `devintern worker stats --window 7d|30d|90d|all`, `automations` (`nextDueAt`, `lastRun`), `prs`, `queue`, `status`, `overview`, and `logs --lines N --level warn` cover the other views.
- Pass `--workspace` for a nondefault workspace. A non-zero exit means the database is missing or unreadable, or the request was invalid. Report that error. Do not treat it as "no runs".
- If `devintern worker --help` does not list these commands, the installed CLI predates them. Say so and suggest upgrading `@getdevintern/code`. Do not fall back to writing to `state/queue.db`.
- `worker automations` reads the config file, so it lists automations and estimations but not the **Auto-merge** and **Conflicts** entries a running worker's dashboard adds.

To answer why a task was not picked up or why a run escalated, read [Diagnose worker behavior](references/troubleshooting.md).

When an automation prompt needs run history (a retro, an outcome watcher, a log triage), point it at these commands rather than at `http://localhost:4400`. Sandboxed agent runs usually cannot reach the host's localhost.

## Register additional repositories

Run this inside the checkout to register it with the existing workspace:

```bash
devintern worker add-repo
```

`add-repo` reads the origin remote, derives a unique filesystem-safe name, and detects the default branch. Re-adding the same repo is a no-op. It also imports `.devintern-code/.env`: absent keys are merged into the shared workspace `.env`, while conflicting values become repo-local `[repos.env]` entries. Inspect this effect when registering a repo; do not assume registration only changes the remote list. A committed `.devintern-code/settings.json` needs no changes: its tracker status names are copied into `[trackers]` (new keys only), and its `pipeline` block is not read.

For custom workspace locations, inspect the installed setup commands' help. If they do not support the selected location, edit that workspace directly using the documented schema rather than accidentally scaffolding or registering in the default workspace.

## Choose task sources and routing

- A single-source workspace polls `[defaults].tracker` with `[defaults].task_query`. Use the selected tracker's query language. Do not invent a broad query merely to satisfy setup validation.
- `[[teams]]` creates isolated tracker sources and replaces the separate defaults poller. Each team needs its own query or the defaults fallback. A team dedicated to one codebase can set `repo` to a registered name; it cannot also have team-scoped routing rules.
- A team spanning repositories omits `repo` and uses applicable `[[routing.rules]]`. Criteria within a rule combine with AND; list values match any member. Matching rules must agree on one repo. Unmatched or ambiguous tasks are skipped, rather than routed by first match. Rules for other teams do not apply.
- A one-repo workspace needs no routing rules. Explicitly targeted ad-hoc tasks also need none. Do not create tracker configuration solely to dispatch one ad-hoc task; verify the installed worker's startup requirements before promising that a source-free workspace can run.
- For recurring agent work, read [Configure recurring automations](references/automations.md). It covers turning a request into a bounded prompt, selecting the repository and schedule, choosing PR behavior, and verifying activation. Automations do not require tracker tickets or tracker credentials.

## Configure additional worker behavior

Read the relevant guide rather than enabling these as incidental setup:

- **Scheduled estimation:** `[[estimations]]` contains a query, explicit enabled state, stable ID, and exactly one cron/interval schedule. It has no `repo` key and uses `[defaults].tracker` with the shared env, unless it sets `team = "<team name>"`, which runs it against that `[[teams]]` entry's tracker and env (the team tracker must support estimation, and a team's fixed `repo` is ignored); it is separate from recurring implementation prompts. Estimation writes story points on Jira, Linear, Azure DevOps, and Asana (custom field), only comments on GitHub and GitLab, and is not supported on Trello or markdown; the worker refuses to start when `team` names a tracker that cannot estimate (user guide: [estimation](https://devintern.com/docs/code/story-points-estimation#scheduled-estimation-with-the-worker)).
- **Sentry and Datadog monitors:** `[[error_monitors]]` maps each source to its owning repo and optional team with its credential (the DevIntern Sentry integration or a source-specific token) and thresholds. For Sentry, use `devintern-setup` when available for the initial connection, or run `devintern worker connect sentry` (user guide: [Sentry](https://devintern.com/docs/code/sentry-integration)). It polls Sentry directly; with the integration, the relay also triggers a poll when an issue is created or reopened. Tuning keys per entry: `query`, `poll_interval` (seconds), `min_occurrences` (default 5), `max_per_tick` (default 3), `comment_on_action` (default `false`; comments on the Sentry issue), and `base_url` for self-hosted Sentry. Changes to `[[error_monitors]]` need a restart. With `provider = "datadog"`, a monitor polls Datadog Error Tracking for one `service` (required) on `site` (default `datadoghq.com`), using `DATADOG_ACCESS_TOKEN` with only the `error_tracking_read` scope from its `env_file`; add one with `devintern worker connect datadog`, and `devintern worker doctor` checks it (user guide: [Datadog](https://devintern.com/docs/code/datadog-integration)). Filter its environment with `query`, for example `env:production`; `min_occurrences` counts the last 7 days, and `comment_on_action`, `organization`, `project`, and `base_url` are rejected.
- **Tracker statuses:** `[trackers.<tracker>.projects.<key>]` sets `pr_status`, `in_progress_status`, `todo_status`, and `story_points_field` for one tracker project (Jira key, Linear team, `"owner/repo"`, and so on). Use the tracker's exact status names. Each task reads the section when it starts. See [tracker status settings](https://devintern.com/docs/code/advanced-settings#tracker-status-settings).
- **Pipelines:** use repo `pipeline_file`, workspace defaults `pipeline_file`, then the built-in pipeline in that precedence order. A `pipeline` block in a repository's `.devintern-code/settings.json` is not read. Definitions replace one another; step arrays are not merged. Relative workspace pipeline paths resolve against the workspace home. Validate referenced files using the [pipeline guide](https://devintern.com/docs/code/pipelines).
- **Model rules:** `[[model_routing.rules]]` choose a task's implementation model from the size and traits its feasibility check predicted. Each rule needs a unique `id` and exactly one of `model` or `split` (`split = { opus = 50, sonnet = 50 }`, whole-number weights). Optional matchers combine with AND: `size` (`small`, `medium`, `large`), `traits` (`ux`, `security`, `docs`, `tests`), `repos`. `harness` names the agent the models belong to (default: the first in `AGENT_HARNESS`). The first matching rule decides; a task's own model or harness wins. For a comparison, give the `verify` and `auto-review` steps a fixed `model`.
- **Operating policies:** task pickup windows, scheduled/disabled conflict resolution, and opt-in `ci_failure_fix` are independent controls. Pickup windows do not pause reviews, mentions, or recurring automations. Confirm with the user before changing a policy that starts agent runs or pushes commits (user guide: [worker](https://devintern.com/docs/code/worker)). Preserve existing concurrency unless its change is requested. For `mode = "automations_only"`, `manual_only` repos, `dependency_mode`, `[worker.schedule]`, conflict resolution, `ci_failure_fix`, and `sync_team_prs`, read [Run-mode and PR follow-up policies](references/run-policies.md).
- **Auto-merge:** before enabling or changing any `auto_merge*` key or `auto_merge_team_prs`, read [Configure auto-merge](references/auto-merge.md). It merges PRs without a human, so enable it only on request and with a conservative policy.
- **Budgets and agent limits:** for concurrency, daily caps, the open pull request limit, memory limits, the `AGENT_HARNESS` failover chain, usage-limit deferral, or a per-job `harness`/`model`/`effort`, read [Budgets, capacity, and agent limits](references/budgets-and-limits.md).
- **PR identity and dashboard access:** for `git_author_name`/`git_author_email`, `pr_labels`, `pr_attribution`, `dashboard_port`, and `[dashboard]` origins, read [PR identity and dashboard access](references/pr-identity-and-dashboard.md).
- **Notifications:** for desktop, Slack, or webhook delivery in `[notifications]`, read [Configure notifications](references/notifications.md).

## Keep environment scopes correct

The worker loads shared workspace `.env`, then repo `env_file`, then inline `[repos.env]` values. Relative repo `env_file` paths resolve against the workspace home. It does not automatically load the current checkout's `.devintern-code/.env` during workspace execution.

Teams layer their tracker credentials over shared workspace credentials using team `env_file` and inline `[teams.env]`. Task subprocesses retain repo settings and then receive the acquiring team's overrides, with `TASK_TRACKER` pinned to that team. Prefer owner-only secret files over adding token values to TOML; preserve `0600` on workspace secret files. Do not put credentials in summaries or committed examples.

## Apply and verify

Make the requested config change without starting new automation, changing concurrency, or enabling integrations unless that behavior is part of the user's request. Shared-host concurrency is opt-in through `[workspace.execution]` and `isolation = "best_effort_host"`; worktrees still share ports, processes, Docker, and caches.

Check TOML syntax and the relevant schema constraints before applying the change. After editing, run `devintern worker doctor` (add `--workspace` for a nondefault workspace) when `devintern worker --help` lists it; it is read-only, treat ❌ rows as blockers and report ⚠️ rows. Otherwise use an existing validation command if the installed CLI exposes one; do not invent `worker validate` or start the daemon merely to validate. For a source checkout, `parseWorkspaceConfig` provides schema validation without starting a worker. If no schema validator is available, state that validation covered syntax and documented constraints only.

For a running worker, distinguish:

- **Live changes:** repositories, routing, model rules, defaults/team queries, team `repo`, task args, pipeline references, automations, estimations, polling, retention, execution limits and daily caps, open pull request limits, conflict policy, auto-merge, PR labels and identity, notifications, and auto-update policy apply to subsequent work. Existing runs keep their original configuration.
- **Restart required:** shared tracker credentials and other shared `.env` values, `[defaults].tracker`, team identity/tracker/credentials, error-monitor configuration, `[worker.schedule]`, `[workspace].mode`, `[workspace].dashboard`/`dashboard_port`, and `[dashboard]` `allowed_origins`/`tailscale_autodetect` (`[dashboard.access]` applies live). A reload containing startup-only changes is rejected in full. `job_memory_max_percent` is accepted on reload but takes effect at the next start; the `memory_*_percent` keys need `devintern worker service install`.

A broken reload leaves the last valid configuration serving. A saved file alone is not proof of activation: inspect the worker's existing logs (`devintern worker logs`) for successful reload or explain the required restart. Restart a service only when covered by the request; do not launch a second daemon alongside one already running. User-level systemd or launchd service setup is described in the [worker guide](https://devintern.com/docs/code/worker-service).

Summarize the config path, changed behavior, validation performed, and whether the running worker accepted the change or needs a restart. Name unresolved credentials or source configuration without exposing values.
