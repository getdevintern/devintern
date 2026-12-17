---
title: "Hand Work Off from Your Coding Agent"
sidebarLabel: "Hand Off from Your Agent"
description: "Use when your Claude Code, Codex, or Cursor session should hand agreed work to a DevIntern worker, keep going, and get back a pull request with a summary and verification caveats."
section: "Automation"
order: 0.9
dateModified: 2026-12-03
tags: ["delegation", "skills", "mcp", "claude-code", "codex", "worker", "background"]
---

# Hand Work Off from Your Coding Agent

DevIntern can be the background worker for your terminal coding agent. While you work with Claude Code, Codex, or Cursor, the agent hands agreed work to the worker and carries on with you. The worker implements each task in its own checkout and opens a pull request. Your agent then gets a structured result back: the outcome, the PR link, a short summary, and any checks the worker could not run.

You need a running worker with the target repository registered in its workspace. If you don't have one yet, start with the [quick start](quick-start.md).

## When to delegate

| Delegate to the worker                                                       | Keep it in your session                                             |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Follow-ups you agreed on but don't want to do now                            | Work you are still shaping with the agent                           |
| Several independent changes that can be reviewed as separate PRs             | A change you need in your working tree for the next step            |
| Well-specified chores: dependency bumps, tests, docs, small fixes            | Anything that depends on uncommitted edits or local-only files      |
| Long-running work you don't want blocking the conversation                   | Work that needs your judgment at each step                          |

## Set up

Install the `devintern-delegate` skill in the agent you work with. The skill knows when to delegate and when not to, writes a self-contained brief, picks the repository by its remote, and keeps waits bounded.

In Claude Code, install the DevIntern plugin (all four skills):

```bash
claude plugin marketplace add getdevintern/devintern && claude plugin install devintern@devintern
```

