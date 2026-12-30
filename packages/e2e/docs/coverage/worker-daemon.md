# `devintern worker` daemon e2e coverage

Scope: the worker daemon loop: injected-task drain, generic tracker polling, scheduled automations and estimations, working windows, concurrency, orphan recovery, team routing, review/CI/conflict jobs, native service, and auto-update. Tracker-specific polling lives in the tracker files; relay, dashboard, harness failover, and Sentry have their own files.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Daemon: injected task drain, branch/PR, run record, worktree cleanup, graceful stop

- Surface: `devintern worker` surface
- Status: `default` / `live`
- Evidence: `tests/local/worker.test.ts`, `tests/code/gitlab-worker.test.ts`
- Missing: —
- Last reviewed: 2026-11-17

### Tracker polling and actioned deduplication

- Surface: `devintern worker` surface
- Status: `live`
- Evidence: GitLab worker suite; `tests/code/github-tracker-worker.test.ts` (`test:e2e:tracker`) for GitHub Issues
- Missing: Jira, Trello, Azure DevOps, Linear, and Asana: see the tracker files.
- Last reviewed: 2026-11-26

### Scheduled `[[automations]]`: schedule, no-op, branch/push policy, hot reload

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-automations.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: PR creation on a live code host (bare remote exposes no platform).
- Last reviewed: 2026-11-17

### Scheduled `[[estimations]]`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-scheduled-estimation.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live Jira project field behavior.
- Last reviewed: 2026-11-17

### Working windows / quiet hours

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-working-windows.test.ts`
- Missing: Additional timezone and daylight-saving scenarios.
- Last reviewed: 2026-11-17

### Workspace and per-repo concurrency

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-concurrency.test.ts`
- Missing: More than two repositories and mixed work sources.
- Last reviewed: 2026-11-17

### Orphan recovery after a crash

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-orphan-recovery.test.ts`
- Missing: Additional crash timing scenarios.
- Last reviewed: 2026-11-17

### Review polling, CI repair, conflict resolution

- Surface: `devintern worker` surface
- Status: `live`
- Evidence: GitLab worker suite; offline GitLab enabled paths in `tests/local/worker-conflict-failover.test.ts` and `tests/local/worker-relay-gitlab-events.test.ts`; opt-outs in the two rows below.
- Missing: GitHub parity (`code-host/github/reviews.ts` hardcodes `https://api.github.com`, so it cannot be faked offline) and `conflict_resolution = "scheduled"` (scheduled windows do not process GitLab MRs yet).
- Last reviewed: 2026-11-28

### GitLab `conflict_resolution = "disabled"` leaves a conflicting agent MR alone

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-gitlab-follow-up-opt-outs.test.ts` (`bun run --filter @devintern/e2e test`). A registered MR whose branch conflicts with its target (proved with `git merge-tree`) is polled every second. Over four registered-MR poll ticks (counted from the forge's request log), and after a relay `change.changed` hint for the MR, the worker runs no agent, pushes nothing, writes nothing to the forge (no note, no merge), leaves both branch tips unchanged, marks no conflict sync processed, and `worker runs --json` lists no run. Positive control in the same harness: a live switch to `"auto"` in `workspace.toml` resolves the MR once (one conflict agent run, a merge commit of the old head and the target, a plain `git push origin <branch>`), from the next poll tick or the next `change.changed`.
- Missing: The webhook (`devintern webhook serve`) conflict path with `"disabled"`; `"scheduled"` on GitLab (not implemented).
- Last reviewed: 2026-11-28

### GitLab `ci_failure_fix = false` runs no CI repair

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-gitlab-follow-up-opt-outs.test.ts`. The forge serves a failed pipeline and job for the registered MR's current head. With `ci_failure_fix = false` the worker logs `CI failure fixes disabled` at startup and, over four poll ticks and after a relay `ci.changed` hint, reads no pipeline, job, trace, or commit status, runs no agent, pushes no commit, writes nothing to the forge, and records no `ci_fix` run. Positive control in the same harness: a live switch to `true` runs exactly one CI repair (the failed job name and trace reach the prompt, one fast-forward commit, one `ci_fix` run). A live switch back to `false`, followed by a failed pipeline on the repair commit, reads no CI and runs nothing. The live reload is covered because `docs/code/pr-follow-up.md` documents these settings as applying without a restart.
- Missing: The webhook (`devintern webhook serve`) Pipeline/Job path with `ci_failure_fix = false`. The default is `false` (`DEFAULT_CI_FAILURE_FIX`), so the positive control sets `true` explicitly. The relay `ci.changed` positive control is in `worker-relay-gitlab-events.test.ts`, not repeated here.
- Last reviewed: 2026-11-28

### Native service install/uninstall

