# Agent harness e2e coverage

Scope: agent harness invocation, the deterministic fake agent, and multi-harness failover (injected tasks and conflict resolution).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Installed harness invocation argv (all registered harnesses, when installed)

- Surface: External dependency: agent harnesses and failover
- Status: `default`
- Evidence: `tests/local/harness-invocation.test.ts`, `tests/local/harness-probe-safety.test.ts`
- Missing: Full agent task per harness.
- Last reviewed: 2026-11-17

### Deterministic fake agent implementation/review/CI/conflict modes

- Surface: External dependency: agent harnesses and failover
- Status: `default`
- Evidence: `tests/local/harness.test.ts`
- Missing: —
- Last reviewed: 2026-11-17

### Multi-harness failover on usage limit

- Surface: External dependency: agent harnesses and failover
- Status: `default`
- Evidence: `tests/local/worker-harness-failover.test.ts` (injected tasks), `tests/local/worker-harness-failback.test.ts` (failback after the reset window, restart-time restore), and `tests/local/worker-conflict-failover.test.ts` (worker conflict-resolution failover: quota-then-success and all-harness deferral). `bun run build`, then `bun run --filter @devintern/e2e test`.
- Missing: Real harness limit text drift.
- Last reviewed: 2026-11-19

### Harness failover

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-harness-failover.test.ts` (failover, all-limited defer), `tests/local/worker-harness-failback.test.ts` (`e2e-harnesses-failback`: the worker's own timer fails back to the primary after a short real reset window and the next task runs there; `e2e-harnesses-restart-restore`: a restart inside the window runs the next task directly on the persisted fallback, and a restart after the chain is edited drops the removed active name and reselects by priority; `e2e-harnesses-failback-midrun`: the primary's window elapses while a task is held on the fallback, that run finishes on the fallback, and the next task runs on the primary), and `tests/local/worker-harness-start-paused.test.ts` (`e2e-harnesses-start-paused`: a restart with every entry still limited starts paused, spawns nothing, keeps queued tasks pending without charging their deferral budget, reports `harnessPausedUntil` from `worker add --json`, then runs the new task once on the primary when its window ends). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`.
- Missing: Observed (unconfirmed intent): after a start-paused restart resumes, the task runs on the primary but `failover:active_harness` keeps the pre-restart fallback name (`codex`) until another switch, so the dashboard's active harness can lag the harness actually used. A task deferred before the restart stays on its own one-minute deferral backoff; the test does not wait for it.
- Last reviewed: 2026-11-20

### Worker per-repository harness: a repo's [repos.env] AGENT_HARNESS replaces the worker chain for its runs (offline)

- Surface: External dependency: agent harness CLIs (per-repo routing)
- Status: `default`
- Evidence: `tests/local/worker-repo-harness.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-repo-harness`.
- Missing: Pins in a repo `env_file` and a team `env_file` / `[teams.env]` are not covered. The per-task pin (`worker task update --harness`) has its own rows below. Real harness CLIs are stubs, so model-flag drift in a real CLI is covered only by the invocation probe.
- Last reviewed: 2026-12-09

### Worker per-repository harness: a limited pinned chain waits and never falls back to the worker chain (offline)

- Surface: External dependency: agent harness CLIs (per-repo routing)
- Status: `default`
- Evidence: `tests/local/worker-repo-harness.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-repo-harness`.
- Missing: Only the injected-task path is covered; the review, retry, automation, auto-merge, and base-sync acquirers are unit-tested only. Real usage-limit text drift (see the failover rows).
- Last reviewed: 2026-12-09

### worker doctor: per-repository AGENT_HARNESS readiness (unknown / not installed) (offline)

- Surface: External dependency: agent harness CLIs (per-repo routing)
- Status: `default`
- Evidence: `tests/local/worker-repo-harness.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-repo-harness`.
- Missing: Pins set in an `env_file` or a team scope (the "in <file>" wording) and a pinned CLI path that does not exist.
- Last reviewed: 2026-12-09

### Agent ends with open questions: run handed back, questions posted, retry gate holds the ticket

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/harness-session-halts.test.ts` (`e2e-harnesses-open-questions-halt`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test harness-session-halts`.
- Missing: Only Jira; the Markdown-tracker actioned marker is unit-tested only. Unlocking by editing the description or adding a comment is not driven (only `--force`). The local bare remote cannot open a PR, so "no PR" rests on no pushed branch, a null `pr_url`, and no PR step in the output. Real harness question wording drift. Observed (unconfirmed intent): unlike the incomplete and max-turns halts, the ticket is not moved back to To Do and stays in In Progress.
- Last reviewed: 2026-12-11

### claude-code max-turns halt (stdout and stderr-only diagnostic): run handed back, incomplete comment, ticket back to To Do

