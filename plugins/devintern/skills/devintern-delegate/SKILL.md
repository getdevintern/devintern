---
name: devintern-delegate
description: Delegate agreed implementation work to a DevIntern worker, which runs it in the background as ad-hoc tasks for registered repositories and returns pull requests. Use when asked to hand work to DevIntern, run implementation in the background, delegate follow-ups, work on several tasks in parallel while the conversation continues, enqueue work, or dispatch implementation without creating tracker tickets. Also covers orchestrating three or more related tasks, or tasks that share a contract, as a plan and following it to the end.
---

# Delegate work to DevIntern

Hand work to an existing workspace worker with the `devintern` MCP tools when that server is connected, or with `devintern worker add` otherwise. Either way the worker runs the task through the configured implementation pipeline in a separate checkout. Creating tracker tickets with `devpm` is a different workflow.

## MCP tools or CLI

When the `devintern` MCP server is connected (`devintern mcp`; its tools include `delegate_task`), use its tools. They wrap the same commands and return the same JSON, so the guidance below still applies:

| Step | MCP tool | CLI fallback |
| --- | --- | --- |
| Enqueue | `delegate_task` (`repo`, `title`, `body`, `idempotencyKey`, `after`, `dependencyMode`, `harness`, `model`, `effort`) | `devintern worker add … --json` |
| Wait for results | `wait_for_tasks` (`taskKeys`, `mode`, `timeoutSeconds`, at most 600) | `devintern worker wait … --json` |
| Read one task | `get_task` | `devintern worker task show <taskKey> --json` |
| Recover earlier tasks | `list_my_tasks` (`parentRunId`, `idempotencyKeyPrefix`, `sinceMinutes`) | `devintern worker queue --json`, `devintern worker runs --json` |
| Edit or cancel | `update_task`, `cancel_task` | `devintern worker task update`, `devintern worker cancel` |

- Pass the brief as `body`; no temporary file is needed. A wrong `repo` fails with `unknown_repo`, and its `nextSteps` name the closest repo. To list repo names up front, call `get_workspace_config` (`full` profile) or read the workspace's `[[repos]]` entries (see "Check the destination" below).
- Routing: `delegate_task` is for a coding agent handing off work the user agreed to, while `[mcp] allow_direct_delegation` is on (the default). `propose_task` (or `propose_plan` for dependent tasks) is for when a person must approve first. For "how is the worker doing?", call `get_overview` first.
- For more detail, the `full` profile adds `get_queue`, `get_worker_status`, `get_stats`, `get_env_status`, and `get_usage_status`. With the `delegate` profile, run `devintern worker queue --json`, `devintern worker status --json`, or `devintern worker stats --json` instead.
- When `delegate_task` fails because direct delegation is off (`[mcp] allow_direct_delegation = false`), call `propose_task` with the same repo, title, and brief, and tell the user to apply it with `devintern worker proposals apply <id>`. Do not change that setting yourself.
- `wait_for_tasks` waits at most 10 minutes per call. A result with `timedOut: true` is not a failure: tell the user the task is still running, or call it again if the next step needs the outcome.
- The MCP server runs where it was started. For a remote worker (next section), use the CLI over SSH unless the server was added as `ssh <host> devintern mcp`.
- Without the MCP server, or when a tool is missing from it (older CLI), use the CLI commands below.

## Plans: several related tasks, or a shared contract

Delegate tasks one by one when they are independent. Use a **plan** (`propose_plan`) instead when the work is **three or more related tasks**, or when the tasks must agree on something (a shared interface, names, a data shape) and would drift apart if each brief stood alone. A plan keeps the tasks, their dependencies and the shared contract in one place, and a supervisor in the worker keeps it moving: it retries temporary failures, checks each pull request against its brief (a conformance review), asks the person when it is unsure, and writes a final report. Without the `devintern` MCP server, use the `devintern worker plans` commands below (add `--json`; check `devintern worker plans --help` first, since older CLIs only read plans). Chain tasks with `--after` only when the chain is too small to need a plan.

