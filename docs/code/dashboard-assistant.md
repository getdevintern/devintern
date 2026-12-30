---
title: "Dashboard Assistant"
sidebarLabel: "Dashboard assistant"
description: "Use when you want to chat with an agent in the worker dashboard to configure the workspace and automations or ask about runs and PRs, or when the assistant is disabled or paused."
section: "Automation"
order: 4.1
dateModified: 2026-12-11
---

# Dashboard Assistant

The [dashboard](./dashboard.md) includes a chat assistant. Ask it how to change your workspace configuration or automations, explain why a run failed, or summarize the agent's open PRs. Chats are saved in the workspace database, and a reply keeps running if you reload the page.

## What to ask

An empty chat offers a few starter prompts. Some practical requests:

| Goal                   | Example                                                                    |
| ---------------------- | -------------------------------------------------------------------------- |
| Suggest automations    | "Suggest automations for my repositories."                                 |
| Add an automation      | "Add a weekly dependency-update automation for web-app, Mondays at 09:00." |
| Edit an automation     | "Update the code-release automation to write release notes first."         |
| Add a repository       | "Add github.com/acme/api to my workspace."                                 |
| Connect a task tracker | "Connect our Linear team ENG and route its tickets to the api repo."       |
| Change routing         | "Route frontend tickets to the web-app repo."                              |
| Troubleshoot           | "Why wasn't my last task picked up?" or "Why did run #42 fail?"            |
| Hand off work          | "Create a task to fix the flaky checkout test in web-app."                 |

The assistant proposes configuration changes, prompt file edits, and tasks as cards you review and apply. It never needs your tokens: when a tracker or repository needs credentials, it tells you which credentials are missing and points you to `devintern worker connect`.

## Attach files

Attach specs, documents, logs, or screenshots with the paperclip button in the chat or the Orchestrator composer, or paste a screenshot into the message. A message needs some text and takes up to 10 files, 10 MB each and 25 MB together. The files are kept in `~/.devintern/assistant/uploads/`, outside your repositories.

The workers that implement a task do not see the chat. The assistant names the files a task or plan needs in its description, brief, or contract, and each of those tasks gets its own copy. Check for the file path on the proposal before you apply it.

## What it can do

The assistant is one of your installed agent CLIs, running on the worker machine inside an [agent sandbox](./sandboxing.md). It runs without permission prompts. In the sandbox it can:

- read your workspace and the registered repository checkouts, and run commands such as `git`, `gh`, and `devintern worker runs`;
- write its own chat directory. Like worker runs, it can also write the agent's own state (such as `~/.claude`), the temp directory, browser caches, and any `AGENT_SANDBOX_WRITABLE_PATHS`.

It cannot read `~/.devintern/.env` or `~/.devintern/env/`, and it cannot edit `~/.devintern/workspace.toml` or the worker's state database (the `devintern mcp` server it talks to runs in the dashboard, outside the sandbox). It reads your configuration and which credentials are set through the [`devintern mcp`](./agent-skills.md#use-devintern-from-your-coding-agent-mcp) tools, which never return secret values, and it follows the DevIntern workspace, delegate, and report guides. For credentials it points you to `devintern worker connect` instead of asking for them.

## Proposals and Apply

Configuration changes, prompt file changes, new tasks, automation runs, and PR change requests are proposals that you decide on in the chat. When you ask in a workspace chat, the assistant can also act directly, for example edit or cancel a queued task, clear a usage limit, or instruct a plan's supervisor.

