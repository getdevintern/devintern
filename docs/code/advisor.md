---
title: "Workspace Advisor"
sidebarLabel: "Advisor"
description: "Use when you want to know what keeps going wrong in a worker workspace (missed schedules, failing automations, repeated failures, wasted repair runs), which automations or connections are worth adding, what the automations you added delivered, or to dismiss an advisor finding or mark it as fixed in the dashboard or with `devintern worker advise`."
section: "Automation"
order: 4.2
dateModified: 2026-12-26
---

# Workspace Advisor

The advisor looks through your workspace's recorded runs and schedules for problems that keep coming back, and shows each one with its numbers and a next step. It also suggests [automations and connections worth adding](#opportunities) and shows [what the automations you added delivered](#results-of-added-automations). It only reads and reports: it never changes your configuration by itself, starts a run, or calls an agent.

The worker checks once a day and shortly after it starts. There is nothing to turn on.

## See the findings

Open **Overview** in the [dashboard](./dashboard.md): the **Advisor** section lists the open findings with their numbers, how long they have been open, and links to the runs or the automation behind them. A finding reads **New** until the worker's next daily check records it, and a problem that went away and came back counts from its return. **Dismissed** and **Resolved** findings are behind the filter; ones [marked as fixed](#mark-a-finding-as-fixed) are listed under **Dismissed**. Open warnings also share one row in the [Inbox](./dashboard.md#inbox); the advisor sends no desktop, Slack, or webhook notification.

When nothing is open, the section says which of these it is:

| Message                                   | Meaning                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| **No open problems in the last 30 days**  | The checks ran and nothing is open                                     |
| **Not enough data yet**                   | No check has enough history; each one names what it still needs        |
| **Not evaluated yet**                     | The worker has not recorded anything. Start it with `devintern worker` |
| **Could not load the advisor's findings** | The workspace database could not be read; the reason is shown below    |

**Skipped for now** lists single checks and scheduled jobs that need more data.

From a terminal:

```bash
devintern worker advise
```

The command checks again each time you run it, and works while the worker is stopped. Warnings come first. If a check did not have enough data yet, for the workspace or for one automation, the last line names it, so "no findings" is never mistaken for "not enough history".

| Option               | What it does                                                                 |
| -------------------- | ---------------------------------------------------------------------------- |
| `--all`              | Also list dismissed, fixed and resolved findings, opportunities and results  |
| `--json`             | Print the same body as `GET /api/advisor` on the [dashboard](./dashboard.md) |
| `--workspace <path>` | Use another workspace                                                        |

The command exits with `0` whether or not it finds something. It fails only when the workspace database cannot be read.

