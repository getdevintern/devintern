# Orchestrator e2e coverage

Scope: orchestrator plans (`docs/code/orchestrator.md`): the `devintern mcp` plan tools, plan enqueue, the plan supervisor inside the worker, conformance review, the final report, plan notifications, and the plan read surfaces.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Plan lifecycle: propose_plan, enqueue_plan, dependency-ordered runs, completion, final report, plan_report notification

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-lifecycle.test.ts` (`bun run --filter @devintern/e2e test`): a warning-free two-task draft (`b` depends on `a`), enqueue and a no-op re-enqueue with no duplicate rows, the shared contract in both stored briefs and both agent prompts, an `active` plan while no worker runs, `b` waiting while `a` runs and starting after it finished, the worker writing the report and `plan_report` notification itself (seen before any `wait_for_plan` could publish them), `completed` through `get_plan`, `worker plans show --json`, and `wait_for_plan`, a report naming the goal and both tasks, and exactly one `plan_report` inbox notification after later supervisor passes
- Missing: Cross-repo plans and delivery of `plan_report` to Slack, email, or a webhook. Observed (unconfirmed intent): plan enqueue ignores `[defaults] dependency_mode` and uses only the task's `dependencyMode` or the repo's default (found in `plans/enqueue-plan.ts`, not exercised by a test), while `docs/code/delegation-dependencies.md` calls that key the workspace default. Plan tasks that open PRs and dashboard Enqueue have their own rows below (`e2e-orchestrator-plan-merged-prs`, `e2e-orchestrator-conformance-diff-unreadable`, `e2e-orchestrator-dashboard-enqueue`).
- Last reviewed: 2026-12-24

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
- Missing: Events other than a cancelled dependency while paused (failed tasks, retries, supervisor turns, instructions). Dashboard pause and resume are covered by `e2e-orchestrator-dashboard-enqueue`.
- Last reviewed: 2026-12-24

### e2e-orchestrator-cli-questions-answer: `worker plans questions`, `answer`, and `cancel` against a running worker

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-pause-resume.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-pause-resume.test.ts` from `packages/e2e`): `questions --json` lists the open rules question with its options; `answer --json` with an unknown question id fails with `not_found`, the real one succeeds as `answeredBy: "cli"`, and a second answer fails with `conflict`; the question leaves the open list, appears under `--status answered` with the answer, and its notification is resolved; `cancel --json` withdraws the pending dependent, which never ran
- Missing: The turn an answer starts is not exercised here (the plan is paused while it is answered and cancelled right after); see `e2e-orchestrator-supervisor-turn-cap`. `--answer` acceptance of review gaps (Priority 22).
- Last reviewed: 2026-12-27

### e2e-orchestrator-supervisor-turn-retry: a failed task's supervisor turn retries it through the plan MCP tools

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-turn.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-turn.test.ts` from `packages/e2e`): the first run of `a` fails; the worker starts the harness CLI with its stream-json and `--mcp-config --strict-mcp-config` flags, and the scripted agent connects to the server in that file, lists the tools, reads the plan with `get_plan` (`a` failed, `b` pending) and calls `retry_task`. Exactly one turn, its retry and reason and closing text on the timeline, `a` failed then succeeded, `b` run afterwards, the rules question no longer open, a completed plan with one `plan_report` notification. A second scenario calls the refused `cancel_task` on `b`: `b` stays pending and unrun, and one supervisor question and one `action_refused` event are recorded. A third calls `ask_question` with a valid and an invalid recommendation: both questions are recorded, and the valid one shows in `plans show --json`, `plans questions`, and the notification body
- Missing: A failed turn, the Codex harness, and turns under a real sandbox (the workspace sets `[assistant] allow_unsandboxed = true`). Turn caps, plan repairs, the turn after an answer, and a usage-limited turn have their own rows below.
- Last reviewed: 2026-12-27

### e2e-orchestrator-instruct-supervisor: `worker plans instruct` starts a turn and stores its reply

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-turn.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-turn.test.ts` from `packages/e2e`): with `a` held running, `worker plans instruct --message --json` is refused on a draft plan and a paused plan (`conflict`) and for a blank message (`invalid_arguments`), with no turn and no stored instruction; the accepted one starts one turn whose prompt contains the message, the agent rewrites the pending brief with `update_task`, and `plans show --json` has its closing text as the reply, one person turn, no charged turn, and no question
- Missing: The `instruct_plan_supervisor` MCP tool and the dashboard route, an instruction given while a turn is running, and an instruction the turn does not act on
- Last reviewed: 2026-12-23

