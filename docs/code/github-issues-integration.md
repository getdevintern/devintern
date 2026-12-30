---
title: "Implement GitHub Issues with DevIntern Code"
sidebarLabel: "GitHub Issues Integration"
description: "Fetch GitHub issues, track status labels, implement with your coding agent, and open the PR in the same repository."
section: "Automation"
order: 5
sidebarHidden: true
dateModified: 2026-12-25
tags: ["github", "github-issues", "devintern/code", "integration"]
---

# Implement GitHub Issues with DevIntern Code

DevIntern Code reads a GitHub issue (body, labels, comments, embedded files), checks that it is clear enough to implement, tracks progress with status labels, runs your coding agent, opens a pull request in the same repository, and posts the result back on the issue.

For PR review automation, use the [worker](./worker.md) with the [relay](./relay.md). Self-hosted webhooks are an advanced alternative: [GitHub Webhooks and PR Automation](./github-integration.md).

## Prerequisites

- `@getdevintern/code` installed and a Git repository for your project
- A [GitHub sign-in](./configuration.md#sign-in-with-github-recommended), or a GitHub token: fine-grained limited to this repository with **Contents**, **Pull requests**, and **Issues** set to Read and write and **Metadata** Read, or classic with the `repo` scope. See [Token permissions](./configuration.md#github-authentication) for the links

## Setup

Set in the workspace `.env` (`~/.devintern/.env`, written by `devintern worker init`) or, for one repository, its env file (`~/.devintern/env/<repo>.env`, created by `devintern init`):

| Variable               | Required | Description                                                                         |
| ---------------------- | -------- | ----------------------------------------------------------------------------------- |
| `TASK_TRACKER`         | Yes      | `github`                                                                            |
| `GITHUB_TOKEN`         | No       | Personal access token. Leave it unset to [sign in with GitHub](./configuration.md#sign-in-with-github-recommended)   |
| `GITHUB_REPO`          | Yes      | Repository whose issues you implement, as `owner/repo`. `devintern init` and `devintern worker init` take it from your `origin` remote and ask only when `origin` is not on GitHub, has issues disabled, or cannot be read. To use another repository, set it here or run a first setup with `devintern worker init --customize`. When it differs from every worker repository, `worker init` and `worker doctor` show an info line ("Tickets come from …, PRs go to …"): fine if intended, otherwise a typo to fix |
| `GITHUB_STATUS_LABELS` | No       | Comma-separated status labels (e.g. `To Do,In Progress,In Review`); on each transition the others are removed |

Customer-owned GitHub App credentials (`GITHUB_APP_ID` + private key) cannot replace a GitHub sign-in or `GITHUB_TOKEN` for this tracker. See [GitHub authentication](./configuration.md#github-authentication).

## Run a task

Pass an issue number, `#number`, or full URL:

```bash
devintern 123 --create-pr
devintern https://github.com/acme/webapp/issues/123 --create-pr
```

Batch runs use [GitHub search qualifiers](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests), automatically scoped with `repo:owner/repo is:issue` (if you add your own `repo:`, add `is:issue` too). The first 100 matches run in sequence; GitHub search is limited to 30 requests per minute.

```bash
devintern --query "is:open label:bug" --create-pr
```

Files uploaded to GitHub and embedded in the issue description or comments are downloaded for the agent; if a download fails, the agent gets the original link. Files over 100 MB, beyond 500 MB in total per run, or not downloaded within 5 minutes are skipped with a warning. Use `--skip-clarity-check` to skip the feasibility check and `--skip-comments` to skip comments and label changes. `--estimate` posts a comment only (GitHub has no estimate field); see [Story Points Estimation](./story-points-estimation.md).

## Merging closes the issue

A pull request in the issue's own repository starts with `Closes #123`, so GitHub links it to the issue and closes the issue when the pull request is merged. The issue stays open when:

| Case | What the description says |
| --- | --- |
| The run finished only part of the issue | `Part of #123`. Close the issue yourself when the rest is done |
| The pull request is in another repository | `Task owner/repo#123`, and DevIntern comments on the issue with the link |
| The pull request targets a branch other than the default one, for example a stacked pull request | `Closes #123`, which GitHub ignores until the pull request targets the default branch |

To keep an issue open after a merge, remove the `Closes` line from the description first. To close issues when the pull request is opened instead, set `pr_status` to `closed` (see [Status mapping](#status-mapping)).

## Public repositories

Anyone can write on a public repository, so DevIntern limits which issue text reaches your agent. Private repositories are not filtered.

| Text | What the agent gets |
| --- | --- |
| Comments | Only those by people with write, maintain, or admin access, and bots listed in `GITHUB_TRUSTED_BOTS`. The agent is told how many were left out. A comment by anyone else does not retry an incomplete task |
| Issue by someone with write access | The title and description as they are now |
| Issue by anyone else | The title and description accepted when someone with write access (or a trusted bot) applied the trigger label |

The trigger label is the `label:` in your task query (`task_query`, or `--query`), or `devintern` if the query has none. If your queries name several labels, applying any one of them confirms the text.

A trigger label applied by anyone else does not count. That includes labels added by an issue template (GitHub records them as the author's own), by triage users, and by bots not in `GITHUB_TRUSTED_BOTS` (such as `github-actions[bot]`). If only they applied it, DevIntern holds the issue: remove the label and apply it yourself.

If an outsider's description is edited after the label was last applied, or their title is changed by someone without write access, DevIntern does not run the task and comments on the issue. Check the new text, then remove the label and apply it again. `--force` does not override this.

`--estimate` and scheduled estimations are stricter: they skip an outsider's issue unless someone with write access has applied the trigger label from `task_query` (or `devintern`), even if nobody edited it. Labels in the estimation query do not count, and no comment is posted.

The description check counts every edit, including your own. If DevIntern cannot check someone's access, it treats their text as untrusted.

## Status mapping

GitHub has no workflow states, so statuses map to labels. Create the labels in the repository, then configure them under `[trackers]` in `~/.devintern/workspace.toml`, keyed by `owner/repo`. A status of `closed` or `done` closes the issue instead.

```toml
[trackers.github.projects."acme/webapp"]
in_progress_status = "In Progress"
todo_status = "To Do"
pr_status = "In Review"
```

| Field              | When it is applied                                   |
| ------------------ | ---------------------------------------------------- |
| `in_progress_status` | Implementation starts (after the feasibility check)  |
| `pr_status`         | A pull request is created                            |
| `todo_status`       | The run is incomplete, fails, or hits the turn limit |

Also list all of these labels in `GITHUB_STATUS_LABELS` in the env file (see [Setup](#setup)). Without it, DevIntern adds the new label but never removes the old one, so an issue ends up with both "In Progress" and "In Review".

```bash
GITHUB_STATUS_LABELS=To Do,In Progress,In Review
```

## Worker notes

- A typical worker query is `is:open label:intern`. Label transitions do not remove your trigger label, so the worker's local actioned marker is what stops a PR'd issue from being re-implemented. See [Tickets already actioned after a PR](./worker-troubleshooting.md#tickets-already-actioned-after-a-pr).
- `devintern worker connect github` pairs the repository with the relay for instant PR events.

## Troubleshooting

| Symptom                                          | Fix                                                                                     |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `Missing required GitHub environment variables`  | Set `GITHUB_REPO`, and sign in with GitHub or set `GITHUB_TOKEN`. An App ID and key are not enough.                  |
| `Label "In Progress" not found in the repository` | Create the label (Issues → Labels) or change the names in `[trackers]`; the error lists existing labels. |
| "DevIntern held this task"                       | The issue changed after it was labeled, or the label came from someone without write access. Remove and re-apply the trigger label. See [Public repositories](#public-repositories). |
| A comment is ignored on a public repository      | Its author needs write access to the repository.                                         |
| Old status labels pile up                        | Set `GITHUB_STATUS_LABELS` to the full list of status labels.                            |
