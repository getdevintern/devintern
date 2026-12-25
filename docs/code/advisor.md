---
title: "Workspace Advisor"
sidebarLabel: "Advisor"
description: "Use when you want to know what keeps going wrong in a worker workspace (missed schedules, failing automations, repeated failures, wasted repair runs) or to dismiss an advisor finding with `devintern worker advise`."
section: "Automation"
order: 4.2
dateModified: 2026-12-25
---

# Workspace Advisor

The advisor looks through your workspace's recorded runs and schedules for problems that keep coming back, and shows each one with its numbers and a next step. It only reads and reports: it never changes your configuration, starts a run, or calls an agent.

The worker checks once a day and shortly after it starts. There is nothing to turn on.

## See the findings

```bash
devintern worker advise
```

The command checks again each time you run it, and works while the worker is stopped. Warnings come first. If a check did not have enough data yet, for the workspace or for one automation, the last line names it, so "no findings" is never mistaken for "not enough history".

| Option               | What it does                                                                 |
| -------------------- | ---------------------------------------------------------------------------- |
| `--all`              | Also list dismissed and resolved findings                                    |
| `--json`             | Print the same body as `GET /api/advisor` on the [dashboard](./dashboard.md) |
| `--workspace <path>` | Use another workspace                                                        |

The command exits with `0` whether or not it finds something. It fails only when the workspace database cannot be read.

Coding agents connected over [MCP](./agent-skills.md#use-devintern-from-your-coding-agent-mcp) can read the same findings with `get_advisor_findings`.

## What it checks

Checks look at the last 30 days unless the table says otherwise.

| Check                  | Reported when                                                                                                                                                                                         | Data it needs                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `schedule-missed`      | An enabled automation or estimation failed to start and has not succeeded since, or has not run for more than two of its intervals. Waiting for a usage limit or for a run still going does not count | A schedule known for two of its intervals |
| `automation-failing`   | The last 3 runs of an automation failed, or at least half of 5 or more did                                                                                                                            | 3 runs of one automation                  |
| `recurring-failure`    | 5 or more runs of 3 or more tasks failed at the same stage for the same kind of reason within 14 days. Usage limits, worker stops, and failures that a later run fixed do not count                   | 5 runs in 14 days                         |
| `ci-fix-no-change`     | At least 25% of CI repair runs changed nothing                                                                                                                                                        | 10 CI repair runs                         |
| `verify-loops`         | At least 25% of task runs needed 3 or more verify rounds                                                                                                                                              | 20 verified task runs                     |
| `automation-no-result` | An automation's runs, successful or not, led to no PR, delegated task, or suggestion. For information only: a quiet maintenance job can be healthy                                                    | 8 finished runs and 2 hours of agent time |
| `review-hold`          | Auto-merge held 10 or more PRs, and at least 40% of those it considered, for the same reason. For information only                                                                                    | 10 auto-merge decisions                   |

A finding resolves by itself once its check no longer reports it, and opens again if the problem returns.

For problems with the setup itself, such as missing credentials, run [`devintern worker doctor`](./worker-troubleshooting.md).

## Dismiss a finding

Each finding ends with its key. Dismiss the ones you accept:

```bash
devintern worker advise dismiss automation-no-result:weekly-audit --reason "Quiet by design"
```

A dismissed finding stays hidden while the problem continues at about the same level. It opens again when:

- its number gets 1.5 times worse than when you dismissed it, or a share of runs or PRs rises to 100%
- the problem goes away, so the finding resolves, and later comes back

To show it again yourself:

```bash
devintern worker advise reopen automation-no-result:weekly-audit
```
