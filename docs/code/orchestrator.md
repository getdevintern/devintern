---
title: "Orchestrator: Run Dependent Tasks as a Plan"
sidebarLabel: "Orchestrator"
description: "Use when a piece of work needs several dependent DevIntern tasks. An agent proposes a plan with a goal, a shared contract, and tasks; you enqueue it in one step, a supervisor keeps it moving, and you follow it in the dashboard."
section: "Automation"
order: 1.6
dateModified: 2026-12-08
tags: ["plans", "orchestrator", "supervisor", "delegation", "dashboard", "mcp", "dependencies"]
---

# Orchestrator: Run Dependent Tasks as a Plan

A plan groups the tasks of one piece of work: a **goal**, a **shared contract**, and tasks with dependencies. An agent proposes the plan, you enqueue it in one step, and the dashboard tracks it. Use a plan when the work splits into several tasks that build on each other. For a single task, [delegate it directly](delegation.md).

| Part     | What it is                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------- |
| Goal     | What the plan achieves, in a few sentences.                                                     |
| Contract | Markdown every task must honor: interfaces, names, decisions. It is appended to every brief.    |
| Tasks    | A title, a self-contained brief, a repo, and optionally `dependsOn`, harness, model, and effort. |

A plan belongs to the workspace, not to a chat. A dashboard chat and a terminal agent can both work on the same plan by its id (`plan_…`).

## Propose a plan

Open **Orchestrator** in the dashboard, describe the work under **What should the orchestrator do?**, and press **Plan it**. The [dashboard assistant](dashboard-assistant.md) opens a new chat with your request and proposes the plan, or a single task if that is all the work needs. This needs the assistant set up and `admin` access.

