# Orchestrator e2e coverage

Scope: orchestrator plans (`docs/code/orchestrator.md`): the `devintern mcp` plan tools, plan enqueue, the plan supervisor inside the worker, conformance review, the final report, plan notifications, and the plan read surfaces.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Plan lifecycle: propose_plan, enqueue_plan, dependency-ordered runs, completion, final report, plan_report notification

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-lifecycle.test.ts` (`bun run --filter @devintern/e2e test`): a warning-free two-task draft (`b` depends on `a`), enqueue and a no-op re-enqueue with no duplicate rows, the shared contract in both stored briefs and both agent prompts, an `active` plan while no worker runs, `b` waiting while `a` runs and starting after it finished, the worker writing the report and `plan_report` notification itself (seen before any `wait_for_plan` could publish them), `completed` through `get_plan`, `worker plans show --json`, and `wait_for_plan`, a report naming the goal and both tasks, and exactly one `plan_report` inbox notification after later supervisor passes
- Missing: Stacked and merge-waiting plan tasks that open real PRs (the offline run delivers no PR, so `merged` mode is satisfied by "nothing to deliver"), cross-repo plans, dashboard Enqueue (`POST /api/plans/:id/enqueue`), and delivery of `plan_report` to Slack, email, or a webhook. Observed (unconfirmed intent): plan enqueue ignores `[defaults] dependency_mode` and uses only the task's `dependencyMode` or the repo's default (found in `plans/enqueue-plan.ts`, not exercised by a test), while `docs/code/delegation-dependencies.md` calls that key the workspace default.
- Last reviewed: 2026-12-07

### Supervisor rules: cancelled dependency blocks dependents and opens a question; cancel_plan withdraws pending tasks and writes the report once

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-lifecycle.test.ts` (`bun run --filter @devintern/e2e test`): `a` cancelled with `cancel_task` before the worker starts, `b` blocked and never run, one open rules question with its options (`get_plan`, `list_plan_questions`), one `plan_question` and one `plan_blocked` notification, then `cancel_plan` withdrawing `b`, a `cancelled` plan with one report and one `plan_report` notification (also after a repeated `cancel_plan`), and `wait_for_plan` returning at once with the report
- Missing: Failed (not cancelled) dependencies, which start a supervisor turn. Observed (unconfirmed intent): after `cancel_plan` the rules question stays `open` and its `plan_question` and `plan_blocked` notifications stay unresolved, so `wait_for_plan` reports `reason: "question"` for the cancelled plan unless `afterQuestionId` skips it.
- Last reviewed: 2026-12-07

### propose_plan rejections and enqueue_plan with allow_direct_delegation = false

- Surface: `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-lifecycle.test.ts` (`bun run --filter @devintern/e2e test`): unregistered repo, unknown `dependsOn`, cycle, and a brief over 20,000 characters only once the contract is appended, each with its error and no stored plan; a thin brief stored as a draft with both clarity warnings; `enqueue_plan` refused with `allow_direct_delegation = false` and nothing queued
- Missing: The same-file overlap warning and rejections for cross-repo dependencies on hosts whose merges cannot be observed (unit tests only).
- Last reviewed: 2026-12-07

### Plan read surfaces: `worker plans`, `worker plans show`, and `/api/plans` parity

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-read-commands.test.ts` (`bun run --filter @devintern/e2e test`): empty list before a database exists, CLI and route parity for a draft plan with the worker running, text output with the worker stopped, a bad `--status`, and an unknown plan id
- Missing: Route parity for active, completed, and cancelled plans.
- Last reviewed: 2026-12-07

### CLI plan actions: `worker plans propose`, `enqueue`, and `wait`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-lifecycle.test.ts` (`bun run --filter @devintern/e2e test`): `propose --file`, `wait` refused on a draft with its next steps, a mistyped action, `enqueue` behind a leading `--workspace` with `allow_direct_delegation = false`, `wait` timing out and then returning `completed` with the report, and `instruct` refused on the completed plan
- Missing: `pause`, `resume`, `cancel`, `questions`, and `answer` through the CLI, and `--file -` (unit tests only).
- Last reviewed: 2026-12-08

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 21: Supervisor turns (`gap`): retry, brief rewrite, added dependency or fix-up task, contract amendment, turn caps, and answering a question. Prerequisite: a scriptable supervisor harness that can call the supervisor tools offline.
- Priority 22: Conformance review (`gap`): verdicts and the follow-up turn need the scriptable supervisor harness plus a fake `gh pr diff`. The path where the diff cannot be read and the timeline records it may be testable offline without the harness verdict.
- Priority 23: Temporary-failure auto-retry (`gap`): backoff starts at one minute, so it needs a slow test or a clock control.
- Priority 24: Usage-limit waits (`gap`) for plan tasks and the supervisor.
- Priority 25: `pause_plan` and `resume_plan` (`gap`), including events handled after resume.
- Priority 26: `instruct_plan_supervisor` (`gap`): refusals are offline-testable; the reply needs the scriptable supervisor harness.

## Test notes

### Orchestrator plan lifecycle

`tests/local/orchestrator-plan-lifecycle.test.ts` holds three scenarios (lifecycle, blocked dependency and cancel, refusals). Each uses a temporary workspace with a local bare remote, a real `devintern worker` with the deterministic agent (not started for the refusals), and `devintern mcp` over stdio. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

The workspace sets `[orchestrator] conformance_review = false` and runs tasks without `--create-pr`, so a successful dependency has nothing to merge and the default `merged` mode settles offline. No scenario fails a task or answers a question, so no supervisor turn starts. Shared setup and plan readers are in `helpers/plans.ts`, which also removes the temporary directory and reports anything left behind.
