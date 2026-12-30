---
title: "Relay (Instant Events)"
sidebarLabel: "Relay & Connections"
description: "Use when the worker should receive PR and tracker events in seconds through the DevIntern relay instead of polling or self-hosted webhooks."
section: "Automation"
order: 5
dateModified: 2026-12-28
---

# Relay (Instant Events)

`devintern worker connect` pairs your worker with the DevIntern relay. Webhooks from GitHub, GitLab, Linear, Asana, Trello, Azure DevOps, Jira, and Sentry reach DevIntern's ingest, are reduced to reference envelopes, and your worker picks them up within seconds instead of waiting for the next poll. You need no public endpoint and no tunnel.

If the relay is unreachable, the worker's regular [polling](./worker.md#polling-mode) keeps running, so an outage affects latency only. Every envelope is deduplicated, so relay delivery and polling never run the same work twice.

While the relay is healthy, the worker checks paired GitHub repositories for PR feedback and `@mentions` only every 30 minutes, as a safety net. GitHub repositories that are not paired are still checked at the normal poll interval, and the worker log names them.

## Quick start

```bash
devintern worker login github   # sign in for the worker workspace (or google, x, email)
devintern worker connect   # pair every GitHub and GitLab repository in the workspace
devintern worker service install   # (re)start the worker; it connects to the relay alongside polling
```

`devintern worker init` pairs automatically once you are signed in (add `--no-relay` to skip), and `devintern worker login` pairs right after every sign-in, so `worker connect` is mainly for repositories you add later. Authorize any GitHub App URL the CLI prints. GitLab hooks are created and tested automatically when the token has Maintainer or Owner access. Run `worker connect` again after adding repositories, or to repair or rotate a registration.

If you gave the DevIntern AI App access to **All repositories**, GitHub repositories you add to `workspace.toml` later, including newly created ones, are verified automatically when the worker starts or reloads its config, and `devintern worker connect github` finishes without opening the browser. A repository under a different GitHub account or organization still needs one more `devintern worker connect github` to authorize the App there.

For trackers, set the tracker credentials (see the table below), then run `devintern worker connect <tracker>`.

## Commands