- Surface: `devintern worker` surface
- Status: `partial`
- Evidence: `tests/service/systemd-service.test.ts` (`bun run --filter @devintern/e2e test:e2e:service`; needs Docker). In a systemd container, `devintern worker service install` runs with no TTY: unlicensed it is refused (exit 2) and installs nothing; with `--force` it reports the license failure (exit 1, `start.permanent`), the unit ends `failed` with status 78 and no restarts, the reason is in `worker.stderr.log`, and `worker status` says the start failed. With the license bypass it reports a running worker; the unit has an absolute Bun runtime and bundle path, the recorded `PATH`, `WorkingDirectory=~/.devintern`, and `RestartPreventExitStatus=78`; the service reads the workspace `.env` and pushes a markdown task branch; `worker status` and `/api/worker` report the service pid; `kill -9` is restarted by systemd; `service stop` ends inactive with `Result=success` and exit 0 after "👋 Worker stopped", and `worker status` says stopped; `start` and `restart` wait for a running worker; a wizard run updates the unit in place; a `loginctl` that cannot enable lingering yields the `sudo loginctl enable-linger tester` warning; `uninstall` removes the unit and is idempotent.
- Missing: launchd (macOS); a real polkit-less `loginctl enable-linger` failure (the suite enables lingering as root so the user manager runs, and stubs `loginctl` for the warning).
- Last reviewed: 2026-11-26

### Auto-update

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-auto-update.test.ts` (`bun run --filter @devintern/e2e test`). The built bundle is copied to `<tmp>/prefix/lib/node_modules/@getdevintern/code` so install detection is real (`npm-global`); a loopback fake serves the registry `latest` document, and a `PATH` shim stands in for `npm`. (a) An idle worker with a newer `latest` calls the shim exactly once with `install -g @getdevintern/code@99.0.0` and logs the update, then exits 1 (service-manager path). (b) A worker running a slow agent task logs "waiting for idle" and makes no install until the task settles. (c) `[worker] auto_update = false` and `--no-update` install nothing and send no further registry requests across ticks. (d) A failing install logs the failure, is not retried on the next ticks, and the worker keeps serving an injected task.
- Missing: The successor-spawn path (no service manager; tests set `DEVINTERN_SERVICE=1`). Re-exec onto the new binary (the shim installs nothing). Real `bun-global` layout. Observed (unconfirmed intent): with `[worker] auto_update = false` the CLI startup notice still reads the registry once (it never installs); `--no-update` sends no request.
- Last reviewed: 2026-12-04

### Team routing, `env_file`, per-repo env

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-team-routing.test.ts`
- Missing: Additional team and repo combinations.
- Last reviewed: 2026-11-17

### Workspace pipeline_file: plugin steps run in order and a halt stops delivery

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-pipeline-file.test.ts` (`bun run --filter @devintern/e2e test`). A `[[repos]].pipeline_file` with `plugins: ["./steps/gate.ts"]` loads the TypeScript module from the workspace through the built CLI and runs it after `commit` with the step entry (minus `use`) as `create(config)`. `halt` ends the run `escalated` with the reason as `outcome_reason`, `failureStage`, and `failureCause`, marks the implementation stage failed, writes `implementation-summary-incomplete.md`, and skips `finalize`: no publish push and no PR attempt. With default settings the halted run's committed work is pushed to `feature/<key>` (unfinished-work preservation, `outcome_reason` names the branch); with `DEVINTERN_PUSH_UNFINISHED_WORK=0` the bare remote has no task branch. `warn` prints the warning after `commit`, and delivery continues through `finalize` to the push.
- Missing: Built-in `verify` (model-driven) and `repeat` results; `haltKind: "stop"`; `StepExecutionError` retry; PR creation on a live code host (the bare remote has none). The warning appears only in the task log, not on the run record or `worker runs show`.
- Last reviewed: 2026-11-27

### Workspace pipeline_file precedence: [[repos]] over [defaults] over built-in

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-pipeline-file.test.ts`. In a two-repo workspace, repo A with its own `pipeline_file` runs only A's plugin step, and repo B runs only `[defaults].pipeline_file`'s step. Per-step markers carrying the pinned repo name show the lists were not merged. Both repositories commit a `.devintern-code/settings.json` `pipeline` whose own plugin never runs, and the worker prints "defines a pipeline, which is not read" for each. Each task logs its selected scope and file, and both branches are pushed.
- Missing: Live reload of `[defaults].pipeline_file` between tasks; team-routed (tracker-polled) tasks; `~/` and absolute `pipeline_file` forms; package-name plugins.
- Last reviewed: 2026-11-27

