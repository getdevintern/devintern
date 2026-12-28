---
title: "DevIntern Code Configuration"
sidebarLabel: "Configuration"
description: "Use when setting up the .env file, choosing a task tracker, connecting GitHub or Bitbucket, or finding the page for agent, sandbox, and advanced settings in DevIntern Code."
section: "Automation Reference"
order: 0
dateModified: 2026-12-16
---

# DevIntern Code Configuration

DevIntern Code keeps its settings in `~/.devintern`, outside your repositories. `devintern init` registers the current repository in `~/.devintern/workspace.toml` (as a `manual_only` repo, which the [worker](./worker.md) skips) and writes its settings to `~/.devintern/env/<repo>.env`. To let the worker run tasks there too, run `devintern worker init` or `devintern worker add-repo` in the checkout: either one turns the manual-only entry into a worker repository. Each repository has its own file, so several projects can use different trackers and credentials. A repository without a GitHub, GitLab, or Bitbucket `origin` (for example a fresh `git init`) is registered by its directory instead.

In a terminal, `devintern init` first asks how you want to run tickets: automatically with a worker (recommended, the same wizard as `devintern worker init`) or by hand from this terminal. For manual runs the wizard asks which tracker you use, links to the provider's token page, checks the credentials, and writes the file. With `--yes` (or `--no-interactive`), or when stdin is not a terminal, it writes a commented template for you to fill in instead. Run `devintern init` again in the repository to update the file; a repository already set up for manual runs goes straight to that update.

### Moving from `.devintern-code/`

Older releases kept settings in the repository's `.devintern-code/` folder. The first time this release runs in such a repository (any `devintern` task run or `devintern init`), it moves them automatically:

- `.devintern-code/.env` becomes `~/.devintern/env/<repo>.env`, and the repository is registered as a `manual_only` repo.
- Your sign-in moves to `~/.devintern/state/code/`.
- Status names from `.devintern-code/settings.json` are copied to `[trackers]` in `~/.devintern/workspace.toml`. The worker does the same for the repositories it runs when it starts.

Committed files (`settings.json`, `.env.example`) are left in place; delete them from the repository once everyone has upgraded. Past manual run history is not carried over.

More settings:

- [Agent Harness](./agent-harness.md): which AI agent runs, models, reasoning effort, failover, per-task overrides.
- [Sandboxing the Agent](./sandboxing.md): confining agent runs with `native`, `nono`, or Docker Sandboxes.
- [Advanced Settings](./advanced-settings.md): timeouts, auto-review, logging, telemetry, output directory, prompt overrides, tracker status settings, and `devintern doctor`.

## Environment file locations

In a repository registered in `~/.devintern/workspace.toml`, settings come from the workspace: the shared `~/.devintern/.env`, then the repo's `env_file` and `[repos.env]` (see [Workspaces](./workspaces.md)); `--env-file` still applies on top. Otherwise DevIntern looks for `.env` in this order and uses the first match: `--env-file <path>`, then `.env` in the current directory and each parent up to the git root, then `~/.env`, then the tool's install directory. This means you can run `devintern` from any subdirectory of the project. With `--env-file`, only that file is loaded. Values in the file override variables already set in your shell.

With `--env-file`, nothing is read from the project's `.env`, `.env.local`, or similar files, even when you run `devintern` from their directory. The same applies in a registered repository to task runs, `address-review`, `resolve-conflicts`, `auto-merge`, `doctor`, and `sandbox`. Other commands, such as `worker` and `dashboard`, still read the `.env` files of the directory you start them in. Variables exported in your shell still apply. `DEVINTERN_WORKSPACE_DIR` is never read from a project `.env`, in any repository; export it in your shell to use another workspace. On macOS and Windows, an exported variable with the same value as one in the project file counts as coming from the file and is ignored, so set it in your `--env-file` or workspace env instead.

## Choosing a task tracker

Set `TASK_TRACKER` to pick the tracker. The default is `jira`.

