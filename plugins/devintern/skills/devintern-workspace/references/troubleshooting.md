# Diagnose worker behavior

Use these recipes when the user asks why the worker did or did not do something. Read state with the read-only `devintern worker` commands (`--json` for exact fields; add `--workspace` for a nondefault workspace); never query `state/queue.db` directly or curl the dashboard. Diagnose first and report the cause with its evidence. Change configuration only after the user agrees, following the reference for that setting. The user-facing [worker troubleshooting guide](https://devintern.com/docs/code/worker-troubleshooting) has more fixes; in a source checkout it is `docs/code/worker-troubleshooting.md`.

If DevIntern itself crashed or behaved incorrectly, use `devintern-report` when available instead.

## A tracker task was not picked up

Work through these in order and stop at the first match.

1. **Worker not running.** `devintern worker status --json`: `result` is `running`, `stopped`, or `unknown`. `unknown` inside a sandbox is expected and says nothing; ask the user to check from the worker's environment.
2. **Polling turned off.** `devintern worker doctor`, section "What this worker will do": `automations_only` mode turns off tracker polling, and a repo listed as `manual_only` is never routed to. The config file is the source; the running worker may still have the previous `mode` until a restart.
3. **Query or source mismatch.** `devintern worker overview --json`: `trackers.sources` lists each poller with its `taskQuery`, `repo`, and `lastPolledAt`. A stale `lastPolledAt` (much older than `pollIntervalSeconds`) means polling is failing; check `devintern worker logs --level warn`. Confirm the ticket really matches the query in the tracker's own search.
4. **Already processed.** Search `devintern worker logs --lines 500` for the ticket key in `[poll:<tracker>]` lines:
   - `skipping KEY (already processed at this update)` or `skipped (previous attempt reported incomplete; ticket unchanged)`: an unchanged ticket is not retried. The user edits or comments on the ticket to re-arm it.
   - `skipping KEY (already actioned; no change since the PR)`: a PR already exists for it.
   - No `[poll:…]` line for the key: nothing changed on the tracker since the last poll.
5. **Routing skipped or ambiguous** (multi-repo workspaces). Logs show `KEY matches no routing rule; skipping` or `KEY matches rules for multiple repos (a, b); skipping`. Fix the `[[routing.rules]]` or the ticket's labels/components, then edit the ticket. Rules scoped to another team never apply.
6. **Outside the pickup window.** `worker doctor` lists quiet hours from `[worker.schedule]`. Pickup waits for the next active window; `devintern worker run-now` drains once now. Only new-task pickup is gated.
7. **Daily cap reached.** `devintern worker status` prints a `Daily cap:` line (`dailyCap` in `--json`); logs show `pausing new jobs: daily cap reached: …`. New jobs start after local midnight on the worker host or when the cap is raised. See [budgets-and-limits.md](budgets-and-limits.md). An `⏸️ [worker] <repo>: … (max_open_prs)` line instead means that repository is at its open pull request limit: `devintern worker queue` lists the waiting tickets, which start once a pull request is merged or closed.
8. **Every agent usage-limited.** `devintern worker overview --json` has `harnesses.allExhausted: true` and `resumesAt`; logs show `⏳ pickup paused: no agent harness is available until …`. Adding a fallback to `AGENT_HARNESS` keeps work moving next time.
9. **Waiting on dependencies.** `devintern worker queue --json` and logs (`⏳ KEY waiting: …`, `⛔ KEY blocked: …`) give the reason, for example `PROJ-12 not done` or `PR #7 not merged`. A blocked dependency must be re-run or marked done in the tracker. `could not read KEY's blockers` means the token lacks access to issue links. See [run-policies.md](run-policies.md#dependencies-and-stacked-prs).
10. **Busy or low on memory.** `⏳ KEY deferred; will retry next poll` means the repo was busy; it retries by itself. `pausing new jobs: <reason>` without "daily cap" is the host-memory guard. `overview` shows `capacity` with running jobs per repo.

## A run escalated

`escalated` means the run was handed to a human; it is not a crash. Find it with `devintern worker runs --status escalated --limit 20 --json`, then read `devintern worker runs show <id> --json`: `outcomeReason`, the failed stage, and the run's outcome class.

| Reason or origin                                                  | Meaning                                                                         | Next step                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| starts with `blocked:`                                            | The agent reported it could not meet the goal and said why.                    | Read the reason and the agent's report; clarify the ticket or fix the blocker.  |
| `implementation incomplete; handed back to a human`               | The agent did not finish, for example verification kept failing.              | Read `runs logs <id>` for the transcript; clarify, then retry.                  |
| `implementation handed back to a human: …`                        | A stacked task's base branch was closed or could not be used.                  | Re-run or re-target the dependency, then retry.                                 |
| origin `auto_merge`, class `review_hold`                          | Auto-merge left a PR open for a human: a deny path, the review verdict, or failing/missing CI. Nothing is broken. | Review the PR. The reason and the PR's status comment name the gate. See [auto-merge.md](auto-merge.md). |

A retry continues on the saved branch when the run kept work there. For tracker tickets, an edit or comment unlocks a retry; for ad-hoc tasks, `devintern worker add --resume <taskKey>`. Retry only when the user asks: it starts a real run.

## Other common questions

- **An automation did not run.** `devintern worker automations --json` shows `enabled`, `nextDueAt`, and the last run. A missing entry means the config failed to load or the ID changed. Occurrences are skipped when the repo's base checkout is busy, coalesce after downtime, and are deferred on usage limits. See [automations.md](automations.md).
- **A PR was not auto-merged.** `devintern worker runs --origin auto_merge --json` lists decisions; the PR's status comment names the gate. Pending checks are a quiet wait, not an escalation.
- **A run failed.** `devintern worker runs show <id> --json` gives the failing stage and class: `agent`, `environment` (credentials, network, missing tools), or `internal` (a DevIntern step). Use `devintern-report` for `internal` failures that repeat.
- **A change seems ignored.** Check `devintern worker logs` for `🔄 [config] Reloaded …` or `Failed to reload workspace config`, and whether the key is startup-only.

Report the cause, the command output that shows it, and the fix you recommend. Do not claim a cause that the evidence does not show; say which checks were inconclusive.
