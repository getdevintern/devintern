---
title: "Worker Setup Without a Terminal"
sidebarLabel: "Worker Headless Setup"
description: "Use when setting up the worker non-interactively with flags (coding agents, scripts, SSH) or signing in to the Worker Pilot on a host without a terminal."
section: "Automation"
order: 2.1
dateModified: 2026-12-26
---

# Worker Setup Without a Terminal

Coding agents, provisioning scripts, and SSH sessions can set up the [worker](./worker.md) with flags instead of the `devintern worker init` prompts. To run it as a background service afterwards, see [Running the Worker as a Service](./worker-service.md).

## Non-interactive setup

Coding agents, provisioning scripts, and SSH sessions without a terminal can set up the worker with flags instead of prompts:

```bash
export JIRA_BASE_URL=https://acme.atlassian.net JIRA_EMAIL=bot@acme.com JIRA_API_TOKEN=...
devintern worker init --non-interactive --tracker jira \
  --task-query 'project = APP AND labels = devintern' --repo-from-cwd --json
```

Without a tracker account, use [Markdown task files](./markdown-tasks.md): `devintern worker init --non-interactive --tracker markdown --repo-from-cwd`. The tasks folder is `./tasks` in the checkout unless you set `MARKDOWN_TASKS_DIR`, and is created if missing. The query is `status=todo` unless you pass `--task-query`. A relative path is saved as an absolute path, resolved from the current directory.

