---
title: "Plans: Orchestrate Dependent Tasks"
sidebarLabel: "Plans"
description: "Use when a piece of work needs several dependent DevIntern tasks. An agent proposes a plan with a goal, a shared contract, and tasks; you enqueue it in one step and follow it in the dashboard."
section: "Automation"
order: 1.6
dateModified: 2026-12-04
tags: ["plans", "orchestrator", "delegation", "dashboard", "mcp", "dependencies"]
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
| `get_plan`    | The plan, its tasks with live status, results, and PRs, and recent events.                |
| `list_plans`  | Plans, newest first, optionally of one status (`draft`, `active`, `completed`, `cancelled`). |
| `cancel_plan` | Withdraws pending tasks and leaves running ones alone; stop one with `cancel_task`.       |

A plan is **completed** once every task has settled, whether it succeeded, failed, or was cancelled.
