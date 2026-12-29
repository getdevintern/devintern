---
title: "Datadog Auto-fixes"
sidebarLabel: "Datadog Auto-fixes"
description: "Turn Datadog Error Tracking issues into repo-routed fixes from the workspace worker"
section: "Automation Reference"
order: 3.1
dateModified: 2026-12-29
---

# Datadog Auto-fixes

The workspace [worker](./worker.md) can poll Datadog Error Tracking for open issues and run actionable errors through the normal fix pipeline: isolated worktree, coding agent, tests, commit, and pull request. Each monitor watches one Datadog service and is tied to the repository that owns its code. DevIntern only reads from Datadog: it never comments on an issue or changes its state or assignee.

## Prerequisites

- A running workspace worker (`devintern worker init`)
- [Error Tracking](https://docs.datadoghq.com/error_tracking/) enabled in Datadog for the service
- A Datadog access token with only the `error_tracking_read` scope. No API key is needed.

### Create the access token

A service access token is the best fit, because it does not belong to a person:

1. In Datadog, open **Organization Settings > Service Accounts** and select a service account, or create one.
2. Under **Access Tokens**, click **New Token** and enter a name.
3. Choose an expiration. It is optional for service access tokens and cannot be changed later. If you set one, the monitor stops reading when the token expires, so plan to replace it.
4. Under **Select Scopes**, choose only `error_tracking_read`, then save. Copy the token right away, because Datadog shows it once.

A personal access token with the same scope also works, but it always expires within a year.

## Setup

```bash
devintern worker connect datadog
```

The command asks for your Datadog site, one or more services separated by commas, the repository that owns their code (when the workspace has several), an optional filter such as `env:production`, and the access token. It searches Datadog with them before it writes anything, and shows how many open issues of each service matched in the last 7 days. Zero matches is only a warning, but check the service name: a mistyped one looks the same as a healthy service.

Each service gets its own monitor in `workspace.toml`, and the token is saved in owner-only files. Restart a running worker afterwards.

A service whose monitor already has a saved token is left alone, and the command shows how to replace that token. A token that is only exported in your shell does not count as saved, so the command stores it for the monitor. A token set in `[error_monitors.env]` must be edited in `workspace.toml`.

### Without a terminal

Pass the settings as flags. The token comes from `DATADOG_ACCESS_TOKEN` in the environment or from a file passed with `--env-file`, never from a flag:

```bash
devintern worker connect datadog --service api,web --site datadoghq.eu --repo backend \
  --query env:production --env-file ~/datadog.env --json
```

| Flag                | Default         | Description                                                                      |
| ------------------- | --------------- | -------------------------------------------------------------------------------- |
| `--service <name>`  | (required)      | Service to watch; repeat the flag or comma-separate for several                  |
| `--site <site>`     | `datadoghq.com` | Your Datadog site, [listed below](#manual-configuration)                         |
| `--repo <name>`     | only repo       | Repository that owns the code; required with several repositories, unless you run the command in a checkout of one |
| `--query <filter>`  | none            | Extra Datadog search terms                                                       |
| `--env-file <path>` | none            | File holding `DATADOG_ACCESS_TOKEN`. It must be mode `0600` or it is refused     |
| `--yes`             | off             | Replace the stored token of a monitor that already exists                        |
| `--json`            | off             | One JSON document on stdout. Implies no prompts                                  |

With several services, no monitor is written if any check fails. An existing monitor for the same site, service, and repository is left alone unless you pass `--yes`, which replaces only its token. To change `query`, edit `workspace.toml`.

With `--json`, a connected result lists each monitor as `{id, service, site, repo, envFile, action, openIssues}`, where `action` is `added`, `updated`, or `unchanged`, and puts the zero-match warning in `warnings`. Failures exit 1 and set `result` to `failure` with an `error` and a `code`: `missing_flags`, `missing_token`, `env_file_unreadable`, `invalid_datadog_site`, `invalid_datadog_service`, `invalid_datadog_query`, `repo_required`, `unknown_repo`, `monitor_exists`, `datadog_validation_failed`, `write_failed`, or `no_terminal`.

## Manual configuration

You can also write the monitor yourself. Save the token in a file only you can read, such as `~/.devintern/env/datadog.env` with mode `0600`:

```bash
DATADOG_ACCESS_TOKEN=ddsat_...
```

Then add one `[[error_monitors]]` entry per service in `workspace.toml`:

```toml
[[error_monitors]]
id = "api-production"
provider = "datadog"
repo = "backend"
service = "api"
site = "datadoghq.eu"
query = "env:production"
env_file = "env/datadog.env"
```

Run `devintern worker doctor` to check the token against Datadog, then restart the worker. Doctor also warns when the token is set only in your shell, because a worker started elsewhere, for example as a service, does not get it, and prints the command that saves it. Error monitors are loaded at startup.

| Key                                 | Default                    | Description                                                                       |
| ----------------------------------- | -------------------------- | --------------------------------------------------------------------------------- |
| `id`                                | (required)                 | Unique source id; handled issues are tracked per id                               |
| `provider`                          | (required)                 | `datadog`                                                                         |
| `service`                           | (required)                 | Datadog service to watch, exactly as Datadog shows it                             |
| `site`                              | `datadoghq.com`            | Your [Datadog site](https://docs.datadoghq.com/getting_started/site/), listed below |
| `query`                             | —                          | Extra Datadog search terms, such as `env:production`; always limited to `service` |
| `enabled`                           | `true`                     | Set `false` to keep the entry without polling it                                  |
| `repo`                              | only repo                  | Repository that owns the code; required when the workspace has several `[[repos]]` |
| `team`                              | —                          | A `[[teams]]` name whose environment and identity the fix run inherits            |
| `poll_interval`                     | `[defaults].poll_interval` | Seconds between polls                                                             |
| `min_occurrences`                   | `5`                        | Minimum errors in the last 7 days before an issue is eligible                     |
| `max_per_tick`                      | `3`                        | Maximum issues dispatched per poll                                                |
| `env_file` / `[error_monitors.env]` | —                          | Credentials for this source, such as `DATADOG_ACCESS_TOKEN`                       |

`site` is one of `datadoghq.com`, `us3.datadoghq.com`, `us5.datadoghq.com`, `datadoghq.eu`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`, `ddog-gov.com`, or `us2.ddog-gov.com`.

There is no key for the deployment environment: `env` holds credentials, so filter with `query` instead. `comment_on_action` and the Sentry keys `organization`, `project`, and `base_url` are rejected.

The token resolves from lowest to highest precedence: process environment, workspace `.env`, repo `env_file`, `[repos.env]`, team credentials, the monitor's `env_file`, then `[error_monitors.env]`.

## Behavior

- An issue is eligible when it is open in Datadog, reaches `min_occurrences`, and has an error type or message plus a file, function, or stack frame that locates it. The feasibility check is skipped.
- Counts cover the last 7 days, not the issue's lifetime. An older issue that stopped occurring is not picked up.
- Each poll reads up to 100 open issues, the most frequent first. Narrow a very noisy service with `query`.
- The agent gets the error details and, when Datadog has one, a short stack trace. Raw event data is never included.
- PR titles and commit messages start with a short issue id, such as `datadog-c1726a66-1f64: <error>`. The full Datadog issue id is in the task the agent gets.
- A run that concludes no code change is needed is a successful no-op: no branch and no PR.
- A handled issue is picked up again when it regresses, once per regression, unless its earlier fix PR is still open.
- A failed fix is not retried automatically. A run deferred because the repository or agent is busy is retried on a later poll.

A Datadog read that fails shows up under **Source health** in the [dashboard](./dashboard.md), the same way as for [Sentry](./sentry-integration.md#source-health-in-the-dashboard).

## Troubleshooting

| Symptom                                                   | Fix                                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Error monitor "<id>" is missing DATADOG_ACCESS_TOKEN`    | Run `devintern worker connect datadog`, or add the token to the monitor's `env_file`, `[error_monitors.env]`, or the workspace `.env`. |
| `Datadog rejected the access token (HTTP 401)`            | The token is wrong, expired, or revoked, or belongs to another `site`. Create a new one, store it with `devintern worker connect datadog --service <name> --yes` (plus `--site` and `--repo` if you use them), and restart the worker. |
| `no error_tracking_read permission (HTTP 403)`            | Add the `error_tracking_read` scope to the token in Datadog.                                          |
| `Datadog API error (HTTP 400)`                            | Datadog refused the search. Check the syntax of `query`.                                              |
| Doctor cannot reach `api.<site>`                          | Check `site` and the machine's firewall or proxy.                                                     |
| Errors never get picked up                                | Check `service`, `query`, and `min_occurrences`; run the worker with `--verbose` to see skipped issues. |
| Config change has no effect                               | Restart the worker; error monitors are loaded at startup.                                             |
