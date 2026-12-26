# DevIntern

<p align="center">
  <a href="https://devintern.com">
    <img src="https://devintern.com/marketing/logo/logo.rect.dark.small.png" alt="DevIntern" width="280">
  </a>
</p>

<p align="center">
  <strong>Leave tickets. Come back to pull requests.</strong>
</p>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/License-FSL--1.1--ALv2-blue" alt="License"></a>
  <a href="https://devintern.com"><img src="https://img.shields.io/badge/Website-devintern.com-blue" alt="Website"></a>
  <a href="https://www.npmjs.com/package/@getdevintern/code"><img src="https://img.shields.io/npm/v/%40getdevintern%2Fcode?label=%40getdevintern%2Fcode" alt="npm"></a>
  <a href="https://github.com/getdevintern/devintern"><img src="https://img.shields.io/github/stars/getdevintern/devintern?style=social" alt="Stars"></a>
  <a href="https://glama.ai/mcp/servers/getdevintern/devintern"><img src="https://glama.ai/mcp/servers/getdevintern/devintern/badges/score.svg" alt="DevIntern MCP server on Glama"></a>
</p>

DevIntern is a self-hosted worker that picks up ready tickets from Jira, Linear, GitHub Issues, or your other trackers, runs Claude Code, Codex, Cursor, or OpenCode, and opens pull requests. When reviewers request changes, it follows up on the same branch. Your team controls what gets picked up and what gets merged.

![DevIntern share card for the last 7 days: the AI intern put in 108 hours of work, 64 of them while the maintainer was offline and 44 during work hours, got 141 pull requests merged, and ran 41 automations. A weekly heatmap shows the hours it worked, around the clock.](assets/readme/share-card-agent-time-7d.png)

<p align="center"><em>A week of the maintainer's worker, real numbers. Make your own with the dashboard's <a href="docs/code/dashboard.md#share-your-results">Share</a> button.</em></p>

Interactive runs are free with no signup. Unattended automation starts with a 14-day Worker Pilot (sign-in required, no credit card or task-count limit), then requires a paid license for private repositories; public repositories stay free with a sign-in. Your coding-agent usage costs are separate.

<p align="center">
  <a href="#set-up-your-worker"><strong>Set up your worker</strong></a>
  &nbsp;·&nbsp;
  <a href="https://devintern.com/demo/dashboard/">Live demo</a>
  &nbsp;·&nbsp;
  <a href="#see-it-working">Real pull requests</a>
  &nbsp;·&nbsp;
  <a href="docs/code/worker.md">Documentation</a>
  &nbsp;·&nbsp;
  <a href="https://devintern.com">Website</a>
</p>

- **Your tracker:** Jira · Linear · GitHub Issues · Trello · Asana · Azure DevOps · plain markdown files
- **Your agent:** Claude Code · Codex · Cursor · OpenCode (one config line to switch)
- **Your keys, your machines** — agent execution runs locally; your code never hits DevIntern servers
- **The whole review loop** — ready tickets become PRs; reviewer feedback becomes follow-up commits

<!-- Visual echo of the tracker + agent bullets above.
     Near-black brand marks use color/dark_mode_color so they stay visible
     under prefers-color-scheme (GitHub light + dark). -->
<p align="center">
  <img src="https://cdn.simpleicons.org/jira/0052CC" height="22" alt="Jira" title="Jira" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/linear/5E6AD2" height="22" alt="Linear" title="Linear" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/github/181717/ffffff" height="22" alt="GitHub Issues" title="GitHub Issues" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/trello/0052CC" height="22" alt="Trello" title="Trello" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/asana/F06A6A" height="22" alt="Asana" title="Asana" />
  &nbsp;
  <img src="https://cdn.jsdelivr.net/gh/devicons/devicon@latest/icons/azure/azure-original.svg" height="22" alt="Azure DevOps" title="Azure DevOps" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/markdown/000000/ffffff" height="22" alt="Markdown" title="Markdown files" />
  &nbsp;&nbsp;
  <img src="https://cdn.simpleicons.org/claude/D97757" height="22" alt="Claude Code" title="Claude Code" />
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=%23ffffff" />
    <img src="https://api.iconify.design/simple-icons/openai.svg?color=%23000000" height="22" alt="Codex" title="Codex" />
  </picture>
  &nbsp;
  <img src="https://cdn.simpleicons.org/cursor/000000/ffffff" height="22" alt="Cursor" title="Cursor" />
  &nbsp;
  <img src="https://cdn.simpleicons.org/opencode/000000/ffffff" height="22" alt="OpenCode" title="OpenCode" />
