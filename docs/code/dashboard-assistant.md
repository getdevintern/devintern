---
title: "Dashboard Assistant"
sidebarLabel: "Dashboard assistant"
description: "Use when you want to chat with an agent in the worker dashboard to configure the workspace and automations or ask about runs and PRs, or when the assistant is disabled or paused."
section: "Automation"
order: 4.1
dateModified: 2026-12-02
---

# Dashboard Assistant

The [dashboard](./dashboard.md) includes a chat assistant. Ask it how to change your workspace configuration or automations, explain why a run failed, or summarize the agent's open PRs. Chats are saved in the workspace database, and a reply keeps running if you reload the page.

## What it can do

The assistant is one of your installed agent CLIs, running on the worker machine inside the same [agent sandbox](./sandboxing.md) as worker runs. It runs without permission prompts, so in that sandbox it can:

- read your workspace and the registered repository checkouts (under `docker`, only its chat directory), and run commands such as `git`, `gh`, and `devintern worker runs`;
- write only its own chat directory.

It cannot edit `~/.devintern/workspace.toml`. Ask it for a configuration change and it shows the TOML to add or replace; you apply it, and the worker reloads the file automatically.

### Sandbox requirement

Because the assistant skips permission prompts, it only runs under a sandbox that confines the whole agent process: `AGENT_SANDBOX=nono` or `AGENT_SANDBOX=docker` (or `auto` when it picks one of them). With `native`, `container`, or no sandbox, the assistant is disabled and the dashboard says why. The `native` sandbox confines only shell commands, not the agent's own file edits.

To run it anyway, set `allow_unsandboxed = true` (see [Settings](#settings)). The agent can then read and write anything your user can on the worker machine, including credentials. `GET /api/assistant/status` reports the sandbox in use (`sandbox`, or `none`) and whether it confines the agent (`sandboxConfined`).

## Supported agents

The assistant needs an agent CLI that can stream its progress and resume a conversation: **Claude Code** or **Codex**. DevIntern uses `[assistant] harness` when it is set to one of them, otherwise the first supported agent in your `AGENT_HARNESS` chain. If none is supported, the assistant is disabled and the dashboard names the agents that would work.

## Usage limits

The assistant runs on your agent subscription and shares its limits with the worker. While the agent is paused by a usage limit, the assistant refuses new messages and shows when it resumes. A limit the assistant hits is recorded for that agent in the workspace, where the worker reads it too.

## Settings

All settings are optional:

```toml
[assistant]
harness = "claude-code"
```

| Setting                | Default                      | Effect                                                         |
| ---------------------- | ---------------------------- | -------------------------------------------------------------- |
| `enabled`              | `true`                       | Set `false` to turn the assistant off.                         |
| `harness`              | first supported in the chain | Agent the assistant uses: `claude-code` or `codex`.            |
| `model`                | the agent's default          | Model for assistant replies.                                   |
| `effort`               | the agent's default          | Reasoning effort: `low`, `medium`, or `high`.                  |
| `max_concurrent_turns` | `2`                          | Replies that may run at once across all chats (1 to 16).       |
| `allow_unsandboxed`    | `false`                      | Run the assistant without a confining sandbox (see above).     |

Changes apply to the next message without restarting the worker.

Chatting gives the agent a shell on the worker machine, so anyone who can reach the dashboard can use it. Keep the dashboard [local](./dashboard.md#local-by-design).
