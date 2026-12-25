---
title: "Plan Approval: Agree on the Approach First"
sidebarLabel: "Plan Approval"
description: "Let the worker post a short plan on a ticket and wait for your approval before it writes any code"
section: "Automation"
order: 2.05
dateModified: 2026-12-25
---

# Plan Approval

With plan approval on, the worker does not implement a ticket right away. It studies the repository, posts a short plan as a comment on the ticket, and starts only after someone replies `approve`. Any other reply is feedback, and the worker posts a revised plan.

Use it when a wrong approach would cost you more than the wait: large tickets, tickets that leave choices open, or a repository the worker is new to. It is off by default.

## Turn it on

Set `plan_approval` in `~/.devintern/workspace.toml`. A running worker applies the change without a restart.

```toml
[defaults]
plan_approval = "large"

[[repos]]
name = "billing"
remote = "git@github.com:acme/billing.git"
plan_approval = "always"
```

| Value             | Which tickets get a plan                                         |
| ----------------- | ---------------------------------------------------------------- |
| `"off"` (default) | Only tickets with the `devintern-plan` label                     |
| `"large"`         | Tickets the feasibility check predicts to be large               |
| `"always"`        | Every ticket                                                     |

A value on a `[[repos]]` entry replaces the default for that repository.

To ask for a plan on a single ticket, add the label `devintern-plan` (a tag in Asana and Azure DevOps). It works whatever the setting is.

## Answer a plan

The comment lists the approach, the files likely to change, the tests, what is left out, and **Decisions to check**: choices your ticket left open. Read those first.

| Your reply                                                                    | What happens                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `approve`, `approved`, `lgtm`, or `go ahead`, alone on the first line         | The worker implements the plan and opens the PR as usual              |
| The same, with more text on the lines below                                   | The text below goes to the agent as extra instructions, and can appear [in the pull request](#in-the-pull-request) |
| Anything else, including `approve, but use Postgres`                          | Feedback: the worker posts a new plan that says what changed          |
| No reply                                                                      | Nothing. The worker does not start, post again, or send reminders     |

```text
approve

Keep the old endpoint working until the next release.
```

Your newest comment counts. If you edit the ticket's description after the plan was posted, an earlier approval no longer counts and the worker posts a new plan.

Everyone whose comments DevIntern reads on a ticket can approve. On a public GitHub repository, that is people with write access.

While a plan waits, the ticket keeps its status, and the run appears in the dashboard's Inbox as escalated with the reason `plan waits for approval on the ticket`. **Retry** in the dashboard does not skip the approval.

## In the pull request

The pull request shows the approved plan in an **Approved plan** section after "Why", so the reviewer sees what was agreed: who approved it and when, each deviation from the plan with its reason, and the plan itself with any instructions added to the approval, folded.

| The section says                      | Meaning                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------ |
| `2 deviations from the plan.`         | Reported by the agent, or found by [`verify`](./pipelines.md#built-in-verification-verify) |
| `No deviations reported.`             | The agent's own word; nothing checked it, or the code changed after `verify` did |
| `No deviations found by verification.` | `verify` compared the code in the pull request with the plan            |

A deviation does not block the pull request. With `verify` in the [pipeline](./pipelines.md), a planned step that is missing, or work the plan lists as "Not included", counts as a finding unless the agent declared it with a reason.

The approver's name and the text of their instructions are left out when the repository is public, or its visibility cannot be checked, and the ticket is not an issue of that repository. The section then only says that the approver added remarks on the ticket. The agent still gets the full text. The pull request of a confidential task has no such section.

## Which runs it covers

Plan approval covers tracker tickets the worker picks up by polling or through the [relay](./relay.md), and dashboard retries of them. These runs never wait for a plan:

- Tasks added with `devintern worker add`, and [orchestrator](./orchestrator.md) plans
- [Automations](./automations.md) and [Sentry fixes](./sentry-integration.md)
- [Markdown tasks](./markdown-tasks.md)
- Linear issues [delegated to DevIntern](./linear-integration.md#delegate-an-issue-to-devintern)
- `devintern PROJ-123` run by hand

## Troubleshooting

**No plan was posted with `plan_approval = "large"`.** The feasibility check did not predict the ticket to be large, or did not run because `worker_task_args` has `--skip-clarity-check`. Add the `devintern-plan` label to ask for a plan anyway.

**I approved, but got another plan.** The first line had more than the approval on it, the comment started with a quote of the plan, someone commented after the approval, or the description changed. Reply `approve` alone on the first line.

**I approved, but nothing happens.** The worker sees the reply on its next poll, and only if the ticket still matches `task_query`. On a public GitHub repository, check that you have write access.

**The workspace file is rejected because of `--skip-comments`.** Plans are posted as ticket comments, so `plan_approval` cannot be combined with `--skip-comments` in `worker_task_args`. Remove the flag, or set `plan_approval = "off"`. With comments off, a ticket labeled `devintern-plan` is not implemented; its run ends as escalated and says why.

**I want to start without answering.** Set `plan_approval = "off"` or remove the label, then use **Retry** on the run.
