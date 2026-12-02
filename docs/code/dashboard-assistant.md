---
title: "Dashboard Assistant"
sidebarLabel: "Dashboard assistant"
description: "Use when you want to chat with an agent in the worker dashboard to configure the workspace and automations or ask about runs and PRs, or when the assistant is disabled or paused."
section: "Automation"
order: 4.1
dateModified: 2026-12-02
---

# Dashboard Assistant

The [dashboard](./dashboard.md) includes a chat assistant. Ask it to change your workspace configuration or automations, explain why a run failed, or summarize the agent's open PRs. Chats are saved in the workspace database, and a reply keeps running if you reload the page.

## What it can do

The assistant is one of your installed agent CLIs, running on the worker machine inside the same [agent sandbox](./sandboxing.md) as worker runs. In that sandbox it can:

- read your workspace and the registered repository checkouts, and run commands such as `git`, `gh`, and `devintern worker runs`;
- edit `~/.devintern/workspace.toml`. The worker reloads it automatically; an invalid edit is ignored and the last valid configuration stays in effect.

Everything else under `~/.devintern` and your checkouts is read-only to it. When you want to review a change before it is made, ask for a proposal: the assistant shows the change and you apply it from the dashboard.

If no sandbox is available on the machine, the assistant runs without one, like worker runs do. `GET /api/assistant/status` reports the sandbox in use (`sandbox`, or `none`).

## Supported agents

The assistant needs an agent CLI that can stream its progress, resume a conversation, and load DevIntern's tools: **Claude Code** or **Codex**. DevIntern uses `[assistant] harness` when it is set to one of them, otherwise the first supported agent in your `AGENT_HARNESS` chain. If none is supported, the assistant is disabled and the dashboard names the agents that would work.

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

Changes apply to the next message without restarting the worker.

Chatting gives the agent a shell on the worker machine, so anyone who can reach the dashboard can use it. Keep the dashboard [local](./dashboard.md#local-by-design).