Coding agents connected over [MCP](./agent-skills.md#use-devintern-from-your-coding-agent-mcp) can read the same findings, opportunities and results with `get_advisor_findings`.

## What it checks

Checks look at the last 30 days unless the table says otherwise.

| Check                  | Reported when                                                                                                                                                                                                                                                                                                                                 | Data it needs                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `schedule-missed`      | An enabled automation or estimation failed to start and has not succeeded since, or has not run for more than two of its intervals. Waiting for a usage limit or for a run still going does not count                                                                                                                                         | A schedule known for two of its intervals |
| `automation-failing`   | The last 3 runs of an automation failed, or at least half of 5 or more did                                                                                                                                                                                                                                                                    | 3 runs of one automation                  |
| `recurring-failure`    | 5 or more runs of 3 or more tasks failed at the same stage for the same kind of reason within 14 days. Usage limits, worker stops, CI repairs that changed nothing (see `ci-fix-no-change`), failures that a later run fixed, and runs the agent [reported as blocked](./automations.md#reporting-a-blocked-run) whose PR merged do not count | 5 runs in 14 days                         |
| `ci-fix-no-change`     | At least 25% of CI repair runs changed nothing                                                                                                                                                                                                                                                                                                | 10 CI repair runs                         |
| `verify-loops`         | At least 25% of task runs needed 3 or more verify rounds                                                                                                                                                                                                                                                                                      | 20 verified task runs                     |
| `automation-no-result` | An automation's runs, successful or not, led to no PR, delegated task, or suggestion. For information only: a quiet maintenance job can be healthy                                                                                                                                                                                            | 8 finished runs and 2 hours of agent time |
| `review-hold`          | Auto-merge held 10 or more PRs, and at least 40% of those it considered, for the same reason. For information only                                                                                                                                                                                                                            | 10 auto-merge decisions                   |

A `recurring-failure` finding also names the most common cause when at least half of its runs share one, for example "9 of 10: no space left on device". Paths, ids, numbers, and URLs that differ between the runs are shown as `…`.

A finding resolves by itself once its check no longer reports it, and opens again if the problem returns.

### Pause an automation without results

An open `automation-no-result` finding has a **Pause** button in the dashboard. Use it when the automation has nothing left to do; dismiss the finding when the automation is meant to stay quiet. After you confirm, it sets `enabled = false` for that automation in `workspace.toml` and changes nothing else in the file. The running worker applies it without a restart, a run in progress finishes, and the finding resolves. Pausing needs [`admin` access](./dashboard-access.md), and `devintern worker proposals list --all` shows who did it.

To resume, set `enabled = true` again.

For problems with the setup itself, such as missing credentials, run [`devintern worker doctor`](./worker-troubleshooting.md).

## Opportunities

An opportunity is something one of your repositories could gain from: a bundled [automation pack](./automation-packs.md), a connection or schedule you have not set up, or a worker feature that is off. Each names what it is based on: files in the repository, recorded runs and tasks, or its recent CI runs, reviews, and pull requests on the code host. It is not a problem, so it is listed apart from the findings and never appears in the Inbox.

In the dashboard, opportunities are under **Worth trying** on **Overview**, below the findings:

| Button             | What it does                                                                                                                                                                                                                                           | [Access](./dashboard-access.md) |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- |
| **Add automation** | For a pack. Shows the prompt, schedule, and next run, and adds the automation when you confirm. See [Add from the dashboard](./automation-packs.md#add-from-the-dashboard)                                                                             | `admin`                         |
| **Try it once**    | For a pack. Runs the automation once without opening a pull request, after you confirm. Offered in the **Add automation** dialog, or here if you cannot add automations. See [Trying an automation first](./automations.md#trying-an-automation-first) | `act`                           |
| **Enable**         | For a [worker feature](#worker-features). Shows the exact change to `workspace.toml`, the repositories it affects, and what the feature will do, and makes the change when you confirm                                                                 | `admin`                         |
| **Discuss**        | Opens the [assistant](./dashboard.md#dashboard-assistant) with the opportunity quoted                                                                                                                                                                  | `admin`                         |
| **Dismiss**        | Hides it for good, with a reason if you like. **Reopen** under **Dismissed** shows it again                                                                                                                                                            | `act`                           |

After a trial, the opportunity links to the latest one.

At the end of `devintern worker init`, the packs that fit the repository you set up are offered.

In the terminal, `devintern worker advise` lists them, with the command that adds a pack, the lines to set for a worker feature, or a link to the guide for anything else:

```text
💡 Keep web-app's dependencies free of known vulnerabilities
   web-app has a bun.lock and no Dependabot or Renovate configuration.
   Needs: gh signed in on the worker host
   Add:  devintern automations add dependency-security --repo web-app
   Docs: https://devintern.com/docs/code/automation-packs
   Key:  pack:dependency-security:web-app
```

Nothing is installed or turned on until you confirm it in the dashboard, run the `Add` command, or edit `workspace.toml` yourself. `[assistant] auto_apply` does not change that.

### Automation packs

| Pack                  | Suggested when                                                                                                                                                                                                                   | Read from      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `dependency-security` | The repository root has a lockfile, and there is no Dependabot, Renovate, or similar configuration. Lockfiles of npm, pnpm, Yarn, Bun, uv, Poetry, Pipenv, PDM, Cargo, Go, Bundler, Composer, NuGet, Gradle, Mix, and Dart count | Files          |
| `docs-drift`          | `docs/`, `doc/`, or `documentation/` has at least 5 Markdown pages. READMEs, changelogs, and similar project files do not count, nor do folders of decision records, RFCs, or archives                                           | Files          |
| `ci-red-fixer`        | CI failed on at least 3 of the last 20 commits pushed to the default branch within 14 days. Cancelled and skipped runs do not count                                                                                              | GitHub, GitLab |
| `flaky-test-finder`   | At least 3 of the last 100 successful workflow runs within 14 days failed at first and passed when re-run on the same commit                                                                                                     | GitHub only    |
| `review-lessons`      | People left at least 20 comments on the code of 2 or more pull requests merged in the last 28 days. Bots and DevIntern's own comments do not count                                                                               | GitHub, GitLab |

A pack's suggestion goes away once the pack is installed for that repository, enabled or not and under any id, or once its evidence is gone. See [CI and review history](#ci-and-review-history) for how the code host is read.

### Connections and schedules

| Check                | Suggested when                                                                                                                                                                                                                                                          | Data it needs                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `sentry-unmonitored` | A repository lists a Sentry SDK in its dependencies, and no [error monitor](./sentry-integration.md) covers it, enabled or not. JavaScript, Python, Ruby, Go, Rust, and PHP manifests count, in the root and in the folders under `apps/`, `packages/`, and `services/` | A checkout of the repository                                                                                                      |
| `repeated-task`      | People queued the same task by hand at least 4 times in 60 days for one repository, so an [automation](./automations.md) could do it                                                                                                                                    | 4 such tasks                                                                                                                      |
| `quiet-repo`         | A repository had no runs in the last 30 days, while others did. Not shown while a pack is suggested for it, or after you dismissed one that still fits. See [how to delegate tasks](./delegation.md)                                                                    | The repository registered for 14 days, the worker running on 7 days of the last 30, and 5 runs in other repositories in that time |

`repeated-task` compares whole titles, without dates, numbers, and ticket keys. A title with too few words left, such as "Fix bug 12", is never matched. These do not count:

- tasks from automations, plans, run suggestions, assistant proposals, or other runs, and tasks that wait for another one
- tasks that failed or were cancelled, since queuing them again is a retry
- numbered parts of one job: titles that differ only in a number or date, queued on the same day, count once

The worker notes the days it runs and the tasks you queue from the version that added these checks on, so `quiet-repo` needs at least 14 days after an update.

### Worker features

These suggest a setting that is off, once the last 30 days of DevIntern's own pull requests support it. All conditions must hold. When something is unknown, there is no suggestion.

| Check                | Suggested when                                                                                                                                                                                                                                                                                                                                                                     | What it sets                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `feature:auto-merge` | [Auto-merge](./pr-follow-up.md#auto-merging-safe-prs) is off, and in **every** repository the worker serves: people merged at least 15 of DevIntern's pull requests; at least 90% of those had no changes requested and no commits by a person; none was reverted; CI reported checks on each; and the median wait from ready for review to merged was at least 1 day. GitHub only | In `[workspace]`: `auto_merge = true`, `auto_merge_policy = "strict"`, `auto_merge_require_checks = true` |
| `feature:ci-repair`  | [CI repair](./pr-follow-up.md#ci-failures-on-the-agents-prs) is off, and at least 5 of DevIntern's pull requests, over all repositories, failed CI and passed after a person pushed a commit. GitHub only. Each repair uses tokens and may push commits                                                                                                                            | In `[workspace]`: `ci_failure_fix = true`                                                                 |
| `feature:pr-limit`   | A repository has no [open pull request limit](./workspaces.md#open-pull-request-limit), of its own or from `[defaults]`; at least 10 of DevIntern's pull requests are open there; and at least 10% more were opened than merged or closed in the last 30 days. New work there pauses while the limit is reached                                                                    | In that `[[repos]]` entry: `max_open_prs = 10`                                                            |

`feature:auto-merge` also says how many of those pull requests changed only docs or tests, and how long they waited: under the strict policy those are the ones that would mostly merge by themselves. It is never suggested when:

- one repository is not on GitHub, has no CI, or falls short of a condition
- the workspace or a repository already sets an `auto_merge_*` option looser than the suggestion, such as another policy, safe paths, or teammates' pull requests, or turns `auto_merge_review` off
- the worker has more than 200 open or recent pull requests in one repository, which is more than it looks up
- a revert may have happened but cannot be tied to a pull request, or a pull request was merged into another branch than the default one

Once auto-merge is on, the advisor never suggests a looser policy or more paths.

DevIntern commits with the git identity of the worker's host, which may be yours. A commit counts as DevIntern's only when it was made during one of its recorded runs on that pull request. Pull requests whose commits cannot be told apart, for example after a force push, count against auto-merge and are left out for CI repair.

**Enable** checks the conditions again and refuses if `workspace.toml` changed since you opened it. Comments and formatting are kept, and the running worker picks the change up. A feature that is on is no longer suggested.

### What is shown

- At most 3 are shown at a time, one per repository before a second for any of them, and packs before the others. The rest are counted, and follow when you add or dismiss one.
- What cannot be read never counts as gone: without a checkout, or with files that cannot be read, nothing new is suggested from them, and what was already suggested stays. This applies to each repository on its own: the suggestions of the others still go away once you act on them.
- Files listed in the root `.gitignore` do not count, and symlinks are not followed.
- `manual_only` repositories get no suggestions.
- Files are read from the worker's own checkout of a repository. A repository has none until the worker has run an automation or a pull request job there, so a new one gets no suggestions from its files at first. `devintern worker init` reads the checkout you run it in instead.
- `Needs` is left out once the worker has found `gh` or `glab` installed and signed in.

### CI, review, and pull request history

The running worker looks each repository up on its code host at most once a day, starting a few minutes after it starts, with the [credentials](./configuration.md#github-authentication) its runs in that repository use. It stores counts, and times and results for DevIntern's own pull requests, never names or text. `devintern worker advise`, the dashboard, and MCP show the stored counts and do not contact the code host. `devintern worker init` looks the repository up once itself, for at most 10 seconds.

- On GitHub, only GitHub Actions runs count, and the token or App needs **Actions** (read) and **Pull requests** (read). `feature:auto-merge` and `feature:ci-repair` also need **Contents** (read), **Commit statuses** (read), and for a GitHub App **Checks** (read).
- GitLab needs [code host support](./gitlab-integration.md) turned on. `flaky-test-finder` is never suggested there, because GitLab lists retried jobs only one pipeline at a time.
- Bitbucket has no suggestions from CI, reviews, or pull requests.
- When the code host cannot be read, because of missing credentials, a rate limit, or an outage, nothing new is suggested, and what was already suggested stays. Worker features are the exception: they go away once the stored history is more than 3 days old. Check credentials with [`devintern worker doctor`](./worker-troubleshooting.md).

### Dismiss an opportunity

Dependabot security updates that are only switched on in the GitHub settings leave no file behind. If you use them, dismiss the suggestion:

```bash
devintern worker advise dismiss pack:dependency-security:web-app
```

A dismissed opportunity never returns by itself. `devintern worker advise --all` lists it, and `devintern worker advise reopen <key>` shows it again. Opportunities cannot be marked as fixed.

## Results of added automations

For each [automation pack](./automation-packs.md) you added in the last 60 days, the advisor shows what it has delivered since, once at least 2 of its runs have finished:

```text
📊 Docs drift on web-app: 3 PRs merged, 1 open, since 2 December
   Key:  automation-result:docs-drift
```

In the dashboard these are under **Results of added automations** on **Overview**, below **Worth trying**, and link to the automation. `devintern worker advise` lists them too, and `--json` has them as `results`.

- The 3 most recently added are shown. Dismiss one to see the next. A dismissed one does not return by itself.
- Pull requests, merges, delegated tasks and runs are counted as on the **Stats** page ([By automation](./dashboard.md#compare-automations)). Runs from before you added the pack do not count.
- An automation that led to no pull request or task says so, with its number of runs. That can be fine: many packs only act when there is something to fix.
- The date comes from the comment that adding a pack writes above its entry in `workspace.toml`. Without that date, as for packs added with an older version, no result is shown.

## Dismiss a finding

In the dashboard, choose **Dismiss** on a finding you accept, with a reason if you like, and **Reopen** under **Dismissed** to show it again. Both need [`act` access](./dashboard.md#access-the-dashboard-from-another-device). **Discuss** opens the [assistant](./dashboard.md#dashboard-assistant) with the finding quoted.

In the terminal, each finding ends with its key:

```bash
devintern worker advise dismiss automation-no-result:weekly-audit --reason "Quiet by design"
```

A dismissed finding stays hidden while the problem continues at about the same level. It opens again when:

- its number gets 1.5 times worse than when you dismissed it, or a share of runs or PRs rises to 100%
- the problem goes away, so the finding resolves, and later comes back

To show it again yourself:

```bash
devintern worker advise reopen automation-no-result:weekly-audit
```

## Mark a finding as fixed

When you have fixed the cause, choose **Mark as fixed** on the finding (it needs the same `act` access as **Dismiss**), or run:

```bash
devintern worker advise fixed ci-fix-no-change:all
```

From then on, only runs that start later count for this finding, with the check's usual thresholds. You do not have to wait until the old runs are out of the 30 days.

| Later runs                             | What happens                                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Too few for the check                  | The finding has the status `fixed`. **Dismissed** and `--all` list it with the date and the number of later runs |
| Enough, and the problem is gone        | It resolves, and the older runs cannot open it again                                                             |
| Enough, and the problem is still there | It opens again and says that it came back after being marked as fixed                                            |

`schedule-missed` needs time instead of runs: it is judged again once two intervals of the schedule have passed.

**Reopen** (`devintern worker advise reopen <key>`) takes the mark back, so all runs count again.