### e2e-orchestrator-plan-merged-prs: a `merged` plan task waits for its dependency's PR to merge, then opens its own

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-prs.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-prs.test.ts` from `packages/e2e`): `a` opens a PR on the default branch; while it is open, and 12 s later, `get_plan` shows `b` pending with `<key> PR #<n> not merged`, and `b` has no run and no PR; after the merge `b` branches from the squash commit and opens a PR on the default branch, not a stacked one. One `completed` event, one report and one `plan_report` notification, still one 12 s later; the report names both PRs as `(merged)` and `(open)` and lists the open one as a follow-up; no supervisor turn
- Missing: A plan dependency whose PR is closed without merging, cross-repo plans, and auto-merge of plan PRs
- Last reviewed: 2026-12-24

### e2e-orchestrator-conformance-diff-unreadable: the default review is skipped with a reason when the PR diff cannot be read

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-prs.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-plan-prs.test.ts` from `packages/e2e`): `conformance_review` is not set, so its default applies. In a stacked two-task plan (`b`'s PR is based on `a`'s branch) the worker runs `gh pr diff <PR url>` once per PR with the `[repos.env]` token and not the worker's own. Each task gets one `conformance_skipped` event whose reason says the diff could not be read, names `GITHUB_TOKEN from repo fixture [repos.env]`, and shows the token `gh` printed as `***`. No verdict, no question, no reviewer or supervisor turn, and the plan completes with both tasks `not reviewed`. Neither token appears in the worker log, MCP output, plan document, or notifications
- Missing: Team, `env_file`, worker-token and `gh` login credentials (unit tests only), and paired interface reviews
- Last reviewed: 2026-12-24

### e2e-orchestrator-dashboard-enqueue: a plan the agent may not enqueue is enqueued, paused, and resumed from the dashboard API

- Surface: `devintern dashboard` API / `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-dashboard-enqueue.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-dashboard-enqueue.test.ts` from `packages/e2e`): with `allow_direct_delegation = false`, `enqueue_plan` is refused and the plan stays a draft with an empty queue; `enqueue`, `pause` and `resume` on an unknown plan id return 404 and change nothing; `POST /api/plans/:id/enqueue` activates the plan; a second POST returns the same tasks with `alreadyEnqueued: true` and queues nothing more; `pause` and `resume` move `supervisor.state` in `get_plan` from `idle` to `paused` and back; the worker then runs `a` before `b` and completes the plan with no supervisor turn
- Missing: The Enqueue button itself (browser), the worker-embedded dashboard for these routes, `act` access refusals, and the dashboard's cancel, instruct, answer and dismiss routes
- Last reviewed: 2026-12-24

### e2e-orchestrator-conformance-gaps-turn: a `gaps` verdict starts one supervisor turn that settles it

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-conformance-review.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-conformance-review.test.ts` from `packages/e2e`): `conformance_review` is not set, so its default applies. A one-task plan opens a PR and the scripted reviewer answers `gaps` with one `met` and one `missing` item. One `conformance_verdict` event holds the verdict and items; exactly one supervisor turn follows (trigger `conformance_gaps`), its prompt names the PR and the unmet requirement, and it calls `accept_verdict` with a reason. The plan completes; the timeline, the task in `plans show --json` (verdict and `accepted` decision), and the report agree, and the report lists no unresolved finding. Still one review and one turn 12 s later
- Missing: Settling gaps with a question (and `--answer` acceptance), turn caps, a re-review after a follow-up task finishes, paired interface reviews, other harnesses, and turns under a real sandbox. The reviewer's judgment is scripted, and a fake `gh` cannot detect changes in the real CLI or GitHub
- Last reviewed: 2026-12-26

