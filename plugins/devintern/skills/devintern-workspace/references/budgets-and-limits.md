# Configure budgets, capacity, and agent limits

Use this when the user wants to cap how much agent work the worker does, hold new tickets while pull requests wait for review, run jobs in parallel, protect the host's memory, or keep working when an agent hits its usage limit. User guides: [concurrency, memory, and daily cap](https://devintern.com/docs/code/workspaces#bounded-host-concurrency), [memory limits](https://devintern.com/docs/code/worker-service#memory-limits), and [harness failover](https://devintern.com/docs/code/agent-harness#failover-across-multiple-harnesses). In a source checkout, use `docs/code/workspaces.md`, `docs/code/worker.md`, `docs/code/agent-harness.md`, and `packages/code/src/lib/workspace/config-workspace-settings.ts`. Installed skills must work without that checkout.

## Keys

These live in `[workspace.execution]`; for `max_open_prs`, see below.

| Key                         | Default                 | What it does                                                                                                                                  | Applies             |
| --------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `max_concurrency`           | `1`                     | Agent jobs running at once across the workspace.                                                                                              | on reload           |
| `max_concurrency_per_repo`  | `1`                     | Task and PR jobs at once on one repo; one PR job per repo can always start. Cannot exceed `max_concurrency`. Automations do not count against it. | on reload           |
| `isolation`                 | unset                   | Must be `"best_effort_host"` when either limit is above 1. Only accepted value.                                                               | on reload           |
| `max_runs_per_day`          | unset (no cap)          | Jobs started per local calendar day: tasks, ad-hoc tasks, PR jobs, auto-merge checks, automations, estimations, and manual `devintern <TASK>` runs on the host. | on reload           |
| `max_agent_minutes_per_day` | unset (no cap)          | Wall-clock minutes of those runs per local day, including running ones.                                                                       | on reload           |
| `memory_high_percent`       | `50`                    | systemd `MemoryHigh` for the whole worker (throttling), percent of host RAM.                                                                  | `worker service install` |
| `memory_max_percent`        | `65`                    | systemd `MemoryMax` hard cap.                                                                                                                 | `worker service install` |
| `memory_swap_max_percent`   | `15`                    | systemd `MemorySwapMax` (0 to 200; `0` gives no swap).                                                                                        | `worker service install` |
| `job_memory_max_percent`    | half of `memory_max_percent`, below `memory_high_percent` | Per-job cap; a job over it is stopped alone. `0` turns it off. Cannot exceed `memory_max_percent`.        | worker restart      |

The memory keys are Linux systemd only: a worker started by hand, macOS launchd, and runs with `AGENT_SANDBOX=docker` (the agent runs in a microVM outside the cgroup) are not bounded by them. The worker also pauses new jobs on its own when host memory runs low.

### Open pull request limit

`max_open_prs` goes in `[defaults]` (every repository) or `[[repos]]` (replaces the default). Unset or `0` means no limit. It applies on reload.

- Counts open pull requests DevIntern created in the repository, plus running tasks that may still open one.
- Holds new tracker tickets, Sentry and Datadog fixes, and `[[automations]]` with `open_pr = true`. They start by themselves once a pull request is merged or closed.
- Never holds follow-ups on existing pull requests, tickets that already have an open DevIntern pull request, or work a person starts (`worker add`, retries, "Run now").
- Ignored where the worker cannot see pull requests close (Bitbucket, or no PR follow-up set up); `devintern worker doctor` warns about those repositories.
- `devintern worker queue` lists held tickets (`waitingOn: "open-pr-limit"` in `--json`), and `devintern worker status` prints `Open pull requests:` (`openPrLimits` in `--json`).

## Safety notes

- Do not raise concurrency unless asked. `best_effort_host` is **not isolation**: parallel jobs share ports, processes, Docker, caches, and agent quota, which can cause `EADDRINUSE` and lock errors. Ask whether the repositories' tests tolerate that.
- Caps never stop a running job. When a cap is reached, new jobs wait until local midnight on the worker host, so the minutes cap can be overshot by jobs already running.
- Keep an explicit `job_memory_max_percent` below `memory_high_percent`, or one job reaching the throttle slows every job.
- Changing memory percentages needs `devintern worker service install`, which rewrites the unit and restarts the worker, stopping running jobs. Run it only when the user asked for the change, preferably while `devintern worker overview` shows no running jobs. `devintern worker restart --when-idle` waits for jobs but does not rewrite the unit.

