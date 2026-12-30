---
title: "Worker Daemon"
sidebarLabel: "Worker"
description: "Use when running DevIntern as a long-running worker that picks up tracker tasks, handles PR reviews and CI failures, and runs as a service."
section: "Automation"
order: 2
dateModified: 2026-12-28
---

# Worker Daemon

`devintern worker` runs DevIntern as a long-running daemon on your own machine. It picks up work for every repository in your [workspace](./workspaces.md) and runs it locally. Your code, credentials, and agent runs stay on your machine.

To run it on a VPS or cloud VM, see [Run DevIntern on a Cloud VM](./cloud-vm.md).

## What the worker handles

- **Tracker tasks** that match your ready-tasks query ([polling mode](#polling-mode)).
- **Recurring automations**: prompts run on a schedule. See [Recurring Automations](./automations.md).
- **Follow-up on pull requests**: review feedback, merge conflicts, CI failures, auto-merge, and `@mentions`. See [PR Follow-up](./pr-follow-up.md).
- **Scheduled story-point estimation**. See [Story Points Estimation](./story-points-estimation.md#scheduled-estimation-with-the-worker).
- **Production errors** from Sentry or Datadog. See [Sentry Auto-fixes](./sentry-integration.md) and [Datadog Auto-fixes](./datadog-integration.md).
- **Ad-hoc tasks** you enqueue with `devintern worker add`. See [Delegate Tasks to the Worker](./delegation.md). Withdraw a pending one or stop a running one with `devintern worker cancel <taskKey>` (see [Adjust and Inspect Delegated Tasks](./delegation-control.md#cancel-a-running-task)).

When something does not get picked up, see [Worker Troubleshooting](./worker-troubleshooting.md).

## Quick start

```bash
devintern worker init
```

`worker init` first checks this host: the agent CLI (the same check as `worker doctor`), git, and whether a background service can be installed. A missing agent CLI or git is reported before the first question, with the install command, and you can continue anyway or stop. A signed-out agent CLI is reported there too, and you can sign it in from another terminal and check again. It then reuses the tracker settings `devintern init` saved for this repository (`~/.devintern/env/<repo>.env`, copied into the workspace `.env`) or asks for them, writes a one-repo workspace, and validates the ready-tasks query. At the query step, press Enter to pick up open tickets labeled `devintern` (the same [default query](./worker-setup.md) as non-interactive setup), or type your own; on GitHub and GitLab it asks before creating a missing `devintern` label. If your query names a label the repository does not have (`label:redy` instead of `label:ready`), it asks whether to fix the query, create the label, or continue. If the query cannot run because the token is rejected or cannot see the repository, choose `b` to go back to the tracker step and correct the token or `GITHUB_REPO` (the saved values are the Enter defaults; when other repositories or teams share the workspace `.env`, it says so and asks before replacing a value), or `k` to keep the query and fix the workspace `.env` later. A repository `devintern init` registered as manual-only becomes a worker repository. A new workspace gets the recommended worker settings without a question: no CI repair, automatic conflict resolution, task pickup at any hour, and no Sentry project. A workspace with its own settings keeps them. Change them in `workspace.toml`, or run `devintern worker init --customize` to choose task pickup hours, conflict handling, CI repair, and a Sentry project one by one. Then one step, "Sign in with GitHub to start your 14-day Worker Pilot (also connects instant events)", goes straight to the sign-in address (it opens your browser on a desktop): it signs you in for the [14-day free Worker Pilot](#worker-pilot-and-licenses) (no card required), pairs your repositories with the [relay](./relay.md), and, for a GitHub repository without the DevIntern AI App, opens the App install page and waits for the installation. The sign-in is left out when you are already signed in or have a `LICENSE_KEY`. Press Enter during the browser sign-in or the App wait to skip it; `devintern worker login github` signs in and pairs later (`devintern worker login <method>` for Google, X or email), and `devintern worker connect github --status` finishes an App approval you gave after skipping. Ctrl+C stops setup and keeps your answers for the next run. Last, it offers to install the worker as a service. `--no-relay` leaves relay pairing out (polling only); `--no-service` skips the service step. Tokens you paste are not shown on screen. Re-running it keeps your answers as defaults (press Enter to keep the current query), and it finishes a setup an earlier run stopped partway. It ends with the same checks as [`worker doctor`](#checking-readiness-worker-doctor) and tells you whether the worker is ready, or lists what is left in the order to run it (sign in, connect GitHub, start the worker). While steps are left for you, it only counts the checks that passed and shows failures and warnings in full; `worker doctor` lists every check. Like the non-interactive mode it exits 0 when ready, 2 when only signing in is left, and 1 when a check fails. The repository prompt defaults to your `origin` remote. When the checkout is on the remote's default branch, the wizard records that branch as the repository's `default_branch`, or keeps an earlier saved answer that still exists on `origin`. When it is on another branch that exists on `origin`, it asks whether task worktrees and their pull requests should use the checkout's branch or the remote default, offering the saved answer on a re-run. A checkout branch that is not on `origin` is never offered or saved; a saved branch that is no longer on `origin` is replaced, and without a recorded `origin/HEAD` the key stays unset so the worker follows the remote default. Worker task runs receive this branch as `--pr-target-branch` unless `[defaults].worker_task_args` already names one. For Markdown tasks, a relative folder such as `./tasks` is saved as an absolute path, resolved from where you run the wizard. Without a terminal (coding agents, scripts, SSH), use [non-interactive setup](#non-interactive-setup).

For GitHub, the central [DevIntern AI App](https://github.com/apps/devintern-ai/installations/new) delivers events; the sign-in step installs it on the workspace repositories. Its private key stays with DevIntern. Events reach your worker as reference-only envelopes, and your [GitHub sign-in or local `GITHUB_TOKEN`](./configuration.md#github-authentication) does the API work. After adding repositories, run `devintern worker connect` to pair them. Without the relay, polling still works; `@mention` handling then needs a [customer-owned GitHub App](./configuration.md#advanced-customer-owned-github-app).

## Non-interactive setup

Coding agents, provisioning scripts, and SSH sessions without a terminal can set up the worker with flags instead of prompts, and sign in to the Worker Pilot without a browser on the host. See [Worker Setup Without a Terminal](./worker-setup.md).

## Starting the worker

```bash
devintern worker                 # uses ~/.devintern/workspace.toml
devintern webhook serve          # advanced: repo-local GitHub webhook listener
```

To keep it running in the background, see [Running the Worker as a Service](./worker-service.md).

## Checking readiness (`worker doctor`)

An idle healthy worker and an idle misconfigured one look the same. Run the doctor before starting, and after changing config, tokens, or trackers:

```bash
devintern worker doctor [--workspace <path>] [--offline] [--json] [--test-notifications]
```

It checks that `workspace.toml` parses, that there is something to acquire, tracker credentials per team, a dry run of each `task_query` (with match counts), access to each repository, whether the GitHub credential can read CI status when `auto_merge` or `ci_failure_fix` is on (see [token permissions](./configuration.md#github-authentication)), the git commit identity (a warning when only the generic `DevIntern` identity is left; see [Commit identity](./configuration.md#commit-identity)), your automation license, the agent harness and sandbox, the [relay](./relay.md#troubleshooting) pairing (a warning when a pairing is pending or a repository is not covered), whether the relay has a route for each connected integration, and whether the dashboard port is free. Every failing row includes a fix hint. It exits 0 when ready and 1 when a check fails. When the only thing left is signing in, the license row shows 👉 `Not started: sign in to begin your 14-day free Worker Pilot, no card required` and it exits 2. An active Pilot shows its end date. When the worker opens pull requests in a GitHub repository that has no PR credential (`GITHUB_TOKEN`, GitHub sign-in, or custom GitHub App), its 👉 `Repository access` row says branches push but pull requests cannot be opened; setup is `action_required` (exit 2) until you run `devintern worker connect github` (when the relay offers sign-in) or add a token with setup `--env-file`. A worker that never opens pull requests needs no PR credential. `--offline` skips network checks. `--test-notifications` sends one test message through each [notification channel](notifications.md). `--json` prints one document (`schema` `devintern.worker-doctor`, `version` 1) with `result` (`success`, `action_required`, or `failure`, exit codes 0, 2, and 1 as above), `code` on a failure, `checks` in the same shape as `worker init --json`, and `nextSteps` in the [same shape](./worker-setup.md). `setup` says where setup stands, with a one-line `summary`: `complete` (every check passed and a worker is running; setup is done), `ready` (start the worker: the `service` step, or `run-foreground` (`devintern worker`) on a host with no background service such as a container; when the doctor cannot see the worker, for example from a sandbox, the `Worker` row warns and the `check-worker` step runs `devintern worker status` on the host instead), `action_required`, or `not_ready`. The text output ends with the same signal, for example `Setup: complete — every check passed and the worker is running (pid 4242).` With `DEVINTERN_SKIP_LICENSE_CHECK=1` (non-release builds only), the license row says the check was skipped. An agent CLI that is installed but signed out shows 👉 on the `Agent harness` row: `setup` is `action_required` (exit 2), and the `sign-in-agent` step says how to sign in as the user the worker runs as. An API key or token in the worker environment (for Claude Code, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`) counts as signed in. The row only warns when another agent in `AGENT_HARNESS` can take over, or when the doctor runs in a sandbox that may hide the login. The doctor never edits config or starts the worker. It is safe to run while the worker is up: it reports the running worker, and its dashboard on the port is not flagged as a conflict.

After the checks, a **What this worker will do** section shows what the worker acts on, read from `workspace.toml` and the environment without network calls or printing secrets. `--json` has the same data under `plan`.

| Line    | Shows                                                                                                                                                                                                                                                                                                                                                                                                |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mode    | Only with `[workspace].mode = "automations_only"`: the mode, then each handler it turns off as `off (automations-only mode)`; see [Automations-only mode](./workspaces.md#automations-only-mode)                                                                                                                                                                                                     |
| Tracker | Each tracker query it polls, per team                                                                                                                                                                                                                                                                                                                                                                |
| Also    | Automations (and how many have `open_pr = true`), Sentry and Datadog monitors, ad-hoc tasks, and the flags tasks run with (`worker_task_args`)                                                                                                                                                                                                                                                                   |
| Repo    | Whether it opens PRs (`--create-pr` in `worker_task_args`, or an automation with `open_pr = true`) and handles review feedback, @mentions, CI fixes (`ci_failure_fix`), conflicts (`conflict_resolution`), and auto-merge (`auto_merge`), with the reason when off. On GitHub all of these need a GitHub sign-in or `GITHUB_TOKEN` (a custom GitHub App also works without the relay); GitLab needs a code-host token and has no @mentions or auto-merge |
| Agent   | The `AGENT_HARNESS` chain and the account each agent uses when it can tell: Codex ChatGPT login or API key (`~/.codex/auth.json`, `OPENAI_API_KEY`, `CODEX_API_KEY`); Claude Code subscription login, `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY` (use `claude setup-token` for a worker; see [Credentials for unattended workers](./agent-harness.md#credentials-for-unattended-workers)). Otherwise `unknown`                                                                                                                                                    |
| Limits  | `max_concurrency`, `max_concurrency_per_repo`, the service memory budget and per-job cap (Linux), `AGENT_HARNESS_TIMEOUT_MINUTES`, `DEVINTERN_AGENT_START_MAX_ATTEMPTS`, quiet hours (`[worker.schedule]`), daily caps (`max_runs_per_day`, `max_agent_minutes_per_day`), the open pull request limit (`max_open_prs`) when set, and that agent usage limits are detected and waited out                                                                                                                                 |

Turning PR creation off does not turn off @mentions: with `GITHUB_TOKEN` set, the worker still answers @mentions from users with push access on any pull request. A worker without GitHub credentials shows `no review, @mention, CI, conflict or auto-merge handling: no GITHUB_TOKEN` for each GitHub repository.

## Polling mode

With `[defaults].task_query` set, the worker polls your tracker every `poll_interval` seconds (default 60) and runs every task that matches. The query uses your tracker's normal query language, so "ready" means whatever the query says. A task is picked up once per change: it re-enters only after it is updated again. Polling state survives restarts.

Polling works with all trackers. Some need one extra setting:

| Tracker        | Required for polling                         |
| -------------- | -------------------------------------------- |
| Trello         | `TRELLO_DEFAULT_BOARD_ID`                    |
| Asana          | `ASANA_DEFAULT_PROJECT_GID`                  |
| GitLab Issues  | `GITLAB_TOKEN` and `GITLAB_PROJECT`          |
| Markdown files | `MARKDOWN_TASKS_DIR` and `tracker = "markdown"` |

A folder of markdown tasks is the quickest way to try the worker without a tracker account. With several boards or tracker accounts, use [teams](./workspaces.md#multiple-teams-and-tracker-boards).

Each task runs through the normal pipeline with `[defaults].worker_task_args` (default `--create-pr`). After a PR is created the ticket is recorded as actioned and is not re-implemented until it changes; see [Tickets already actioned after a PR](./worker-troubleshooting.md#tickets-already-actioned-after-a-pr).

### Ticket dependencies

The worker picks up polled tickets in dependency order. Trackers with their own "blocked by" links need nothing turned on; Trello and markdown tasks list their blockers on a `Depends on:` line in the description:

| Tracker        | Blockers it reads                                                                                                              | Blocker counts as done                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Jira           | "Blocks" issue links where the ticket "is blocked by" another issue                                                            | "Done" status category                          |
| Linear         | "Blocked by" relations                                                                                                         | Completed or canceled                           |
| GitHub Issues  | Issue dependencies ("Blocked by"). If the repository or account does not have them, tickets run as before                     | Closed                                          |
| GitLab Issues  | "Is blocked by" linked items. These need GitLab Premium or Ultimate; on Free, tickets run as before                           | Closed                                          |
| Azure DevOps   | Predecessor links                                                                                                              | A state in the Completed or Removed category    |
| Asana          | Task dependencies ("Blocked by"). If the workspace plan does not have them, tasks run as before                               | Marked complete                                 |
| Trello         | `Depends on:` line in the card description, listing card links or short links (`Depends on: https://trello.com/c/Ab12Cd34`) | Archived, or in a list named Done, Complete(d), Closed, or Cancel(l)ed |
| Markdown files | `Depends on:` line in the task body, listing task keys (file names without `.md`, such as `Depends on: api-schema, task-12`)  | `status:` is done, complete(d), closed, or cancel(l)ed |

On Trello and markdown, separate keys with commas or spaces. Text after a dash or parenthesis is ignored, and words that are not shaped like a key are skipped: a Trello short link needs a digit (write a short link without one as a card URL), and a markdown key needs a hyphen or digit. A Trello key that matches no card keeps the ticket waiting with `not found` as the reason, and the worker logs a warning. On markdown, a word with no task file is ignored unless it looks like a ticket key (`local-add-login`, `task-12`), which waits as `not found`.

A blocked ticket is held back without being started, transitioned, or commented on. The worker checks it again on the next poll, then less often while it keeps waiting (up to every 15 minutes). Editing the ticket triggers a check right away:

- **A blocker the worker implemented** follows the same rules as [dependent ad-hoc tasks](./delegation-dependencies.md#modes-merged-and-stacked). When `dependency_mode` is not set, tickets in GitHub repos are stacked and tickets in other repos (GitLab, Bitbucket) wait for the merge. In `merged` mode the ticket waits until the blocker's PR merges. In `stacked` mode it starts on the blocker's branch once the blocker's run succeeded, and its PR targets that branch.
- **A blocker the worker never handled** counts only once the tracker marks it done (see the table above).
- **A blocker whose run failed, or whose PR was closed without merging,** keeps the ticket blocked. Marking the blocker done in the tracker, or re-running it, releases the ticket.

GitHub and GitLab issue numbers and markdown keys belong to one team's repository, project, or tasks folder, so only that team's runs count as the worker having handled the blocker.

Set the mode with `[defaults].dependency_mode`, or per team with `dependency_mode` in a [`[[teams]]`](./workspaces.md#multiple-teams-and-tracker-boards) entry. A blocker can only be stacked on within the same repository; a blocker in another repo is waited on until its PR merges.

`devintern worker queue` and the dashboard's Queued list show each held-back ticket with its reason, for example `waiting: PROJ-12 not done (In Progress)` or `waiting: PROJ-12 PR #7 not merged`.

A dashboard retry follows the same rules. A stacked ticket is retried on its blocker's branch. Retrying a ticket that is still held back does not start it: the retry is marked failed with the reason, and the worker starts the ticket once its blockers are satisfied.

## Agent failover and sandboxing

Set `AGENT_HARNESS=codex,grok` (priority first) in the workspace `.env` so the worker keeps going when one agent hits a usage limit. Failover covers every worker job except schedules that pin their own `harness` ([details](./automations.md#choosing-the-agent-per-schedule)) and repositories or teams with [their own `AGENT_HARNESS`](./agent-harness.md#per-repository-harness). When every harness is limited, task pickup pauses, due automations [wait and catch up after the reset](./automations.md#choosing-the-agent-per-schedule) by default, and estimations skip that occurrence. See [Failover across multiple harnesses](./agent-harness.md#failover-across-multiple-harnesses).

Unattended runs are where sandboxing matters most. Set `AGENT_SANDBOX=auto` in the workspace `.env`; see [Sandboxing the Agent](./sandboxing.md).

## Working windows (quiet hours)

Limit new-task pickup to certain hours with `[worker.schedule]`:

```toml
[worker.schedule]
active = ["22:00-06:00"]   # pickup allowed only inside these daily windows
blocked = []               # subtracted from active windows; wins on overlap
timezone = ""              # IANA name; blank = machine local time
catch_up_missed = true     # one catch-up drain if a whole window was missed
```

Windows may cross midnight, and several windows combine. Only new-task pickup pauses. Reviews, mentions, automations, and relay events keep running, and a task already started finishes after its window closes. `devintern worker run-now` forces one drain right away. Timezone, DST, and status details are in [Working windows](./automated-task-processing.md#working-windows-quiet-hours).

## Notifications

The worker records notification rows in `queue.db` for work that needs attention — a task escalated, retries ran out, an automation broke, a source stopped being readable — and for changes outside itself: PRs it opened or auto-merged, and delegated work with its child progress. Emits for the same event fold into one row, and a later success resolves the row it belongs to.

Notifications are pruned after 30 days by default. A startup sweep and an hourly sweep delete resolved rows past the window, plus the informational rows that are never resolved (PRs opened or auto-merged and delegated-work rollups) once they age out, so a long-lived workspace's database stays bounded. Open rows that still need a human are kept until they are resolved. Set `WORKER_NOTIFICATION_RETENTION_DAYS` to change the window; `0` deletes aged-out rows at the next sweep.

## Options

The daemon takes few flags. Durable settings live in [`workspace.toml`](./workspaces.md#the-workspace-file).

| Option               | Description                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `--workspace <path>` | Use this `workspace.toml` (default `~/.devintern/workspace.toml`, or `DEVINTERN_WORKSPACE_DIR`) |
| `-v, --verbose`      | Verbose logging                                                                                |
| `--no-update`        | Skip the self-update check for this run                                                        |

The worker serves the [dashboard](./dashboard.md) on `http://localhost:4400`. Set `[workspace].dashboard = false` to disable it or `[workspace].dashboard_port` to move it. `devintern dashboard` also works while the worker is stopped. If another process holds the port when the worker starts, the worker keeps running and retries in the background until the port is free; the warning names the process holding it when it can be determined. Stop that process or set `dashboard_port` to use the port elsewhere.

## Running as a service

`devintern worker service install` runs the worker in the background (systemd on Linux, launchd on macOS). Restarting without interrupting jobs, memory limits, and auto-updates are in [Running the Worker as a Service](./worker-service.md).

## Worker Pilot and licenses

The **Worker Pilot** gives a signed-in user 14 days of unattended use with no task-count limit and no card required. The 14 days start when the worker first starts with a valid workspace, not when you sign in. Run `devintern worker login github` (or `google`, `x`, `email`), then `devintern worker`. On a host without a terminal, see [Signing in without a terminal](./worker-setup.md#signing-in-without-a-terminal). `worker doctor` shows the Pilot's end date.

The worker tells you through [notifications](notifications.md) when a running Pilot has 72 hours or less left, with the PRs merged and agent time of the last 14 days, and when it stops taking new work because access was lost. Both show in the dashboard Inbox under **Needs you**.

When nobody is signed in, the worker refuses to start with `Sign in to start your free 14-day Worker Pilot: devintern worker login`. `worker doctor` and `worker service status` show the same text. Run that command: it asks how to sign in and opens your browser.

After the pilot, the worker needs an automation license (Solo, Team, or Business), unless it runs on [Free for public repositories](#free-for-public-repositories). Supporter licenses bought before December 17, 2026 keep working as Solo licenses. Set it as `LICENSE_KEY` in the workspace `.env`; a license key does not need a login. If access expires while running, in-flight work finishes and new pickup pauses until a license is added. Interactive CLI use stays free.

### Free for public repositories

The worker and [`devintern webhook serve`](./github-integration.md) run on public repositories without a paid license, whoever owns them. Sign in with `devintern worker login`; no `LICENSE_KEY` is involved. For the worker, the free tier applies once your account has no license and the Worker Pilot is over; while a Pilot is available or active, it covers every repository the worker serves.

**Public** means anyone can read the repository without signing in. GitLab `internal` projects are private. A repository whose visibility cannot be checked counts as private.

In a mixed workspace the public repositories run and the rest are held:

| Held until you add a Solo or Team license                                        | Why                           |
| -------------------------------------------------------------------------------- | ----------------------------- |
| Private and internal repositories                                                | Not public                    |
| Repositories whose visibility cannot be checked                                  | Not confirmed public          |
| [Estimations](./story-points-estimation.md#scheduled-estimation-with-the-worker) | They run without a repository |
| Automations without `repo` in a multi-repository workspace                       | No repository to confirm      |

`worker doctor` and `worker init` list each repository as covered or needing a paid plan, with the reason. Held repositories show a `needs a Solo or Team license` notification, and `worker add` refuses tasks for them. Scheduled work stays due and runs once it is allowed.

Visibility is rechecked every 5 minutes, so a repository that becomes private is held from then on.

**The direct webhook listener.** `devintern webhook serve` is free on public repositories after sign-in; the Worker Pilot does not cover it, so a private repository needs a Solo or Team license. It serves the repository of the checkout it runs in (`origin`):

- On a repository that is not confirmed public, it exits and says why.
- If the repository stops being public while it runs, it still accepts deliveries but does no work, and logs the reason once. Those deliveries are not replayed later.
- If the visibility check itself fails while it runs (rate limit, network or server error), it does no work but keeps the delivery. Redeliver it from the code host, or restart the listener, to run it.
- Events from other repositories, such as others your GitHub App is installed on, are ignored.

On this tier:

- PR and MR bodies always carry the DevIntern footer: `pr_attribution = false` and `PR_ATTRIBUTION=false` are ignored.
- The [relay](./relay.md#availability) is included for public GitHub repositories. GitLab projects use polling.

#### My repository is public but the worker says it needs a plan

| Cause                                     | Fix                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------- |
| The visibility lookup failed              | Check the network and the worker log; it is retried every 5 minutes               |
| The token cannot read the repository      | Fix the repository's code host credential, then run `devintern worker doctor`     |
| The GitLab project is `internal`          | It counts as private; make it public or add a license                             |
| The repository has no supported remote    | Point `remote` at the repository on GitHub, GitLab, or Bitbucket                  |