### e2e-orchestrator-conformance-conforms: a `conforms` verdict is recorded and starts no turn

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-conformance-review.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-conformance-review.test.ts` from `packages/e2e`): the stub `gh` serves a diff of about 300 KB for `gh pr diff <PR url>`, called once with the `[repos.env]` token and not the worker's own. The reviewer's `pr.diff` equals it byte for byte, including a marker near the end, and is gone after the turn. The reviewer's only tool is `get_plan`; its `amend_contract` and `ask_question` calls fail and change nothing. The verdict is on the timeline, the task, and the report, with no supervisor turn and no question. Neither token appears in the reviewer's prompt, worker log, plan document, report, or notifications, and the refusing proxy saw no request
- Missing: A report too long for the prompt (handed over as `report.md`), and real `gh` output (a fake cannot detect provider drift). Observed (unconfirmed intent): only `pr.diff` is removed after a review; the empty turn directory `<workspace>/orchestrator/<planId>/` stays
- Last reviewed: 2026-12-25

### e2e-orchestrator-conformance-unusable-answer: an invalid reviewer answer is recorded and the task stays not reviewed

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-conformance-review.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-conformance-review.test.ts` from `packages/e2e`): two plans on one worker, one answered with prose and one with well-formed JSON whose verdict is unknown. Each gets one `conformance_failed` event with the PR and the reason, no verdict, no question, no supervisor turn, and no second review; both complete with the task `not reviewed` in the report
- Missing: A review turn that fails or hits a usage limit, and the other schema refusals (unknown keys, a verdict that contradicts its items; unit tests only)
- Last reviewed: 2026-12-25

### e2e-orchestrator-fixup-task: a `violates_contract` verdict leads to one fix-up task that runs, opens its PR, and finishes the plan

- Surface: `devintern worker` surface / `devintern mcp`
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-repair.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-repair.test.ts` from `packages/e2e`): with `max_added_tasks = 1`, the scripted reviewer answers `violates_contract` for `a`. Exactly one supervisor turn starts, its prompt names the broken rule, and it calls `add_plan_task` twice. The first adds `fix-1` once; it runs, commits its own file, and opens a PR stacked on `a`'s. The second is refused with a readable error that names the limit, adds no task or queue row, and records a question that keeps the plan `active` until `worker plans dismiss`. The timeline, `get_plan` (the `follow_up` decision on `a`), and the report name the fix-up and its reason; the report keeps `a`'s verdict, says its findings were addressed by `fix-1`, and lists none as unresolved; the plan completes and `a` is not reviewed again for its own fix
- Missing: `add_plan_task` in a turn for a person's instruction (not capped), `max_added_tasks = 0`, a fix-up that fails, a re-review of other tasks after a fix-up finishes, and live behavior: the reviewer and supervisor are scripted and the fake `gh` and GitHub cannot detect provider or agent CLI drift
- Last reviewed: 2026-12-26

### e2e-orchestrator-amend-contract: `amend_contract` reaches pending tasks' briefs and re-reviews finished tasks whose PR is open

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-repair.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-repair.test.ts` from `packages/e2e`): `b` uses `dependencyMode: "merged"`, so it is pending while a `gaps` verdict on `a` starts a turn that calls `amend_contract`. `a`'s open PR is reviewed again with the new contract and not the old one; the `conforms` verdict replaces the old one, with `contract amended` as the reason on the timeline. After the PR is merged, `b`'s agent prompt carries the new contract once and not the old text. Three reviews and one turn in total, still 12 s after the report
- Missing: A re-review that finds gaps, a task that started before the amendment (`skipped`), merged or closed PRs being skipped, `conformance_review = false`, and live agent or GitHub behavior (scripted agent, fake `gh` and GitHub)
- Last reviewed: 2026-12-26