### Invalid or missing workspace pipeline_file fails the run closed

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-pipeline-file.test.ts`. A `pipeline_file` that does not exist, one with a plugin step after `finalize`, and one whose plugin is named `verify` (reserved) each fail the run: the queue row is `failed`, the run is `failed` with an `outcome_reason` naming the repository and the file, and the task log carries the full error. The task logs no `🧩 Pipeline:` line (no built-in fallback), no commit, and no push; the bare remote keeps only the base branch. Observed: validation runs before the agent, so the fake agent was never started and no plugin step ran. The worker keeps running.
- Missing: Invalid JSON and a non-array `steps`; an invalid `[defaults].pipeline_file`; a plugin module that fails to import.
- Last reviewed: 2026-11-27

### `[[model_routing.rules]]` choose the implementation model

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-model-routing.test.ts` (`bun run --filter @devintern/e2e test`). The fake feasibility answer (`size: "small"`) skips a rule for large tasks and matches a split rule; the implementation starts with the chosen `--model`. After a usage limit and a live change of the weights, the resumed run uses the same model and records the original weights. `worker runs show` (text and `--json`) names the rule on both runs. A `Model:` line and `worker task update --model` win, and those runs record no rule.
- Missing: Failover to another harness (unit tests only); tracker-polled tasks; the run page in a browser.
- Last reviewed: 2026-12-25

### `max_open_prs` holds new tickets until an open PR is merged

- Surface: `devintern worker` surface
- Status: `partial`
- Evidence: `tests/local/worker-open-pr-limit.test.ts` (`bun run --filter @devintern/e2e test`). With `max_open_prs = 1` and one open PR, a second ready GitHub issue gets no run, no agent and no write over several polls; the log, `worker queue` (text and `--json`), `worker status` (text and `--json`) and `/api/queue` name the limit; an ad-hoc task still runs; merging the open PRs starts the untouched issue.
- Missing: Datadog fixes, and Bitbucket (unit tests only). Sentry fixes have their own row, `e2e-worker-daemon-open-pr-limit-sentry`.
- Last reviewed: 2026-12-28

### `max_runs_per_day` holds new jobs and a raised cap releases them

- Surface: `devintern worker` surface
- Status: `partial`
- Evidence: `tests/local/worker-daily-cap.test.ts` (`bun run --filter @devintern/e2e test`). With `max_runs_per_day = 1` the first injected task runs; the second is held (no run record, one agent invocation over a quiet period), the log shows `pausing new jobs: daily cap reached: 1/1 runs (max_runs_per_day)`, and `worker status --json` reports `dailyCap.runs` 1, and `GET /api/queue` lists it once with `waitingOn: "daily-cap"` and the cap reason in `blockReason`. Raising the cap in `workspace.toml` without a restart logs `no jobs are waiting on the daily cap any more` and the task settles `done` (`runs` 2) and leaves the queue list. A scheduled automation triggered through the dashboard is held too: `GET /api/queue` lists it with `waitingOn: "daily-cap"` and the cap reason in `blockReason`, no run is recorded, and after a worker restart the count is still 1. `e2e-worker-daemon-daily-agent-minutes-cap`: with `max_agent_minutes_per_day = 60` and no history a task runs; after run records inserted while the worker is stopped (10 hours before local midnight, 40 minutes across it of which 10 are after, 50 minutes today) a new task is held with no run record and no further agent call, the log and `GET /api/queue` give `60/60 agent minutes (max_agent_minutes_per_day)`, and `worker status --json` reports `agentMinutes` 60, the limit, and `reached`. Raising the cap to 120 without a restart runs it once.
- Missing: PR jobs and estimations held by a cap. The reset at local midnight and a still-running job have their own rows, `e2e-worker-daemon-daily-cap-midnight-reset` and `e2e-worker-daemon-minutes-cap-running-job`. Observed: cancelling a held task takes effect only once it is admitted (it stays `running` with `cancelling` until then). A run near local midnight can see the count reset.
- Last reviewed: 2026-12-28

### Host memory and disk admission hold new jobs

- Surface: `devintern worker` surface
- Status: `partial`
- Evidence: `tests/local/worker-host-admission.test.ts` (`bun run --filter @devintern/e2e test`), with `helpers/fake-host-pressure-preload.cjs` faking `/proc/meminfo`, `/proc/pressure/memory`, and `statfsSync` of the worker's temp directory from a JSON file rewritten while the worker runs. Low `MemAvailable` and, separately, PSI `some avg10` 60 each hold an injected task (no run record, no agent start) with a `pausing new jobs:` reason; a job already running when the pressure starts finishes; clearing the signal logs `no jobs are waiting on memory any more` and the task settles. `e2e-worker-daemon-workspace-disk-admission`: with a healthy temp filesystem, low free space and, separately, low free inodes on the workspace directory's filesystem hold a task; the log and the `blockReason` in `GET /api/queue` name the workspace path, and the task runs once it clears. Low free space (`<tmp> is nearly full: … free (limit …)`) and low free inodes (`… is nearly out of inodes: 5,000 free (limit 200,000)`) hold a task until cleared (`no jobs are waiting on free disk space any more`). `DEVINTERN_MEMORY_ADMISSION=0` with `DEVINTERN_DISK_ADMISSION=0` start a task under all fake pressure with no pause line. `e2e-worker-daemon-held-task-waiting-on`: with the embedded dashboard on, `GET /api/queue` lists a task held for memory, and one held for disk, exactly once with `waitingOn: "memory"` / `"disk"` and the matching wait message, and drops it once it has run. `worker queue --json` lists the same kind of task while it is pending, but not while it is held, as `docs/code/dashboard.md` documents.
- Missing: the worker's own cgroup budget signal; each gate disabled alone.
- Last reviewed: 2026-12-23

