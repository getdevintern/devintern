---
title: "Delegate Tasks to the Worker"
sidebarLabel: "Delegate Tasks"
description: "Use when a coding agent or script should hand agreed implementation work to a running DevIntern worker with `devintern worker add`, without creating a tracker ticket."
section: "Automation"
order: 1.5
dateModified: 2026-12-03
tags: ["worker", "delegation", "worker-add", "agents", "automation", "ssh", "remote"]
---

# Delegate Tasks to the Worker

Delegation hands a piece of agreed implementation work to a DevIntern worker that is already running on your machine. `devintern worker add` enqueues a one-off task against one registered workspace repository. The worker picks it up on its next poll and runs it through the full pipeline (checkout in a separate worktree, agent, PR, retries), just like a tracker ticket. The calling agent does not need to stay in the loop unless it chooses to wait.

To delegate by hand without a terminal, use **New task** in the [dashboard](dashboard.md#delegate-a-task). It takes the same repository, title, and Markdown description, applies the same validation and idempotency rules, and returns the same task key and status.

Coding agents can install the [devintern-delegate skill](agent-skills.md), which follows the steps on this page: repository selection, self-contained briefs, idempotent submission, and bounded waiting for results. For the whole workflow from a Claude Code, Codex, or Cursor session, see [Hand Work Off from Your Coding Agent](agent-handoff.md). For work that splits into several dependent tasks, see [Orchestrator](orchestrator.md).

## Before you delegate

- **A workspace with the repository registered.** The target repository must be a `[[repos]]` entry in the workspace (default `~/.devintern/workspace.toml`, or the path given by `--workspace` or `DEVINTERN_WORKSPACE_DIR`). Register a checkout with `devintern worker add-repo`; see [Workspaces](workspaces.md).
- **A worker with automation access.** The worker must run with the no-card Worker Pilot or a paid automation license, or on a public repository under [Free for public repositories](worker.md#free-for-public-repositories). A task enqueued while no worker is running stays queued until one starts.
- **A CLI that supports the command.** Check `devintern worker add --help`. Older installations do not have `worker add`, or may lack some flags used below.

Missing workspace configuration, credentials, or automation access are setup issues. Fix them through [setup](quick-start.md) rather than changing worker policy to make enqueueing succeed.

## Pick the right `--repo`

`--repo` takes the registered `[[repos]]` name, not a directory name. Read the workspace's `[[repos]]` entries, find the one whose remote matches the repository you mean, and pass its `name`. A checkout's basename often differs from the registered name, so do not guess from the current directory. `--repo` may be omitted only in a one-repo workspace; with several repos, omitting it or passing an unknown name fails and lists the valid names.

## Write a self-contained brief

The worker does not inherit your chat, your uncommitted edits, or local-only files. The task body is all the agent will see, so include:

- the desired behavior and why it is needed;
- relevant files, symbols, and committed paths;
- acceptance criteria and scope boundaries (what not to touch);
- useful verification commands;
- accessible issue or PR URLs and revisions when they matter;
- any local findings the worker needs, copied into the brief itself.

Each task works on its own `feature/local-<slug>` branch and opens its own PR; it cannot add commits to an existing PR or someone else's branch (only `--resume` and the worker's own review, CI-fix, and conflict runs continue a task's earlier PR). To have the task branch from an existing remote branch and open its PR into it, put `Target branch: <branch>` on its own line in the body ([Target branch from the task](./usage.md#target-branch-from-the-task)); it overrides [stacking](./delegation-dependencies.md#modes-merged-and-stacked).

Never include credentials. The body is limited to 20,000 characters. Prefer writing the brief to a unique temporary file and passing it with `--body-file` over interpolating a long prompt into a shell command; remove the file after `worker add` returns.

## When not to delegate

- The work was not agreed by the user, or goes beyond what they asked for.
- The change overlaps or depends on another pending task. Coordinate the order first; prefer independent tasks that can be reviewed separately.
- You are a worker agent already running an assigned task. Do not delegate your own implementation back into the worker unless you were explicitly asked to orchestrate further work.
- You need a tracker ticket. Creating tickets is a different workflow (`devpm`).
- The worker cannot run it: the CLI lacks `worker add`, or setup is incomplete. Report the blocker instead of silently switching to a foreground run.

## Dispatch

Not every task comes from a tracker. `devintern worker add` enqueues a one-off
task against a specific workspace repo, so dependency bumps, post-deploy fixes,
generated docs, and CI/cron/agent follow-ups run through the full pipeline
(checkout, agent, PR, retries) without polluting a tracker or driving the CLI by
hand:

```bash
devintern worker add --repo backend --title "Bump the lockfile"
devintern worker add --repo backend --title "Fix flaky checkout test" \
  --body-file - < context.md
devintern worker add --repo web --title "Regenerate API docs" \
  --idempotency-key nightly-docs --json
devintern worker add --resume local-fix-flaky-checkout-test
```

A typical agent handoff writes the brief to a file first:

```bash
devintern worker add --repo backend \
  --title 'Fix checkout retry handling' \
  --body-file "${TMPDIR:-/tmp}/devintern-task-UNIQUE.md" \
  --idempotency-key checkout-retry-followup --json
```

The task is materialized as a local markdown prompt in `~/.devintern/injected/`
and a durable row in the central DB, then picked up by the running worker on its
next poll. No `[[routing.rules]]` entry is needed because the row names its repo
explicitly. Tasks are attributed to the `local:add` source in worker logs, run
records, and the [dashboard](dashboard.md), and start on a `feature/local-<slug>` branch (the
`local-` prefix cannot collide with a tracker key).

## Adjust after dispatch

A dispatched task is a durable row. Correct it, stop it, inspect it, or clear a
false usage-limit window without cancelling and re-queueing:

```bash
devintern worker task update local-fix-checkout-retry --after local-bump-lockfile --json
devintern worker cancel local-fix-checkout-retry --reason "wrong approach" --json
devintern worker task show local-fix-checkout-retry --json
devintern worker harness clear-limit claude-code --json
```

| Action | Command | Main options |
| --- | --- | --- |
| Edit a pending task | `worker task update <key>` | `--title`, `--body-file`, `--after`, `--remove-after`, `--clear-after`, `--stack`/`--wait-merge`, `--harness`, `--model`, `--effort` |
| Cancel pending or running | `worker cancel <key>` | `--reason`, `--timeout`, `--no-wait` |
| Read the full task | `worker task show <key>` | Full `body`, `edits`, `dependsOn`, `agent`, `runs`, `resumable`, and `result` once settled |
| Wait for several tasks | `worker wait <key>...` | `--any`, `--all`, `--timeout`; see [Waiting on several tasks](./delegation-runs.md#waiting-on-several-tasks-worker-wait) |
| Clear a recorded limit | `worker harness clear-limit <harness>` | `--until <iso>` to set a window instead |

All accept `--json`. See [Adjust and Inspect Delegated Tasks](./delegation-control.md) for outcomes, timeouts, and dashboard actions.

## Options

| Option                     | Description                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `--repo <name>`            | `[[repos]]` name to target (default: the only repo, else required)                                                              |
| `--team <name>`            | Run with this `[[teams]]` entry's credentials (default: the team fixed to the repo, if exactly one; required when several are)   |
| `--title <text>`           | Task title (required unless `--resume`)                                                                                         |
| `--body <text>`            | Task description                                                                                                                |
| `--body-file <path>`       | Read the description from a file (`-` reads stdin)                                                                              |
| `--idempotency-key <key>`  | Dedupe key; while a task with the key is pending/running a retry reuses it, and once it settles the key starts a new occurrence |
| `--after <taskKey>`        | Start only after this ad-hoc task (any repo in the workspace) finishes; repeatable. See [Dependent tasks](./delegation-dependencies.md) |
| `--stack`                  | Dependency mode `stacked`: start on an unmerged dependency's branch once it succeeded (overrides `[defaults].dependency_mode`) |
| `--wait-merge`             | Dependency mode `merged`: wait until every dependency's PR merged (overrides `[defaults].dependency_mode`)                      |
| `--parent-run <runId>`     | Record the run that delegated this task (default: `DEVINTERN_RUN_ID`; see [Run lineage](#run-lineage)) |
| `--suggestion <id>`        | Mark this open `task` [suggestion](./automations.md#suggestions-from-automation-runs) delegated to the new task (ids: `devintern worker suggestions`). The suggestion's run is the parent run unless one is set |
| `--no-notify-thread`       | Do not report the result back to the T3 Code thread that delegated this task; see [T3 Code](agent-handoff.md#t3-code) |
| `--resume <taskKey>`       | Re-queue a settled or running-cancelled ad-hoc task under its existing key; it continues the prior branch unless that branch is gone or its PR was merged or closed |
| `--message <text>`         | With `--resume`: your reply to the agent. See [Answer a blocked task](./delegation-runs.md#resuming-and-interrupted-tasks---resume) |
| `--wait`                   | Block until the run finishes; exit `0` on success, `1` on failure, `3` if the task was [cancelled](#cancel-a-pending-task) first |
| `--wait-timeout <seconds>` | Give up waiting after this long (default 21600 = 6h; `0` waits without a limit)                                                 |
| `--json`                   | Emit a single `{ id, taskKey, repo, status, deduplicated }` object on stdout (failed `--wait` runs add an `error` field; see [JSON output](#json-output) for `harnessPausedUntil` and the dependency fields) |
| `--workspace <path>`       | Use this `workspace.toml` (default `~/.devintern/workspace.toml`, or `DEVINTERN_WORKSPACE_DIR`)                                 |

The task runs with the repository's credentials, plus the `env_file` and `[teams.env]` of the team fixed to that repo (`repo = "<name>"`) or the team named with `--team`. The task stays a local task: only credentials come from the team, not its tracker. See [Environment](workspaces.md#environment).

Validation happens before anything is written. An empty title, a body over
20,000 characters, a missing `--body-file`, and passing both `--body` and
`--body-file` are rejected. `--resume` takes no title, body, repo, or
idempotency key: the existing row already holds them, and an unknown task key
fails without writing anything.

## JSON output

With `--json`, stdout carries exactly one JSON object; every human/status line
(license notices, "Enqueued…", the `--wait` progress line) goes to stderr, so
`devintern worker add … --json | jq .` parses cleanly. `--wait --json` still
emits a single object: the settled state, with `error` carrying the task's
failure reason when it failed, or a `status: "failed"` object with an `error` on
a timeout/worker-stop/inconclusive wait, not an interim pending object plus a
final one. Successful results have no `error`. A task cancelled while you wait
reports `status: "cancelled"` with a `message` (and no `error`). Without `--json`, diagnostics and
the result line print to stdout as usual.

A failed command adds a stable `errorCode` and runnable `nextSteps` to that object; see [Delegation Errors and Exit Codes](./delegation-errors.md).


A task with dependencies also carries `dependsOn` (the stored keys) and
`dependencyMode` (`merged` or `stacked`, after `--stack` / `--wait-merge` and
`[defaults].dependency_mode` are applied). While it is pending and not yet
claimable, `dependencyState` (`waiting` or `blocked`) and `dependencyReason`
explain why.

### When every agent harness is usage-limited

While every harness in the worker's `AGENT_HARNESS` chain (the workspace `.env`
wins over the process environment) has an open usage-limit window persisted in
`queue.db`, the worker defers new agent work, so the task cannot start yet unless it is [pinned](./delegation-control.md) to another harness or its repository or team has [its own `AGENT_HARNESS`](./agent-harness.md#per-repository-harness).
`worker add` still enqueues the task and exits `0`, but instead of "The worker
picks it up on its next poll." it prints:

```text
⏳ Every agent harness in AGENT_HARNESS (opencode) is usage-limited until 2026-11-20T04:00:00.000Z; the worker starts this task after that.
   Add a fallback harness (e.g. AGENT_HARNESS=opencode,codex in ~/.devintern/.env) to keep working through limits.
```

The reset time is the earliest open window, the moment the worker resumes. With
`--json` these lines go to stderr and the result object gains an
`harnessPausedUntil` field (ISO-8601 string with that same time). With `--wait`
and a non-zero `--wait-timeout` whose deadline ends before the reset, a further
warning says the wait will likely time out; the wait and its exit code are
unchanged, and a timed-out `--wait --json` object keeps `harnessPausedUntil`.
The same warning and field appear when an `--idempotency-key` hits a still
pending task and for `--resume` (re-queued or already pending). When at least
one chain entry is available, or the state cannot be read, the output is
unchanged and `harnessPausedUntil` is absent. Startup-failure cooldowns are not
persisted and are not considered.

Delegating agents should report a task with `harnessPausedUntil` as queued
behind a usage limit until that time, not as about to start. The exception is a
task with its own or a pinned harness: it gets the same warning and field, which
reflect only the worker's chain, so check `worker task show` for its status
instead of assuming it waits. If the reset time
is wrong (the quota came back early, or the limit was detected by mistake),
clear it without a restart with `devintern worker harness clear-limit <harness>`;
see [Clear a harness usage limit](./delegation-control.md#clear-a-harness-usage-limit).

Check the exit code as well as the object; validation failures may produce no
result object. The enqueue response does not include a PR URL. Confirm a PR from
the run artifacts or the dashboard before reporting one.

## Dependent tasks (`--after`)

Queue work that depends on another ad-hoc task right away with `--after <taskKey>` (or a `Depends on:` line in the body); the worker holds it until its dependencies are far enough along. See [Dependent Delegated Tasks](./delegation-dependencies.md).

### Modes: merged and stacked

When `[defaults].dependency_mode` is not set, tasks for GitHub repos are stacked and tasks for other repos (GitLab, Bitbucket) wait for the merge. Override it per task with `--stack` or `--wait-merge`. See [Modes: merged and stacked](./delegation-dependencies.md#modes-merged-and-stacked).

## Idempotency

A task carrying `--idempotency-key` is reused (reported as `deduplicated`) only
while an earlier task with that key is still pending or running, so a retried
automation cannot create a duplicate. Once that task settles, enqueuing the same
key starts a new task. A fixed key like `--idempotency-key nightly-docs`
therefore drives a recurring job without changing the key each run.

Use a stable key for retries of the same intended dispatch and different keys
for distinct work. Deduplication is not permanent exactly-once delivery, so do
not blindly resubmit after an ambiguous response; inspect the existing task
first.

## Waiting for the result (`--wait`)

Without `--wait`, success means the task was durably enqueued, not implemented. Wait only when the next step needs the result, and bound it, for example `--wait --wait-timeout 600`. See [Waiting for the result](./delegation-runs.md#waiting-for-the-result---wait). A settled task's `result` carries the outcome, PR, and verification caveats; see [The task result](./delegation-runs.md#the-task-result-result).

## Cancel a pending task

Withdraw a task that has not started yet:

```bash
devintern worker cancel local-fix-flaky-checkout-test --reason "wrong repo"
```

The task never runs: no branch, run, or PR is created for it. `cancel` also stops
a **running** task, whose branch is kept for `--resume`; see [Cancel a running
task](./delegation-control.md#cancel-a-running-task). A cancelled pending task
frees its `--idempotency-key`, and a task that depends on a cancelled one stays
blocked.


## Resuming and interrupted tasks (`--resume`)

Re-queue a failed or interrupted task with `--resume <taskKey>`; it continues on the same branch and PR. For automatic resume after a worker restart, concurrency, and retries, see [Wait for and Resume Delegated Tasks](./delegation-runs.md#resuming-and-interrupted-tasks---resume).

## Run lineage

Inside a DevIntern agent run, the worker sets `DEVINTERN_RUN_ID` (the run's ID) and `DEVINTERN_RUN_OUTPUTS` (a file under `~/.devintern/state/`). A `worker add` in that run records the run as the task's source, so the dashboard shows **Sourced from Run #N** on the task's run and lists the task under **Follow-ups** on the delegating run. Use `--parent-run <runId>` to name a different source; it overrides `DEVINTERN_RUN_ID`. Runs that act on an existing PR (CI fix, auto-merge, conflict resolution, review feedback) automatically link to the run that opened the PR.

Your own tools can report work they create by appending one JSON line per item to `$DEVINTERN_RUN_OUTPUTS`. DevIntern reads the file when the run ends and skips any line it cannot parse:

```bash
echo '{"v":1,"kind":"tracker_issue","tracker":"jira","key":"DEV-210","url":"https://acme.atlassian.net/browse/DEV-210","title":"Explain workspace setup"}' >> "$DEVINTERN_RUN_OUTPUTS"
```

## Delegate from another machine

`devintern worker add` must run on the machine that runs the worker. A coding agent elsewhere can run the same commands on the worker host over SSH, or call the dashboard API. See [Delegate from Another Machine](./delegation-remote.md).

## Sandboxed agents

Sandboxed agents can enqueue too: workspace runs grant write access to
`injected/`, `state/`, and `automations/`, so `worker add` works under
`AGENT_SANDBOX` without extra configuration. See the
[sandbox configuration](configuration.md#what-the-sandbox-allows) for the full list of grants.

## Report the outcome

When an agent delegates on someone's behalf, it should report the repository,
the task ID and key, whether the enqueue was new or deduplicated, and whether
the task is queued, completed, failed, or of unknown completion. Include a PR
URL only when it is confirmed by run artifacts or the dashboard.