### e2e-orchestrator-partial-with-pr: a task that reports `partial` and has a PR counts as delivered

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-repair.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-repair.test.ts` from `packages/e2e`): only `a` reports `partial` and it opens a PR; `b` runs stacked on it with no `dependents_blocked` event and no question. One supervisor turn (trigger `partial`) sees the caveat and accepts it, and the report lists the caveat under `a` only. `conformance_review` is off
- Missing: A `merged` dependent waiting for the partial PR's merge, a partial PR closed unmerged, a turn that acts on the caveat instead of accepting it, and live agent behavior (the report is scripted)
- Last reviewed: 2026-12-26

### e2e-orchestrator-supervisor-turn-cap: past `max_turns_per_task` the supervisor asks, and an answer starts a turn

- Surface: `devintern worker` supervisor
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-limits.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-limits.test.ts` from `packages/e2e`): with `max_turns_per_task = 1`, the first failure of a task starts a turn that retries it; the second starts none (still 12 s later), records one `supervisor_capped` event, and opens a rules question that names the limit. `worker plans answer` starts one more turn whose prompt holds the answer; it retries the task, the plan completes, and the counts stay at one charged turn and one person turn
- Missing: The per-plan `max_supervisor_turns` cap (including `0`) and the 100 person-turn ceiling. The scripted agent cannot detect agent CLI drift, so live behavior is unproven. Observed (unconfirmed intent): when the retried task fails again with the same message while the turn that retried it is still running, the second failure is lost. Its trigger is deduplicated against the one that turn still holds, both are marked handled when the turn ends, and the plan completes with a failed task, no `supervisor_capped`, and no question (`addTrigger` in `state/plan-supervision.ts`). Reproduced with the built CLI; the test avoids it by holding the second failure until the turn has ended
- Last reviewed: 2026-12-27

### e2e-orchestrator-supervisor-plan-repair: a turn rewrites a pending brief and adds a dependency

- Surface: `devintern worker` supervisor / plan MCP tools
- Status: `default`
- Evidence: `tests/local/orchestrator-supervisor-limits.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-limits.test.ts` from `packages/e2e`): `a` fails once; `b` and `c` depend on it, with two agent slots. The turn rewrites `b`'s brief with `update_task` and makes `b` wait for `c`. A second `add_plan_dependency` that would make a cycle and an `update_task` on the already run `a` return errors, ask nothing, and change nothing. After `a` succeeds, `b` stays unrun for 12 s while `c` is held, then starts after `c` finished, with the new brief and not the old one
- Missing: `update_task` on a running or succeeded task, and a dependency that the task's own dependency check refuses. The scripted agent cannot detect agent CLI drift, so live behavior is unproven
- Last reviewed: 2026-12-27

### e2e-orchestrator-supervisor-usage-limit: a usage-limited turn costs nothing and runs once after the limit

- Surface: `devintern worker` supervisor
- Status: `partial`
- Evidence: `tests/local/orchestrator-supervisor-limits.test.ts` (`bun run --filter @devintern/e2e test`; single file: `bun test tests/local/orchestrator-supervisor-limits.test.ts` from `packages/e2e`): the first turn's CLI prints a usage-limit line on stderr and exits 1. The plan records `supervisor_waiting` from the turn and again from a later pass, shows `usage_limited`, spends no turn, and starts none for 12 s. After `worker harness clear-limit claude-code`, one turn handles the same failure and the plan completes with one charged turn
- Missing: A window that expires by itself, Codex, and the limit form Claude Code emits in `stream-json` output. The fake cannot detect provider or agent CLI drift, so live behavior is unproven. Observed (unconfirmed intent): a supervisor turn does not detect that `stream-json` form. With the captured output `packages/agent-harness/tests/fixtures/usage-limits/claude-code/five-hour-limit-events.json` as the turn's stdout, the turn is counted, recorded as `supervisor_turn_done` with the limit message as its reason, no `supervisor_waiting` is recorded, and the person gets a "changed nothing" question. `assistant/harness-turn.ts` classifies the raw output as text instead of using the harness's event classifier. Reproduced with the built CLI; not asserted by a test
- Last reviewed: 2026-12-27

