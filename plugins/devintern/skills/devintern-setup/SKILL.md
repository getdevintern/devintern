---
name: devintern-setup
description: Install DevIntern Code, set up a self-hosted worker, or connect source control and task tracker accounts, including when the user wants a coding agent to work tracker tickets unattended, work through a backlog or recurring chores, serve many repositories or a team from one worker (a self-hosted software factory), or keep code and keys on their own machines. Use for first-time setup, credentials, GitHub App or relay authorization, browser-assisted integration setup, and worker readiness checks; ongoing workspace policies and recurring schedules belong to devintern-workspace, and task dispatch and DevIntern PM setup are separate workflows.
---

# Set up DevIntern

Recommend a workspace worker as the standard DevIntern Code setup, including for a single repository: it acquires tasks, follows up on PRs, runs schedules, and keeps configuration in one place. Pair it with the hosted relay. Honor an explicit request for a one-off interactive CLI run (`devintern init`, then `devintern <TASK>`); that needs no service, sign-in, or worker entitlement. A successful standalone task does not complete a requested worker setup.

References: the [quick start](https://devintern.com/docs/code/quick-start), [worker guide](https://devintern.com/docs/code/worker), and [configuration guide](https://devintern.com/docs/code/configuration). In a source checkout they are under `docs/code/`. Do not assume a source checkout or other DevIntern skills are present. Check `--help` of the installed CLI before using any flag below; if a flag is missing, the CLI is older than this skill: follow [Older CLIs](references/legacy-cli.md).

Read [Integrations](references/integrations.md) when configuring source control, tracker credentials, provider authorization, or relay connections. Code-host access, tracker access, DevIntern sign-in, and agent authentication are four separate checks.

## Ground rules

- **No prompts.** Run every command with `--non-interactive`, `--json`, or `--no-wait` as given below. Never pipe guessed answers into `devintern worker init` (without `--non-interactive`) or `devintern init`, never drive them through a pseudo-terminal, and never run a command that waits for a browser: bare `devintern worker login <method>`, bare `devintern worker connect`, or foreground `devintern worker`.
- **Secrets stay out of chat and flags.** Credentials go in an owner-only env file the user writes on the worker host; report only presence and validation results. Never print `.env`, session, or relay files. The one exception is the sign-in callback address in step 4.
- **Reuse and preserve.** Keep working configuration, authentication, repository and team names, delivery choices, and file permissions. The default workspace is `~/.devintern/workspace.toml`; honor `DEVINTERN_WORKSPACE_DIR` and pass `--workspace <path>` for a nondefault one.
- **Read JSON, not prose.** Each `--json` command prints one document on stdout. Treat an unknown `result` value as not ready. Every failure has a `code`; branch on it, not on `error` text. Each `nextSteps[]` entry is `{id, message, command, url?}`, and `command` runs without a terminal once its placeholders are filled: `<path>` is the env file from step 2, `'<query>'` the query from step 0.3, and `'<address>'` the address from step 4.3. Never run a command that still contains `<…>`. The `sign-in` command always names `github`: swap in the method from step 0.5 (step 4.1). A command with `--yes` needs the user's confirmation first when the workspace existed before this session (see Re-runs). When `url` is set, a person opens it in a browser.
- **Trial runs need consent.** A task run edits files, moves tickets, posts comments, and opens PRs. Do not run `devintern --query` as a connection test.

## Runbook

### 0. Ask the user

Ask once, up front, and record the answers:

1. The worker host (this machine, or which server) and the repository (`owner/repo`).
2. The coding agent CLI: Claude Code (default), Codex, OpenCode, Cursor, or another [harness](https://devintern.com/docs/code/agent-harness).
3. The tracker, and whether open tickets labeled `devintern` is the right ready-tasks query (the default when `--task-query` is omitted in a new workspace or when `--tracker` changes; the same tracker keeps its saved query; `markdown` defaults to `status=todo`, and `asana` needs one). A custom query is in the tracker's language, kept narrow; init rejects JQL such as `labels = x` for GitHub with `code` `invalid_query`. On GitHub or GitLab, ask whether to create a missing `devintern` label (`--create-label`); never pass it without a yes. A user with no tracker, or who wants to see a run first, can choose `--tracker try` ([Try it on this repo first](https://devintern.com/docs/code/quick-start#try-it-on-this-repo-first-no-tracker-needed)): it needs no tracker account or query. Its tasks all match the worker's query, so omit `--start` until they have decided about `run-first-task`.
4. The branch PRs should target. The default is the repository's default branch.
5. How they sign in on devintern.com: `github`, `google`, `x`, or `email`. Never invent or guess an email address; the user types it on the sign-in page. Skip when they have a paid `LICENSE_KEY` and want no relay.
6. Whether to install the background service now. It starts picking up matching tickets right away.

### 1. Prerequisites on the worker host

1. Check `bun --version`, `git --version`, `command -v devintern`, and the agent CLI (`command -v claude`, `codex`, …).
2. Missing Bun or DevIntern: don't install it yourself. Send the user to the [install instructions](https://devintern.com/docs/code/quick-start#1-install) (or [manual install](https://devintern.com/docs/code/quick-start#install-manually) when the script can't be used) and wait until they confirm. Then check `devintern --version` again. In a non-interactive shell, run `export PATH="$HOME/.bun/bin:$PATH"` first, because the installer only edits shell profiles.
3. Missing agent CLI: send the user to that agent's own install instructions (for Claude Code, [Set up Claude Code](https://code.claude.com/docs/en/setup)). The `install-agent` next step from step 3 or 5 names the agent; pass its `command` to the user rather than running it. Finding the executable does not prove it is signed in: init and doctor check that, and report a signed-out agent as a `sign-in-agent` next step. Hand-off: ask the user to run the agent once on the worker host and sign in (for Claude Code, `claude` then `/login`), because you cannot do it for them. For an unattended worker on Claude Code, recommend `claude setup-token` instead: the user runs it, then writes `CLAUDE_CODE_OAUTH_TOKEN=<token>` into the workspace `.env` themselves (the interactive login ends on a fixed date). Never print or echo the token.

### 2. Checkout and credentials

1. Ask the user to write the credentials on the worker host, outside any repository, and tell you only the path:

   ```bash
   umask 077
   cat > ~/devintern.env <<'EOF'
   GITHUB_TOKEN=<token>
   AGENT_HARNESS=claude-code
   EOF
   ```

   Add the tracker's variables (for example `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`; see [Integrations](references/integrations.md)). For Jira Cloud (`*.atlassian.net`), recommend OAuth and add none of the three, or only `JIRA_BASE_URL` to name the site: step 3 then returns a `jira_authorize` next step (step 6.4). If it instead reports `JIRA_API_TOKEN` as missing, the relay has no Jira sign-in yet: add the three variables. Jira Data Center and Server are not supported. `--no-relay` cannot connect OAuth, so setup requires them unless a connection already exists. For Linear, recommend OAuth and add none: step 3 then returns a `linear_authorize` next step (step 6.3). If it instead reports `LINEAR_API_KEY` as missing, the relay has no Linear sign-in yet: add the key. Add `LINEAR_API_KEY` only when no workspace admin can approve, the user prefers a key, or the user chose polling only (`--no-relay` cannot connect OAuth, so setup requires the key unless a connection already exists). `AGENT_HARNESS` is `claude-code`, `codex`, `opencode`, `cursor`, or another harness id; there is no flag for it. For GitHub, suggest a fine-grained token limited to the repository with Contents, Pull requests, and Issues set to Read and write and Metadata Read (created at `https://github.com/settings/personal-access-tokens/new`), or a classic token with the `repo` scope. The file must be mode `0600`.

   When the GitHub CLI is installed and signed in (`gh auth status` succeeds), you can omit `GITHUB_TOKEN` from the env file. If the relay offers GitHub sign-in and `--no-relay` is not set, `worker init --non-interactive` saves no `gh` token and returns a `github_authorize` next step (after a `sign-in` step when the user is not signed in to DevIntern yet); otherwise it reuses `gh auth token`, probes it, and saves a copy in the workspace `.env`, and `--json` reports `tokenSource: "gh"`. A rejected token is not saved and setup fails with the `fix-credentials` next step. The saved copy does not refresh when `gh` re-authenticates; update `GITHUB_TOKEN` in the workspace `.env` (`~/.devintern/.env`) or re-run setup with `--env-file`.
2. Get a checkout of the repository on the worker host if none exists. The worker keeps its own clone, so a shallow clone is enough; the checkout identifies the repository through its `origin` remote. For a private HTTPS repository, use the token without writing it to disk or the remote URL:

   ```bash
   set -a; . ~/devintern.env; set +a
   git -c credential.helper='!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f' \
     clone --depth 1 https://github.com/<owner>/<repo>.git
   ```

   After setup, the worker uses `GITHUB_TOKEN` for `https://github.com` remotes when git has no credential helper of its own. An SSH remote needs a key the background service can use without a terminal (no passphrase prompt, no desktop agent).

### 3. Configure the workspace

Inside the checkout:

```bash
devintern worker init --non-interactive --tracker <id> [--task-query '<query>'] [--create-label] \
  --repo-from-cwd --env-file ~/devintern.env --remove-env-file --sign-in <method> [--start] --json
```

Pass `--start` only with the user's go-ahead to start the worker (step 0.6): it installs and starts the background service when every check passes, or, when only sign-in is left, the `worker login --complete` of step 4 does it. Without the go-ahead, leave it out and install in step 5. Add `--no-relay` when the user chose polling only.

Stdout is `schema` `devintern.worker-init`, `version` 1. Read:

| Field | Meaning |
| --- | --- |
| `result` | `success` (exit 0, ready), `unchanged` (exit 0, the workspace already had exactly this setup), `action_required` (exit 2, saved and nothing broken; only sign-in, the agent sign-in, and/or connecting GitHub, Linear or Jira is left), `failure` (exit 1). `action_required` is not a broken setup |
| `code` | Set on every failure, for example `missing_input`, `env_file_unreadable`, `invalid_query`, `workspace_exists`, `credentials_rejected`, `query_rejected`, `repo_access_denied`, `agent_missing` |
| `error` | Input problem; with `missing_input`, `missing[]` names every missing flag and variable |
| `checks[]` | `name`, `label`, `status` (`pass`, `warn`, `action`, `fail`, `skipped`), `message`, `hint`. A `query` warn with 0 matches is fine when nothing is labelled yet. A `label` warn means the `devintern` label is missing (fix: `--create-label` with the user's yes). A `query-labels` warn means a label `--task-query` names does not exist, often a typo: ask the user to correct the query or create the label |
| `signIn` | `url`, `confirmationCode`, `method`, `expiresAt`, `complete`, `reused`; present when `--sign-in` started a sign-in (step 4) |
| `start` | With `--start`: `result` `installed` (read `service.result`, as in step 5.3), `after_sign_in` (step 4 starts it), `not_ready` (a check failed; nothing installed), or `failed` (`code` `service_start_failed`) |
| `repo` | `name`, `remote`, `added`, `defaultBranch`, `branch` |
| `trial` | With `--tracker try`: `tasksDir`, `source` (`agent`, `fallback`, or `existing`), `tasks[]` (`key`, `title`, `path`, and for new tasks `summary` and `files`). Show the user the titles and why each task matters |
| `warnings[]` | Not failures; relay each one to the user |
| `nextSteps[]` | `{id, message, command, url?}`; run `command` as given (table below) |

| Next-step id | Where | What it is |
| --- | --- | --- |
| `run-first-task` | init | Optional, with `--tracker try`: runs the first suggested task. It runs an agent, pushes a branch, and opens a PR, so ask the user first. `command` runs in the checkout without a terminal (under CI or a system service it also needs a license or an active Worker Pilot) |
| `complete-sign-in` | init | Finish the sign-in that `--sign-in` started (step 4) |
| `sign-in` | init, doctor | Start a sign-in with `worker login github --no-wait --json`; replace `github` with the method from step 0.5 before running it (step 4) |
| `install-agent` | init, doctor | The agent CLI is missing; the user installs it (step 1.3) and signs it in, then run the doctor command it names |
| `sign-in-agent` | init, doctor | The agent CLI is installed but signed out; the user signs it in as the worker's user (step 1.3), then run `command` to check again |
| `github_authorize` | init, doctor, connect | GitHub has no working credential and the relay offers GitHub sign-in, or the relay could not be checked (`code` `github_oauth_unknown`). Sign in to DevIntern first (step 4), then run `command`: `--no-wait --json` prints the url and the `--status` command (step 6.2); a `--status` command means an approval is already waiting or a pending sign-in can be finished (a `url` on it means the approval is still waiting) |
| `jira_authorize` | init, doctor | Jira Cloud is not connected, or must be authorized again. Sign in first (step 4), then run `command`: `--no-wait --json` prints the url and the `--status` command (step 6.4); a `--status` command with a `url` means an approval is already waiting |
| `jira_site` | connect | The Atlassian account authorized several sites; run the `command` of the site the user wants (step 6.4) |
| `linear_authorize` | init, doctor | Linear is not connected, or must be authorized again. Sign in first (step 4), then run `command`: `--no-wait --json` prints the url and the `--status` command (step 6.3); a `--status` command with a `url` means an approval is already waiting |
| `fix-credentials` | init, doctor | Tracker or code-host credentials were rejected; the user corrects the env file and you run `command` with `<path>` replaced by that file |
| `retry-credentials` | init, doctor | The Linear credential check did not finish (outage, rate limit, network or timeout); run `command` again later, and do not ask for a new authorization |
| `fix-query` | init, doctor | The tracker rejected the query, or it is in the wrong language; agree a new query with the user and run `command` with it in place of `<query>` |
| `fix-repo-access` | init, doctor | The token cannot reach or push to the repository; `message` names the permissions to grant, `url` the token settings |
| `fix-sandbox` | init, doctor | The sandbox is not set up; `devintern sandbox` shows how |
| `fix-entitlement` | init, doctor | No Worker Pilot or license applies, and no repository qualifies as public; tell the user, and never buy a license yourself |
| `add-repo` | init | No repository registered; run it inside the checkout |
| `retry` | init | Nothing was saved; re-run setup after the fixes above it |
| `update` | init | With `code` `workspace_exists`: the exact re-run with `--yes` |
| `service` | init, doctor | Install and start the background service (step 5) |
| `run-foreground` | init, doctor, `service install` | No background service can run on this host (no systemd user session, as in most containers, CI runners and WSL without systemd); it replaces `service`. Do not run it yourself (the foreground worker blocks and is the user's to start): give the user `command` (`devintern worker`) with the `message` (tmux or screen, or `sudo loginctl enable-linger $USER` where a systemd user session is the fix), and do not run `service install` |
| `check-worker` | doctor | This process cannot see the worker (sandbox or another PID namespace); run `command` on the host or ask the user, and do not install the service |
| `connect` | init | Optional relay pairing (step 6); only when already signed in and not paired |
| `try-first-task` | init, doctor | Optional, offered once ready while nothing matches the query: queues a small docs-only sample task with `worker add` so the user can watch a first run. It opens a PR, so ask the user before running it |
| `add-automation` | init | Optional, last, up to three: a bundled recurring automation that fits this repository; `message` has the reason and the schedule. It runs unattended and can open PRs, so show the user the choices and run `command` only for the ones they pick |

`service`, `run-foreground`, `check-worker` and `connect` are withheld while a check fails. Doctor gives `check-worker` in place of `service` when the `Worker` check warns, and `run-foreground` when the host has no service manager. `service` is left out once `--start` installed the service or deferred it to the sign-in, and `connect` while a sign-in is pending (completing it pairs the relay).

**Re-runs.** Rerunning with the same flags is safe: it returns `unchanged`, or `action_required` again while sign-in is pending. Once a run reports `envFileRemoved: true`, drop `--env-file` and `--remove-env-file` from every re-run: the values are in the workspace `.env` now, and naming the deleted file fails with `code` `env_file_unreadable`. Different flags on an existing workspace return `failure` with `code` `workspace_exists` and an `update` next step; confirm with the user before running it, because `--yes` updates the tracker, query, and repository entries (other settings are kept). The same applies to any next-step command containing `--yes` (`fix-credentials`, `fix-query`, `add-repo`) when the workspace existed before this session.

**Failures.** A rejected credential, query, or repository is never saved: init restores the files it wrote and says so in `warnings`. A host-only gap (agent CLI, sandbox, license) keeps the configuration, so fix it and confirm with `devintern worker doctor --json`. On `failure` the fix steps come first in `nextSteps` and `complete-sign-in` comes last: fix and re-run before handing over the sign-in url, because the re-run reuses the pending sign-in.

**Env file.** Init saves the values into the workspace `.env` (`~/.devintern/.env`). With `--remove-env-file` it deletes `~/devintern.env` afterwards (`envFileRemoved: true`); without it, a warning says the file can be deleted. It is never deleted after a failure. Re-runs after a removal leave both flags out (see Re-runs).

**PR target branch.** `--repo-from-cwd` records the remote's default branch as `default_branch`. When the checkout is on another branch, a warning names it and the `--pr-target-branch` fix. When PRs should target a branch other than the repository default, edit `~/.devintern/workspace.toml` and add `--pr-target-branch <branch>` to `[defaults].worker_task_args`, keeping `--create-pr`:

```toml
[defaults]
worker_task_args = "--create-pr --pr-target-branch develop"
```

**Status labels and states.** Map tracker statuses under `[trackers]` in `workspace.toml`, after reading the names that exist in the tracker; see the provider guide linked from [Integrations](references/integrations.md). Basic setup needs none.

### 4. Sign in (Worker Pilot)

The 14-day free Worker Pilot (no card required) belongs to the user's DevIntern account, so the worker host needs a sign-in even with no one at it. A paid `LICENSE_KEY` in the workspace `.env` replaces it, but relay pairing still needs a sign-in. After the Pilot, a signed-in account can still run public repositories without a license (`Free for public repositories`); private ones need a paid plan.

1. Use `signIn` from step 3, or run `devintern worker login <method> --no-wait --json` (`result` `pending` with `url`, `confirmationCode`, `expiresAt`, `complete`) with the method from step 0.5 (`github`, `google`, `x`, or `email`). A `sign-in` next step always says `github`; replace it with that method, because a different method starts a new sign-in and invalidates the link the user already has.
2. Hand-off: show the user `url`, `expiresAt`, and `confirmationCode`, and tell them to open `url` in any browser (laptop or phone) and sign in, entering the code only if the page asks and never giving it to anyone else. For email, `url` is a devintern.com page where they enter their address and then open the link it emails them. They need to send nothing back: the browser ends on a devintern.com page saying they're signed in.
3. Right away, run the `complete` command (`devintern worker login --complete --json`) on the worker host, in the background if your shell times out sooner. It waits up to 10 minutes for the user and then signs in. On `failure` with `code` `not-finished`, ask whether they finished and run it again. If the user pastes the address their browser landed on instead (it contains `code=`), run `devintern worker login --complete '<address>' --json` with it: it holds a single-use code that works only with the verifier stored owner-only on this host. Never ask for anything else (tokens, session files, `.env` values). An older CLI prints `complete` with `'<address>'`: then the browser ends on a `127.0.0.1` page that does not load, and the user must copy that page's address to you.
4. `result` `signed_in` (exit 0) finishes it. The same document reports what followed: `relay` is the step 6 pairing document (`pending` with an `authorize-github-app` next step, `connected`, or `skipped` for `--no-relay` or no GitHub/GitLab repository), and `service` is the step 5.3 install document when `worker init --start` was waiting for this sign-in. Run `nextSteps` in order; a relay or service problem does not change `signed_in`. The pending sign-in expires 30 minutes after it starts. Rerunning `--no-wait` (or init with `--sign-in`) with the same method while more than 5 minutes remain returns the same URL with `reused: true`, so the link the user has stays valid. On `failure` (expired, used, wrong host), start again from 4.1.

### 5. Check readiness and start the service

1. Run `devintern worker doctor --json` (`schema` `devintern.worker-doctor`). Same `checks[]` and `nextSteps[]` shapes as init, plus `setup` and `summary` (step 7). `failure` (exit 1) blocks: follow the `fix-*` or `install-agent` next steps. `action_required` (exit 2) means only steps for a person are left: sign the agent in (`sign-in-agent`, step 1.3), sign in (step 4), then connect GitHub (step 6.2), Linear (step 6.3) or Jira (step 6.4) when `github_authorize`, `linear_authorize` or `jira_authorize` is listed. The token check covers push access (API permission and a dry-run push). Report every `warn` check to the user. Also report an entitlement check whose message starts with `skipped (DEVINTERN_SKIP_LICENSE_CHECK=1;`, even though its status is `pass`: no license was checked.
2. Check that nothing else runs this workspace: `devintern worker service status --json` (`result` `not_installed` when there is no service) and `devintern worker status --json`. Do not start a second worker.
3. Skip this when `start.result` (step 3) was `installed` or the step 4 login reported `service`; read that document's `result` instead. Otherwise, with the user's go-ahead (step 0.6), run `devintern worker service install --json`. It repeats the doctor checks, installs a systemd user unit (Linux) or launchd agent (macOS), starts it, and waits for the worker. `result` and exit code:

   | `result` | Exit | Meaning |
   | --- | --- | --- |
   | `running` | 0 | The worker is up; the document has the pid and dashboard address |
   | `action_required` | 2 | Refused: only sign-in, the agent sign-in, and/or connecting GitHub, Linear or Jira is left. Follow `nextSteps`, then install again |
   | `refused` | 1 | Refused: `checks` lists the failures; fix them and install again |
   | `failed` | 1 | Started but the worker exited: `start.reason` and `start.logLines` say why. `start.permanent` means it stopped retrying; fix it, then `devintern worker service restart --json` |
   | `unavailable` | 1 | `code` `service_unavailable`: no service manager on this host (same `result` as `service status`). Do not retry; hand the `run-foreground` next step to the user |
   | `starting` | 3 | Not up yet; check again with `devintern worker service status --json` |

   Report `failed` and `starting` as not running. Use `--force` only when the user accepts a worker that cannot start yet. Relay every entry of `warnings`, notably the linger warning: the user runs `sudo loginctl enable-linger <user>` once, or the worker stops at logout. Running `install` again on an unchanged, running service returns `running` with `unchanged: true` and does not restart the worker; check status with `service status --json`.

### 6. Pair the relay

The step 4 login already ran 6.1 for you: read its `relay` document and continue at 6.2 when it is `pending`. For GitHub otherwise:

1. `devintern worker connect github --no-wait --json` (`schema` `devintern.worker-connect`) pairs the repositories, then, when no `GITHUB_TOKEN` is configured, starts the GitHub sign-in that gives the worker its credential. `connected` (exit 0) means done; relay any `warnings`. When it keeps `code` `registration_owned_by_other_worker`, the sign-in or token works for polling and pull requests, but the repository's events still belong to another worker: report the `conflicts` entries and the `takeover` next step, and ask before moving them. `pending` (exit 0) with a next step `authorize-github-app` has a URL (`pairing.authorizeUrl` when `pairing.appInstalled` is true, otherwise `pairing.installUrl`) the user opens in any browser to approve the DevIntern GitHub App, selecting only the intended repositories; when they say they approved, run `devintern worker connect github --status --json`. `action_required` (exit 2) has these meanings: with `code` `not_signed_in` there is no DevIntern sign-in, so do step 4; with a `github_authorize` next step they are signed in and the GitHub sign-in is waiting, so continue at 6.2 (do not repeat step 4); with `code` `github_oauth_unknown` the relay could not be checked and there is no usable credential, so run the step's `github_authorize` command (`--no-wait` starts a sign-in, `--status` finishes a pending one) or use the user's `GITHUB_TOKEN`; if the document also has `conflicts` and a `takeover` step, report those too. Its stderr may say a pairing "failed"; the JSON is authoritative.
2. The GitHub sign-in can come from any of these: `connect github --no-wait --json`, or the `--status --json` that finishes the App pairing (exit 2), or a `github_authorize` step from init or doctor (run its `--no-wait` command first; it has no `url` yet). Give the user that step's `url`, and before they approve tell them that pull requests, comments and commits will appear as the GitHub account that approves. They approve on GitHub, then confirm on the DevIntern page. When they say they did, run that step's `command` (`connect github --status --json`, with its `--team` and `--workspace` flags if any); don't rerun `--no-wait`, which starts a new sign-in. `pending` means not approved yet, whether the next step is `github_authorize` (there may be no `pairing` object) or `authorize-github-app`: wait for the user instead of looping. `failure` with `code` `pairing_expired`, `authorization_expired` or `authorization_denied` means start again at 6.1. With several GitHub accounts to pair, repeat until nothing is pending. On `connected`, restart a running worker; if `code` `registration_owned_by_other_worker` is still present, also report the conflict and its `takeover` next step (the credential alone does not move the events).
3. Linear uses OAuth (do this even for polling only when `linear_authorize` is listed: the worker needs the credential), which a Linear workspace admin approves in a browser. Run `devintern worker connect linear --no-wait --json` (never without `--no-wait`: it waits up to 15 minutes and prints the JSON only at the end). Add `--team <name>` when several teams use Linear. `action_required` (exit 2) with a `linear_authorize` next step: give its `url` to the user and tell them to open it, approve in Linear, then click "Connect Linear" on the DevIntern page. When they say they clicked it, run that step's `command` (`connect linear --status --json`); `pending` means not approved yet, so wait for the user. If the page after approval does not load, run `devintern worker connect linear --complete '<address>' --json` with the address they copied. The authorization expires after 15 minutes; then start again. On `connected`, restart a running worker. To keep using `LINEAR_API_KEY` (no admin, or `code` `linear_oauth_unavailable`), run `devintern worker connect linear --api-key --json` instead. On `code` `linear_oauth_unknown` the relay could not be checked: try again later before choosing the key.
4. Jira Cloud uses OAuth too (do this even for polling only when `jira_authorize` is listed). Before they approve, tell the user that DevIntern's comments and status changes will appear as the Atlassian account that approves. Run `devintern worker connect jira --no-wait --json` (never without `--no-wait`). Add `--team <name>` when several teams use Jira and `--site <url>` to pick a site. `action_required` (exit 2) with a `jira_authorize` next step: give its `url` to the user to open and approve in Atlassian, then confirm on the DevIntern page. When they say they did, run that step's `command` (`connect jira --status --json`); `pending` means not approved yet. With `code` `jira_site_required` the account has several sites: run the `command` of the `jira_site` step the user picks. If the page after approval does not load, run `devintern worker connect jira --complete '<address>' --json` with the address they copied. The authorization expires after 15 minutes; then start again. On `connected`, restart a running worker. For a relay without Jira sign-in (`code` `jira_oauth_unavailable`), or to keep an API token, run `devintern worker connect jira --api-token --json`: it prints a private ingest URL the user pastes into Jira's admin webhooks. On `code` `jira_oauth_unknown` the relay could not be checked: try again later.
5. Other trackers (Asana, Trello, Azure DevOps, GitLab) use `devintern worker connect <target> --json`. See [Integrations](references/integrations.md). GitHub Issues needs no separate tracker pairing, but without a `GITHUB_TOKEN` it needs the GitHub sign-in of 6.2; with no GitHub-hosted repository, 6.1 goes straight to that sign-in.

Skip this step when the user chose polling only, except a `github_authorize`, `linear_authorize` or `jira_authorize` step. Polling keeps working without the relay.

### 7. Verify and report

Run `devintern worker doctor --json` and read `setup`, the done signal:

| `setup` | `result` (exit) | Meaning |
| --- | --- | --- |
| `complete` | `success` (0) | Every check passed and a worker is running. Setup is done |
| `ready` | `success` (0) | Every check passed; only starting the worker is left (the `service` step, or `run-foreground` on a host without a service manager). Done when the user chose not to start it |
| `action_required` | `action_required` (2) | Nothing is broken; a person still has to sign the agent in (step 1.3), sign in (step 4) or approve GitHub (step 6.2), Linear (step 6.3) or Jira (step 6.4) |
| `not_ready` | `failure` (1) | A check failed; follow its next step |

A `Worker` check with status `warn` ("cannot verify from this sandbox") means you cannot see the worker from where you run: `nextSteps` then has `check-worker` instead of `service`, so ask the user or run `devintern worker status` on the host, and do not install the service.

Quote `summary` to the user as is. The text form of `worker doctor` ends with the same line: `Setup: <setup> — <summary>`. `devintern worker status --json` and `devintern worker overview --json` carry `schema`, `version`, and `result` too.

For a running worker, `devintern worker overview --json` shows harness and tracker health, `devintern worker logs --level warn` shows recent problems, and `devintern worker runs --json` and `devintern worker prs --json` show the first task and its PR.

Report separately, citing the doctor `setup` and `summary`: **configured** (host, workspace, repository, tracker, query, PR target), **credentials verified** (code host, tracker, sign-in or license, agent), **relay** connected or polling only, and **worker** running or intentionally stopped. List the user actions still open (sign-in, App approval, GitHub sign-in approval, agent sign-in, linger) and any check you could not run. Then tell the user how to hand over work, for example: "Add the `devintern` label to an issue; the worker polls every 60 seconds and opens a PR against `<branch>`." Never include tokens, session data, or private ingest URLs.

## Beyond basic setup

- A person at a terminal can run the guided `devintern worker init` wizard instead of steps 3 to 6. It checks the agent CLI and git first and writes the recommended worker settings without asking; `--customize` asks each setting and offers Sentry, and `--no-service` skips its service offer.
- Credential layers: shared worker credentials in the workspace `.env`, repository credentials in repo env layers, tracker credentials in team layers. A checkout's own `.env` is not loaded by the worker. See [workspace configuration](https://devintern.com/docs/code/workspaces).
- Several tracker sources use `[[teams]]` and routing rules; a single repository needs none. For ongoing workspace changes, automations, Sentry monitors, and policies, use `devintern-workspace` when available. For one-off dispatch, use `devintern-delegate`.
- Sentry without a terminal: `devintern worker connect sentry --org <slug> --project <slug> [--repo <name>] --json`, with `SENTRY_AUTH_TOKEN` in the environment or a `0600` `--env-file`. Changing an existing monitor needs `--yes`; confirm first.
- Browser help: when browser automation is available (browser-use, Chrome DevTools Protocol, or another tool), use an already authorized session to complete provider steps such as GitHub App approval or tracker webhook settings. Let the user handle login, MFA, and admin approval, then verify the result with the CLI.
- Changes to shared tracker credentials, tracker or team identity, or dashboard settings (except `[dashboard.access]`) need `devintern worker service restart --json`. Repository, query, and routing edits reload on their own; check `devintern worker logs --level warn` afterwards.
- Never activate a paid subscription to complete setup.