| Command                                        | Description                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `devintern worker connect`                     | Connect every GitHub and GitLab repository in the workspace              |
| `devintern worker connect github`              | Verify every unpaired GitHub repository through the DevIntern AI App, then [sign in with GitHub](./configuration.md#sign-in-with-github-recommended) unless `GITHUB_TOKEN` is set (`--pat` skips the sign-in, `--reauthorize` repeats it, `--team <name>` signs in for one team). With GitHub Issues and no GitHub-hosted repository, it only signs in |
| `devintern worker connect gitlab`              | Install or rotate managed hooks for all configured GitLab projects        |
| `devintern worker connect gitlab --disconnect` | Delete remembered GitLab hooks and routes; keep polling                   |
| `devintern worker connect linear`              | Authorize Linear with OAuth (`--api-key` registers a webhook instead)     |
| `devintern worker connect asana`               | Register an Asana webhook for task events                                 |
| `devintern worker connect trello`              | Register a Trello webhook for card events                                 |
| `devintern worker connect azure-devops`        | Register work item service hooks                                          |
| `devintern worker connect jira`                | Authorize Jira Cloud with OAuth and register its webhook (`--api-token` prints the manual webhook steps, for a relay without Jira sign-in; `--disconnect` removes it) |
| `devintern worker connect sentry`              | Install the DevIntern Sentry integration and add auto-fix projects (`--token` uses an auth token instead; `--disconnect` [removes the connection](./sentry-integration.md#disconnect)). With the integration, new issues are picked up right away. See [Sentry Auto-fixes](./sentry-integration.md#instant-issue-events) |
| `devintern worker connect datadog`             | Add Datadog services as auto-fix monitors with an access token. Polls only; the relay is not used. See [Datadog Auto-fixes](./datadog-integration.md#setup) |
| `devintern worker connect status`              | Show relay status and repositories still awaiting verification            |
| `devintern worker connect <target> --takeover` | Move registrations another worker on your account serves to this worker. See [Multiple workers](#multiple-workers-on-one-account) |

## Connecting a tracker again

Running `devintern worker connect` again for `linear --api-key`, `asana`, `trello`, or `azure-devops` is safe. It looks for a webhook that already delivers to this workspace's relay URL before creating one:

| The tracker has | What `connect` does |
| --------------- | ------------------- |
| No webhook for the URL | Creates it (`registered`) |
| A working webhook | Keeps it (`already registered`). For Linear it also renews the signing secret |
| A disabled webhook, or only one of the two Azure DevOps service hooks | Turns it back on, replaces it, or adds the missing one (`repaired`) |
| Several webhooks for the URL, for example from an older CLI | Keeps one and lists the others, so you can delete them. It never deletes a working webhook |

Webhooks for another board or project, such as one you connected before changing `TRELLO_DEFAULT_BOARD_ID`, are left alone. Trello and Asana only show webhooks created with the same API token, so delete the old webhook yourself when you change tokens.

## Pairing GitHub without a terminal

`devintern worker connect github` prints the GitHub App install URL and waits up to 10 minutes for you to approve it. A coding agent or SSH session that cannot wait splits this in two. `devintern worker login --complete` already runs the first half after signing in (its `relay` field; see [Signing in without a terminal](./worker-setup.md#signing-in-without-a-terminal)); to run it yourself:

```bash
devintern worker connect github --no-wait --json   # prints the install URL and exits 0
# open the URL in any browser and approve the App, then:
devintern worker connect github --status --json    # finishes local registration when approved
```

| Flag        | What it does                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------- |
| `--json`    | Print one JSON document on stdout; progress text goes to stderr. Works for every target            |
| `--no-wait` | Start the pairing, print the install URL, and exit. Repositories under an existing installation are verified without a browser |
| `--status`  | Check the pending pairing or GitHub sign-in once (alias `--resume`). Also finishes one whose wait was interrupted |

Once the pairing is done, the same two commands cover the GitHub sign-in: `--no-wait` prints the URL to approve and exits, and `--status` stores the sign-in once it is approved.

With several GitHub accounts, each needs its own approval: run `--no-wait`, approve, `--status`, then repeat until nothing is left.

`--json` prints `{"schema": "devintern.worker-connect", "version": 1, "target", "result", ...}`. `result` is `connected` (exit 0), `disconnected` (exit 0: `connect jira --disconnect` or `connect sentry --disconnect` removed the connection, or there was none; the document has only `target` and `result`, plus `warnings` when Sentry monitors are left without a credential), `polling_only` (exit 0: `connect gitlab` on Free for public repositories, where the relay serves no GitLab project; `code` is `public_repos_only` and `warnings` names the projects, which use polling), `pending` (exit 0: `pairing` has `id`, `state`, `installUrl`, `expiresAt`, and, when the relay provides them, `authorizeUrl` and `appInstalled`; `nextSteps` lists the URL to open (the `authorizeUrl` when the App is already installed) and the `--status` command; `connect github --status` on a GitHub sign-in that is not approved yet is also `pending`, with an `authorization` object, a `github_authorize` step, and no `pairing`), `action_required` (exit 2: nobody is signed in, `code` is `not_signed_in`, and `nextSteps` holds the `devintern worker login github --no-wait --json` command; or `connect github` / `connect linear` / `connect jira` / `connect sentry` is waiting for approval, with an `authorization` object and a `github_authorize` / `linear_authorize` / `jira_authorize` / `sentry_authorize` step; `connect jira` with several sites and no `--site` lists `jira_site` steps, and `connect sentry` without `--project` lists `sentry_project` steps with `code` `sentry_project_required`; or `connect github` could not ask the relay whether it offers GitHub sign-in and the workspace has no usable credential, with `code` `github_oauth_unknown` and a `github_authorize` step whose command starts the sign-in, or finishes it with `--status` when one is pending; any ownership conflict from the same run stays in `conflicts` with its `takeover` step after `github_authorize`), or `failure` (exit 1: `error` and often a `code` such as `pairing_expired`, `no_pending_pairing`, `relay_unauthorized`, `relay_unavailable`, or `registration_owned_by_other_worker`). A connected `jira` or `sentry` document reports `credential.kind` (`oauth` or `api-token`) and, for Jira OAuth, the `site` and `account` that comments and transitions appear as. A connected `github` document reports `credential.kind` (`oauth` or `pat`) and, for OAuth, the `login` that pull requests appear as; when the relay has no GitHub sign-in, or could not be asked and the workspace has a credential, it has a `warnings` entry instead. With a current relay every document also has `workerId`, this worker's relay identity. A `registration_owned_by_other_worker` result lists `conflicts` (`kind`, `key`, optional `team`, `ownerWorkerId`, `ownerLabel`, and `lastSeenAt` as an ISO timestamp) and a `takeover` next step. When `connect github` also has to sign in, the same document has the `authorization` and a `github_authorize` step before `takeover`, and `result` is `action_required` (exit 2) until a person approves (`--status` on an unapproved sign-in: `pending`, exit 0). Once the workspace has a usable credential (`GITHUB_TOKEN` or a stored sign-in; a customer-owned GitHub App is not one on a relay-paired workspace), `result` is `connected` (exit 0) with `credential` (and `login` for OAuth), `code` `registration_owned_by_other_worker`, `conflicts`, a `warnings` entry, and the `takeover` next step: the credential works for polling and pull requests, while only the events are with the other worker. Without a credential, the result stays `failure` (exit 1), or `action_required` while the sign-in is still open. Every next step has `id`, `message`, and `command` (for the page to open, `command` and `url` are the address). `devintern worker connect` with no target returns one document with a `targets` array and every target's `nextSteps` at the top level. Treat an unknown `result` as not finished.

## Environment variables

| Variable              | Required | Description                                                                    |
| --------------------- | -------- | ------------------------------------------------------------------------------ |
| (signed-in session)   | Connect  | Run `devintern worker login` first; stored in `~/.devintern/state/code/.auth-session.json` |
| `LICENSE_KEY`         | Worker   | Automation license for unattended runs; not needed during the [Worker Pilot](./worker.md#worker-pilot-and-licenses) or for [public repositories](./worker.md#free-for-public-repositories) |
| `WORKER_RELAY_URL`    | No       | Relay base URL (default `https://relay.devintern.com`)                         |

Each target uses the credentials you already set for that tracker, code host, or error monitor. They are listed on its integration page.

| Target         | Required env vars                                               | Notes                                                    |
| -------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| `github`       | None (OAuth); `GITHUB_TOKEN` to use a token                     | Repositories come from `workspace.toml`                  |
| `gitlab`       | `GITLAB_WEBHOOK_ADMIN_TOKEN` or a usable code-host token        | Maintainer/Owner; GitLab.com and Self-Managed            |
| `linear`       | None (OAuth); `LINEAR_API_KEY` with `--api-key`                 | [Authorizes the app](./linear-integration.md#connect-with-oauth-recommended), or creates the webhook |
| `asana`        | `ASANA_API_TOKEN`, `ASANA_DEFAULT_PROJECT_GID`                  | Webhook scoped to that project                           |
| `trello`       | `TRELLO_API_KEY`, `TRELLO_API_TOKEN`, `TRELLO_DEFAULT_BOARD_ID` | Webhook scoped to that board                             |
| `azure-devops` | `AZURE_DEVOPS_ORG`, `AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_PROJECT`  | Work item create/update service hooks                    |
| `jira`         | None (OAuth); `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` with `--api-token` | [Authorizes the app](./jira-integration.md#connect-with-oauth-jira-cloud), or you paste the printed ingest URL into Jira admin webhooks |
| `sentry`       | None (integration); `SENTRY_AUTH_TOKEN` with `--token`          | Instant issue events need the [integration](./sentry-integration.md#instant-issue-events) (sentry.io only) |

The worker still needs the normal tracker credentials to fetch ticket bodies after an envelope arrives. Markdown tasks are local files and need no relay.

### Multi-team workspaces

`devintern worker connect linear --team growth` uses that team's credential layers (`env_file`, inline `[teams.env]`) and makes a separate connection for the team: a Linear OAuth approval, or with `--api-key` (and for other trackers) a stable ingest URL. `--team` is optional when exactly one team uses the tracker, and required when several do. With `github` it signs in with GitHub for that team. It is not accepted for `gitlab` or `status`. A shared `.env` may namespace credentials as `<TRACKER>_<TEAM>_<SETTING>`, for example `JIRA_PLATFORM_API_TOKEN` for team `platform`. Team-scoped registration needs an up-to-date relay; older relays return an actionable error.

## What the relay sees

An envelope is normally a reference, not a payload:

```json
{
  "source": "github",
  "eventType": "pr.review_submitted",
  "repo": "acme/webapp",
  "ref": { "pr": 142 },
  "deliveryId": "gh-delivery-uuid",
  "ts": "2026-07-03T10:00:00Z"
}
```

The relay never receives diffs, file contents, ticket bodies, comment text, CI logs, agent prompts or output, or credentials, except with OAuth and the Sentry integration: with [GitHub](./configuration.md#sign-in-with-github-recommended), [Linear](./linear-integration.md#connect-with-oauth-recommended) and [Jira Cloud](./jira-integration.md#connect-with-oauth-jira-cloud) the token exchange and refresh pass through the relay (it keeps the OAuth app's secret but no tokens it can read), Linear registration passes Linear tokens too, and delegation events carry Linear's agent guidance and prompt context. The [Sentry integration](./sentry-integration.md#setup-with-the-integration)'s token exchange and refresh pass through the relay the same way. So that an outage does not force you to sign in again, the relay holds the last refresh response for up to 7 days, encrypted with a key derived from the refresh token on your worker, which the relay does not keep. When an envelope arrives, the worker fetches the real data with your local credentials and runs everything on your machine.

- **GitHub** uses the central DevIntern AI App. Its private key never reaches the worker; the worker reads and writes with your GitHub sign-in or its local `GITHUB_TOKEN`, so customer-owned App credentials are ignored in this mode. Connections created before verified pairing need `devintern worker connect github` once more.
- **GitLab** hooks are created with your local token, which stays on your machine. Self-Managed instances need only outbound HTTPS to `relay.devintern.com`.
- **Sentry** envelopes carry only ids: the organization, project, and issue, for example `"ref": { "org": "acme", "project": "api", "issueId": "1001" }`. No titles, stack traces, or event data.
- **Linear**, **Asana**, **Sentry**, and **Jira with OAuth** deliveries are signature-verified. **Trello**, **Azure DevOps**, and **Jira with `--api-token`** deliveries are authenticated by the unguessable ingest URL, so keep it secret.

Pairing state and this worker's relay identity are stored in owner-only `~/.devintern/state/code/relay.json`.

## How events are handled

- Reviews on the agent's own PRs are addressed automatically, as in polling mode.
- PR comments and reviews that mention `@devintern-ai` are acted on, on any PR, only for users with push access. See [Mention the bot on any PR](./pr-follow-up.md#mention-the-bot-on-any-pr).
- Tracker events re-run your configured ready-tasks query before acting, so "ready" still means what your query says. A Linear issue [delegated to DevIntern](./linear-integration.md#delegate-an-issue-to-devintern) runs without that check.
- Sentry issue events make the matching [error monitor](./sentry-integration.md#instant-issue-events) poll right away.
- GitLab events are hints: the worker re-fetches MR, discussion, and CI state before acting.

## Multiple workers on one account

Each worker workspace has its own relay identity, created the first time it runs `devintern worker connect` or starts with a current CLI. Its label is the hostname plus a short hash of the workspace path, for example `build-01:ws-3f9a1c2e`. `devintern worker status` and the `worker doctor` Relay row show it.

A repository, GitLab project, or tracker registration (per team) belongs to one worker, and the relay delivers its events only to that worker, so two workers never both act on the same review or `@mention`. Events for registrations nobody owns go to every worker of the account, as before.

| Situation | What happens |
| --------- | ------------ |
| A second worker connects a repository another worker serves | `worker connect` reports `registration_owned_by_other_worker`, naming the other worker's label and when it last polled. For GitHub it still runs the [sign-in](#pairing-github-without-a-terminal) if this workspace has no GitHub credential, because pull requests and polling do not need the events. With a usable credential the result is `connected` (exit 0) with a warning and the `takeover` step; without one it fails until the sign-in is done |
| You want this worker to serve it instead | Run the same command with `--takeover`, for example `devintern worker connect github --takeover`. New events go to this worker; events already delivered to the old one stay there |
| The owning worker has not polled the relay for 7 days | Its registrations are free: another worker claims them without `--takeover`, and until then their events go to every worker |
| A worker connects or starts for the first time | It starts at the relay's current position and does not replay events buffered before it existed |

To move a workspace to a new host, stop the old worker, then run `devintern worker connect --takeover` on the new one.

### Upgrading from an older CLI

Workers on CLIs without relay identities keep receiving the account-wide event stream. Once any worker on the account has an identity, they receive only events no other worker owns, and their log shows a hint to upgrade. Upgrade every worker, then start each one (or run `devintern worker connect`): it claims the repositories and trackers its workspace connected, and `worker doctor` warns about any that another worker already serves.

## Signing in over SSH or mosh

On a remote host or in a container, run `devintern worker login github` (or `google`, `x`, `email`) and open the printed URL in a browser on your laptop or phone. After you sign in, the browser lands on a devintern.com page, and the waiting terminal finishes on its own. If the page asks for a code, enter the [confirmation code](./worker-setup.md#confirmation-code) shown in the terminal. This works over SSH, mosh, and `docker run -it`. For email, the printed address is a devintern.com page where you enter your email; open the link it sends anywhere. If the terminal keeps waiting (for example when the host cannot reach devintern.com), paste the address the browser landed on into it and press Enter.

With no terminal at all (a coding agent, a script, `docker exec` without `-it`), split it in two: `devintern worker login github --no-wait` prints the URL and exits, and `devintern worker login --complete` on the same host waits for the sign-in and finishes it. See [Signing in without a terminal](./worker-setup.md#signing-in-without-a-terminal).

You can also copy `~/.devintern/state/code/.auth-session.json` from a machine where you are already signed in.

## Troubleshooting

`devintern worker doctor` has a **Relay** row: `polling only` when you have not paired, the number of paired repositories, relay URL, this worker's label, and what it owns when you have, and a warning when a pairing is still pending, a workspace repository is not covered, or another worker serves one of this workspace's registrations. It reads local state as of the last connect, disconnect, or worker start, so it also works with `--offline`.

Without `--offline`, a paired workspace also gets a **Relay routes** row, which asks the relay whether it has a route for every GitHub repository, GitLab project, tracker webhook, and Linear, Jira, or Sentry connection set up here. A missing route is a warning while polling still picks up the work and a failure otherwise; the row names the `devintern worker connect` command that registers it. A route served by another worker is a warning with the `--takeover` command. It never blocks `devintern worker service install` or `devintern worker init`, because the worker starts without the route. The row is left out when the relay cannot be reached.

| Symptom | Fix |
| ------- | --- |
| App already installed: `--status` stays on "Waiting for the GitHub App authorization" and GitHub showed the App's settings page instead of an install | The App is already installed on that account but not linked to your DevIntern account yet, and saving its settings does not finish pairing. With a current relay, `connect` prints an authorize URL ("The DevIntern App is already installed on ..."): open it and approve once, and the pairing completes. The install URL is then only for changing which repositories the App can access. On an older relay, run `devintern worker connect github` again: it verifies repositories under an installation already linked to your account without a browser, and a repository not covered must be added to the installation's repository access first |
| `--status` fails with "session expired or invalid" (`relay_unauthorized`) | Sign in again with `devintern worker login <method> --no-wait`, then re-run `--status`. The pending pairing is kept |
| `--status` fails with "relay unavailable" (`relay_unavailable`) | The relay returned a server error or rate limit. Retry in a few minutes; polling keeps working meanwhile |
| `connect` reports `registration_owned_by_other_worker` (a failure, or a warning on a connected GitHub result), or doctor says a repository "is served by worker ..." | Another worker on your account owns it. Stop that worker or leave it be, or run the connect command again with `--takeover` to move it here. See [Multiple workers](#multiple-workers-on-one-account) |
| `connect` lists "Duplicates that deliver to the same URL" | Delete the listed webhooks where the message says. See [Connecting a tracker again](#connecting-a-tracker-again) |
| Asana events still do not arrive after `connect asana` says "already registered" | Delete that webhook (`DELETE /webhooks/<gid>` in the Asana API) and run `connect asana` again to create a new one |
| Worker log: "Another worker on this account uses per-worker relay routing" | This worker's CLI predates relay identities. Upgrade it and restart the worker |

## Availability

The relay requires a signed-in DevIntern account with automation access: an active [Worker Pilot](./worker.md#worker-pilot-and-licenses) or an automation license (Solo, Team, or Business, or a legacy server add-on). Every integration also works with plain polling if you prefer no DevIntern infrastructure.

On [Free for public repositories](./worker.md#free-for-public-repositories) the relay is included, with these limits:

- Only public GitHub repositories are connected and receive events; private ones are left out and reported as needing Solo or Team.
- GitLab projects cannot use the relay, public ones included. The worker polls them.
- Tracker events are delivered regardless of repository.
