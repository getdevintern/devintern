---
title: "Delivery Report"
sidebarLabel: "Delivery Report"
description: "Use when you need to show a client or manager what DevIntern delivered in one repository in a month or date range, as a Markdown document with pull requests and tickets."
section: "Automation"
order: 4.15
dateModified: 2026-12-29
tags: ["report", "client", "pull-requests"]
---

# Delivery Report

`devintern worker report` prints what DevIntern delivered in one repository as a Markdown document you can hand to a client or manager. It lists the pull requests that merged, those waiting for review, and those closed without merging. Nothing is sent anywhere, and the worker does not have to be running.

```bash
devintern worker report --repo web --month 2026-12
devintern worker report --repo web --since 2026-12-01 --until 2026-12-15 --output december.md
```

```markdown
# web: delivered in December 2026

14 pull requests merged for requested work, for 11 tickets. 2 fixed errors found by monitoring. 9 were scheduled maintenance. 2 are waiting for review.

## Requested work

| Date | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Dec 3 | Show the invoice total in the customer's currency | [WEB-118](https://...) | [#412](https://...) |

## Error fixes

| Date | Change | Pull request |
| --- | --- | --- |
| Dec 5 | Handle an empty cart at checkout | [#418](https://...) |

## Scheduled maintenance

| Date | Change | Pull request |
| --- | --- | --- |
| Dec 8 | Repair a flaky test | [#421](https://...) |
```

The report has no run details, models, tokens, or failures; those are in [`devintern worker stats`](./dashboard.md#read-dashboard-data-from-the-command-line). It makes no claim about time or money saved. To report a problem with DevIntern itself, use [`devintern report`](./reporting-bugs.md).

## Options

| Option | Effect |
| --- | --- |
| `--repo <name>` | The `[[repos]]` name. Required when the workspace has more than one repository. |
| `--month YYYY-MM` | One calendar month. Cannot be combined with `--since` or `--until`. |
| `--since <date>`, `--until <date>` | First and last day as `YYYY-MM-DD`, both included. `--until` defaults to today. Without a period, the report covers the last 30 days. |
| `--tz <zone>` | IANA timezone that decides where a day starts and ends, for example `Europe/Berlin`. Default: the zone of this machine. |
| `--output <file>` | Write to a file instead of stdout. An existing file is kept unless you add `--force`. |
| `--offline` | Do not ask the code host for titles. |
| `--json` | Print the same data as one JSON object with `schema` (`devintern.worker-report`) and `version` (1). Each row has a `kind` (`requested`, `error_fix`, or `maintenance`), and `counts.mergedByKind` has the merged pull requests of each kind. |
| `--workspace <path>` | Use this `workspace.toml` or its directory. |

## What is counted

- **Merged**: pull requests whose merge time falls in the period, listed by why the work was done:
  - **Requested work**: tickets, tasks people added, and suggestions of an [automation](./automations.md) that a person chose to delegate. Work whose origin is not known is listed here too.
  - **Error fixes**: fixes for errors found by an [error monitor](./sentry-integration.md).
  - **Scheduled maintenance**: pull requests of automation runs, and of tasks those runs queued by themselves.
- **Waiting for review**: pull requests that are open now. Left out when the period has already ended.
- **Closed without merging**: pull requests the worker saw closed in the period.

When all merged work was requested, there is one list with the heading "Merged". Later work on a pull request, such as a CI repair, does not move it to another list.

Only pull requests opened by DevIntern are listed. The worker records merges and closes while it runs, so start it once before you create a report if it was stopped for a while.

## Titles and tickets

Titles come from GitHub, GitLab, or Bitbucket, read with the repository's own credentials. A ticket is shown only when the work came from your task tracker and the pull request itself names the ticket. Automation runs, error fixes, and tasks added without a tracker have no ticket and do not add to the ticket count. Pull requests of [confidential tasks](./configuration.md#confidential-tasks) appear as "Confidential change", without a ticket.

If a title cannot be read, the row says `Pull request #412` and has no ticket. The report is still complete, and a line on stderr says how many titles are missing and why. Check the repository's token with `devintern worker doctor`.
