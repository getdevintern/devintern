---
title: "Adjust and Inspect Delegated Tasks"
sidebarLabel: "Adjust Delegated Tasks"
description: "Change a pending delegated task in place, stop a running one, read its full brief, or clear a false harness usage limit."
section: "Automation"
order: 1.6
dateModified: 2026-12-02
tags: ["worker", "delegation", "worker-task", "cancel", "harness", "usage-limit"]
---

# Adjust and Inspect Delegated Tasks

A dispatched ad-hoc task is a durable queue row, not a fire-and-forget message. You can correct its brief or dependencies while it waits, stop it after it starts, read everything the worker knows about it, and clear a usage-limit window that DevIntern recorded by mistake. These actions cover ad-hoc tasks only (`worker add` or the dashboard's **New task**): tracker tasks, reviews, and automations have their own workflows.

Commands run on the machine that runs the worker. Pass `--workspace /absolute/path/to/workspace.toml` when using a nondefault workspace.

## Edit a pending task

`worker task update` changes the existing row, so the task keeps its key and branch identity. Do not cancel it and re-queue under a new key when a dependency or a wording fix is all that changed.

```bash
# Add a dependency, reword the brief, and pin the agent.
devintern worker task update local-fix-checkout-retry \
  --after local-update-lockfile \
  --body-file "${TMPDIR:-/tmp}/revised-brief.md" \
  --harness claude-code --json
```

The row can be edited while it is `pending`, including while it waits on dependencies. Once the worker claims it, the edit is refused with `claimed_elsewhere` and nothing changes; stop the running task instead (below). Every accepted edit is recorded with the previous title, body, dependencies, and agent pin, and the queue shows "edited N times".

| Option                | Description                                                                    |
| --------------------- | ------------------------------------------------------------------------------ |
| `--title <text>`      | New title                                                                      |
| `--body <text>`       | New description (20,000 character limit, same as `worker add`)                 |
| `--body-file <path>`  | Read the description from a file (`-` reads stdin)                             |
| `--after <taskKey>`   | Add a dependency (any repo in the workspace); repeatable                       |
| `--remove-after <key>`| Remove a dependency; repeatable                                                |
| `--clear-after`       | Remove every dependency                                                        |
| `--stack`             | Stack on an unmerged dependency's branch (same rules as `worker add`)          |
| `--wait-merge`        | Wait until every dependency's PR merged                                        |
| `--harness <name>`    | Pin the task (and later resumes) to this agent                                 |
| `--model <model>`     | Model for the pinned harness                                                   |
| `--effort <effort>`   | Reasoning effort: `low`, `medium`, or `high`                                   |
| `--json`              | Print `{taskKey, outcome, message, editCount, ...}`                            |

Dependencies use the same checks as `worker add`: the key must name an ad-hoc task in this workspace (any repo) and not create a cycle; a dependency in another repo always waits for its merge. The dependency verdict (`waiting`/`blocked` and its reason) is re-evaluated immediately and reported by `worker queue --json`.

Outcomes are `updated`, `claimed_elsewhere` (the worker started it first), `changed` (another edit landed first; reload with `task show` and retry), `already_finished`, and `not_found`. Only `updated` exits `0`. The dashboard's `PATCH /api/tasks/:key` and the MCP `update_task` tool accept an `expectedEditCount` (the `editCount` you loaded), so an edit based on an older version answers `changed` instead of overwriting the newer one.

## Cancel a running task

`worker cancel` works on pending and running tasks. A task the worker has picked up but is still holding (daily cap, memory, disk space, or a concurrency limit) is cancelled right away, without ever starting.

```bash
devintern worker cancel local-fix-checkout-retry --reason "wrong approach" --json
```

For a running task, the CLI asks the owning worker to stop the task's processes, including the agent harness and its sandbox: `SIGTERM` first, then `SIGKILL` after a 30-second grace period. The row settles `cancelled` — never `failed` — with who cancelled it and the reason, and the task's latest run is finalized as abandoned. The branch and worktree are preserved, so `worker add --resume <key>` can continue the work later. If no live worker owns the row (a stale pid after a crash), the CLI stops the surviving processes itself using the same pid and start-time check startup recovery uses, then settles the row.

A cancel that arrives after the run already succeeded (for example while its worktree is being cleaned up) leaves the task `done` and answers `already_finished`; the PR stays open. A cancel requested while the worker is restarting (`restart --when-idle`) or just before it crashed is applied by the next worker at startup instead of re-running the task.

The CLI waits for the row to settle, bounded by `--timeout <seconds>` (default 60). `--no-wait` returns as soon as the worker accepted the request.

| Outcome (`--json` `outcome`) | Exit | Meaning                                                           |
| ---------------------------- | ---- | ----------------------------------------------------------------- |
| `cancelled`                  | `0`  | Stopped or withdrawn; branch kept when it was running             |
| `cancelling`                 | `0`  | Request accepted (`--no-wait`, or the wait timed out)             |
| `already_cancelled`          | `0`  | Cancelled earlier; the first actor, time, and reason are kept     |
| `already_finished`           | `1`  | It already settled `done` or `failed`; nothing changed            |
| `not_found`                  | `1`  | No ad-hoc task with that key in this workspace                    |

A cancelled task frees its idempotency key. A task that depends on it stays blocked under the existing cancelled-dependency rules. The dashboard's **Cancel task** action uses the same path; a running stop may answer `202` with `cancelling` before the row settles.

## Read the full task

`worker task show` prints the complete brief and everything around it:

```bash
devintern worker task show local-fix-checkout-retry --json
```

The JSON document contains the full `body` (never truncated), `edits` with their previous values, each dependency with its current state, the pinned `agent`, recent `runs` with branch and PR, and `resumable` with a `resumableReason`. `resumable` is true when the task has settled and one of its recorded branches — including a preserved `-attempt-N` branch — has commits ahead of its base; a merged or closed PR keeps it false. The queue view stays short; use `task show` when the brief itself matters.

## Clear a harness usage limit

When DevIntern recorded a usage limit that is no longer true (the quota reset early, or the detection was wrong), clear it without editing the database or restarting the worker:

```bash
devintern worker harness clear-limit claude-code --json
```

With a running worker, the CLI sends a control request; the worker drops the in-memory window, reevaluates the `AGENT_HARNESS` chain by priority, persists the new active harness, and logs the action. With no worker running, only the persisted `rate_limit:<harness>` row is removed, and the next start applies the same priority order. `--until <iso>` records a window until that time instead of clearing.

Queued `worker add` tasks that were waiting only for that limit start on the worker's next queue check, or when the worker next starts. With `--until`, they wait until the new time. A task still backing off after a deferred run finishes that backoff first.

This changes DevIntern's bookkeeping, not the account's quota: if the account really is limited, the next agent run reports the limit again and the window returns. The dashboard's **Agent harnesses** section offers **Clear limit** next to a limited harness, with a confirmation that says the same.

## Dashboard actions

The Overview's **Queued** list and task rows show edited count and cancellation progress. **Cancel task** in the queued view withdraws a task that has not started, whether pending or held by the worker; a running row is cancelled through `POST /api/tasks/:id/cancel` (the active-work view has no button yet), and the harness section offers **Clear limit**. The dashboard API exposes the same operations: `PATCH /api/tasks/:key`, `GET /api/tasks/:key`, `POST /api/tasks/:id/cancel`, `POST /api/tasks/:key/resume`, and `POST /api/harnesses/:name/clear-limit`.
