---
title: "Recurring Automations"
sidebarLabel: "Automations"
description: "Use when the worker should run a prompt on a schedule: [[automations]] entries, prompt writing, opt-in PRs, no-op and blocked runs, and per-schedule agents."
section: "Automation"
order: 2.1
dateModified: 2026-12-26
---

# Recurring Automations

An automation is a prompt the [worker](./worker.md) runs on a schedule. The prompt is the task: nothing is created in your tracker, so an automation-only worker needs no tracker credentials. Each occurrence goes through the normal task pipeline and is recorded in the [dashboard](./dashboard.md) with the `scheduled` origin.

To configure automations through a coding agent, use the [devintern-workspace skill](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills/devintern-workspace). For example: "Add a weekly dependency-health automation for web-app, Mondays at 09:00, opening a PR for at most one verified upgrade."

To start from a ready-made recipe instead of writing a prompt, install a bundled [automation pack](./automation-packs.md): `devintern automations add dependency-security --repo web-app`, or **Add automation** [in the dashboard](./automation-packs.md#add-from-the-dashboard).

## Defining an automation

Add `[[automations]]` entries to `workspace.toml`, and keep each prompt in its own Markdown file under `~/.devintern/prompts/`:

```toml
[[automations]]
id = "dependency-health"
enabled = true
repo = "web-app"
interval = "6h"
open_pr = true
prompt_file = "prompts/dependency-health.md"   # ~/.devintern/prompts/dependency-health.md

[[automations]]
id = "weekday-tweets"
enabled = true
repo = "web-app"
cron = "0 21 * * 1-5"
prompt = "Draft one tweet about the product and save it as a markdown file under ~/Documents/Tweets/."
```

```markdown
<!-- ~/.devintern/prompts/dependency-health.md -->
Pick one outdated dependency and upgrade it within the same major version.
Run the test suite; if anything breaks, revert the upgrade instead of fixing forward.
```

Prompt files keep `workspace.toml` short enough to read once you have more than a few automations. A short prompt can stay inline in `prompt`, as in the second entry; both forms work.

| Key                | Description                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `id`               | Stable, unique name. Required.                                                                    |
| `enabled`          | `true` or `false`. Required. Disabled entries are validated but not scheduled and show no next run. |
| `prompt_file`      | Markdown file holding what the agent should do. Relative paths start at the workspace home (`~/.devintern`); `~` is expanded. Set exactly one of `prompt_file` or `prompt`. |
| `prompt`           | What the agent should do, inline. Use it for short prompts instead of `prompt_file`.              |
| `cron`             | Five-field cron expression in the worker host's timezone. Set exactly one of `cron` or `interval`. |
| `interval`         | `15m`, `6h`, `1d`, and so on.                                                                     |
| `repo`             | Target repository. Required when the workspace has more than one repo.                            |
| `open_pr`          | Open a pull request for the result. Default `false`.                                              |
| `allow_no_changes` | Treat a run that changes nothing as a success. Default `false`.                                   |
| `on_usage_limit`   | `catch_up` (default) runs an occurrence missed on a usage limit once, a few minutes after the limit resets, restarting the prompt from the beginning. `skip` waits for the next scheduled occurrence. |
| `harness`, `model`, `effort` | Agent for this schedule. See [Choosing the agent per schedule](#choosing-the-agent-per-schedule). |

A worker with at least one automation runs even without a task query. Edits to `workspace.toml` apply without a restart; an invalid entry is logged and the last valid config keeps running. A prompt file is read when each occurrence starts, so prompt edits apply to the next run without a reload. `devintern worker doctor` reports a `prompt_file` that is missing or empty. You can also ask the [dashboard assistant](./dashboard-assistant.md#proposals-and-apply) to edit a prompt file in `~/.devintern/prompts/`.

To run an entry for real without waiting for its schedule, use **Run now** in the [dashboard](./dashboard.md#run-an-automation-now). It runs the same pipeline with the same `open_pr` setting.

## Trying an automation first

A trial runs an automation once and shows you the result without opening a pull request. It works for a bundled [pack](./automation-packs.md) you have not installed and for any configured automation, including a disabled one:

```bash
devintern automations try dependency-security --repo web-app
devintern worker runs --automation dependency-security
devintern worker runs artifacts <run id>
```

In the [dashboard](./dashboard.md), choose **Try it once**: next to **Add automation** for a pack, or next to **Run now** on **Automations**. It runs the agent once and uses your subscription like any run. Trying needs `act` [access](./dashboard-access.md); adding needs `admin`.

The run page says that nothing was pushed, and shows the agent's report, then the diff. If the trial found nothing to change, the page says that instead. For a pack you have not installed, **Add automation** on that page adds it with the repository and schedule you tried. The result stays after the worktree is removed.

- The worker must be running with its dashboard enabled, as for **Run now**. The same license, usage-limit and overlap rules apply: a scheduled occurrence that comes due during a trial is skipped.
- The agent gets the same prompt, sandbox and checks as in a real run, plus a note that this is a trial. DevIntern commits only in the run's worktree. It does not push, open or merge a pull request, write to your tracker, queue delegated tasks, or send notifications.
- `workspace.toml`, `prompts/`, and the automation's schedule and last run are not changed.
- Retrying a failed trial starts another trial.
- Trials are left out of delivery and automation statistics and the [advisor](./advisor.md)'s problem checks. Their agent usage still counts in usage totals.
- Secrets are redacted from the diff and report. Files that usually hold credentials, such as `.env`, are listed by name only. A diff over about 480 KB is cut, and its title says so.

`--repo` is required for a pack when the workspace has several repositories. A configured automation is tried in its own `repo`.

> **What a trial cannot prevent.** DevIntern skips its own publishing steps and tells the agent not to change anything outside the worktree, but it does not take away the agent's credentials. An agent with a signed-in `gh` or `glab`, or other tokens in its environment, can still write to the code host or another service itself. Review the prompt first if that matters, or try it with an account that has read access only.
>
> Your own [pipeline plugins](./pipeline-plugins.md) also run in a trial. A plugin that writes somewhere else should skip that when `DEVINTERN_AUTOMATION_TRIAL` is `1`.

## Writing good prompts

The prompt replaces the ticket description, so write it like a task for a new teammate:

- **One change per run.** "Apply one safe improvement" gives reviewable PRs; "clean up the repository" does not.
- **State the guardrails.** What not to touch, when to stop, and what must pass ("Run the test suite before committing").
- **Say what done means.** Concrete success criteria make escalations rare.
- Prefer recurring maintenance (dependency bumps, flaky-test triage, changelog refreshes) over open-ended feature work.

## Opening a pull request is opt-in

`open_pr` decides whether an occurrence becomes a pull request. It is off by default, which suits work whose output lands outside the repository (reports, drafts). With it off, no branch is pushed and no PR is created, even if `[defaults].worker_task_args` contains `--create-pr`.

Set `open_pr = true` for code changes that should be reviewed. Those runs use `[defaults].worker_task_args` (for example `--create-pr --auto-review --auto-review-iterations 3`) and the repo's PR labels, and always create a PR. The dashboard's Automations table shows an **opens PR** badge on these entries.

To run a worker that does nothing but automations (no tracker pickup, no PRs, no PR follow-ups, even with `GITHUB_TOKEN` set), set `mode = "automations_only"` in `[workspace]`. Every automation must then keep `open_pr = false`. See [Automations-only mode](./workspaces.md#automations-only-mode).

**Upgrading:** PRs used to be the default. Set `open_pr = true` on any automation that should keep opening PRs.

## Allowing a no-op run

Some jobs should do nothing when there is nothing to do: "keep main green", "release only when warranted". A PR-opening run that makes no commit succeeds as a no-op when its agent reports `status=noop` (see [Reporting a blocked run](#reporting-a-blocked-run)): no branch or PR is created, and the run's reason starts with `noop:`. A run that makes no commit and reports no `noop` fails with `Implementation was not committed`, unless you set `allow_no_changes = true`, which also accepts no-change runs without the marker.

The same applies when a run commits work and a later fix reverts all of it: the branch ends with no net change, so no PR is opened. Without `noop` or `allow_no_changes`, that run fails with `The branch has no net change against <target>`, and its commits are saved like those of any failed run.

```toml
[[automations]]
id = "main-red-fixer"
enabled = true
interval = "12h"
open_pr = true
allow_no_changes = true
prompt = """Keep main green. If the latest CI run on main succeeded,
make no changes and report that main is already green."""
```

For a one-off CLI run, the equivalent flag is `--allow-no-changes`.

## Reporting a blocked run

An agent that stops cleanly has not necessarily succeeded. Every implementation run (automations and tracker tasks) can state its outcome with one line after its final `<!-- devintern:summary:end -->` marker:

```text
<!-- devintern:outcome status=blocked reason="the unit test gate (bun run test) failed" -->
```

| `status`         | Meaning                                                                | Recorded run                         |
| ---------------- | ---------------------------------------------------------------------- | ------------------------------------ |
| `blocked`        | The goal was not met: a required gate failed, a step was refused, or a dependency was unavailable. | `escalated`, reason `blocked: …`     |
| `partial`        | Part of the goal was met; the reason says what is missing.            | `succeeded`, reason `partial: …`     |
| `noop` or `done` | Nothing to do, or the goal was met.                                    | `succeeded`                          |
| no marker        | —                                                                      | `succeeded`                          |

"Nothing to do" is not blocked: a `main-red-fixer` that finds main green reports `status=noop`. The built-in instruction tells the agent to always report an outcome when it changes no repository files: `status=noop` when there was nothing to do, and `status=done` when it met its goal outside the repository, such as filing a ticket. Both settle as `succeeded`; only `noop` runs are left out of the shipped count. A gate that already fails the same way on the base commit, in a way the change did not cause, is reported as `partial` unless making that gate pass is the task's goal. The agent confirms this by re-running the gate on the base revision. The run is recorded `succeeded` with a reason starting `partial: pre-existing on base:`, so you can find and review these runs. The dashboard shows such a run as complete, with the failing check on a separate "Known issue not caused by this change" line; a `partial` run that left part of the task undone is shown as "Partly done" in warning colors. Prompts can rely on the built-in instruction or name which failures count as blocked ("if the test gate fails, report the run as blocked").

Escalated runs appear in the dashboard, the stats escalation rate, and `devintern report --last`. The next attempt is the next occurrence, **Run now**, or a dashboard retry. For tracker tasks, a blocked outcome changes only the run record: a PR the run already opened stays open, and a markdown task is not marked `Done`. Only a whole line in the final report counts; the reason is truncated to 300 characters.

With `--auto-review`, a review fix can resolve what blocked the run. The fix pass is told the reason and reports whether it still applies. Its report replaces the blocked outcome, in the run record and the PR body, only when the pass committed its changes and the final review approved. Without such a report the run stays blocked, even if the review approved.

If you merge the PR of a blocked run, the run keeps its status and reason, but [tasks that depend on it](./delegation-dependencies.md#waiting-and-blocked) can start and the [advisor](./advisor.md) does not count it as a recurring failure.

## Suggestions from automation runs

An automation often ends with ideas for a person: a task it did not delegate, a policy to tighten, an item it deferred. Every scheduled and manual automation run is told it may list these as suggestions, in a block after its report, so you do not have to ask for it in the prompt. Write your prompt as you do today.

The run page then shows a **Suggestions** section with one card per suggestion (at most 10): a title, its kind, and the details. The block itself is not shown in the report text.

| Kind     | Meaning                                                    | What you can do                                                                    |
| -------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `task`   | Work an implementation agent can do, with a self-contained brief | **Delegate** (opens the New task form, prefilled), **Discuss**, **Dismiss**  |
| `config` | A workspace or policy change, with the evidence            | **Discuss** (opens the workspace assistant, which proposes the change; needs `admin`) |
| `note`   | An observation                                             | **Discuss**, **Dismiss**                                                           |

Tick several `task` cards and choose **Delegate selected** to queue them together; **Run one after another** makes each wait for the one before. **Discuss** opens the [assistant](./dashboard-assistant.md#discuss-a-run-or-pr) with the suggestion quoted. Delegated tasks are listed under **Follow-ups** on the run page, with their status and PR, and show "Sourced from run #N". Asking the assistant to "turn its suggestions into tasks" does the same; it reads the suggestions itself. For a run without a block, it picks candidates from the report and proposes them as new tasks.

The dashboard **Inbox** also lists the open suggestions of all runs under **Needs you** and **All**. Click one to read it there, with the same **Delegate**, **Discuss** and **Dismiss** buttons and a link to its run. A handled suggestion leaves the list; **Undo** brings back the one you just dismissed. To delegate several at once, use the run page. `devintern worker suggestions` lists them in a terminal, and [`worker add --suggestion <id>`](./delegation.md) delegates one.

Dismiss and Delegate need `act` access; with `read` access the cards and Inbox rows show without buttons. A suggestion that is not valid is ignored and never fails the run, and a repository the workspace does not know falls back to the run's repository.

## Choosing the agent per schedule

By default a run uses `AGENT_HARNESS`, `AGENT_MODEL`, and `AGENT_EFFORT` from the workspace, or from its repository or team when they [set their own harness](./agent-harness.md#per-repository-harness). An `[[automations]]` or `[[estimations]]` entry can override them, so a cheap model can do daily triage while a stronger one does release work:

```toml
[[automations]]
id = "dependency-bump"
enabled = true
interval = "1d"
model = "sonnet"          # primary harness, failover still applies
prompt = "Upgrade one outdated patch-level dependency and run the tests."

[[automations]]
id = "release-manager"
enabled = true
cron = "0 9 * * 1"
harness = "codex"         # pin one agent; opts out of failover
model = "gpt-5.2"
effort = "high"
open_pr = true
prompt = "Cut the next release and update the changelog."
```

- `harness` names one registered agent. An unknown name fails validation. Pinning a harness opts the entry out of the `AGENT_HARNESS` failover chain, and the worker warns at startup if that agent's CLI is not installed.
- `model` is a harness-specific string. Without `harness`, it applies to the primary harness only, so a fallback harness runs on its own default model.
- `effort` is `low`, `medium`, or `high`. Harnesses without reasoning effort ignore it with a warning.
- Precedence: **entry field > team/repo env > workspace env > harness default.** When a pin changes the harness, inherited `AGENT_MODEL`, `AGENT_EFFORT`, and `AGENT_CLI_PATH` values meant for the primary are dropped.

Changes apply to the next occurrence; a run in progress keeps its agent.

## How occurrences run

- Missed occurrences (for example while the worker was down) collapse into at most one run after startup.
- If the previous occurrence of the same automation is still running, or another task holds the repository, the occurrence is skipped, not queued.
- While the worker waits to restart or update, a due occurrence is not skipped: it stays due and runs once new work is allowed again or after the restart. Several missed occurrences run only once.
- An occurrence that cannot start (the repository cannot be fetched because the network is down, the disk is full, the prompt file cannot be read) is not lost silently. The worker records a failed run with the reason, so it shows in `devintern worker runs` and the dashboard, and retries once a few minutes later if that comes before the next scheduled occurrence. A retry that fails again waits for the next scheduled occurrence. After the host wakes from sleep, each automation runs at most once for the occurrences it missed.
- When every agent harness is usage-limited, or a run stops on a usage limit, the occurrence is deferred: it runs once a few minutes after the limit resets, unless the next scheduled occurrence comes first. Occurrences missed during one limit run only once. Set `on_usage_limit = "skip"` to wait for the next scheduled occurrence instead. A catch-up runs the whole prompt again from the start, so work a stopped run already did (files written outside the repository, commits pushed, a PR opened, a message posted) can happen twice; use `skip` for jobs that are not safe to repeat. The dashboard shows such a job as **Deferred until** the reset time, next to its last run. **Run now** on a deferred job replaces its pending catch-up.
- An entry with `harness` set is deferred the same way while that agent is usage-limited. A pinned run that hits a limit records the agent's reset time, so later occurrences and dashboard **Run now** wait for it instead of starting into the same limit. The pinned run is not retried on another agent. A **Run now** run that stops on a limit is not re-queued.
- Changing an entry's schedule resets it: the next run is the next scheduled time.
- Occurrences skip the clarity (feasibility) check.

In a multi-repo workspace an occurrence runs in the repository's persistent base checkout (`~/.devintern/worktrees/<repo>/base`), reset to the default branch first, with the same environment layers as the repo's tasks: shared `.env`, then the repo's `env_file`, then `[repos.env]`. That includes the auto-filled `GITHUB_REPO` / `GITLAB_PROJECT` described in [Workspaces → Environment](./workspaces.md#environment). It takes the per-repo lock, so it never runs at the same time as a task in that repo.

Each occurrence writes its prompt to `~/.devintern/automations/<id>/<timestamp>.md`. To rerun one by hand:

```bash
devintern ~/.devintern/automations/dependency-health/2026-08-24T09-00-00-000Z.md
```

These files are only run inputs and are safe to delete.

## Troubleshooting

| Symptom                                      | Fix                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `automations try` cannot reach the worker    | Start `devintern worker` with its dashboard enabled. After an upgrade, restart an older worker first.  |
| No occurrences fire after editing the TOML   | Check the worker log for validation errors naming the entry. A changed schedule waits for its next time. |
| `cannot start: prompt_file … does not exist` (or `is empty`) | Create the file, or fix the path. Relative paths start at `~/.devintern`, not the repository. |
| `occurrence skipped: previous run is active` | The previous occurrence is still running. Use a longer schedule for long prompts.                      |
| `occurrence skipped: repository is busy`     | Another task holds the repo lock. The next occurrence runs normally.                                   |
| `occurrence held: the worker is not starting new work` | The worker is waiting to restart or shutting down. No action needed; the occurrence runs afterwards. |
| `occurrence deferred: no agent harness is available until …` or `deferred: <harness> usage limit until …` | The agent is usage-limited. The occurrence catches up after the reset; add a fallback to `AGENT_HARNESS` to keep running meanwhile. |
| Scheduled runs missing from the dashboard    | Filter runs by origin `scheduled`. Check the startup log for a license problem.                        |
| A PR-opening run fails with `Implementation was not committed` | Have the prompt report `status=noop` when there is nothing to do, or set `allow_no_changes = true` to accept any run that changes nothing. |

For reading worker logs and run data, see [Worker Troubleshooting](./worker-troubleshooting.md#reading-logs-and-run-data).
