---
title: "Dashboard Assistant"
sidebarLabel: "Dashboard assistant"
description: "Use when you want to chat with an agent in the worker dashboard to configure the workspace and automations or ask about runs and PRs, or when the assistant is disabled or paused."
section: "Automation"
order: 4.1
dateModified: 2026-12-03
---

# Dashboard Assistant

The [dashboard](./dashboard.md) includes a chat assistant. Ask it how to change your workspace configuration or automations, explain why a run failed, or summarize the agent's open PRs. Chats are saved in the workspace database, and a reply keeps running if you reload the page.

## What to ask

An empty chat offers a few starter prompts. Some practical requests:

| Goal                      | Example                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| Suggest automations       | "Suggest automations for my repositories."                                               |
| Add an automation         | "Add a weekly dependency-update automation for web-app, Mondays at 09:00."               |
| Add a repository          | "Add github.com/acme/api to my workspace."                                               |
| Connect a task tracker    | "Connect our Linear team ENG and route its tickets to the api repo."                     |
| Change routing            | "Route frontend tickets to the web-app repo."                                            |
| Troubleshoot              | "Why wasn't my last task picked up?" or "Why did run #42 fail?"                          |
| Hand off work             | "Create a task to fix the flaky checkout test in web-app."                               |

The assistant proposes configuration changes and tasks as cards you review and apply. It never needs your tokens: when a tracker or repository needs credentials, it tells you which variables to set in `~/.devintern/.env`.

## What it can do

The assistant is one of your installed agent CLIs, running on the worker machine inside an [agent sandbox](./sandboxing.md). It runs without permission prompts. In the sandbox it can:

- read your workspace and the registered repository checkouts (under `docker`, only its chat directory), and run commands such as `git`, `gh`, and `devintern worker runs`;
- write its own chat directory. Like worker runs, it can also write the agent's own state (such as `~/.claude`), the temp directory, browser caches, and any `AGENT_SANDBOX_WRITABLE_PATHS`.

It cannot read `~/.devintern/.env` or `~/.devintern/env/`, and it cannot edit `~/.devintern/workspace.toml`. Ask it for a configuration change and it shows the TOML to add or replace; you apply it, and the worker reloads the file automatically.

### Sandbox

With `AGENT_SANDBOX=auto`, the assistant uses nono whenever it is installed, even when worker runs use `native`. Otherwise it uses the sandbox you configured:

| Sandbox             | What it confines                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `nono`, `docker`    | The whole agent process.                                                                                                           |
| `native` (Codex)    | The whole agent process (`--sandbox workspace-write`). Codex can still read the env files.                                         |
| `native` (Claude)   | Shell commands, plus permission rules that let its file tools edit only the chat directory and deny everything not allowed.         |
| `container`, `none` | Nothing. The assistant is disabled unless you set `allow_unsandboxed = true`.                                                       |

When the assistant is disabled for lack of a sandbox, [install nono](./sandboxing.md#providers), [fix bubblewrap](./sandboxing.md#native-sandbox-on-ubuntu-2310-and-later) so `native` works, or opt in with `allow_unsandboxed = true` (see [Settings](#settings)). Unsandboxed, the agent can read and write anything your user can on the worker machine, including credentials.

The drawer shows the sandbox in use. `GET /api/assistant/status` reports it as `sandbox` (provider name, or `none`) and `confined` (`process`, `shell+file-rules`, or `none`).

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

Chatting gives the agent a shell on the worker machine, so the assistant needs [`admin` access](./dashboard-access.md#who-gets-which-level): by default, only a browser on the worker machine can use it.
