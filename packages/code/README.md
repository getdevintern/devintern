# @getdevintern/code

[![npm](https://img.shields.io/npm/v/%40getdevintern%2Fcode?label=%40getdevintern%2Fcode)](https://www.npmjs.com/package/@getdevintern/code)
[![License](https://img.shields.io/badge/License-FSL--1.1--ALv2-blue)](./LICENSE.md)
[![Docs](https://img.shields.io/badge/Docs-devintern.com-blue)](https://devintern.com/docs/code/quick-start)

**Leave tickets. Come back to pull requests.**

`devintern worker` is a self-hosted worker that picks up ready tickets from your tracker, routes each one to the right repository and isolated worktree, runs the coding agent you already use, and opens a pull request for review. When reviewers request changes, it pushes follow-up commits to the same branch. Your team decides what gets picked up and what merges.

- **Trackers:** Jira · Linear · GitHub Issues · Trello · Asana · Azure DevOps · markdown files
- **Agents:** Claude Code · Codex · Cursor · OpenCode · Grok Build · and others
- **Your keys, your machines:** agents run locally on your model keys; your code never touches DevIntern servers
- **The whole review loop:** ready tickets become PRs, and review feedback becomes commits on the same branch

**The worker also:** posts questions on vague tickets instead of opening a wrong PR · reviews its own diff before you see it (optional) · resolves merge conflicts on its PRs · takes `@devintern` commands in PR comments · runs scheduled chores like dependency upgrades · turns recurring [Sentry](https://devintern.com/docs/code/sentry-integration) and [Datadog](https://devintern.com/docs/code/datadog-integration) errors into bugfix PRs · works issues you [delegate to it in Linear](https://devintern.com/docs/code/linear-integration#delegate-an-issue-to-devintern) · runs multi-task [plans](https://devintern.com/docs/code/orchestrator) with a supervisor.

**See it working:** the [live dashboard demo](https://devintern.com/demo/dashboard/) is a read-only snapshot of the worker that builds DevIntern itself, and its [pull requests](https://github.com/getdevintern/devintern/pulls?q=is%3Apr+label%3Adevintern-authored) are public.

Pair with **[`@getdevintern/pm`](https://www.npmjs.com/package/@getdevintern/pm)** (`devpm`) to turn rough notes, logs, or Figma into well-specified tickets first.

## Install

On Linux and macOS, one command installs [Bun](https://bun.sh) if it is missing, then DevIntern ([details](https://devintern.com/docs/code/quick-start#1-install)):

```bash
curl -fsSL https://devintern.com/install.sh | sh
```

Or, with Bun or npm already installed:

```bash
bun install -g @getdevintern/code
# or
npm install -g @getdevintern/code
```

## Quick start

```bash
# Zero tracker credentials: local markdown task → PR
devintern ./tasks/feature-spec.md --create-pr

# Or set up in your checkout: choose a worker that picks up ready tickets
# (recommended), or manual runs from this terminal
devintern init
devintern PROJ-123 --create-pr   # after choosing manual runs
```

`devintern init` offers a browser connection for Linear and Jira Cloud, so you can skip creating API tokens for them. Watch runs in the local dashboard at `http://localhost:4400`.

## Hand work off from your coding agent

The worker also runs follow-ups for your Claude Code, Codex, or Cursor session. When you agree on a follow-up, your agent queues it and keeps going with you. The worker implements it in its own checkout, opens a pull request, and reports back with the PR link. Install the skills in Claude Code:

```bash
claude plugin marketplace add getdevintern/devintern && claude plugin install devintern@devintern
```

[Hand work off from your coding agent](https://devintern.com/docs/code/agent-handoff) covers Codex setup, parallel tasks, and the optional MCP server.

The standard workspace setup keeps `GITHUB_TOKEN` local and installs the central DevIntern AI GitHub App for relay events—no custom App ID, private key, webhook URL, or open port. Air-gapped/no-relay installations retain an advanced customer-owned App workflow.

## Documentation

Full docs: **[devintern.com/docs/code](https://devintern.com/docs/code/quick-start)**

- [Quick start](https://devintern.com/docs/code/quick-start)
- [Configuration](https://devintern.com/docs/code/configuration)
- [Pipelines](https://devintern.com/docs/code/pipelines)
- [Usage](https://devintern.com/docs/code/usage)
- [Markdown file tasks](https://devintern.com/docs/code/markdown-tasks)
- [Worker / unattended automation](https://devintern.com/docs/code/worker)
- [Workspaces (multiple teams and repositories)](https://devintern.com/docs/code/workspaces)
- [Hand work off from your coding agent](https://devintern.com/docs/code/agent-handoff)
- [Orchestrator plans](https://devintern.com/docs/code/orchestrator)
- [Dashboard](https://devintern.com/docs/code/dashboard)
- [Sentry integration](https://devintern.com/docs/code/sentry-integration)
- [Datadog integration](https://devintern.com/docs/code/datadog-integration)
- [GitHub integration](https://devintern.com/docs/code/github-integration)

Source monorepo: [getdevintern/devintern](https://github.com/getdevintern/devintern)

## License

[FSL-1.1-ALv2](./LICENSE.md). Interactive use free forever; unattended automation on private repositories requires a license, and [public repositories are free](https://devintern.com/docs/code/worker#free-for-public-repositories) with a sign-in — see [pricing](https://devintern.com/pricing/).
