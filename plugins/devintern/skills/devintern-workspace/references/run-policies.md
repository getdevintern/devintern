# Configure run-mode and PR follow-up policies

Use this when the user wants to limit what the worker does on its own: run only scheduled automations, keep a repository manual, control how dependent tickets wait, restrict pickup hours, or change what the worker does with open PRs. User guides: [workspace](https://devintern.com/docs/code/workspaces), [worker](https://devintern.com/docs/code/worker), [PR follow-up](https://devintern.com/docs/code/pr-follow-up), and [dependent tasks](https://devintern.com/docs/code/delegation-dependencies). In a source checkout, use the matching `docs/code/*.md` pages, `packages/code/src/lib/workspace/worker-mode.ts`, and `packages/code/src/lib/workspace/manual-only.ts`. Installed skills must work without that checkout. Auto-merge has its own reference: [auto-merge.md](auto-merge.md).

## Keys

| Key                                                                                        | Default                            | What it does                                                                                                                                                                                                                      | Applies |
| ------------------------------------------------------------------------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `[workspace].mode`                                                                         | `"full"`                           | `"automations_only"` runs only `[[automations]]` and `worker add` tasks, and nothing opens a PR (below).                                                                                                                          | restart |
| `[[repos]].manual_only`                                                                    | `false`                            | Registered for hand runs from a local checkout only. The worker never clones, polls, routes, or schedules work there.                                                                                                             | reload  |
| `[[repos]].path`                                                                           | none                               | Absolute checkout path for a `manual_only` repo with no hosted remote, instead of `remote`.                                                                                                                                       | reload  |
| `[defaults].dependency_mode`, `[[teams]].dependency_mode`                                  | `stacked` on GitHub, else `merged` | How a task with unfinished dependencies waits (below). The team value overrides the default for its tickets.                                                                                                                      | reload  |
| `usage_limit_resume` in `[defaults]`, `[[repos]]`, `[[teams]]`                             | `"failover"`                       | What a task stopped mid-run by an agent usage limit does: `failover` retries on the next agent in `AGENT_HARNESS`, `wait` holds it, with no time cap, until the same agent's limit resets. Team overrides repo overrides default. | reload  |
| `plan_approval` in `[defaults]`, `[[repos]]`                                               | `"off"`                            | `large` or `always`: the worker posts a plan on the tracker ticket and implements it only after a person replies `approve`. The ticket label `devintern-plan` asks for one with any value. Rejected with `--skip-comments`. Repo overrides default. | reload  |
| `[worker.schedule]` `active`, `blocked`                                                    | none (pickup any time)             | Daily `"HH:MM-HH:MM"` windows for **new-task pickup**. `blocked` is subtracted and wins on overlap. Windows may cross midnight.                                                                                                   | restart |
| `[worker.schedule].timezone`                                                               | machine local time                 | IANA timezone for the windows.                                                                                                                                                                                                    | restart |
| `[worker.schedule].catch_up_missed`                                                        | `true`                             | Run one catch-up drain when a whole active window was missed while the worker was idle or down.                                                                                                                                   | restart |
| `[workspace].conflict_resolution`                                                          | `"auto"`                           | `auto` resolves conflicts on the agent's PRs when detected, `scheduled` in a window, `disabled` never.                                                                                                                            | reload  |
| `conflict_resolution_cron` / `conflict_resolution_interval`                                | none                               | The window for `scheduled`: exactly one, same format as an automation schedule; cron uses the host timezone. Rejected for other modes.                                                                                            | reload  |
| `conflict_resolution_harness` / `conflict_resolution_model` / `conflict_resolution_effort` | workspace agent                    | Agent for conflict resolution; see [budgets and limits](budgets-and-limits.md#per-job-agent-selection).                                                                                                                           | reload  |
| `[workspace].ci_failure_fix`                                                               | `false`                            | Repair failing CI on the agent's own PRs (up to 3 attempts per failure). Each repair spends tokens and may push.                                                                                                                  | reload  |
| `[[repos]].sync_team_prs`                                                                  | `false`                            | Also keep teammates' open same-repo PRs merged with their base, resolving conflicts with the agent. GitHub-only.                                                                                                                  | reload  |
| `[defaults].poll_interval`                                                                 | `60`                               | Seconds between tracker polls.                                                                                                                                                                                                    | reload  |
| `[workspace].worktrees_ttl_days`                                                           | `7`                                | Days before a leftover worktree from a failed run is deleted.                                                                                                                                                                     | reload  |
| `[worker].auto_update`                                                                     | `true`                             | Update a global CLI install while idle, then restart.                                                                                                                                                                             | reload  |

## Automations-only mode

Choose `mode = "automations_only"` for a worker that should never act on trackers or PRs. Tracker polling, Sentry monitors, estimations, relay events, review feedback, @mentions, CI fixes, conflict resolution, base sync, auto-merge, and stacked-PR maintenance are all off, whatever credentials exist. Every `[[automations]]` entry must then have `open_pr = false`, or validation fails. `worker add` tasks commit to a local branch and never push; `--after` dependencies are rejected. `[defaults].tracker` is not required. `devintern worker init` does not write this key.

## Manual-only repositories

`manual_only = true` keeps a repo out of all worker activity while letting `devintern <TASK>` in that checkout use the workspace's credentials, settings, and history. Validation rejects a `[[teams]]` `repo`, routing rule, error monitor, or automation that targets a manual-only repo, so remove those references in the same edit. A workspace whose repos are all manual-only needs no `[defaults].tracker`.

## Dependencies and stacked PRs

| Mode      | A dependent task starts when                             | Its base and PR target               |
| --------- | -------------------------------------------------------- | ------------------------------------ |
| `stacked` | every dependency's latest run succeeded (PR may be open) | the one unmerged dependency's branch |
| `merged`  | every dependency's PR has merged                         | the default branch                   |

`merged` is the safe choice: each PR is reviewed against the default branch, at the cost of waiting. `stacked` keeps work moving, waits while two or more dependencies are unmerged, and is maintained only on GitHub; Bitbucket merges are not detected, so use `stacked` there. Tracker blockers (Jira links, Linear relations, GitHub issue dependencies, `Depends on:` lines for Trello and markdown) are read automatically. A dependency that failed, escalated, or had its PR closed unmerged keeps the dependent task **blocked** until it is re-run. `devintern worker queue --json` shows each waiting or blocked task with its reason.

## Pickup windows

`[worker.schedule]` only gates new tracker-task pickup. Reviews, mentions, conflict resolution, automations, relay events, and `worker add` tasks keep running, and a started task finishes after its window closes. To limit an automation's hours, change its cron instead. `devintern worker run-now` forces one drain outside the windows. An empty table means no restriction.

## Safety notes

- `conflict_resolution = "scheduled"` leaves conflicted PRs unmergeable between windows. Keep `auto` if the team relies on quick rebases. GitLab supports `auto` and `disabled` only.
- `sync_team_prs` hands teammates' code to the agent. Each opted-in repo's effective env must set `AGENT_SANDBOX` to `native`, `nono`, `docker`, or `container`; unset, `none`, and `auto` are refused at startup and on reload. Review feedback on teammates' PRs is never addressed.
- `ci_failure_fix` pushes commits to the agent's PRs. The GitHub credential needs `Actions: Read` and `Commit statuses: Read`.
- Enable any of these only when requested; each one starts agent runs or pushes commits.

## Example

A worker that picks up tickets only overnight, waits for merges before dependent work, and resolves conflicts at 03:00:

```toml
[workspace]
conflict_resolution = "scheduled"
conflict_resolution_cron = "0 3 * * *"

[defaults]
tracker = "jira"
task_query = "project = WEB AND labels = devintern"
dependency_mode = "merged"

[worker.schedule]
active = ["22:00-06:00"]
timezone = "Europe/Berlin"
```

## Verify

1. Run `devintern worker doctor`. "What this worker will do" shows the mode (and every handler `off (automations-only mode)` in that mode), quiet hours, and per-repo conflict resolution, CI fixes, and PR follow-up. Doctor reads the file on disk.
2. For reload keys, check `devintern worker logs --lines 50` for `🔄 [config] Reloaded …`. A reload that touches `mode` or `[worker.schedule]` is rejected as a whole; the log says the key is startup-only. Restart the worker only if the user agrees, then confirm the startup log (`🕒 Working windows (…)` for a schedule).
3. With `conflict_resolution = "scheduled"`, a running worker's dashboard lists a **Conflicts** entry under **Automations** with the next window. `devintern worker automations` reads only the config file and does not list it. `devintern worker runs --origin conflict_resolution --json` shows past resolutions.
4. For dependencies, `devintern worker queue --json` shows the resolved mode and the waiting reason of each held task.
