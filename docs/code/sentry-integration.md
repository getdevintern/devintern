---
title: "Sentry Auto-fixes"
sidebarLabel: "Sentry Auto-fixes"
description: "Turn Sentry error groups into repo-routed fixes from the workspace worker"
section: "Automation Reference"
order: 3
dateModified: 2026-12-30
---

# Sentry Auto-fixes

The workspace [worker](./worker.md) can poll Sentry projects for unresolved error groups and run actionable errors through the normal fix pipeline: isolated worktree, coding agent, tests, commit, and pull request. Sentry is a work source of its own: it runs alongside a tracker query, or without one.

## Prerequisites

- A running workspace worker (`devintern worker init`)
- Access to your Sentry organization, through either:
  - the **DevIntern integration** (recommended, sentry.io only): install it in Sentry, with no token to create. It needs a DevIntern sign-in (`devintern worker login`).
  - an **auth token** with `event:write` access, plus the organization and project slugs. Use this for self-hosted Sentry. A DSN does not work: it only sends events into Sentry.

## Setup with the integration

```bash
devintern worker connect sentry
devintern worker connect sentry --repo backend   # pick the repository explicitly
```

1. Press Enter at the claim code question. The command opens Sentry's install page for DevIntern.
2. Approve the integration for your organization, then confirm on the DevIntern page. The terminal continues on its own.
3. Pick the projects to watch. Each becomes an `[[error_monitors]]` entry pinned to the repository.

If you installed DevIntern from Sentry's integration directory instead, the page you land on shows a claim code, valid for 15 minutes. Run `devintern worker connect sentry` and paste it at the question.

The tokens are stored in `~/.devintern/credentials/sentry.json` (mode 0600) and renewed automatically through the DevIntern relay; the relay keeps none it can read. To add projects later, run the command again: the saved installation is reused. To connect another organization, pass `--org <slug>`. Restart a running worker after adding monitors.

`devintern worker init --customize` offers the same setup in its optional Sentry step.

### Without a terminal

```bash
devintern worker connect sentry --no-wait --json          # prints the install URL (sentry_authorize step), exits 2
# a person installs the integration and confirms, then:
devintern worker connect sentry --status --project api,web --repo backend --json
```

`--status` reports `pending` until the install is confirmed. If you already have a claim code from Sentry, use `--claim <code>` in place of both commands. Without `--project`, the authorization is saved and the command exits 2 with one `sentry_project` step per project to choose from. In a workspace with several repositories, pass `--repo <name>` or run from that repository's checkout; otherwise there is one step for each project and repository.

## Setup with an auth token

`devintern worker connect sentry --token` asks for the URL, organization, one or more projects separated by commas, and the token. It checks every project, then adds a monitor for each and stores the token in owner-only files. If any check fails, nothing is written. This flow is also used when `SENTRY_AUTH_TOKEN` is already set, with `--env-file` or a self-hosted `--sentry-url`, and when your relay does not offer the integration.

A project whose monitor already has a saved token is left alone, and the command shows how to replace that token. If the monitor has no saved token, the command stores the one you entered for it, and the monitor uses that token instead of the integration. A token that is only exported in your shell does not count as saved.

A `SENTRY_AUTH_TOKEN` you set always wins over the integration. To move a monitor to the integration, remove the token (from its `env_file`, `[error_monitors.env]`, or the workspace `.env`) and run `devintern worker connect sentry`.

Without a terminal, pass the non-secret settings as flags. The token comes from `SENTRY_AUTH_TOKEN` in the environment or from a file passed with `--env-file`, never from a flag:

```bash
devintern worker connect sentry --org acme --project api,web --repo backend \
  --env-file ~/sentry.env --json
```

## Disconnect

```bash
devintern worker connect sentry --disconnect              # the only connected organization
devintern worker connect sentry --disconnect --org acme   # one of several
```

This removes the integration's connection for one organization: the relay's registration with the token hashes it keeps, and the tokens saved in this workspace. It needs a DevIntern sign-in and never prompts. If the relay cannot be reached, nothing is removed, so you can run it again.

- The integration stays installed in Sentry. To revoke its access fully, also uninstall it in the organization's integration settings (`https://sentry.io/settings/<org>/integrations/`).
- Other workspaces and machines on the same DevIntern account that use this Sentry organization lose the connection too.
- `workspace.toml` and auth tokens are not changed. Monitors with their own `SENTRY_AUTH_TOKEN` keep working; the command lists the ones left without a credential. For those, connect again, add a token, or remove or disable the entry.

