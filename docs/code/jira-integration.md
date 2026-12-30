---
title: "Implement Jira Issues with DevIntern Code"
sidebarLabel: "Jira Integration"
description: "Fetch Jira Cloud issues, run the feasibility gate, implement with your coding agent, and post PRs and summaries back to the issue."
section: "Automation"
order: 4
sidebarHidden: true
dateModified: 2026-12-10
tags: ["jira", "devintern/code", "integration", "jira cloud"]
---

# Implement Jira Issues with DevIntern Code

DevIntern Code reads a Jira issue (description, human comments, attachments), checks that it is clear enough to implement, runs your coding agent, opens a pull request, and posts the result back as a Jira comment. It connects with **OAuth** (recommended) or an API token. Only Jira Cloud (`*.atlassian.net`) is supported; Jira Data Center and Server are not.

Files attached to the issue or embedded in its text are downloaded for the agent. Files over 100 MB, beyond 500 MB in total per run, or not downloaded within 5 minutes are skipped with a warning.

## Prerequisites

- `@getdevintern/code` installed and a Git repository for your project
- A Jira Cloud site (`*.atlassian.net`)
- A Jira connection: [OAuth](#connect-with-oauth-jira-cloud) (recommended) or an [API token](#use-an-api-token)
- Jira permissions: **Browse projects**, **Add comments** (unless you use `--skip-comments`), **Transition issues** (for status changes), **Edit issues** (for `--estimate`)

## Connect with OAuth (Jira Cloud)

OAuth signs DevIntern in to Jira through the [relay](./relay.md), so the worker needs no `JIRA_EMAIL` or `JIRA_API_TOKEN`. It needs a relay with Jira sign-in; otherwise use an [API token](#use-an-api-token).

`devintern worker init` offers this first when you pick Jira: choose **Connect with Atlassian**. If you skip the sign-in, setup is saved without Jira: the closing list names `devintern worker connect jira`, and running `devintern worker init` again offers the connection again. Without a terminal, `devintern worker init --non-interactive --tracker jira` with no token variables saves the setup and returns a `jira_authorize` next step (see [Worker setup](./worker-setup.md)).

To connect an existing worker, after `devintern worker login`:

```bash
devintern worker connect jira
```

The command opens the Atlassian approval page, waits, then saves the connection under `~/.devintern/credentials/`.

**Comments, status changes and other actions appear as the Atlassian account that approves the connection**, so your own account works. Teams that want them to read as DevIntern, or want the connection to outlive one person's access, can approve with a separate Atlassian user (it uses a Jira seat).

| Command                                           | What it does                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| `devintern worker connect jira`                   | Start the authorization and wait for the approval                          |
| `... --no-wait --json`                            | Print the URL and exit `2`; `nextSteps` has a `jira_authorize` command to run later |
| `... --status`                                    | Finish a recorded authorization (exit `0`; still waiting prints the URL again) |
| `... --complete '<address>'`                      | Finish from the address of the page Atlassian sent you to, when it did not load |
| `... --site <url>`                                | Pick the site when the account authorized several                          |
| `... --team <name>`                               | Connect one team (its own credential file)                                 |
| `... --api-token`                                 | Use the API token and ingest-URL webhook flow (for a relay without Jira sign-in) |
| `... --disconnect`                                | Delete the webhook, remove the relay route and delete the stored connection |

With several sites and no `--site`, a terminal asks you to pick; `--json` exits `2` with one `jira_site` step per site (run its command to finish, no new approval needed).

Which credential wins: a team's OAuth connection, then the team's `JIRA_<TEAM>_*` token, then the workspace's OAuth connection, then `JIRA_*`. The connected site's URL is used for ticket links. Tokens refresh through the relay; if Atlassian revokes the grant (or 90 days pass unused), `devintern worker doctor` reports it and `devintern worker connect jira` authorizes again.

On a relay without Jira sign-in, the command says so and uses the API-token flow instead.

### Instant pickup with a webhook

Connecting also registers one Jira webhook for you, so changes reach the worker at once and nobody has to set up a webhook in Jira admin. It covers issue created, issue updated and comment created in your project keys: the projects in the team's (or `[defaults]`) `task_query`, else `JIRA_DEFAULT_PROJECT_KEY`, else the projects under `[trackers.jira.projects]`. Connecting again keeps the webhook when the projects did not change and replaces it when they did.

Jira expires webhooks after 30 days. The running worker renews any that expire in under 10 days at startup and once a day, and `devintern worker doctor` shows the expiry. If registering or renewing fails, the worker logs it, keeps polling as before, and doctor warns; fix the cause and run `devintern worker connect jira` again. `--disconnect` deletes the webhook first. A site with no project key to filter on connects without a webhook.

## Use an API token

Use an API token if you prefer one over OAuth, use `--no-relay`, or your relay has no Jira sign-in. In the `devintern worker init` wizard, choose **Use an API token**. For runs without a worker, run `devintern init` in the repository root, then set these in this repository's env file (`~/.devintern/env/<repo>.env`, created by `devintern init`):

| Variable                   | Required | Description                                                                                  |
| -------------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `TASK_TRACKER`             | No       | `jira` (the default when unset)                                                              |
| `JIRA_BASE_URL`            | Yes      | Your site URL without a trailing slash, e.g. `https://your-org.atlassian.net`                |
| `JIRA_EMAIL`               | Yes      | Email of the Atlassian account that owns the API token                                       |
| `JIRA_API_TOKEN`           | Yes      | API token from [Atlassian API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) |
| `JIRA_DEFAULT_PROJECT_KEY` | No       | Default project key (e.g. `PROJ`); `devintern worker init` uses it to seed a routing rule     |

## Run a task

```bash
devintern PROJ-123 --create-pr
devintern PROJ-123 PROJ-124 --create-pr                       # several issues in order
devintern --query "project = PROJ AND status = 'To Do'" --create-pr   # JQL batch
```

`--jql` is a deprecated alias for `--query`. Use `--skip-clarity-check` to skip the feasibility check and `--skip-comments` to skip all comments and status transitions for a run.

DevIntern posts a comment for the feasibility assessment, a completed or incomplete implementation, and story-point estimates. For AI estimation (`--estimate`, `story_points_field`), see [Story Points Estimation](./story-points-estimation.md).

The pull request appears in the issue's **Web links** (needs the **Link issues** permission and issue linking enabled in Jira).

## Status mapping

Configure transitions under `[trackers]` in `~/.devintern/workspace.toml`, keyed by the project key (`PROJ` in `PROJ-123`). Status names must match your workflow exactly; omit a field to skip that transition.

```toml
[trackers.jira.projects.PROJ]
in_progress_status = "In Progress"
todo_status = "To Do"
pr_status = "In Review"
story_points_field = "customfield_10016"
```

| Field              | When it is applied                                     |
| ------------------ | ------------------------------------------------------ |
| `in_progress_status` | Implementation starts (after the feasibility check)    |
| `pr_status`         | A pull request is created                              |
| `todo_status`       | The run is incomplete, fails, or hits the turn limit   |


## Worker notes

- The [worker](./worker.md#polling-mode) uses your JQL as `[defaults].task_query`. Moving issues to `pr_status` removes them from a `status = 'To Do'` query; the worker also marks PR'd issues as actioned so they are not re-implemented. See [Tickets already actioned after a PR](./worker-troubleshooting.md#tickets-already-actioned-after-a-pr).
- For instant pickup and sign-in without an API token, run `devintern worker connect jira`. See [Connect with OAuth](#connect-with-oauth-jira-cloud). With `--api-token` it prints an ingest URL to paste into a Jira admin webhook instead. See [Relay](./relay.md).
- OAuth needs the DevIntern relay, both to connect and to renew the token about hourly. With `--no-relay`, or a relay without Jira sign-in, use an API token; a saved OAuth connection cannot renew its token while the relay is unreachable.

## Troubleshooting

| Symptom                                      | Fix                                                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `worker doctor` says Jira needs to be authorized again | Atlassian revoked the grant, or it went unused for 90 days. Run `devintern worker connect jira` (add `--team <name>` for a team), approve again, and restart the worker. |
| The approval page says an admin must approve the app, or the site is not listed | Your Atlassian organization restricts third-party apps. Ask an Atlassian admin to allow the DevIntern app, or approve with an account that can; until then use an API token. |
| `Jira sign-in isn't available on this relay yet` | The relay has no Jira sign-in. Use `devintern worker connect jira --api-token`, or ask the relay's operator to enable it. |
| `Missing required JIRA environment variables` | Set `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` in `~/.devintern/env/<repo>.env`.                                    |
| `Issue not found`                            | Check the key, that `JIRA_BASE_URL` is your Cloud site, and that `JIRA_EMAIL` owns the token.                         |
| 401 error                                    | The token is invalid or revoked, or `JIRA_EMAIL` is not the token owner. Create a new token.                          |
| 403 error                                    | Your account lacks permission on the project; ask a Jira admin for browse, comment, or transition rights.            |
| Status transition failed (warning)           | The name in `[trackers]` does not match your workflow, or the transition is not allowed from the current status. The run continues. |
| `Could not download attachment …` (warning)  | The run continues and the agent gets the original link instead of the file. For HTTP 403 or 404, check that the connected Jira account can open the attachment. |
| JQL returns no issues                        | Test the query in Jira's issue search; quote values with spaces (`project = "My Project"`).                           |
| Description formatting looks wrong           | Jira's rich text (ADF) is converted to Markdown; simplify unusual formatting in the issue.                            |