- Surface: External dependency: agent harness CLIs
- Status: `partial`
- Evidence: `tests/local/harness-session-halts.test.ts` (`e2e-harnesses-max-turns-halt`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test harness-session-halts`.
- Missing: Observed (unconfirmed intent): a stderr-only diagnostic with a non-zero exit within 2 seconds and empty stdout is treated as "could not start" and the run is recorded `failed`, not handed back (checked by hand; the test's agent waits 2.5 seconds). Real max-turns text drift; other harnesses that support a turn limit.
- Last reviewed: 2026-12-11

### Worker records a halted run as handed back in its run history

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/harness-session-halts.test.ts` (`e2e-harnesses-halt-worker-record`: open-questions halt, `worker runs --json`, retry gate on the next poll, partial edit pushed as WIP). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test harness-session-halts`.
- Missing: The dashboard runs API is not queried directly (`worker-read-commands.test.ts` covers its parity with `worker runs --json`). Max-turns halt under a worker.
- Last reviewed: 2026-12-11

### Worker: work an agent made before a mid-run usage limit is preserved and the failover retry continues it on the same branch (offline)

- Surface: External dependency: agent harness CLIs (usage-limit work preservation)
- Status: `default`
- Evidence: `tests/local/worker-harness-limit-resume.test.ts` (`e2e-harnesses-mid-run-limit-preserves-work`, including the secret-file variant). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-limit-resume`.
- Missing: Only a claude-code primary with plain-text limit output and a codex fallback; the delivery-resume path (a limit after the implementation stage) and the confidential-task variant are unit-tested only. Observed: a secret-looking `.env` left by the interrupted run makes the retry start fresh on `feature/<taskKey>-attempt-2`; the interrupted run's other partial work is not delivered in that case (it stays on the local, unpushed task branch and in a kept worktree).
- Last reviewed: 2026-12-18

### Worker: with usage_limit_resume = "wait" the retry on the same harness resumes the interrupted agent session (offline)

- Surface: External dependency: agent harness CLIs (same-harness session resume)
- Status: `default`
- Evidence: `tests/local/worker-harness-limit-resume.test.ts` (`e2e-harnesses-same-harness-session-resume`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-limit-resume`.
- Missing: Claude Code only (the one harness with session resume). A real CLI's "No conversation found" fallback to a fresh session, a changed task or new ticket comments since the limit, and a different worktree path are unit-tested only. The stub does not emit a stream-json `system`/`init` event: Claude Code print mode does not report its session id, so the worker generates it (`--session-id`) and the test reads it from the first spawn's argv.
- Last reviewed: 2026-12-18

### Worker: a usage limit printed after the agent finished keeps the finished result instead of deferring (offline)

- Surface: External dependency: agent harness CLIs (finished-before-limit)
- Status: `default`
- Evidence: `tests/local/worker-harness-limit-resume.test.ts` (`e2e-harnesses-finished-before-limit`, with the prose-after-result negative control). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-limit-resume`.
- Missing: Only the implementation summary block is covered; the JSON-answer stages (clarity, review, verify) are unit-tested only. Observed: the finished run still records the limit, so the worker switches its active harness and later tasks start on the fallback.
- Last reviewed: 2026-12-18

### Worker: a hook-rejected WIP commit keeps the worktree, and the usage_limit_resume = "wait" retry resumes the session there (offline)

- Surface: External dependency: agent harness CLIs (hook-rejected WIP resume)
- Status: `default`
- Evidence: `tests/local/worker-harness-hook-rejected-resume.test.ts` (`e2e-harnesses-hook-rejected-wip-resume`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-hook-rejected-resume`.
- Missing: Only the same-harness `wait` path with a `pre-commit` hook; a `pre-push` hook rejection, a worktree moved to another branch or detached HEAD, a worktree held by another run, and a vanished session are unit-tested only. The stale-worktree sweep is checked only by the worktree surviving a short wait, not by forcing a sweep.
- Last reviewed: 2026-12-21

### Worker: editing a deferred task's brief reuses the kept worktree but starts a new agent session (offline)

- Surface: External dependency: agent harness CLIs (resume on changed task)
- Status: `default`
- Evidence: `tests/local/worker-harness-hook-rejected-resume.test.ts` (`e2e-harnesses-resume-new-session-on-change`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-hook-rejected-resume`.
- Missing: A new ticket comment as the trigger for a new session (only the `worker task update --body-file` edit is driven). Observed: the retry still runs in the kept worktree (the edit is not discarded), which agrees with the docs, since the docs only say the session is not resumed.
- Last reviewed: 2026-12-21

### Worker: a task pinned to one harness runs there while unpinned tasks use the chain (offline)

- Gap: `e2e-harnesses-per-task-pin-runs-pinned`
- Surface: `devintern worker task update --harness` / external dependency: agent harness CLIs
- Status: `default`
- Evidence: `tests/local/worker-task-harness-pin.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-task-harness-pin`.
- Missing: The pin is set only with the CLI; the MCP `delegate_task` `harness` field, the dashboard, and plan tasks are not driven. Later resumes of a pinned task are not covered.
- Last reviewed: 2026-12-26

### Worker: a usage-limited pinned task waits and never falls back to the chain (offline)

- Gap: `e2e-harnesses-per-task-pin-no-failover`
- Surface: External dependency: agent harness CLIs (per-task pin)
- Status: `default`
- Evidence: `tests/local/worker-task-harness-pin.test.ts` (including release of the held task by `worker harness clear-limit codex` without a restart). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-task-harness-pin`.
- Missing: Release of the held task when its window ends on its own. Observed (unconfirmed intent): the wait line appears only after the first one-minute deferral backoff, which spends one of the task's 24 deferrals.
- Last reviewed: 2026-12-25

### Worker: a review run that hits a usage limit continues on the next harness (offline)

- Gap: `e2e-harnesses-review-failover`
- Surface: `devintern worker` review polling / external dependency: agent harness CLIs
- Status: `default`
- Evidence: `tests/local/worker-review-ci-failover.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-review-ci-failover`.
- Missing: Only GitHub polling with a `CHANGES_REQUESTED` review; `@mention`, relay, dashboard-feedback, and GitLab or Bitbucket review runs are not driven under a limit, nor is a review with every harness limited. Only plain-text limit output. Observed: a polled review run is stored with origin `pr_mention` in `worker runs --json`, one `deferred` row for the limited harness and one `succeeded` row for the fallback.
- Last reviewed: 2026-12-24

### Worker: a CI repair fails over within one attempt, and an exhausted chain defers without a "could not fix" comment (offline)

- Gap: `e2e-harnesses-ci-repair-failover`
- Surface: `devintern worker` CI repair (`ci_failure_fix`) / external dependency: agent harness CLIs
- Status: `default`
- Evidence: `tests/local/worker-review-ci-failover.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-review-ci-failover`.
- Missing: The deferred repair is released with `worker harness clear-limit`, not by its window ending, and a worker restart while it is deferred is not driven. Only a failed commit status on GitHub; GitLab and Bitbucket CI repairs under a limit are not covered. Repairs that make no change are out of scope here.
- Last reviewed: 2026-12-24

### Worker: a usage limit hit only by a pipeline step's own harness is recorded and the next task skips that harness (offline)

- Gap: `e2e-harnesses-step-limit-recorded`
- Surface: Workspace `pipeline_file` step `harness` / external dependency: agent harness CLIs
- Status: `default`
- Evidence: `tests/local/worker-step-harness-limit.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-step-harness-limit`.
- Missing: Only `verify` with a step harness outside the worker's `AGENT_HARNESS` chain; `auto-review`, a step harness that is also a chain entry, `usage_limit_resume = "wait"`, and the step harness being used again after its window ends are not driven.
- Last reviewed: 2026-12-24

### Worker: model and tokens of a Codex run come from its session log (offline)

- Gap: `e2e-harnesses-usage-codex-session-log`
- Surface: External dependency: agent harness CLIs (session files) / `worker runs show`, `worker stats`
- Status: `default`
- Evidence: `tests/local/worker-harness-session-usage.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-session-usage`.
- Missing: The stub writes the format the reader expects, so real format drift in the CLI is not detected. The share of a resumed session's running total, a malformed (not missing) log, the default `~/.codex`, and a failed turn are not driven.
- Last reviewed: 2026-12-25

### Worker: model and tokens of an OpenCode run come from its session store (offline)

- Gap: `e2e-harnesses-usage-opencode-store`
- Surface: External dependency: agent harness CLIs (session files) / `worker runs show`, `worker stats`
- Status: `default`
- Evidence: `tests/local/worker-harness-session-usage.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-session-usage`.
- Missing: The stub writes the format the reader expects, so real format drift in the CLI is not detected. Only the OpenCode 2.x tables; the 1.x tables, `OPENCODE_DB`, and the default `~/.local/share` are unit-tested only. A store that does not exist is not driven (the unusable record is a message that is not JSON).
- Last reviewed: 2026-12-25

### Worker: model and tokens of a Grok Build run come from its usage file (offline)

- Gap: `e2e-harnesses-usage-grok-session`
- Surface: External dependency: agent harness CLIs (session files) / `worker runs show`, `worker stats`
- Status: `default`
- Evidence: `tests/local/worker-harness-session-usage.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-session-usage`.
- Missing: The stub writes the format the reader expects, so real format drift in the CLI is not detected. The default `~/.grok` and a run stopped before its turn ended (no `usage.json`) are not driven; the unusable record is a cut-off file.
- Last reviewed: 2026-12-25

### Worker: a harness refused by its provider's network (HTTP 403) hands the job to the next harness, for tasks and review runs

- Surface: External dependency: agent harnesses and failover
- Status: `default`
- Evidence: `tests/local/worker-provider-network-block-failover.test.ts` (task failover with its work kept, cooldown skip, quoted refusal), `tests/local/worker-review-ci-failover.test.ts` (review run), `tests/local/worker-provider-network-block.test.ts` (polled Markdown task on a single harness). After `bun run --filter @getdevintern/code build`, run `bun run --filter @devintern/e2e test`.
- Missing: The return to claude-code after the 5 minute cooldown (no override) and its doubling. CI repair, conflict resolution, automations, and pinned tasks under a block are not driven. The refusal is a fixture copy of Claude Code's output, so live behavior and text drift are unproven.
- Last reviewed: 2026-12-26

### `Execution preferences` in a task description select harness, model and effort for that task

- Surface: External dependency: agent harnesses and failover
- Status: `default`
- Evidence: `tests/local/execution-preferences.test.ts`. After `bun run --filter @getdevintern/code build`, run `bun run --filter @devintern/e2e test`.
- Missing: Only Markdown and ad-hoc task descriptions; block survival through other trackers' formatting is not driven. Only the claude-code and codex argv are checked, not invalid effort, harnesses without effort, or an uninstalled selected CLI. Real CLIs accepting these flags is unproven.
- Last reviewed: 2026-12-26

### Worker: a Codex usage limit recorded only in its session log fails over until the log's reset time (offline)

- Gap: `e2e-harnesses-codex-session-log-limit`
- Surface: External dependency: agent harness CLIs (session files) / `worker status --json`
- Status: `default`
- Evidence: `tests/local/worker-harness-codex-limits.test.ts`. `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-codex-limits`.
- Missing: Live Codex behavior and log format drift are unproven (the stub writes the format the reader expects). Only `usage_limit_exceeded` with a used-up five-hour window; `usage_limit_reached`, status 429 with a window at 100%, and a used-up seven-day window are unit-tested only. A limit on a resumed session is not driven.
- Last reviewed: 2026-12-27

### Worker: a nearly used-up Codex quota from its session log keeps the next task off Codex, or makes it wait (offline)

- Gap: `e2e-harnesses-codex-quota-reserve`
- Surface: `harness_quota_reserve_percent`, `usage_limit_resume` / `worker status --json`, `worker queue`
- Status: `default`
- Evidence: `tests/local/worker-harness-codex-limits.test.ts` (default reserve, reserve `0`, and `wait`). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-codex-limits`.
- Missing: Live Codex behavior and log format drift are unproven. The waiting task is released with `worker harness clear-limit`, not by its window ending. A custom non-zero reserve, a used-up seven-day window, a stale snapshot, and a restart with a stored snapshot are not driven.
- Last reviewed: 2026-12-27

### Worker: AGENT_HARNESS_PLAIN_OUTPUT drops the structured flags and a printed limit still fails over (offline)

- Gap: `e2e-harnesses-plain-output-limit`
- Surface: External dependency: agent harness CLIs (plain-text output)
- Status: `default`
- Evidence: `tests/local/worker-harness-failover.test.ts` (with the unset-variable control). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test worker-harness-failover`.
- Missing: Only `claude-code` named in the variable; `all`, and `codex` (whose plain mode skips the session log, with no flags to drop) are not driven. The printed limit is a fixture copy, so live output and text drift are unproven.
- Last reviewed: 2026-12-27

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 14: ~~Per-repository `AGENT_HARNESS` pin, limited pinned chain wait, and doctor readiness~~ (`tests/local/worker-repo-harness.test.ts`). ~~Harness failover with stub harnesses~~ (injected tasks in `tests/local/worker-harness-failover.test.ts`; worker conflict-resolution failover in `tests/local/worker-conflict-failover.test.ts`). ~~Failback after the reset window and restart-time restore~~ (`tests/local/worker-harness-failback.test.ts`). ~~Failback while a task runs on the fallback~~ (`tests/local/worker-harness-failback.test.ts`). ~~Restart with every entry still limited (start paused)~~ (`tests/local/worker-harness-start-paused.test.ts`).

## Test notes

### Agent harness invocation checks

The ordinary local suite also probes every registered agent harness whose CLI is
installed on the machine. Harnesses that are not installed are reported as
skipped, so the suite behaves the same on a laptop with six agent CLIs and in CI
with none.

Each installed harness is launched with the exact non-interactive invocation
DevIntern generates (subcommand, flags, and prompt) inside a temporary home and
workspace. The check asserts only that the CLI accepts that invocation: a
removed flag, renamed subcommand, or changed prompt mode fails with a
parser/usage error. Sign-in prompts, missing provider keys, model errors, and
runs that exceed the probe timeout are expected and do not fail the suite, so no
AI account, credentials, or model calls are required. The probe environment
excludes ambient provider keys and harness configuration.

Set `E2E_HARNESS_PROBE_TIMEOUT_MS` to tune the per-harness timeout (default
`10000`). These checks do not run full agent tasks; the deterministic fake agent
continues to cover the implementation, git, and pull-request lifecycle.

Version-manager shims are resolved to the real installed executable under the
developer's normal environment (`mise which <cmd>`) and that executable runs
directly; an unresolved shim marks the harness not installed. The isolated
probe environment drops shim entries from `PATH`, including the resolved
harness and interpreter directories, and resolves a script CLI's `env`
interpreter the same way, so an interpreter shim (such as `node`) cannot
trigger an install either. Leftover `devintern-harness-probe-*`
directories older than an hour, owned by the current user and real directories
(not symlinks) are removed when the suite starts; cleanup failures are ignored.
`tests/local/harness-probe-safety.test.ts` covers shim resolution, missing
tools, interpreter shebangs, and stale-directory cleanup with a fake `mise`
and no network access.

Measured on 2026-12-17 with mise 2026.11.8 and its mise-managed `claude`:
a `claude-code` probe peaked at 556,832 KiB in its temporary directory with
the old shim launch (it timed out while mise was still downloading claude
2.1.351), and at 368 KiB after shim resolution. A `codex` probe still peaked
at 116,392 KiB because Codex clones plugins into `.codex/.tmp/plugins-clone-*`;
that clone is not suppressed in probes.

### Worker harness failover (usage limit)

The default local suite drives the real `devintern worker` daemon through the
failover state machine with a two-entry `AGENT_HARNESS=claude-code,codex` chain
whose harness CLIs are local stubs under the fixture root
(`tests/local/worker-harness-failover.test.ts`). No agent CLI, account, model
call, or network access is used.

The primary stub (pinned with `CLAUDE_CODE_CLI_PATH`) only prints a recognized
limit pair — `Claude usage limit reached` plus the adjacent `resets in 1 hour`
hint — and exits non-zero; it never edits the repository. The fallback stub
(pinned with `CODEX_CLI_PATH`) `exec`s the deterministic `helpers/fake-agent.ts`
with the original argv, so it performs the canonical implementation edit. The
test clears the fixture's global `AGENT_CLI_PATH`: env-driven harness
resolution prefers it over every `<HARNESS>_CLI_PATH`, so leaving it set would
send the codex retry back to the primary.

The covered path asserts the row settles `done` with a `deferred` attempt
recorded for the limited primary and exactly one `succeeded` attempt for the
fallback; that the primary stub ran exactly once (no post-limit retry); that the
pushed branch contains `export const greeting = "Hello, world!";` and differs
from the base only in `src/greeting.ts`; that the fallback reached
`E2E_AGENT_INVOCATIONS`; that the worker logs name the
`claude-code → codex` failover instead of a generic failure; and that
`webhook_meta` persists a future `rate_limit:claude-code` window with
`failover:active_harness=codex`. A usage limit lands after `prepare-branch`
created the unsuffixed feature ref (nothing was pushed), so the retried attempt
records and pushes `feature/<task-key>-attempt-2`, matching the documented
fresh-attempt naming. The second scenario makes both stubs limit and asserts the
row is requeued `pending` with two `deferred` runs, no branch on the bare
remote, both persisted windows, and a worker that stays alive.

Failback and restart-time restore are covered separately (see below). The
stub helpers are shared through `helpers/harness-stubs.ts`.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Codex usage limits and quota from the session log

`tests/local/worker-harness-codex-limits.test.ts` runs the worker with
`AGENT_HARNESS=codex,claude-code`. Codex is
`helpers/session-record-agent.ts`, which writes a rollout log under a fixture
`CODEX_HOME` and reads optional rate-limit windows and a turn failure from
`codex-script.json`; Claude Code delegates to the fake agent. Reset times are
hours ahead, so no window ends during a test.

- **Session-log limit.** The stub's printed error is not a usage limit to the
  text detector (asserted), while its log records `usage_limit_exceeded` with
  the five-hour window at 100%. The task settles on Claude Code with one
  `succeeded` run, the limit ends exactly at `resets_at` in the queue DB and in
  `worker status --json`, and a second task skips Codex with the quota reserve
  off. Without the log the worker would still switch (as a failed start), so
  the recorded limit and the second task are what prove the log was read.
- **Quota reserve.** A successful run reports 95% of the five-hour window. The
  next task runs on Claude Code by default and on Codex with a reserve of `0`.
  With `usage_limit_resume = "wait"` it stays `pending`, `worker queue` shows
  the wait, and clearing the limit runs it on Codex.

Each worker is pointed at a recording proxy that must see no request. No
credentials are used.

`tests/local/worker-harness-failover.test.ts` also covers
`AGENT_HARNESS_PLAIN_OUTPUT`: with `claude-code` listed, the recorded argv has
no `--output-format stream-json --verbose`, and a printed limit fails over to
codex; with the variable unset, the same stub receives those flags.

Prerequisite: the built CLI (tests skip without it).

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-codex-limits worker-harness-failover
```

### Worker harness failback and restart restore

`tests/local/worker-harness-failback.test.ts` uses the same stub chain
(`helpers/harness-stubs.ts`) and the deterministic fake agent. No agent CLI,
account, model call, or network access is used.

- **Failback after the reset window.** The primary stub prints the limit pair
  with `resets in 4 seconds` on its first spawn only and delegates to the fake
  agent afterwards. The first task is deferred on the primary and succeeds on
  codex. The test waits (bounded) for the worker's own
  `failing back to primary harness claude-code` log, then for
  `failover:active_harness=claude-code` with the `rate_limit:claude-code` row
  cleared. A second task added while the worker runs succeeds in one attempt on
  the primary: the primary stub count grows to 2 and codex stays at 1.
- **Restart inside the window.** After a failover with a one-hour window, the
  worker is stopped, a task is enqueued, and the worker is started on the same
  workspace and queue DB. The task succeeds in one attempt on codex, the primary
  stub is not spawned again, no new usage limit is logged, the persisted window
  is unchanged, and codex stays the active harness.
- **Restart after the chain is edited.** Same failover, then the worker
  restarts with `AGENT_HARNESS=claude-code,antigravity`. The worker warns that
  the persisted active harness `codex` is not in the chain, runs the next task
  on antigravity (the primary's window is still open), and persists
  `antigravity` as active. Neither claude-code nor codex runs again.

- **Failback while a task runs on the fallback.** The primary limits once with
  `resets in 4 seconds`; the codex stub records its spawn and then waits for a
  release file the test controls, so the task stays running on codex while the
  window elapses. After the worker logs the failback and persists
  `claude-code` as active, the task is still `running` and neither stub was
  spawned again. Once released, the task settles `done` with one `deferred`
  and one `succeeded` run, one codex spawn, one fake-agent run, and one
  failover log line (no switch mid-run). The next task succeeds on the primary.

Each test takes a few seconds. The chain-edit test uses antigravity rather than
opencode because the opencode harness probes `--version` through the stub.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-failback
```

### Worker start paused (every harness limited across a restart)

`tests/local/worker-harness-start-paused.test.ts` uses the same stub chain. The
primary limits once with `resets in 15 seconds` (then delegates to the fake
agent); codex limits with a one-hour window. The first task exhausts the chain
and is requeued `pending` with two `deferred` runs. The worker is stopped and a
second task is added with `worker add --json`, which reports
`harnessPausedUntil` equal to the primary's window and warns on stderr.

The restarted worker logs `Deferring new agent work until <primary window>`
and, until just before that window ends, spawns no harness, claims no task,
records no run, and leaves both tasks' deferral counts unchanged; it records no
new limit. When the window ends the worker logs that it is resuming, and the
second task succeeds in one attempt on the primary (primary stub count 2, codex
1). Codex's window stays persisted, and the first task keeps its own deferral
backoff. The test takes about 20 seconds because it waits out the real window.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-start-paused
```

### Worker conflict-resolution failover

`tests/local/worker-conflict-failover.test.ts` covers the same two-entry
`AGENT_HARNESS=claude-code,codex` chain on a real worker conflict-resolution
job, plus the one-shot `devintern resolve-conflicts` contract. No GitHub,
GitLab, Jira, or agent account is used.

The fixture seeds a genuine merge conflict on a temporary bare remote
(`git init --bare`) and serves the open MR from a loopback GitLab API fake.
`git` reaches that remote through `url.<bare>.insteadOf`, so the worker's
clone, fetch, and push stay on the local repository. The primary stub records
its invocation, prints `Claude usage limit reached` with the adjacent
`resets in 1 hour` hint, and exits non-zero. The fallback stub `exec`s
`helpers/fake-agent.ts`, which resolves `src/greeting.ts` to
`Hello, merged!`. `AGENT_CLI_PATH` is cleared so `<HARNESS>_CLI_PATH` selects
each stub. `HOME`, `XDG_CONFIG_HOME`, the queue DB, and the output directory
come from the fixture's isolated environment.

On the quota-then-success path the worker invokes the primary stub once, fails
over to codex, and updates `feature/conflict-pr` with an ordinary `git push`
(no `--force` or `+` refspec). The pushed commit's parents are the previous
feature tip and the base tip, the base branch is unchanged, and the worker
stays running. The queue has no injected task. This GitLab conflict job does
not record a run row; the processed sync id is the success signal. When both
stubs are limited, the job is deferred, both `rate_limit:` windows are
persisted, nothing is pushed, merged, or closed, the sync id stays unprocessed,
and the poller does not retry inside its 30s backoff.

The one-shot command is the documented first-harness contract
(`packages/agent-harness/src/resolver.ts`): only the primary stub runs, the
codex stub is not invoked, and an exhausted primary exits nonzero with
`Agent usage limit reached`. This suite does not add one-shot failover.

```sh
bun run build
bun run --filter @devintern/e2e test
```

### Per-repository AGENT_HARNESS pin (worker and doctor)

`tests/local/worker-repo-harness.test.ts` uses a workspace with two or three
seeded repos where `repo-b` (and, for doctor, `repo-c`) set `AGENT_HARNESS` in
`[repos.env]` while the worker chain is `claude-code`. Every harness is a
local stub under the fixture root (`helpers/repo-harness.ts`); no agent CLI,
account, model call, or network access is used. The fixture's global
`AGENT_CLI_PATH` is cleared so each `<HARNESS>_CLI_PATH` selects its own stub.

- **Pin replaces the chain.** The workspace `AGENT_MODEL=worker-model`;
  `repo-b` pins `codex` with `AGENT_MODEL=repo-b-model`. One ad-hoc task per
  repo is enqueued with `worker add` before the worker starts. The argv
  recorders show `repo-a` ran only claude-code with `--model worker-model`, and
  `repo-b` ran only codex with `--model repo-b-model` and never the workspace
  model.
- **Limited pinned chain waits.** `repo-b` pins `codex,antigravity`, and both
  stubs print a usage limit. `repo-b`'s task is requeued `pending` with two
  `deferred` runs after one spawn per pinned stub, never `failed`; the
  claude-code stub is spawned only for `repo-a`'s task, which still succeeds.
- **Doctor.** `worker doctor --offline` with `repo-a` pinned to a healthy
  `codex`, `repo-b` to an unknown name, and `repo-c` to `opencode` (not on a
  restricted `PATH`) exits 1, names the unknown harness and where it was set,
  reports the not-installed harness, and lists `repo "repo-a" runs codex`.
  After the typo is fixed, the hint for the missing CLI names `repo-c`'s
  `[repos.env]`. Doctor creates no queue database.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-repo-harness
```

### Usage-limit work preservation, session resume, and finished-before-limit

`tests/local/worker-harness-limit-resume.test.ts` drives a real `devintern worker`
with a `claude-code,codex` chain of local shell stubs
(`helpers/harness-stubs.ts`); `codex` and the successful runs delegate to the
deterministic fake agent. No agent CLI, account, model call, or network access
is needed, and each test uses its own temporary root, removed in `finally`.

- **Preserved work.** The primary edits `README.md`, creates `src/partial-work.ts`
  (all uncommitted), then prints the limit pair and exits 1. Runs are
  `deferred, succeeded`; the pushed `feature/<taskKey>` has the partial edit, the
  new file, and the fake agent's greeting change; no `-attempt-2` branch exists.
- **Secret file.** The same stub also writes `.env` with a fake value. The run
  is deferred as not resumable, the retry cuts `feature/<taskKey>-attempt-2`,
  and neither `.env`, the partial work, nor the fake value appears on any remote
  ref, in the worker log, or in the run records.
- **Session resume.** With `usage_limit_resume = "wait"` the stub logs its argv,
  limits on the first spawn, and delegates on the second. The first argv has
  `--session-id <uuid>`; after `worker harness clear-limit claude-code` the
  second has `--resume <same uuid>` and the task is `done`. Resume needs the same
  worktree path, branch, and task text, and no new comments.
- **Finished before limit.** The stub delegates to the fake agent, then prints the
  limit pair after the summary block. The run is `succeeded` after one spawn, the
  change is pushed, and the codex stub is never spawned. Negative control: a stub
  that prints prose after its summary is `deferred` and fails over to codex.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-limit-resume
```

### Agent session halts (open questions and max turns)

`tests/local/harness-session-halts.test.ts` runs the built CLI as claude-code
with the deterministic fake agent, the in-process fake Jira, and a local bare
remote. No agent CLI, account, model call, or network access is needed. The
fake agent's `questions`, `max-turns`, and `max-turns-stderr` modes each leave
a partial edit in `src/greeting.ts` before halting.

- **Open questions.** The run is `escalated` with `agent needs input to
continue; handed back to a human`, one comment lists the questions,
  `implementation-summary-incomplete.md` holds them, and nothing is committed or
  pushed. A second run of the unchanged ticket is skipped with no agent, run,
  comment, or transition. After the partial edit is discarded, `--force`
  delivers the branch.
- **Max turns (stdout, then stderr only).** The run is `escalated` with the max
  turns reason, one incomplete-implementation comment quotes the diagnostic
  without claiming success, the ticket
  goes In Progress and back to To Do, the incomplete report is written, and
  nothing is committed or pushed. The stderr-only agent waits 2.5 seconds
  before exiting so the run is not classified as a startup failure.
- **Worker record.** A polling worker runs the open-questions ticket once, then
  skips it at the retry gate. `worker runs --json` shows one `escalated` run
  with the reason, and the partial edit is on the pushed task branch as a WIP
  commit.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test harness-session-halts
```

### Hook-rejected WIP commit and session resume

`tests/local/worker-harness-hook-rejected-resume.test.ts` drives a real
`devintern worker` with `usage_limit_resume = "wait"`, a `claude-code,codex` stub
chain, and a real `pre-commit` hook (`helpers/git-hooks.ts`) that rejects every
commit while a sentinel file exists. The primary stub edits `README.md`, records
its argv and working directory, and prints the limit on its first spawn only.
No agent CLI, account, model call, or network access is needed; each test uses
its own temporary root, removed in `finally`.

- **Resume in the kept worktree.** The WIP commit is rejected (hook output in the
  log), nothing but the base branch is on the remote, and one task worktree
  holds the edit. After the sentinel is removed and `worker harness clear-limit
claude-code` runs, the retry spawns in the same directory with `--resume`
  and the first spawn's `--session-id`. The branch then holds the edit and the
  greeting change, and the worktree is cleaned up.
- **Changed brief.** The same setup, with the task body edited through
  `worker task update --body-file -` while it waits. The retry runs in the same
  worktree but with a fresh `--session-id` and no `--resume`.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-hook-rejected-resume
```

### Per-task harness pin on a failover chain

`tests/local/worker-task-harness-pin.test.ts` runs the built CLI and worker with
an `AGENT_HARNESS=claude-code,codex` chain of local argv-recording stubs. No
agent CLI, account, model call, or network access is needed. Spawns are counted
only when their argv carries the task's prompt.

- **Runs pinned.** Two tasks are queued before the worker starts and one is
  pinned with `worker task update --harness codex --model pinned-model`. The
  pinned task spawns only codex, with that model; the other spawns only
  claude-code, with the worker's `AGENT_MODEL`. Both succeed and each run record
  names its harness.
- **No failover.** The pinned codex stub reports a usage limit. The task stays
  `pending` until the recorded window ends, logs that it waits for codex,
  never spawns claude-code, and pushes no branch. A task queued afterwards
  completes on claude-code. After codex works again and `worker harness
clear-limit codex` runs, the held task completes. The test takes about a
  minute because of the first deferral backoff.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-task-harness-pin
```

### Usage-limit failover in review runs and CI repair

`tests/local/worker-review-ci-failover.test.ts` runs the built worker with an
`AGENT_HARNESS=claude-code,codex` chain of local stubs, a local bare remote and
the loopback GitHub fake. Both stubs delegate to the deterministic agent until
the test creates their limit file. claude-code therefore implements the task and
opens PR #7 first, and the limit can only hit the follow-up run. No agent CLI,
account, model call, or network access is needed.

- **Review.** A `CHANGES_REQUESTED` review with an inline comment spawns
  claude-code once more (limited), then codex, which addresses it. The branch
  gets one ordinary push, the comment one reaction, the claude-code window is
  stored, codex becomes the active harness, and later polls start nothing.
- **CI repair, one harness limited.** With `CI_FIX_MAX_ATTEMPTS=1` a failed commit
  status is repaired by codex as attempt 1/1, with one ordinary push and no
  "could not fix" comment.
- **CI repair, both harnesses limited.** The repair is deferred: over several
  polls neither harness is spawned again, nothing is pushed, and no comment
  appears. After codex works again and `worker harness clear-limit codex --json`
  runs, the next poll delivers the repair, still as attempt 1/1.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-review-ci-failover
```

### Usage limit of a pipeline step's own harness

`tests/local/worker-step-harness-limit.test.ts` gives the repository a workspace
pipeline whose `verify` step names `harness: "codex"`, with a codex stub that
always reports a limit. Tasks run on the deterministic claude-code agent, and
there are no other prerequisites. The first task succeeds with its verdict from
claude-code; the worker stores a codex window, `worker status --json` lists only
codex as limited, and the worker never leaves claude-code. The second task also
succeeds without starting codex.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-step-harness-limit
```

### Model and token usage from agent session files

`tests/local/worker-harness-session-usage.test.ts` runs the built worker once per
harness (`codex`, `opencode`, `grok`) with `helpers/session-record-agent.ts` as
its CLI. The stub writes the session record that CLI keeps for itself, plus
decoys with very different counts, then hands the task to the deterministic
agent. `CODEX_HOME`, `GROK_HOME`, `XDG_DATA_HOME`, and `HOME` point into the
fixture, and the test checks that the stub received those paths. A refusing proxy
records HTTP(S) requests and must see none. No agent CLI, account, or model call
is needed.

- **Recorded task.** `worker runs show --json` has one implementation call with the
  literal model and counts of the run's own session, and `worker stats --json`
  agrees. Codex and Grok Build count cached input as input; OpenCode does not.
- **Decoys.** Codex: two logs of other sessions in the same date folder. OpenCode:
  a session an hour earlier in the same directory, one in another directory, and
  a subagent's session. Grok Build: a session an hour earlier and one in another
  directory.
- **Unusable record.** A second task finds only decoys and a missing (Codex) or
  malformed (OpenCode, Grok Build) record. It still ends `done`, and its call is
  counted with no model and no tokens.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test worker-harness-session-usage
```

### Provider network block failover

`tests/local/worker-provider-network-block-failover.test.ts` runs the built
worker on a `claude-code,codex` chain. It proves a task refused with HTTP 403 is
recorded as deferred with its reason and succeeds on codex with the refused
run's edit, that the next task does not start claude-code during the cooldown,
and that a successful run quoting the refusal is not treated as blocked. A case
in `tests/local/worker-review-ci-failover.test.ts` proves a refused review run
continues on codex with one push and no "could not" comment. From
`packages/e2e`, after building the CLI:
`bun test tests/local/worker-provider-network-block-failover.test.ts` and
`bun test tests/local/worker-review-ci-failover.test.ts`. Both harnesses are
stubs; no agent CLI, account, or network access is needed.

### Per-task execution preferences

`tests/local/execution-preferences.test.ts` proves that the heading and
`<!-- devintern -->` forms select codex, model, and effort in a one-shot run and
record them on the run, that a task without a block uses the defaults, that an
unknown harness or two different models fail before any agent starts, and that a
worker ignores another harness and its model while applying effort and a model
written without a harness. From `packages/e2e`, after building the CLI:
`bun test tests/local/execution-preferences.test.ts`. Both harnesses are argv
recorders around the fake agent; no agent CLI, account, or network access is
needed.