## Flags

| Flag                 | Default                | Description                                                                     |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `--org <slug>`       | from the integration   | Sentry organization slug; required with an auth token                           |
| `--project <slug>`   | asked                  | Project slug; repeat the flag or comma-separate for several projects            |
| `--repo <name>`      | only repo              | Repository that owns the code; required with several repositories               |
| `--query <filter>`   | none                   | Sentry issue search filter                                                      |
| `--sentry-url <url>` | `https://sentry.io`    | Self-hosted or regional Sentry URL, such as `https://de.sentry.io`              |
| `--no-wait`          | off                    | Integration: print the install URL and exit                                     |
| `--status`           | off                    | Integration: finish the install started with `--no-wait` (alias: `--resume`)    |
| `--claim <code>`     | none                   | Integration: the code shown after installing from Sentry                        |
| `--takeover`         | off                    | Integration: move an installation connected to another DevIntern account        |
| `--disconnect`       | off                    | Integration: remove the connection; see [Disconnect](#disconnect)               |
| `--token`            | off                    | Use an auth token instead of the integration                                    |
| `--env-file <path>`  | none                   | File holding `SENTRY_AUTH_TOKEN`. It must be mode `0600` or it is refused       |
| `--yes`              | off                    | Auth token: replace the stored token of a monitor that already exists           |
| `--json`             | off                    | One JSON document on stdout. Implies no prompts                                 |

Every project is checked against Sentry first; if any check fails, no monitor is written. An existing monitor for the same organization, project, and repository is left alone (with an auth token and flags you must pass `--yes`, which replaces its token, or gives an integration monitor an `env_file` for it). To change `query`, edit `workspace.toml`.

With `--json`, a connected result has `credential.kind` (`oauth` or `api-token`) and lists each monitor as `{id, organization, project, repo, baseUrl, envFile, action, unresolvedIssues}` where `action` is `added`, `updated`, or `unchanged`; integration monitors have no `envFile`. Failures set `result` to `failure` with an `error` and a `code` such as `missing_token`, `missing_flags`, `env_file_unreadable`, `monitor_exists`, `sentry_validation_failed`, `sentry_claim_failed`, `sentry_authorization_failed`, `authorization_denied`, `authorization_expired`, `no_pending_authorization`, or `sentry_integration_unavailable`; with `--disconnect`, `org_required`, `unknown_org`, `sentry_credentials_unreadable`, or `sentry_disconnect_failed`.

## Manual configuration

Add one `[[error_monitors]]` entry per Sentry project in `workspace.toml`:

```toml
[[error_monitors]]
id = "api-production"
provider = "sentry"
repo = "backend"
organization = "acme"
project = "api"
query = "environment:production level:error"
env_file = "env/sentry-api.env"   # contains SENTRY_AUTH_TOKEN=sntrys_...; omit to use the integration
```

| Key                 | Default                       | Description                                                                         |
| ------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| `id`                | (required)                    | Unique source id; handled issues are tracked per id                                 |
| `provider`          | (required)                    | `sentry`                                                                            |
| `enabled`           | `true`                        | Set `false` to keep the entry without polling it                                    |
| `repo`              | only repo                     | Repository that owns the code; required when the workspace has several `[[repos]]`  |
| `team`              | —                             | A `[[teams]]` name whose environment and identity the fix run inherits               |
| `organization`      | (required)                    | Sentry organization slug                                                            |
| `project`           | (required)                    | Sentry project slug                                                                 |
| `query`             | —                             | Sentry issue search filter                                                          |
| `base_url`          | `https://sentry.io`           | Self-hosted Sentry URL                                                              |
| `poll_interval`     | `[defaults].poll_interval`    | Seconds between polls                                                               |
| `min_occurrences`   | `5`                           | Minimum event count before an issue is eligible                                     |
| `max_per_tick`      | `3`                           | Maximum issues dispatched per poll                                                  |
| `comment_on_action` | `false`                       | Comment on the Sentry issue when a fix run succeeds (with a link to the PR, if one was opened) or fails (best effort) |
| `env_file` / `[error_monitors.env]` | —             | Credentials for this source, such as `SENTRY_AUTH_TOKEN`                            |

Auth tokens resolve from lowest to highest precedence: process environment, workspace `.env`, repo `env_file`, `[repos.env]`, team credentials, the monitor's `env_file`, then `[error_monitors.env]`. A monitor with no token in any of these uses the integration installed in its `organization`. Projects with different credentials can share one worker.

`devintern worker doctor` shows which credential each monitor uses and whether the integration needs to be installed again. It warns when an auth token is set only in your shell, because a worker started elsewhere, for example as a service, does not get it, and prints the command that saves it.

Changes to `[[error_monitors]]` are validated on live reload but need a worker restart to take effect.

## Behavior

- An issue is eligible when it reaches `min_occurrences` and has a title plus a culprit, exception type, or filename. Sentry runs skip the feasibility check and go straight to implementation.
- The Sentry short ID and issue title (sanitized) appear in the PR title and commit message as `<SHORT-ID>: <title>`, without a closing keyword, so opening the PR doesn't resolve the issue. To have Sentry [resolve it when the fix ships](https://docs.sentry.io/product/releases/associate-commits/), add `Fixes <SHORT-ID>` yourself when you merge.
- A run that concludes no code change is needed (already fixed, not reproducible, environment-specific) is a successful no-op: no branch, no PR, and the Sentry issue stays unresolved.
- A handled issue is picked up again when it regresses (you resolved it and Sentry saw it again), once per regression, unless its earlier fix PR is still open.
- A failed fix is not retried automatically. A run deferred because the repository or agent is busy is retried on a later poll.
- Issues below the threshold are skipped quietly; run the worker with `--verbose` to see why.
- Runs appear in the dashboard with an `error_monitor` origin rather than as tracker tasks.

## Instant issue events

With the integration, Sentry tells the [relay](./relay.md) when an issue is created or reopened, and the worker polls the matching monitor within seconds instead of waiting for `poll_interval`. `devintern worker connect sentry` registers the installation with the relay each time it runs, so an installation connected earlier is fixed by running the command again. If registration fails, the connection keeps working by polling and the command prints a warning; an installation connected to another DevIntern account needs `--takeover`. The relay receives only the organization, project, and issue ids.

- The usual rules still apply, including `min_occurrences` and `query`. A new issue below the threshold is picked up by a later poll.
- Bursts of events are combined into one poll, at most one every 30 seconds per monitor, and a `Retry-After` window from Sentry is still honored.
- Events for projects without an enabled monitor are ignored.
- Uninstalling the integration in Sentry marks it as needing re-authorization, and the worker log shows the command to install it again.
- If the saved authorization stops working while the integration is still installed, for example after a network outage, the worker tries to restore it every 15 minutes. You only need to connect again if the integration was uninstalled.

Regular polling keeps running, so a missed event only delays the pickup. Self-hosted Sentry uses polling only.

## Source health in the dashboard

A Sentry read that fails is reported as `auth-failed` (rejected token), `rate-limited` (HTTP 429), or `unreadable` (network error, timeout, or bad response); it is never treated as "no new errors". Nothing is skipped: the next poll retries from the same point. When Sentry sends `Retry-After`, the worker waits out that window, capped at ten poll intervals or one hour, whichever is longer, even across restarts. Repeated failures are logged once and then as periodic reminders.

When any source is unhealthy, the [dashboard](./dashboard.md) header shows a warning such as **1 source needs attention**. It links to **Source health** under **Automations**, which lists each source's status, last successful read, consecutive failures, last error, and next retry time. `GET /api/sources` returns the same list as JSON.

## Troubleshooting

| Symptom                                       | Fix                                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `Error monitor "<id>" is missing SENTRY_AUTH_TOKEN` | Run `devintern worker connect sentry`, or add the token to the monitor's `env_file`, `[error_monitors.env]`, or the workspace `.env`. |
| Doctor says `needs re-authorization`          | The integration was removed or revoked in Sentry; run `devintern worker connect sentry --org <slug>` to install it again. |
| Doctor says `no longer registered to your DevIntern account` | Run `devintern worker connect sentry --org <slug>` again while signed in to the account that should own it. |
| The code is refused                           | It works once and expires after 15 minutes; install the integration again for a new one. |
| Source shows `auth-failed`                    | Auth token: create a new one with `event:write` and restart the worker. Integration: run `devintern worker connect sentry --org <slug>`. |
| Errors never get picked up                    | Check `min_occurrences` and `query`; run the worker with `--verbose` to see skipped issues. |
| New issues wait for the next poll             | Run `devintern worker connect sentry` again to register the installation with the relay. Instant events also need the integration on sentry.io and a running worker; see [Instant issue events](#instant-issue-events). Run the worker with `--verbose` to see events arrive. |
| Config change has no effect                   | Restart the worker; error monitors are loaded at startup.                                 |