### e2e-orchestrator-temporary-failure-retry: a 503 is retried after its wait, without a turn or a question

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-auto-retry.test.ts`: the agent stops on `API Error: 503 Service Unavailable`; one `retry_scheduled` event with that reason and `retry 1 of 3 in 60s`; no `needs_judgment`, turn, or question; another queued task runs while the retried one stays pending, also 20 s before the wait ends; past it the task runs once more and succeeds, its dependent runs, and the completed plan's report names the retry
- Missing: The other temporary causes (network errors, a harness that will not start, a worker restart) and the growing wait of later retries. The failure is a fake agent's output, so a change in how a real provider or CLI words a 5xx is not detected.
- Last reviewed: 2026-12-28

### e2e-orchestrator-auto-retry-limit: `max_auto_retries` stops retrying and hands the failure to a turn

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/orchestrator-auto-retry.test.ts`, once with `1` and once with `0`: exactly that many retries of a cause that persists (none later, with the clock an hour ahead), the dependent blocked and never run, and one turn whose briefing says the automatic retries are used up. Skips where Unix sockets are refused
- Missing: Larger limits. A fake agent cannot detect provider drift. Not yet seen passing as a whole: written where Unix sockets are refused, so only the steps before the turn's reply were run (on 2026-12-28); the briefing assertions have not run.
- Last reviewed: 2026-12-28

### e2e-orchestrator-max-supervisor-turns: past the per-plan cap the supervisor asks instead of acting

- Surface: `devintern worker` surface / `devintern worker plans`
- Status: `default`
- Evidence: `tests/local/orchestrator-plan-turn-cap.test.ts`. With `0`: a real failure, an answer, and `worker plans instruct` each start no turn and record a question naming the limit; charged and person turns stay 0. With `1`: the first failing task uses the turn, the second asks, and the answer's turn retries it and counts as a person turn, not a charged one (skips where Unix sockets are refused)
- Missing: The default limit sized to the plan and the 100 uncharged-turn ceiling. A fake agent cannot detect provider drift. The `1` scenario is not yet seen passing as a whole: written where Unix sockets are refused, so its steps after the first turn's reply that need that turn or the answer's turn have not all run. Observed (unconfirmed intent): with `0`, answering the cap's question only records the same kind of question again. The settings table says `0` makes the supervisor always ask, but "Questions" says an answer goes to the next supervisor turn, which starts right away.
- Last reviewed: 2026-12-28

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- ~~Priority 21: Supervisor turns (`gap`): the per-plan `max_supervisor_turns` cap, covered by `e2e-orchestrator-max-supervisor-turns`. The per-task cap, an added dependency, a brief rewrite, answering a question, retry, a refused call, a fix-up task, and a contract amendment are covered; the scriptable supervisor harness is `helpers/fake-supervisor-agent.ts`.~~
- ~~Priority 22: Conformance review (`gap`): verdicts and the follow-up turn need the scriptable supervisor harness plus a fake `gh pr diff`. The path where the diff cannot be read is covered by `e2e-orchestrator-conformance-diff-unreadable`; verdicts still need an agent turn.~~
- ~~Priority 23: Temporary-failure auto-retry (`gap`): backoff starts at one minute, so it needs a slow test or a clock control. Covered by `e2e-orchestrator-temporary-failure-retry` and `e2e-orchestrator-auto-retry-limit`.~~
- Priority 24: Usage-limit waits (`gap`) for plan tasks. A usage-limited supervisor turn is covered by `e2e-orchestrator-supervisor-usage-limit`.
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

### Orchestrator plan pull requests

`tests/local/orchestrator-plan-prs.test.ts` holds two scenarios: a `merged` dependency that waits for a real merge, and the default conformance review when the PR diff cannot be read. `helpers/github-plans.ts` runs the plan fixture on `GitHubOfflineWorker` with the multi-PR fake (`providers/fake-github-stacked-pulls.ts`) and a local bare remote. The repository's `[repos.env]` token is the only one the fake accepts; the worker's own `GITHUB_TOKEN` differs. A stub `gh` is first on `PATH`, logs its arguments and which token it had (never the value), prints that token to stderr, and exits 1, so a real `gh` never runs. The review stops at the unreadable diff, before its agent turn, so the file needs neither a Unix socket nor `[assistant] allow_unsandboxed`. The file takes about a minute, 36 s of it quiet periods. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator conformance review