</p>

## Hand work off from your coding agent

DevIntern is also a background worker for your Claude Code, Codex, or Cursor session. When you agree on a follow-up, your agent hands it to the worker and keeps going with you. The worker implements it in its own checkout, opens a pull request, and reports back with the PR link, a summary, and any checks it could not run. Once your worker is [set up](#set-up-your-worker), install the skills in Claude Code with one command:

```bash
claude plugin marketplace add getdevintern/devintern && claude plugin install devintern@devintern
```

```text
You:    Hand the retry fix to DevIntern and keep going on the parser.
Claude: Queued local-fix-checkout-retry on backend. Back to the parser…
You:    Is the retry fix done?
Claude: Yes: PR https://github.com/acme/backend/pull/482 is open. No verification caveats.
```

[Hand work off from your coding agent](docs/code/agent-handoff.md) covers when to delegate, Codex setup, parallel tasks, and the optional MCP server.

## Set up your worker

Start in a Git repository on the machine that will run the worker. You need access to your tracker and source-control host. Install DevIntern (and [Bun](https://bun.sh), if it is missing) with one command, or follow the [manual steps](docs/code/quick-start.md#install-manually):

```bash
curl -fsSL https://devintern.com/install.sh | sh
```

Then install a coding agent and run the guided setup:

```bash
curl -fsSL https://claude.ai/install.sh | bash   # Claude Code; or Codex, Cursor, OpenCode
claude                                           # sign the agent in once

# Connect your tracker, choose ready tickets, install the background service
# Choose 1 to run tickets automatically with a worker (the default)
devintern init
# Or open the worker wizard directly: devintern worker init
# If you skipped the service step:
# devintern worker service install
```

The wizard asks how you want to run tickets: automatically with a worker (recommended), the same setup as `devintern worker init`, or by hand from this terminal. It configures your ready-tasks query and operating policy, checks automation access, and installs the worker as a background service. Without a paid license, it offers sign-in for the 14-day Worker Pilot; after it, public repositories stay free. The [quick start](docs/code/quick-start.md) walks through each step.

Start with a narrow queue of well-specified tasks. Watch the runs in the local dashboard at `http://localhost:4400`, review the resulting PRs, and leave feedback on their branches. The worker picks up that feedback and pushes follow-up commits.

Prefer guided setup through your coding agent? Use the [DevIntern setup skill](docs/code/agent-skills.md). Want to inspect one run first? [Run one ticket first](#run-one-ticket-first).

## See it working

![A tour of the local dashboard: the runs list, one run's timeline from feasibility check to opened pull request, the pull requests awaiting review, scheduled automations, and work routing across repositories.](assets/readme/dashboard-tour.gif)

<p align="center"><em>The worker's local dashboard: runs, one run step by step, pull requests awaiting review, automations, and work routing. Example data.</em></p>

![The local DevIntern dashboard showing one run: ticket PROJ-1842 passed the feasibility check, implementation, verification, and self-review, then opened pull request #4419.](assets/readme/dashboard-run-detail.png)

<p align="center"><em>One ticket, start to finish, in the worker's local dashboard. Example data.</em></p>

Want the real thing instead of example data? The [live dashboard demo](https://devintern.com/demo/dashboard/) is a read-only snapshot of the worker that builds DevIntern itself, refreshed weekly. Open any run to see what the agent did, step by step. Failed runs from work on the worker itself are left out.

Browse the [DevIntern-authored pull requests](https://github.com/getdevintern/devintern/pulls?q=is%3Apr+label%3Adevintern-authored) to inspect changes produced by DevIntern on this repository. Start with these merged examples:

- [Worker daemon smoke coverage and PR label checks (#306)](https://github.com/getdevintern/devintern/pull/306)
- [Sandbox-aware coding-agent readiness (#300)](https://github.com/getdevintern/devintern/pull/300)
- [Per-agent state directories in the sandbox (#296)](https://github.com/getdevintern/devintern/pull/296)

Open each PR to inspect its diff, checks, and discussion. The [full pull request list](https://github.com/getdevintern/devintern/pulls?q=is%3Apr+label%3Adevintern-authored) includes work still in review.

If DevIntern is useful to you, [star the repo](https://github.com/getdevintern/devintern) or share a workflow you have automated.

## Drive development across projects

One workspace brings your teams’ trackers, repositories, scheduled maintenance, and Sentry and Datadog fixes together under a single worker. Start with one repository, then add projects as you grow.

![The dashboard's Workspace view: Jira, Linear, and GitHub Issues sources, scheduled automations, and a Sentry monitor routed to four repositories from one workspace.toml.](assets/readme/dashboard-workspace.png)

<p align="center"><em>Work routing for an example workspace: three teams' trackers, scheduled automations, and a Sentry monitor feeding four repositories.</em></p>

Choose each team’s ready queue and route work to the right repositories. Each repository keeps its agent and pipeline settings. Scheduled prompts handle recurring chores, and Sentry and Datadog monitoring feeds qualifying errors into the same ticket-to-PR pipeline. Your team reviews the changes and decides what merges.

[Configure your workspace](docs/code/workspaces.md) · [Set up automations](docs/code/worker.md)

## Why teams use it

| Capability        | What it does                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Worker**        | One daemon. Ready tickets become pull requests. Review comments come back as commits on the same branch.                                                       |
| **Your stack**    | Your tracker, your coding agent, your keys. DevIntern runs the tools you already use instead of selling you another agent.                                     |
| **Quality gates** | Vague tickets get questions on the tracker instead of a wrong PR. Enable optional auto-review to have the agent critique and fix its diff before human review. |
| **Self-hosted**   | Runs on a laptop or VM you control. Your code and credentials stay there; the source is available under the FSL.                                               |

## What the worker does

![Ready tracker tickets flow through the local worker, coding agent, and quality gates into pull requests. Review feedback returns as commits; DevIntern PM provides optional ticket intake.](assets/readme/ticket-pipeline.png)

`devintern worker` is a long-running daemon that polls your tracker, implements ready tickets, opens pull requests, and keeps its own PRs healthy while your team writes specs, reviews code, or sleeps. Agent execution runs on your machine. Your code and credentials never pass through DevIntern servers; your configured agent, tracker, and source-control providers handle their own requests.

Once it's running, the worker:

- **Drains the backlog** — picks up every ticket matching your ready-tasks query (`task_query`) and runs the full pipeline per repo, one at a time; attempts that come up incomplete bounce back to the tracker with an explanation instead of disappearing.
- **Keeps up with review feedback** — watches the PRs it created; when someone requests changes or comments, the same pipeline addresses the feedback and pushes commits. No webhook plumbing needed in polling mode.
- **Resolves merge conflicts itself** — merges the base branch tip into a lagging PR branch and asks the agent to fix conflicts semantically, never force-pushing over human work.
- **Takes orders by @mention** — comment `@devintern address the review feedback` on _any_ PR in the repo and it handles it (only users with push access can direct the bot).
- **Runs scheduled chores** — automations turn a cron schedule plus a prompt into the full ticket→PR pipeline, like dependency upgrades or flaky-test triage on Monday mornings. The prompt is the task: nothing needs to exist in your tracker.
- **Fixes production errors from Sentry and Datadog** — add a Sentry project during `worker init` or with `worker connect sentry`, or a [Datadog service](https://devintern.com/docs/code/datadog-integration) with `worker connect datadog`. The worker watches recurring error groups, turns valid ones into bugfix tasks, and ships the fix through the same pipeline as a reviewed pull request.
- **Survives reality** — accepted work persists to a local SQLite queue across restarts, retries are capped, and rate limits pause rather than break runs.
- **Shows its work** — every run is recorded stage-by-stage in a built-in dashboard at `http://localhost:4400`; routing rules and automations span a whole fleet of repositories from one `workspace.toml`.

### Configure the fleet

One `workspace.toml` covers every repository, team, and automation. A slice:

```toml
[defaults]
task_query = "status=todo"
worker_task_args = "--create-pr"
poll_interval = 60

[[automations]]
id = "dependency-health"
enabled = true
interval = "6h"
open_pr = true
prompt = """Pick one outdated dependency and upgrade it within the same major version."""
```

For teams this changes what "keeping the repo healthy" costs: maintenance tickets stop rotting in the backlog, review cycles close themselves while reviewers stay in the loop where their input actually matters, and recurring chores run like cron jobs whose output arrives as reviewed pull requests rather than good intentions.

Sign in to evaluate unattended automation with a no-card Worker Pilot: 14 days with no task-count limit. Continued use on private repositories requires the paid automation tier (a Solo, Team, or Business subscription). [Public repositories stay free](docs/code/worker.md#free-for-public-repositories) with a sign-in, and interactive use stays free forever. [Pricing](https://devintern.com/pricing/) · [Worker docs](docs/code/worker.md)

## Watch it from the dashboard

The worker serves a local dashboard at `http://localhost:4400`. It runs on the worker machine and binds to loopback by default, so run history, transcripts, and logs stay next to your code.

| Runs                                                                                                                                                 | Pull requests awaiting review                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![The Runs view listing tracker tasks and scheduled automations with status, pull request, harness, and duration.](assets/readme/dashboard-runs.png) | ![The Pull requests view listing open agent pull requests with their ticket, branch, and waiting time.](assets/readme/dashboard-pull-requests.png) |

Every run is recorded stage by stage, including tickets handed back to the tracker with questions. Screenshots show example data. [Dashboard guide](docs/code/dashboard.md)

## Run one ticket first

Want to inspect the pipeline before leaving a worker running? Run a single ticket first. It does not keep watching your backlog or responding to review feedback. Interactive runs are free forever, with no signup and no time limit.

```bash
devintern init                              # choose 2 (by hand), then connect a tracker or pick Markdown
# Choose one: a ticket in your configured tracker, or an existing local task file
devintern PROJ-123 --create-pr
# Or: devintern ./tasks/my-task.md --create-pr
```

Opening a PR requires source-control access. For a local spec, choose Markdown during setup and create your task file first. The [quick-start guide](docs/code/quick-start.md) walks through setup.

When a ticket is too vague to implement responsibly, the agent posts clarifying questions on the tracker instead of shipping a confidently wrong PR.

Everything else the CLI can do — batch queries, `--auto-review`, `address-review`, `resolve-conflicts`, `doctor`, `report` — lives in the [usage reference](docs/code/usage.md). Delivery is a configurable pipeline: add built-in verification or your own project-local TypeScript steps with [Customizing the Task Pipeline](docs/code/pipelines.md) ([runnable examples](examples/pipeline-plugins/README.md)).

## Agent skills

Your coding agent can install, configure, and drive DevIntern on its own:

```bash
bunx skills add getdevintern/devintern \
  --skill devintern-setup devintern-workspace devintern-delegate devintern-report --agent codex
```

In Claude Code, install them as a plugin instead:

```text
/plugin marketplace add getdevintern/devintern
/plugin install devintern@devintern
```

For the Skills CLI, `--agent claude-code` targets Claude Code and `--global` makes the skills available user-wide. Four skills cover the whole worker lifecycle: [setup](plugins/devintern/skills/devintern-setup/SKILL.md), [workspace configuration](plugins/devintern/skills/devintern-workspace/SKILL.md), [delegating a task](plugins/devintern/skills/devintern-delegate/SKILL.md), and filing a [redacted bug report](plugins/devintern/skills/devintern-report/SKILL.md).

The skills are instructions for your agent. They do not install the CLI, connect accounts, or start a worker by themselves. See the [agent skills guide](docs/code/agent-skills.md) for prerequisites and example prompts.

## Need a ticket first?

[DevIntern PM](https://devintern.com/pm-desktop/) (desktop, free) and [`devpm`](https://www.npmjs.com/package/@getdevintern/pm) turn a prompt, error log, or Figma frame into a well-specified tracker ticket. They are optional intake for the worker.

## License and pricing

Source is under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE.md) (FSL-1.1-ALv2). You can read it, audit it, self-build, and self-host. Each release converts to Apache-2.0 two years after publication.

- **Interactive use** → free forever
- **Worker Pilot** → 14 days with no task-count limit, no card required; sign-in with `devintern worker login` required
- **Worker on public repositories** → free after sign-in ([who qualifies](docs/code/worker.md#free-for-public-repositories))
- **Worker (unattended, private repositories)** → Solo (for one person's own repos and freelance client work, not an employer's repos) or a Team/Business subscription

Details: [devintern.com/pricing](https://devintern.com/pricing/)

The FSL grants no trademark rights: the DevIntern name and logo are trademarks of Daniil Pokrovsky (devintern.com) and may not be used to identify forks or derived products.

## Contributing

Bug reports, documentation improvements, and PRs are welcome. See the [contributing guide](CONTRIBUTING.md) for repository layout, local development, checks, and contribution requirements.

Built for teams that want agents to close tickets, not just write code.
