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
- Missing: `--file -` (unit tests only). `pause`, `resume`, `cancel`, `questions`, and `answer` are covered by the two rows added below (`e2e-orchestrator-plan-pause-resume`, `e2e-orchestrator-cli-questions-answer`).
- Last reviewed: 2026-12-22

### Plan thread report: final result of a plan proposed from a T3 Code thread

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-thread-report.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-thread-report.test.ts` from `packages/e2e`): `worker plans propose --file` with `T3CODE_THREAD_ID`, `T3CODE_CLI_PATH`, and `T3CODE_HOME`, then `enqueue` from a shell without them (the proposer's thread is kept); one run to completion; exactly `thread show <id> --json` then `thread send <id> -` for the plan and nothing for its two tasks; a `plan_thread_reports` row `end` marked `sent`; an `Outcome: completed (2 of 2 tasks done)` message under 4,000 characters with a GitHub-style token in the plan title redacted; the `t3` child seeing only `T3CODE_HOME`, not the decoy in the worker env or the thread variables; no second send after further reporter passes. A second scenario uses MCP `propose_plan` with `thread_id` on a server that has no `T3CODE_THREAD_ID`.
- Missing: The 4,000-character cap with a plan large enough to be truncated (unit tests only; running that many tasks is too slow), a plan that ends `blocked` (needs a failed task and a supervisor turn), and a held-then-sent plan message (the hold is only seen ending in a drop).
- Last reviewed: 2026-12-19

### Plan thread report: questions and blockers

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-thread-report.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-thread-report.test.ts` from `packages/e2e`): a cancelled dependency sends one `needs a decision` message carrying the question id, text, options, and the `answer_plan_question` hint, and no separate blocker message (one outbox row `question:<id>`); `cancel_plan` afterwards adds no message. A question dismissed through `worker plans dismiss` while the thread was holding it (a pending question on the thread) ends as `dropped`, with no send and no second `thread show`.
- Missing: A question answered (not dismissed) before delivery, and a blocker with no rule question (`blocked:<digest>` rows). Observed (unconfirmed intent): a plan cancelled with `cancel_plan` gets no final message in the thread (the cancelled outcome is skipped in `plan-notifications.ts`), so the thread hears only the question.
- Last reviewed: 2026-12-19

### Plan thread opt-out: `--no-notify-thread`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-thread-report.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-thread-report.test.ts` from `packages/e2e`): a plan proposed from a thread and enqueued with `--no-notify-thread` completes with no outbox row and no `t3` call; a plan proposed with `--no-notify-thread` and then enqueued from a thread also records none; a third plan on another thread still reports, which shows the reporter ran and that only that thread was ever contacted.
- Missing: `notify_thread: false` through MCP (`propose_plan`, `enqueue_plan`) and opting out a plan that already has unsent messages (unit tests only).
- Last reviewed: 2026-12-19

### e2e-orchestrator-plan-pause-resume: a paused supervisor ignores new events and handles them once after resume

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-pause-resume.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-pause-resume.test.ts` from `packages/e2e`): a two-task plan paused with `worker plans pause --json` before `a` is cancelled; while a never-paused control plan on the same worker gets its question, and for 12 s more (the supervisor passes every 5 s), the paused plan has no question, no `dependents_blocked` or `question_asked` event, no `plan_question` notification, and `plans show --json` reports `paused: true`. MCP `resume_plan` then yields exactly one rules question about `a` and one notification, still one 12 s later, with `paused`, `resumed`, `dependents_blocked`, `question_asked` in that order. Repeated `pause` (CLI and MCP) and repeated `resume` report `changed: false`; `pause` and `resume` on a draft or cancelled plan exit 1 with `invalid_arguments`, and an unknown plan with `not_found`
- Missing: Events other than a cancelled dependency while paused (failed tasks, retries, supervisor turns, instructions), and dashboard pause and resume.
- Last reviewed: 2026-12-22

### e2e-orchestrator-cli-questions-answer: `worker plans questions`, `answer`, and `cancel` against a running worker

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-pause-resume.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-pause-resume.test.ts` from `packages/e2e`): `questions --json` lists the open rules question with its options; `answer --json` with an unknown question id fails with `not_found`, the real one succeeds as `answeredBy: "cli"`, and a second answer fails with `conflict`; the question leaves the open list, appears under `--status answered` with the answer, and its notification is resolved; `cancel --json` withdraws the pending dependent, which never ran
- Missing: The supervisor turn an answer starts (Priority 21): the plan is paused while it is answered and cancelled right after. `--answer` acceptance of review gaps (Priority 22).
- Last reviewed: 2026-12-22