| Proposal             | What it can change                                                                                                                           | Button           | Result shown on the card                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| Configuration change | Anything in `workspace.toml`: repositories, teams, routing, automations, schedules, policies, `[assistant]`                                  | **Apply**        | Applied, rejected by the worker's reload (with the reason), or conflict |
| Prompt change        | The `prompt_file` of an [automation](./automations.md), when the file is in `~/.devintern/prompts/`. The card names every automation that shares it. | **Apply** | Applied, or conflict |
| Task                 | A one-off task for a registered repository, like `devintern worker add`. Edit the title and description first if you like.                   | **Delegate**     | The queued task key                                                     |
| Automation run       | One manual run of a configured automation, like **Run now**                                                                                  | **Run now**      | Started                                                                 |
| PR change request    | A request for DevIntern to change one of its open PRs ([chats about a page](#discuss-a-run-or-pr) only). Edit the text first if you like. | **Send to DevIntern** | Handed to the running worker, with a link to the run once it starts. If the worker restarts first, send it again |

Every configuration proposal is validated like a live reload before you see it, and the card shows the diff with secrets hidden. Apply checks the proposal again and writes the file only if it has not changed since the assistant read it; otherwise the card reports a conflict and you ask for a new proposal. If Apply fails for another reason (for example the change no longer validates), the card shows why and keeps **Apply** available. Each proposal is applied at most once, and you can also act on it from the command line with `devintern worker proposals`.

A prompt change card shows the diff of the file, and the next run uses the new text. Apply reports a conflict if the file changed since the assistant read it. The assistant cannot create a prompt file this way, or edit one outside `~/.devintern/prompts/` (including through a symlink); edit those by hand. An inline `prompt` is changed with a configuration change.

For example, ask "add a weekly automation that updates dependencies in `web` every Monday at 3:00". The assistant validates a new `[[automations]]` entry and shows it as a diff card. Click **Apply**, and the card reports that the running worker applied the new configuration.

### Sandbox

With `AGENT_SANDBOX=auto`, the assistant uses nono whenever it is installed, even when worker runs use `native`. Otherwise it uses the sandbox you configured:

| Sandbox             | What it confines                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `nono`              | The whole agent process.                                                                                                    |
| `native` (Codex)    | The whole agent process (`--sandbox workspace-write`). Page chats are refused with Codex under any sandbox.                 |
| `native` (Claude)   | Shell commands, plus permission rules that let its file tools edit only the chat directory and deny everything not allowed. |
| `container`, `none` | Nothing. The assistant is disabled unless you set `allow_unsandboxed = true`, which covers workspace chats only.            |
| `docker`            | Not supported. The Docker sandbox VM cannot reach the assistant's `devintern mcp` tools, so the assistant is disabled.      |

When the assistant is disabled for lack of a sandbox, [install nono](./sandboxing.md#providers), [fix bubblewrap](./sandboxing.md#native-sandbox-on-ubuntu-2310-and-later) so `native` works, or opt in with `allow_unsandboxed = true` (see [Settings](#settings)). Unsandboxed, the agent can read and write anything your user can on the worker machine, including credentials.

The drawer shows the sandbox in use. `GET /api/assistant/status` reports it as `sandbox` (provider name, or `none`) and `confined` (`process`, `shell+file-rules`, or `none`).

## Discuss a run or PR

Every chat has a kind, fixed when it starts:

| Chat              | Started from                                                        | What it does                                                                                                    | Needs                                     |
| ----------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Workspace chat    | The **Assistant** button (bottom right), `Ctrl+I`/`⌘I`, or **New chat**    | Configuration, automations, tasks, and questions about the whole workspace                                      | `admin`                                   |
| Chat about a page | **Ask** on a run page, a row of the PRs page, or an automation page | Explains a run, reviews a PR and its risk, proposes follow-up tasks, PR changes and configuration changes    | `admin` (or `act` with `page_chat_level`) |

An empty page chat offers starter prompts such as "Why did this fail?" (failed runs), "Review this PR", "What's risky here?", or "What did the last run find?". The assistant reads the run's logs and artifacts, and reads the PR with `gh pr view`, `gh pr diff` and `gh pr checks`. It can read the subject repository's checkout, but nothing else in the workspace home: not `workspace.toml`, the env files, the worker's state, other chats, or other repositories and worktrees. Page chats run only on Claude Code under nono or the `native` sandbox, the setups that enforce this. With Codex (which keeps every session's transcript, including workspace chats, where a page chat could read it), or with no confining sandbox, they are refused, and `allow_unsandboxed` does not apply to them. A page chat also does not inherit the worker's environment, so tracker, Slack, email and license keys from `~/.devintern/.env` do not reach it. It gets only basic system settings (`PATH`, `HOME`, locale, temp directory), proxy and CA settings, the coding agent's own login variables (such as `ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*` and `CODEX_*`), and `GITHUB_TOKEN`, `GH_TOKEN` and `GH_HOST`, so it can use `gh` with the worker's GitHub credentials. Other files your user can read outside `~/.devintern` stay readable.

A page chat has [limited network access](#network-access-in-chats-about-a-page).

Each run, PR row, and automation page lists its earlier chats ("2 chats about this run"), and **Chats** in the drawer lists all of them, each with a badge naming its run, PR or automation.

**Change the configuration.** Ask for a change, for example "Run this automation daily instead". The assistant reads `workspace.toml` through its tools, with inline secrets hidden, and proposes the edit as the same diff card a workspace chat shows. Nothing changes until you click **Apply**, even with `auto_apply` on, because the logs and PR text a page chat reads could try to steer it. Applying needs `admin`. To edit an automation's prompt file, use a workspace chat. Connect credentials yourself with `devintern worker connect`.

### Network access in chats about a page

A page chat can connect only to the Claude API, GitHub (including `GH_HOST`), your model endpoint (`ANTHROPIC_BASE_URL`, or Bedrock, Vertex or Foundry when enabled), and the hosts in [`AGENT_SANDBOX_ALLOWED_DOMAINS`](./sandboxing.md). It cannot reach anything on the worker machine, so it cannot call the dashboard and apply its own proposals. List plain domains (`example.com` or `*.example.com`); a scheme or port is stripped, and entries restricted to a URL path are ignored. IP addresses, `localhost` and `localdomain` names, single-word and `.local` hostnames, and `*.ts.net` names are ignored even if you list them. Under `native`, the same list limits the agent's web fetch tool. Workspace chats are not limited this way.

| Problem | Fix |
| --- | --- |
| The chat cannot fetch a site you need | Add its domain to `AGENT_SANDBOX_ALLOWED_DOMAINS`. |
| The chat reports it cannot use the model endpoint in `ANTHROPIC_BASE_URL` | Page chats cannot use a gateway on the worker machine. Give it a public hostname, or use the workspace chat. |
| The chat cannot reach the model, and your endpoint is set only in Claude Code's own settings | Add its domain to `AGENT_SANDBOX_ALLOWED_DOMAINS`. |
| Under nono, the chat reports it cannot use the proxy in `HTTPS_PROXY` | nono only chains to `http://` proxies without a password. Set `NONO_UPSTREAM_PROXY` to the `host:port` of a local forwarding proxy. |

Under nono, page chats use your `HTTPS_PROXY` or `HTTP_PROXY`, and connect directly to the domains in `NO_PROXY`.

**Ask DevIntern for changes.** On an agent PR, ask the assistant to have DevIntern change it, for example "Ask DevIntern to split the migration into its own commit". It drafts the request as a card. Edit the text if you like, then click **Send to DevIntern**. The request goes straight to the worker, which addresses it like review feedback on that PR. It does not wait for the relay or the mention sweep, and it needs no GitHub App or bot setup. Nothing is posted on the PR while the run works. When the run finishes, DevIntern replies on the PR, quoting the request and who sent it ("Addressed feedback requested from the DevIntern dashboard by …"). If the agent changed nothing, the reply says so. Long requests are shortened in the quote, and the run keeps the full text.

Tick **Also post as PR comment** (off by default) to put the request on the PR as an ordinary comment first, so teammates see it. It is posted as you, with the repository's GitHub credential, and never mentions the bot, so it cannot start a second run.

After you click, the card shows that the request was queued and links to the run once it starts; the run page says "Requested from dashboard chat …", which reopens the chat. Like other worker runs, the request waits when the worker is busy or the agent is paused by a usage limit, and the card says so. Only open PRs that DevIntern opened in a registered GitHub repository are accepted: a PR that was closed or merged is refused. Each card sends once. Sending needs the worker's dashboard, so use the card in the dashboard, not `devintern worker proposals apply`.

On a run with [suggestions](./automations.md#suggestions-from-automation-runs), the page chat can read them and turn them into task cards; applying a card marks the suggestion delegated and links the task to the run. Tasks proposed in any run page chat are linked to that run.

Page chats and their **Delegate** and **Send to DevIntern** buttons need `admin`, the same as a workspace chat, because a page chat runs an agent with shell access (sandboxed) and your `GITHUB_TOKEN` on the worker machine. By default only a browser on the worker machine can use them; other devices do not see the **Ask** buttons or starter prompts. To open page chats to everyone with `act`, set `page_chat_level = "act"` under `[dashboard.access]` (see [Dashboard access](./dashboard-access.md#who-gets-which-level)); the dashboard then warns at startup, and every such caller can run the agent on your subscription and send change requests to DevIntern.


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

| Setting                | Default                      | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`              | `true`                       | Set `false` to turn the assistant off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `harness`              | first supported in the chain | Agent the assistant uses: `claude-code` or `codex`. Chats about runs, PRs and automations need `claude-code`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `model`                | the agent's default          | Model for assistant replies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `effort`               | the agent's default          | Reasoning effort: `low`, `medium`, or `high`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `max_concurrent_turns` | `2`                          | Replies that may run at once across all chats (1 to 16).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `allow_unsandboxed`    | `false`                      | Run the assistant without a confining sandbox (see above).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `auto_apply`           | `false`                      | Apply configuration proposals as soon as they are validated, with the same checks as **Apply**. The card shows the result and that it was applied automatically. Only changes to tracker queries, teams, repository branches, `[[routing]]`, `[[automations]]`, `[worker.schedule]`, `worktrees_ttl_days` and `max_concurrency` apply on their own. Any other setting (remotes, paths, `pipeline_file`, `env`, `[notifications]`, auto-merge, `[assistant]`, `[dashboard]`) waits for a click, because text the assistant reads (code, PRs, run logs) could steer it. Prompt file, task, and automation proposals also wait for a click, and so does every proposal from a chat about a page. |

Changes apply to the next message without restarting the worker.

Chatting gives the agent a shell on the worker machine, so the assistant needs [`admin` access](./dashboard-access.md#who-gets-which-level): by default, only a browser on the worker machine can use it. Applying or discarding a configuration or prompt change also needs `admin`; delegating a proposed task, starting a proposed run, or sending change requests to DevIntern needs the page-chat level (`admin` unless `page_chat_level = "act"`). The dashboard records who applied each proposal and who queued each task.