### A scheduled automation that cannot start is recorded and retried once

- Gap id: `e2e-worker-daemon-automation-start-failure-recorded`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-automation-start-failure.test.ts` (`bun run --filter @devintern/e2e test`). A real fetch failure (bare remote moved aside) and, separately, a missing `prompt_file` each leave a `scheduled`, `failed` run whose reason starts `could not start:`, listed by `worker runs --automation <id> --json`, with no agent call, the lease released, one catch-up queued at least 5 minutes ahead and before the next scheduled time, a `retrying at <iso>` log line, and the worker still running. Observed: a fetch failure right after a successful run also raises an `automation_broke` notification and an environment-class `source_unhealthy` one (checked by hand, not asserted).
- Missing: a full disk as the cause; a catch-up that would fall after the next scheduled occurrence (none queued); notification delivery.
- Last reviewed: 2026-12-22

### The start-failure catch-up runs once and is not repeated

- Gap id: `e2e-worker-daemon-automation-start-failure-catch-up`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-automation-start-failure.test.ts` (`bun run --filter @devintern/e2e test`). With the remote restored, the catch-up succeeds and the cursor is back on the regular schedule. With the cause left in place (remote, or `prompt_file`), the catch-up records a second failed run, logs `not retried until the next scheduled occurrence`, and leaves no pending catch-up.
- Missing: waiting out the real 5 minute delay (the test moves the durable cursor between a stop and a start).
- Last reviewed: 2026-12-22

### `max_open_prs` holds scheduled automations with `open_pr = true` and runs a held one once

- Gap id: `e2e-worker-daemon-open-pr-limit-automations`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-open-pr-limit.test.ts` (`bun run --filter @devintern/e2e test`). At the limit, an `open_pr = true` automation that missed three occurrences starts no run, agent or PR and stays due, while an automation without `open_pr` runs twice, each time in a scheduler pass that checks the held one first. The dashboard's **Run now** starts it at the limit and leaves the held occurrence due. After the merge it runs once, the cursor moves one interval ahead, and it does not run again once its own PR is merged too.
- Missing: waiting out real intervals (the test moves the durable cursors); GitLab and Bitbucket repositories; live GitHub behavior, which a fake cannot prove.
- Observed (unconfirmed intent): `worker run-now` does not start automations, held or not; it only drains new tasks. The docs give **Run now** in the dashboard as the way to start one early, so the test uses that.
- Last reviewed: 2026-12-26

### `max_open_prs` lets only one of two tickets that become ready in the same poll start

- Gap id: `e2e-worker-daemon-open-pr-limit-same-poll`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-open-pr-limit.test.ts` (`bun run --filter @devintern/e2e test`). Two GitHub issues are ready before the worker starts, no PR is open, and the first agent is held mid-run. The other issue gets no run, comment or label write over several polls, and `worker queue --json` names the limit with `0 of 1 ... and 1 started run may open another`. An ad-hoc task then runs beside the first one, so repository concurrency is not what holds the issue. One PR opens; after its merge the second issue runs.
- Missing: two teams or trackers that share a repository; GitLab and Bitbucket repositories; live GitHub behavior, which a fake cannot prove.
- Last reviewed: 2026-12-26

### A changed `max_open_prs` applies on reload, and a repo's value replaces the default

- Gap id: `e2e-worker-daemon-open-pr-limit-reload`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-open-pr-limit.test.ts` (`bun run --filter @devintern/e2e test`). While `[defaults] max_open_prs = 1` holds an issue, adding `max_open_prs = 0` to the `[[repos]]` entry starts it in the same worker process with the first PR still open. `worker status --json` lists the repository at 1 of 1 before the edit and has no `openPrLimits` after it, because `0` means no limit.
- Missing: raising, lowering or adding a limit on reload; a non-zero repository value; live GitHub behavior, which a fake cannot prove. `worker status` reads `workspace.toml` itself, so the started ticket, not the status, proves the reload.
- Last reviewed: 2026-12-26

### A tracker search outage while polling loses no ticket

- Gap id: `e2e-worker-daemon-tracker-search-outage`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-tracker-outage.test.ts` (`bun run --filter @devintern/e2e test`). After one Jira ticket ran, the search answers 503 and then 401 over several ticks, and a second ticket is created meanwhile. The worker stays up, logs `polling tick failed` with each status, keeps the poll cursor, and starts no run, agent or write, including after a restart during the outage. After recovery the second ticket runs exactly once and the first does not run again.
- Missing: other trackers; outages of other Jira routes; network errors and timeouts; retries (the test sets `DEVINTERN_FETCH_MAX_RETRIES=0`); an outage longer than the change detector's lookback window. Live Jira behavior is unproven, since a fake cannot detect provider drift.
- Last reviewed: 2026-12-27