### e2e-orchestrator-supervisor-turn-retry: a failed task's supervisor turn retries it through the plan MCP tools

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-turn.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-turn.test.ts` from `packages/e2e`): the first run of `a` fails; the worker starts the harness CLI with its stream-json and `--mcp-config --strict-mcp-config` flags, and the scripted agent connects to the server in that file, lists the tools, reads the plan with `get_plan` (`a` failed, `b` pending) and calls `retry_task`. Exactly one turn, its retry and reason and closing text on the timeline, `a` failed then succeeded, `b` run afterwards, the rules question no longer open, a completed plan with one `plan_report` notification. A second scenario calls the refused `cancel_task` on `b`: `b` stays pending and unrun, and one supervisor question and one `action_refused` event are recorded. A third calls `ask_question` with a valid and an invalid recommendation: both questions are recorded, and the valid one shows in `plans show --json`, `plans questions`, and the notification body
- Missing: `update_task` on a failure, `add_plan_dependency`, `add_plan_task`, `amend_contract`, turn caps, a failed or usage-limited turn, the turn after an answer, the Codex harness, and turns under a real sandbox (the workspace sets `[assistant] allow_unsandboxed = true`). Observed (unconfirmed intent): supervisor turns ignore `AGENT_CLI_PATH` (only `CLAUDE_CODE_CLI_PATH` or `CLAUDE_CLI_PATH` redirects them), so a worker whose task runs use `AGENT_CLI_PATH` starts the `claude` on `PATH` for its turns; `docs/code/agent-harness.md` says `AGENT_CLI_PATH` applies to the first harness of the chain
- Last reviewed: 2026-12-23

### e2e-orchestrator-instruct-supervisor: `worker plans instruct` starts a turn and stores its reply

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-turn.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-turn.test.ts` from `packages/e2e`): with `a` held running, `worker plans instruct --message --json` is refused on a draft plan and a paused plan (`conflict`) and for a blank message (`invalid_arguments`), with no turn and no stored instruction; the accepted one starts one turn whose prompt contains the message, the agent rewrites the pending brief with `update_task`, and `plans show --json` has its closing text as the reply, one person turn, no charged turn, and no question
- Missing: The `instruct_plan_supervisor` MCP tool and the dashboard route, an instruction given while a turn is running, and an instruction the turn does not act on
- Last reviewed: 2026-12-23

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 21: Supervisor turns (`gap`): added dependency or fix-up task, contract amendment, a brief rewrite after a failure, turn caps, and answering a question. Retry and a refused call are covered; the scriptable supervisor harness is `helpers/fake-supervisor-agent.ts`.
- Priority 22: Conformance review (`gap`): verdicts and the follow-up turn need the scriptable supervisor harness plus a fake `gh pr diff`. The path where the diff cannot be read and the timeline records it may be testable offline without the harness verdict.
- Priority 23: Temporary-failure auto-retry (`gap`): backoff starts at one minute, so it needs a slow test or a clock control.
- Priority 24: Usage-limit waits (`gap`) for plan tasks and the supervisor.
- ~~Priority 25: `pause_plan` and `resume_plan` (`gap`), including events handled after resume.~~
- Priority 26: `instruct_plan_supervisor` (`gap`): the CLI reply and refusals are covered; the MCP tool itself is not.

## Test notes

### Orchestrator plan lifecycle

`tests/local/orchestrator-plan-lifecycle.test.ts` holds three scenarios (lifecycle, blocked dependency and cancel, refusals). Each uses a temporary workspace with a local bare remote, a real `devintern worker` with the deterministic agent (not started for the refusals), and `devintern mcp` over stdio. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

The workspace sets `[orchestrator] conformance_review = false` and runs tasks without `--create-pr`, so a successful dependency has nothing to merge and the default `merged` mode settles offline. No scenario fails a task or answers a question, so no supervisor turn starts. Shared setup and plan readers are in `helpers/plans.ts`, which also removes the temporary directory and reports anything left behind.

### Orchestrator plan thread report

`tests/local/orchestrator-plan-thread-report.test.ts` holds five scenarios (completion from the CLI, completion from MCP `thread_id`, question message, dropped question, opt-outs). It uses the plan fixture (`helpers/plans.ts`) with `helpers/plan-thread.ts`, which adds `providers/fake-t3-cli.ts` as `T3CODE_CLI_PATH`. The thread variables go only to the CLI call that proposes or enqueues; a decoy `T3CODE_TOKEN` sits in the worker's environment. Waits use the reporter's `reported plan` log line and the `plan_thread_reports` rows; a short fixed pause after each result only proves that no further message follows. The dropped-question scenario waits for the reporter's 30 s retry backoff, so the file takes about two minutes. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator plan pause, resume, and CLI answers

`tests/local/orchestrator-plan-pause-resume.test.ts` holds three scenarios: pause and resume around a cancelled dependency (with a never-paused control plan as the positive control), refusals on draft, cancelled, and unknown plans, and `questions`, `answer`, and `cancel` from the CLI with the worker running. It uses the plan fixture (`helpers/plans.ts`) and only the supervisor's rules layer. An answer would queue a supervisor turn, so the plan is paused before it is answered and then cancelled, and the fake agent is never invoked. The first scenario waits two 12 s quiet periods. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator supervisor turns

`tests/local/orchestrator-supervisor-turn.test.ts` holds four scenarios: a retried failure, a refused `cancel_task`, two `ask_question` calls with a valid and an invalid recommendation, and a CLI instruction with its refusals. `helpers/supervisor-script.ts` installs `helpers/fake-supervisor-agent.ts` as the workspace's `claude`: it answers a supervisor turn from a JSON script (`E2E_SUPERVISOR_SCRIPT`) over the turn's real MCP socket bridge, logs each call, and hands every other invocation to `fake-agent.ts`. The fixture puts it first on `PATH` and in `CLAUDE_CLI_PATH`, so an installed Claude Code is never started. Each scenario includes a 12 s quiet period. It needs no credentials or network, but it must be able to listen on a Unix socket: where an agent sandbox refuses that, all four scenarios skip and say so (in CI they fail instead). They also skip when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```
