---
title: "MCP Servers for Worker Runs"
sidebarLabel: "Worker MCP Servers"
description: "Use when giving worker task runs extra context a ticket does not contain (designs, docs, error trackers, logs) through MCP servers declared once in workspace.toml, limiting each server to an allow-list of tools, or connecting a gateway such as Executor or Composio."
section: "Automation Reference"
order: 0.15
dateModified: 2026-12-26
---

# MCP Servers for Worker Runs

A ticket rarely holds everything the agent needs: the design, the internal docs, the error that triggered the bug report. Declare [MCP](https://modelcontextprotocol.io) servers for these sources once in `workspace.toml`, and worker runs for the repos you pick get them, limited to the tools you list.

Only stdio servers are supported (a program DevIntern starts). A hosted server that offers only an HTTP endpoint is reached through a stdio bridge command, as in the [Composio recipe](#recipe-composio-hosted).

## Declare a server

```toml
[mcp_servers.designs]
command = "npx"
args = ["-y", "<package that starts the server over stdio>"]
env = ["DESIGNS_API_KEY"]        # names only; the value lives in the workspace env
tools = ["get_design_context"]   # denied unless listed
repos = ["web"]                  # optional; default is every repo
```

`[mcp_servers]` is separate from `[mcp]`, which holds settings of the `devintern mcp` server. Edits apply to the next run; no restart is needed.

| Key               | Meaning                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| table name        | Server name: letters, digits, `-` and `_`. The agent sees tools as `mcp__<name>__<tool>`                              |
| `command`, `args` | The program that starts the server over stdio. Required: `command`                                                    |
| `env`             | Names of variables to pass to the server. Values come from the run's environment, never from `workspace.toml`         |
| `tools`           | The server's own tool names the agent may call. Everything else is denied                                             |
| `allow_all_tools` | `true` allows every tool of the server. Use instead of `tools`, never together                                         |
| `repos`           | `[[repos]]` names the server applies to. Leave out for all repos                                                      |

An empty `tools` list does not allow everything: a server must list at least one tool or set `allow_all_tools = true`. A bad name, a missing `command`, an unknown repo, or a value written in `env` (it takes names only) is reported when the config loads, and by `devintern worker doctor`.

`args` shows up in logs and the process list. Put tokens in `env`, never in `args`.

## Where the values come from

`env = ["DESIGNS_API_KEY"]` reads `DESIGNS_API_KEY` from the repo's environment: the workspace `.env`, then the repo's `env_file`, then `[repos.env]`. Put the value in `~/.devintern/.env` or `~/.devintern/env/<repo>.env`, as for any other credential. A server whose variable is unset is left out of the run, and `devintern worker doctor` says so.

The values are never written to logs, the dashboard, run artifacts, or `devintern mcp` tool results. Claude Code reads them from a private (`0600`) temporary file that is removed when the run ends. Codex takes them from its own process environment. Name them so Codex's default shell environment filtering (it drops names containing `KEY`, `SECRET` or `TOKEN` from commands the agent runs) can hide them from the agent's shell.

## Which runs get the servers

- Implementation runs for a repo the server applies to, including the retry that carries out a plan.
- The clarity check and story-point estimation that run as part of a task. `AGENT_ANALYSIS_ALLOWED_TOOLS` works as before.
- Not: PR review and follow-up runs, scheduled estimations (they have no repo), and automations.

## Harness support

A server is left out of the run, with the reason in the worker log and in `devintern worker doctor`, when the active harness cannot take it. The run still goes ahead, without the server. It never gets every tool by default.

| Harness       | Injects servers | Enforces the allow-list | How                                                                                             |
| ------------- | --------------- | ----------------------- | ----------------------------------------------------------------------------------------------- |
| `claude-code` | yes             | yes                     | `--mcp-config` file plus `--allowedTools mcp__<name>__<tool>` rules                              |
| `codex`       | yes             | yes                     | `-c mcp_servers.<name>.enabled_tools=[…]`; env forwarded by name (verified with Codex 0.175)     |
| all others    | no              | no                      | Left out, with the reason                                                                        |

**Read-only analysis runs.** With read-only analysis on (see [Agent Harness](./agent-harness.md)), the first clarity and estimation attempt runs read-only. A read-only Claude Code run cannot keep its built-in file tools next to injected servers, so the servers are left out of that attempt, with a warning in the worker log. If the agent needs to write, the run falls back to the normal mode and gets the servers there. Codex read-only runs keep the servers.

Your own MCP servers stay available, with these limits:

- **Claude Code.** A run with a `tools` list can no longer use `--dangerously-skip-permissions`, because that mode ignores allow rules. It runs in `dontAsk` mode with the built-in tools (shell, edit, write, web, subagents) pre-approved (a fixed list; a built-in tool added by a newer Claude Code release is denied until DevIntern lists it). Every other MCP tool is denied, **including your own MCP servers**. A run whose servers all set `allow_all_tools = true` keeps the unattended mode, and your servers keep working.
- **Claude Code, protected paths.** A run with a `tools` list also cannot edit files that Claude Code protects: `.claude/`, `.git/`, `.husky/`, `.vscode/`, and files such as `.mcp.json`, `.npmrc` and `lefthook.yml` ([full list](https://code.claude.com/docs/en/permission-modes)). `dontAsk` mode denies the edit tools there, and allow rules do not change that. Simple shell writes (`>`, `tee`, `cp`, `mkdir`, `sed -i`) are denied too. Git commands, and scripts that write the file themselves, still work. For a repo whose tasks edit these files, leave the repo out of `repos`, or set `allow_all_tools = true` on every server that applies to it (only for servers without write tools), which keeps the unattended mode.
- **Codex.** Your servers from `config.toml` keep loading next to the declared ones. A Codex that predates `enabled_tools` stops at startup with "unknown configuration field" instead of dropping the allow-list: upgrade Codex.

## Sandboxes

The agent CLI starts the MCP server, so the [sandbox](./sandboxing.md) decides what it can reach.

| `AGENT_SANDBOX`    | Result                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `none`, `container` | Works.                                                                                                                                                                                    |
| `native`           | Works. The agent CLI starts the server outside its sandboxed shell, so it can reach the network.                                                                                            |
| `nono`             | Works. The server runs inside the confinement. With `AGENT_SANDBOX_ALLOWED_DOMAINS` set, add the hosts the server calls; a server that ignores proxy environment variables cannot connect. |
| `docker`           | Not supported: the microVM sees neither the host's temp files nor the agent's environment. The server is left out, and doctor says so.                                                    |

## Check the setup

```bash
devintern worker doctor
```

The "Worker MCP servers" row lists each server per repo and harness: `ok`, or left out and why (an unset variable, a harness that cannot limit tools, an unsupported sandbox).

## Security

Ticket text, comments and fetched pages are untrusted input, and the agent acts on them without a person watching. A tool you allow can be driven by that text.

- Prefer read tools (search, fetch, describe). Avoid tools that write, send, delete or run code on an unattended worker.
- List tools one by one. Use `allow_all_tools = true` only for a server that has no write tools.
- Give the server a credential with read-only scopes, and bind it to the repos that need it with `repos`.

## Recipe: Executor (local)

[Executor](https://executor.sh) is open source and runs on the worker's machine. It holds the accounts you connect to it and exposes them through one MCP server.

1. Install it on the machine that runs the worker, following [the Executor CLI docs](https://executor.sh/docs/run/cli). The docs currently install the `beta` build (`npm i -g executor@beta`); check what `executor --version` prints.
2. Run `executor`, open its dashboard, and connect the accounts the agent should read. Prefer read-only API keys: Executor's tools reach whatever the connected accounts allow.
3. Declare it. `executor mcp` is the stdio server in [Executor's MCP docs](https://executor.sh/docs/mcp):

```toml
[mcp_servers.executor]
command = "executor"
args = ["mcp"]
tools = ["search", "describe", "call"]   # Executor 2.0 beta only
repos = ["web"]
```

These tool names are for the 2.0 beta (`executor@beta`, checked with 2.0.0-beta.112). The stable release (`executor@latest`, checked with 1.6.12) serves different tools, so with the names above the agent gets none. On stable, use this instead:

```toml
[mcp_servers.executor]
command = "executor"
args = ["mcp", "--mode", "passthrough"]   # stable only; the 2.0 beta has no --mode flag
tools = ["integrations", "search", "invoke"]
repos = ["web"]
```

`call` (beta) and `invoke` (stable) run any tool of a connected account, so the allow-list cannot separate reads from writes. The account's own permissions do. Neither variant was verified against a real connected account.

## Recipe: Composio (hosted)

[Composio](https://composio.dev) hosts the tools and serves them over an HTTP MCP endpoint. DevIntern needs a stdio server, so the recipe adds a bridge.

1. Create a Composio session that exposes only the tools you want, with MCP enabled. The `session.mcp.url`, the headers it returns, and the way to restrict tools are in [Composio's MCP sessions guide](https://docs.composio.dev/docs/sessions-via-mcp).
2. Keep the API key in the workspace env (`COMPOSIO_API_KEY=…` in `~/.devintern/.env`), not in `workspace.toml`.
3. Declare an HTTP-to-stdio bridge command pointed at the session URL. Composio's docs do not name a bridge. [`mcp-remote`](https://github.com/geelen/mcp-remote) is one open source option; its README covers the `--transport` and header options (including a header file, so the key stays out of the command line). Keep `--no-oauth`: without it, a rejected key (401) starts a browser sign-in, which hangs an unattended worker.

```toml
[mcp_servers.composio]
command = "npx"
args = ["-y", "mcp-remote", "<session.mcp.url>", "--transport", "http-only", "--no-oauth", "--header-file", "/home/you/.devintern/composio-headers.txt"]
tools = ["GMAIL_FETCH_EMAILS"]
```

List in `tools` the same tool names you exposed in the Composio session. Check the result with `devintern worker doctor`. The bridge was checked against a public HTTP MCP server, not against a Composio session.

## Troubleshooting

| Symptom                                       | Fix                                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The worker log says a server was left out     | Read the reason: an unset variable, a harness without allow-list support, or `AGENT_SANDBOX=docker`        |
| `worker doctor` reports an invalid table      | Fix the key it names; `env` takes variable names, and `tools` or `allow_all_tools` is required              |
| The agent says a tool is denied               | The tool is not in `tools`. Add its exact name, as the server reports it                                    |
| A Claude Code run lost access to your own MCP server | The run has a `tools` list, see [Harness support](#harness-support)                                  |
| Claude Code is denied edits in `.claude/`, `.git/` or other protected paths | The run has a `tools` list, see [Harness support](#harness-support) |
| The server cannot reach its API under `nono` | Add the host to `AGENT_SANDBOX_ALLOWED_DOMAINS`                                                             |

See also: [Agent Harness](./agent-harness.md), [Workspaces](./workspaces.md), [Sandboxing the Agent](./sandboxing.md).