| `TASK_TRACKER` | Credentials and setup                                       |
| -------------- | ----------------------------------------------------------- |
| `jira`         | [Jira Integration](./jira-integration.md)                   |
| `linear`       | [Linear Integration](./linear-integration.md)               |
| `trello`       | [Trello Integration](./trello-integration.md)               |
| `asana`        | [Asana Integration](./asana-integration.md)                 |
| `azure-devops` | [Azure DevOps Integration](./azure-devops-integration.md)   |
| `github`       | [GitHub Issues Integration](./github-issues-integration.md) |
| `gitlab`       | [GitLab Integration](./gitlab-integration.md)               |
| `markdown`     | [Markdown File Tasks](./markdown-tasks.md) (no credentials) |

```bash
# Example: Jira
JIRA_BASE_URL=https://yourcompany.atlassian.net
JIRA_EMAIL=you@company.com
JIRA_API_TOKEN=your-api-token
```

Status transitions and story-point fields go in `[trackers]` in `workspace.toml`; see [Tracker status settings](./advanced-settings.md#tracker-status-settings).

## GitHub authentication

Sign in with GitHub, or set a personal access token in `GITHUB_TOKEN`. Either way the credential stays on your machine and you don't create a GitHub App yourself. Unattended runs also need the [Worker Pilot](./worker.md#worker-pilot-and-licenses) or a `LICENSE_KEY` ([pricing](https://devintern.com/pricing/)), except on [public repositories](./worker.md#free-for-public-repositories), where `pr_attribution` is ignored and the PR footer stays on.

### Sign in with GitHub (recommended)

```bash
devintern worker connect github
```

After pairing the [relay](./relay.md), the command opens GitHub for you to approve the [DevIntern AI App](https://github.com/apps/devintern-ai/installations/new) (over SSH it prints the URL) and prints the GitHub username that pull requests, comments and commits will appear as. `devintern worker init` offers the same sign-in. You need the DevIntern sign-in (`devintern worker login`).

- A configured `GITHUB_TOKEN` always wins. Remove it and run the command again to switch to sign-in, or pass `--pat` to skip sign-in.
- Change the GitHub account with `devintern worker connect github --reauthorize`. A team with its own credentials signs in with `--team <name>`.
- `devintern worker doctor` shows the method and username in its **GitHub credential** row, and the command to run if the sign-in was revoked.
- If another worker on your DevIntern account already serves a repository, the sign-in or token still connects and the command reports `connected` with a warning and the `--takeover` command that moves its events.
- If the command says GitHub sign-in is not available on this relay, use a token. If it cannot check the relay and you have no credential, it returns `action_required` with a `github_authorize` step instead of reporting success; run that command (or `--status` when a sign-in is pending), or set `GITHUB_TOKEN`.
- A customer-owned GitHub App (below) does not replace the sign-in or `GITHUB_TOKEN` for a relay-paired workspace.

Sign-in tokens can do what both you and the App are allowed to do in a repository. The App asks for these repository permissions (plus the organization permission Members: Read):

| Permission      | Access         | Used for                                              |
| --------------- | -------------- | ----------------------------------------------------- |
| Contents        | Read and write | Cloning, pushing branches, merging PRs                |
| Pull requests   | Read and write | Creating and updating PRs, comments, review replies   |
| Issues          | Read and write | PR comments; issue comments, labels and state         |
| Workflows       | Read and write | Pushing changes under `.github/workflows/`            |
| Actions         | Read           | Workflow runs and job logs for CI fixes               |
| Checks          | Read           | Check results for CI fixes and auto-merge             |
| Commit statuses | Read           | Status results for CI fixes and auto-merge            |
| Metadata        | Read           | Repository access and collaborator permission checks  |

If GitHub asks you to approve new permissions for the App, approve them on the installation, or the actions that need them fail.

### Personal access token

Set `GITHUB_TOKEN` for CLI runs and for workspace automation.

If `GITHUB_TOKEN` is unset and the [GitHub CLI](https://cli.github.com) is signed in, `devintern init` and `devintern worker init` offer to use `gh auth token` instead of asking you to create a token; `worker init --non-interactive` uses it automatically only when GitHub sign-in is not an option (`--no-relay`, or a relay that does not offer it or cannot be reached); otherwise it saves no token and returns a `github_authorize` next step, whatever the tracker, preceded by a `sign-in` step if you are not signed in to DevIntern yet. `worker init` offers GitHub sign-in first. Setup checks that the token can reach the repository and never saves one that GitHub rejects. CI status access is checked separately by `worker doctor` when auto-merge or automatic CI fixes need it.

The saved token is a copy for DevIntern alone. It does not change when `gh` re-authenticates or when you sign in to a different GitHub account. To update it, replace `GITHUB_TOKEN` in the workspace `.env` (`~/.devintern/.env`) or the repo's env file under `~/.devintern/env/`, or re-run setup with a fresh token in an env file passed with `--env-file`.

| What you want                                                                     | Need                                                                  |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Implement tickets and open PRs                                                    | GitHub sign-in or `GITHUB_TOKEN`                                      |
| GitHub Issues as the task tracker (`TASK_TRACKER=github`)                         | GitHub sign-in or `GITHUB_TOKEN` (a customer-owned App cannot substitute) |
| Worker review polling and replies                                                 | GitHub sign-in or `GITHUB_TOKEN`                                      |
| `@devintern-ai` on any PR                                                         | GitHub sign-in or `GITHUB_TOKEN`, plus the relay                      |
| Air-gapped mentions, `devintern webhook serve`, or custom `slug[bot]` attribution | Customer-owned GitHub App (below)                                     |

**Token permissions.** Use either kind of personal access token:

| Token                      | Create it at                                                                                  | Grant                                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fine-grained (recommended) | [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new) | **Repository access:** only the repositories the worker uses. **Repository permissions:** Contents, Pull requests, and Issues set to Read and write; Metadata Read (added automatically) |
| Classic                    | [github.com/settings/tokens/new?scopes=repo](https://github.com/settings/tokens/new?scopes=repo&description=devintern) | The `repo` scope                                                                                                                                       |

Issues lets the worker read, label, and comment on issues when GitHub Issues is your tracker (`TASK_TRACKER=github`). Add Commit statuses set to Read when `[workspace].auto_merge = true` (auto-merge reads every PR's CI checks, including PRs that only touch safe paths) or `ci_failure_fix = true`, and Actions set to Read too when `ci_failure_fix = true`. Without Commit statuses Read on a private repository, auto-merge never merges and CI fixes never start. Fine-grained tokens can't be granted Checks and don't need it; status comments then report check runs by count instead of by name, while a GitHub App or a classic token can read their names. `devintern worker doctor` reports a missing permission in its **CI status access** row, and the worker warns at startup. A fine-grained token for an organization's repositories may need approval by an organization owner before it works; set **Resource owner** to that organization.

> `Contents` must be **Read and write**. With read-only Contents, task fetching and PR reads work but `git push` fails with `403`. For `https://github.com` remotes, clones, fetches, and pushes use `GITHUB_TOKEN` when git has no credential helper of its own; the token is passed to git in memory, never written to `.git/config` or a remote URL. A configured helper (for example `gh auth setup-git` or a keychain) is used instead, and `gh` itself serves an exported `GITHUB_TOKEN` ahead of its keyring login. SSH remotes use your SSH keys. The worker test-pushes each GitHub HTTPS remote at startup and warns if the push is rejected.

**Bot aliases.** Relay-backed workspaces recognize `@devintern-ai` automatically. To treat other bot logins as mentions too, set `GITHUB_BOT_ALIASES` to a comma-separated list (with or without the `[bot]` suffix).

### Advanced: customer-owned GitHub App

Use your own GitHub App only when you can't use the relay (for example, an air-gapped installation) or when you run `devintern webhook serve` against your own endpoint. It provides the bot identity for `@mention` matching and custom `slug[bot]` attribution.

```bash
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=/secure/path/to/your-app.private-key.pem
# or, for CI: GITHUB_APP_PRIVATE_KEY_BASE64=$(base64 -w 0 your-app.private-key.pem)
```

You need both the ID and a private key. An ID on its own does nothing. Create the App under **Settings → Developer settings → GitHub Apps** with repository permissions **Contents**, **Pull requests**, and **Issues** set to Read and write, plus **Commit statuses** and **Checks** set to Read if auto-merge or automatic CI fixes are on, and **Actions** set to Read for CI fixes (Write also lets the worker [re-run failed jobs](./pr-follow-up.md#ci-failures-on-the-agents-prs)). Generate a private key and install the App on your repositories. The webhook server needs more permissions; see [GitHub Webhooks and PR Automation](./github-integration.md#update-app-permissions).

When both a token and an App are configured, relay workspaces use only `GITHUB_TOKEN`, no-relay workspaces and `devintern webhook serve` prefer the App, and the CLI prefers `GITHUB_TOKEN` when it creates PRs.

### Bitbucket

```bash
BITBUCKET_TOKEN=your-bitbucket-token
```

Needs the `Repositories: Write` permission. Create it at [bitbucket.org/account/settings/app-passwords](https://bitbucket.org/account/settings/app-passwords/).

## Commit identity

DevIntern commits with whatever identity git already has on the host (`git config user.name` / `user.email`, or `GIT_AUTHOR_*` / `GIT_COMMITTER_*` in the environment) and never changes it. On a fresh machine with no git identity, it does not write any git config. Each commit uses the first identity found here:

| Source                                    | Identity                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| `git_author_name` + `git_author_email`    | The values you set (below)                                                     |
| `GITHUB_TOKEN` or GitHub sign-in          | That GitHub user: display name (or login) and `<id>+<login>@users.noreply.github.com` |
| GitLab code-host token                    | The token's GitLab user and its commit email                                   |
| Nothing set                               | `DevIntern <devintern@users.noreply.github.com>`, with a warning in the log    |

To pick the identity yourself, set both keys in `workspace.toml`. A `[[repos]]` entry can override the `[workspace]` values:

```toml
[workspace]
git_author_name = "Acme DevIntern"
git_author_email = "devintern@acme.example"
```

For runs outside a workspace, set `DEVINTERN_GIT_AUTHOR_NAME` and `DEVINTERN_GIT_AUTHOR_EMAIL` in `.env`. The customer-owned GitHub App mode commits as `slug[bot]` instead. `devintern worker doctor` shows the identity in its **Git commit identity** row.

## Confidential tasks

Mark a ticket confidential when its title or description must not be published, for example a security fix in a public repository. Either signal is enough (both are case-insensitive):

| Signal                                         | Default                        | Change it with            |
| ---------------------------------------------- | ------------------------------ | ------------------------- |
| A tracker label (`labels:` in a markdown task) | `confidential`                 | `CONFIDENTIAL_LABELS`     |
| A tag anywhere in the title                    | `[Confidential]`, `[Security]` | `CONFIDENTIAL_TITLE_TAGS` |

Both settings take a comma-separated list that replaces the default; an empty value turns that signal off. Set them in the workspace `.env`, or in a repo's or team's `env_file` or inline env for just those tasks. A value set only in the worker's shell is not seen by `devintern worker add`, so an ad-hoc task's key could still include the title.

For a confidential task:

- Commit messages are `feat: implement <key>`, including fix rounds. Messages of unpushed commits the agent made itself are rewritten to match.
- The PR is titled `[<key>] Confidential change`, its body names only the key, and no run artifacts are attached.
- An ad-hoc task with a tagged title gets a neutral key (`local-task`, `local-task-2`), so its branch name does not repeat the title.
- A run that fails or is handed back does not push its branch unless the code host confirms the repository is private. The work stays on the local branch in a kept worktree, the run's outcome says it was not pushed, and a re-run on the same machine resumes it. If visibility cannot be checked (missing token or permission), nothing is pushed.

Limits:

- **Code is not redacted.** File names, code, comments, and tests in the diff can still reveal the issue, so review them before merging. A successful run pushes its branch and opens a PR even on a public repository.
- Ticket keys are published as they are. In a markdown task file, set a neutral `key:`; otherwise the file name becomes the key and branch name.
- Mark the task before its first run. Already pushed commits and branches are not rewritten, and an ad-hoc task keeps the key it was created with.
- The agent is told not to push or open a PR itself, but this is an instruction, not an enforced block.
- Ticket comments and the local dashboard's run pages still show the full details; its **Pull requests** list and `devintern worker prs` show `Confidential change` as the title. If your tracker is public (such as issues on a public repository), the ticket itself is not hidden.
- Later PR review replies are written from the PR discussion and the code, and are not filtered.

## Agent harness

`AGENT_HARNESS` selects the AI agent CLI. The default is `claude-code`. A comma-separated list such as `claude-code,codex` makes the worker switch to the next agent when one hits a usage limit. For models, effort, CLI paths, and per-harness notes, see [Agent Harness](./agent-harness.md).

## Sandboxing the agent

Agents run with their permission prompts turned off, so by default they can do anything your user account can. Set `AGENT_SANDBOX=auto` (or pass `--sandbox <provider>`) to run every agent inside an OS-level sandbox. Run `devintern sandbox` to see which providers are installed. See [Sandboxing the Agent](./sandboxing.md).

### What the sandbox allows

The agent can write to the working directory, the task output directory, the temp directory, browser caches, and its own state directories. Everything else is read-only, and network access is open by default. See [What the sandbox allows](./sandboxing.md#what-the-sandbox-allows) for the full list and the variables that change it.

## CLI updates

A globally installed `devintern` checks npm for a newer version at most once a day.

| Mode                                       | Behavior                                                 |
| ------------------------------------------ | -------------------------------------------------------- |
| Interactive terminal                       | Asks `Update? (Y/n)`, installs, and re-runs your command |
| Non-interactive (CI, workers, scripts)     | Doesn't install. Prints a one-line notice                |
| Opt out                                    | `DEVINTERN_NO_UPDATE=1` or `--no-update`                 |
| Always auto-install (even non-interactive) | `DEVINTERN_AUTO_UPDATE=1`                                |

Only global npm or bun installs are updated. To upgrade now, run `bun install -g @getdevintern/code@latest` (or `npm install -g ...`). To force a fresh check, delete `~/.devintern/update-check.json`.

## Troubleshooting

Run `devintern doctor` first: it checks the runtime, agent CLI, tracker credentials, sign-in, and license, and gives a fix for each failure ([details](./advanced-settings.md#readiness-check)).

- **"Missing required environment variables"**: make sure `~/.devintern/env/<repo>.env` exists (run `devintern init` in the repository) and the variable names are spelled exactly right (they are case-sensitive).
- **"Not in a git repository"**: run `git init`, or pass `--no-git`.
- **`<Harness> CLI not found`**: install the agent CLI and put it on your `PATH`, or set `AGENT_CLI_PATH` / `--agent-path`.
- **"Unknown agent harness"**: check how `AGENT_HARNESS` is spelled (kebab-case, for example `claude-code`, `deepseek`, `reasonix`). The error message lists every valid name.
- **"GitHub rejected GITHUB_TOKEN (HTTP 401)"**: the token is mistyped, expired, or revoked. Create a new one (see [GitHub authentication](#github-authentication)) and replace `GITHUB_TOKEN`. In the setup wizard, **edit values** asks for a new token instead of offering to keep the rejected one.
- **"GITHUB_TOKEN has no access to `owner/repo`"**: the token works but can't see that repository. Check `GITHUB_REPO`, then add the repository under the fine-grained token's **Repository access** (or use a classic token with the `repo` scope). An organization may need to approve the token first.
- **Push fails with `403`**: your token needs `Contents: Read and write` (see [GitHub authentication](#github-authentication)).

If something looks like a DevIntern bug rather than a configuration problem, file it with `devintern report` ([Reporting bugs](./reporting-bugs.md)).