For Codex, run this in your project (with [Bun](https://bun.sh/) installed):

```bash
bunx skills add getdevintern/devintern --skill devintern-delegate --agent codex
```

For Cursor and other agents, replace `codex` with the Skills CLI's name for your agent. See [Agent Skills](agent-skills.md#install) for project and team-wide installation.

### Optional: MCP server

The skill runs `devintern worker add` and related commands through your agent's shell. When the `devintern` MCP server is connected, the skill uses its tools (`delegate_task`, `wait_for_tasks`, `get_task`, `list_my_tasks`) instead. Add the server when:

- your agent host has no shell, or its sandbox can't run `devintern`;
- the worker runs on another machine: start the server there over SSH;
- you want typed results instead of parsed CLI output.

```bash
claude mcp add --scope user devintern -- devintern mcp
# Worker on another machine:
claude mcp add --scope user devintern -- ssh devintern-worker devintern mcp
```

For Codex, add the server to `~/.codex/config.toml`; see [Use DevIntern from your coding agent (MCP)](agent-skills.md#use-devintern-from-your-coding-agent-mcp) for that and the full tool list. If `devintern` isn't found over SSH, use its full path, usually `~/.bun/bin/devintern`.

## T3 Code

When a coding agent running in a [T3 Code](https://t3.codes) thread delegates a task, the worker reports the result back to that thread automatically once the task settles `done` or `failed`. No polling is needed: the message carries the task key, title, outcome, PR link, summary, verification caveats or error, and the dashboard run link. It works when T3 Code and the worker run on the same machine as the same user. Cancelled, deferred, and retrying tasks do not report, and a message is held while the thread is waiting on a question and retried a bounded number of times.

Opt out for one task with `devintern worker add --no-notify-thread`, or with `notify_thread: false` on the `delegate_task` MCP tool. A `--resume` that settles again reports again. No `workspace.toml` setting is needed.

An [orchestrator plan](orchestrator.md) proposed from a T3 Code thread reports to that thread as a whole instead of per task: once when it ends completed or blocked (with each task's PR), and whenever it needs you to answer a question or unblock it, but not when you cancel it. The proposer's thread is kept when someone else enqueues the plan; opt out with `notify_thread: false` on `propose_plan` or `enqueue_plan`, or `--no-notify-thread` on `devintern worker plans propose` or `enqueue`.

To let a T3 Code agent call `delegate_task` directly, add the MCP server in **Settings → Tools** (or `mcpServers` in `~/.t3/userdata/settings.json`):

```json
{
  "mcpServers": {
    "devintern": { "command": "devintern", "args": ["mcp", "--profile", "delegate"] }
  }
}
```

Use the full path to `devintern` if T3 Code cannot find it. T3 Code passes these servers to Claude, Codex, OpenCode, Grok Build and ACP agents, not yet to Muse Code or Pi. Without the MCP server, `devintern worker add` still reports back automatically because T3 Code sets `T3CODE_THREAD_ID` in the agent shell.

## The loop

1. **Agree on the work, then ask.** For example: "Hand the retry fix to DevIntern and keep going on the parser." The agent writes a brief and enqueues the task, which returns a task key such as `local-fix-checkout-retry`.
2. **Keep working.** Enqueueing returns at once. The worker picks the task up on its next poll.
3. **Wait or check when you need the outcome.** Ask "is the retry fix done?" The agent waits for a bounded time (`devintern worker wait <taskKey>`, or `wait_for_tasks`, at most 10 minutes per call) or reads the task (`devintern worker task show <taskKey>`, or `get_task`). A wait that times out only means the task is still running.
4. **Read the result.** A finished task carries a `result` with the `outcome`, `prUrl`, `summary`, and `verification` caveats, or an `error` if it failed. See [The task result](delegation-runs.md#the-task-result-result).
5. **Review the PR** like any other. The worker [addresses review feedback](pr-follow-up.md#review-feedback-on-the-agents-prs) on its branch with follow-up commits.

To change a queued task, ask the agent to edit or cancel it; see [Adjust and Inspect Delegated Tasks](delegation-control.md).

## Parallel work

Ask for several tasks at once ("delegate these three follow-ups and keep going"). Each becomes its own task and PR.

| Situation                       | What the agent does                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Independent tasks               | Enqueues each one separately                                                                                                   |
| One task builds on another      | Enqueues both right away, the second with `--after <taskKey>`; see [Dependent Delegated Tasks](delegation-dependencies.md)     |
| You need all results            | `devintern worker wait <key1> <key2>`, or `wait_for_tasks` with `mode: "all"`                                                  |
| You want to react to the first  | `devintern worker wait <key1> <key2> --any`, or `wait_for_tasks` with `mode: "any"`                                            |

For a larger piece of work with many dependent tasks and a shared contract, propose a [plan](orchestrator.md) instead.

By default the worker runs one job at a time, so independent tasks queue up. To run them side by side, raise `max_concurrency`; see [Bounded host concurrency](workspaces.md#bounded-host-concurrency).

## Limits

- **The worker doesn't see your chat.** It gets only the brief, plus what is committed and pushed. Your uncommitted edits and local files are invisible to it.
- **Briefs must be self-contained.** Include the goal, relevant files, acceptance criteria, what not to touch, and how to verify. The skill does this for you; check the brief before approving a large handoff.
- **It shares your agent subscription.** The worker runs the coding agent configured on the worker host. When that uses your account, delegated tasks draw on the same subscription and usage limits as your session. When every configured agent is usage-limited, a new task is queued until the limit resets, and the agent tells you when that is.
- **Only agreed work.** The agent delegates what you asked for. To review each task the agent sends through the MCP server before it is queued, set `[mcp] allow_direct_delegation = false`; see [Delegate tasks through MCP](agent-skills.md#delegate-tasks-through-mcp).

For every `worker add` option, see [Delegate Tasks to the Worker](delegation.md). For a worker on another machine, see [Delegate from Another Machine](delegation-remote.md).
