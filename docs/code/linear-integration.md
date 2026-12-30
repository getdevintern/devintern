---
title: "Implement Linear Issues with DevIntern Code"
sidebarLabel: "Linear Integration"
description: "Fetch Linear issues, move workflow states, implement with your coding agent, and open PRs with summaries posted back."
section: "Automation"
order: 5
sidebarHidden: true
dateModified: 2026-12-08
tags: ["linear", "devintern/code", "integration"]
---

# Implement Linear Issues with DevIntern Code

DevIntern Code reads a Linear issue (description, labels, attachments, comments), checks that it is clear enough to implement, moves it through your workflow states, runs your coding agent, opens a pull request, and posts the result back on the issue.

Files uploaded to Linear, whether attached to the issue or embedded in its description or comments, are downloaded for the agent. Other attachment links, such as designs or pull requests, are not downloaded. Files over 100 MB, beyond 500 MB in total per run, or not downloaded within 5 minutes are skipped with a warning.

## Prerequisites

- `@getdevintern/code` installed and a Git repository for your project
- A Linear connection: OAuth (recommended, needs a workspace admin) or a Personal API key

## Connect with OAuth (recommended)

Linear sign-in needs a relay with it enabled; otherwise DevIntern asks for, or uses, an [API key](#use-an-api-key-instead). `worker connect linear` does not switch to the key on its own when it cannot check the relay or an OAuth connection is already saved: try again, or add `--api-key`.

`devintern worker init` offers this first when you pick Linear: choose **Connect with Linear**, sign in to DevIntern if asked, and a **Linear workspace admin** approves in the browser. It then takes the default team key from your organization, or asks for it when there are several teams. If you skip the sign-in, setup is saved without Linear: the closing list names `devintern worker connect linear`, and running `devintern worker init` again offers the connection again.

To connect an existing worker, after `devintern worker login`:

```bash
devintern worker connect linear
```

The command prints a Linear authorization URL (and opens it when the host has a browser). A **Linear workspace admin** then:

1. Opens the link.
2. Approves DevIntern in Linear.
3. Clicks **Connect Linear** on the DevIntern page. The connection does not finish without this click.

DevIntern then acts in Linear as its own app, receives issue events through the [relay](./relay.md), and renews its token automatically. The relay holds the OAuth app's client secret and runs the token exchange and refresh without keeping tokens it can read; access tokens last 24 hours, so an OAuth connection needs the relay to stay reachable. Restart a running worker afterwards.

Tokens are stored on your machine only, in `~/.devintern/credentials/linear.json` (`linear-<team>.json` for a [workspace team](./workspaces.md)). With several Linear teams, add `--team <name>`. An OAuth connection takes precedence over `LINEAR_API_KEY`; a team without a connection of its own uses `LINEAR_API_KEY` when set. Once the workspace has Linear teams, a set key also takes precedence over a connection made without a team (`linear.json`).

A team's connection also serves manual runs and PR follow-ups when it is your only Linear team, or the one fixed to that repository (`repo = "<name>"`). With several Linear teams and no fixed repository, set `LINEAR_API_KEY` for those runs.

With `worker init --non-interactive` and no `LINEAR_API_KEY`, setup is saved and returns `action_required` (exit 2) with a `linear_authorize` next step. `devintern worker doctor` reports `action_required` until Linear has an OAuth connection or a key.

[DevIntern PM](../pm/linear-integration.md) (`devpm` and the desktop app) does not use this connection; it needs its own `LINEAR_API_KEY`.

### Over SSH or headless

Open the printed URL in any browser, approve in Linear, then click **Connect Linear** on the DevIntern page. If you cannot keep the command running:

| Command                                              | What it does                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `devintern worker connect linear --no-wait`          | Prints the URL, saves the attempt, and exits with code 2              |
| `devintern worker connect linear --status`           | Finishes once the admin has clicked **Connect Linear**                |
| `devintern worker connect linear --complete '<url>'` | Finishes from the address bar when the page after approval won't load |

Add `--json` for machine-readable output. An authorization expires after 15 minutes.

## Use an API key instead

Choose **Paste an API key** in the wizard, or set `LINEAR_API_KEY` for `--non-interactive`. `worker init --no-relay` offers only the key (and `--non-interactive --no-relay` requires it), because OAuth goes through the relay. A saved OAuth connection is used instead of a key, even after it is revoked: authorize it again, or delete the credential file the wizard names. Create the key at [Linear API settings](https://linear.app/settings/api) under **Personal API keys**. It starts with `lin_api_`, is shown only once, and inherits your account's permissions. Set it in this repository's env file (`~/.devintern/env/<repo>.env`, created by `devintern init`), or in `~/.devintern/.env` for the worker. For instant pickup with a key, run `devintern worker connect linear --api-key`.

| Variable                  | Required      | Description                                                                           |
| ------------------------- | ------------- | ------------------------------------------------------------------------------------- |
| `TASK_TRACKER`            | Yes           | `linear`                                                                              |
| `LINEAR_API_KEY`          | Without OAuth | Personal API key (`lin_api_...`)                                                      |
| `LINEAR_DEFAULT_TEAM_KEY` | No            | Default team key (e.g. `ENG`); `devintern worker init` uses it to seed a routing rule |

## Run a task

Pass identifiers (case-insensitive) or full issue URLs:

```bash
devintern ENG-42 --create-pr
devintern eng-42 eng-43 --create-pr
devintern https://linear.app/acme/issue/ENG-42/fix-login-bug --create-pr
```

Batch runs take a [Linear IssueFilter](https://studio.linear.app/graphql) as JSON, or plain text matched against titles. The first 50 matches run in sequence:

```bash
devintern --query '{"state":{"name":{"eq":"Todo"}},"team":{"key":{"eq":"ENG"}}}' --create-pr
devintern --query "login bug" --create-pr
```

Files on `uploads.linear.app` are downloaded for the agent; other links (Figma, Google Docs) are passed as links. Use `--skip-clarity-check` to skip the feasibility check and `--skip-comments` to skip comments and state changes.

`--estimate` writes Linear's native estimate field and posts the reasoning as a comment. See [Story Points Estimation](./story-points-estimation.md).

## Delegate an issue to DevIntern

In Linear, set DevIntern as the issue's delegate. The running [worker](./worker.md) picks it up and reports progress in the issue's agent session: a plan (check the issue is ready, implement, open pull request), an update as each step starts, then the pull request link or why it could not finish. The feasibility assessment appears in the session instead of as an issue comment; if the issue is not ready, DevIntern asks there for the missing details, so add them to the issue and delegate it again. The pull request is also linked from the session itself. If DevIntern has to wait (for example because another run holds the issue, or no coding agent is available), the session says why.

Delegation needs the [OAuth connection](#connect-with-oauth-recommended), which a Linear workspace admin approves once to install the app. Restart a running worker after connecting. It does not work with an API key alone.

- A delegated issue does not need to match `task_query`, so no ready label is required. The label trigger keeps working.
- When implementation starts and the team has no [`in_progress_status`](#status-mapping), the issue moves to the team's first started state, unless it is already started, completed, or canceled.
- The pull request is attached to the issue. This also happens for issues picked up by label or run manually, with OAuth or an API key.
- Routing rules, issue dependencies, and concurrency limits still apply. A blocked issue starts once its blockers are done.
- Mentioning DevIntern on an issue that is not delegated to it starts nothing.
- If the issue gets a new agent session (for example from a mention) while DevIntern is still working on it, the earlier session is closed and progress continues in the new one.
- Reply in the agent session to change DevIntern's open GitHub pull request or GitLab merge request for the issue. A reply sent during a run is applied after it. Anyone who can reply in the session can request changes, without needing GitHub or GitLab access.
- Stopping the session cancels delegated work, including a run in progress. Nothing is deleted or closed. A push or pull request request that is already in flight when you stop can still complete, so the final message says what the run left: the pull request, a pushed branch without one, or that DevIntern could not check the code host. The issue gets the usual comment saying processing was interrupted. A manual run or a pull request follow-up already under way finishes. If the issue also matches `task_query`, remove the label too, or the worker can pick it up again.
- Agent guidance set for the workspace or team in Linear is passed to the coding agent (up to 4,000 characters).
- The first message normally appears within seconds. It can be late while the worker is very busy or retrying earlier relay events.

## Status mapping

Configure states under `[trackers]` in `~/.devintern/workspace.toml`, keyed by the team key (`ENG` in `ENG-42`). Names are matched case-insensitively against the team's workflow states.

```toml
[trackers.linear.projects.ENG]
in_progress_status = "In Progress"
todo_status = "Backlog"
pr_status = "In Review"
```

| Field              | When it is applied                                   |
| ------------------ | ---------------------------------------------------- |
| `in_progress_status` | Implementation starts (after the feasibility check)  |
| `pr_status`         | A pull request is created                            |
| `todo_status`       | The run is incomplete, fails, or hits the turn limit |

## Worker notes

- The [worker](./worker.md#polling-mode) polls with your IssueFilter as `[defaults].task_query`. PR'd issues are marked actioned and not re-implemented until they change; see [Tickets already actioned after a PR](./worker-troubleshooting.md#tickets-already-actioned-after-a-pr).
- For instant pickup, run `devintern worker connect linear` ([OAuth](#connect-with-oauth-recommended), or `--api-key` for a webhook).
- `devintern worker doctor` shows which credential is in use, the Linear organization, and the token expiry.

## Troubleshooting

| Symptom                                           | Fix                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `Missing required Linear environment variables`   | Run `devintern worker connect linear`, or set `LINEAR_API_KEY` in `~/.devintern/env/<repo>.env`.                |
| Delegated issue gets no reply in Linear           | Check that the worker is running and connected with OAuth (`devintern worker doctor`); its log says why a delegation was ignored. |
| `Linear authorization expired or was revoked`     | Run `devintern worker connect linear` again (add `--team <name>` for a team).                                    |
| `Linear OAuth tokens are refreshed through the DevIntern relay` | Sign in with `devintern worker login` and check that the worker can reach the relay; use `LINEAR_API_KEY` where the relay is unavailable. |
| `the DevIntern sign-in server is unreachable` | Temporary network problem: restore the connection and the refresh is retried. You do not need to sign in or connect again. |
| `This relay cannot exchange or refresh Linear tokens yet` | Update the relay (or use the hosted relay), or use `LINEAR_API_KEY`; a saved approval stays valid, so `--status` finishes it after the update. |
| `Linear API error (403): empty response body` | A proxy or firewall probably blocked the request. Allow `api.linear.app` and check `HTTPS_PROXY`. |
| Issue does not change state                       | Check the state names, and that the `[trackers]` key is the team key from the identifier.            |
| `Workflow state "In Progress" not found for team` | Fix the spelling; the error lists the team's available states.                                           |
| `Invalid Linear IssueFilter JSON`                 | Wrap the JSON in single quotes and validate it in the [Linear GraphQL explorer](https://studio.linear.app/graphql). |