To plan from a spec or design document, [attach it](dashboard-assistant.md#attach-files) to your request. The tasks whose brief or contract names the file get a copy of it.

You can also ask a coding agent connected to [`devintern mcp`](agent-skills.md#delegate-tasks-through-mcp) to plan the work. Either way, the agent calls `propose_plan`, which stores a **draft** and returns the plan id and any warnings. Nothing runs yet. Without MCP, `devintern worker plans propose --file plan.json` (or `--file -`) takes the same JSON object.

A plan is rejected when a repo is not registered, a dependency names an unknown task, the dependencies form a cycle, or a brief is over the 20,000-character limit once the contract is appended. These warnings do not block the plan, but fix them when you can:

- a brief under about 300 characters, or without an Acceptance or Verification section;
- two tasks that name the same file and do not depend on each other, so they could conflict when run in parallel;
- tasks in different repos with no dependency between them, when the contract has no `Interfaces` heading with a fenced JSON or HTTP example.

Tasks in different repos, or running in parallel, that talk over an interface need that section: literal request and response examples with field names, units, optional fields, and error codes. Ask the task that serves the interface to commit the examples as fixtures that the other side's tests parse. For example, in the contract:

````markdown
## Interfaces

`POST /v1/token` returns:

```json
{ "token": "abc", "expiresAt": 1767225600, "refreshToken": null }
```

`expiresAt` is in Unix seconds. `refreshToken` may be null. Errors: 401 `{ "error": "token_expired" }`.
````

## Enqueue it

- **In the dashboard:** open the draft in **Orchestrator**, read the warnings and each task's **Brief**, and press **Enqueue plan** (needs `act` access). This works for every draft, also one proposed from a terminal. When the assistant proposed the plan, its card in the chat has an **Enqueue** button too.
- **From a terminal agent:** the agent calls `enqueue_plan` after you agree. Your agent host's tool approval is the confirmation. With `[mcp] allow_direct_delegation = false` the tool is refused and you enqueue from the dashboard instead.
- **From the command line:** `devintern worker plans enqueue <planId>`. You are the operator here, so `allow_direct_delegation` does not apply.

Enqueueing is all or nothing: every task is queued, or none is. Repeating it changes nothing. Each task gets the contract under the heading "Shared contract for plan <title>". A task that depends on another starts once the other task's PR is open (`stacked`, the default for repos where DevIntern maintains stacked PRs) or once it has merged (`merged`, set per task with `dependencyMode`). Merging follows each repo's normal auto-merge rules; plans add no hold. See [Dependent Delegated Tasks](delegation-dependencies.md).

## Follow and cancel

Open **Orchestrator** in the dashboard for each plan's progress (for example "3/7 done"). The plan page shows the goal, the contract, each task's status, run and PR, what it waits for, and a timeline. It updates while you watch. Each PR shows as open, merged or closed, and when pending tasks wait for a PR to merge, a line above the task list links it and names those tasks. Everyone with `read` access can see it; cancelling needs `act`.

From a terminal, `devintern worker plans` and `devintern worker plans show <id>` [read the same progress and open questions](dashboard.md#read-dashboard-data-from-the-command-line) without the dashboard.

Each MCP tool has a command under `devintern worker plans`. Add `--json` for one JSON object (failures carry [`errorCode` and `nextSteps`](delegation-errors.md)).

| MCP tool | Command | Purpose |
| --- | --- | --- |
| `propose_plan` | `propose --file <plan.json>` | Store a draft. |
| `enqueue_plan` | `enqueue <planId>` | Queue its tasks. |
| `get_plan` | `show <planId>` | The plan, its tasks with live status, results, PRs, and conformance verdicts, recent events, open questions, the final report once the plan ended, the supervisor's state (`supervisor.state`) and its instructions with replies. Over MCP the review text is shortened to fit in one tool result: `met` conformance items are only counted, and a draft's briefs are left out. Pass `task` with a localId to read one task in full; `show --json` always has the full plan. |
| `list_plans` | (no subcommand) | Plans, newest first, optionally of one status (`draft`, `active`, `completed`, `cancelled`). |
| `cancel_plan` | `cancel <planId> [--reason <text>]` | Withdraws pending tasks and leaves running ones alone; stop one with `cancel_task`. |
| `pause_plan`, `resume_plan` | `pause <planId>`, `resume <planId>` | Stop and restart the supervisor (see below). |
| `instruct_plan_supervisor` | `instruct <planId> --message <text>` | Give the supervisor an instruction (see [below](#instruct-the-supervisor)). |
| `wait_for_plan` | `wait <planId> [--timeout <seconds>] [--after-question-id <id>]` | Wait for the end, a question, or the timeout (default and maximum 600 seconds). `--after-question-id` skips questions you have already seen, up to that id. |
| `list_plan_questions` | `questions <planId>` | Open questions (`--status answered\|all` for others). |
| `answer_plan_question` | `answer <planId> <questionId> --answer <text>` | Answer one. |
| `dismiss_plan_question` | `dismiss <planId> <questionId> [--reason <text>]` | Close one without answering it (see [Questions](#questions)). |

A plan is **completed** once every task has settled, whether it succeeded, failed, or was cancelled, and nothing is waiting for an answer. Completion is done by the worker's supervisor, so a plan stays `active` while no worker runs. A paused plan stays open too, until you resume it and the supervisor has handled its pending task events.

## The supervisor

Once a plan is enqueued, a supervisor in the worker keeps it moving without you watching. It reacts when a plan task starts, finishes, fails, is deferred, or is blocked. Every action it takes appears in the plan's timeline with its reason.

**What it does on its own**

| Situation                                                                 | Action                                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Temporary failure: the harness would not start, a network or 5xx error, a worker restart | Retries after a growing wait (1 min, 2 min, …), up to `max_auto_retries` times.   |
| Usage limit                                                               | Waits for the limit to reset, then retries. This does not use up the retries.                  |
| A task fails, is cancelled, or reports `partial` without a PR while others depend on it | Marks the dependents blocked and asks you what to do.                                          |
| A real failure, a rejected verify, an escalated review, or a task that reports `blocked` or `partial` | Starts a **supervisor turn**: one agent run that sees the plan, its contract, the task's brief and result, and the end of its log. |
| A task reports `partial` and has an open or merged PR                      | Counts as delivered: dependents start on its PR, or wait for its merge, without asking you. The supervisor turn still checks whether the caveat is a real gap. |
| A conformance review found gaps in a task's PR                            | Starts a supervisor turn with the unmet requirements (see [Conformance review](#conformance-review)). |
| A [paired review](#paired-interface-reviews) found two PRs that disagree | Starts a supervisor turn with both sides of the mismatch. |
| Every task settled                                                        | Completes the plan and writes the [final report](#final-report).                               |

In a turn the supervisor can retry a failed task, rewrite the brief of a pending task, add a dependency, append one small fix-up task (up to the [added-task limit](#pause-resume-and-limits)), and amend the contract, which is re-appended to every pending task's brief. It can also accept a conformance review's gaps, or a `partial` result that has a PR, when nothing needs to change; its reason goes on the timeline and you are not asked. It runs in the same sandbox as the dashboard assistant, so it needs the same setup ([sandboxing](sandboxing.md)).

**What it asks you about.** It never cancels a running task, changes config, closes or merges PRs, or touches tasks outside the plan. For those, and whenever it is unsure, it records a question on the plan. A request for something it may not do becomes a question too.

### The supervisor panel

The plan page has a **Supervisor** panel for an active plan. It shows what the supervisor is doing, the turns used against the cap (and a task's turns when it is close to its cap), its latest actions with their reasons, the **Pause supervisor** / **Resume supervisor** button, and a box to instruct it. The full timeline stays further down.

| State                 | Meaning                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `idle`                | Nothing needs the supervisor right now.                              |
| `running a turn`      | A turn is running; the panel names the task or trigger it is on.     |
| `waiting for you`     | A question is open and waits for your answer.                        |
| `paused`              | No retries or turns until you resume.                                |
| `usage-limited`       | Its harness is rate-limited; it resumes by itself at the time shown. |

The same state is on `get_plan` (`supervisor.state`), and the **Orchestrator** list shows it as a badge on each active plan (running, waiting for you, paused, usage-limited).

### Instruct the supervisor

Type an instruction in the panel (needs `act` access), for example "retry api, then tell ui to use the new client". A terminal agent or the dashboard assistant relays the same request with `instruct_plan_supervisor`. To discuss it first, press **Ask about this plan** on the plan page (needs `admin` access): the assistant opens with the plan as context, answers questions, and passes your changes on.

- The instruction is recorded with who gave it and handled in the next supervisor turn. A turn that is already running is not interrupted; the instruction waits for the next one.
- The supervisor uses the same tools and rules as always. An instruction does not widen them: a request to cancel a running task, merge or close a PR, change config, or touch tasks outside the plan becomes a question for you.
- A turn for your instructions is not charged to the [turn limits](#pause-resume-and-limits). With `max_supervisor_turns = 0` it records a question instead of running.
- Its reply (what it did, or why it did not) shows under the instruction in the panel and on the timeline.
- It is refused with a 409 (an error in MCP) on a draft, completed, or cancelled plan, and on a paused plan: resume it first. Each instruction is one turn and one reply, not a chat.

## Conformance review

When a plan task opens a pull request, a reviewer agent checks it against the task's brief and the shared contract. It reads the brief, the contract, the task's implementation report (including what it verified), and the PR's diff (fetched with `gh pr diff`, using the `GITHUB_TOKEN` or `GH_TOKEN` of the task's repository or team when one is set, and otherwise the worker's own token or GitHub CLI login), and returns a verdict (the diff is handed to it as a file, so nothing is cut off):

| Verdict             | Meaning                                                              |
| ------------------- | -------------------------------------------------------------------- |
| `conforms`          | Every requirement of the brief and contract is met.                  |
| `gaps`              | Something the brief asks for is missing or done differently.         |
| `violates_contract` | The PR breaks the shared contract (a name or interface other tasks rely on). |

Each requirement is listed as `met`, `missing`, or `deviates`, with evidence from the diff, or from the report for checks the task ran. The verdict shows on the plan page under the task and is stored on the plan's timeline. The review is read-only and uses the supervisor's harness; it does not count as a supervisor turn. An answer that is not a valid verdict, or a diff that cannot be read, is recorded on the timeline and the task is not reviewed.

On `gaps` or `violates_contract` the supervisor decides what to do: append a fix-up task, amend the contract, accept the verdict (gaps the report or PR shows are not real, or cosmetic ones; the reason is on the timeline), or ask you. Under the task, the plan page shows how the findings were handled: your answers to questions about it, and the supervisor's fix-up tasks, contract changes, and acceptances with their reasons. Plans that ran before this was recorded show answers and acceptances only. This uses a normal supervisor turn, so `max_turns_per_task` and `max_supervisor_turns` apply: past a cap it asks you instead. Turn the review off with `conformance_review = false`.

### Re-reviews

A task that already passed can fall out of step with later changes, so DevIntern reviews finished tasks whose pull requests are still open again:

| When | Reviewed again |
| ---- | -------------- |
| The supervisor amends the contract | Every such task, against the new contract. |
| A task the supervisor added finishes with a PR | Every such task except the ones it fixes, also checked against what the new task changed. |

A later re-review of a fixed task counts its fix-ups, and gaps that you or the supervisor accepted are not meant to be reported again unless the new change affects them. Merged and closed PRs are skipped. The new verdict replaces the old one under the task, and the timeline says why it ran. A re-review never starts another by itself; gaps it finds are handled like any other.

### Paired interface reviews

Two PRs can each match a loosely written contract and still disagree with each other. So when a task opens a PR, or a review-feedback, CI, or conflict fix updates it, a reviewer compares it with every other open PR of the plan that is in a different repository, or in the same one with no dependency between the two tasks. It checks only whether what one side sends, calls, or writes is what the other reads: field names, units, optional fields, status and error codes, paths, and action names. The verdict (`matches` or `mismatch`) shows under both tasks on the plan page and in `plans show`. On a `mismatch` the supervisor picks the correct side (the contract's `Interfaces` section first, then the codebase's convention), amends the contract and adds a fix-up task, or asks you when neither side is clearly right. When a fix-up for either side is delivered, the pair is reviewed again, and a `matches` verdict clears the mismatch. To leave a mismatch as it is, answer `accept` to the supervisor's question or [instruct it](#instruct-the-supervisor) to. Later reviews of the pair are told not to report an accepted mismatch again unless that part of either side changes. Each pair is reviewed once per combination of commits, including those of delivered fix-ups, and `conformance_review = false` turns this off too. Paired reviews run only while the plan is active: fixes pushed after it completes are not compared. Like conformance reviews, it does not count as a supervisor turn; handling a mismatch does.

## Final report

When a plan completes or is cancelled, DevIntern writes a markdown report once and stores it on the plan. It lists the goal; per task the outcome, what a `partial` task reported as missing, PR (merged or open), conformance verdict, and deviations; the contract changes made during the run; the supervisor's actions; open follow-ups (failed tasks, unresolved review findings, open questions, PRs still to merge); and the total time and number of runs. A plan that ended with failed or cancelled tasks is reported as blocked, and a cancelled plan is reported with its status and reason.

Review findings that were accepted, or that a delivered fix-up addressed, are not open follow-ups. The task keeps its verdict in the report, with a note such as `violates contract (findings addressed by fix-1)`.

The report shows on the plan page, comes back from `get_plan`, and is sent as a `plan_report` [notification](notifications.md) to the inbox and any desktop, Slack, or webhook channel you configured.

## Questions

Open questions show on the plan page as cards with answer buttons, or a free-text box (needs `act` access). Your answer goes to the next supervisor turn, which starts right away. An open question also appears in the dashboard [inbox](notifications.md), and reaches the desktop, Slack, or a webhook if you configured them. A plan stays open while a question waits.

When the supervisor offers options, it also recommends one and says why. The card marks that option, and the recommendation also shows in `worker plans questions`, `plans show`, MCP, notifications, and T3 Code messages. You always decide: nothing is answered automatically.

To leave a review gap, or something the supervisor looked at and did not change, as it is, pick the question's accept option, or answer `accept` or `accept, no fix-up`. The question closes, the acceptance goes on the timeline, and no turn runs. Any other answer starts a turn, as does any answer to a question the supervisor wrote without an accept option.

A plan proposed from a T3 Code thread also sends its questions and its final result to that thread; see [T3 Code](agent-handoff.md#t3-code).

A question can be answered from the dashboard, through MCP, or with `devintern worker plans answer`; whichever comes first closes it everywhere, and the plan records who answered (for example `dashboard:…`, `mcp`, or `cli`).

If a question no longer matters, dismiss it instead: **Dismiss** on its card, `dismiss_plan_question`, or `devintern worker plans dismiss <planId> <questionId> [--reason <text>]`. It stops blocking the plan, no supervisor turn runs for it, and later turns see it as dismissed.

Questions DevIntern itself raised about a task also close on their own when that task starts again, its run is cancelled, or a fix-up task supersedes it (unless other tasks still wait on it). This includes the question raised when the supervisor does not act on an instruction that names one task by its key or queue id and is not worded for the whole plan. If that task had not started yet, its first start leaves the question open. A question saying that a task's dependents cannot start also closes once they start. Plan-wide questions and questions the supervisor wrote itself stay open until you answer or dismiss them.

## Attach from a terminal agent

A coding agent connected to [`devintern mcp`](agent-skills.md#delegate-tasks-through-mcp) can follow a plan and relay its questions to you, so you do not need the dashboard open:

1. `wait_for_plan` (`planId`, `timeoutSeconds`, at most 600) returns when the plan completes or is cancelled (with the final report), when a question opens, or when the timeout passes (`timedOut: true`, not a failure). A question that is already open returns at once; `afterQuestionId` skips ones already relayed.
2. `list_plan_questions` shows the open questions with their options and the recommended one. The agent asks you, then calls `answer_plan_question` with your answer.
3. The supervisor acts on the answer right away, and the agent waits again.
4. When you want to change the running plan, the agent calls `instruct_plan_supervisor` with your words instead of editing tasks itself.

An agent without MCP runs the same loop with `worker plans wait`, `questions`, `answer`, `dismiss`, and `instruct`. `wait` exits `0` on timeout too, so read `reason`.

The `devintern-delegate` [skill](agent-skills.md) teaches an agent when to use a plan instead of single tasks (three or more related tasks, or a shared contract), how to write the contract, and this loop.

## Pause, resume, and limits

**Pause supervisor** on the plan page (or `pause_plan`) stops retries and turns for that plan until you resume it. Tasks already queued keep running. The supervisor also pauses while its harness is usage-limited, and it never runs two turns on one plan at once.

The turn limits stop a supervisor that keeps acting on its own. A plan may use `max_supervisor_turns` turns, and one task `max_turns_per_task`. Past a limit the supervisor asks you instead of acting.

- Unless you set it, `max_supervisor_turns` follows the plan's size: 4 per task, and at least 40. Tasks the supervisor adds count.
- A turn started only by your answers or instructions is not charged to either limit. A turn that also handles something else, such as a failed task, is charged. As a safeguard, one plan runs at most 100 uncharged turns.

The plan page and `get_plan` show the charged turns against the limit in force, and your turns separately.

`max_added_tasks` limits the tasks the supervisor adds to a plan on its own. Past it, it asks you.

- Unless you set it, the limit is the number of tasks the plan started with, and at least 10.
- Tasks added in a turn for your instructions alone do not count and are not held back. With `max_added_tasks = 0` the supervisor asks even then.

The plan page and `get_plan` show the tasks it added on its own against the limit.

## Settings

All keys are optional and apply on the next worker reload.

```toml
[orchestrator]
conformance_review = true
max_supervisor_turns = 60 # unset: sized to the plan
max_turns_per_task = 5
max_auto_retries = 3
max_added_tasks = 15 # unset: sized to the plan
```

| Key                    | Default                       | What it does                                                                                  |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------------- |
| `conformance_review`   | `true`                        | Check each finished plan task's PR against its brief and the contract, and open PRs against each other. |
| `max_supervisor_turns` | 4 per plan task, at least 40  | Turns the supervisor may start on its own for one plan. `0` makes it always ask.               |
| `max_turns_per_task`   | `5`                           | Turns it may start on its own for one task.                                                    |
| `max_auto_retries`     | `3`                           | Automatic retries after a temporary failure. `0` turns them off.                              |
| `max_added_tasks`      | one per original task, at least 10 | Tasks the supervisor may add to one plan on its own. `0` makes it always ask. |
| `harness`              | the dashboard assistant's one | Agent that runs supervisor turns: **Claude Code** or **Codex**. Defaults to `[assistant] harness`, then your `AGENT_HARNESS` chain. |

## Troubleshooting

| Symptom                                           | Fix                                                                                                         |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A question says a supervisor turn could not run   | The agent sandbox is missing. Set one up, or `[assistant] allow_unsandboxed = true` ([assistant setup](dashboard-assistant.md)). |
| The plan does not move and shows "paused"         | Press **Resume supervisor**.                                                                                |
| An instruction is refused                         | The plan is a draft, ended, or paused. Enqueue or resume it first.                                          |
| The plan stays active though every task finished  | It waits for an open question; answer it.                                                                   |
| A task shows no conformance verdict               | The review was off, the task opened no PR, or the diff could not be read: see the plan's timeline. It names the credentials tried: check that they can read the repository. |
