---
title: "Worker Dashboard"
sidebarLabel: "Dashboard"
description: "Use when checking what the worker is doing, reading agent transcripts, diagnosing failed runs, retrying work, or delegating an ad-hoc task from the local dashboard."
section: "Automation"
order: 4
dateModified: 2026-12-28
---

# Worker Dashboard

The dashboard shows what the worker has been doing: current and past runs, agent transcripts, failures, and queued work. It starts with `devintern worker` at [http://localhost:4400](http://localhost:4400) on the worker machine.

| Page            | What it shows                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| **Overview**    | Worker health, active and queued work, recently finished tasks. The landing page.                              |
| **Inbox**       | Notifications: what needs you, and what DevIntern changed outside itself. See [Inbox](#inbox).                 |
| **Runs**        | Full run history, filterable by status, origin, and [outcome class](#why-a-run-did-not-succeed). Search finds runs by part of a ticket key, title, repository, automation id, or branch, or by PR number (`1222` or `#1222`). The search, filters, and page are part of the URL, so Back, reload, and bookmarks keep them. Open a run to follow its stages, read each agent transcript, open the task or PR, retry, or report a problem. A run about one of the agent's PRs also shows whether that PR is open, merged, or closed as of the worker's last check, and **View diff** opens [its changes](#read-a-pr-diff) for open and recently merged PRs. The feasibility check also shows the predicted size of the change (small: up to 150 changed lines, medium: up to 900, large: more) with its reason, and traits such as `ux` or `security`; both are only recorded and do not affect the run. |
| **Automations** | Recurring automations, estimations, and scheduled jobs, with **Run now** and **Try it once**. Without any, it offers the bundled [automation packs](./automation-packs.md#add-from-the-dashboard). |
| **Pull requests** | The agent's PRs, grouped by repository and switchable between **Open** (awaiting review, oldest first) and **Merged** (up to the 50 most recently merged, newest first), each with its task's title and linked to its ticket. The repository with the first PR in that order is listed first. Merges are recorded when the worker sees them, so PRs merged before this feature and PRs closed without merging are not listed. **Last activity** shows the worker's latest run on each PR (such as an auto-merge escalation or a CI fix), with its status and reason, and links to that run. **Diff** opens the changes, description, and comments in place; see [Read a PR diff](#read-a-pr-diff). |
| **Workspace**   | A read-only view of `workspace.toml`: routing, repositories, automations, [auto-merge rules](./pr-follow-up.md#auto-merging-safe-prs), credentials (key names only), and policy. |
| **Stats**       | Success rates, durations, **PRs merged** (agent PRs whose merge time falls in the window), and **When runs happen**, a weekday × hour heatmap. Use it to move automations into quiet hours, or [share your results](#share-your-results). Success and escalation rates and the median duration exclude auto-merge decisions and runs interrupted by a worker stop or restart (the work resumes in a new run); each is shown on its own line. Also breaks down [what each automation delivers](#compare-automations), [agent time and tokens](#agent-time-and-tokens), [PR outcomes by model](#pr-outcomes-by-model), and the [models of a routing split](#compare-the-models-of-a-split). |

## Check worker health

**Overview** shows:

- **Uptime, working window, and queue mix**: how long the worker has been up, when its working window opens or closes, and what is queued.
- **Active work**: runs in progress against `max_concurrency` and `max_concurrency_per_repo`. PR review, CI fix, and conflict runs count too. A repository can run one PR job on top of a full limit, and automations are outside the per-repo limit; both are listed next to the count, for example **8 / 8** and **+ 1 PR job**. **over capacity** means more jobs are recorded as running than the worker would start, usually runs left behind by a crash.
- **Agent harnesses**: your `AGENT_HARNESS` failover chain, which one is active, and any usage-limit window with its end time. A first limit detected only from message text reads **limit unconfirmed** and is rechecked after about 10 minutes. After a limit ends, a harness reads **quota unconfirmed** until a run on it succeeds.
- **Tracker sources**: when each team's tracker was last polled. A source that missed more than three poll intervals is flagged.
- **Advisor**: recurring problems found in your run history, such as an automation that keeps failing, with links to the runs. Dismiss one, mark it as fixed, reopen it, or discuss it here. **Worth trying** suggests automations and worker features that fit your repositories, and adds or enables one after you confirm, and the lines below it show what the automations you added delivered. See [Workspace advisor](./advisor.md).
- **Restart pending**: while `devintern worker restart --when-idle` waits for running jobs, a banner says how many jobs are finishing and that new work is held. Queued work resumes after the restart.
- **Automation source health**: when an error monitor such as Sentry or Datadog cannot be read, the header shows **N sources need attention** with a link to the details. See [Sentry integration](./sentry-integration.md#source-health-in-the-dashboard).

**Workspace** also says whether the running worker has applied the latest `workspace.toml`. A save that changes a [restart-only setting](./workspaces.md#editing-the-config-while-running) is rejected as a whole, and the page shows why.

### Follow active work

Each **Active work** row shows the task, repository, harness, attempt, current phase and step, and elapsed time. Select a row to open the run. When the worker is stopped or every harness is usage-limited, rows turn neutral because the runs are not advancing.

Below the running rows:

- **Waiting to retry**: tasks deferred in the last 48 hours, for example after a usage limit, with the reason.
- **Queued**: accepted work that has not started, such as ad-hoc tasks, dashboard retries, PR events, automations waiting for their repository's checkout, and PR jobs (shown as `owner/repo#N`) waiting for a free slot or for another job on the same PR. Expand a row for its details: task key, repository, who queued it, when, why it may be held back, and for ad-hoc tasks the prompt. Expanding an ad-hoc task that has not started shows **Cancel task**: confirm it and the task is withdrawn without starting. A running task is cancelled through `POST /api/tasks/:id/cancel` (the active-work view has no button yet); it settles cancelled and keeps its branch for a later resume. A task the worker has picked up but is holding (daily cap, memory, disk space, or a concurrency limit) stays listed with the reason and can be cancelled the same way; it settles cancelled right away. Tracker tickets waiting for the [open pull request limit](./workspaces.md#open-pull-request-limit) are listed too; they start by themselves and have no cancel button. `devintern worker queue` lists those tickets, but not other held tasks. Recently cancelled tasks are listed below the queue with who cancelled them and when. See [Cancel a running task](./delegation-control.md#cancel-a-running-task).
- **Recently finished**: the last five finished tasks with outcome and PR. **View all runs** opens **Runs**.

## Read a PR diff

On **Pull requests**, choose **Diff** on an open or merged PR to read its changes without leaving the dashboard. Switch between **Unified** and **Split** (narrow screens always use unified). Big files, lockfiles, and test files (`*.test.*`, `*.spec.*`, or under `test/`, `tests/`, or `__tests__/`) start collapsed. It is read-only: comment, approve, and merge on the code host.

The page opens with what the PR is about, whether it is open, merged, or closed, and the worker's latest activity on it with the full reason and a link to that run. When auto-merge left an open PR for a person, the reason is highlighted as what is waiting for you. A file path in the reason that is part of the diff opens that file. All of this comes from the worker's own records, so it shows even when the code host cannot be read. The title is left out when the worker does not know it.

Tick **Viewed** on a file to collapse it and count it in the progress line. The mark stays in this browser only, is not synced with the code host, and is cleared when the file's diff changes. For a file shown without a diff (binary or too large), only a change in its status or line counts clears it. Only the lines near the screen are rendered, so the browser's find (Ctrl+F) does not reach the rest of a long diff.

The PR's description and comments appear above the diff: conversation comments, review summaries (GitHub), and line comments with their file and line. GitLab system and internal notes are left out. The description starts open. With more than two comments, the comments start collapsed under their count, which also says how many reviews requested changes. Markdown is shown without raw HTML or images. If they cannot be read, the page says why and still shows the diff.

The worker reads all of this with the repository's own credentials:

| Host      | Needs                                                                    |
| --------- | ------------------------------------------------------------------------ |
| GitHub    | `GITHUB_TOKEN`, your GitHub connection, or your GitHub App               |
| GitLab    | The [GitLab code-host settings](gitlab-integration.md), including its token |
| Bitbucket | `BITBUCKET_TOKEN`                                                        |

Up to 300 files are listed, with at most 200 KB of diff per file and 2 MB per PR. Up to 200 comments are shown, oldest first, and very long text is cut. The page says which files are binary, too large, or not listed, and when text or comments are truncated. If it shows **Diff not available** or **Could not load the diff**, the message names the missing setting or the code host's response.

Anyone with [`read` access](dashboard-access.md) to the dashboard can see these diffs, descriptions, and comments, including those of private repositories.

## Inbox

The bell in the header shows how many notifications are unread; a `!` on the count means some of them need you. Open it for the latest items, or choose **Open inbox**. When something needs you, **Overview** also lists it in a **Needs you** block at the top, with the count split into what needs attention and what is waiting on review, for example **2 need attention · 5 waiting on review**.

| Tab                    | What lands there                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| **Needs you**          | Everything below that needs a human, plus exhausted retries, broken automations, and unreadable sources or credentials. |
| **DevIntern problems** | A DevIntern step failed (a likely DevIntern bug). The same error across runs shares one row, for example **Likely DevIntern bug: verify failed (×3)**. |
| **Waiting on review**  | Escalations: a review or merge rule held a PR for you, or the agent could not finish a task.     |
| **Activity**           | PRs DevIntern opened or auto-merged, and work a run delegated or tickets it filed.                |
| **All**                | Everything.                                                                                       |

Repeats of the same event share one row with a count such as **×88**, and the row comes back as unread when it happens again. Each row links to its run, PR, or ticket. On a delegated-work row, **Show spawned work** lists the child tasks and tickets with their current status. Its summary follows the PRs those tasks opened, for example **4/4 finished: 3 PRs merged, 1 PR open**, without marking the row unread again. A row with many links shows the first few; **Show all** lists the rest.

- **Mark read** clears the unread state. **Mark all read** does it for every row.
- **Resolve** closes a row you have dealt with. Rows also resolve on their own when the problem goes away, for example when a later run of the same task succeeds. Turn on **Show resolved** to see them again.
- **Mute** hides this row and every future notification from the same cause, and stops their delivery to your notification channels. Muting a daily PR row covers that repository's opened (or auto-merged) PRs on every day, including later ones. Use it for a known, noisy problem you do not want to hear about. Muted groups are listed at the bottom of the inbox with **Unmute**.

Open warnings from the [advisor](./advisor.md) share one row in **Needs you** and **All**, which leads to the **Advisor** section on **Overview**. It is not a notification: it does not count as unread, and it goes away when the findings are dismissed, marked as fixed, or resolved.

To get these on your desktop, in Slack, or at a webhook without keeping the dashboard open, see [Notifications](notifications.md).

## Why a run did not succeed

A run that failed, escalated, or was abandoned has an outcome class. The runs list shows it as a badge with the cause underneath, and **Class** filters by it. Open the run for a banner with the class, the step that failed, its error, and where the unfinished work went.

| Class                 | Meaning                                                                                  | What to do                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Waiting on review** | A review or auto-merge rule wants a human to approve, for example a version bump or a deny pattern. Nothing is broken. | Review the PR, then merge or close it.                                       |
| **Agent stopped**     | The agent could not complete the task: it gave up, tests kept failing, or the ticket was unclear. | Clarify the ticket or fix the blocker, then retry.                           |
| **DevIntern problem** | A DevIntern step failed rather than the agent's work: verification, git or worktree operations, PR creation, or a crash. | Retry. If it happens again, choose **Report problem** on the banner; the report is pre-filled with the step and error. |
| **Environment**       | Credentials, sign-in, network, a rate limit, a missing tool, or a code host that refuses the PR for a setup reason (for example missing code-host settings) stopped the run. | Fix the setup (see [Configuration](configuration.md)), then retry.           |

The banner also shows the work status: **Work saved on branch** (a retry continues from it), **Work kept in worktree** with its path on the worker machine, or **Work discarded** when the changes could not be saved. Runs from before this feature have no class, except escalated auto-merge runs, which show as **Waiting on review**.

## What a run delivered

In **Runs**, and under **Recent runs** of an automation, a succeeded run without a pull request says what it delivered, for example "Started 2 tasks, 1 suggestion" or "Filed 3 tickets". If it delivered nothing, the row shows the reason the agent gave, for example "Nothing to change: Main is green in CI", or a dash when there is none. A run that met only part of its goal starts with "Partly done". Open the run for the tasks, tickets, and suggestions themselves.

## Suggestions and follow-ups

A run of an [automation](./automations.md#suggestions-from-automation-runs) can list follow-up suggestions. The run page shows them as cards you can **Delegate**, **Discuss** with the assistant, or **Dismiss**, and the **Inbox** lists the open ones of all runs with the same actions. **Overview** shows how many are open and the first three, tasks first; choose one to open its run, or **Open inbox** / **View all** for the whole list. Tasks created from the run, whether from a card, an assistant proposal, or by the agent itself, are listed under **Follow-ups** with their status and PR link, and each of those runs shows "Sourced from run #N". Delegating and dismissing need `act` access.

## Agent time and tokens

**Stats** and each run page break agent work down by step, harness, and model: number of calls, total time, and input, cached input, cache write, and output tokens, with the most agent time first. Use it to find the steps worth moving to another model.

- Tokens are what the harness reported. Claude Code, Codex, Grok Build and OpenCode report them; calls to other harnesses show as unknown, not zero. A Grok Build run that was stopped before its turn ended reports no tokens. A line such as "Tokens reported for 410 of 507 calls" says how much the numbers cover. Runs recorded by older versions have no calls to show.
- **Cache write** is input written to the prompt cache, which can be a large part of a short session. Claude Code, Codex, Grok Build and OpenCode report it; Codex shows 0 when its model provider sends no count, and calls without the count show as unknown.
- Harnesses count cached input differently, so compare tokens within one harness. Codex's and Grok Build's input counts include cached input; Claude Code's and OpenCode's leave it out.
- **Approved**, on **Verify** rows, is the share of verification passes that approved the work, so you can judge a model change. Passes without a verdict, or that cannot be matched to one model, are left out.

## Compare automations

**By automation**, on **Stats**, shows what each automation did in the selected window: its scheduled and manual runs (with how many failed or escalated), the PRs they opened and how many of those merged, the ad-hoc tasks they started, and their total run time, longest first. Use it to decide which automations are worth their agent time. An automation without PRs can still be useful, because some deliver tasks or reports.

- Estimation sweeps, later runs on an automation's PR (CI fixes, conflicts, auto-merge), and runs interrupted by a worker stop are not counted.
- Automations you removed from the config stay listed while they have runs in the window.
- Select an automation to see its runs. **All runs** on an automation's own page opens the same list.

## PR outcomes by model

**Stats** compares the agent PRs opened in the window by the harness and model that implemented them: how many merged, closed, or are still open, the share that needed a CI fix or got review or mention feedback, verification rounds, and the median time from run start to merge. Every rate shows the number of PRs behind it. **PRs opened per week** shows when your default model changed.

- Models get different work, so pick a size (changed lines) and compare PRs of a similar size. The size is recorded when a PR is opened, and again when a GitHub PR merges. PRs from older versions have an unknown size.
- PRs whose model was not recorded are listed under **unknown model**, never under another model.
- **Average tokens per merged PR** covers every run on a PR, including runs a usage limit interrupted before it was opened, but not earlier failed attempts. It leaves out PRs where a call did not report its tokens. Compare it within one harness only.

## Compare the models of a split

PR outcomes also cover tasks you sent to a model on purpose, so a model that gets the hard work looks worse than it is. To compare models fairly, divide tasks between them with a [`split` rule](./agent-harness.md#choose-the-model-by-predicted-size-and-traits). **Stats** then shows a **Model split comparison** per rule, with only the tasks the split assigned in the window. It appears once a split has assigned a task, and a rule you removed keeps its recorded data.

- A task counts once, for the model it was first assigned, however many runs it had. **Switched** is the number of tasks that another model or agent implemented in the end, for example after a failover.
- Tasks that failed or opened no PR are counted under **No PR**.
- **First verify approved**, **Verify rounds**, and **Implementation** (median agent time spent implementing a task) cover finished tasks. The PR figures and token averages mean the same as in [PR outcomes by model](#pr-outcomes-by-model).
- With fewer than 30 finished tasks for any model of the rule, a note says there is too little data to compare. Another note says when the weights changed between the tasks.

## Retry a failed run

Fix the cause first (missing credentials, unclear task details, a temporary agent failure), then open the run and choose **Retry**. The worker queues a fresh attempt with the same routing and checks for queued retries every 5 seconds (`WORKER_RETRY_INTERVAL_SECONDS`). A run that already has an attempt queued or running cannot be retried again. The run's **Retry history** links each retry to the run it started, with that run's status (for example deferred on a usage limit), or shows "no run recorded yet" until one begins. A retry that fails before its run starts stays that way: check the worker log.

If the same task or PR was attempted again since, the older run links to the newest attempt and its PR. An automation run links only to re-runs started from its page, not to other runs of the automation. When that attempt succeeded or is still running, you can still retry, but the confirmation names it first.

Ad-hoc tasks from `devintern worker add` show **Re-queue task** instead. To answer a run that was blocked or handed back, type your decision in **Reply to the agent** before you confirm; the run page lists the replies sent so far under **Messages**. **Re-queue task** resumes the prior attempt on its existing branch rather than opening a second PR. It is also offered on a successful run that pushed its branch but failed to open the PR (for example on bad credentials); the re-queued run opens the PR from that branch. A fresh branch is used only when the old branch is gone or its PR was merged or closed. The worker also resumes an interrupted ad-hoc task once on its own at startup when there is work to resume. If a task cannot be re-queued, for example because its queue entry expired after 30 days, the run explains why; use `devintern worker add` to submit it again.

## Report a problem with a run

When a run fails in a way the output does not explain, or completes with the wrong result, open it and choose **Report a problem**. It files the same redacted bug report as `devintern report --run <id>`; see [Reporting Bugs](reporting-bugs.md#report-from-the-dashboard).

Missing credentials, usage limits, and failed verification checks are configuration issues, not DevIntern bugs. Fix those and retry. A run classed as a **DevIntern problem** shows **Report problem** on its banner instead, with the failing step and error already filled in.

For a problem that is not tied to one run, choose **Report a bug** at the bottom of the sidebar. It sends your environment, worker readiness, and recent worker logs, with no run attached. **Request a feature** opens a public GitHub issue form with your version filled in.

## Run an automation now

Open **Automations**, find the automation, and choose **Run now**. It runs through the same pipeline as a scheduled occurrence. Use it to run routine work early. To see a result without opening a pull request, choose **Try it once** instead, which also works for a disabled automation. See [Trying an automation first](./automations.md#trying-an-automation-first). Open an automation to read its prompt, schedule, next run, and recent runs.

An automation runs in its repository's base checkout, which only one job uses at a time. If the checkout is busy, the automation shows **Waiting for a slot** and starts on its own when the checkout is free.

**Automations** also lists other scheduled jobs, each with **Run now**:

- **Estimation**: your `[[estimations]]` story-point sweeps, with the usual skip rules. See [Story Points Estimation](./story-points-estimation.md).
- **Conflicts** (when `[workspace].conflict_resolution = "scheduled"`): opens the conflict-resolution window now, for the usual grace period (`WORKER_RESOLVE_WINDOW_GRACE_MINUTES`). The next scheduled window does not move.
- **Auto-merge** (when `[workspace].auto_merge = true`): checks every open agent PR now. The PR must still be green and conflict-free.

**Run now** and **Try it once** need a running worker. A standalone `devintern dashboard` lists automations but cannot run them.

## Delegate a task

Choose **New task** in the header to hand the worker a one-off task, the dashboard equivalent of [`devintern worker add`](delegation.md). Pick a registered repository (and, when several teams are fixed to it, the team whose credentials the run uses, like `--team`), give it a title, and describe the work in Markdown (up to 20,000 characters). The worker sees only this text, so [write a self-contained brief](delegation.md#write-a-self-contained-brief). Press <kbd>Ctrl</kbd>+<kbd>Enter</kbd> (<kbd>⌘</kbd>+<kbd>Enter</kbd> on macOS) to submit.

The task is queued and the running worker picks it up on its next poll. Ad-hoc tasks ignore [working windows](worker.md#working-windows-quiet-hours) and use `[defaults].worker_task_args` (default `--create-pr`). The dialog shows the task key (`local-<slug>`) and links to the run once it starts. Submitting twice returns the task that is already queued instead of creating a duplicate.

To give the agent screenshots, logs, or specs, choose **Attach files**, or paste a screenshot into the description. Up to 10 files, 10 MB each and 25 MB in total. The files are stored with the task in `~/.devintern/injected/` (not in the repository), and the agent gets their paths in an **Attachments** section of the task. They are deleted when the task is pruned.

**Advanced options** sets per-task choices that otherwise come from the workspace:

| Option           | Default                           | Effect                                                                                                                                                                  |
| ---------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent harness    | The `AGENT_HARNESS` chain         | Runs the task on this harness only, with no failover. If that harness is usage-limited, the task waits for its reset. See [Agent harness](agent-harness.md)           |
| Model            | The harness's default             | Passed to the harness as written. Without a harness, it applies to the primary harness only                                                                             |
| Reasoning effort | The harness's default             | `low`, `medium`, or `high`; ignored by harnesses that do not support it                                                                                                |
| Depends on       | None                              | Ad-hoc task keys (any repository in the workspace) to wait for, like `--after`. See [Dependent tasks](delegation-dependencies.md)                                        |
| Dependency mode  | `[defaults].dependency_mode`      | **Stack on the unmerged branch** (`--stack`) or **Wait until merged** (`--wait-merge`); shown once a dependency is named                                                 |

**New task** needs a workspace with at least one registered repository; add one with `devintern worker add-repo`.

For scripts, use [`devintern worker add`](delegation.md). It needs no running dashboard and can wait for the result. To call the API directly, send an `Origin` header that matches the address you call (see [Local by design](#local-by-design)):

```bash
curl -s http://127.0.0.1:4400/api/tasks \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://127.0.0.1:4400' \
  -d '{"repo":"backend","title":"Bump the lockfile","body":"","idempotencyKey":"lockfile-1"}'
```

The response matches `devintern worker add --json`: `{ id, taskKey, repo, status, deduplicated }`.

## Share your results

**Stats → Share** turns the selected window into an image for X, LinkedIn, or anywhere else. There are two cards:

- **Shipped**: how many agent PRs merged, and how many merged on their own once checks passed, plus teammates' PRs DevIntern auto-merged and automations it ran.
- **Agent time**: total agent hours, split into time while you were offline and time during your working hours. Set your working hours in the dialog; the browser remembers them.

The dialog opens on whichever card tells the stronger story. Untick **Breakdown** or **Agent time** to leave those details off. The card shows totals only, never repository, ticket, or team names. To show a client or manager the work itself, use the [delivery report](./delivery-report.md).

| Button | What it does |
| --- | --- |
| **Share image** | Opens your system's share sheet with the image attached, so it goes into the post itself. Shown only where the browser can share files: phones and tablets, Safari on macOS, and Chrome or Edge on Windows and ChromeOS. |
| **Post on X**, **LinkedIn** | Opens a post with a short devintern.com link whose preview is the card. To make the link, the dashboard sends the card's totals to devintern.com, which draws the same image from them; nothing else is sent. Offline, the post gets a longer link that carries the totals itself. |
| **Copy image**, **Download** | The PNG, made in your browser, to attach anywhere. |

The Overview also offers a card when there is something to share, with a preview of the image and a **Share** button:

| Prompt     | Shows when                                                                                                                        | Opens            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Milestone  | In the last 7 days, all-time merged agent PRs passed 10, 50, 100, 250, 500, or 1,000, or agent hours passed 100, 500, or 1,000 | Card for all time |
| Best week  | Last week merged more agent PRs than any earlier week, with at least 4 earlier weeks of history                                   | Shipped, 7 days  |
| Offline    | More than 60% of the last 7 days' agent time (at least 10 hours) fell outside your working hours                                  | Agent time, 7 days |
| Your week  | The last 7 days merged at least 5 agent PRs or logged at least 10 agent hours                                                     | 7 days           |

At most one prompt shows per week, in that order, and each milestone, best week, or offline week is offered once. Click **×** to hide the card until next week (weeks start on Monday). Working hours are the ones you set in the share dialog (default Monday to Friday, 09:00 to 18:00). The browser remembers what you dismissed.

To link straight to a card, open `#/stats?share=<shipped|agent-time>&window=<7d|30d|90d|all>`, for example `http://localhost:4400/#/stats?share=shipped&window=7d`. Stats opens on that window with the share dialog showing that card. An invalid link opens Stats normally.

## Dashboard assistant

Chat with an agent in the dashboard about your workspace configuration and automations, or to ask about runs and PRs. It runs on your Claude Code or Codex subscription inside the agent sandbox and pauses while that agent is usage-limited. See [Dashboard assistant](./dashboard-assistant.md).

## View the dashboard without the worker

```bash
devintern dashboard
```

This shows existing run history while the worker is stopped. Only explicit actions such as **Retry**, **New task**, and **Cancel task** write anything.

| Option                      | Default     | Effect                                                                                     |
| --------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| `--port <number>`           | `4400`      | Listen on another port (env: `DASHBOARD_PORT`).                                            |
| `--host <host>`             | `127.0.0.1` | Loopback address to bind: `127.0.0.1`, `localhost`, or `::1`.                              |
| `--workspace <path>`        | `~/.devintern` | Pass the same `workspace.toml` (or its directory) you gave the worker, so queue counts, automations, and transcripts follow it. |
| `--allow-origin <origin>`   |             | Trust an extra origin; repeatable. See [Allowed origins](./dashboard-access.md#allowed-origins).                |
| `--no-tailscale-autodetect` |             | Do not trust Tailscale Serve origins automatically.                                        |

Starting a standalone dashboard requires an active Worker Pilot, an automation license, or a signed-in account on [Free for public repositories](./worker.md#free-for-public-repositories), whichever repositories the workspace contains. The dashboard inside the worker stays available when an expired Worker Pilot pauses new work.

## Read dashboard data from the command line

Every read-only dashboard view is also a `devintern worker` subcommand. These commands read the workspace database directly, so they need no running dashboard or worker and no network access. Use them in scripts and from sandboxed agents, which usually cannot reach `localhost:4400`.

| Command                                   | Shows                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `devintern worker runs`                   | Recorded runs, newest first. Filter with `--automation`, `--origin`, `--status`, `--task-key`, `--search`, `--limit`, `--offset`. With `--json`, a run that started tasks, filed tickets, or left suggestions has their counts in `delivered`. |
| `devintern worker runs show <id>`         | One run with its stages, [agent time and tokens](#agent-time-and-tokens), retry status, harness logs, and artifacts |
| `devintern worker runs logs <id> [name]`  | A run's agent transcripts, or the redacted tail of one                |
| `devintern worker runs artifacts <id> [artifact-id]` | A run's artifacts, or one artifact's content               |
| `devintern worker runs suggestions <id>`  | Follow-up suggestions an automation run reported, and what was done with each |
| `devintern worker suggestions`            | Open follow-up suggestions of all runs (newest 50, with the total)    |
| `devintern worker stats`                  | Success rates, durations, agent PRs merged in the window, the shipped total, activity by hour, [PR outcomes by model](#pr-outcomes-by-model), the [models of a routing split](#compare-the-models-of-a-split), and [agent time and tokens](#agent-time-and-tokens) (`--window 7d\|30d\|90d\|all`, default `30d`; `--tz <zone>`). Rates and the median duration exclude auto-merge decisions and runs interrupted by a worker stop or restart, each shown on its own line |
| `devintern worker advise`                 | Recurring problems the [advisor](./advisor.md) found, with numbers and next steps, [automations, connections, and features worth adding](./advisor.md#opportunities), and [what added automations delivered](./advisor.md#results-of-added-automations) (`--all` adds dismissed, fixed and resolved ones) |
| `devintern worker automations`            | Automations and estimation sweeps with next and last run. Read from `workspace.toml`, so it omits the **Conflicts** and **Auto-merge** entries a running worker's dashboard adds |
| `devintern worker prs`                    | PRs and MRs opened by the agent: open (default) or recently merged (`--state open\|merged`; `--limit N`, 1..500, default 50) |
| `devintern worker queue`                  | Queued work that has not started                                      |
| `devintern worker status`                 | Worker liveness, relay identity, queue counts, poll cursors           |
| `devintern worker overview`               | Capacity, harness health, tracker freshness                           |
| `devintern worker logs`                   | Recent worker log entries (`--lines N`, default 500; `--level`)       |
| `devintern worker plans`                  | [Orchestrator](./orchestrator.md) plans, newest first (up to 100), with progress and open questions (`--status draft\|active\|completed\|cancelled`) |
| `devintern worker plans show <id>`        | One plan's goal, tasks with status, run and PR, dependencies, and open questions. The contract and timeline are shortened; `--json` has them in full |
| `devintern worker report`                | What was delivered in one repository, as a [document for a client or manager](./delivery-report.md). Unlike the others, it asks the code host for pull request titles (`--offline` skips that), and its `--json` matches no dashboard route |

With `--json`, a command prints exactly the body of the matching dashboard API route (for example `worker runs` matches `GET /api/runs`), so scripts that used `curl` can switch unchanged. `worker status --json` and `worker overview --json` also add `schema` (`devintern.worker-status`, `devintern.worker-overview`), `version` (1), and `result` (the worker's liveness, `worker.status`: for example `running` or `stopped`) in front of the body:

```bash
devintern worker stats --window 7d --json | jq '.stats.successRate'
```

The commands use the workspace from `--workspace`, then `DEVINTERN_WORKSPACE_DIR`, then `~/.devintern`. They never modify the database, except `worker advise dismiss`, `worker advise fixed`, and `worker advise reopen`, which save your decision. If it is missing, `worker queue` without `--json` explains that the worker has not started yet and exits `0`; `worker status` still answers without one, and `worker plans` lists no plans. Every other case — another command, an unreadable database (wrong permissions or a sandbox denial), or any `--json` invocation including `worker queue --json` — prints why and exits with code `1`. With `--json`, stdout then carries one `{ "error", "errorCode", "nextSteps" }` object instead of the document (see [error codes](./delegation-errors.md)). `--json` is the reliable way for scripts to tell a missing database from an empty queue.

## Local by design

The dashboard listens only on a loopback address and cannot be bound to another one. It has no login of its own, and its actions retry runs, trigger automations, enqueue and cancel tasks, and send bug reports with your credentials. [Access levels](./dashboard-access.md) limit what other devices can do.

To protect it from other websites open in your browser, the API accepts requests only for `localhost`, `127.0.0.1`, `[::1]` (any port), or an [allowed origin](./dashboard-access.md#allowed-origins). Actions must come from the same origin as the dashboard page and send `Content-Type: application/json`.

To disable the dashboard or change its port:

```toml
[workspace]
dashboard = false
# dashboard_port = 4400
```

If another process already holds the dashboard port when the worker starts, the worker keeps running and retries in the background until the port is free; the dashboard then comes up without a restart. The startup warning names the process holding the port when it can be determined. Stop that process or set `dashboard_port` to use another port.

## Access the dashboard from another device

Keep the dashboard on loopback and put something that authenticates in front of it: an SSH tunnel, Tailscale Serve, or a reverse proxy with a login. Do not use `tailscale funnel`; the dashboard refuses requests from the public internet. By default other devices can read and act (queue tasks, retry, **Run now**), and configuration changes are allowed only from the worker machine.

Setup for each option, [allowed origins](./dashboard-access.md#allowed-origins), per-person access levels, and access tokens for scripts are in [Dashboard Access Levels and Tokens](./dashboard-access.md).

## Artifacts

Run detail lists the files a run registered, with the step and commit that produced them. Preview text, Markdown, and images, or download the files. See [Pipeline artifacts](./artifacts.md).
