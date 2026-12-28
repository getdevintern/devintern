---
title: "DevIntern Agent Skills"
sidebarLabel: "Agent Skills"
description: "Use when you want Codex or Claude Code to set up a DevIntern worker, configure a workspace, delegate tasks, file a bug report, or inspect the worker through MCP."
section: "Automation"
order: 1
dateModified: 2026-12-25
tags: ["skills", "codex", "claude-code", "worker", "mcp"]
---

# DevIntern Agent Skills

DevIntern ships four skills that teach your coding agent how to operate a DevIntern worker. Use them to set up DevIntern from a chat, maintain a workspace, hand agreed implementation work to a worker that can return a pull request, or file a useful bug report.

To use the worker as a background teammate for your coding session, start with [Hand Work Off from Your Coding Agent](agent-handoff.md).

## Install

With [Bun](https://bun.sh/) installed, run this from the project where you use your coding agent:

```bash
bunx skills add getdevintern/devintern \
  --skill devintern-setup devintern-workspace devintern-delegate devintern-report --agent codex
```

For Claude Code, replace `--agent codex` with `--agent claude-code`. To install for both, use `--agent codex claude-code`. Add `--global` for user-wide availability; otherwise installation is scoped to the current project. Select fewer names after `--skill` to install only what you need.

To list the available skills without installing, run `bunx skills add getdevintern/devintern --list`. The skills live in the repository's [plugin skills directory](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills) and are installed with the [Skills CLI](https://github.com/vercel-labs/skills).

### Install as a Claude Code plugin

The repository is also a Claude Code plugin marketplace. Inside Claude Code, run:

```text
/plugin marketplace add getdevintern/devintern
/plugin install devintern@devintern
```

From a shell, use `claude plugin marketplace add getdevintern/devintern` and `claude plugin install devintern@devintern`. The plugin installs all four skills, namespaced as `devintern:devintern-setup`, `devintern:devintern-workspace`, `devintern:devintern-delegate`, and `devintern:devintern-report`. Run `/plugin marketplace update devintern` to pick up new skill versions.

For a smaller download, add the marketplace from a shell with a sparse checkout of only the plugin files, then install as above:

```bash
claude plugin marketplace add getdevintern/devintern --sparse .claude-plugin plugins
```

#### Share with your team

To offer the plugin to everyone who works in a repository, commit this `.claude/settings.json` at the repository root:

```json
{
  "extraKnownMarketplaces": {
    "devintern": {
      "source": {
        "source": "github",
        "repo": "getdevintern/devintern",
        "sparsePaths": [".claude-plugin", "plugins"]
      }
    }
  },
  "enabledPlugins": {
    "devintern@devintern": true
  }
}
```

Running `claude plugin marketplace add getdevintern/devintern --scope project --sparse .claude-plugin plugins` and then `claude plugin install devintern@devintern --scope project` from the repository root writes the same file. Each teammate still runs `claude plugin install devintern@devintern --scope project` once after trusting the repository. For Codex and other agents, use `bunx skills add`.

## Choose a skill

| Skill                                                                                                                   | When to use it                                                                                                                                                   | Example prompt                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [devintern-setup](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills/devintern-setup)         | First-time installation, account connections, authorization, and worker activation.                                                                              | "Set up a DevIntern worker for this repo using Codex and GitHub Issues. Help me connect the accounts and verify it is ready."                             |
| [devintern-workspace](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills/devintern-workspace) | Existing workspace repositories, teams, routing, schedules, monitors, pipelines, auto-merge, budgets, and runtime policy; diagnosing why work was not picked up. | "Add a weekly dependency-health automation for web-app on Mondays at 09:00 in the worker host's timezone, opening a PR for at most one verified upgrade." |
| [devintern-delegate](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills/devintern-delegate)   | Dispatch agreed implementation work to a registered worker repository without creating a tracker ticket.                                                         | "Delegate the checkout retry fix we agreed on to the backend repo through DevIntern. Include the acceptance criteria and return the task ID."             |
| [devintern-report](https://github.com/getdevintern/devintern/tree/main/plugins/devintern/skills/devintern-report)       | Diagnose a DevIntern failure and file a redacted bug report without leaking secrets or task content.                                                             | "The worker crashed after switching harnesses. Check whether this is a DevIntern bug and, if so, file a report with the last run and the log."            |

## Prerequisites

Installing a skill gives your agent instructions. It does not install DevIntern, connect accounts, start a service, or grant automation access.

- **Setup:** the setup skill helps check or install Bun, Git, DevIntern Code, and your chosen coding agent. You still need to authorize source-control, tracker, and agent access on the worker host. See the [quick start](quick-start.md) and [relay guide](relay.md).
- **Workspace configuration:** an existing workspace is required. The skill preserves existing settings and checks whether a change needs a live reload or restart. See [workspaces](workspaces.md).
- **Delegation:** the target repository must be in the workspace, and the worker needs automation access (Worker Pilot, a paid license, or [Free for public repositories](./worker.md#free-for-public-repositories) when the target repository is public). Check that your CLI supports `devintern worker add --help`. See [Delegate Tasks to the Worker](delegation.md).
- **Bug reports:** check that your CLI supports `devintern report --help`. Anonymous reports need a contact email. The skill previews the redacted payload and asks before submitting. See [reporting bugs](reporting-bugs.md).

The skills operate DevIntern Code. DevIntern PM and PM Desktop setup use their own [quick start](../pm/quick-start.md).

## Use DevIntern from your coding agent (MCP)

This server is optional: the skills work through the `devintern` CLI without it. See [when the MCP server helps](agent-handoff.md#optional-mcp-server).

`devintern mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io/) server, so your coding agent can read the worker's runs, queue, logs, and configuration directly, propose changes, and delegate tasks. A config edit, a task proposal, or an automation run is stored as a proposal that you review and apply. The delegation and queue-control tools act directly, like the matching CLI commands: they enqueue an ad-hoc task, wait for it, edit or cancel one that is already queued, or clear a harness usage limit.

Add it to Claude Code:

```bash
claude mcp add --scope user devintern -- devintern mcp
```

Or to Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.devintern]
command = "devintern"
args = ["mcp"]
```

The server reads the default workspace (`~/.devintern`, or `DEVINTERN_WORKSPACE_DIR`). For another one, add `--workspace <path to workspace.toml or its directory>` after `mcp`. The worker does not need to be running for the read tools.

### Choose a tool profile

By default the server registers every tool (`--profile full`). A coding agent that only hands work to the worker needs far fewer, and a shorter tool list keeps it from picking the wrong one. Use `--profile delegate` for Claude Code, Codex, and Cursor; keep `full` for inspecting the worker or changing its configuration.

| Profile    | Tools                                                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`     | Everything in the table below. The default.                                                                                                                            |
| `delegate` | `delegate_task`, `wait_for_tasks`, `get_task`, `list_my_tasks`, `update_task`, `cancel_task`, `get_overview`, `propose_task`, `get_proposal`, `list_proposals`, and the plan tools (`propose_plan`, `enqueue_plan`, `get_plan`, `list_plans`, `pause_plan`, `resume_plan`, `cancel_plan`, `wait_for_plan`, `list_plan_questions`, `answer_plan_question`, `dismiss_plan_question`, `instruct_plan_supervisor`) |

Set the profile with the flag or with `DEVINTERN_MCP_PROFILE`, so a client config can pick it without changing its arguments. An unknown name fails with `errorCode: "invalid_arguments"` and the valid profiles in `nextSteps`.

```bash
claude mcp add --scope user devintern -- devintern mcp --profile delegate
```

The dashboard assistant always uses `full`.

| Tool                                                                                                                                              | What it does                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `list_runs`, `get_run`, `read_run_log`, `read_run_artifact`                                                                                       | Run history, one run's stages and retry eligibility, its agent transcripts and artifacts                                          |
| `get_stats`, `list_agent_prs`, `get_queue`, `get_worker_status`, `get_overview`, `read_worker_logs`                           | Same data as `devintern worker <stats\|prs\|queue\|status\|overview\|logs> --json`                                     |
| `list_automations` | Same data as `devintern worker automations --json`, with a one-line preview and the length of each prompt instead of its full text |
| `get_advisor_findings` | Recurring problems in the workspace, automations that fit its repositories, and what added ones delivered, as `devintern worker advise --json` (see [Advisor](./advisor.md)) |
| `get_workspace_config`                                                                                                                            | `workspace.toml` (inline secrets replaced by placeholders), its validated summary (with prompt previews), and whether the worker applied the last edit |
| `get_automation_prompt` | The full prompt of one automation, inline or from a file. For a file in `~/.devintern/prompts/`, also which automations share it |
| `get_env_status`                                                                                                                                  | Which env keys each scope sets and which tracker, code host, Sentry, and Datadog credentials are missing. Never returns values            |
| `get_usage_status`                                                                                                                                | Whether an agent harness is paused by a usage limit and until when, and the daily caps left                                       |
| `validate_workspace_config`                                                                                                                       | Checks a full `workspace.toml` the way a live reload would, without saving it                                                     |
| `propose_workspace_change`, `propose_task`, `propose_run_automation`                                                                              | Store a proposal: a validated config edit with its diff, a one-off task, or a manual automation run                               |
| `propose_automation_prompt_change` | Stores a proposal that replaces an automation's prompt file, with its diff |
| `get_proposal`, `list_proposals` | Read-only follow-up: a proposal's status and outcome (applied, discarded, failed with the error, stale; the created task key or config hash), and proposals newest first with an optional status filter |
| `get_task`, `update_task`, `cancel_task`, `clear_harness_limit`                                                                                   | Same as `devintern worker task show\|update`, `worker cancel`, and `worker harness clear-limit` (see [Delegation](delegation.md)) |

To answer "how is the worker doing?", call `get_overview` first. It covers capacity, harness health, config status, and tracker polling. Then go narrower: `get_queue` for what is waiting, `get_worker_status` for whether the daemon is alive, `get_stats` for throughput and cost over time, `get_env_status` for missing credentials, and `get_usage_status` for agent rate limits.

To queue a task, a coding agent handing off agreed work calls `delegate_task` when direct delegation is allowed (`[mcp] allow_direct_delegation`, on by default). When a person must approve first, the agent calls `propose_task` (or `propose_plan` for several dependent tasks) instead, and the person applies it.

### Delegate tasks through MCP

A coding agent can hand agreed work to the worker without shelling out to `devintern worker add`. Your agent's own tool-approval prompt is the confirmation step: approve `delegate_task` only for work you agreed to hand off.

| Tool             | What it does                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate_task`  | Enqueues an ad-hoc task, like `devintern worker add --json`: same checks, 20,000-character brief limit, and idempotency key. Accepts dependencies, a pinned harness, model, or effort, and a T3 Code `thread_id` to report the settled result back to (`notify_thread: false` opts out) |
| `wait_for_tasks` | Waits for tasks to finish, like `devintern worker wait --json`, and returns each task's result (PR link, verification caveats, error). Each call waits at most 10 minutes; on timeout it returns the current states |
| `list_my_tasks`  | Lists earlier delegated tasks with their status and a short result, filtered by the delegating run, an idempotency-key prefix, or age                                                                               |
| `get_task`       | The full brief, state, and result of one task                                                                                                                                                                       |

A failed call returns `isError` with `{ errorCode, message, nextSteps }` as `structuredContent`, the same codes and next steps as the CLI's `--json` failures. See [Delegation Errors and Exit Codes](./delegation-errors.md).

When the agent runs inside a DevIntern task, the tasks it delegates are recorded under that run, as with `worker add`.

When the agent runs in a T3 Code thread, pass `thread_id` with `T3CODE_THREAD_ID` (or just use `worker add`, which picks it up from the environment) so the worker reports the settled result back to the thread; `notify_thread: false` or `--no-notify-thread` opts out. Both T3 Code and the worker must run on the same machine; see [T3 Code](agent-handoff.md#t3-code).

To make every task wait for your review instead, turn off direct delegation in `workspace.toml`. The agent then gets an error that points it to `propose_task`:

```toml
[mcp]
allow_direct_delegation = false # default: true
```

The server reads this setting on every call, so the change applies without restarting the agent or the worker. The dashboard assistant always proposes tasks and is not affected by it.

Review and apply proposals from the worker host:

```bash
devintern worker proposals              # pending and in-progress proposals
devintern worker proposals show <id>    # diff or task details
devintern worker proposals apply <id>   # or: discard <id>
```

Every value in an inline `env` table counts as a secret and is hidden from the agent, as are credentials inside URLs. The exception is known plain settings such as `TASK_TRACKER`, `GITHUB_REPO`, `JIRA_BASE_URL`, project and board identifiers, status labels, and `AGENT_HARNESS` and model settings, which the agent reads as written. If a hidden value also appears somewhere it cannot be hidden, such as inside a longer string or a comment, the whole file is withheld and `get_workspace_config` names the setting to fix.

The agent never sees inline secrets, and a config proposal must keep each secret where it was: URL credentials on the same host, env values under the same key. A proposal that sends a secret to another host or key is refused; make that change by hand.

Applying a config or prompt file proposal refuses when the file changed since the agent read it; ask the agent for a new proposal. When a worker is running, `apply` reports whether it applied the new config live or rejected it. If the change touches startup-only settings, the file is written and `apply` tells you to restart the worker with `devintern worker restart --when-idle`. A task proposal is enqueued like `devintern worker add`. An automation proposal starts through the running worker's dashboard, so it needs the worker running with `[workspace].dashboard` on. Each proposal can be applied once. If an `apply` is interrupted (Ctrl-C, a crash), the proposal shows as interrupted in the list; after 10 minutes you can run `apply` or `discard` on it again.

## Keep skills current

From the project where you installed the skills, update them with:

```bash
bunx skills update devintern-setup devintern-workspace devintern-delegate devintern-report
```

Name only the skills you installed, and add `--global` for a global installation. Skills and the DevIntern CLI update separately. If a skill uses a command or flag your CLI does not recognize, update the CLI.