`tests/local/orchestrator-conformance-review.test.ts` holds three scenarios: a `gaps` verdict and its supervisor turn, a `conforms` verdict on a large diff, and two unusable answers. It uses the pull request fixture (`helpers/github-plans.ts`), whose stub `gh` serves the diff given to `serveDiff` and otherwise keeps failing with HTTP 403, and the scripted agent (`helpers/fake-supervisor-agent.ts`), which answers reviews from the script's `reviews` and logs them apart from supervisor turns. Plans have one task, so no paired review runs. Each scenario ends with a 12 s quiet period. It needs no credentials or network, but it must be able to listen on a Unix socket: where an agent sandbox refuses that, all three scenarios skip and say so (in CI they fail instead). They also skip when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator plan repair

`tests/local/orchestrator-supervisor-repair.test.ts` holds three scenarios: a fix-up task added after a `violates_contract` verdict (with the added-task limit reached), a contract amendment with its re-review and the pending task's new prompt, and a `partial` result with a PR. It uses `helpers/supervised-pr-plans.ts` (shared with the conformance review tests): the pull request fixture with the scripted agent, a stub `gh pr diff`, and a refusing proxy. `E2E_AGENT_PARTIAL_STACK=<token>` makes `fake-agent.ts` report `partial` for that stack task only. The file takes about two minutes. It needs no credentials or network, but it must be able to listen on a Unix socket: where an agent sandbox refuses that, all three scenarios skip and say so (in CI they fail instead). They also skip when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator dashboard Enqueue

`tests/local/orchestrator-dashboard-enqueue.test.ts` holds one scenario on the plan fixture (`helpers/plans.ts`, no PRs) and a standalone `devintern dashboard` on a free loopback port. The plan is enqueued, paused and resumed before the worker starts, so no supervisor pass races the state checks. It needs no credentials or network and skips only when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Orchestrator supervisor limits and plan repairs

`tests/local/orchestrator-supervisor-limits.test.ts` holds three scenarios: the per-task turn cap and the answer to its question, a turn that rewrites a pending brief and adds a dependency (with a refused cycle and a refused rewrite), and a turn stopped by a usage limit, ended with `worker harness clear-limit`. It uses the plan fixture (`helpers/plans.ts`, no PRs), the scripted agent (`helpers/fake-supervisor-agent.ts`: `failures` and `failureGate` fail the marked task more than once, `usageLimit` stops a turn), and a refusing proxy. `E2E_AGENT_GATE_MARKER` makes `fake-agent.ts` hold only the prompts that contain it. Each scenario includes a 12 s quiet period, and the file takes about two and a half minutes. It needs no credentials or network, but it must be able to listen on a Unix socket: where an agent sandbox refuses that, all three scenarios skip and say so (in CI they fail instead). They also skip when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/orchestrator-supervisor-limits.test.ts
```

### Orchestrator automatic retries and the per-plan turn cap

`tests/local/orchestrator-auto-retry.test.ts` (a 503 retried after its wait; `max_auto_retries` of 1 and 0) and `tests/local/orchestrator-plan-turn-cap.test.ts` (`max_supervisor_turns` of 0 and 1) use `helpers/supervised-local-plans.ts`: the plan fixture (no PRs), the scripted agent (`failureMessage` sets what a failing run prints), and a refusing proxy. `installShiftedClock` moves the clock of the worker, its task processes and later CLI commands through `shifted-clock-preload.cjs`. No credentials or network are needed, and these plans hold no tracker or forge tokens. The two tests that start no turn (the 503 retry and the cap of 0) run anywhere; the other three also need to listen on a Unix socket and skip where a sandbox refuses it. All skip when the CLI build is missing:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test --timeout 30000 tests/local/orchestrator-auto-retry.test.ts tests/local/orchestrator-plan-turn-cap.test.ts
```