## Agent chain and usage limits

The agent chain is the `AGENT_HARNESS` value in the workspace `.env`, comma-separated in priority order, for example `AGENT_HARNESS=codex,claude`. It is an environment setting, not a `workspace.toml` key. Give each fallback its own `<HARNESS>_MODEL`; `AGENT_MODEL` and `AGENT_CLI_PATH` apply only to the first entry. Changing the shared `.env` needs a worker restart.

When an agent reports a usage limit, the worker waits until the reset time in the message (1 hour, doubling up to 24, when it has none) and moves work to the next harness with capacity. It returns to the first harness once its limit resets. What the user sees:

| Situation                                | Where it shows                                                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| One harness limited, a fallback is free  | `devintern worker overview --json`: that entry has `state: "limited"` and `limitedUntil`; `active` names the fallback.  |
| Every harness limited                    | Overview `harnesses.allExhausted: true` and `resumesAt`; log `⏳ pickup paused: no agent harness is available until …`; `▶️ pickup resumed` when one frees up. |
| A run stopped on a limit                 | Run status `deferred` (`devintern worker runs --status deferred`): retried, not a failure.                              |
| An automation occurrence missed          | Dashboard **Deferred until** next to the job; log `occurrence deferred: …`. It catches up once after the reset unless `on_usage_limit = "skip"`. |
| An auto-merge review waiting for quota   | Auto-merge run recorded `deferred`; the wait does not count as a failed attempt.                                         |

Daily caps are different: the log shows `⏸️ [worker] pausing new jobs: daily cap reached: …`, `devintern worker status` prints a `Daily cap:` line (`dailyCap` in `--json`), and the dashboard Overview shows a banner.

## Per-job agent selection

Several jobs accept their own agent, which overrides the workspace `AGENT_HARNESS`/`AGENT_MODEL`/`AGENT_EFFORT` for that job only:

| Job                        | Keys                                                                       |
| -------------------------- | -------------------------------------------------------------------------- |
| An `[[automations]]` entry | `harness`, `model`, `effort`, plus `on_usage_limit = "catch_up"` (default) or `"skip"` |
| An `[[estimations]]` entry | `harness`, `model`, `effort`                                               |
| Conflict resolution        | `[workspace].conflict_resolution_harness`, `_model`, `_effort`             |
| Auto-merge review          | `[workspace].auto_merge_harness`, `_model`, `_effort`                      |

- `model` alone keeps the failover chain and applies to the primary harness only. Use it to run cheap mechanical jobs on a smaller model.
- `harness` pins one agent and **opts the job out of failover**: while that agent is limited, the job is deferred rather than moved. Pinned conflict resolution gives up after three deferrals in a row until the PR changes.
- `harness` must name a registered agent, and `effort` must be one the parser accepts; a bad value fails validation.
- Use `on_usage_limit = "skip"` for automations that are not safe to repeat: a catch-up reruns the whole prompt.

## Example

Cap an unattended subscription login and use a cheaper model for conflict resolution:

```toml
[workspace]
conflict_resolution_model = "sonnet"

[workspace.execution]
max_runs_per_day = 20
max_agent_minutes_per_day = 480
```

## Verify

1. Run `devintern worker doctor`. Its "What this worker will do" section lists the daily caps, open pull request limits, quiet hours, memory budget, and whether the memory budget is enforced. Doctor reads the file on disk.
2. For reload-applied keys, check `devintern worker logs --lines 50` for `🔄 [config] Reloaded …`. A `Failed to reload workspace config` line means the old values are still in effect.
3. `devintern worker overview --json` shows `capacity.maxConcurrency`, per-repo limits, and the harness chain with each entry's state. `devintern worker status` shows today's daily-cap usage once a cap is set.
4. For memory percentages, confirm the user ran `devintern worker service install`; for `job_memory_max_percent`, confirm a restart. The worker logs the effective per-job cap at startup.

Report which limits changed, which apply now, and which still need a service reinstall or restart.
