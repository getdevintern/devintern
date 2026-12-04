---
title: "Plans: Orchestrate Dependent Tasks"
sidebarLabel: "Plans"
description: "Use when a piece of work needs several dependent DevIntern tasks. An agent proposes a plan with a goal, a shared contract, and tasks; you enqueue it in one step, a supervisor keeps it moving, and you follow it in the dashboard."
section: "Automation"
order: 1.6
dateModified: 2026-12-04
tags: ["plans", "orchestrator", "supervisor", "delegation", "dashboard", "mcp", "dependencies"]
---

# Plans: Orchestrate Dependent Tasks

A plan groups the tasks of one piece of work: a **goal**, a **shared contract**, and tasks with dependencies. An agent proposes the plan, you enqueue it in one step, and the dashboard tracks it. Use a plan when the work splits into several tasks that build on each other. For a single task, [delegate it directly](delegation.md).

| Part     | What it is                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------- |
| Goal     | What the plan achieves, in a few sentences.                                                     |
| Contract | Markdown every task must honor: interfaces, names, decisions. It is appended to every brief.    |
| Tasks    | A title, a self-contained brief, a repo, and optionally `dependsOn`, harness, model, and effort. |

A plan belongs to the workspace, not to a chat. A dashboard chat and a terminal agent can both work on the same plan by its id (`plan_…`).

## Propose a plan

Ask the [dashboard assistant](dashboard-assistant.md), or a coding agent connected to [`devintern mcp`](agent-skills.md#delegate-tasks-through-mcp), to plan the work. The agent calls `propose_plan`, which stores a **draft** and returns the plan id and any warnings. Nothing runs yet.

A plan is rejected when a repo is not registered, a dependency names an unknown task, the dependencies form a cycle, or a brief is over the 20,000-character limit once the contract is appended. These warnings do not block the plan, but fix them when you can:

- a brief under about 300 characters, or without an Acceptance or Verification section;
- two tasks that name the same file and do not depend on each other, so they could conflict when run in parallel.

## Enqueue it

- **In the dashboard:** the assistant shows the plan as a card with its tasks, dependencies, and warnings. Press **Enqueue** (needs `act` access).
- **From a terminal agent:** the agent calls `enqueue_plan` after you agree. Your agent host's tool approval is the confirmation. With `[mcp] allow_direct_delegation = false` the tool is refused and you enqueue from the dashboard instead.

Enqueueing is all or nothing: every task is queued, or none is. Repeating it changes nothing. Each task gets the contract under the heading "Shared contract for plan <title>". A task that depends on another starts once the other task's PR is open (`stacked`, the default for repos where DevIntern maintains stacked PRs) or once it has merged (`merged`, set per task with `dependencyMode`). Merging follows each repo's normal auto-merge rules; plans add no hold. See [Dependent Delegated Tasks](delegation-dependencies.md).

## Follow and cancel

Open **Plans** in the dashboard for each plan's progress (for example "3/7 done"). The plan page shows the goal, the contract, each task's status, run and PR, what it waits for, and a timeline. It updates while you watch. Everyone with `read` access can see it; cancelling needs `act`.

| Tool          | Purpose                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `get_plan`    | The plan, its tasks with live status, results, and PRs, recent events, open questions, and whether the supervisor is paused. |
| `list_plans`  | Plans, newest first, optionally of one status (`draft`, `active`, `completed`, `cancelled`). |
| `cancel_plan` | Withdraws pending tasks and leaves running ones alone; stop one with `cancel_task`.       |
| `pause_plan`, `resume_plan` | Stop and restart the supervisor (see below).                                |

A plan is **completed** once every task has settled, whether it succeeded, failed, or was cancelled, and nothing is waiting for an answer. Completion is done by the worker's supervisor, so a plan stays `active` while no worker runs. A paused plan stays open too, until you resume it and the supervisor has handled its pending task events.

## The supervisor

Once a plan is enqueued, a supervisor in the worker keeps it moving without you watching. It reacts when a plan task starts, finishes, fails, is deferred, or is blocked. Every action it takes appears in the plan's timeline with its reason.

**What it does on its own**

| Situation                                                                 | Action                                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Temporary failure: the harness would not start, a network or 5xx error, a worker restart | Retries after a growing wait (1 min, 2 min, …), up to `max_auto_retries` times.   |
| Usage limit                                                               | Waits for the limit to reset, then retries. This does not use up the retries.                  |
| A task fails or is cancelled while others depend on it                    | Marks the dependents blocked and asks you what to do.                                          |
| A real failure, a rejected verify, an escalated review, or a task that reports `blocked` or `partial` | Starts a **supervisor turn**: one agent run that sees the plan, its contract, the task's brief and result, and the end of its log. |
| Every task settled                                                        | Completes the plan.                                                                            |

In a turn the supervisor can retry a failed task, rewrite the brief of a pending task, add a dependency, append one small fix-up task (at most five per plan), and amend the contract, which is re-appended to every pending task's brief. It runs in the same sandbox as the dashboard assistant, so it needs the same setup ([sandboxing](sandboxing.md)).

**What it asks you about.** It never cancels a running task, changes config, closes or merges PRs, or touches tasks outside the plan. For those, and whenever it is unsure, it records a question on the plan. A request for something it may not do becomes a question too.

## Questions

Open questions show on the plan page as cards with answer buttons, or a free-text box (needs `act` access). Your answer goes to the next supervisor turn, which starts right away. An open question also appears in the dashboard [inbox](notifications.md), and reaches Slack, email, or a webhook if you configured them. A plan stays open while a question waits.

## Pause, resume, and limits

**Pause supervisor** on the plan page (or `pause_plan`) stops retries and turns for that plan until you resume it. Tasks already queued keep running. The supervisor also pauses while its harness is usage-limited, and it never runs two turns on one plan at once.

A plan may use `max_supervisor_turns` turns, and one task `max_turns_per_task`. Past a cap the supervisor asks you instead of acting. The plan page shows the turns used.

## Settings

All keys are optional and apply on the next worker reload.

```toml
[orchestrator]
max_supervisor_turns = 10
max_turns_per_task = 3
max_auto_retries = 2
```

| Key                    | Default                       | What it does                                                                                  |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------------- |
| `max_supervisor_turns` | `10`                          | Supervisor turns one plan may use. `0` makes it always ask.                                    |
| `max_turns_per_task`   | `3`                           | Supervisor turns one task may use.                                                            |
| `max_auto_retries`     | `2`                           | Automatic retries after a temporary failure. `0` turns them off.                              |
| `harness`              | the dashboard assistant's one | Agent that runs supervisor turns: **Claude Code** or **Codex**. Defaults to `[assistant] harness`, then your `AGENT_HARNESS` chain. |

## Troubleshooting

| Symptom                                           | Fix                                                                                                         |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A question says a supervisor turn could not run   | The agent sandbox is missing. Set one up, or `[assistant] allow_unsandboxed = true` ([assistant setup](dashboard-assistant.md)). |
| The plan does not move and shows "paused"         | Press **Resume supervisor**.                                                                                |
| The plan stays active though every task finished  | It waits for an open question; answer it.                                                                   |