### `max_open_prs` on a GitLab repository releases on a merged or closed merge request

- Gap id: `e2e-worker-daemon-open-pr-limit-gitlab`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-open-pr-limit-gitlab.test.ts` (`bun run --filter @devintern/e2e test`). With `max_open_prs = 1`, a polled Jira ticket opens a merge request and a second one gets no run, agent, comment or transition, with the limit as its reason in `worker queue --json`. Merging the first merge request in one case, and closing it unmerged in the other, releases the second, which runs once.
- Missing: automations and same-poll tickets on GitLab; GitLab Issues as the tracker; relay-delivered close events. Live GitLab behavior is unproven, since a fake cannot detect provider drift.
- Last reviewed: 2026-12-27

### `e2e-worker-daemon-daily-cap-midnight-reset`: a held job starts by itself after local midnight

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-daily-cap-clock.test.ts` (`bun run --filter @devintern/e2e test`), once with `max_runs_per_day = 1` and once with `max_agent_minutes_per_day = 60`. A second ad-hoc task is held with the documented reason in the log, `GET /api/queue` and `worker status --json`. With the daemon's clock at 23:55 local time, three more admission re-checks release nothing. At 00:01 the task runs once in the same worker process, the log says once that no jobs wait on the cap any more, and `worker status` counts 0.
- Missing: a real midnight and a daylight-saving change (the clock is moved, in a fixed-offset zone); automations and PR jobs held over midnight. Task processes keep real time, so their run records stay on the day before; the new day's own count is not tested.
- Last reviewed: 2026-12-28

### `e2e-worker-daemon-minutes-cap-running-job`: a running job uses up `max_agent_minutes_per_day`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-daily-cap-clock.test.ts` (`bun run --filter @devintern/e2e test`). With a cap of 30 minutes, two slots and one agent held open, a second task runs beside it 20 minutes in. 31 minutes in, a third task does not start over three more admission re-checks; the log, `GET /api/queue` and `worker status --json` name the minutes cap. The running job keeps its process, its only agent finishes, and it settles `done`. The third task starts only after that.
- Missing: a job that really runs that long. The finished job's record has its real length, so the test cannot show the cap still holding after a long job ends.
- Last reviewed: 2026-12-28

### `e2e-worker-daemon-open-pr-limit-sentry`: `max_open_prs` holds a Sentry fix until the open PR is merged

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-open-pr-limit-sentry.test.ts` (`bun run --filter @devintern/e2e test`). With `max_open_prs = 1` and a task's PR open, an eligible Sentry issue gets no run, agent, PR or comment over several polls, before and after a worker restart, and has no `processed_events` claim. `worker status --json` shows the repository holding at 1 of 1. After the merge the fix runs once, opens its PR and comments once. Once that PR is merged too, further Sentry polls start nothing.
- Missing: Datadog fixes (same code path, unit tests only); GitLab repositories; relayed Sentry events; several issues in one poll. A fake cannot detect a change in Sentry's or GitHub's real API.
- Observed (unconfirmed intent): at the limit the worker does not read Sentry at all, and the held fix is not in `worker queue`. The docs promise the queue entry for tickets only.
- Last reviewed: 2026-12-28

### `e2e-worker-daemon-abandoned-config-lock`: an abandoned `config.lock` in the shared clone does not stop tasks

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-config-lock.test.ts` (`bun run --filter @devintern/e2e test`). After one task configured the clone, an empty `config.lock` with mode `0444` and a date in 2001 blocks a plain `git config` write there. The repository's `remote` in `workspace.toml` then changes, so the next task must write the new origin. That task succeeds, its branch is in the new remote only, the file is gone, and the log names the removed path once.
- Missing: a real agent sandbox that leaves the file behind; a placeholder that is still mounted (unit tests only); macOS. Needs a readable `/proc/*/mountinfo` for every process on Linux: the worker keeps the file otherwise, and the test fails with a message that says so.
- Last reviewed: 2026-12-30