It writes `[defaults].tracker` and `task_query`, registers the current repository, and saves the tracker credentials to the workspace `.env`. A new workspace gets the same recommended worker settings as the interactive wizard (no CI repair, automatic conflict resolution, task pickup at any hour, no Sentry); an existing workspace keeps its own. `--customize` is for the wizard only. It then checks the credentials and runs the same checks as `worker doctor`: a dry run of the query (0 matches is a warning), repository access, license, agent harness, and sandbox. The text output lists agent CLI and sandbox problems first; the `--json` document is unchanged. It never prompts or opens a browser. With `--sign-in <method>` it starts the Worker Pilot sign-in when one is needed (see [Signing in without a terminal](#signing-in-without-a-terminal)); the `worker login --complete` that finishes it also pairs the relay. With `--start` it installs and starts the [background service](./worker-service.md) when the checks pass, the same as `worker service install`; when only signing in is left, it records that, and the `worker login` that finishes the sign-in (within 30 minutes) installs and starts it. Running `worker init` again without `--start`, or `worker service uninstall`, cancels that request. Without `--start` the service stays a next step.

The shortest headless setup is two commands with a person signing in between them:

```bash
devintern worker init --non-interactive --tracker jira --task-query '<query>' \
  --repo-from-cwd --sign-in github --start --json      # prints signIn.url and signIn.confirmationCode
# on the worker host; it waits while a person opens signIn.url and signs in
# (entering signIn.confirmationCode if the page asks for a code):
devintern worker login --complete --json   # signs in, pairs the relay, starts the worker
```

| Flag                | Default            | What it does                                                                                          |
| ------------------- | ------------------ | ----------------------------------------------------------------------------------------------------- |
| `--non-interactive` | off                | Use flags instead of prompts                                                                           |
| `--tracker <id>`    | existing tracker   | `jira`, `linear`, `github`, `gitlab`, `azure-devops`, `asana`, `trello`, `markdown`, or [`try`](./quick-start.md#try-it-on-this-repo-first-no-tracker-needed). Required for a new workspace |
| `--task-query <q>`  | existing query if the tracker stays the same, else open tickets labeled `devintern` | Ready-tasks query in the tracker's language. Without it, a new workspace gets the tracker's default (see the table below), and so does an existing one when `--tracker` names another tracker: its old query is replaced, with a warning. Required for `asana`, which has none |
| `--repo-from-cwd`   | off                | Register the Git repository in the current directory, using its `origin` remote (any host), the same way `worker add-repo` does: its `.devintern-code/.env` is imported and a routing rule is seeded from its default project. The clone's recorded remote default branch (`origin/HEAD`) is saved as `default_branch` (the base for task worktrees and task PRs); if the checkout is on another branch, the output says how to target it |
| `--env-file <path>` | none               | Read credentials from this file (must be mode `0600`) and save them to the workspace `.env`. The file is left in place, and the output says it can be deleted |
| `--remove-env-file` | off                | Delete the `--env-file` once its values are saved. Never deleted when the command fails |
| `--create-label`    | off                | Create the `devintern` label if the tracker lacks it (`github`, `gitlab`). Without it, a missing label is only a warning; setup never creates one on its own |
| `--yes`             | off                | Update an existing `workspace.toml`: only the tracker, query, and repository named by the flags change. Not needed to re-run with the same flags |
| `--sign-in <method>` | off               | If nobody is signed in, start the sign-in without waiting: `github`, `google`, `x`, or `email`. The output carries the address to open and a [confirmation code](#confirmation-code) |
| `--start`           | off                | Install and start the background service when the checks pass. When only signing in is left, the completing `worker login` does it. Cannot be combined with `--no-service` |
| `--no-relay`        | off                | Leave relay pairing out: no `connect` next step, and the completing `worker login` skips pairing |
| `--json`            | off                | Print one JSON document on stdout instead of text                                                     |

**Default query.** Without `--task-query`, the worker picks up open tickets with the `devintern` label (a tag in Azure DevOps), or `status=todo` task files for Markdown. The `--json` output's `taskQuery` shows the query that was saved.

| Tracker                 | Default query                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `github`, `gitlab`      | `is:open label:devintern`                                                                         |
| `jira`                  | `labels = devintern AND statusCategory != Done ORDER BY created ASC`                              |
| `linear`                | `{"labels":{"name":{"eqIgnoreCase":"devintern"}},"state":{"type":{"nin":["completed","canceled"]}}}` |
| `azure-devops`          | Work items in the project tagged `devintern` that are not Closed, Done, or Removed               |
| `trello`                | `label:devintern is:open`                                                                         |
| `markdown`              | `status=todo`                                                                                     |
| `asana`                 | none: pass `--task-query`                                                                         |

With the default query on GitHub or GitLab, setup checks for the label and warns if it is missing (`label` check); pass `--create-label` to create it. Jira and Azure DevOps create the label or tag the first time you add it to a ticket. In Linear and Trello, create the `devintern` label yourself.

On GitHub and GitLab, setup also checks every `label:` term in your `--task-query` after the dry run (`-label:` exclusions are ignored). A label the repository lacks, usually a typo, gives a `query-labels` warning and a `fix-query` next step. Setup still succeeds, because you can create the label later.

**Linear** needs no variable here: without `LINEAR_API_KEY`, setup is saved and the `linear_authorize` next step [connects it with OAuth](./linear-integration.md#connect-with-oauth-recommended) after sign-in. With `--no-relay`, or when the relay's Linear sign-in is unavailable, `LINEAR_API_KEY` is required unless a Linear credential is already saved.

**Jira Cloud** needs no token here either: without `JIRA_API_TOKEN` and `JIRA_EMAIL` (and with a `*.atlassian.net` or no `JIRA_BASE_URL`), setup is saved and the `jira_authorize` next step [connects it with OAuth](./jira-integration.md#connect-with-oauth-jira-cloud) after sign-in. `--no-relay` or a relay without Jira sign-in requires `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` unless a Jira credential is already saved.

**Credentials.** Set the tracker's variables (for example `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`; see the tracker's integration page) and `GITHUB_TOKEN` in the environment, or put them in a file and pass `--env-file` (`KEY=value` lines; quotes and a leading `export` are allowed). Secrets are never accepted as flags. If the file is readable by others, the command refuses it; fix it with `chmod 600 <file>`. When something is missing, the error lists every missing flag and variable. If the worker opens pull requests on GitHub without a credential and [GitHub sign-in](./configuration.md#sign-in-with-github-recommended) is available, setup is saved and returns a `github_authorize` next step with the command to run (exit code 2); access to a private HTTPS repository is checked once you have signed in. Without sign-in, it returns a `fix-credentials` next step with the `--env-file` command instead (exit code 2). The [GitHub CLI](https://cli.github.com) is the last option: GitHub sign-in comes first, also when you are not signed in to DevIntern yet (a `sign-in` next step then precedes `github_authorize`, even with a paid `LICENSE_KEY`). Only when GitHub sign-in is not an option (`--no-relay`, or a relay that does not offer it or cannot be reached), this command uses `gh auth token` automatically after validating it with the same repository-access probe as a pasted token; `--json` reports where a saved token came from as `tokenSource` (`env` for the process environment, `env-file` for `--env-file`, a registered repo's `env_file`, or an already-saved workspace `.env` token, or `gh`), and omits the field when no token was saved. A token the probe rejects is not saved: for the GitHub tracker setup fails with the `fix-credentials` next step, while for another tracker setup warns, continues, and returns the same next step when the worker opens pull requests — unless the repository check needs the token, such as a private HTTPS GitHub remote, which fails and restores the files. The saved token is a copy and does not refresh when `gh` re-authenticates; update it in the workspace `.env` or re-run with `--env-file`.

**Agent login.** For Claude Code on an unattended worker, set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) in the workspace `.env` instead of relying on the interactive login, which expires on a fixed date. See [Credentials for unattended workers](./agent-harness.md#credentials-for-unattended-workers).

**Output.** The checks have the same verdicts as `worker doctor`:

| `result`          | Exit code | Meaning                                                                                       |
| ----------------- | --------- | --------------------------------------------------------------------------------------------- |
| `success`         | 0         | Every check passed or warned. The worker can start                                            |
| `unchanged`       | 0         | The workspace already had exactly this setup and every check passed; nothing was written     |
| `action_required` | 2         | The configuration is saved and nothing is broken; a step for you is left: sign in to start the Worker Pilot, sign the agent CLI in, or connect Jira, Linear, or GitHub. Follow `nextSteps`, then run `worker doctor` |
| `failure`         | 1         | A check failed, or the input was invalid. `error` or the failed check says why, and `code` names it. `persisted` says whether the configuration was kept |

A signed-in account whose selected repositories are all public needs no license ([Free for public repositories](./worker.md#free-for-public-repositories)). A signed-in account with no covered repository (for example a Pilot already used and only private repositories), or a `LICENSE_KEY` that does not validate, is a `failure`. With `--json`, stdout holds only this document. `version` changes only when the shape breaks; new `result` and `status` values can be added, so treat any value you do not know as not ready:

```json
{
  "schema": "devintern.worker-init",
  "version": 1,
  "result": "action_required",
  "workspaceDir": "/home/me/.devintern",
  "tracker": "jira",
  "taskQuery": "project = APP AND labels = devintern",
  "repo": { "name": "app", "remote": "git@github.com:acme/app.git", "added": true },
  "filesWritten": ["/home/me/.devintern/.env", "/home/me/.devintern/workspace.toml"],
  "checks": [{ "name": "tracker-auth", "label": "Tracker credential probe", "status": "pass", "message": "JIRA accepted JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN" }],
  "changed": true,
  "persisted": true,
  "warnings": ["/home/me/devintern.env still holds the credentials; they are saved in /home/me/.devintern/.env now. ..."],
  "nextSteps": [{ "id": "complete-sign-in", "message": "A person opens the sign-in url ... (if the page asks for a code, it is BCDF-GHJK) ...", "command": "devintern worker login --complete", "url": "https://..." }],
  "signIn": { "url": "https://...supabase.co/auth/v1/authorize?provider=github&...", "confirmationCode": "BCDF-GHJK", "method": "github", "expiresAt": "2026-11-26T12:30:00.000Z", "complete": "devintern worker login --complete" }
}
```

Each check `status` is `pass`, `warn`, `action`, `fail`, or `skipped`, and checks that are not `pass` carry a `hint`. If the command stops before the checks (bad input, or another `worker init` is changing the same workspace), `error` explains why and `checks` is empty. When the tracker credentials, the query, or repository access fails, the files the command wrote are restored (`persisted: false`), so a rejected query or token never stays in the workspace: fix it and run the same command again. When only the host is missing something (the agent CLI, the sandbox, a license) or only signing in is left, the configuration is kept, so after the fix you only run `worker doctor`. `signIn` is present only when `--sign-in` started a sign-in. With `--start`, `start.result` is `installed` (`service` holds the [`worker service install --json`](./worker-service.md) document; check its `result` for `running`), `after_sign_in` (the completing `worker login` installs it), `not_ready` (a check failed; nothing was installed), or `failed` (a `service` check fails and `code` is `service_start_failed`).

Every `nextSteps` entry has `id`, `message`, and `command`, plus `url` when a person has to open a page. Each `command` runs as written without a terminal: sign-in and relay commands use `--no-wait --json`, and the background service comes before the foreground worker, which is named only in the message. On a host without a background service, `run-foreground` (`devintern worker`) replaces `service`; it blocks its terminal, so run it in `tmux` or `screen`. The text output (without `--json`) of `worker init`, `worker doctor`, and `worker service` lists the same steps in the form you type in a terminal, without `--no-wait` or `--json`: for example `devintern worker login`, which asks how to sign in and opens your browser. Run the steps in order:

| `id`                                                    | What it is                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sign-in`, `complete-sign-in`                           | Start the Worker Pilot sign-in, or finish one `--sign-in` started (`url` is the page to open)      |
| `install-agent`                                         | Install the agent CLI: npm when it is on `PATH`, otherwise a standalone installer or `bun install -g` |
| `sign-in-agent`                                         | The agent CLI is signed out: sign it in as the user the worker runs as (or set `CLAUDE_CODE_OAUTH_TOKEN` in the workspace `.env`), then run `command` to check again |
| `linear_authorize` | Connect Linear: it prints an address for a workspace admin and the `--status` command that finishes. Needs sign-in first |
| `jira_authorize` | Connect Jira Cloud: it prints an address to approve (actions appear as the approving Atlassian account) and the `--status` command that finishes. Needs sign-in first |
| `sentry_authorize` | Connect Sentry for a monitor without a working credential: on sentry.io it prints an address to open and the `--status` command that finishes (needs sign-in first); for a self-hosted Sentry, set `SENTRY_AUTH_TOKEN` in the environment before running it |
| `datadog_connect` | Store an access token for a Datadog monitor that has none, or whose token Datadog rejects: set `DATADOG_ACCESS_TOKEN` in the environment before running it |
| `fix-credentials`, `fix-query`, `fix-repo-access`, `fix-…` | The fix for a failed check: a corrected re-run of this command, or the page to change token access. `worker doctor` also lists `fix-query` when no ready-tasks query is set |
| `update`, `retry`                                       | Re-run with `--yes` to change an existing workspace, or re-run after the fixes above               |
| `add-repo`, `service` or `run-foreground`, `connect`    | Register a repository, install the background service or run the worker in the foreground (left out once `--start` installed the service or deferred it to the sign-in), pair the relay (only when you are signed in already and not paired) |
| `try-first-task`                                        | Optional: queue a small docs-only sample task with `devintern worker add` and watch its run. Listed once a repository is registered, no sign-in is pending, and nothing matches the query; nothing is created for you |
| `add-automation`                                        | Optional, last: an [automation pack](./automation-packs.md) that fits the repository registered with `--repo-from-cwd`, with the reason and schedule in `message`. Listed up to three times, once `result` is `success` or `unchanged`; setup never installs one. To find them, setup may ask GitHub or GitLab about recent CI runs and reviews, for at most 10 seconds |

`code` values when the command stops early: `invalid_arguments`, `unsupported_tracker`, `env_file_unreadable`, `missing_input` (with a `missing` list), `invalid_query` (for example Jira JQL given to the `github` tracker), `not_a_repository`, `workspace_exists`, `workspace_invalid`, `workspace_busy`, and `write_failed`. After a failed check it is the first failure: `credentials_rejected`, `query_rejected`, `repo_access_denied`, `agent_missing`, `not_entitled`, `service_start_failed`, or `check_failed`.

### Signing in without a terminal

The Worker Pilot belongs to your DevIntern account, so the worker host needs a sign-in even when nobody sits at it. Start it with `--no-wait`, open the printed address in any browser (on your laptop or phone), sign in, and finish on the worker host. If the page asks for a code, enter the [confirmation code](#confirmation-code):

```bash
devintern worker login github --no-wait          # or google, x, email; add --json for a document
devintern worker login --complete                # waits until you have signed in in the browser
```

After you sign in, the browser lands on a devintern.com page that says you're signed in, and `--complete` picks the sign-in up from there. It waits up to 10 minutes; run it again to keep waiting. The sign-in finishes only on the host that started it, and it expires after 30 minutes. If the worker host cannot reach devintern.com, pass the address the browser landed on instead: `devintern worker login --complete '<address>'`. `worker init --non-interactive --sign-in <method>` runs the first step for you. Running the first step again while a sign-in for the same method is waiting (with more than 5 minutes left) prints the same address and code again (`"reused": true`), so an address you already shared keeps working. With `--json`, `worker login` prints `{"result": "pending", "url", "confirmationCode", "method", "expiresAt", "complete"}`, `{"result": "signed_in", "user"}`, or `{"result": "failure", "error"}`.

#### Confirmation code

Every sign-in from the CLI (`login`, `worker login`, `worker init`, and `devpm login`) prints a code such as `BCDF-GHJK` with the sign-in address. If the page asks for a code, enter that one. The browser can be on another device.

Enter only a code from a sign-in you just started yourself. Never enter a code someone sent you, and never share yours.

If your CLI prints no code, update it and sign in again: `bun install -g @getdevintern/code@latest` for `devintern`, `bun install -g @getdevintern/pm@latest` for `devpm`.

Once signed in, `worker login` pairs the workspace with the [relay](./relay.md), the same as `devintern worker connect --no-wait`: it never waits for the GitHub App approval. A `--no-wait` login while a session already exists pairs with that session too. When a `worker init --non-interactive --start` was waiting for the sign-in, the completed login then installs and starts the background service, the same as `worker service install`. Pass `--no-relay` to skip pairing. The JSON document gains `relay` (the `worker connect --json` document, or `{"result": "skipped", "code": "no_relay" | "no_relay_sources"}`), `service` (the `worker service install --json` document, when the service was started), and `nextSteps` (for example the GitHub App address to approve, then `devintern worker connect github --status --json`). The sign-in result does not depend on them: a relay or service problem still exits 0 with `result: "signed_in"`.


To start a configured workspace by hand, see [Worker Daemon](./worker.md#starting-the-worker).