| Step | MCP tool | CLI fallback |
| --- | --- | --- |
| Draft | `propose_plan` (`title`, `goal`, `contract`, `tasks` with `localId`, `title`, `brief`, `repo`, `dependsOn`) | `devintern worker plans propose --file <plan.json> --json` (the same JSON object; `-` reads stdin) |
| Enqueue (after the user agrees) | `enqueue_plan`; with `[mcp] allow_direct_delegation = false` the user presses **Enqueue** in the dashboard instead | `devintern worker plans enqueue <planId> --json` (the operator's command, not gated by that setting: when it is `false`, leave enqueueing to the user) |
| Follow | `get_plan` (tasks, conformance verdicts, open questions, final report), `list_plans`, `pause_plan`, `resume_plan`, `cancel_plan` | `devintern worker plans show <planId> --json`, `plans --json`, `plans pause\|resume\|cancel <planId> --json` |
| Stay attached | `wait_for_plan`, `list_plan_questions`, `answer_plan_question` | `devintern worker plans wait <planId> --timeout <s> --json`, `plans questions <planId> --json`, `plans answer <planId> <questionId> --answer <text> --json` |
| Change a running plan | `instruct_plan_supervisor` with the user's words (the supervisor acts within its rules and asks when unsure; refused on a draft, ended or paused plan) | `devintern worker plans instruct <planId> --message <text> --json` |

**Write the contract** as short Markdown every task must honor: the exact names, file paths, function signatures, data shapes, error behavior and decisions that more than one task depends on. Make each rule checkable ("export `RetryPolicy` from `src/retry.ts` with `maxAttempts: number`"), not vague ("use a sensible retry policy"). It is appended to every brief, and the conformance review checks each pull request against it, so put in it only what you want enforced. Each task still needs its own self-contained brief with an Acceptance section; the contract does not replace it. Show the user the plan and its warnings before enqueueing, and enqueue only after they agree.

**Stay attached** while the plan runs, if the user wants you to follow it:

1. Call `wait_for_plan` with `planId` and a `timeoutSeconds` (at most 600). It returns when the plan ends, when a question opens, or on timeout (`timedOut: true`; this is not a failure, call it again if the user still wants you to wait).
2. On `reason: "question"`, read `questions`, put each one to the user with its options and its `recommendation` (if any), and wait for their answer. Pass exactly what they decided to `answer_plan_question`. Never answer for them, and do not answer a question you did not relay. A question answered in the dashboard is closed for you too (`answer_plan_question` then fails with `conflict`).
3. Pass `afterQuestionId` (CLI: `--after-question-id`) to skip a question you already relayed and are still waiting on.
4. On `completed` or `cancelled`, the result carries the final report (also in `get_plan`): summarize the outcome, the pull requests (merged or open), any conformance gaps, and the open follow-ups. The user can also leave the plan running and read it later in the dashboard.

## When a command or tool fails

Before reporting a blocker, read the failure's `errorCode` and `nextSteps`. With `--json`, every failing delegation or queue command (`worker add`, `wait`, `task show|update`, `cancel`, `harness clear-limit`, `runs show|logs|artifacts`, `plans show`, and the other `plans` subcommands) still prints one JSON object on stdout with those two fields; a failed MCP tool call returns `{ errorCode, message, nextSteps }` as `structuredContent`.

- Branch on `errorCode`, not on the message text. The codes and exit codes are listed in [Delegation Errors and Exit Codes](https://devintern.com/docs/code/delegation-errors).
- Follow `nextSteps` in order. Each `command` runs as written on the worker host (over SSH for a remote worker). Run it yourself when it only reads state or retries the same request with a fix the step names, such as the closest repo for `unknown_repo` or `--team` for `unknown_team`. Ask the user first when the step changes something they did not ask for: starting or installing the worker service (`no_worker`), signing in (`not_entitled`), clearing a usage limit (`harness_paused`), cancelling a task, or resuming one.
- A step with a `url` needs a person in a browser: give the user the link instead of opening it.
- Report a blocker only when no step applies or the steps did not fix it; then name the `errorCode` and what you ran.
- Older CLIs print no `errorCode`; fall back to stderr and the exit code.

## Local or remote worker

`devintern worker add` must run on the machine that runs the worker. The worker is remote when the user names an SSH host for it, or when `DEVINTERN_WORKER_SSH` is set in your environment (a skill convention; the CLI does not read it). In that case run every step below on that host: `ssh <host> '<command>'` for each `devintern` command and each workspace read, with paths such as `~/.devintern/workspace.toml` and `--workspace` resolved on the host. Do not look for a local install or local workspace in remote mode, and do not install DevIntern locally to work around a remote problem.

- Check `ssh <host> 'devintern worker add --help'` first. If `devintern` is not found over SSH, retry once with `~/.bun/bin/devintern`. If SSH itself fails (unknown host, authentication, timeout), report the blocker and point at the [remote delegation setup](https://devintern.com/docs/code/delegation#delegate-from-another-machine); do not change SSH or Tailscale configuration unasked.
- Send the brief on stdin with `--body-file -` (`ssh <host> "devintern worker add … --body-file - --json" < brief.md`) so the remote shell never parses it. Keep the title free of single quotes, or escape it for the remote shell.
- The worker uses its own checkout. Push the commits the task depends on, or copy the needed findings into the brief; local-only branches and files are invisible to it.
- A dropped SSH connection ends `--wait` locally but not the task. Prefer short bounded waits, and check `worker runs` over SSH before enqueueing again.

## Check the destination

- Check `devintern worker add --help` before dispatching. This command was introduced by [PR #278](https://github.com/getdevintern/devintern/pull/278); older installations do not support it. If unavailable, report the missing capability rather than silently switching to a foreground implementation run or installing an unreleased build.
- Read the selected workspace's `[[repos]]` names and remotes. The default file is `~/.devintern/workspace.toml`; honor an explicit workspace path or `DEVINTERN_WORKSPACE_DIR` override. Match the intended repository by remote, then use its registered name for `--repo`. Do not guess from the current directory's basename. Multiple repos require an explicit destination.
- A repo fixed to one `[[teams]]` entry (`repo = "<name>"`) runs ad-hoc tasks with that team's credentials automatically. If enqueueing fails because several teams are fixed to the repo, ask the user which team's credentials to use and pass it with `--team <name>`; do not pick one yourself.
- Enqueue only work covered by the user's request. Prefer independent tasks that can be reviewed separately. Coordinate overlapping changes or dependencies before dispatching several tasks. A worker agent should not delegate its own assigned implementation back into the worker unless explicitly asked to orchestrate further work.
- Missing workspace configuration, credentials, or automation access are setup issues. Report the specific blocker; do not change worker policy just to make enqueueing succeed.

## Prepare the handoff

Write a self-contained Markdown brief with the desired behavior, relevant files or symbols, acceptance criteria, scope boundaries, and useful verification commands. Include the necessary conversation context: the worker does not inherit this chat, uncommitted edits, or local-only files. Reference committed paths, accessible issue/PR URLs, and revisions when they matter. Include needed local findings in the brief itself; do not include credentials.

The body is limited to 20,000 characters. Prefer a file passed through `--body-file` over interpolating a long prompt into a shell command. Use a unique temporary file under `$TMPDIR` for each handoff and remove it after enqueueing has returned.

## Dispatch

For example, after writing the brief to `${TMPDIR:-/tmp}/devintern-task-UNIQUE.md`:

```bash
devintern worker add --repo backend \
  --title 'Fix checkout retry handling' \
  --body-file "${TMPDIR:-/tmp}/devintern-task-UNIQUE.md" \
  --idempotency-key checkout-retry-followup --json
```

Replace the example repo, file, title, and key with the actual task values. Add `--workspace /absolute/path/to/workspace.toml` when using a nondefault workspace. `--body-file -` reads the brief from stdin. Use a stable idempotency key for retries of the same intended dispatch, and different keys for distinct work.

- `--json` reserves stdout for one result object with `id`, `taskKey`, `repo`, `status`, and `deduplicated`; human diagnostics go to stderr. When every harness in the worker's `AGENT_HARNESS` chain is usage-limited, the object also has `harnessPausedUntil` (ISO-8601): the task is queued but cannot start before that time. Check the exit code as well as the result. A validation failure prints `{ error, errorCode, nextSteps }` instead (see "When a command or tool fails").
- Without `--wait`, success means the task was durably enqueued, not implemented. It remains queued if the daemon is stopped. Do not start a daemon implicitly just because a task is pending.
- Deduplication applies only while the matching task is pending or running. Reusing a key after settlement creates another occurrence. It is not permanent exactly-once delivery; do not blindly resubmit after an ambiguous response.
- Injected tasks bypass quiet hours. They inherit `[defaults].worker_task_args`, whose default is `--create-pr`; dispatch can therefore start work immediately and open a PR. They use the worker's automation entitlement.

For dependent work, enqueue every step immediately: dispatch the first task, then pass its `taskKey` to the next with `--after <taskKey>` (repeatable) instead of waiting for completion or a merge. A chain can span repos in the same workspace (for example a website task after a library task); a dependency in another repo always waits for its PR to merge, whatever the mode, so tell the user the dependent starts only after that merge. By default on GitHub repos (stacked mode; other hosts default to `--wait-merge` behavior) the worker holds the dependent task until its dependency succeeded, then branches from it and opens a PR stacked on it; the worker retargets and rebases that PR once the base merges. With `--wait-merge` it instead waits until the dependency's PR merges. Prefer the workspace default unless the caller asked for one mode. Check `devintern worker add --help` (or `devintern worker --help`) for `--after` first: older CLIs lack it, and then you must wait for the dependency before enqueueing the next task. The `--json` result includes `dependsOn` and `dependencyMode`; `devintern worker queue --json` shows a waiting or blocked task's reason.

Every delegated task opens its own PR from its own branch; it cannot add commits to an existing PR or someone else's branch. Only `worker add --resume <taskKey>` (the same task's prior branch, unless that branch is gone or its PR was merged or closed) and the worker's automatic review-feedback, CI-fix, and conflict runs continue an existing PR. If the user asks to change an existing PR, say so, then either make the change locally or delegate a task whose PR targets that PR's branch. A `Target branch: <branch>` line on its own line in the body (also `Base branch:` or `PR target:`) makes the task branch from that existing remote branch and open its PR into it (the default branch if it does not exist on the remote); it overrides stacking. A stacked task starts once its dependency's run succeeded; if the dependency fails, is cancelled, or its PR closes without merging, the dependent is blocked (before it starts it stays queued; after, its PR gets a blocked comment and is not retargeted). Read the reason in `worker queue --json` or `worker task show <taskKey> --json`.

Wait only when completion is needed for the caller's next step. Append `--wait --wait-timeout 600` for a bounded ten-minute wait, choosing a limit appropriate to the task. The CLI default is six hours; `0` disables the timeout. With `--wait --json`, stdout still contains one final object. Exit `0` indicates success and `1` indicates failure to complete the wait successfully.

A timeout, worker stop, or inconclusive wait can produce a `status: "failed"` result with an `error` even though the task itself has not failed or been cancelled. Inspect the error and existing run before considering another enqueue: `devintern worker runs --task-key <taskKey> --json` and `devintern worker runs show <id> --json` read the run history without the dashboard (they also work inside a sandbox), and `devintern worker logs --level warn` shows recent worker output. Do not edit the queue database or managed prompt files to retry or cancel work.

## Adjust a dispatched task

Read the full brief and state before deciding what to change: `devintern worker task show <taskKey> --json` returns the whole body (never truncated), the edit history, dependency states, pinned agent, recent runs, and a `resumable` flag with its reason. `devintern worker queue --json` is still the short queue view.

A **pending** task is edited in place; do not cancel and re-queue it under a new key:

```bash
devintern worker task update <taskKey> --after <dependencyKey> --json
devintern worker task update <taskKey> --body-file "${TMPDIR:-/tmp}/devintern-revised-brief-UNIQUE.md" --json
```

`task update` accepts `--title`, `--body`/`--body-file`, `--after` (add), `--remove-after`, `--clear-after`, `--stack`/`--wait-merge`, `--harness`, `--model`, and `--effort`. It applies the same dependency, body-size, and agent validation as `worker add`, re-evaluates the dependency verdict immediately, and fails with a clear state message if the worker claimed the row meanwhile.

For a **running** task, cancel it and let the worker stop the child: `devintern worker cancel <taskKey> --reason "..." --json`. The row settles `cancelled` (not `failed`) and its branch is kept, so `devintern worker add --resume <taskKey>` can continue later. When a task was handed back with a question or a blocker (`result.stopReason` in `task show`), ask the user for the decision, then send it with `devintern worker add --resume <taskKey> --message "<their reply>"`; do not answer for them. `--no-wait` returns after the stop request is accepted; otherwise the CLI waits up to `--timeout 60`. Only ad-hoc tasks are cancellable; tracker tasks, reviews, and automations are out of scope. A task that depends on the cancelled one stays blocked.

If DevIntern recorded a usage limit that is no longer true, clear it without restarting the worker: `devintern worker harness clear-limit <harness> --json`. The running worker drops its in-memory window and the highest-priority harness becomes active again. This changes DevIntern's bookkeeping only: a real limit is simply hit again on the next run.

## Report the outcome

Return the repository, task ID/key, and whether this was a new enqueue or a deduplicated task. Say whether the task is queued, completed, failed, or its completion is unknown. If the result carried `harnessPausedUntil`, say the task is queued behind a usage limit until that time. Once a task settled, read its `result` (from `--wait --json`, `devintern worker wait <taskKey>... --json`, or `devintern worker task show <taskKey> --json`) instead of looking the PR up separately: report `result.outcome`, the `prUrl` when present, every `result.verification` caveat, and `result.error` for a failure. To collect several delegated tasks at once, run `devintern worker wait k1 k2 --json` (add `--any` to react to the first one); it exits `0` success, `1` failed, `3` cancelled, `4` timed out. A response without `result` (enqueue only, or a task still running) does not provide a PR URL.

For exact command behavior, trust the installed CLI's `--help` (for example `devintern worker add --help`) over memory. The user-facing [delegation guide](https://devintern.com/docs/code/delegation) has more troubleshooting; in the DevIntern source repository it is `docs/code/delegation.md`.