### `e2e-worker-daemon-config-lock-kept`: a `config.lock` that may be in use is left alone

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-config-lock.test.ts` (`bun run --filter @devintern/e2e test`), with `maintenance.worktree-prune.auto` unset so each task start wants a config write. With a placeholder made just now, two tasks in one worker process succeed, the file keeps its inode and modification time, and the pruning warning appears once and explains the file. A read-only lock from 2001 with content, and an empty writable one, are unchanged after a task that succeeds, and the warning reports Git's lock error instead.
- Missing: a real agent sandbox that holds or leaves the file; an old placeholder that is still mounted (unit tests only); a kept lock that stops a task because the origin or `extensions.worktreeConfig` must be written. Needs a readable `/proc/*/mountinfo`, as above.
- Last reviewed: 2026-12-30

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 13: Quiet hours, concurrency, and orphan recovery on a deterministic local workspace. Scheduled automations are implemented by `tests/local/worker-automations.test.ts`. Scheduled estimations are implemented by `tests/local/worker-scheduled-estimation.test.ts`.
- Priority 18: Native service install and auto-update in a sandboxed user-scope fixture. The systemd install is covered by `tests/service/systemd-service.test.ts`; launchd remains. ~~Auto-update~~ is covered by `tests/local/worker-auto-update.test.ts`.

## Test notes

### Scheduled workspace automations

`tests/local/worker-automations.test.ts` starts one real `devintern worker`
against a throwaway workspace whose `[[automations]]` entries are all scheduled
on the next cron minute (`cron = "* * * * *"`). It seeds a local bare Git remote
from `fixtures/simple-project`, uses the deterministic fake agent, and reads the
queue database and the bare remote instead of parsing CLI stdout. The matrix
covers:

- `open_pr = true`: the run is `scheduled`, records a branch, and the branch on
  the bare remote changes exactly `src/greeting.ts` in one commit. PR creation
  itself is not covered here: the bare remote has no detectable code-host
  platform, so the run succeeds with `pr_url` null and the code-host suites own
  that path. A second workspace in the same file omits `--create-pr` from its
  defaults, proving the automation's own `open_pr` opt-in still pushes a branch.
- `open_pr = false`: the agent still runs (each invocation is attributed to its
  automation via `DEVINTERN_AUTOMATION_ID`), but the per-automation policy
  (`--no-git`) suppresses the branch and push even though the workspace
  `worker_task_args` include `--create-pr`.
- `allow_no_changes = true` with an `E2E_NO_CHANGE` prompt: the unchanged run
  succeeds and publishes no branch or commit (a local branch may still be
  recorded).
- `allow_no_changes` unset with the same prompt: the run fails with the
  documented missing-commit reason and publishes nothing.
- Occurrence markdown files exist under `<workspace>/automations/<id>/`,
  `automation_schedules` has one row per enabled automation, and no unconfigured
  automation produces a run.
- After the first window settles, a fifth automation is appended to
  `workspace.toml`; the live reloader registers it with the next
  `* * * * *` minute boundary as its cursor. Unless that boundary is under
  five seconds away, the test moves the cursor to just ahead of now and appends
  a disabled entry to trigger a second reload, which re-arms the live timer
  from the moved cursor. The timer (not a startup tick) then claims the
  occurrence and records a `scheduled` run.

No case waits for a real cron boundary: due occurrences come from a restart
with moved cursors or from the re-armed live timer, so the file takes well
under a minute. Run it with the rest of the default local suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Scheduled Jira story-point estimation

`tests/local/worker-scheduled-estimation.test.ts` starts one real
`devintern worker` with an `[[estimations]]` table against the in-process Jira
fake (`providers/fake-jira.ts`). No Jira project, token, or network access is
required. Build the CLI first; the test skips only when `packages/code/dist`
is absent, and a skip is not a pass.

The workspace is the usual temp worker fixture: isolated HOME, local bare Git
remote, deterministic agent, telemetry and license checks disabled. `[defaults].tracker`
is `jira` and the fake's environment is passed only into that process. Project
settings name `storyPointsField: "customfield_10016"`. The enabled entry uses
`interval = "15m"` and a JQL query. A second entry is disabled and would match
a decoy; it must not be scheduled.

The test does not sleep for the interval. It waits until the durable schedule
row is a future occurrence and no search has run, stops the worker, moves that
cursor into the past (several missed windows the first time), and starts again.
Startup coalesces those windows into one sweep. The fake records the JQL. The
sweep writes story points and one estimation comment on the issue created 48
hours earlier, records origin `estimate` with the schedule id, and invokes the
agent in estimate mode. An issue the same query selects but that was just
created is skipped for the 24 hour rule. The workspace defaults still contain
`--create-pr`; the sweep does not create a branch, pull request, or commit. A
second driven occurrence searches again and does not estimate the unchanged
issue.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker working windows

`tests/local/worker-working-windows.test.ts` verifies that a ready task waits outside the configured UTC windows and that `worker run-now` drains it once.

### Multi-repo team routing

`tests/local/worker-team-routing.test.ts` verifies team routing, ambiguous and unrouted task skips, and layered repo and team environment settings with local bare remotes.

### Native systemd service

- Proves: `devintern worker service` on a blank Debian box with systemd as PID 1, with no TTY: the readiness refusal and the honest license-failure report (unit `failed`, status 78, no restart loop, reason in the worker log and `worker status`), then with a license a running worker (unit contents, enabled and active), that the service loads `~/.devintern/.env` (license skip, agent path, `MARKDOWN_TASKS_DIR`) and pushes a task branch to a local bare remote (on a host with no global git config, so the commit carries the `DevIntern` fallback identity), that `worker status` and the dashboard see the service pid, restart after `kill -9`, a clean `stop` (inactive, exit 0, status stopped), `start`/`restart`, an in-place update from the wizard, the lingering warning, and `uninstall`.
- How: `scripts/service.ts` packs the built CLI with `bun pm pack`; `helpers/systemd-container.ts` builds `infrastructure/service/Dockerfile`, which installs the tarball with `bun add -g` for a non-root user, starts a privileged container (never `--network host`), and enables lingering as root. `worker init --non-interactive` writes the markdown workspace without the license bypass; the suite adds `DEVINTERN_SKIP_LICENSE_CHECK=1` to the workspace `.env` only for the success path. `expect` drives the interactive wizard for the in-place update. The workspace `.env` sets `TASK_TRACKER=markdown`, because the wizard reads the tracker from there and not from `[defaults].tracker`. The lingering warning uses a stub `loginctl` on `PATH` for that one install.
- Run: `bun run --filter @devintern/e2e test:e2e:service`.
- Prerequisites: the built CLI and a Docker daemon your user can access. No network credentials. The first run builds the image (about a minute); the suite then takes about 45 s, most of it the unit's `RestartSec=30`. The container is removed afterwards; the `devintern-e2e-systemd:local` image stays cached.

### tests/local/worker-pipeline-file.test.ts

- Proves: workspace `pipeline_file` behavior in a real `devintern worker` run of the built CLI. A plugin step runs between `commit` and `finalize` and receives its options. `halt` stops delivery and `warn` continues to the push. A `[[repos]]` file wins over `[defaults]` and the two are never merged, and a committed checkout `pipeline` is ignored with a warning. Missing or invalid files fail the run closed before the agent starts.
- How: `WorkerFixture` (gaps 1 and 3) and `MultiRepoWorkerFixture` (precedence) with local bare remotes, ad-hoc tasks via `worker add`, and the deterministic fake agent in its normal implement mode. `helpers/pipeline-file.ts` writes `<workspace>/pipelines/*.json` and dependency-free plugin modules under `pipelines/steps/`. Each plugin writes a JSON marker (step, pinned repo, task key, `create(config)` options, `committed`) to a test-owned directory, and the task prompt selects `halt` or `warn`. Assertions read the queue and run rows, `worker runs show --json`, `git ls-remote --heads` on the bare remotes, the markers, and the worker log.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-pipeline-file.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI only. No network or credentials. About 10 s for the three tests.

### tests/local/worker-gitlab-follow-up-opt-outs.test.ts

- Proves: the GitLab follow-up kill switches on a running `devintern worker`. `[workspace].conflict_resolution = "disabled"` leaves a conflicting registered MR alone, and `[workspace].ci_failure_fix = false` runs no CI repair for a failed pipeline on the MR's head. Both hold on poll ticks and for relay hints (`change.changed`, `ci.changed`). Each case then edits `workspace.toml` live as a positive control: `"auto"` resolves the conflict once, and `true` runs one CI repair. Switching CI fix back to `false` stops it again.
- How: `WorkerFixture` with the deterministic fake agent, a loopback `FakeGitlabForge` (optional `ci` failure), and git fetch/push rewritten onto the local bare repository by `helpers/gitlab-worker-follow-up.ts` (shared with `worker-conflict-failover.test.ts` and `worker-relay-gitlab-events.test.ts`), which also registers MR !1 in `agent_prs`. The poll cases use `poll_interval = 1` and count `merge_requests/1/discussions` reads as completed ticks, not sleeps. The relay case uses `FakeRelay` with `poll_interval = 3600` and waits for the cursor to move past each envelope. The forge and relay tokens are random per test. A refusing recording proxy is set as `HTTP(S)_PROXY`, and the test asserts it saw no request, and that no token (raw or URL-encoded) appears in worker output, `worker runs --json`, forge notes, or files under the fixture root. Assertions read the forge request and mutation logs, the git argv log, the bare repository, `processed_events`, the run table, and `worker runs --json`.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-gitlab-follow-up-opt-outs.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 20 s for the three tests.

### `tests/local/worker-auto-update.test.ts`

Run: `bun run --filter @devintern/e2e test` (needs `bun run --filter @getdevintern/code build` first; skipped when `packages/code/dist/index.js` is absent). No other prerequisites, and no request leaves loopback. The daemon preloads `helpers/npm-registry-redirect-preload.cjs`, which redirects `https://registry.npmjs.org` to the fake and shortens the 60 s update tick to 1 s; `helpers/auto-update-fixture.ts` builds the fake global install, registry, and `npm` shim. Takes about 20 s.

### `tests/local/worker-daily-cap.test.ts`

- Proves: `[workspace.execution] max_runs_per_day` holds new jobs, shows why (log, `worker status --json`, `/api/queue` for an automation), and releases them when the cap is raised on reload; the count survives a restart. `max_agent_minutes_per_day` holds and releases the same way from recorded run time since local midnight (`WorkerFixture.insertFinishedRuns`). That case pins the worker's `TZ` to a fixed-offset zone where it is about noon, so it does not depend on the host's time of day.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-daily-cap.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI only. No network or credentials. About 30 s. The dashboard's automation run route answers only once the run is admitted, so the test leaves that request pending.

### `tests/local/worker-open-pr-limit.test.ts`

- Proves: `max_open_prs` holds a ready polled ticket without touching it, shows why, lets a person's task run, and starts the ticket once the worker sees the open PRs merged. Three more tests cover the other cases:
  - An `open_pr = true` automation is held, can be started with **Run now**, and catches up once after the merge. Its interval is 10 minutes, much longer than the test, so a second scheduled run could only be a replayed occurrence. The cursors are moved, not waited for.
  - Of two issues ready in the same poll, one starts and the other waits for its PR. `helpers/agent-gate.ts` keeps the first run in progress meanwhile.
  - `max_open_prs = 0` on the `[[repos]]` entry replaces the default on a live reload and starts the held issue.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-open-pr-limit.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 2 minutes for the four tests.

### `tests/local/worker-host-admission.test.ts`

- Proves: the memory and disk admission gates of a real worker (temp and workspace filesystems), driven by `helpers/fake-host-pressure-preload.cjs` (loaded only into the daemon with `daemonBunArgs`; it reads `E2E_HOST_PRESSURE_FILE` on every call, so state flips while the worker runs).
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-host-admission.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI only. No network or credentials. About 100 s for the four tests, mostly quiet periods that show a task stays held.
- Queue reason: the memory and disk cases also enable the embedded dashboard and check `GET /api/queue` and `worker queue --json` for the held task.

### `tests/local/worker-automation-start-failure.test.ts`

- Proves: an automation occurrence that cannot start (unreachable remote, missing `prompt_file`) is recorded as a failed run and retried once: the catch-up succeeds when the cause is fixed, and a second failure waits for the next scheduled occurrence. The unreachable-remote and missing-file runs make no agent call.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-automation-start-failure.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 15 s.

### `tests/local/worker-tracker-outage.test.ts`

- Proves: a tracker search outage (503, then 401) does not move the poll cursor or start work, the worker survives it and a restart, and a ticket created meanwhile runs exactly once after recovery. `FakeJiraTracker.failSearches(status)` makes the outage.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-tracker-outage.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 15 s.

### `tests/local/worker-open-pr-limit-gitlab.test.ts`

- Proves: `max_open_prs` holds a polled ticket while a GitLab merge request is open, and releases it when the merge request is merged, or closed without merging. `poll_interval = 1` also drives the merge request poller, as in the GitHub test, so the release takes seconds.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-open-pr-limit-gitlab.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 40 s for the two cases.

### `tests/local/worker-daily-cap-clock.test.ts`

- Proves: a job held by either daily cap starts by itself once the worker's clock passes local midnight, and not at 23:55; a job that is still running counts toward the minutes cap, holds the next job while a slot is free, and is not interrupted. `helpers/clocked-cap-worker.ts` moves only the daemon's clock and pins `TZ` to a zone where it is about noon. `helpers/admission-recheck-preload.cjs` shortens the daemon's 15 s re-check of held jobs to 1 s and records each one, so "still held" is counted, not slept.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test --timeout 30000 tests/local/worker-daily-cap-clock.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 30 s for the three cases.

### `tests/local/worker-open-pr-limit-sentry.test.ts`

- Proves: `max_open_prs` holds an eligible Sentry issue without claiming it, across a restart, and its fix runs once after the open PR is merged. The issue crosses `min_occurrences` only once that PR is open, so it cannot run first. The polls counted during the hold are the worker's reads of the open PR, because the monitor does not read Sentry at the limit.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test --timeout 30000 tests/local/worker-open-pr-limit-sentry.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI and `git`. No network or credentials. About 20 s.

### `tests/local/worker-config-lock.test.ts`

- Proves: the worker removes a leftover sandbox `config.lock` from its shared clone only when it is certainly abandoned, and leaves a recent placeholder, a lock with content and a writable lock alone. The repository name is unique per run, because the worker's mount check compares only `<name>.git/config.lock` across all processes.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test --timeout 30000 tests/local/worker-config-lock.test.ts` from `packages/e2e`).
- Prerequisites: the built CLI, `git`, and on Linux a readable `/proc/*/mountinfo` for every process. No network or credentials. About 90 s for the four cases.
