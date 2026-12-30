# @devintern/code Changelog

## [Unreleased]

### Removed

- **Automatic migration from `.devintern-code/`**: checkouts not yet migrated are no longer migrated automatically. If you upgrade from a release before 2.29.0, first run any release from 2.29.0 to 2.57.0 once in each repository (and start the worker once with it), or move the files by hand:
  - Credentials: run `devintern init --yes` in the repository, then `mv .devintern-code/.env ~/.devintern/env/<repo>.env` (`init` prints the exact path). Until then, runs fail with "Missing required environment variables"
  - Status names in `.devintern-code/settings.json`: add them under `[trackers.<tracker>.projects.<KEY>]` in `~/.devintern/workspace.toml`
  - Sign-in: run `devintern login` again. A worker whose relay and GitHub App records are still in `~/.devintern/.devintern-code/` needs `mkdir -p ~/.devintern/state/code && mv ~/.devintern/.devintern-code/{relay,github-app}.json ~/.devintern/state/code/`
- **Legacy checkout files are ignored without a warning**: `.devintern-code/prompts/`, `automations.toml`, and `settings.json` pipelines no longer print a notice, and `worker init` and `worker add-repo` no longer import `.devintern-code/.env` or seed a routing rule from it. Existing `.devintern-code/` and `.claude-intern/` folders are left untouched

## [2.57.0] - 2026-12-30

Reporting and dashboard clarity release: `devintern worker report` shows what was delivered in one repository, and the dashboard says why a pull request waits for you, what a plan is waiting for, and what a run without a pull request delivered. CI repair leaves failures that come from the base branch alone, files attached in Asana, Azure DevOps, and Trello reach the agent, and the worker tells you before the Pilot ends and when it stops taking new work.

### Added

- **`devintern worker report`**: a Markdown or JSON report for a client or manager on one repository and period, listing pull requests that merged, wait for review, or were closed. Requested work, error fixes, and scheduled maintenance are listed apart, and only real tickets are counted
- **Attachments from Asana, Azure DevOps, and Trello**: attached files are downloaded during task runs and linked in the prompt, as they already were for Jira. A file that cannot be downloaded gets a warning
- **Notice before the Worker Pilot ends**, and when the worker stops taking new work, in the Inbox and in the notification channels you turned on
- **Suggestions in the Inbox and on Overview**: read, delegate, or dismiss automation suggestions directly in the Inbox, with Undo after a dismissal. Overview shows how many are open and previews the first three
- **PR diff page**: opens with the pull request's title, state, and latest run, and says why auto-merge left it for you
- **Plan page**: each task shows whether its pull request is open, merged, or closed, and the page names the pull requests the plan is waiting for
- **Draft plans in the dashboard**: read each task's brief and enqueue the plan on its own page
- **Runs without a pull request** say what they delivered: tasks started, tickets filed, suggestions, or why there was nothing to change
- **Auto-merge rules on the Workspace page**: which paths always wait for a person, which merge without a review, which are always reviewed, and the open pull request limit
- **`devintern worker connect sentry --disconnect`**: removes an organization's Sentry connection and its saved tokens, and names the error monitors that relied on it
- **Ticket titles on pull requests**: the dashboard and `devintern worker prs --json` show the tracker's title for new runs. Confidential tasks get a neutral title

### Fixed

- **CI repair and a failing base branch**: a pull request is no longer repaired for a GitHub Actions failure its base branch already has. The worker updates it once the base recovers, and leaves a comment if the base stays red for 6 hours. A pull request with its own Jest, Go, or Oxlint failure is still repaired while the base is red
- **Jobs GitHub never started**, for example because of a failed payment or a spending limit, no longer start a repair agent. The pull request gets one comment with GitHub's reason when it can be read
- **Inline review comments on the worker's own GitHub pull requests** are addressed without an @mention, as documented
- **Conflict resolution never pushes conflict markers**: a merge that still contains them is undone and counts as failed
- **Pre-push hook repair** uses all `--hook-retries` attempts, commits repairs through the `pre-commit` hook, no longer misses a same-size edit made in the same second, and checks a fix the agent committed before it failed or timed out instead of starting another turn
- **No empty pull requests**: a run whose fixes revert all of its work no longer opens a pull request without changed files. It ends as "nothing to change" when the agent says so.
- **Rejected pull requests on Bitbucket and GitLab**: when creation fails validation, the ticket runs once instead of three times
- **Asana `assignee:me`** matches only your own tasks instead of everyone's
- **Trello cards that search lists late** are picked up instead of lost
- **Error monitors** no longer lose an error when the worker stops while reading its details
- **License and sign-in checks** time out after 15 seconds per attempt instead of hanging, so the cached entitlement is used when a server accepts the request and never answers
- **Long `Retry-After` waits**: a server that asks for more than 60 seconds no longer freezes polling. Shorter waits are honored
- **Large or stalled ticket attachments** are skipped with a warning and the run continues. The limits are 100 MB per file, 500 MB per run, and 5 minutes per file
- **License keys are masked** in logs, transcripts, and bug reports
- **Skipping the sign-in in the worker wizard** for GitHub Issues, Linear, or Jira saves the setup and lists the remaining steps, instead of asking three times and stopping
- **`worker init --tracker`** no longer carries the old tracker's query over when you switch trackers. It saves the new tracker's default and warns, unless you pass `--task-query`
- **`worker connect` with an existing webhook**: running it again for Linear, Asana, Trello, or Azure DevOps reuses or repairs the webhook instead of failing or adding a second one
- **`worker connect sentry` and `worker connect datadog`**: several projects or services can be entered separated by commas, a Sentry token you enter is always saved, and a Datadog token that exists only in your shell is saved for the monitor. `worker doctor` warns about a token that only the current shell has
- **Shorter end of worker setup**: a numbered list of what is left to do replaces 30 to 45 lines of status, and sign-in hints keep `--no-relay` when you chose it
- **Worker logs**: the Errors filter in the dashboard and `devintern worker logs --level error` show real errors instead of successful merges and blank lines, find older ones, and say when older entries were not read
- **`WEBHOOK_VALIDATE_IP`** is no longer skipped when a request has no proxy header. If your proxy sends neither `X-Forwarded-For` nor `X-Real-IP`, configure it to, or GitHub deliveries get a 403
- **Artifact uploads** no longer send an ambient AWS session token to the artifact endpoint, or take the endpoint from `AWS_ENDPOINT` or `S3_ENDPOINT`. Set `DEVINTERN_ARTIFACT_ENDPOINT` if you relied on that
- **Timed-out and stopped agents**: child processes that ignore the stop signal are killed before the run ends, and the sandbox and temp directory are released only after that
- **npm inside the sandbox**: `npm install`, `npm view`, and `npx` work with a private cache per workspace, and `~/.npm` stays read-only
- **Shared clones**: git's background maintenance can no longer remove a worktree while it is being created, and a leftover empty `config.lock` no longer blocks clone settings
- **Plan supervisor** keeps a repeated failure that arrives while a turn is running, and plan reports no longer list findings as unresolved after their fix was delivered or accepted
- **GitLab review polling** says when a member lookup failed instead of calling the reviewer a non-member
- **Auto-merge messages in the Inbox** always name the pull request and give the reason in its original wording
- **Pull request comments in the dashboard**: the verification report starts folded, and screenshots are links instead of disappearing
- **Dashboard navigation**: Back returns to your place in the list, every page has its own browser title, and the plan list is readable on a phone

### Technical

- Dependency security updates, including `hono`
- The commit step of `address-review` uses the shared hook-retry engine (DEV-233), and oversized modules were split further
- The unused `DEVINTERN_AUTH_CALLBACK_PORT` setting was removed. Sign-in never read it
- Offline e2e coverage for prompt overrides and agent timeouts, failed polls in Linear, Trello, and Asana, GitHub review deliveries, GitLab webhook notes and nested subgroups, Bitbucket worker runs, failed conflict resolution, daily caps, plan retries and turn caps, assistant `auto_apply`, `worker suggestions`, error monitor details, failure notifications, a pull request's own CI failure on a red base, pre-push repair agents that fail, attachment limits, leftover `config.lock` files, `Retry-After` waits, and license and sign-in servers that never answer. Several flaky tests no longer depend on machine load or a free port

## [2.56.0] - 2026-12-27

Advisor and automations release: the advisor is in the dashboard, suggests automations, connections, and worker features that fit your workspace, and shows what the automations you added delivered. An automation can be tried without opening a pull request, Datadog errors can become fix PRs, and new work can pause while enough pull requests wait for review.

### Added

- **Advisor in the dashboard**: Overview lists open findings with their numbers and links to the runs behind them, where you can dismiss, reopen, or discuss them. Open warnings share one row in the Inbox
- **Automation suggestions**: the advisor suggests bundled automations that fit a repository, based on its files and on its CI and review history on GitHub or GitLab. Add one from the dashboard under **Worth trying**, or with the command `devintern worker advise` prints
- **Connection and feature suggestions**: the advisor points out a repository that uses Sentry without an error monitor, a task you keep queuing by hand, and a repository that gets no work. It suggests auto-merge, CI repair, and an open pull request limit when your pull request history supports them, and the dashboard shows the exact `workspace.toml` change before applying it
- **Results of added automations**: Overview and `devintern worker advise` show what each recently added automation pack delivered, and an automation without results can be paused from its finding
- **Mark a finding as fixed**: `devintern worker advise fixed <key>`, or **Mark as fixed** in the dashboard, judges the finding only by runs that start later. Recurring failures also name the cause the runs share
- **Trial runs**: `devintern automations try <pack|automation>` runs a bundled or configured automation and keeps the diff and report on the run page. DevIntern does not push, open a pull request, or queue tasks for it
- **Datadog error monitors**: `provider = "datadog"` in `[[error_monitors]]` polls Datadog Error Tracking and opens fix PRs. `devintern worker connect datadog` checks the settings with a real search and writes the monitor
- **Open pull request limit**: `max_open_prs` in `[defaults]` or `[[repos]]` holds new tickets, error fixes, and scheduled automations that open pull requests while enough DevIntern pull requests are open. Follow-up on existing pull requests and work you start yourself continue. Off by default
- **Automation suggestions at the end of worker setup**: the wizard lists up to three automations that fit the repository you just connected and asks which to add. Enter adds none
- **Compare automations**: the dashboard Stats view shows runs, pull requests opened and merged, tasks started, and run time per automation
- **Pull request on the run page**: follow-up runs show the pull request's title and state with a **View diff** button, and say so when it is already merged or closed

### Fixed

- **Outdated "blocked" outcomes**: an approved auto-review fix can replace the blocked outcome, and merging a blocked run's pull request releases the tasks that depend on it
- **Stacked tasks start cleanly when the base branch diverged**: worker runs start from the commit on the remote, and a conflicting pull in your own checkout is aborted instead of leaving a merge half finished
- **Slow agent CLI starts**: version checks wait up to 15 seconds, and one that times out is repeated on the next run instead of keeping flags the installed CLI rejects
- **MCP results that were too large**: `list_automations` and `get_workspace_config` return a preview of each prompt, with the full text in `get_automation_prompt`, and `get_plan` shortens review verdicts and returns one task in full with `task`
- **Advisor and CI repairs**: `recurring-failure` names CI repairs as such and leaves out repairs that made no changes
- **Usage limits in dashboard chats**: a limit reported by Claude Code or Codex during an assistant or plan supervisor turn is recorded, so the chat shows the pause and the next message does not start another failing turn
- **Jira attachments that share a name** are saved as separate files instead of overwriting each other, and a failed download is reported without `--verbose`
- **Blocked Linear requests are explained**: an empty 403 says that a proxy or firewall probably blocked the request and which host to allow, instead of ending in a blank message
- **Disabled automations** no longer show a next run or "Due now" in the dashboard, `devintern worker automations`, and MCP results
- **Dashboard layout**: "Run now" stays visible on the Automations page at laptop widths, the **Enqueue task** button stays visible in the New task dialog at laptop and phone heights, and Trial badges and "Yesterday" times stay inside their columns on the Runs page

### Technical

- Offline e2e coverage for teammates' pull requests and GitHub App pull request creation, who may steer a run on a GitLab merge request, change requests from the dashboard, dependents of blocked runs, the self-review loop, `max_open_prs`, diverged base branches, pre-push hook repair, execution preferences in a ticket, provider network blocks, artifact uploads to S3-compatible storage, assistant chat turns, Jira attachments, relay team connections, weekly recap and digest delivery, Codex usage limits, auto-merge policies, tracker outages, and supervisor fix-up tasks and turn caps
- Advisor thresholds tested at their exact boundaries, flaky and slow tests fixed, and the unit test run fails when a test moves the HEAD of the real checkout

## [2.55.0] - 2026-12-25

Model routing and workspace advice release: a worker can choose the implementation model from the predicted size and traits of a task and compare models on a fair split, `worker advise` reports recurring workspace problems, and pull request reviews get an answer to every comment. A blocked ad-hoc task can be answered when it is re-queued, and jobs wait instead of using up retries when the AI provider refuses the network.

### Added

- **Model routing**: `[[model_routing.rules]]` in `workspace.toml` choose the implementation model from the size and traits the feasibility check predicts, either fixed or from a weighted split. The choice is kept for the task's later runs and shown in the task log, `worker runs show`, and on the run page. Without rules nothing changes
- **Compare models**: `devintern worker stats` (text and `--json`) and the dashboard Stats view show pull request outcomes per implementation harness and model (merged, CI fixes, feedback, tokens per merged PR), and compare the models of each routing split on the tasks the split assigned
- **`devintern worker advise`**: finds recurring workspace problems, such as schedules that stopped running, automations that keep failing, and CI repairs that change nothing, and shows each with its numbers and a next step. Findings can be dismissed and reopened, and are also available from `GET /api/advisor` and the `get_advisor_findings` MCP tool
- **Answers on pull request reviews**: the agent answers questions and explains declined suggestions on the pull or merge request, so every comment it handles gets a visible outcome
- **Answer a blocked ad-hoc task**: `devintern worker add --resume <key> --message <text>`, or the reply field on the dashboard run page, sends the agent your answer with the re-queue
- **Search runs**: the dashboard Runs page and `devintern worker runs --search <text>` find runs by ticket key, title, repository, automation, branch, or PR number. Dashboard rows show the task title
- **More token usage**: tokens are recorded for Grok Build and OpenCode, and cache-write tokens for Claude Code and Codex are shown in `worker stats`, `worker runs show`, and the dashboard
- **Pull request titles in the dashboard**: rows on the Pull requests page lead with what each PR is about
- **Try mode explains its suggestions**: each suggested first task is listed with a reason and its files, the most useful first, with the elapsed time during the scan. The first PR is titled with the task title alone

### Fixed

- **Merging the PR closes the GitHub issue**: the PR body says `Closes #<issue>`, or `Part of #<issue>` for unfinished work, when the issue is in the PR's repository. GitLab merge requests do the same, and closing keywords copied from ticket titles no longer close unrelated issues
- **Jobs wait when the AI provider refuses the network** (HTTP 403 in Claude Code): the job moves to the next harness or is deferred without using up a retry, and the reason says to check the VPN, proxy, or region
- **CI repair re-runs the failed job once**: when the agent decides no code change is right, the worker re-runs the failed GitHub Actions jobs once per commit instead of asking the agent again, and hands the PR to a person if that is not possible. Re-running needs the optional **Actions: Write** permission
- **`devintern init` continues an unfinished worker setup** instead of stopping at "This checkout is registered", and `worker doctor` names a missing ready-tasks query
- **One prompt fewer in the worker wizard** (DEV-228): it goes straight to the sign-in address, where Enter skips, instead of asking whether to sign in first
- **Kimi Code works**: `AGENT_HARNESS=kimi` builds the right flags for the newer Kimi Code as well as the older `kimi-cli`, and the sandbox grants access to `~/.kimi-code`
- **Separate temp directory for each agent run**, removed when the run ends, so one run's cleanup no longer deletes another's scratch files
- **Pre-push validation** no longer runs the hook again when the fix agent's own push already ran and passed it for that commit
- **State database**: processes that open the same database at once no longer crash with "duplicate column name"
- **Dashboard Inbox**: delegated-work rows show how many PRs merged, are open, or were closed instead of "N PRs open" forever, and long link lists are collapsed
- **Dashboard plan notifications** open the plan in the dashboard you are using

### Technical

- Auto-merge split into focused modules (types, decision, CI gate, safety review, status) with no intended behavior change
- Offline e2e coverage for the GitHub App in `webhook serve`, GitLab relay connection and artifact uploads, auto-merge gates, sign-in hand-off, conformance review, MCP task waiting, Bitbucket pull request diffs, and harness token usage; four worker tests no longer fail on a busy machine

## [2.54.0] - 2026-12-24

Public repositories and agent usage release: a signed-in account can run the worker and `webhook serve` on public repositories without a paid plan, every agent step records its model, time and tokens, and `verify` and `auto-review` can use their own harness and model. A signed-out agent is reported at setup and no longer counts as a failed attempt at a ticket, and tasks the worker is holding are listed with the reason and can be cancelled immediately.

### Added

- **Free for public repositories**: a signed-in account without a paid plan can run the worker, single tasks, and `devintern webhook serve` on repositories confirmed public. Private, internal, and unknown-visibility repositories are held with the reason and the plan they need. `worker doctor`, `init`, and service install show the coverage per repository, and the PR footer stays on for this tier
- **Own model for `verify` and `auto-review`**: set `harness`, `model`, `effort`, and `fixModel` on either pipeline step to review with a different or cheaper model than the implementation. If the step's harness is limited or cannot start, the pass runs on the task's own harness
- **Agent time and tokens per step and model**: the dashboard Stats view and run page, and the matching `worker` commands with `--json`, show which steps and models use the most agent time and tokens, and how often each model's verify passes approve the work. Tokens are recorded for Claude Code and Codex
- **Predicted task size and traits**: the feasibility check records the expected PR size and the kind of judgment a task needs, shown in `worker runs show` and on the run page. The prediction does not change the run
- **Open automation suggestions in one place**: the dashboard Inbox lists open suggestions from all automation runs, and `devintern worker suggestions` prints them. `devintern worker add --suggestion <id>` links a new task to the suggestion it covers and marks it delegated
- **Held tasks in the queue**: the dashboard's Queued list shows tasks the worker has claimed but not started, with the reason (daily cap, memory, disk space, or a free slot)
- **Recommended answers on plan questions**: when the plan supervisor offers options it recommends one with a reason, shown on the dashboard, in `worker plans`, and in notifications
- **Shorter GitHub Issues setup** (DEV-235): the wizard takes the repository from `origin` when it can and no longer asks for status labels. Use `--customize` to be asked for the repository
- **CI repair explains itself**: when the agent decides no code change is right, the "I could not fix" comment on the pull or merge request quotes what it found
- **Dashboard Runs filters in the URL**: filters and page survive Back and reload, and a filtered list can be bookmarked or shared

### Fixed

- **Public repositories: only trusted text reaches the agent**: on a public GitHub repository, issue comments from people without write access are left out of the prompt and no longer retry a task, and an outsider's issue is held when it was edited after the trigger label was applied, or when only accounts without write access applied the label. Someone with write access re-applies the label to release it; for a labelling bot, add it to `GITHUB_TRUSTED_BOTS`
- **Signed-out agents**: setup and `worker doctor` report an installed but signed-out agent as a step to take instead of ready, and a sign-out during a run is a start failure that is retried with backoff instead of a failed attempt that leaves the ticket stuck
- **Cancelling a held ad-hoc task takes effect immediately** instead of when the task is admitted
- **`worker harness clear-limit` releases ad-hoc tasks** held for that harness, and `--until` can shorten a limit
- **`webhook serve` waits until the stated reset time** of a structured usage limit instead of 10 minutes, and charges the limit to the harness that ran
- **Webhook deliveries run once**: a restart no longer re-runs a delivery that a redelivery already handled
- **Pollers wait during a pending restart**: tracker polling, CI repair, and auto-merge no longer claim ready work on every poll while the worker waits to restart
- **Disk gate on small filesystems**: the free-space and inode limits are capped at 10% of the filesystem, so a small `/tmp` no longer holds every job forever
- **Dashboard "over capacity" warning** appears only when more jobs run than the scheduler allows
- **Plans: a partial task with a PR** counts as delivered and no longer raises a "did not finish" question
- **Automation suggestions are stored again**: trimming late replies from the final report no longer drops the suggestions block
- **Git hook repair sees the failure**: the fix prompt includes the failing hook output and asks the agent to re-run only the failing check first
- **Auto-merge and conflict runs keep their result** when the child process closes before its result data arrives
- **Assistant and plan supervisor turns honor `AGENT_CLI_PATH`**
- **OAuth token refresh while offline** reports a temporary network outage instead of asking to sign in and connect again
- **PR creation refused**: the advice names the credential that was actually used, and `worker doctor` says to grant write access when a `GITHUB_TOKEN` can push but cannot open pull requests
- **`worker doctor` SSH remotes**: a refused SSH remote gets an SSH key, host key, or network hint instead of HTTPS credential advice, and long git errors keep the reason at the end
- **Setup wizard**: a failed DevIntern sign-in is asked again instead of being treated as skipped, and a first try run that did not finish is reported as such and keeps its task available
- **`--json` read failures**: `worker overview`, `queue`, `runs`, and the other read commands print one JSON error object instead of nothing
- **Bypassed hooks are still flagged**: a report such as "could not commit without `--no-verify`" is listed as a verification caveat again
- **Branches are pushed with full refspecs**, so a tag with the same name or a `push.default` setting no longer breaks or redirects the push
- **Live worker state is protected**: scripts and tests that import DevIntern modules can no longer write to the live state database
- **Owner-only files**: new `workspace.toml` and generated task files are readable only by their owner, and rewriting tracker settings keeps the existing file mode
- **Markdown task keys made only of dots** are rejected, so output cannot land outside the task's own directory
- **Auto-review git commands and CLI lookups run without a shell**, so quoting no longer affects them
- **Agents keep logs and scratch files in a private temp directory**, so concurrent runs no longer overwrite each other's output
- **`devintern --help`** shows the repository default branch as the `--pr-target-branch` default

### Technical

- Moved to Bun 1.5.0, `bun check` for type checking, and `bun test --parallel` for the unit tests
- The webhook review commit, pre-push check, and push loops share one git hook retry engine
- The release workflow waits longer for npm to serve a new version before publishing to the MCP Registry
- Offline e2e coverage for usage-limit failover, webhook crash recovery, orchestrator plans, dashboard proposals and suggestions, CI repair, agent merge review, and public repositories; Unix socket tests are skipped when the sandbox refuses sockets

## [2.53.0] - 2026-12-21

Disk pressure and failure-reporting release: the worker pauses new jobs when the temp or workspace filesystem is nearly full, a scheduled automation that fails to start records a failed run and retries once instead of silently losing the occurrence, and the CI-fix log excerpt keeps the first error when many tests fail.

### Added

- **Worker pauses new jobs when disk is nearly full**: when the temp or workspace filesystem runs low on space or inodes, the worker holds new jobs (running jobs continue), logs why, and shows "Waiting for free disk space" on the dashboard instead of starting jobs that fail with `ENOSPC`. Set `DEVINTERN_DISK_ADMISSION=0` to turn it off

### Fixed

- **Scheduled automation start failures no longer drop the occurrence**: a scheduled run or estimation that fails to start records a failed run with the reason and queues one catch-up a few minutes later, and a child that dies before creating its run is recorded as failed
- **CI-fix log excerpt keeps the first error**: when a log is over budget, runs of `(fail)`/`(pass)` lines are collapsed and whole lines are kept from the start and the end, so the agent sees the first error and stack trace instead of only per-test summary lines
- **Wizard and doctor list the sign-in before `connect github`**: the "what is left" output in `init`/`worker init` and the `worker doctor` closing line put the DevIntern sign-in first, list each step once, and number multiple steps
- **Push failures caused by the user's setup are not reported as crashes** (DEVINTERN-1B): a push rejected by a hook, remote rule, credentials, or network still fails the run but is no longer sent to error tracking

### Technical

- CI failure watcher split into focused modules (auth-failure throttle, CI-fix CLI, green backoff, log excerpt) to stay within the lint ratchet
- Offline e2e coverage for the worker daily caps and host memory/disk admission, hook-rejected WIP commit resume, Sentry integration token refresh through the relay, and `LICENSE_KEY` admission and revocation on the worker daemon

## [2.52.0] - 2026-12-20

Review worktree and CI-fix release: idle PR review worktrees live under the workspace instead of the temp directory and are cleaned up at startup and hourly, dead Sentry authorizations recover through the relay without a manual reconnect, and the CI-fix prompt names the commit the checks failed on.

### Added

- **CI-fix prompt names the failing commit**: the prompt for a failing CI run includes the short SHA the checks failed on and says it is the current head of the branch, so the agent investigates CI-only differences instead of assuming the failure is stale

### Fixed

- **Review worktrees are kept on disk, not in the temp directory**: idle PR worktrees default to `<workspace>/review-worktrees`, so a tmpfs `/tmp` no longer runs out of inodes and fails every worker job with `ENOSPC`. Idle worktrees are cleaned up before a new lease is written, at worker startup and hourly, and auto-merge defers on `ENOSPC` instead of spending the PR's attempts
- **Dead Sentry authorizations are retried**: a dead authorization asks the relay to recover it at most every 15 minutes, so a lost token refresh no longer needs a manual reconnect
- **Committing without `--no-verify` is not reported as a bypassed check**: a delivery report that says it committed without `--no-verify` is no longer listed as a verification caveat, while any other mention still is
- **CI fix agent making no changes is not reported as a crash** (DEVINTERN-1X): the run still records as failed but is no longer sent to error tracking

### Technical

- Offline e2e coverage for the dashboard port retry, Linear agent-session stop during publishing, orchestrator plan results reported to T3 Code threads, and Sentry auto-fix from a deep workspace path with a 403 token in source health; run-harness test mocks keep the real run-recorder exports

## [2.51.0] - 2026-12-19

Usage limits and GitHub sign-in release: a run interrupted by a usage limit keeps its work, stays on its branch and resumes the agent session, limits are detected per harness from typed events instead of matching agent text, and harnesses that report quota are routed away from before they run out. `worker connect github` and `worker init` set up "Sign in with GitHub" instead of a personal access token, tasks delegated from a T3 Code thread report their results back to it, and runs whose process died are settled instead of staying in progress.

### Added

- **Sign in with GitHub in `worker connect` and `worker init`**: `devintern worker connect github` and the setup wizard connect GitHub through the DevIntern AI App instead of a personal access token. Non-interactive `worker init` prefers sign-in over a saved `gh` token, even for users not signed in to DevIntern yet, and `worker doctor` counts `--create-pr` and `open_pr` when checking for a GitHub credential
- **`connect github` offers sign-in when another worker owns the repository**: when another live worker serves the repository's events and the workspace has no usable GitHub credential, sign-in still runs without taking the registration over
- **Usage limit mid-run: preserve work and resume**: a run stopped by a usage limit saves its work, and the retry stays on the same branch and continues where the limit hit instead of starting over on an `-attempt-2` branch. A retry on the same harness resumes the agent session with a short continuation prompt, also when a Git hook rejected the WIP commit
- **`usage_limit_resume = "wait"`**: holds a task that hit a usage limit until the harness it ran on is available again, then resumes it there. The default, `"failover"`, keeps retrying on the next harness
- **Quota-aware routing**: harnesses that report remaining quota are routed away from before they hit a hard usage limit
- **Results reported back to T3 Code threads**: settled tasks delegated from a T3 Code thread report their PR and summary back to it, and orchestrator plans post when they complete or block and for each question or blocker
- **Plans: dismiss supervisor questions**: DevIntern's questions about a task close when the task moves on, and a person can dismiss any open question
- **Dashboard run detail links a newer attempt**: a failed or escalated run's page links to the newest attempt at the same work and its PR, and warns before retrying a run that was superseded
- **Dashboard port retry**: when the dashboard port is in use, the worker retries in the background, names the process holding the port, and logs when the dashboard comes up

### Fixed

- **Usage limits decided when the agent exits**: an agent that reads or quotes a usage-limit message is no longer killed and its harness sidelined; limits are detected per harness from typed events, a first limit is rechecked after 10 minutes, and a result completed before the limit is kept instead of deferred
- **Runs whose process died are settled**: such runs no longer stay `in_progress`, their work is kept for resume, and `worker cancel` clears them without a restart
- **Worker restart hold keeps queued work**: during `worker restart --when-idle` or an idle self-update, queued tasks no longer spend their deferral budget or pick up a backoff, and scheduled automations that come due run once admissions reopen instead of being lost
- **Stored GitHub connection needing re-authorization stops the run early**: the run fails before any clone or agent work and names `devintern worker connect github`
- **Onboarding: a GitHub repo with no PR credential no longer reads as ready**
- **Clone, fetch and doctor use team credentials**: a private HTTPS repository whose token lives in a team's `env_file` is cloned and checked with that token
- **Doctor repo access fixes for GitHub sign-in** name the DevIntern AI App installation instead of `GITHUB_TOKEN`
- **`connect github` reporting**: an unfinished sign-in is no longer reported as connected, a working credential alongside an ownership conflict is no longer a failure, and worker ownership stays current after connects and disconnects
- **Wizard GitHub setup**: skipping GitHub sign-in saves the setup instead of re-asking and aborting, and an exported `GITHUB_TOKEN` (or `GITLAB_TOKEN`) is used instead of failing with "GITHUB_TOKEN is required". Setup says pull requests are marked "with DevIntern AI"
- **`worker login --json`**: relay pairing no longer crashes with a stack overflow
- **Delivered tasks get a normal commit message**: saved WIP preservation commits are reworded before verification and auto-review, so a pull request no longer merges as a WIP commit
- **Linear stop reports what was published**: a stop during publishing reports a branch that was pushed or a PR that was opened
- **Auto-merge records the real error** instead of "task process died" when the merge step throws
- **Task worktree names are capped** so long error-monitor task paths no longer fail with "File name too long"
- **No warning for a missing `pr_status`** on a default setup
- **Code-host responses are checked**: GitHub, GitLab and Bitbucket responses are parsed field by field, so one null `html_url` no longer hides other open PRs or skips labels; malformed GitHub responses are never treated as transient; an unreadable PR state is retried instead of answered as closed; and GitLab CI never reports success when a job or status entry is unreadable
- **Task output and prompt temp files are private**: they live in per-user directories with owner and mode checks instead of fixed names under the shared temp directory
- **Expected setup errors are not reported as crashes**: an expired GitHub connection (DEVINTERN-1T) and a missing GitHub configuration at PR creation (DEVINTERN-1R) are no longer sent to error tracking

### Technical

- Jira and Azure DevOps API responses are parsed where they enter, and the `no-explicit-any` exemption is removed
- License checks pin the Polar API version to `2026-10`
- Offline e2e coverage for usage-limit work preservation and session resume, worker auto-merge when GitHub rejects the merge, and T3 Code thread result reports; tests no longer leak temp directories

## [2.50.0] - 2026-12-16

Error monitors and GitHub connection release: Sentry issues that regress after a fix are worked again, fix PRs get issue-based titles that no longer resolve the Sentry issue on open, and the Sentry comment links the PR. The CLI can use a stored GitHub connection token refreshed through the relay, `worker doctor` checks that the relay holds a route for every connected integration, and the webhook server caps request bodies.

### Added

- **Error monitors act again on regressed issues**: a Sentry issue that regresses after being fixed runs once more for each regression, on its own task key and branch, unless an earlier fix PR for it is still open
- **Error-monitor PR titles name the issue, and the Sentry comment links the PR**: fix PRs read `[<task-key>] <SHORT-ID>: <issue title>`, and a successful run comments `DevIntern opened a fix: <PR URL>` on the Sentry issue. Titles carry no closing keyword, so opening a fix PR no longer marks the Sentry issue resolved
- **`worker doctor` checks relay routes**: a new **Relay routes** row compares connected Sentry, Linear, Jira, GitLab and GitHub integrations with the relay's registrations and prints the `devintern worker connect …` command (or `--takeover`) for anything missing. See `docs/code/relay.md`
- **Stored GitHub connection**: GitHub access can come from a GitHub connection stored in the workspace and refreshed through the relay, after an explicit `GITHUB_TOKEN` and before a custom GitHub App. It is used by PRs, reviews, GitHub Issues, git operations and agent processes
- **Hint for mistyped worker commands**: `devintern connect sentry` and similar word-only arguments print ``Did you mean `devintern worker connect sentry`?`` instead of pulling the repo and failing with tracker errors

### Fixed

- **Webhook server caps the request body**: bodies over 25 MiB get `413 Payload too large` before any signature or JSON work
- **Sentry fix agent rejects bad input instead of hiding crashes**: the task brief tells the agent to validate invalid input or state with a clear error rather than swallow it or fall back to a default
- **Wizard try run no longer causes a base-branch prompt**: after "Try it on this repo first", `devintern worker init` switches back to the starting branch and does not offer the run's branch as the base
- **`worker logs` levels**: lines with `error` or `warn` inside a path or hyphenated name (such as `error-fixes/…`) are no longer shown as errors, and the fleet start line shows the task file name
- **Linear and Sentry connect with newer relays**: when the relay registers the Sentry installation or Linear organization during the token exchange, the separate registration call is skipped; older relays still work
- **GitHub connections without a login**: a GitHub token saved without the user's login and id is still used, and the identity is filled in later

### Technical

- GitHub App API responses are parsed with zod instead of cast to `any`
- Offline e2e coverage for Sentry regressions and fix PR titles, the stored GitHub OAuth token, and `worker connect linear --api-key` and `jira --api-token` relay registration

## [2.49.0] - 2026-12-15

Sentry integration release: `devintern worker connect sentry` can connect Sentry through the DevIntern integration instead of a hand-made auth token, and new Sentry issues now start a fix right away instead of waiting for the next poll. `worker doctor` checks that `GITHUB_TOKEN` can open pull requests, stacked PRs no longer stay stale after a restack conflict, and the setup wizard asks GitLab and Bitbucket checkouts for their own token.

### Added

- **Connect Sentry through the DevIntern integration**: on sentry.io, `devintern worker connect sentry` installs the integration in Sentry, takes a one-time claim code and lets you pick projects; tokens are stored in `~/.devintern/credentials/sentry.json` and renewed through the relay. New flags `--no-wait`, `--claim <code>` and `--token` (the auth-token flow, still required for self-hosted Sentry), and `--json` emits `sentry_authorize` and `sentry_project` steps. `worker init --customize` offers the integration first, and `worker doctor` reports its state. See `docs/code/sentry-integration.md`
- **Sentry issues trigger an immediate poll**: with the integration, a new Sentry issue polls the matching monitors right away, and uninstalling the integration flags the credential and logs `devintern worker connect sentry --org <slug>` to reconnect
- **`worker doctor` checks that `GITHUB_TOKEN` can open pull requests**: a token that can push but lacks Pull requests: Read and write fails the check with the permission to grant

### Fixed

- **Sentry issue webhooks reach the worker**: connecting the integration registers the Sentry installation with the relay, so issue events are delivered instead of dropped. Re-run `devintern worker connect sentry` to repair an installation connected earlier
- **Sentry integration for allowlisted accounts**: the capability check sends your sign-in token, and a relay that refuses the integration shows a message pointing to `devintern worker connect sentry --token`
- **PR creation 403 is actionable**: a GitHub token without pull request permission fails PR creation with the permission to grant instead of GitHub's bare "Resource not accessible" text, and the failure is no longer retried
- **Stacked PRs no longer stay stale after a restack conflict**: when rebasing onto the new base conflicts, the base is merged in instead; a real conflict is left for base sync, and a rewritten base asks for a manual rebase. A conflict is retried when the base moves, without restarting the worker
- **Wizard asks GitLab and Bitbucket checkouts for their own token**: `devintern worker init` follows the `origin` host, asking GitLab checkouts for a `GITLAB_TOKEN` and naming `BITBUCKET_TOKEN` for Bitbucket, instead of asking for a GitHub token

### Technical

- Bitbucket PR responses are parsed with zod instead of cast to `any`
- Lockfile updates for `tar` and `minimatch` security advisories
- Offline e2e coverage for Sentry relay events, the PR-permission doctor probe, stacked PR restack conflicts, GitHub address-review `--ci-feedback`, the GitHub Issues one-shot lifecycle, and relay registration for Trello, Asana and Azure DevOps

## [2.48.0] - 2026-12-15

PR review and plans release: the dashboard shows agent PR diffs in place with the PR description, comments and a per-file "Viewed" checkbox, and groups PRs by repository. Plans compare open PRs of the same plan in pairs and re-review finished tasks after contract changes. Linear, GitHub and GitLab attachments are now downloaded during task runs, rebased review branches are pushed with a lease, and an unreachable sign-in server no longer counts as signed out.

### Added

- **Dashboard: view agent PR diffs in place**: each row on **Pull requests** has a **Diff** link to an in-dashboard page with the changed files, additions and deletions, collapsible files and a unified/split toggle. Large files and lockfiles start collapsed, and very large PRs say what was left out
- **Dashboard PR diff: description, comments and "Viewed"**: the diff page shows the PR description and comments (sanitized markdown, read-only), a "Viewed" checkbox per file with an "N of M files viewed" count, and renders only the diff lines near the screen so large diffs stay fast
- **Dashboard: PRs grouped by repository**: the Pull requests page shows a header with each repository's name and PR count, followed by its PRs
- **Plans: paired interface review**: open PRs of the same plan in different repositories, or with no dependency between them, are compared in pairs; a mismatch goes to the supervisor with both sides and shows under both tasks in `plans show`, the dashboard plan page and the final report
- **Plans: exact interfaces for cross-repo tasks**: proposing a plan warns when tasks in different repositories have no `Interfaces` section with a literal JSON or HTTP example, and finished open PRs are reviewed again after `amend_contract` or when a follow-up task finishes. See `docs/code/orchestrator.md`

### Fixed

- **An unreachable sign-in server no longer counts as signed out**: a signed-in worker with a paid license keeps running on its last successful license check for up to 72 hours when the sign-in server cannot be reached. Without such a check, it says the server is unreachable, and rechecks after 5 minutes when paused. At startup, `devintern worker` and `devintern webhook serve` stay running and check again every 5 minutes until the server answers
- **Linear, GitHub and GitLab attachments are downloaded**: files attached to or embedded in issue descriptions and comments are saved to the task's `attachments` folder and `task-details.md` links to the local copies; a second file with the same name is saved as `image-2.png` instead of being skipped. Credentials stay pinned to each tracker's upload host
- **Rebased review branches are pushed with a lease**: when review feedback asks for a rebase, `address-review` and the webhook review pipeline publish the rewritten PR branch with a lease instead of failing as diverged
- **Jira incomplete-run comments no longer claim success**: short agent output on an incomplete run is shown as printed, or "The agent produced no output." when there is none
- **Agent exit reason skips the Claude Code workspace-trust notice**: the real error, such as a Claude subscription billing problem, is recorded instead
- **Markdown tasks with `status: To Do` match the default query**: status values now match ignoring case, spaces, `-` and `_`, so `To Do`, `TODO`, `to-do` and `to_do` all match `status=todo`
- **Plan view reads a consistent snapshot**: `plans show` and the plan list no longer report an open question alongside an idle supervisor

### Technical

- The release workflow smoke-tests the packed tarball before publishing it
- Offline e2e coverage for agent PR diff and discussion, attachment downloads for Linear, GitHub Issues and GitLab, confidential tasks on GitHub, open-question and max-turns halts, review pushes with a lease, and Worker Pilot activation and session expiry
- Faster unit tests for relay capability probes, and agent-process tests no longer inherit worker output forwarding

## [2.47.0] - 2026-12-11

Sign-in and confidentiality release: CLI sign-in now prints a confirmation code to type in the browser, confidential tasks keep their ticket text out of commits, PRs and pushed branches, and the dashboard demo export leaves out security-sensitive runs. Runs that stop on agent questions or the max-turns limit are escalated instead of recorded as succeeded, and verify no longer spends fix rounds on requirements that belong to another repository.

### Added

- **Sign-in confirmation code**: every `devintern login` method prints a short code such as `BCDF-GHJK` next to the sign-in link. If the devintern.com page asks for it, type the code from your own terminal; never enter one someone sent you. `--no-wait` prints the code (and includes it in `--json`), and re-showing the same pending sign-in shows the same code. See `docs/code/worker-setup.md`
- **Confidential tasks**: a task labeled `confidential`, or whose title contains `[Confidential]` or `[Security]`, commits as `feat: implement KEY`, opens its PR as `[KEY] Confidential change` with no ticket text or run artifacts, and pushes an unfinished branch only when the code host confirms the repository is private. `CONFIDENTIAL_LABELS` and `CONFIDENTIAL_TITLE_TAGS` replace the defaults
- **Dashboard: how gaps were addressed**: a task with conformance gaps or contract violations shows a "How this was addressed" block with answered and open questions and supervisor decisions, each with its reason
- **Dashboard assistant can edit automation prompt files**: changes to an automation's `prompt_file` are submitted as a proposal you apply or discard; the next run reads the new file without a reload

### Fixed

- **Agent questions and max turns escalate**: a run that stops because the agent asks for input or hits the max-turns limit is recorded as escalated with that reason, and a markdown task is no longer marked Done
- **Verify and cross-repository requirements**: requirements that belong to another repository or need a person no longer block verify or use fix rounds; they are listed as remaining work
- **Unverified repos are polled at normal cadence**: while the relay is healthy, GitHub repos without a verified relay registration are polled every tick instead of every 30 minutes, and the worker logs which repos it polls directly
- **Demo export leaves out security-sensitive runs** by default

### Technical

- Fixed a timing flake in the Markdown dependency e2e test

## [2.46.0] - 2026-12-11

Bug report and conflict-resolution release: `devintern report` can flag a security issue, asks before attaching a run and sends shorter, more useful log tails. A base-sync conflict resolver now stops when its PR closes, its hook-fix prompt shows the failing lines, and its transcripts link to the run. Verify no longer blocks on requirements only PR delivery can meet.

### Added

- **`devintern report --security`**: flag a report as a security issue with `--security` or the new interactive question; the report is handled privately. The preview shows the attached run's status, reason and start time and asks "Attach this run?" unless `--run` was given. The description prompt shows a short template and warns once about very short descriptions, and non-security reports show an upgrade hint when a newer version is published. See `docs/code/reporting-bugs.md` and the new `SECURITY.md`

### Fixed

- **Conflict resolver stops when its PR closes**: when the worker sees a PR closed or merged while its base-sync conflict resolver is running, it kills the resolver and its agent and records the run as `abandoned` ("cancelled: the PR closed during base sync") without using up an attempt. A resolver timeout now also stops the agent's process tree
- **Hook-fix prompt shows the failing lines**: when a pre-push or pre-commit hook rejects the conflict resolver's push, the prompt includes the failing tests, type errors and lint hits with context plus the tail of the output, and names a temporary file with the full output
- **Conflict-resolution transcripts link to their run**: resolver agent transcripts are recorded under the run (origin `conflict_resolution`, label `conflict-resolution`) instead of an unlinked `address-review` log
- **Verify no longer blocks on delivery-only requirements**: acceptance items that only opening the PR can satisfy (attachments, PR description, comments, labels, reviewers, merging, tracker posts) are no longer reported as blocking, so finished work is not escalated before its PR is created
- **`devintern report` keeps pasted descriptions**: the multiline description prompt no longer drops pasted lines, which could leave it waiting for the closing `.`; repeated log blocks are collapsed and lines near the attached run are kept first
- **Jira Data Center and Server are reported as unsupported**: `worker init`, `worker connect --help` and the `worker connect jira` fallback notice now say only Jira Cloud is supported, and the Jira guide puts the OAuth section first

### Technical

- Offline e2e coverage for Linear OAuth connect, token refresh and revoked grants; Jira OAuth token refresh, revoked grants and webhook refresh; and signed-in entitlement, Worker Pilot verdicts and offline grace for the worker
- The `worker init` input-error e2e test no longer depends on the live relay

## [2.45.0] - 2026-12-10

Jira OAuth release: on Jira Cloud you can now connect DevIntern with Atlassian OAuth through the relay instead of an email and API token, and the worker keeps a dynamic Jira webhook alive so issues are picked up without polling. This release also stops signed-in workers from pausing every few hours, keeps tracker credentials on tracker hosts when downloading attachments, and makes the merge-safety review see the task the operator asked for.

### Added

- **Connect Jira Cloud with OAuth**: `devintern worker connect jira` authorizes DevIntern through the relay on a laptop, over SSH or headless (`--no-wait --json` returns a `jira_authorize` step, and a `jira_site` step when several sites are available). The worker refreshes the tokens itself through the relay. `--site`, `--status`, `--complete`, `--takeover`, `--disconnect` and `--api-token` are supported. Data Center, `--no-relay` and a relay without Jira OAuth keep using the API token. Actions appear under the Atlassian account that approves the connection. See `docs/code/jira-integration.md`
- **Jira OAuth in `worker init` and the setup skill**: `worker init` asks for the site URL first and offers "Connect with Atlassian" before an API token on Jira Cloud. Headless init no longer requires `JIRA_EMAIL` and `JIRA_API_TOKEN` when the relay offers Jira OAuth; it exits 2 with a `jira_authorize` next step instead
- **Instant Jira pickup with a dynamic webhook**: connecting Jira with OAuth registers a webhook for the workspace's Jira projects, and the worker refreshes it at startup and every 24 hours before Atlassian's 30-day expiry. `--disconnect` deletes it. If registration fails, the worker keeps polling, and `worker doctor` warns when the webhook failed, expired or is within 3 days of expiry
- **`worker doctor` reports the Jira connection**: the Jira credentials row shows the credential kind, site, account, whether re-authorization is needed, and the webhook expiry

### Fixed

- **Signed-in workers no longer pause every few hours**: the sign-in token is refreshed when 5 minutes or less are left, concurrent refreshes share one request, session file writes are locked and atomic, and a license check rejected with 401 refreshes and retries once
- **Tracker credentials stay on tracker hosts (security)**: Linear attachment downloads send the Linear credential only to `https://uploads.linear.app`. Jira, Asana, Azure DevOps and GitLab downloads likewise send their credentials only to the tracker's own hosts, including across redirects, and an attachment title can no longer write outside the attachment directory
- **Merge-safety review sees the operator's task**: when a person wrote the task behind a PR, the auto-merge review gets its title and description, so a default change the operator asked for is no longer held. The PR comment says "Reviewed with the operator's task"
- **Supervisor follow-ups stack on the PR they fix**: a follow-up task that names a plan task's PR now depends on it, starts from that PR's branch and targets it. A run that only moved onto commits another branch already has no longer delivers them as its own work
- **Doctor names the right tracker**: when an OAuth source is not connected yet, `worker doctor` and `worker init --json` name that source's tracker (for example "Jira is not connected yet") and give its `devintern worker connect` command
- **Dashboard Overview is readable on phones**: busy rows in **By repository** keep the repo name visible, and expanded **Queued** rows stack the title above the kind and time
- **Agents no longer report a run blocked because they could not comment on the ticket**: when DevIntern will post the final summary to a tracker ticket, the implementation prompt now says so and asks the agent to put anything meant for the ticket in that summary
- **A ticket run that needed no changes now comments its summary**: with `--allow-no-changes`, a run that changes nothing posts the agent's final summary on the ticket (unless `--skip-comments`)
- **Escalated tracker and ad-hoc runs show as escalated in the worker log**: the worker logs `🛑 [poll:<tracker>] <key> escalated: <reason>` instead of `✅ … completed`, and logs the same kind of line for an ad-hoc task. A polled run recorded as failed (for example, pushed but the PR could not be created) logs `❌ … failed: <reason>`

### Technical

- Linear and Jira OAuth share one credential store (per-credential lock, atomic 0600 writes), relay capability probe and OAuth relay helpers
- Offline e2e coverage for headless Jira OAuth connect, webhook registration and a worker run from a relayed Jira delivery
- Scheduled lint-ratchet cleanup

## [2.44.0] - 2026-12-09

Cleanup release: `worker init` in try mode no longer asks for a task query, a failed non-interactive init lists the fixes before the sign-in step, worker logs and harness transcripts stay readable instead of filling with review output and token deltas, and supervisor, conformance and verify follow-up prompts frame every agent-written field.

### Fixed

- **Try mode skips the task query prompt**: `worker init` in try mode checks and saves `[defaults].task_query = "status=todo"` without asking for it. `--customize`, or a query that fails its check, still shows the prompt
- **Failed `worker init` lists the fix first**: when `worker init --non-interactive --sign-in <method>` fails a tracker, credential or repository check, `complete-sign-in` comes after the fix and retry steps in `nextSteps`, and its message says to run it only after a successful re-run, which reuses the pending sign-in
- **Review agent output stays out of the worker log's errors**: auto-merge, resolve-conflicts, address-review and CI-fix runs no longer turn each line of the agent's transcript into an `error` entry in the worker log. The transcript is still saved in the run's harness log
- **Readable assistant and supervisor transcripts**: assistant, plan-supervisor and conformance-review transcripts from Claude Code leave out the per-token `stream_event` lines and keep the complete messages and result, so they are about a tenth of the size
- **Agent-written fields are framed in orchestrator prompts**: verification caveats, the plan title and goal, task titles and the previous reviewer reply are framed as untrusted content or collapsed to one line in supervisor, conformance and verify follow-up prompts, so a newline or forged marker cannot start a fake section

### Technical

- The run recorder is split into separate store, row and type modules
- Offline e2e tests fail fast with a rebuild hint when the built CLI is stale, and a flaky `worker-jira-polling` scenario is fixed
- Offline e2e coverage for the Linear agent-session delegation lifecycle and stop over the relay, and for a per-repository `AGENT_HARNESS` pin over the worker chain

## [2.43.0] - 2026-12-08

Linear app release: you can connect DevIntern to Linear with OAuth instead of an API key, delegate an issue to DevIntern's app user, and follow the run in the Linear agent session, where replies steer the PR and **Stop** halts the run. Sign-in now finishes through a devintern.com hand-off, so it works over SSH and on headless workers, the supervisor gets larger plan-aware limits, and `devintern worker plans` can propose, enqueue and steer plans.

### Added

- **Connect with Linear (OAuth)**: `devintern worker connect linear` authorizes DevIntern as a Linear app on a laptop, over SSH or headless (`--no-wait` returns a `linear_authorize` step), and the worker refreshes the tokens itself through the relay. `worker init` and the setup skill offer it before an API key and keep a key you already saved. A team's own connection wins, then `LINEAR_API_KEY`, then the workspace connection. When the relay does not offer Linear sign-in, setup falls back to the API key. `devpm` keeps using only its API key. See `docs/code/linear-integration.md#connect-with-oauth-recommended`
- **Delegate a Linear issue to DevIntern**: delegating an issue to DevIntern's app user runs it without the ready label. The agent session gets a first activity within 8 seconds, a plan ("Check the issue is ready", "Implement", "Open pull request") that advances with the run, progress and the feasibility assessment, and the PR as its external link. An issue that is not ready ends with a question in the session. Replies are applied to the issue's open GitHub PR or GitLab MR, **Stop** cancels a running run, and the guidance set by Linear admins reaches the agent. Without an `in_progress_status`, a delegated issue moves to the team's first started state. See `docs/code/linear-integration.md#delegate-an-issue-to-devintern`
- **PR link on the ticket**: once a PR is created or adopted, it is linked from the task on every remote tracker (a Jira remote link, a Linear attachment, or a single comment), and linking the same PR again adds nothing
- **Plan commands in the CLI**: `devintern worker plans` adds `propose`, `enqueue`, `pause`, `resume`, `cancel`, `wait`, `questions`, `answer` and `instruct`, with the same validation, JSON and error codes as the MCP plan tools, so an agent without the MCP server can run a plan
- **Attach files in the Orchestrator and assistant**: the Orchestrator composer and assistant chat accept picked or pasted files (10 files, 10 MB each, 25 MB in total). A task or plan that names a file gets its own copy. See `docs/code/dashboard-assistant.md#attach-files`
- **Configurable supervisor limits**: `[orchestrator] max_supervisor_turns` now defaults to 4 per plan task with a minimum of 40, per-task turns to 5 and automatic retries to 3. The new `max_added_tasks` caps tasks the supervisor adds on its own (default `max(10, plan tasks)`). Turns and tasks you asked for in answers or instructions are not charged, and a plain "accept" closes without a model turn. See `docs/code/orchestrator.md#pause-resume-and-limits`

### Fixed

- **Sign-in works over SSH and on headless workers**: browser sign-in finishes through a devintern.com hand-off instead of `127.0.0.1`, so the CLI completes on its own without a pasted address or tunnel; `login --complete` without an address waits up to 10 minutes. Email sign-in opens a devintern.com page instead of requesting the link directly, since magic links now need a captcha
- **Headless sign-in pairs the relay**: `devintern worker login --complete '<address>' --json` no longer reports `Relay pairing did not run: Maximum call stack size exceeded`
- **A repo's `AGENT_HARNESS` is honored**: a repo or team `AGENT_HARNESS` that differs from the workspace one is now used for its runs and fails over only within itself, instead of being replaced by the worker's failover chain. See `docs/code/agent-harness.md#per-repository-harness`
- **Conformance review sees the whole picture**: PR diffs are fetched with the task repo's own `GH_TOKEN`/`GITHUB_TOKEN`, so private repos are no longer recorded as `conformance_skipped`. The reviewer gets the full task report, including Verification, and the supervisor can accept a verdict instead of asking you
- **`worker plans` argument handling**: flags may come before the action, a mistyped action or a non-`workspace.toml` `--workspace` file fails cleanly, and refusals point at the relevant plan or question
- **`delegate` MCP profile names only its own tools**: tool descriptions and the `devintern-delegate` skill no longer point at `full`-only tools, and the profile now includes `pause_plan` and `resume_plan`
- **Push rejected with a bare `failed` is retried**: GitHub's occasional `(failed)` push rejection is retried once after 5 seconds, and if it repeats the message says it is usually a temporary GitHub error
- **Linear requests retry network errors**: Linear queries retry transient failures, and network errors that persist are no longer sent to error tracking (DEVINTERN-1E)

### Technical

- MCP plan tools and CLI plan commands are generated from one set of plan operation definitions, with a CLI/MCP parity test
- The clarity check, estimation, webhook review and git-hook fixer share one agent process runner, and the conflict resolver is split into smaller modules
- Tests never open the developer's real browser
- Offline e2e coverage for `LICENSE_KEY` validation and offline grace, Bitbucket Cloud PR delivery, and signed-in worker relay connect

## [2.42.0] - 2026-12-07

Orchestrator release: once you enqueue a plan, a supervisor in the worker keeps it moving. It retries temporary failures, runs agent turns on real failures, checks each task's PR against its brief and the shared contract, asks you questions, and writes a final report. You can start, follow and steer plans from the dashboard's new **Orchestrator** tab or with `devintern worker plans`. Review feedback from bot accounts now steers a run only when the bot is trusted.

### Added

- **Plan supervisor**: an enqueued plan is supervised by the worker. It retries temporary failures with a growing wait, waits out usage limits, marks dependents blocked when a task fails, and runs a supervisor turn on real failures, rejected verifies and escalated reviews. In a turn it can retry a task, rewrite a pending brief, add a dependency, append a small fix-up task or amend the contract. It never cancels running tasks, merges or closes PRs, or changes config; it asks you instead. Limits are set under `[orchestrator]` (`max_supervisor_turns`, `max_turns_per_task`, `max_auto_retries`, `harness`). See `docs/code/orchestrator.md#the-supervisor`
- **Conformance review**: when a plan task opens a PR, a reviewer agent checks the full diff (passed as a file, so it is never cut off) against the task's brief and the shared contract. It returns `conforms`, `gaps` or `violates_contract`, with evidence for each requirement. Gaps go to the supervisor. Turn it off with `conformance_review = false`
- **Plan questions, final report and terminal attach**: open questions show on the plan page and in the inbox, and are sent to Slack, email or webhook channels. A markdown final report is written when a plan ends and sent as a `plan_report` notification. New MCP tools `pause_plan`, `resume_plan`, `instruct_plan_supervisor`, `list_plan_questions`, `answer_plan_question` and `wait_for_plan` let a terminal agent follow a plan and relay its questions. New notification kinds: `plan_question`, `plan_blocked`, `plan_report`
- **Orchestrator tab with a supervisor panel**: the dashboard **Plans** page is renamed **Orchestrator**. Admins can describe work and press **Plan it** to have the assistant propose a plan. The plan page has a **Supervisor** panel that shows its state, turns used and recent actions, with **Pause**/**Resume** and a box for instructions, plus **Ask about this plan**
- **`devintern worker plans`**: `worker plans` lists orchestrator plans with their progress and open questions (`--status draft|active|completed|cancelled`). `worker plans show <id>` prints one plan's tasks, runs, PRs, dependencies and questions, with the full contract and timeline under `--json`. See `docs/code/dashboard.md#read-dashboard-data-from-the-command-line`
- **Markdown setup defaults its query**: `worker init --non-interactive --tracker markdown` without `--task-query` saves and reports `status=todo` instead of failing. The setup skill now covers the try route (`--tracker try`, `trial`, `run-first-task`)

### Fixed

- **Untrusted bots no longer steer review follow-ups**: feedback from a GitHub App or other bot counts only when it comes from the worker's own bot identity (including `GITHUB_BOT_ALIASES`) or from a login in the new `GITHUB_TRUSTED_BOTS` list. If a run that has already started cannot verify an author, it fails and is retried instead of continuing without that author's comments. See `docs/code/pr-follow-up.md#who-can-trigger-and-steer-a-follow-up`
- **Sample task offered only when nothing matches**: setup, `worker doctor` and `worker login --complete` offer the onboarding sample task (and the `try-first-task` next step) only when your query matches no tasks. Otherwise they say how many tasks match
- **`workspace.toml` is no longer withheld from agents** when a non-secret inline `env` value, such as `TASK_TRACKER` or a project id, also appears elsewhere in the file
- **Ad-hoc and automation runs record a verified actioned marker**: runs started from a markdown file re-read that file instead of looking up the task key under `MARKDOWN_TASKS_DIR`, so they no longer print an `[actioned] could not read` warning
- **Dashboard renders markdown**: plan goals, contracts, questions, supervisor replies, conformance items, timeline lines, assistant plan and proposal cards, run stage and review summaries, and inbox notifications are shown formatted instead of as raw markdown
- **Assistant button floats bottom right**: the dashboard **Assistant** button is a floating button in the bottom-right corner on every screen size instead of looking like another link in the sidebar nav
- **Fewer false error reports**: a `--create-pr` run on a remote that is not GitHub, GitLab or Bitbucket, and network errors that remain after `fetchWithRetry` uses up its retries, are no longer sent to error tracking

### Technical

- Updated runtime dependencies within their current majors (`@modelcontextprotocol/sdk`, `cron-parser`, `p-queue`, `posthog-node`, `turndown`, `zod`) and dashboard UI dependencies
- Split the dashboard API and data modules along existing seams to keep them under the lint size limits
- Offline e2e coverage for `devintern init` non-interactive setup, the worker @mention sweep, GitHub stacked dependencies and `--wait-merge`, orchestrator plan enqueue and completion, and the review author gate with in-run conflict retry. The golden path waits until the npm tarball can be downloaded, and the worker auto-update busy-worker test is deflaked

## [2.41.0] - 2026-12-05

Page chats and onboarding release: you can discuss a run, PR or automation with the dashboard assistant and send PR change requests straight to the worker, automation runs list follow-up suggestions you delegate from the run page, setup can try DevIntern on your repo with suggested tasks and no sign-in, and only people with write access can trigger or steer follow-up runs on DevIntern PRs and MRs (DEV-214).

### Added

- **Assistant chats about a run, PR or automation**: **Ask** on a run page, a PR row or an automation page opens a page chat that explains a run, reviews a PR and its risk, and proposes follow-up tasks, with starter prompts such as "Why did this fail?" and "Review this PR". Page chats cannot change the config, need `admin` unless `[dashboard.access] page_chat_level = "act"`, and run on Claude Code. Each page lists its earlier chats. See `docs/code/dashboard-assistant.md#discuss-a-run-or-pr`
- **Send PR change requests to DevIntern**: on an agent PR, the assistant drafts a change request as a card, and **Send to DevIntern** hands it straight to the worker, which addresses it like review feedback without a bot-mention comment, relay or GitHub App. **Also post as PR comment** optionally posts it as an ordinary comment first
- **Suggestions from automation runs**: automation runs may end with a suggestions block, shown on the run page as `task`, `config` and `note` cards you **Delegate** (one or several, optionally one after another), **Discuss** with the assistant, or **Dismiss**. Tasks created from a run are listed under **Follow-ups** and show "Sourced from run #N"; `worker add` inside a run records it as the source, and `--parent-run <runId>` names another. See `docs/code/automations.md#suggestions-from-automation-runs`
- **Try it on this repo first**: with no tracker token, `devintern worker init` can have your agent propose three small tasks from the repository (stored under `~/.devintern/try/<repo>/tasks`, not in your checkout), run the first one in your terminal with no sign-in, and then hand the rest to the worker. Agents use `worker init --non-interactive --tracker try --repo-from-cwd --json`. See `docs/code/quick-start.md#try-it-on-this-repo-first-no-tracker-needed`
- **Setup defaults and agent reuse**: Enter at the tracker picker takes the default shown (GitHub Issues or GitLab when `origin` and a token allow it, otherwise Try it on this repo first), Enter at the Markdown query takes `status=todo`, and setup offers an already signed-in Codex, OpenCode or Cursor agent when Claude Code is not ready. On SSH or headless hosts, sign-in prints the address instead of calling `xdg-open`
- **Setup events**: `devintern init` and `devintern worker init` send one anonymous event per setup step, tied together by a random per-run `setup_id`, including abandoned setups. `DEVINTERN_TELEMETRY_DISABLED=1` turns them off. See `docs/code/advanced-settings.md`

### Fixed

- **Only repository members with write access can trigger or steer follow-up runs (DEV-214)**: reviews and comments from people without GitHub `write`/`maintain`/`admin` or GitLab Developer access no longer start a run, and their feedback never reaches the agent. Fork PRs are not run. Upgrade if you run a worker on a public repository. See `docs/code/pr-follow-up.md#who-can-trigger-and-steer-a-follow-up`
- **`resolve-conflicts` retries when the base advances after push**: if `main` moves while a resolution is pushed, the same run merges the new tip and tries again (up to three rounds) instead of failing; a base that keeps moving fails as `base-churn`
- **Verify and review agents return a JSON verdict**: they are told not to report findings through Claude Code's `ReportFindings` tool, whose output never reached DevIntern and escalated the run
- **Stacked PR conflicts are logged once**: a restack conflict handed to base sync logs its warning once instead of on every pass
- **`container` sandbox listed in help and templates**: `--sandbox` help, workspace templates and docs now list `container` with `none`, `auto`, `native`, `nono` and `docker`

### Technical

- Worker-init unit tests are isolated from the host `GITHUB_TOKEN`
- Offline e2e coverage for signed GitHub review webhooks running `address-review`, and for worker CI repair and merge-conflict resolution against the GitHub fake

## [2.40.0] - 2026-12-04

Plans and MCP profiles release: an agent can propose a plan of dependent tasks with a shared contract that you enqueue in one step and follow on a new dashboard **Plans** page, `devintern mcp --profile delegate` trims the tool list for coding agents, agents can follow up on their proposals, and setup works on hosts without a service manager. Markdown task files with uppercase names now run.

### Added

- **Plans of dependent tasks**: an agent calls `propose_plan` to store a draft plan (a goal, a shared contract appended to every brief, and tasks with `dependsOn`), and you enqueue it all or nothing from the assistant's plan card or with `enqueue_plan`. The dashboard **Plans** page shows each plan's progress, tasks, PRs and timeline; `get_plan`, `list_plans` and `cancel_plan` let agents follow and withdraw it. See `docs/code/orchestrator.md`
- **`devintern mcp --profile delegate|full`**: `delegate` registers only the delegation, proposal and plan tools a coding agent needs; `full` (the default) keeps every tool. Also set with `DEVINTERN_MCP_PROFILE`. See `docs/code/agent-skills.md#choose-a-tool-profile`
- **`get_proposal` and `list_proposals` MCP tools**: agents can read a proposal's status and outcome (applied, discarded, failed with the error, stale, plus the created task key or config hash) and list proposals by status
- **Markdown tasks folder defaults to `./tasks` in agent setup**: `worker init --non-interactive` with `--repo-from-cwd` (or a registered checkout) and no `MARKDOWN_TASKS_DIR` uses `./tasks` in the checkout, and `worker doctor --json` and `worker login --complete --json` return the optional `try-first-task` next step once setup is ready
- **Setup on hosts without a service manager**: in containers, CI runners and WSL without systemd, `worker doctor` and `worker init` offer a `run-foreground` next step (`devintern worker`) instead of `service`, and `worker service install` exits `1` with `result` `unavailable` and `code` `service_unavailable`

### Fixed

- **Markdown task files with uppercase names run**: a task file such as `TASK-1.md` or `Orders-API.md` is found by its lowercased task key on case-sensitive filesystems, and a ticket whose blockers cannot be read logs the reason again every 10 minutes instead of waiting silently
- **A halted delivery always fails the run**: when verify, repair or a plugin step halts delivery after the agent finished, the run escalates even if the incomplete summary file cannot be written
- **`worker` read commands name the CLI flag in validation errors**: `worker runs`, `stats`, `prs` and `logs` report the flag you passed (for example `--task-key`, `--lines`) instead of the dashboard API's query parameter
- **Clearer MCP tool routing**: read, task, plan and proposal tool descriptions say when to use each tool, and `get_overview` is the starting point for "how is the worker doing?" before the narrower status tools

### Technical

- Renamed the solo automation license to Solo in license messages, the entitlement label and docs; existing Supporter keys keep working
- Offline e2e coverage for worker review-feedback polling and the auto-merge watcher, idle auto-update handover, sandbox fail-closed and docker failover, standalone `address-review` and `resolve-conflicts`, and a `worker doctor` try-first-task check that no longer depends on the host's service manager

## [2.39.0] - 2026-12-04

Delegation errors release: delegation, queue and `devintern mcp` failures now carry a stable error code and runnable next steps so scripts and coding agents can recover on their own, the MCP delegation tools explain how branches and existing PRs are handled, and `devintern mcp` is listed in the official MCP Registry.

### Added

- **Machine-readable delegation errors**: with `--json`, `worker add`, `worker wait`, `worker task show|update`, `worker cancel`, `worker harness clear-limit` and `worker runs show|logs|artifacts` add a stable `errorCode` and `nextSteps` (each with a runnable `command`) to their failure output, and `devintern mcp` tools return the same fields as `structuredContent` on a failed call. An unknown repo suggests the closest match. See `docs/code/delegation-errors.md`
- **Branch targeting in the delegation tools**: `delegate_task` and `update_task` explain that each task opens its own PR from its own branch, that a `Target branch: <branch>` line in the body branches from and targets an existing remote branch (overriding stacking), and what `dependencyMode` `stacked` and `merged` do. See `docs/code/delegation.md#write-a-self-contained-brief`
- **`devintern mcp` in the MCP Registry**: each release publishes the stdio server as `io.github.getdevintern/devintern`, so MCP clients can discover and install it from the official registry

### Fixed

- **Subcommands no longer need the agent CLI**: `devintern auto-merge --no-review`, `whoami` and other subcommands no longer exit `1` on a machine without Claude Code or another agent CLI installed; only task processing resolves the agent harness

### Technical

- Split agent process handling and session halts out of the run harness, and worker state rows, poll cursors and schema out of the worker state module, to meet the size ratchet

## [2.38.0] - 2026-12-03

Assistant and delegation release: the dashboard assistant now chats through a sandboxed Claude Code or Codex turn and proposes configuration changes, tasks and automation runs you apply from the chat, a new `devintern mcp` server lets coding agents inspect the worker, propose changes and delegate tasks, and dashboard requests are checked against per-caller access levels. Delegated tasks gain cross-repo dependencies, a structured result, `worker wait`, and edit, cancel and harness-limit controls.

### Added

- **Dashboard assistant chat backend**: the assistant runs each turn through Claude Code or Codex inside the agent sandbox, resumes the harness session between turns, keeps streaming a reply across page reloads, and refuses new turns while its harness is usage-limited. Configure it under `[assistant]` (`harness`, `enabled`, `model`, `effort`, `max_concurrent_turns`, default 2). See `docs/code/dashboard-assistant.md`
- **Assistant proposals with Apply**: the assistant reads config and credentials only through masked `devintern mcp` tools and proposes workspace changes, tasks and automation runs as cards you apply or discard in the chat; `[assistant] auto_apply` applies config proposals straight away. The empty chat offers more starter prompts (suggest automations, add a repository, connect a tracker)
- **`devintern mcp` server**: a stdio MCP server for Claude Code, Codex or the assistant to read runs, logs, queue, stats, worker status, the masked `workspace.toml`, credential and usage-limit status, and to validate and propose config changes, tasks and automation runs. Review and apply proposals with `devintern worker proposals [list|show|apply|discard]`. See `docs/code/agent-skills.md#use-devintern-from-your-coding-agent-mcp`
- **MCP delegation tools**: `delegate_task`, `wait_for_tasks` and `list_my_tasks` let a coding agent enqueue, wait on and find its delegated tasks through tool calls. Set `[mcp] allow_direct_delegation = false` to require proposals instead. See `docs/code/agent-skills.md#delegate-tasks-through-mcp`
- **Dashboard access levels and tokens**: every dashboard request is tied to a caller (local, Tailscale identity, token or anonymous remote) and checked against `read`, `act` or `admin`; config changes are allowed only from the worker's own machine unless `[dashboard.access]` opts others in, and Tailscale Funnel requests are refused. Scripts can use bearer tokens from `devintern worker access token create|list|revoke`. See `docs/code/dashboard-access.md`
- **Cross-repo dependencies for ad-hoc tasks**: `worker add --after` and `worker task update --after` accept tasks in any workspace repo. A cross-repo dependency waits for its PR to merge, and reasons name the repo (for example `waiting for lib:local-lib PR #12 to merge`); a dependency whose repo was removed blocks the dependent with a clear reason. See `docs/code/delegation-dependencies.md#across-repositories`
- **Delegation results and `worker wait`**: a settled delegated task carries a `result` object (outcome, PR, branch, checks that did not run, duration) in `worker add --wait --json` and `worker task show`, and `devintern worker wait <taskKey>... [--any|--all] [--timeout <s>] [--json]` waits on tasks that are already queued. See `docs/code/delegation-runs.md`
- **Queue control actions**: edit a pending task's title, brief, dependencies and agent pins with `worker task update` (or the dashboard), cancel a running task with `worker cancel`, clear a harness usage limit with `worker harness clear-limit <harness>`, and read the full task with edit history and a Resume action in `worker task show` and the dashboard. See `docs/code/delegation-control.md`
- **`review-lessons` automation pack**: runs weekly, reads the last 14 days of review feedback and opens a PR adding rules to the repository's agent instructions for lessons that came up in more than one PR. See `docs/code/automation-packs.md`

### Fixed

- **@mentions no longer wait behind another PR's run**: relay envelopes are dispatched in the background, so a run on one PR no longer delays mentions on other PRs, and the fallback mention sweep no longer re-claims a mention whose run is still going
- **`worker proposals` on a read-only `queue.db`**: `list` and `show` open the database read-only and work inside sandboxes and read-only mounts instead of crashing with `SQLITE_READONLY`; `apply` and `discard` report a one-line error (`store_error` with `--json`)
- **`worker doctor` in a sandbox**: when the worker process cannot be verified, the `Setup:` summary and `--json` steps no longer suggest installing the background service
- **Jira "issue does not exist" is not reported as a crash**: a Jira 404 for a mistyped or hidden issue key is still printed and exits `1`, but is no longer sent to error tracking

### Technical

- Skipped Sentry's ESM loader hook so runs under Node.js 26+ no longer print a `DEP0205` deprecation warning
- Split PR review polling into base-sync and conflict-window modules to meet the size ratchet
- Offline e2e coverage for `devintern mcp` delegation and proposals, auto-merge gates against a GitHub PR fake, Markdown Depends-on blockers waiting for a GitLab MR, and GitLab follow-up opt-outs

## [2.37.0] - 2026-12-03

Worker hygiene and dashboard release: abandoned DevIntern temp directories are swept so they can no longer exhaust `/tmp` inodes, agent-browser and Chromium run under nono on Linux, a stalled GitHub request no longer freezes task pickup, and the run detail shows the live step of an in-progress run and links each retry to the run it produced.

### Added

- **Live step in run detail**: the dashboard timeline of an in-progress run ends with what the run is doing now, using the same wording as Overview's Active work row and the time since the step started
- **Retry history links to runs**: a run's **Retry history** links each retry to the run it started, with that run's status (for example deferred on a usage limit), or shows "no run recorded yet" until one begins. See `docs/code/dashboard.md`

### Fixed

- **Temp directories no longer exhaust `/tmp`**: sandbox settings, nono profiles and probe homes are removed when their run ends, and the worker sweeps `devintern-*` temp directories left behind by killed runs once they are a day old, so a busy worker host no longer runs out of tmpfs inodes
- **agent-browser and Chromium under nono on Linux**: nono runs now get the same browser setup as the native sandbox (Chromium started with `--no-sandbox`, a per-run agent-browser socket directory), so system Chromium no longer aborts at launch. See `docs/code/sandboxing.md`
- **Stalled GitHub requests no longer stop pickup**: each GitHub API request times out after 30 seconds, so a stalled connection no longer leaves the worker's polling tick waiting forever without picking up labelled issues. The worker logs when a poll has been waiting on the tracker for over a minute. See `docs/code/worker-troubleshooting.md`

### Technical

- Offline e2e coverage for GitHub Issues onboarding pickup with a fake GitHub Issues provider, and for retry attribution in the dashboard API

## [2.36.0] - 2026-12-02

Operations and sharing release: per-day run caps, an explicit automations-only worker mode, `worker restart --when-idle`, automation prompts in files, automation occurrences that catch up after a usage limit, a `container` sandbox, opt-in automatic defect reports, and a Stats share card with a weekly recap. The worker also pauses when mixed usage limits and start cooldowns leave no harness usable, and deferred runs move their ticket back so they are picked up again.

### Added

- **Per-day run caps**: `[workspace.execution]` accepts `max_runs_per_day` and `max_agent_minutes_per_day` (unset by default, no cap). When a cap is reached the worker starts no new jobs until local midnight; running jobs continue. The dashboard status strip shows today's usage against the caps and an Overview banner says when the cap has paused the worker. See `docs/code/worker.md`
- **Automations-only worker mode**: `[workspace] mode = "automations_only"` runs only scheduled automations, with no tracker polling, Sentry monitors, estimations, PR follow-ups, @mentions, CI fixes, conflict resolution or auto-merge, even when `GITHUB_TOKEN` is set. `[[automations]]` with `open_pr = true` fails validation, and `worker add` tasks commit to a local branch without pushing. The default `mode = "full"` keeps today's behavior
- **`devintern worker restart --when-idle`**: restarts the worker on the current binary without interrupting running jobs. New work is held while running jobs finish (`--timeout`, default 3600s); on timeout the worker keeps running and the command exits `1`. The dashboard Overview shows a banner while the restart is pending
- **Automation prompts in files**: `[[automations]]` entries accept `prompt_file`, a Markdown file read at the start of every occurrence, so prompt edits apply without a reload. `devintern automations add` writes pack prompts to `prompts/<id>.md`, `worker doctor` fails on a missing or empty prompt file, and the dashboard shows the file path and any read error
- **Automation catch-up after a usage limit**: an occurrence blocked by a usage-limited harness, or stopped by one mid-run, runs once shortly after the limit resets instead of waiting for the next scheduled time. Occurrences missed during one limit become a single catch-up run
- **`AGENT_SANDBOX=container`**: an explicit-only sandbox for workers running inside a container or a dedicated VM, where the container is the boundary. It refuses to run outside a detected container (set `DEVINTERN_IN_CONTAINER=1` for a dedicated VM) and turns off Codex's own nested sandbox. See `docs/code/sandboxing.md`
- **Automatic defect reports (DEV-189)**: opt in with `[reporting] auto_report = true` in `workspace.toml`. Each failed task run is checked locally and reported only when the failure is a programming error in DevIntern's own code; tracker, network, credential, usage-limit and agent failures are never reported. The failed run gets a **DevIntern issue report** stage. The published CLI now ships a source map so stack traces point at DevIntern sources. See `docs/code/reporting-bugs.md#automatic-defect-reports`
- **Readiness in bug reports**: `devintern report` and reports filed from the dashboard attach redacted `worker doctor --offline` results and the sandbox verdict when a workspace exists. Repository, team and work-source names are masked unless you pass `--share-identifiers`
- **`worker doctor`: "What this worker will do"**: a new section lists which tracker pickup, GitHub and GitLab follow-ups, automations and limits are active, and which agent account type each harness uses
- **Stats share card**: **Stats → Share** renders a shipped or agent-time card from the selected window, with totals only. Share the image through the OS share sheet, or post to X or LinkedIn with a short devintern.com link that previews the card. The Overview offers a weekly card and milestone prompts at most once per week
- **Weekly recap notification**: set `weekly_recap = true` on a notification channel to get a Monday summary of the last 7 days (merged PRs, automation runs, agent time) with a link to the share card. Quiet weeks send nothing. See `docs/code/notifications.md`
- **New task dialog options**: the dashboard **New task** dialog accepts attachments (including pasted screenshots), and an advanced section for harness, model, reasoning effort and "Depends on" task keys
- **Automation descriptions in the dashboard**: the Automations list shows the first line of each prompt (or the tracker query for estimation sweeps) under the name
- **Tracker repo mismatch recovery in `worker init`**: when the task query fails on credentials or repository access, the wizard offers to go back to the tracker step and re-enter settings. A `GITHUB_REPO` that matches none of the worker's repositories is reported as an info line in the wizard and in `worker doctor`
- **Cloud VM guide**: new `docs/code/cloud-vm.md`, and the installer prints a note when AppArmor will block bwrap on Ubuntu 23.10+

### Fixed

- **Worker pauses when no harness is usable**: when one harness is usage-limited and another is cooling down after failing to start, the worker now pauses until the earliest one is usable instead of starting jobs that fail immediately
- **Deferred runs move the ticket back**: a run deferred by a usage limit or an agent that couldn't start now moves the ticket from In Progress back to its earlier status (or To Do), so status-based task queries pick it up again
- **False usage limit from JSON agent output**: agent output that merely mentioned `rate_limit` or `quota` inside JSON (such as a verification verdict) no longer kills the run and pauses the harness; only JSON error envelopes count
- **Clearer agent start failures**: the startup failure reason names the CLI's own `Error: …` line instead of a nono capability row
- **Reloaded concurrency limits apply to `worker add` tasks (DEV-213)**: a raised `max_concurrency` or `max_concurrency_per_repo` takes effect on the next claim after a reload instead of keeping the startup cap
- **Branch and tag with the same name**: branch fetches use fully qualified refs, so a tag named like a branch no longer shadows it, and invalid branch names are refused before git runs
- **Review worktrees in a private directory**: PR review worktrees are created under a per-user `0700` directory in the temp dir instead of a predictable `/tmp` path; a symlink or another user's directory at the path is refused
- **Runs that change nothing**: the built-in goal-outcome prompt asks for `status=noop` (nothing to do) or `status=done` (goal met outside the repository), so such runs are no longer recorded as failed
- **Stats ignore runs interrupted by a worker stop**: runs reaped after a clean stop or restart no longer lower success rates; `devintern worker stats` shows them on an **Interrupted** line
- **`worker init` with markdown tasks**: the wizard and non-interactive setup create the default tasks folder instead of failing the query check
- **Dashboard scroll jumps on mobile**: run details and other pages no longer jump to the top when the browser's address bar hides or reappears

### Technical

- Worker composition root split into a `WorkerRuntime` registry for reload and shutdown hooks; workspace config parser split into modules
- Size and complexity lint ratchet for source files
- Agent harness: streaming events, session resume and MCP config injection for the upcoming dashboard assistant, plus its chat drawer UI (shown only when the dashboard serves the assistant)
- Offline e2e coverage for Sentry source health, GitLab relay CI events, notification daily digests, markdown Depends-on, `worker init` tracker probes, failover chains, and GitLab Issues estimation sweeps

## [2.35.0] - 2026-12-01

Reliability release: each worker job gets its own memory cap so one runaway job no longer takes down the others, sandbox detection on Linux checks that bwrap actually works and Codex runs inside nono, `LICENSE_KEY` validation falls back to devintern.com when Polar blocks the request, and the run timeline shows stages in start order with every self-review round.

### Added

- **Per-job memory cap**: each job the installed worker service runs (a task run, review fix, conflict resolution, CI fix, auto-merge, or scheduled automation) gets its own memory cap inside the service's memory budget. A runaway job is stopped at its own cap while the worker and other jobs keep running, and the run records `agent exceeded the job memory limit (<size>)`. Set it with `[workspace.execution].job_memory_max_percent` (default: half of `memory_max_percent`, always below `memory_high_percent`; `0` turns it off). Existing installs need one `devintern worker service install`. See `docs/code/worker.md#memory-limits`
- **Run timeline in start order, with rounds**: the dashboard run timeline orders stages by when they started and shows each start time, numbers repeated stages ("Verification · round 1/2"), and shows the implementation stage's own duration instead of the whole run. Self-review lists every round with its verdict, findings, and fix report (collapsed by default), and marks the last round's unfixed findings as "left open"
- **Shipped total in stats**: `devintern worker stats` shows a **Shipped** line that counts agent PRs merged, teammates' PRs merged by auto-merge, and automation runs that did work without a PR, each counted once. `GET /api/stats` and `devintern worker stats --json` include an optional `shipped` object with the breakdown and a weekly series

### Fixed

- **`LICENSE_KEY` validation from blocked networks**: when Polar refuses the validation request without an answer (such as a `403` from some cloud hosting IP ranges, a 5xx, or a network error), the key is checked through devintern.com instead, so the worker can start. A definitive answer from either service wins, and the 72-hour grace cache still applies when neither answers
- **Native sandbox reported available when bwrap can't start on Linux**: `devintern sandbox` and the sandbox picker now run a quick bwrap probe for each harness (including Codex's bundled bwrap). On hosts such as Ubuntu 23.10+ where AppArmor blocks unprivileged user namespaces, native is reported unavailable with a hint to use `AGENT_SANDBOX=nono` or docker, `auto` falls through to nono, and an explicit `AGENT_SANDBOX=native` fails with the reason. See `docs/code/sandboxing.md`
- **Codex under nono on Linux**: Codex's own sandbox can't start nested inside nono, so every `AGENT_SANDBOX=nono` Codex run on Linux failed. Codex now runs with its own sandbox off inside nono, as on macOS, and read-only Codex runs (plans, clarity checks, estimates) are kept read-only by nono. `devintern sandbox` and `worker doctor` report that Codex runs will fail when its bwrap probe failed and no sandbox replaces it

### Technical

- New Ubuntu 24.04 sandbox CI workflow covering bwrap, the AppArmor profile, and Codex inside nono
- Offline e2e coverage for the native-sandbox bwrap failure in `worker doctor` and the devintern.com license fallback

## [2.34.0] - 2026-11-30

Review and delivery release: auto-review stops on non-converging loops, blocks only on issues the PR introduces, and lists open findings in the PR; PR bodies describe the final shipped state and end with an attribution footer you can turn off; auto-merged PRs get a label; and Stats counts merged agent PRs.

### Added

- **Label for auto-merged PRs**: PRs the worker merges are labeled with `auto_merge_merged_label` (default `auto-merged`), so you can filter for them, for example with `label:auto-merged` in GitHub search. Set it to `""` to turn the label off. See `docs/code/pr-follow-up.md`
- **Attribution footer on DevIntern PRs**: PR and MR bodies end with a one-line footer, `🤖 Opened by DevIntern from TASK-123` (the `from` part only when the run has a task key). Turn it off for the whole workspace or one repository with `pr_attribution = false`; updating an existing body never duplicates the footer
- **Merged agent PRs in Stats**: the dashboard Stats page and `devintern worker stats` show **PRs merged** (agent PRs whose merge time falls in the window) with a weekly series
- **Auto-review stops when it isn't converging**: the loop ends before the cap when the number of important findings hasn't dropped for two reviews in a row while a finding repeats one it already tried to fix, or when most of a review's findings are repeats. A steady stream of new findings that each get fixed keeps it going. `stopReason` (`approved`, `no_blocking`, `cap`, `non_convergent`, `branch_mismatch`) is recorded in `auto-review-summary.json` and the run's `auto_review` stage, and a loop that ends with open findings adds an **Open review findings** section to the PR description
- **Auto-review reviewer sees prior rounds**: each review gets the findings and fixes of earlier rounds, and only issues the PR's diff introduces or makes worse can block; pre-existing or adjacent problems are reported as `info`
- **Run summary and PR body describe the final shipped state**: when verification repairs or `--auto-review` fix passes change the code, the PR body keeps the original summary and adds each later pass under "Changes after review" and "Verification after review". A check a later pass could not run, or a commit made with `--no-verify`, is listed at the top of Verification
- **Verified commit recorded**: the run records the commit SHA that verification and each review checked, and the dashboard flags runs whose shipped head differs from the verified one (added commits, or history rewritten after verification)
- **Clearer run outcome headline**: the dashboard shows a run that only hit a gate already failing on the base commit as complete, with the failing check on a separate "Known issue not caused by this change" line; a `partial` run that left part of the task undone is shown as "Partly done"
- **Transcript labels**: harness transcripts are labelled by role and round (verify, verify fix, review, review fix, implementation retry), and the final report is captured from the agent's real final message. Pipeline plugins can pass `options.label` to `runAgentPrompt`

### Fixed

- **CI repairs skipped because the PR head moved no longer use up the retry budget**: when a CI fix waited behind another job on the same PR (such as a conflict resolution) that pushed a new head, the stale repair was refused and still counted as one of the `CI_FIX_MAX_ATTEMPTS` attempts, which could escalate a PR to a human without any repair of its current head. The worker now logs the repair as skipped and evaluates the new head with the full remaining budget. The same applies to GitLab MRs that moved or closed. `devintern address-review` with a stale `--expected-head` now exits with code 5 instead of 1 (same message)
- **Auto-review never ends on an unreviewed fix**: the iteration cap counts fix cycles, and every fix gets a confirming review, so a cap of N runs at most N fixes and N+1 reviews (a cap of 1 still runs the fixer). If the last review still has important findings, the loop is marked incomplete and lists them under `unresolved` instead of applying an unchecked fix
- **Contradictory auto-review approval**: a review that approves while reporting blocking findings is treated as not approved instead of failing the loop
- **Sandbox placeholders in worktrees**: empty files and devices the agent sandbox leaves at protected config paths in a worktree are hidden from `git status` and never staged, so they no longer break knip or force `--no-verify` commits. Real files under those paths (such as a new `.claude/skills/...`) are still detected, stashed, and committed, so freeing a held worktree no longer discards them
- **Large piped `--json` output no longer truncated**: worker and account commands wait for stdout to drain before exiting, so a big `--json` document piped into `jq` arrives whole
- **Dashboard mobile header**: on narrow screens the header shows the notification bell and New task button; the help links moved to a footer
- **Concurrent queue database creation**: CLI processes opening a fresh queue database at the same time no longer fail with "table agent_prs already exists"

### Technical

- Auto-review loop helpers split into smaller modules
- Offline e2e coverage for notification kinds and filters, non-interactive `worker init` against fake trackers, and GitLab Issues post-PR status labels, PR-actioned dedupe, and code-host token scope via an offline GitLab forge

## [2.33.0] - 2026-11-30

Dashboard and review release: the Pull requests page shows the worker's latest run on each PR, every dashboard page works at phone widths, and the Logs page names the folders it searched. The merge-safety reviewer no longer hears that CI passed when the PR head has no passing check, and browsers start inside the Claude Code native sandbox on Linux.

### Added

- **Latest worker run on each PR**: the dashboard's Pull requests page has a **Last activity** column showing the worker's latest run on each PR (such as an auto-merge escalation or a CI fix), with its status and reason, and links to that run. `GET /api/agent-prs` and `devintern worker prs --json` include an optional `latestRun` object for each PR
- **Dashboard on phones**: every page has a layout for 360–390px viewports: a one-row status strip, tables shown as cards, wrapping paths and branches, 40px touch targets, a heatmap that fits its card, and a New task dialog with a sticky footer. Desktop layouts are unchanged
- **Readable nth-weekday schedules**: Automations and Workspace show cron schedules like `0 4 * * 1#1` as "First Monday monthly, 04:00", `5L` as "Last Friday monthly", and weekday ranges like `1-3` as "Mon–Wed"

### Fixed

- **Browsers start inside the Claude Code native sandbox on Linux**: Chromium can't build its own sandbox under Claude Code's Bash sandbox, so agent-browser, Puppeteer, and the system Chromium aborted at launch with a core dump ("The SUID sandbox helper binary was found, but is not configured correctly"). Native-sandbox runs now start Chromium with `--no-sandbox` inside the agent sandbox, through `AGENT_BROWSER_ARGS`, `PUPPETEER_EXECUTABLE_PATH`, `CHROME_PATH`, and a new `DEVINTERN_CHROMIUM` launcher; values you set are kept. See `docs/code/sandboxing.md#claude-code-native-sandbox-details`
- **Merge-safety reviewer told the truth about CI**: the reviewer prompt no longer says CI passed when the PR head has no checks or only skipped or neutral ones. It also says the review checkout has no installed dependencies. The relaxed rubric treats dependency upgrades as typically safe only when a CI check passed on the head
- **Dashboard Logs empty state**: when no worker logs are found, the page says the worker writes `worker.stdout.log` and `worker.stderr.log` into its workspace home however it was started, lists the folders it looked in, and points to `devintern worker service logs`
- **Overview Active work rows at 1180–1400px**: rows in a narrow Active work panel now stack instead of cutting off titles, repo names, and harness names

### Technical

- Knip dead-code ratchet added to `bun run lint`
- Small simplifications in the dashboard server and notification message formatting
- Docker `worker init` e2e test updated for the current setup flow

## [2.32.0] - 2026-11-29

Multi-team reliability release: after a worker crash, orphaned tracker tickets in workspaces with `[[teams]]` are recovered through the tracker of the team that picked them up.

### Fixed

- **Orphaned tickets recovered in multi-team workspaces**: after a hard crash, each in-flight ticket in a workspace with `[[teams]]` is commented on and moved back to To Do (or resumed when its branch has commits) through its own team's tracker. Tickets of a team that was removed or can no longer connect are only marked failed, and retry state is kept per team, so two teams sharing a ticket key (for example GitHub issue `20` in two repositories) no longer share an attempt count

### Technical

- Removed the unused `lib/prompt/untrusted-content` and `types/index` re-export shims
- Offline e2e coverage for post-PR tracker transitions and PR-actioned dedupe on Linear, Asana, Azure DevOps, and Trello via an offline GitLab forge, and faster notification-delivery e2e tests
- `utils` auto-update tests no longer depend on an ambient `DEVINTERN_NO_UPDATE`
- Agent instructions require updating and running the offline e2e tests when CLI output changes

## [2.31.0] - 2026-11-28

Onboarding and reliability release: `worker init` checks the host first, has one sign-in step, defaults the ready-tasks query to a `devintern` label, and ends with a sample first task; `devintern init` and `devintern doctor` lead to the worker flow; headless setup reaches a running worker with `--start`. The worker service gets memory limits, ad-hoc tasks survive a service restart, usage limits are tracked for pinned and CI-repair runs, and auto-merge can act on teammates' PRs. `AGENT_HARNESS=deepseek` now runs DeepSeek's official `dsh` harness.

### Upgrade notes

- **`AGENT_HARNESS=deepseek` now runs DeepSeek's official `dsh` harness** (experimental, DEV-188). The community Reasonix adapter moved to its own id: existing Reasonix configurations must switch to `AGENT_HARNESS=reasonix` (CLI `reasonix`); the CLI warns when `dsh` is missing but the Reasonix CLI is installed
- **The worker's systemd service gets memory limits.** `devintern worker service install` now writes `MemoryHigh`, `MemoryMax`, and `MemorySwapMax` (default 50%, 65%, and 15% of host RAM) and a restart burst limit, and existing units are reported as out of date until you reinstall them. Tune them with `[workspace.execution].memory_high_percent`, `memory_max_percent`, and `memory_swap_max_percent`. See `docs/code/worker.md#memory-limits`
- **Interactive `worker init` no longer asks "Use the recommended worker settings?"**: a new workspace gets the recommended settings; run `devintern worker init --customize` to choose them one by one

### Added

- **Official DeepSeek Harness (experimental, DEV-188)**: `AGENT_HARNESS=deepseek` now selects DeepSeek's official `dsh` CLI through its documented `dsh headless` task mode, with `--json` for structured output. The adapter is verified against `@deepseek-ai/dsh` 0.2.1-rc.2, labeled experimental in harness selection and setup docs, and documents installation, `DEEPSEEK_API_KEY` headless authentication (the headless profile ignores GUI-saved credentials), profile-based model/effort configuration, and known limitations. Unattended spawns map `skipPermissions` to `DSH_PERMISSION_MODE=danger-full-access` (unless the user already set that variable), because headless has no approval answerer and the profile's default `workspace-write`/`ask` pair fails closed on escalation. Missing installs, credential failures, and unsupported settings produce actionable guidance, and the sandbox grants `~/.dsh` (or `DSH_HOME`) state access
- **One-line install script**: `curl -fsSL https://raw.githubusercontent.com/getdevintern/devintern/main/scripts/install.sh | sh` installs DevIntern Code without sudo, is safe to re-run, and probes for every supported agent CLI. See `docs/code/quick-start.md`
- **`devintern init` and `devintern doctor` route to the worker flow**: interactive `init` first asks how tickets should run (worker or manual runs) and starts the worker wizard by default; `doctor` runs the `worker doctor` checklist in a worker repository
- **Default ready-tasks query**: each tracker that can filter by label defaults to open tickets labeled `devintern`. Enter accepts it in the wizard, `--task-query` is optional for a new headless workspace, and on GitHub and GitLab setup can create a missing label after a yes or with `--create-label`
- **Missing query labels are flagged**: after the dry run, `worker init` checks each `label:` term against the repository's labels; the wizard asks whether to fix the query, create the label, or continue, and headless setup warns with a `fix-query` next step
- **Host checks first**: `worker init` reports a missing agent CLI or git before the first question, with the install command
- **One sign-in step**: interactive `worker init` asks a single "Sign in with GitHub to start your 14-day Worker Pilot (also connects instant events)" question only when the license needs it, then pairs the relay and waits for the GitHub App install (Enter skips; `--no-relay` leaves pairing out). `worker init --non-interactive --start` installs and starts the service when checks pass, or after the `worker login` that finishes sign-in
- **Sample first task**: once the worker is running, the wizard offers to create a sample ticket matching the saved query (a task file for Markdown, or a `devintern worker add` ad-hoc task), waits for the run to start, and prints its dashboard link; headless setup adds a `try-first-task` next step and creates nothing
- **The GitHub CLI token is reused** when `GITHUB_TOKEN` is unset; if `gh` is missing, signed out, or declined, the wizard asks for a pasted token instead of stopping
- **Interactive `worker init` asks for the PR base branch** when the checkout is on a non-default branch and saves it as `[[repos]].default_branch`
- **`[[repos]].auto_merge_team_prs`** (default `false`, GitHub only): teammates' non-draft, non-fork PRs go through the same auto-merge gates and policy as the agent's own
- **Dashboard dependency links**: each dependency of a queued task links to its current status with a Re-queue / Retry button when its latest run can be retried, and a run's page lists the queued tasks it **Blocks**
- **Memory-aware admission**: while the host or the worker's cgroup is under memory pressure, queued jobs wait (`waitingOn: "memory"`) instead of starting; running jobs are never interrupted

### Fixed

- **No-op runs the agent reports as `status=noop` succeed**: an ad-hoc task (`devintern worker add`) or a PR-opening automation whose agent made no changes and reported `status=noop` (for example, because the work had already merged) failed with `Implementation was not committed` unless `allow_no_changes` was set. It is now recorded as succeeded with a reason starting `noop:`, and no branch or PR is created. A `status=blocked` report with no changes now escalates instead of failing at commit. Runs with no marker, and tracker-ticket runs, behave as before
- **Deferred PR runs no longer wait forever**: a CI fix, conflict resolution, or auto-merge run deferred by a usage limit stayed under "Waiting to retry" on the dashboard after its PR merged or closed, or after CI went green, because nothing would ever retry it. Those runs are now marked abandoned with the reason they were superseded, and the worker settles existing ones on startup
- **Usage-limit reset times**: a clock-time reset such as `resets 2am (Asia/Ho_Chi_Minh)` resolves to its next occurrence in the labelled zone instead of being dropped when already past today, and automations pinned with `harness = "…"` record their limit, so later occurrences are skipped and "Run now" is refused until it resets
- **CI repair runs through harness failover**: a usage limit retries the next harness instead of relaunching the limited one, conflict and auto-merge runs record the harness that actually ran, and a pinned `conflict_resolution_harness` waits for its limit to reset
- **Ad-hoc tasks stay resumable when the service stops the worker**: task children that exit on SIGTERM during a drain are recorded as interrupted and resumed on startup instead of failed
- **Base sync no longer retries forever** when runs are orphaned by worker exits; orphaned attempts count toward the retry cap and back off from the worker exit
- **Stacked runs open their PR when their base merges**: the rebase is skipped when the base merged with a merge commit, and a conflicting rebase after a squash or rebase merge opens the PR and leaves the conflict to conflict resolution instead of escalating with no PR
- **A resumed run's rewritten branch is published with a lease** instead of failing as diverged, so the recovery after a `stack_base` conflict can complete
- **Server-side push rejections stop the hook-fix loop**: a push refused for a token scope (for example, missing `workflow`) fails once with the cause instead of starting 10 `hook-fix-push` agent runs
- **@mentions on closed or merged PRs get a reply** explaining that the PR can't be changed and how to file the request instead, and no run starts
- **Clearer GitHub token errors**: a 401 says the token is invalid, expired, or revoked and how to create one; the prompt links both token types with the required permissions; a rejected token must be re-entered; a token without access names the repository. `worker doctor` and headless `worker init` use the same text
- **The licence error leads with the Worker Pilot**: the worker, `worker doctor`, and `worker service` say "Sign in to start your free 14-day Worker Pilot: `devintern worker login`", with `LICENSE_KEY` as the alternative for an existing licence; an invalid key reads "LICENSE_KEY is invalid or revoked."
- **Human next steps in text output**: `worker service install` without `--json` shows the commands a person runs instead of the agent-oriented `--no-wait --json` forms
- **Headless and interactive `worker init` write the same `workspace.toml`** for the recommended policy; headless setup can no longer report success on a rejected token, and the token source is reported correctly
- **Wizard prompts are bounded**: required-field, menu, yes/no, and query re-prompts stop after repeated empty answers instead of hanging scripted or non-TTY callers
- **Worker init wording**: no duplicate abort messages, a cleaner repository prompt, "GitHub" capitalized, no red error from `worker queue` before the first start, and a hint for `devintern: command not found` in non-interactive shells

### Technical

- One step engine runs both interactive and non-interactive `worker init`, so the two modes can no longer drift
- Workspace paths and env loading use the shared `@devintern/workspace` package (DEV-200)
- Agent outcome instructions confirm a pre-existing gate failure without `git stash` or `git worktree`, which the sandbox blocks
- The tracker probe honors the Azure DevOps e2e fake base URL only under the e2e flag and for loopback URLs
- Tests stub service-manager CLIs and clear an ambient `LICENSE_KEY`, so they can't restart the live worker or fail inside worker runs

## [2.30.0] - 2026-11-27

Onboarding release: set up a worker end to end from a terminal, a script, an SSH session, or a coding agent, with honest readiness at every step and the 14-day Worker Pilot reachable without a browser on the host. The relay routes events per worker, the background service is reliable, agent start failures stop looping silently, @mentions on human-authored PRs work, and a notification center (dashboard inbox, desktop, Slack, webhook) surfaces what needs you. Auto-merge waits on CI and reviews oversized diffs.

### Upgrade notes

- **Auto-merge reviews each PR once by default.** When the merge-safety agent review leaves a PR open, new commits to it (review fixes, conflict resolutions, updates) no longer start another review; a change to the auto-merge policy still re-checks it. PRs left open without an agent run (deny paths, size limits, review disabled) are still checked again after new commits. **Who is affected:** workspaces with `auto_merge = true`. Set `[workspace].auto_merge_recheck_on_push = true` for the previous behavior. See `docs/code/pr-follow-up.md#auto-merging-safe-prs`

- **Auto-merge reads CI checks before merging a code PR.** A PR with a failing or pending check run or commit status on its head commit stays open, with a status comment naming the failing checks (and `auto_merge_review_label` for failing ones) instead of waiting silently. A repository without CI is the operator's choice, so a commit with no checks at all still merges on the remaining gates; set `auto_merge_require_checks = true` to require at least one passing check. **Who is affected:** workspaces with `auto_merge = true`. The GitHub credential now also needs read access to `Commit statuses` (and `Checks` for a GitHub App), for every auto-merged PR including those that only touch safe paths; if it cannot read them, the PR is not merged. Fine-grained personal access tokens cannot be granted `Checks`, so with one the worker reads the commit's combined CI state instead and names failing check runs only by count. See `docs/code/pr-follow-up.md#ci-checks` and `docs/code/configuration.md#github-authentication`

- **Relay events are routed per worker.** Each worker now registers its own relay identity and owns the repos, GitLab projects, and tracker sources its workspace connected; a new worker starts at the current relay position instead of replaying buffered events. **Who is affected:** accounts with more than one worker on the relay. The first upgraded worker to start owns a shared repo; the other shows a doctor and log warning naming the owner and the `devintern worker connect … --takeover` command. Workers still on an older CLI receive only unowned events. See `docs/code/relay.md#multiple-workers-on-one-account`
- **Release builds ignore `DEVINTERN_SKIP_LICENSE_CHECK` and `DEVINTERN_API_BASE`.** They only work in development builds now
- **`auto_merge_review_large_diffs` is removed**: oversized diffs are always reviewed from the PR checkout. Remove the key from `workspace.toml`
- **`--json` next steps have one shape**: every `nextSteps` entry from `worker init`, `worker doctor`, `worker service`, and `worker connect` is `{id, message, command, url?}`, and `worker status --json` / `worker overview --json` carry `schema`, `version`, and `result`. Scripts reading the old fields need updating
- **An agent CLI that keeps failing to start is retried at most 5 times** (`DEVINTERN_AGENT_START_MAX_ATTEMPTS`), with backoff, then the run is marked failed with the agent's error

### Added

- **`auto_merge_require_checks`** (default `false`, workspace-wide or per repo, repo wins) and `devintern auto-merge --require-checks`: code PRs merge only when at least one CI check passed on the head commit, so a commit with no checks waits; `skipped` and `neutral` checks do not count. A PR waiting on CI keeps being checked on the same commit and merges once CI passes; the reason shows in the status comment, on the dashboard's Auto-merge entry, and in `--dry-run` output, which also names failing or pending checks
- **`worker doctor` reports GitHub credentials that can't read CI status**: with `[workspace].auto_merge` or `ci_failure_fix` on, a new **CI status access** row per GitHub repo fails when the token or GitHub App lacks `Commit statuses: Read` (or `Actions: Read` for CI fixes) and names the env file the token comes from. Before, the missing permission only showed up later, on a PR that would not merge. Missing `Checks` is only a note for tokens (fine-grained tokens can't get it) and a warning for an App; network errors warn. The worker runs the same probe at startup and prints one warning line per failing repo. See `docs/code/configuration.md#github-authentication`
- **Headless worker setup**: `devintern worker init --non-interactive` (with `--tracker`, `--task-query`, `--repo-from-cwd`, `--env-file`, `--remove-env-file`, `--yes`, `--json`) sets up a worker from a coding agent, script, or SSH session; re-running with the same flags is a no-op (`unchanged`), and a failed credential, query, or repository check leaves no config behind. See `docs/code/worker.md`
- **Worker Pilot from headless hosts**: `devintern worker login github --no-wait` / `--complete` and `worker init --sign-in <method>`; not being signed in yet is reported as `action_required` (exit 2), not a broken setup. Sign-in on a host without a browser can be finished by pasting the callback address, and a repeated `--no-wait` reuses the same link while it is valid
- **`devintern worker service install|start|stop|restart|status|uninstall|logs`**: a non-interactive systemd/launchd service with honest status; installing an unchanged, running service does not restart it
- **Relay pairing without a terminal**: `devintern worker connect github --no-wait --json` and non-interactive Sentry connect; an already-installed GitHub App pairs through the relay authorize URL; `worker doctor` gains a **Relay** row
- **`worker doctor` reports a `setup` state** (`complete`, `ready`, `action_required`, `not_ready`) and a one-line summary, checks that the GitHub token can push (API permission plus a dry-run push), and gives specific fixes (`fix-credentials`, `fix-query`, `fix-repo-access`, `fix-sandbox`)
- **Interactive `worker init` is shorter**: one "Use the recommended worker settings?" question replaces the CI, conflict, active-hours, and Sentry questions; Enter skips the sign-in wait; Ctrl+C says what was saved and how to resume; the licence step leads with the free Worker Pilot. It reuses the tracker settings `devintern init` saved and promotes a `manual_only` repo to a worker repo (also via `worker add-repo`)
- **Notification center**: a dashboard bell, inbox (`#/inbox`), and Overview "Needs you" block, plus desktop, Slack, and signed-webhook delivery with a daily digest; DevIntern-side failures get their own outcome class, real cause, and `internal_error` notifications
- **Run lineage**: run details show "Sourced from" and "Spawned work" for delegated tasks and `devpm` tickets
- **Dashboard help section**: report a bug or request a feature from the sidebar, without a run
- **Plugins get `context.pipelineDir`** to resolve paths relative to the pipeline file (DEV-202)
- **Auto-merge waits on failing or pending CI** (DEV-198) and reviews oversized diffs from the PR checkout instead of leaving them open

### Fixed

- **@devintern-ai mentions on human-authored PRs now run**: a mention in a PR conversation comment reached a review handler that only read reviews, and relay reviews on non-agent PRs were dropped. Child job output under the service now reaches the worker logs instead of only journald
- **Agent start failures are visible**: `worker status`, `worker queue`, and `worker service status` show an "Agent start" section with the error and a fix hint; debug worktrees for repeated failures are pruned
- **Blank machines**: `GITHUB_TOKEN` is given to git for HTTPS remotes, so private repos clone; commits work on hosts without a git identity (the token user's noreply address is used); `service install` works from a bare shell without `XDG_RUNTIME_DIR`
- **Tracker probes**: Jira credentials are checked with `/myself` (anonymous project search no longer passes), GitHub checks repository access, Trello resolves short board ids; a Jira-style query for the GitHub tracker is rejected with a hint
- **Readiness finds an agent CLI configured only in the workspace `.env`** instead of reporting it not installed
- **Relay pairing failures are reported** instead of waiting as pending
- **Usage limits are charged to the harness the run used**, so failover no longer closes the whole chain
- **Stacked runs survive their base PR merging mid-run** and keep the work on failure
- **Doctor and sandbox load the registered checkout's workspace env**; `devintern init` writes the chosen tracker and exits cleanly on Ctrl+D; env files stay owner-only when the wizard rewrites them; `--repo-from-cwd` records the default branch
- **Secrets**: tracker processing-failure comments are redacted, and all redactors share one credential pattern list

### Technical

- Tests no longer append fixture tasks to the surrounding DevIntern run's outputs when run inside an agent run (phantom "delegated N tasks" notifications)
- The legacy per-checkout worker lock is removed (DEV-204)
- Onboarding golden-path e2e suite runs nightly and gates releases, with a smoke test of the published package

## [2.29.0] - 2026-11-25

Workspace release, continued: DevIntern no longer reads or writes anything in a checkout's `.devintern-code/`, checkouts without a hosted remote register by path, and all run state lives in `~/.devintern`. Auto-merge gains merge-safety policy presets, custom rules, and review paths; `devintern automations` installs bundled automation packs; newly added GitHub repos verify without reinstalling the App. Duplicate ticket runs during scheduled retries, rerere-replayed merges rejected by commit hooks, worker doctor messages, and the dashboard's harness and stats views are fixed.

### Upgrade notes

- **A checkout's `.devintern-code/` is no longer read at runtime.** The CLI stops loading `.devintern-code/.env`, `loadProjectSettings()` uses only the workspace `[trackers]`, and the repository pipeline layer is removed for manual runs too: pipelines come only from `[[repos]].pipeline_file` and `[defaults].pipeline_file`, and a `pipeline` block in a legacy `settings.json` only prints a warning. The one-time migration into `~/.devintern` still runs, and a checkout with only committed tracker settings now registers too. `worker init` writes a new tracker setup into the shared `~/.devintern/.env`, adding missing keys and warning about differing values. See `docs/code/configuration.md` and `docs/code/pipelines.md`
- **All run state lives in the workspace, for registered and unregistered checkouts alike**: the queue DB defaults to `~/.devintern/state/queue.db` (unless `WEBHOOK_QUEUE_DB` is set), the sign-in session and license cache to `~/.devintern/state/code/` (a checkout's legacy `.auth-session.json` and `license-cache.json` move there at startup; an existing workspace session wins), and checkout locks, ticket locks, bug-report spool, telemetry, and automation occurrence files to `~/.devintern`. An old checkout `queue.db` is left behind and no longer read
- **`.devintern-code/**` is no longer a built-in auto-merge deny path**, `git clean` and the pre-branch stash no longer exclude it, and worker worktrees no longer get `.git/info/exclude` entries for runtime files

### Added

- **Register checkouts without a hosted remote by path**: a `manual_only` `[[repos]]` entry can set an absolute `path` instead of `remote`; manual runs in that directory or below it use the entry (the deepest match wins). `devintern init`, `init --yes`, and the automatic migration always register the checkout, by `origin` when it is a GitHub, GitLab, or Bitbucket remote and by directory otherwise, and never write `.devintern-code/`, `.env.example`, `settings.json`, or a `.gitignore` block. See `docs/code/workspaces.md`
- **Bundled automation packs**: `devintern automations list | show <pack> | add <pack> [--repo] [--id] [--disabled] [--workspace]` installs ready-made `[[automations]]` recipes (`ci-red-fixer`, `dependency-security`, `dependency-freshness`, `flaky-test-finder`, `slow-test-optimizer`, `docs-drift`). `automations add` picks only worker repos: `manual_only` repos are skipped, `--repo <manual-only>` gets a clear error, and a workspace with only manual-only repos is refused without writing anything. See `docs/code/automation-packs.md`
- **Merge-safety review policies (`auto_merge_policy`)**: auto-merge reviews can use the `strict` (default, unchanged), `standard`, or `relaxed` preset, or a `custom` policy with operator-owned rules from `auto_merge_rules` or `auto_merge_rules_file` (missing, empty, or oversized rules files leave the PR open). `auto_merge_review_instructions` adds repo-specific restrictions. All keys work at workspace and `[[repos]]` level, the hold comment names the policy, and changing the policy, instructions, or rules re-checks PRs left open. See `docs/code/pr-follow-up.md#review-policy`
- **Auto-merge review paths (`auto_merge_review_paths`)**: files matching these globs (for example `AGENTS.md` or `**/skills/**`) always go to the agent review and never count as safe, instead of blocking the PR through the deny list; deny still wins, and with `auto_merge_review = false` the PR stays open. See `docs/code/pr-follow-up.md#review-paths`
- **Verify newly added GitHub workspace repos without reinstalling the App**: with the hosted GitHub App, `devintern worker connect github` and the worker (at startup and on config reload) verify repos under an already-paired installation through the relay, so a repo added to `workspace.toml` later no longer needs a browser pairing that timed out for "All repositories" installs. Only repos the relay cannot verify go to the browser. See `docs/code/relay.md`

### Fixed

- **No duplicate ticket run during a scheduled retry**: the tracker poller could pick up a ticket while the scheduled-retry drain was running it and start a second agent run with its own branch, push, and comments. Tickets with a pending or running retry are now skipped and re-checked once the retry settles
- **Rerere-replayed merges rejected by a commit hook go to the agent**: conflict resolution replayed an incomplete recorded resolution, failed the pre-commit hook, and aborted on every retry without the agent ever seeing the error. The agent now gets the hook output to fix the merge, and ANSI color codes are stripped from `merge commit failed:` messages
- **Stats exclude auto-merge gate verdicts from the headline rates**: `devintern worker stats` and the dashboard Stats view computed success and escalation rates over `auto_merge` runs too, where `escalated` just means "left for a human". Headline rates and harness rows now exclude them, and auto-merge results show separately as merged / left for review
- **Clean error when the agent CLI is missing**: `devintern TASK-1` without the agent CLI installed printed a stack trace (or minified bundle code); it now prints the message and `Run devintern doctor to check your setup.` and exits 1
- **`worker doctor` recognizes the running worker**: a live worker's dashboard port no longer warns "Stop the process holding the port", and the closing line no longer says to start an already-running worker
- **`worker doctor` shows the real `git ls-remote` failure**: the repository row gives the specific cause (missing path, repo not found, DNS, publickey) instead of git's generic `and the repository exists.`, and only repos the worker runs are probed
- **`worker scaffold` next steps name the tracker, `task_query`, and `worker doctor`**: following them now gives a worker with something to poll; routing rules are marked as only needed for multiple repos
- **Runs are not escalated for gate failures already present on the base commit**: the outcome instructions tell agents to report `partial` with a `pre-existing on base:` reason (recorded `succeeded`) when a failing gate reproduces on the base and fixing it is not the task's goal
- **Agents are no longer told to `git add .`**: the git hook-fix and single-comment review prompts now ask for `git add -u` plus explicit new files, so sandbox placeholder entries are not staged
- **Pre-branch backups stay off the shared git stash stack**: the worker's backup of uncommitted work moves to a DevIntern-owned ref, so an agent's `git stash pop` in a sibling worktree no longer applies another task's backup
- **Dashboard agent harnesses block**: fallback harness names are no longer squeezed and the quota detail wraps; the worker now persists the recovered primary on restart, so the dashboard stops reporting a stale active harness
- **`--env-file` and `WEBHOOK_QUEUE_DB` in registered checkouts**: a workspace run with `--env-file` takes credentials and tracker settings only from that file, and an explicit `WEBHOOK_QUEUE_DB` is kept for manual runs
- **`worker status --json` no longer reports the CLI's own pid as `serverPid`**: only `GET /api/worker` returns it, with the worker daemon's pid

### Technical

- **Workspace internals**: relay and GitHub App state always live in the given workspace's `state/code/`; `workspace.toml` writes are atomic; the worker copies committed `settings.json` tracker sections from every worktree it prepares; hints and help text point to `~/.devintern/env/<repo>.env` and `[trackers]`
- **Dashboard demo build**: a read-only `VITE_DASHBOARD_DEMO=1` build of the dashboard backed by a recorded, scrubbed workspace snapshot, with a link back to the site; the normal dashboard build is unchanged
- **Tests and tooling**: `bun run test` in `packages/code` accepts package-relative test paths; faster config-lock tests and fixes for flaky orphan-recovery and agent-harness `spawnAgent` tests; `@devintern/e2e` gained offline coverage for GitLab webhooks, relay v2 GitLab events, GitLab Issues polling and estimates, the markdown dependency gate, dashboard cancel and `/api/workspace`, read-only worker commands, `worker doctor` checks, and standalone `address-review` / `resolve-conflicts` against a fake GitLab forge
- **Docs**: guides and examples point at `~/.devintern`; the setup skill verifies worker readiness with `devintern worker doctor`

## [2.28.0] - 2026-11-21

Workspace release: `devintern init` and manual runs in a registered checkout now use `~/.devintern` instead of the project's `.devintern-code/`, legacy checkouts migrate there automatically, repositories can be marked `manual_only`, and prompt overrides and tracker status settings move into the workspace. Pending ad-hoc tasks can be cancelled from the CLI or dashboard, GitLab worker repos pin their own project, and conflict resolution and merge-safety checks are fixed.

### Upgrade notes

- **Project `.devintern-code/` settings move into `~/.devintern`.** The first task run or `devintern init` in a checkout that still has a local `.devintern-code/.env` and a GitHub, GitLab, or Bitbucket `origin` registers it as a `manual_only` repo in `~/.devintern/workspace.toml`, moves the `.env` to `~/.devintern/env/<repo>.env` (removing it from the checkout), moves the sign-in session and license cache to the workspace when it has none, and copies `settings.json` tracker sections into `[trackers]` (new project keys only). Committed `settings.json` and `.env.example` files and the local `queue.db` stay in place; a failed migration is reported and leaves the legacy setup working. A checkout without a recognised `origin` keeps the legacy `.devintern-code/` setup. See [Configuration → Moving from `.devintern-code/`](https://devintern.com/docs/code/configuration#moving-from-devintern-code)
- **Prompt overrides in a project's `.devintern-code/prompts/` are no longer read.** Move them to `~/.devintern/prompts/` (or `~/.devintern/prompts/<repo>/` for one repository); DevIntern prints a one-time warning when it finds the old directory. The review, fix, and merge-safety prompts stay pinned to the bundled catalog. See `docs/code/advanced-settings.md`
- **Worker task runs ignore a repository `settings.json` `pipeline`**, so a pull request can no longer change the steps or plugin code the worker runs. Manual runs still honor it, with a deprecation warning
- **Project `.devintern-code/automations.toml` is removed.** Nothing scheduled it; the standalone dashboard now lists the default workspace's `[[automations]]` (read-only) and warns when an ignored `automations.toml` exists
- **Worker repos on GitLab remotes now auto-pin `GITLAB_PROJECT` when no project is configured.** A task, review, CI-fix, error-monitor, or automation subprocess routed to a repo whose remote belongs to the effective GitLab instance now derives the API project path (`group/sub/repo`) instead of inheriting an unset project. An explicit `GITLAB_PROJECT` in the shared workspace `.env`, the repo `env_file` / `[repos.env]`, or team layers still wins, so a workspace that centralizes GitLab issues in one project keeps that project; the worker's polling loop also continues to use the workspace/team value. `GITLAB_CODE_HOST_ALIASES` only identifies remotes for the pin when `GITLAB_CODE_HOST_URL` and `GITLAB_BASE_URL` resolve to the same instance. Merge-request URLs on the `GITLAB_BASE_URL` host are rejected only when both the URL and `GITLAB_BASE_URL` name explicit, different ports; a `web_url` served on the default port behind a proxy still matches. See [Workspaces → Environment](https://devintern.com/docs/code/workspaces#environment).
- **Namespaced team values now apply to team task subprocesses and sit above repo layers.** A `<TRACKER>_<TEAM>_<SETTING>` value in the shared workspace `.env` (for example `GITHUB_PLATFORM_TOKEN`, `JIRA_PLATFORM_API_TOKEN`, `GITLAB_PLATFORM_TOKEN`, or `GITLAB_PLATFORM_PROJECT`) is now layered into task, review, CI-fix, error-monitor, ad-hoc (`worker add`), and automation subprocesses for that team, matching the credentials and project the worker's own poller already resolved. These values override the repo `env_file` and `[repos.env]` layers, so a namespaced team credential that duplicates a repo-layer credential silently becomes the one used for pushes, PRs, and comments in that team's subprocesses. Audit any namespaced team credentials in the shared workspace `.env` before upgrading; remove the namespaced value or move the intended one into the repo layer if the repo value should continue to win. A team `env_file` or inline team value still wins over the namespaced form. See [Workspaces → Environment](https://devintern.com/docs/code/workspaces#environment).

### Added

- **`devintern init` registers the checkout in `~/.devintern`**: in a checkout with an `origin` remote, `init` no longer creates `.devintern-code/`. It registers the repo in `~/.devintern/workspace.toml` as a `manual_only` entry (creating the workspace when missing) and writes the wizard's values, or the `--yes` template, to `~/.devintern/env/<repo>.env` (mode 600, referenced by `env_file`), so each manual repo keeps its own tracker and credentials. Re-running `init` updates that file; for a worker-managed repo without `env_file` it points at the workspace files instead of editing the shared `.env`. See `docs/code/configuration.md`
- **Manual runs in a registered checkout use the workspace**: `devintern <TASK>` started in a checkout whose `origin` matches a `[[repos]]` entry takes the same environment layers a worker task gets (shared `.env`, the repo's `env_file` / `[repos.env]`, pipeline references, per-repo prompt overrides) plus the workspace queue DB, telemetry, sign-in, and license cache, and writes nothing into the checkout. Manual runs and worker tasks share per-ticket locks, so a ticket in progress cannot be started twice. Manual `address-review` on a registered repo records into the workspace queue DB. Unregistered checkouts behave as before
- **`manual_only` repositories**: a `[[repos]]` entry with `manual_only = true` is never cloned, polled, routed to, scheduled, or targeted by `worker add`. Teams, routing rules, error monitors, and automations that target a manual-only repo are rejected, and a workspace whose repos are all manual-only does not need `[defaults].tracker`. See `docs/code/workspaces.md`
- **Prompt overrides from `~/.devintern/prompts`**: overrides resolve from `DEVINTERN_PROMPTS_DIR`, then `~/.devintern/prompts/<repo>/` for the run's repository, then `~/.devintern/prompts/`, then the bundled catalog. See `docs/code/advanced-settings.md`
- **Tracker status settings in `workspace.toml`**: status names and the story-points field can be set under `[trackers.<tracker>.projects.<KEY>]`, validated with the rest of the workspace. They overlay the legacy `.devintern-code/settings.json` (a workspace project key wins), and a legacy file with tracker sections prints a one-time deprecation warning. The worker copies its repos' committed `settings.json` tracker sections into `[trackers]` at startup. See `docs/code/advanced-settings.md#tracker-status-settings`
- **Cancel a pending ad-hoc task (DEV-195)**: `devintern worker cancel <taskKey> [--reason <text>] [--json]` and the dashboard's **Cancel task** action (Overview → Queued, `POST /api/tasks/:id/cancel`) withdraw a `worker add` or **New task** task before the worker claims it, including one held back by a usage-limit pause. The cancel is a single guarded write, so it races the worker's claim safely: if the worker wins, cancel reports `already started` and nothing changes; running tasks are never interrupted. A blocked `worker add --wait` returns within one poll with `status: "cancelled"` and exit code `3`. Cancelled tasks record who cancelled them (`cli` or `dashboard`), when, and the optional reason, show in `worker queue` and the dashboard as recently cancelled, free their idempotency key, cannot be `--resume`d, block their dependents, and are pruned like other settled tasks. See `docs/code/delegation.md#cancel-a-pending-task` The dashboard confirms the cancel inline in the expanded row, keeps the queued task's prompt preview visible, and labels recently cancelled rows "Cancelled from the CLI" or "Cancelled from the dashboard"; queued titles and repo names are no longer cut short

### Fixed

- **Conflict resolution no longer tells the agent to run `git add -A` in a sandbox**: the base-sync and pre-push hook-fix prompts asked for `git add -A`, which fails on the `/dev/null` placeholders a sandboxed agent sees in the worktree root (`.bashrc`, `.profile`, `.gitconfig`, `.claude/…`). Every agent hit the error, switched to another command, and explained the change in its report. The prompts now ask for `git add -u` plus `git add <path>` for new files. Whenever DevIntern commits agent work (the task commit, PR review and auto-review fixes, merge resolutions, and git hook fixes), it stages tracked changes and new files but skips special files and empty leftover sandbox mount points, so these no longer fail the commit or end up in it, and a worktree holding only them counts as having no changes
- **A fenced merge-safety verdict is no longer reported as "no verdict"**: when the auto-merge agent wrapped its final JSON in a Markdown code fence (```` ```json ```` … ```` ``` ````), the check failed with `merge-safety agent returned no verdict`, ran the agent again on the next tick, and after the last attempt said the check kept failing instead of giving the agent's reason. A single fenced block holding one JSON line at the very end of the agent's output is now read as the verdict. Prose after the fence, multi-line JSON, or an earlier fenced block still count as no verdict, so nothing merges by accident
- **Ad-hoc tasks and automations borrowing a team's credentials use its namespaced values**: `worker add` tasks and repo-scoped automations now layer `<TRACKER>_<TEAM>_<SETTING>` values like the team's polled tasks, so they resolve the same tracker project and tokens
- **GitLab merge-request URLs behind a proxy match again**: a `web_url` served on the default port no longer fails to match a `GITLAB_BASE_URL` with an explicit port

### Technical

- **Workspace state cleanup**: `github-app.json` moves from `<workspace>/.devintern-code/` to `state/code/`; auth session, relay and GitHub App pairing, and license cache are moved rather than copied, superseded legacy copies and an empty stray `queue.db` are discarded, and the legacy directory is removed once empty. Commands run from the workspace home no longer recreate `<workspace>/.devintern-code/`
- **Local E2E coverage**: `@devintern/e2e` gained offline coverage for the worker dependency gate on Jira, Linear, Trello, Asana, and Azure DevOps, and for ad-hoc task dependencies (`--after`) and `worker cancel`. `DEVINTERN_MAX_CONCURRENCY_PER_REPO` is stripped from the code test environment
- **Docs**: the delegation guide is split into dependent tasks, remote delegation, and wait/resume pages, with the stale dependency-mode default fixed; agent instructions converge on `AGENTS.md`

## [2.27.0] - 2026-11-20

Blockers release: polled tracker tickets now wait for their native blockers on every supported tracker, PR jobs on different PRs of one repository run in parallel up to `max_concurrency_per_repo`, `worker add` uses a repo's fixed team credentials (or `--team`), and screenshots can be published natively to GitHub and GitLab. Runs whose PR could not be created are recorded as failed, `worker add --resume` continues the pushed branch, and base syncs, sandboxed worktrees, estimation overrides, and relay-hosted stacked-PR maintenance are fixed.

### Added

- **Ticket dependencies from native tracker blockers**: on Jira ("Blocks" links), Linear ("blocked by" relations), and GitHub Issues (issue dependencies), the worker now picks up polled tickets in dependency order. A ticket with unfinished blockers is held back without being started, transitioned, or commented on, and is checked again on the next poll, then with a backoff of up to 15 minutes while it keeps waiting (editing the ticket re-checks it at once). A blocker the worker implemented follows the ad-hoc `merged` / `stacked` rules (a stacked ticket branches from and targets its blocker's open PR branch); a blocker it never handled counts once the tracker marks it done; a failed blocker blocks until it is re-run or marked done. The mode comes from `[defaults].dependency_mode` or the new per-team `[[teams]].dependency_mode`. Held-back tickets appear in `devintern worker queue` and the dashboard's Queued list as `Tracker ticket` with their reason (for example `waiting: PROJ-12 not done (In Progress)`). GitHub repositories or accounts without issue dependencies, and tokens that get 403 from the dependencies API, report no blockers. See `docs/code/worker.md#ticket-dependencies`
- **Ticket dependencies on every tracker**: the dependency gate now also reads GitLab "is blocked by" issue links (Premium and Ultimate; on GitLab Free, which only has "relates to" links, tickets run as before), Azure DevOps Predecessor links (done once the predecessor's state is in the Completed or Removed category), and Asana task dependencies (done once complete; workspaces whose plan lacks dependencies run as before). Trello cards and markdown tasks, which have no native dependencies, list blockers on a `Depends on:` line in the description, parsed like ad-hoc task dependencies but matching that tracker's keys (Trello card links or short links; markdown task file names). A Trello blocker counts as done once archived or in a Done/Complete(d)/Closed/Cancel(l)ed list; a markdown blocker once its `status:` says so; a key with no card or file keeps the ticket waiting as `not found`. GitLab issue numbers and markdown keys, like GitHub issue numbers, only match runs of the same team. See `docs/code/worker.md#ticket-dependencies`
- **PR jobs on different PRs run in parallel per repository (DEV-196)**: review replies and mentions, conflict resolution, CI fixes, base syncs, and auto-merge checks used to share one slot per repository with automations, so a long conflict resolution held up every other PR on that repo. Jobs for different PRs now run in parallel up to `max_concurrency_per_repo` (and the global `max_concurrency`), jobs on the same PR still run one at a time, and automations no longer wait behind PR jobs. `/api/queue` and the dashboard's Queued list show waiting PR jobs (for example "Conflict resolution on acme/web#12") as **Waiting for this PR** or **Waiting for a slot**. See `docs/code/workspaces.md`
- **Team credentials for ad-hoc tasks (`worker add --team`)**: when exactly one `[[teams]]` entry is fixed to the target repo, `devintern worker add` tasks now layer that team's `env_file` and `[teams.env]` on top of the repo env, the same way a polled ticket would, instead of using only the shared `.env` (which could push and then fail PR creation with `Not Found`). `--team <name>` picks a team explicitly, and `POST /api/tasks` accepts an optional `team`. Several teams fixed to the repo without `--team`, or an unknown team, is rejected at enqueue. Repo-scoped automations get their single fixed team's credentials too. See `docs/code/delegation.md`
- **Native GitHub and GitLab artifact uploads (DEV-176)**: `pipeline.artifacts.publish.uploader` now accepts `"github"`, `"gitlab"`, and `"code-host"` (picked from the `origin` remote), so screenshots and other `embed`/`link` artifacts can be hosted with the code-host credentials DevIntern already has, without an R2/S3 bucket. GitLab merge requests now get a managed artifact note, edited in place. Upload failures only produce warnings and never fail the run. See `docs/code/artifacts.md`
- **Optional artifact selections**: an artifact selection with `optional = true` is left out of the managed **Artifacts & verification** comment when nothing was captured under its key, instead of rendering "Not captured." See `docs/code/artifacts.md`
- **Automation results on the run detail page**: scheduled and manual automation runs show the agent's final report in a card on the run page, with the outcome headline first, a **Show full report** toggle for long reports, and the briefing behind a **Briefing** toggle. The automation id links to its automation page, and the Reference tab reads "Prompt" for automation runs

### Fixed

- **Runs whose PR could not be created are recorded as failed, not succeeded.** When `--create-pr` was requested and the branch was pushed but the code host rejected the PR (for example `GitHub PR creation failed: Not Found`), the run was recorded `succeeded` with no PR, so the dashboard, stats, `devintern worker runs --status failed`, and automation logs counted it as a success. Such runs (tracker tickets, ad-hoc `worker add` tasks, and automations) are now recorded `failed` with `outcome_reason` `pushed but PR creation failed: <message>`; an ad-hoc task's queue row is settled `failed` with the same reason, so `worker add --wait` exits 1, and automations log `❌ [automation:<id>] failed: …`. A run the agent reported as blocked stays `escalated` with the PR failure appended to its reason. Retry behavior is unchanged: the re-run starts a new agent session rather than resuming the pushed branch, a temporary failure still re-runs the ticket up to 3 times, and a permanent one (auth, not found, validation, missing config) is not retried. Runs with `--no-git`, without `--create-pr`, or on an unsupported code host are still `succeeded`
- **A base sync that gave up retries once the base branch moves**: after `WEBHOOK_MAX_RETRIES` failures, a conflicting PR was skipped until its own head changed, because GitHub's PR `base.sha` does not move when the base branch does. A PR left stuck by a temporary failure (for example a deleted worktree) stayed stuck however much `main` advanced. The worker now reads the base branch tip and, when it has moved, makes one more attempt, at least 3 hours after the last failure (then 6, 12, and at most 24 hours). See `docs/code/pr-follow-up.md#when-a-resolution-keeps-failing`
- **Conflict resolutions on different PRs run in parallel**: the review poller waited for each base sync to finish before polling the next PR, so conflict resolutions ran one at a time and review feedback on other PRs waited behind them, whatever `max_concurrency_per_repo` allowed. Base syncs now start in the background, up to `[workspace.execution].max_concurrency` at once, and the per-repository limit and one-job-per-PR rule still apply
- **`worker add --resume` continues the pushed branch**: an ad-hoc task whose earlier run pushed a branch but failed to open the PR now resumes on that branch instead of starting a new `-attempt-N` branch, and the dashboard offers **Re-queue task** for such runs. A failed GitHub lookup (expired token, rate limit, server error) is no longer treated as "PR closed"; resume then starts a fresh attempt
- **Worktrees survive sandbox `config.lock` placeholders in shared clones**: conflict-resolution and auto-merge runs failed with `could not lock config file …/config: File exists` while an agent's bubblewrap sandbox held an empty read-only `config.lock` mount point. Review worktrees are now created with `--no-track` and set their upstream best-effort, the error explains when the lock is a sandbox placeholder, and the default sandbox grant for linked worktrees no longer includes the shared git common dir
- **Estimation `storyPointsField` overrides work on non-Jira trackers**: the override was looked up by the part of the ticket key before `-`, so Azure DevOps, GitHub, GitLab, Trello, and Asana tickets ignored a project-keyed `storyPointsField` and wrote the default field. Estimation now resolves the project the same way the other project settings do
- **Stacked-PR maintenance uses the relay auth mode**: in a relay-hosted workspace that also sets custom `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY_*`, the stacked-PR maintainer failed every pass with "GitHub App is not installed on repository …" and never retargeted or rebased stacked PRs. It now detects relay hosting itself and uses the workspace token

### Technical

- **Local E2E coverage**: `@devintern/e2e` gained offline coverage for scheduled estimation sweeps on Azure DevOps (including the story points field override) and Linear, Sentry rejecting the remediation comment, dashboard automation run retry and schedule-mode tracker retry, harness failback mid-run and start-paused restart, and a live worker CI-failure repair and retry budget test for GitHub. The offline suite now runs in about 45 seconds instead of about 6.5 minutes, runs in CI only before code releases, and is skipped in the pre-push hook

## [2.26.0] - 2026-11-19

Dependent-tasks release: `devintern worker add --after` queues work that waits for other ad-hoc tasks, in merged or stacked mode, and the worker keeps stacked GitHub PRs rebased and retargeted as their bases change, merge, or close. The dashboard shows merged PRs and a weekday × hour activity heatmap, base sync reinstalls dependencies when a merge changes the lockfile, and slow first polls no longer delay worker startup.

### Added

- **Task dependencies for ad-hoc tasks**: `devintern worker add --after <taskKey>` (repeatable) or a `Depends on:` line in the task body queues a task that waits for other tasks in the same repo. In `merged` mode the task waits until every dependency's PR has merged (a dependency that succeeded without a PR counts as done); in `stacked` mode (`--stack`) it starts once every dependency's latest run succeeded and, when exactly one dependency is unmerged, branches from that dependency's branch and targets its PR there, with the PR description opening "Stacked on #N". `--wait-merge` forces merged mode, and `[defaults].dependency_mode` sets the workspace default. Unknown keys, cross-repo keys, and cycles are rejected at enqueue (the dashboard's create-task endpoint returns 400). A pending dependent task shows as **waiting** or **blocked** with its reason in `worker queue` (new DEPENDENCIES column), `/api/queue`, the dashboard's Queued list, and the `worker add --json` result (`dependsOn`, `dependencyMode`, `dependencyState`, `dependencyReason`). See `docs/code/delegation.md#dependent-tasks---after`
- **Stacked PRs are maintained after their base changes, merges, or closes (GitHub)**: for `worker add --after` tasks in stacked mode, the worker checks each stacked PR about once a minute (`WORKER_STACKED_PRS_INTERVAL_SECONDS`, default 60). When the base PR gets new commits, the stacked branch is rebased onto the new base head with `git rebase --onto` and force-pushed with a lease, and chains A → B → C follow along. When the base merges, the stacked PR is retargeted to the branch the base merged into (unless GitHub already retargeted it) and rebased so only its own commits remain, which drops a squash-merged base's original commits. A rebase that conflicts is aborted, nothing is pushed, and the PR is left to the existing conflict resolution. When the base closes without merging, the stacked PR gets one comment explaining why it is blocked, tasks that depend on it show as blocked, and it is not retargeted; reopening (and merging) the base lifts the block and maintenance resumes. A base that is amended and force-pushed is handled: the base head a stacked task branched from is recorded when its run starts. A stacked PR with a review, CI-fix, or conflict-resolution run in progress is rebased only after that run finishes. GitLab merge requests are not restacked yet, and Bitbucket is not supported. See `docs/code/delegation.md#modes-merged-and-stacked`
- **Merged PRs in the dashboard's Pull Requests tab**: the tab switches between **Open** and **Merged** (up to the 50 most recently merged, newest first), and `devintern worker prs --state open|merged` (`--limit N`) reads the same list. Merged GitHub PRs are now recorded with GitHub's merge time (the REST API reports them as `closed` with `merged: true`), and PRs the worker auto-merges are recorded immediately. PRs closed before this release are not backfilled
- **When runs happen (Stats)**: a weekday × hour heatmap of runs started or agent time, with an origin filter, the peak pickup hour, the quietest 4-hour block, and idle hours, in the worker host's timezone or the browser's. `GET /api/stats` accepts `tz` and returns `hostTimeZone`, and `devintern worker stats --tz <zone>` prints the same highlights

### Fixed

- **Base sync reinstalls dependencies when the merge changes a lockfile or manifest**: after merging `origin/<base>` into an agent PR, hooks, the conflict agent, and the push ran on the PR branch's old tooling (for example an older formatter that CI then rejected). Dependencies are now reinstalled before any hook, agent, or push when the merge changes a dependency manifest or lockfile; a conflicted lockfile tells the agent to install before committing, and a failed reinstall aborts the sync with a PR comment instead of pushing
- **Worker startup no longer waits for PR watchers' first ticks**: review polling, the CI-failure watcher, auto-merge, mention sweeps, GitLab review polling, the retry queue, and tracker polling now start their first poll in the background, so a first tick that runs agents no longer delays later sources and `onStarted` (previously by 46–84 minutes after a restart). A failed first poll logs `⚠️  [name] first poll failed: …`, and `stop()` during the first tick now clears the interval

### Changed

- **`dependency_mode` defaults to `stacked` for GitHub repos**: when `[defaults].dependency_mode` is not set, dependent tasks for GitHub repos now start once their dependency succeeded, on top of its branch, instead of waiting for its PR to merge. Tasks for other repos (GitLab, Bitbucket) still default to `merged`, because their stacked PRs are not maintained. Set `[defaults].dependency_mode = "merged"` or pass `--wait-merge` to keep the old behavior everywhere. Tasks already in the queue keep the mode they were enqueued with
- **Auto-merge skips stacked PRs**: the auto-merge watcher never merges a PR whose base is another agent PR's branch or a tracked stacked base. It logs the reason and considers the PR again once the PR targets the default branch

### Technical

- **Local E2E coverage**: `@devintern/e2e` gained offline coverage for `--max-turns` reaching the harness and deprecated flag aliases, Sentry multi-issue selection and failed-run comments, embedded-worker dashboard retry and standalone automation run-now, harness failback after the reset window and restart-time chain restore, and the scheduled Asana estimations sweep
- **Docs moved to smaller pages**: Code and PM docs were compacted and split (configuration, sandboxing, worker, workspace, integrations, pipelines, artifacts), and sandbox error and doctor messages now link to the new `sandboxing` page anchors

## [2.25.0] - 2026-11-18

Sandboxed-agent release: agents and operators can read worker state with `devintern worker runs|stats|automations|prs|queue|status|overview|logs` without reaching the dashboard over the network, a worker that cannot be seen from inside a PID-namespaced sandbox is reported as unknown instead of stopped, and the worker can keep teammates' open PRs caught up with their base (`sync_team_prs`, off by default). The dashboard now shows automation source health, and blocked automation runs, feature-branch lock races, and leftover poll cursors are fixed.

### Added

- **Read dashboard data from the command line**: `devintern worker runs` (with `runs show`, `runs logs`, and `runs artifacts`), `stats`, `automations`, `prs`, `queue`, `status`, `overview`, and `logs` read the workspace database directly, with no running dashboard or worker and no network, so sandboxed agents whose Bash commands get their own network namespace can still inspect the worker. With `--json`, stdout is exactly the body of the matching `GET /api/...` route; without it each command prints a compact table. A missing or unreadable database exits 1 instead of looking like "no runs". `--workspace` accepts the `workspace.toml` file or its directory, then falls back to `DEVINTERN_WORKSPACE_DIR` and `~/.devintern`. See `docs/code/dashboard.md`
- **Opt-in base sync for teammates' open PRs (`sync_team_prs`, DEV-86)**: set `sync_team_prs = true` on a GitHub `[[repos]]` entry to have the worker also catch teammates' open, non-draft, same-repo PRs up with their base (authors with `author_association` `OWNER`, `MEMBER`, `COLLABORATOR`, or `MAINTAIN`). These PRs use the same base-sync path as the agent's own PRs, so `conflict_resolution` modes, scheduled windows, quiet period, retry backoff, and defer caps all apply; review feedback on them is never addressed. Discovery is one ETag-conditional open-PR list request per opted-in repo per poll, so repos that are not opted in make no extra requests. The flag requires an explicit agent sandbox (`AGENT_SANDBOX=native`, `nono`, or `docker`; `auto` and `none` are refused) in each opted-in repo's effective env: the worker refuses to start, and rejects live reloads, otherwise. It is rejected on non-GitHub repos. See `docs/code/pr-follow-up.md#syncing-teammates-open-prs`
- **Automation source health in the dashboard (DEV-191)**: when an error monitor such as Sentry cannot be read (rejected token, renamed project, provider outage, or rate limiting), the header shows **N sources need attention** on every page and links to a **Source health** table in **Automations** with each source's status, last success, consecutive failures, last error, and next retry. The worker honors the provider's `Retry-After` window, capped at `max(poll_interval * 10, 1h)` so an oversized hint cannot stall a source indefinitely, and the window survives restarts

### Fixed

- **Automation runs whose agent was blocked are recorded as escalated, not succeeded.** A clean exit with no changes (a `--no-git` or `allow_no_changes` automation) was always recorded `succeeded`, even when the agent's report said a gate failed, a push was refused, or a data source was unreachable. The implementation prompt now asks the agent to end with `<!-- devintern:outcome status=blocked reason="…" -->` when it could not meet the goal. A blocked run is recorded `escalated` with the reason in `outcome_reason`, and the worker logs `🛑 [automation:<id>] escalated: …` instead of `✅ … completed`. `status=partial` stays `succeeded` with the reason recorded; no marker, `done`, or `noop` behave as before. The marker is parsed only from the final report, strictly, with a bounded reason. See [Reporting a blocked run](../../docs/code/automations.md#reporting-a-blocked-run)
- **Worker liveness is reported as unknown, not stopped, from inside a PID-namespaced sandbox**: a live host worker whose pid cannot be seen from a sandbox (for example bubblewrap `--unshare-pid`) was reported `stopped`, `worker add` said "No worker is running" and refused `--wait`, and a worker started in the sandbox could delete the live worker's lock as stale and take it over. Locks now record their PID namespace; when the probe fails across namespaces, `worker status` and `/api/worker` report `unknown`, `worker add` queues the task durably and allows `--wait`, and lock acquisition refuses to take over the lock
- **Feature branch creation no longer fails on shared git config lock contention**: two fleet tasks starting together in the same bare clone could abandon a task with `feature branch creation failed`, because `checkout -b <branch> origin/<target>` also wrote tracking config that needs `config.lock`. Feature branches are now created with `--no-track` (they no longer track the base branch), a half-created branch left by a lost lock is recovered, base-branch checkouts retry on a held lock, and a first push that loses the lock restores its upstream best-effort
- **Per-PR poll cursors are pruned when an agent PR closes**: the PR-state, reviews, and CI watcher cursors for GitHub PRs and GitLab MRs stayed in the database forever, adding about five rows per PR to `devintern worker status` and `/api/status`. They are now deleted when the PR closes, and a startup sweep removes them for PRs that were already closed

### Technical

- **Local E2E coverage**: `@devintern/e2e` gained offline coverage for `--estimate` on Linear (native estimate field), Asana (comment-only), and Azure DevOps (story points and comment update) with re-estimation, the license gate failing closed and signed-out `whoami`/`logout`, and dashboard artifact and harness-log readback redaction and `/api/workspace`

## [2.24.0] - 2026-11-17

Unattended-worker release: the worker can auto-merge its own safe PRs (off by default), automations, estimations, and conflict resolution can each pick their own harness, model, and effort, and `devintern worker doctor` diagnoses an idle worker before it starts. The dashboard can now delegate tasks, report bugs, show queued and waiting work, and run any scheduled job on demand, and its API rejects cross-origin and DNS-rebinding requests. Usage-limited harness chains now pause tracker polling, scheduled automations, mentions, and conflict resolution cleanly instead of re-deferring or dropping work.

### Added

- **Auto-merge safe agent PRs (off by default)**: with `[workspace].auto_merge = true`, the worker merges its own GitHub PRs once they are green, conflict-free, free of change requests, and stable for 5 minutes (`WORKER_AUTO_MERGE_QUIET_SECONDS`). Any file matching `auto_merge_deny_paths` or a built-in deny path (`.github/**`, `**/CODEOWNERS`, `.devintern-code/**`) blocks the merge; a PR whose files all match `auto_merge_safe_paths` merges with no agent run; otherwise it merges only on an explicit `{"safe": true}` verdict from the `merge-safety` review (`auto_merge_review`, on by default). `auto_merge_method` picks merge, squash, or rebase, `auto_merge_harness` / `_model` / `_effort` choose the review agent, and repos can replace the safe-path list. Each PR gets one status comment, edited in place, that explains a merge or why the PR was left open, and PRs left open are labelled `needs-human-review` (`[workspace].auto_merge_review_label`, `--review-label` / `--no-review-label`; `""` turns it off) with the label removed on merge. Checks appear as live runs (Succeeded, Escalated, or Failed) and the Automations page lists an **Auto-merge** job with **Run now**
- **Per-job agent harness, model, and effort (DEV-184)**: `[[automations]]` and `[[estimations]]` accept optional `harness`, `model`, and `effort`, and `[workspace].conflict_resolution_harness` / `_model` / `_effort` apply to automatic conflict resolution on GitHub and GitLab, so cheap mechanical jobs can run on a smaller model while tracker tasks keep the workspace default. A model-only override keeps harness failover. The dashboard shows each automation's agent override, `claude` is accepted as an alias for `claude-code`, and pinning the deprecated `gemini` alias now warns, naming the entry and key
- **`devintern worker doctor` (DEV-190)**: checks a workspace before the worker starts — workspace config, work sources, tracker queries, repository access, team credentials, and more — and prints ✅/⚠️/❌ with a 💡 fix hint for each problem, exiting 1 on any failure. A healthy idle worker and a broken one no longer look the same
- **Team-scoped estimations**: `[[estimations]]` entries take an optional `team = "<team name>"` and then run against that team's tracker and credentials instead of `[defaults].tracker` and the shared `.env`. The estimate run record stores the team
- **Delegate tasks and report bugs from the dashboard**: a **New task** button opens a dialog that enqueues an ad-hoc task (`POST /api/tasks`, the dashboard equivalent of `devintern worker add`), and run detail gains **Report a problem**, which files the same redacted report as `devintern report --run <id>` after a binding consent preview
- **Run now for every scheduled job**: the Automations page lists estimation sweeps (**Run now** runs the real `--estimate` sweep) and scheduled conflict resolution (**Run now** opens the resolution window immediately for the normal grace period) beside prompt automations, each with its own run history
- **Queued and waiting work on the Overview**: Active work now lists work the worker has accepted but not started — ad-hoc tasks, dashboard retries, and pending PR webhook events, ordered by when each becomes claimable and expandable in place (backed by a read-only `GET /api/queue`). Automation occurrences holding their lease while they wait for the repository's checkout are shown as **Waiting for a slot** on the Automations pages and in the queue instead of being invisible
- **Overview absorbs Task activity**: Overview's "Running now" becomes **Active work**, with phase tracks, step detail, **Waiting to retry**, and a collapsed **Recently finished** list; the separate Task activity tab is removed. The Automations list and the Workspace view group automations by repository
- **Short PR work is admitted first**: jobs that share a repository's base checkout are admitted by priority — auto-merge, review replies, and CI fixes, then conflict resolution, then automations, tasks, and estimations — with a job that has waited 15 minutes promoted to the top so nothing starves. An auto-merge check now opens its run only once admitted, so a queued check no longer looks like an evaluation in progress
- **`worker add` warns when every harness is usage-limited**: the task is still enqueued and the command exits 0, but it prints the earliest reset time, suggests a fallback harness, and adds `harnessPausedUntil` to the JSON result

### Fixed

- **Auto-merge reads the merge-safety verdict only from the agent's final stdout line.** Previously the parser scanned stdout and stderr together and took the last `{"safe": ...}` object, so a `{"safe": true}` literal echoed in a harness transcript on stderr (for example from the PR diff in the prompt) could approve a PR the agent had rejected or never judged. Now only the last non-empty stdout line counts, after stripping ANSI codes; anything else is "no verdict" and never merges
- **Auto-merge reviews defer until the quota resets**: a merge-safety review that hits a usage limit now waits for the failover chain's reset time (or a pinned harness's own hint) instead of retrying every 5 minutes, and an unrecognized limit no longer counts toward the failure budget that silently dropped the PR
- **The dashboard API rejects cross-origin and DNS-rebinding requests**: a central `Host`/`Origin`/`Content-Type` guard now protects every `/api` request, so a website open in the browser can no longer retry runs or trigger automations through the loopback server, and a rebinding domain can no longer read runs, transcripts, or logs. Remapped SSH tunnels, Tailscale Serve, and reverse proxies keep working
- **Scheduled automations skip runs while every harness is usage-limited**: due occurrences are skipped (advancing the cursor, with no catch-up burst when the limit resets) and logged with the reset time, and dashboard **Run now** is rejected with the same reason, instead of each automation starting and failing within seconds
- **Tracker polling pauses pickup while every harness is usage-limited**: instead of searching, claiming, and deferring every ticket on every tick (about 700 log lines per two-hour window), polling logs the pause once and keeps the cursor and waiting tickets for the first tick after the limit clears
- **Conflict resolution stays pending while no harness is available**: a resolution deferred for capacity (usage limits or a draining worker) no longer counts toward the three-strike limit that marked the PR's conflict event as processed and skipped it permanently; it waits for the reset time (or 5 minutes) and retries
- **Scheduled conflict resolution finishes chains of sibling PRs**: with `conflict_resolution = "scheduled"`, the window now stays open at least 15 minutes after each new conflict, attempt, or outcome, capped at one extra grace period past the nominal close, so a conflict caused by a sibling merge just before closing is still resolved the same day
- **@mentions are retried after interrupted runs and transient permission errors**: a mention interrupted by shutdown or deferred by usage limits is retried on the next sweep without spending an attempt, a handler error is retried up to `WORKER_FEEDBACK_MAX_ATTEMPTS` (default 3), and a 5xx or rate-limited permission check is retried instead of being treated as "no push access"
- **Task starts no longer fail on shared git config lock contention**: every task start rewrote `extensions.worktreeConfig` in the shared bare-clone config even when it was already set, so concurrent starts failed with `could not lock config file`. The write is now skipped when the value is already set, and needed config writes retry briefly on a held lock
- **Worktree setup failures are recorded as failed runs**: a fleet task that failed before its subprocess started left no run in the dashboard and only a generic queue reason; the executor now records a failed run with the real error
- **Queue results keep the real failure reason**: failed `worker add` and scheduled-retry rows settled with the generic `task pipeline did not complete cleanly`; they now copy the reason recorded on the run for that queue claim, and `worker add --wait` no longer reports a different task's outcome for pruned rows
- **OpenCode v2 is detected when the version probe fails**: in a sandbox `opencode --version` can exit non-zero (read-only data directory), which made the harness assume v1 flags that v2 rejects. The probe now reads a version-only line from a failed run and runs under the same environment as the agent
- **`devintern sandbox` uses the same per-harness decision as real runs (DEV-192)**: with `AGENT_SANDBOX=auto` and a harness chain, its "Next run" line could name only the first harness's provider. Doctor, worker preflight, and runtime now share one picker; an `auto` entry that would run unsandboxed is flagged instead of shown as ready, mismatched explicit providers get a relevant hint, and a cached sandbox decision is refreshed if the provider breaks
- **`devintern report` email redaction is linear on long input**: a long run without `@` (a base64 blob or minified log line) took over two seconds per 100k characters; redacted output is unchanged

### Technical

- **Scheduled automations skip the clarity check**: automation prompts are written by the operator, so they now always run with `--skip-clarity-check`, saving an agent call per run
- **Merge-safety reviews skip the dependency install**: the read-only review worktree no longer installs dependencies, and its transcript is filed under the auto-merge run
- **Local E2E coverage**: `@devintern/e2e` gained offline coverage for worker polling against fake Jira, Linear, Trello, Azure DevOps, and Asana servers, relay `task.changed` delivery, worker connect validation, nono sandbox workspace grants, the worker-embedded dashboard and its Host/Origin guard, no-op task runs, the git-hook repair loop, and telemetry and update-check opt-outs making no network calls
- **Dependency security updates**: `hono` and `@hono/node-server` patch updates and `oxfmt` `^0.70.0` resolve the advisories reported by `bun audit`, and resolved packages now require a 7-day minimum release age

## [2.23.0] - 2026-11-13

Task control and observability release: a task description can now choose its own harness, model, and effort, and the local dashboard gains an Overview landing page, a read-only Workspace view, a redesigned task-activity list, and per-automation pages. Worker reliability fixes stop exhausted harness chains, credential failures, and relay review failures from looping or flooding logs and Sentry; usage-limit detection and cooldowns are more accurate; and agent failures now carry their real reason. See **Upgrade notes** for the dashboard route change and the stricter `--env-file` precedence.

### Upgrade notes

- **The dashboard opens on Overview; Runs moved to `#/runs`.** `#/` (and any unrecognized hash) now renders the new Overview page instead of the runs list. Update bookmarks or links that pointed at `#/` to reach Runs; run detail links (`#/runs/<id>`) and the other pages are unchanged
- **`--env-file` is now the only `.env` source and wins over the shell.** Previously the implicit project `.devintern-code/.env` was loaded before the flag was parsed, so it filled (and, because `dotenv` does not overwrite, overrode) keys in the selected file. Now only the named file is read — keys it omits are no longer taken from the project, home, or installation `.env` — and its values override variables already exported in the shell. If you relied on mixing an explicit file with the project `.env`, put every required key in the explicit file
- **Ad-hoc tasks stop retrying after 24 consecutive harness deferrals, and unknown usage-limit windows can last up to 24 hours.** A `devintern worker add` task deferred because the harness chain was usage-limited or failed to start is now requeued with exponential backoff (1 minute, doubling, capped at 1 hour) and settled `failed` after 24 consecutive deferrals; re-queue it with `devintern worker add --resume <taskKey>`, which resets the budget. A usage limit with no parseable reset time now escalates from 1 hour up to 24 hours instead of always waiting 1 hour (see **Added**)
- **DevIntern skills moved into the Claude Code plugin folder.** The repository's `skills/` directory now lives at `plugins/devintern/skills/` (the old symlink is gone). Sparse checkouts or direct links to `skills/<name>` must use the new path; `bunx skills add` and the `/plugin` install still discover all skills. This is a repository layout change and does not affect the `@getdevintern/code` package itself

### Added

- **Per-task harness, model, and effort from the task description (DEV-185)**: a task can override `AGENT_HARNESS`, `AGENT_MODEL`, and `AGENT_EFFORT` for that task alone with an `## Execution preferences` section (`Harness:`, `Model:`, `Effort:` lines) or a hidden `<!-- devintern: ... -->` comment. Only an explicit block is read, so ordinary ticket prose is never treated as configuration; flattened Jira ADF and Azure DevOps HTML headings are recognized and code samples are ignored. `Model:` passes unchanged to the selected harness (DevIntern defines no aliases), `Effort:` is ignored with a warning on harnesses without reasoning effort, and unknown harnesses, conflicting values, or invalid efforts fail the task with an actionable message. A harness-only override uses that harness's `<HARNESS>_MODEL` rather than carrying over `AGENT_MODEL`. In worker failover each attempt stays pinned to the active harness and a preference for a different harness is ignored with a warning. Overrides are restored after each task, the effective selection is printed and recorded in run history, and sandbox resolution is now cached per harness so a batch mixing harnesses is wrapped correctly. See `docs/code/usage.md#per-task-execution-preferences`
- **Dashboard Overview and Workspace pages**: the new Overview landing page shows uptime, working window, queue mix, running work against `max_concurrency` (overall and per repo), the `AGENT_HARNESS` failover chain with usage-limit windows and an all-exhausted "paused until …" banner, and tracker sources with their last poll (flagged when older than 3× the interval). Because the worker only learns that quota is back when a run succeeds, it now keeps each harness's last limit hit and Overview shows **quota unconfirmed** instead of "healthy" after the window elapses. The Workspace page is a read-only view of `workspace.toml` — a routing diagram from sources through rules to repos, plus repositories, automations, estimations, error monitors, credential key names (never values), and execution policy — with config sync status from a new `.worker.config-state.json` that records the last applied version and the last rejected reload. Backed by `GET /api/overview` and `GET /api/workspace`, which return redacted DTOs and report missing or invalid config as a typed state instead of a 500. `devintern dashboard --workspace` now lists the workspace's `[[automations]]` read-only instead of an empty catalog
- **Dashboard redesign with automation detail pages**: a design pass over every screen — shared status badges and tones, dense tables, and a topbar carrying the page title and live worker status. Runs gain an Outcome column with failure/deferral reasons and PR links; run detail leads with a tinted outcome panel, a collapsible stage timeline with failed stages open, and tabs for description, per-attempt transcripts, and artifacts; Statistics adds a proper weekly chart, outcome bar, origin breakdown, and per-harness success rate; Pull requests sort oldest-waiting first and highlight PRs waiting over 7 days; Logs gain day separators, level tags, and search. Automations become a compact list with humanized cron schedules plus a new `#/automations/<id>` page with the full prompt, schedule facts, **Run now**, and recent runs; `GET /api/runs` now honours the `automationId` filter it previously ignored
- **Dashboard folds repeat run attempts**: the Runs list groups attempts at the same work (origin and task key, or PR, plus repo name) into one row showing the newest attempt, with an "N earlier" chip that expands the earlier attempts inline. Repos are compared by name because runs record either `owner/name` or bare `name`; grouping spans the current page
- **Task activity is a task list with pipeline phases**: the per-step kanban is replaced by a list of tasks with attempts folded together. In-progress tasks show their phase (Preparing → Assessing → Implementing → Reviewing → Publishing) with a step counter, the exact step, and live timers; deferred tasks within 48 hours appear under **Waiting to retry** with the reason and the step they stopped at; finished tasks collapse under **Recently finished** with PR links or outcome reasons. Task titles now skip a leading YAML frontmatter block (preferring `title:`) instead of showing `---`
- **Usage-limit cooldown escalates when no reset time is given**: a usage limit without a parseable reset time used a fixed 1-hour fallback, so a harness out of monthly quota was re-probed every hour by launching a real task — a new worktree, run record, and failed spawn each time. The fallback now doubles per consecutive limit on the same harness (1h, 2h, 4h, … capped at 24h) and resets after a successful run or a limit that reports its reset time. Usage-limit detection also reports the named quota period, so a monthly or weekly limit waits at least 24 hours and a daily one at least 4 hours, and worker children leave unknown windows to the parent instead of pre-computing one hour. The streak is in memory, so a worker restart starts again at 1 hour

### Fixed

- **Sentry auto-fix runs can conclude that no change is needed**: an error-monitor remediation run that correctly found the issue already fixed, not reproducible, or environment-specific made no repository changes, so delivery failed with `Implementation was not committed` — which was reported back to the same Sentry issue and fed another remediation attempt. Error-monitor runs now pass `--allow-no-changes`, and the generated task tells the agent a no-op is a valid outcome
- **Failed relay review runs no longer loop or pin the cursor**: a relayed `pr.review_submitted` run that started and failed was classified as transient, so the worker redelivered it with backoff forever, re-ran the whole review each time (277 identical events for one PR in a day), and blocked every later envelope. A failed run is now logged and acknowledged — its subprocess already reports the real error. Other retryable relay failures are bounded by a durable per-delivery attempt counter and acknowledged with their captured error once the queue's retry budget is spent; usage-limit deferrals and runs interrupted by a shutdown drain stay retryable without spending an attempt, and a drained review is reported as interrupted instead of failed
- **Review and CI-fix agent failures say why**: `address-review` and CI-fix runs threw a bare `Agent failed to complete successfully`, discarding the spawn error, exit code, signal, timeout, and output. The error now appends the reason and the last meaningful output line (ANSI-stripped, capped at 500 characters), so distinct causes stop collapsing into one report, and the sandbox is cleaned up when the child fails to spawn
- **Implementation agent exits carry their failure line**: a non-zero agent exit threw only `Agent exited with code N`. It now appends the last failure-shaped stderr line (falling back to the last output line, ANSI-stripped, capped at 300 characters). Nested `nono` snapshot, session, and capability errors and `landlock` ruleset failures are now recognized as sandbox startup failures, and worker-log redaction no longer masks values after words like `path` or `patch` as if they were a `pat` credential
- **Transient GitHub outages are not reported as errors from review polling**: GitHub `408`, `429`, and `5xx` responses that outlasted `fetchWithRetry` produced recurring `GitHub API error (503): Unknown error` reports even though the next tick recovered. Review polling now only warns for these statuses; credential and other failures keep their existing handling. GitHub App installation and token errors now include the HTTP status so they classify correctly
- **Usage-limited harness chains pause the ad-hoc and retry drains**: while every harness in the chain was usage-limited or cooling down, the injected-task and dashboard-retry drains still claimed rows every 5 seconds, got `deferred` back, and requeued them — over a thousand identical `running`/`deferred` log pairs per pause window for one task. Both drains now idle until the chain recovers, leaving the existing pause and resume lines as the only output
- **Ad-hoc tasks no longer re-run every 75 seconds on a startup-failing harness**: a deferred `devintern worker add` task was requeued immediately, so a harness that kept failing to start re-ran the task about every 75 seconds with a fresh worktree and run record each time (340 runs and 118 kept worktrees on one worker). Deferred rows now back off exponentially and settle `failed` after 24 consecutive deferrals (see **Upgrade notes**)
- **OpenCode Go usage limits trigger failover**: OpenCode's `Go usage limit exceeded` diagnostic and the newer `OpenCode Go usage limit reached (monthly, resets in 6d 23h) …` form were not detected, so the run looked like a startup failure with a 60-second cooldown instead of a usage limit. Both forms are now recognized in plain stderr and structured logs, the reset hint (`7d`, `6d 23h`) parses, and scheduled worker runs return the usage-limit signal so the chain can fail over to the next harness
- **Source listings no longer trigger false usage limits**: Codex echoes tool output in its transcript, so a `nl -ba` / `cat -n` listing of a file containing `API error (status 402 Payment Required)` was taken as a live provider error, killing Codex and applying a one-hour cooldown. Tab-numbered source lines are now treated as source text, and the broad Grok HTTP 402 substring match is removed (the specific balance-exhaustion diagnostic is still recognized)
- **CI-watcher credential failures are throttled and actionable**: a permanently rejected GitHub credential logged a warning for every watched PR on every tick, and permission-denial 403s were not recognized as credential failures. 401s, missing credentials, and credential-scoped 403s are now classified as authentication failures, logged at most once per repository per hour with guidance to renew the credential or grant Actions: Read and Commit statuses: Read, and followed by one recovery line once the CI endpoints succeed. Review polling uses the same classification per repository and API stage; rate limits and other 403s keep their normal handling
- **Agent PRs stay watched when GitHub omits their state**: any PR `state` other than `"open"` — including a missing, `null`, empty, or unknown value — permanently unwatched the PR, so its review comments and CI feedback were never polled again. Only `closed` and `merged` now close the row; unusable state leaves it watched for the next tick and logs one warning per PR
- **Story-point estimation retries partial tracker writes**: an estimate that wrote nothing to the tracker counted as estimated, and the re-estimation gate compared the task's `updated` time with the estimation comment's creation time, so a failed field or comment write was never retried and the estimation's own writes could look like a task change. Zero-write and partial attempts are now reported as failed and retried on the next sweep, and a durable baseline records the task's `updated` time after a successful estimate — which also works for Asana stories without edit timestamps and for `--skip-comments` runs
- **Sandboxed agents can run `bun install`**: under `nono`, agents inherited `BUN_INSTALL=~/.bun`, which the sandbox grants read-only, so `bun install` and `bun add` failed with `EACCES accessing temporary directory`. The `nono` provider now points `BUN_INSTALL` and `BUN_TMPDIR` at a pre-created writable directory under the system temp dir and grants it explicitly
- **Readiness probes respect an enclosing sandbox**: readiness checks wrapped harnesses in another sandbox even when the real run would inherit DevIntern's enclosing confinement, producing false failures. Probes now share the runtime nesting decision and run the harness directly when confinement is inherited, while nesting-capable and explicitly restricted providers keep their behavior. With `AGENT_SANDBOX=auto`, every harness in the chain — including in `devintern doctor` — resolves its own compatible provider, so a primary-only provider no longer rules out a usable fallback
- **Dashboard queue counts include ad-hoc and retry work**: the status strip counted only relay and webhook deliveries, so a polling-mode dashboard could show "0 queued" while `devintern worker add` tasks or scheduled retries were waiting. `GET /api/worker` now adds pending and running counts for both queues, read from the queue database read-only, and the status strip shows the total with a per-queue breakdown
- **`devintern worker run-now` reports failures instead of crashing**: an unwritable workspace surfaced as a minified stack trace, `--workspace` without a value was silently ignored, unknown options were accepted, and the command claimed success with no worker running. Arguments are now validated strictly, a failed marker write prints a short sandbox/permission diagnostic, and a warning notes when no worker is running to consume the marker
- **Saved bug reports are always private**: `devintern report` wrote saved payloads with mode `0600`, which only applies when the file is created, so overwriting an existing file kept its old permissions. The file is now explicitly set to `0600` after every write

### Technical

- **Local E2E suite covers the main product paths (DEV-194)**: `@devintern/e2e` gained offline local coverage for the Trello, Linear, Azure DevOps, and Asana lifecycles and Jira story-point estimation (one-shot and scheduled) against fake servers; Sentry error-monitor auto-fix; working windows and `worker run-now`; workspace and per-repo concurrency limits; scheduled automations; the standalone dashboard API and dashboard retries; the local `--auto-review` loop; the `--force` retry gate; worker crash orphan recovery and resume; multi-repo team routing with layered env; report redaction, preview, spool, and `--from`; Markdown and mixed tracker batches; `--no-git` and `--no-auto-commit`; worker scaffold and `add-repo`; `devintern doctor` exit codes; `--env-file` precedence; and worker conflict-resolution failover with the standalone single-harness contract
- **Test-only tracker endpoint overrides**: the Azure DevOps and Asana clients accept a base URL override so the E2E fakes can serve them. `AZURE_DEVOPS_BASE_URL` and `ASANA_API_BASE_URL` are honoured only when `DEVINTERN_E2E_FAKE_AZURE_DEVOPS=1` or `DEVINTERN_E2E_FAKE_ASANA=1` is exported before the process starts and the URL is a loopback address, so a project `.env` cannot redirect a token
- **Root test runs never report to Sentry**: the repository-root `bunfig.toml` now preloads the Sentry guard, so `bun test` started from the root pins `SENTRY_DISABLED=1` and CLI subprocesses spawned by tests no longer send expected validation errors (such as an empty Markdown task file) to production Sentry. A regression test spawns a root `bun test` to prove the pin reaches the child
- **Documentation and Claude Code plugin**: DevIntern skills are published as a Claude Code plugin marketplace with a version, icon, and README covering data handling, plus a team rollout guide; a dedicated delegation guide documents `worker add`; and the docs gain agent-friendly metadata for `llms.txt`. The dashboard UI's Vite config accepts `DASHBOARD_API_PORT` for local development

## [2.22.1] - 2026-11-05

GitHub pairing and polling reliability patch: `worker connect github` verifies every repository on an account in one App installation instead of leaving all but the first waiting forever, and change-detector polling re-queries an overlapping window so a task created during tracker index lag is not dropped permanently.

### Fixed

- **GitHub App pairing covers every repository on an account in one installation**: `devintern worker connect github` paired repositories one at a time, each with its own pairing state and install URL, but a GitHub App installation is per account — once the App was installed, the next install URL only offered the installation settings page and never produced a callback, so every repository after the first waited forever and uninstalling to retry dropped the repositories already paired. Repositories are now grouped by owner and sent in one pairing request, the relay verifies and registers each requested repository from the installation's repository list, and the pairing status records all of them locally. A partial selection no longer fails silently: the CLI names the repositories the installation did not grant so they can be added and the command retried
- **Change-detector polling survives tracker index lag**: a query-based change detector advanced its cursor to the detection start time and built the next delta query from exactly that cursor, so windows were contiguous. Tracker search indexes publish asynchronously, so a task created or edited within the index lag window before a tick was invisible to that tick and every later window started after its updated stamp, dropping it permanently. The delta query now re-queries a five-minute look-back before the persisted cursor; re-detection is safe because the acquirer dedupes by task key and updated stamp and the actioned gate blocks finished work, and the overlap also absorbs cursor clock skew

### Technical

- **Webhook help and docs cleanup**: `devintern webhook serve --help` no longer lists the unused `WEBHOOK_AUTO_REPLY` variable, the package-local deployment guide drops the same no-op entry, and the GitHub integration guide removes an outdated note

## [2.22.0] - 2026-11-04

Jira diagnostics release: a failed Jira search now reports why it failed instead of echoing only the JQL, so an expired token, an unreachable host, and a malformed query no longer look identical in the worker log.

### Fixed

- **Jira search failures keep their root cause**: `JiraClient.searchIssues` replaced every failure with `Failed to search issues with JQL: <query>`, so an HTTP status and body (`401 Unauthorized`), a DNS or TLS failure, and a rejected query all produced the same message and left operators with nothing to act on. The message now appends the underlying error text — once, because Jira may echo the JQL back inside its error body — and sets the original error as `cause`, which the worker log and `--verbose` output preserve. The same search path backs the Jira tracker's task polling, so the diagnostic reaches ad-hoc tasks, fleet runs, and automations alike

### Technical

- **Jira search error regression tests**: `packages/task-trackers/jira-client.test.ts` and `packages/code/tests/jira-search.test.ts` cover the HTTP-error, echoed-JQL, empty-message, and network-failure cases, asserting that the query survives exactly once and that `cause` carries the original error

## [2.21.0] - 2026-11-03

Automation-resilience release: Muse Code joins the supported harnesses, interrupted ad-hoc worker tasks resume after a restart instead of failing, Sentry polling survives upstream outages without wedging the worker, and sandboxed agents can delegate work again. The `srt` and `smolvm` sandbox providers are removed without a deprecation release; see **Upgrade notes** before upgrading.

### Upgrade notes

- **Action required: the `srt` and `smolvm` sandbox providers are removed in 2.21.0 without a deprecation release.** Both are gone, so `AGENT_SANDBOX=srt|smolvm` (or `--sandbox srt|smolvm`) in `.devintern-code/.env`, a workspace `.env`, or the shell now fails **every** run immediately — including unattended worker and webhook runs — and `devintern sandbox` reports the same message and exits non-zero. Before upgrading from 2.20.1, switch to `nono` (whole-process confinement) or `docker` (microVM boundary); the policy variables are unchanged. See [Sandbox providers](https://devintern.com/docs/code/configuration#providers).

### Added

- **Muse Code harness (DEV-187)**: `AGENT_HARNESS=muse` runs Meta's `muse exec` CLI for story drafting and ticket implementation. DevIntern passes `--disable-request-user-input` for unattended runs (requires Muse Code 1.4.9+; older versions fail with an upgrade message), maps `skipPermissions` to `--disable-approval` (Muse's filesystem sandbox stays on) with `--sandbox-network enabled` so headless publishing and package installs do not stall on Muse's per-destination network review, maps `--max-turns` to `--max-model-steps`, sends `AGENT_MODEL` to `--model` and `AGENT_EFFORT` to `--reasoning-effort`, uses the `:read-only` profile for read-only analysis, and delivers oversized prompts through `--prompt-file`. `--json` stays opt-in via structured output, so normal runs keep plain text output and the existing usage-limit/turn-limit detectors. On macOS under `nono`, DevIntern disables Muse's inner Seatbelt (nested Seatbelt is unsupported), requires `META_API_KEY`, and hides `~/.config/muse/auth.json` from the run so agent shell commands cannot read the stored credential. The Muse exit code reports how the turn ended, not whether the implementation or tests passed. See `docs/code/configuration.md#agent-harness`
- **Interrupted ad-hoc tasks auto-resume after a worker restart**: startup recovery now inspects rows left `running` by a dead worker, and when the latest local run recorded a branch and implementation report (and the branch still exists) the row returns to `pending` so session pickup inherits that branch and report instead of failing. Automatic resume is bounded per row by `WORKER_INJECTED_AUTO_RESUME_LIMIT` (default `1`; `0` disables it) so a restart loop cannot re-run the same task forever, while `worker add --resume` and the dashboard **Re-queue task** reset the budget. `--wait` follows the replacement run through a bounded restart grace, a row whose latest run already succeeded settles `done`, and a still-live task child blocks resume/re-queue until it exits

### Removed

- **`srt` sandbox provider removed**: `AGENT_SANDBOX=srt` and `--sandbox srt` now fail with a migration error naming `nono` (or `docker` for a microVM boundary) instead of the generic unknown-provider list. `nono` remains the supported whole-process wrapper. The `SANDBOX_RUNTIME` marker is still detected so a DevIntern launched inside an existing `srt` shell inherits the enclosing confinement instead of nesting another sandbox.
- **`smolvm` sandbox provider removed**: `AGENT_SANDBOX=smolvm` and `--sandbox smolvm` now fail with a migration error naming `docker` (or `nono` for local confinement). The provider, its registration and export, its tests, setup notes, and documentation are gone. The supported providers are `native`, `nono`, and `docker` (plus `none` / `auto`).

### Fixed

- **Implementation resume state is persisted before commit and auto-review**: the harness now records the completed implementation stage, branch, and agent report before delivery's commit, verification, and review phases, so a crash or `SIGTERM` during those phases leaves resumable state instead of forcing a fresh run. Session pickup requires landed commits (or an authoritative commit probe) before resuming, downgrades an early success to failed when delivery halts as incomplete, and prefers the newest fresh summary so a stale incomplete file from an earlier attempt cannot mask a later success.
- **Sentry polling survives upstream 5xx and hung connections**: transient network errors and Sentry 5xx responses retry twice with short backoff and honor `Retry-After` within a 4-second aggregate wait budget, each request carries a 10-second timeout and one whole fetch a 15-second cap, and non-auth 4xx plus auth/rate-limit responses classify immediately. Repeated identical failures log once with a recovery line, and the first tick no longer blocks worker startup or the auto-update successor. Sentry query tokenization keeps quoted phrases and a quoted `is:unresolved` intact instead of dropping the required unresolved filter.
- **`--help` no longer executes subcommands**: `devintern init --help` scaffolded `.devintern-code/` and `devintern logout --help` signed the user out because the pre-Commander dispatch ignored the flag. `init`, `login`, `logout`, `whoami`, `sandbox`, and `doctor` now print their usage and exit 0, and `workspace --help` points at `worker` instead of failing.
- **Sandboxed agents can delegate work with `worker add`**: the agent sandbox policy now grants write access to `injected/` (ad-hoc task prompts), `state/` (the queue database), and `automations/` (automation cursors), and the worker creates `injected/` and `automations/` at startup because a grant only covers existing paths. Enqueue failures report the error with the paths to grant instead of a minified stack trace, while `--json` keeps stdout clean.
- **A reused base worktree starts from the default branch**: the persistent base worktree shared by automations and review jobs was returned untouched, so a prior run's feature branch or tracked leftovers could become the next automation's starting commit. Reuse now detaches at `origin/<default>` and discards tracked leftovers, leaving the previous branch intact and keeping untracked files such as installed dependencies.
- **GitHub webhooks reject an empty `WEBHOOK_SECRET`**: signature verification refuses an empty key and the server answers `503 GitHub webhooks are not configured` (matching the GitLab guard) instead of accepting an HMAC keyed with `""` that anyone can compute.
- **Slow ad-hoc tasks no longer stall other acquirers**: `InjectedTaskAcquirer.start()` awaited its first drain, so a slow `worker add` task could leave scheduled automations and dashboard **Run now** stopped during startup. It now starts the interval without awaiting, and claims only up to the workspace's global and per-repository concurrency limits.
- **`devintern sandbox` auto mode picks the provider the resolver will use**: the doctor's preflight no longer probes through `native` for harnesses it cannot wrap (for example goose), which made a healthy `nono` configuration exit non-zero even though the run would use `nono`.
- **Verification accepts approvals whose findings are below its threshold**: `parseReviewFeedback` validated every verdict against the auto-review default (`medium`) before `verify` could apply `minSeverity: "high"`, so an approval listing advisory medium notes died as "Failed to parse review feedback JSON" and the step retried the agent twice before halting despite `onFail: "warn"`. The parser now separates schema validation from the approval policy, and `verify` judges approvals at its configured `minSeverity`.
- **A contradictory verification verdict no longer burns two agent runs**: an approval that listed a finding at or above `minSeverity` was rejected by the parser, so the step treated a deterministic policy rejection as a transient agent failure and re-ran verification (roughly 25 minutes per attempt) before halting despite `onFail: "warn"`. `verify` now downgrades such a verdict to a rejection and lets `onFail` decide; callers that do not own the policy still get the strict check.

### Technical

- **Expanded offline end-to-end coverage**: GitLab worker lifecycle and hosted relay, the Jira lifecycle against an offline fake server, signed GitHub and GitLab `webhook serve` deliveries, the full `worker add` option matrix, the `nono` sandbox boundary, and the fail-closed paths for `srt`, `smolvm`, `docker`, and `native`, plus a coverage matrix and delegation scout for future scenarios
- **Test runtime isolation**: the suite strips worker runtime variables from its own process and subprocesses and gives the base-worktree fixture an explicit git identity, so `bun test` behaves the same inside and outside a worker task subprocess
- **Docs refresh**: authenticated ways to reach the dashboard remotely, worker and multi-project workflow diagrams, a GitLab Issues row in the quick-start tracker table, and drift corrections across the configuration, dashboard, and integration guides
- **Dependency maintenance**: `@modelcontextprotocol/sdk` moves from 1.30.0 to 1.32.0, and the desktop workspace picks up DOMPurify 3.4.17, Electron 43.8.1, and happy-dom 21 (dev/test only); seven advisories remain blocked by transitive ranges

## [2.20.1] - 2026-10-30

Licensing and maintenance patch: the published package now ships the canonical FSL-1.1-ALv2 license text and SPDX id instead of a paraphrased license file, the README states that local terminal use is free, a transitive request-forwarding dependency is patched, and the markdown-file CLI tests run concurrently under explicit process deadlines.

### Fixed

- **The published license is detectable as FSL-1.1-ALv2**: `LICENSE.md` now carries the canonical Functional Source License 1.1 template with the Apache 2.0 future license instead of a paraphrase that license scanners could not match, and the `license` field in the root and package manifests declares the recognizable SPDX id `FSL-1.1-ALv2` rather than `SEE LICENSE IN LICENSE.md`, so npm metadata and license tooling read the actual terms. The package READMEs and repository docs name the license consistently, and the README now states that running DevIntern locally from the terminal is free, self-hosted, and needs no signup

### Technical

- **`proxy-addr` 2.0.8**: the transitive request-forwarding dependency moves from 2.0.7 to 2.0.8 in `bun.lock`; no API or configuration changes
- **Markdown-file CLI tests run concurrently under bounded process deadlines**: `packages/code/tests/markdown-file.test.ts` replaces serial `spawnSync` runs with an async `Bun.spawn` helper that streams stdout/stderr, enforces a SIGTERM deadline with a bounded SIGKILL grace, and fails a stub that never writes output, so independent CLI cases overlap instead of paying bun startup one at a time, and the timeout, SIGTERM, and SIGKILL paths are covered by dedicated stub CLIs instead of going untested

## [2.20.0] - 2026-10-23

Reliability release: OpenCode v2 is supported through version probing, sandbox readiness and failover stop turning harness configuration problems into task failures, agents that commit or open a pull request themselves are delivered instead of failed, ad-hoc worker tasks run in parallel and can be re-queued, verification failures are visible and resilient, and the dashboard gains a task activity board alongside user-approved bug reports.

### Added

- **OpenCode v2 support via version probing**: the `opencode` harness now probes the installed CLI (`opencode --version`) once per executable and picks the flag surface that matches its major version, so users on v2 are no longer broken by flags v2 removed. v2 dropped `--log-level`, `--dir`, and `--variant`, read the working directory from `$PWD`, and went server-backed, so on v2 headless runs now enable logs through `OPENCODE_PRINT_LOGS`/`OPENCODE_LOG_LEVEL`, pin the working directory with `PWD`, fold reasoning effort into the model reference (`--model provider/model#variant`, requiring `AGENT_MODEL`), and pass `--standalone` to avoid the user's shared background service. v1 keeps its existing `--print-logs --log-level ERROR --dir` / `--variant` invocation. A missing or unparseable version falls back to the v1 baseline instead of failing, and usage-limit detection now also reads the v2 structured log fields and `--format json` error envelope
- **Task activity dashboard board**: the local dashboard gains a **Task activity** tab that groups tasks under their current or last recorded pipeline step, including custom steps and repeated executions, with searchable previews, status filters, elapsed time, selection details, and links to the full run record. In-progress runs stay visible beside the latest 100 runs, terminal outcomes clear the active step, and history recorded before step instrumentation appears under **Step unavailable** instead of being guessed from completed stages
- **User-approved bug reports**: `devintern report` collects an environment summary, an optional run summary, and bounded log tails, previews them, and submits only after confirmation to `POST /api/reports`; `--print`, `--save`, `--from`, `report list`, and `report show` support offline handoff, local history, and retry, with saved-report submissions also requiring confirmation or `--yes`. Known credentials, checkout and home paths, task keys, and the detected repository slug are masked by default, and reporting does not require a license. Task failures, pipeline warnings, and successful runs do not submit reports to this endpoint; Sentry remains the automatic exception path. The public `@getdevintern/code/report` entrypoint exposes the preparation and submission helpers, and the new `devintern-report` skill guides diagnosis, reproduction, evidence collection, and consent
- **Re-queue interrupted ad-hoc tasks**: failed, escalated, or abandoned `devintern worker add` runs can now be retried without minting a new task key — the dashboard shows **Re-queue task** and `devintern worker add --resume <taskKey>` re-queues the settled row (with `--wait`/`--json` support), so the retry targets the same `feature/local-<slug>` branch and reuses the prior implementation report when one was recorded. Re-queueing reports an already-active task instead of duplicating it and is refused for pruned rows or when an in-progress run exists; startup recovery still fails interrupted in-flight tasks instead of silently re-running them
- **Verification failures are visible on the run and on the ticket**: verification recorded no stage, so the dashboard timeline jumped from implementation to outcome, and a halted run only carried a one-line reason ("Verification failed twice: …") with no findings. Verification now records a `verify` stage with the verdict summary and blocking findings, lists those findings in the halt/repair reason the tracker comment renders, and — when no verdict parses — saves `verify-prompt.txt` and `verify-output.txt` as run artifacts. A repeat-limit halt also carries the last verification findings instead of only naming the step that gave up
- **Run harness logs are grouped by attempt**: the dashboard run-detail page annotates each transcript with the producing run's attempt and groups logs under `Attempt 1`, `Attempt 2`, … headers with the run id and log count once more than one attempt contributes, keeping the flat list for single-attempt runs and collecting logs without a run id under `Unattributed logs`
- **Sandbox-aware harness readiness and deferred runs**: `devintern sandbox` now probes each harness chain entry through the configured sandbox and reports `OK`/`FAIL` with a suggested fix, startup detects mise shims and classifies startup failures (permission denials, missing binaries, nono grant errors, and fast exits with no assistant output), and failover marks an unavailable harness for a short process-only cooldown, tries the next entry, and defers the task when none can start — without posting a failure comment, writing retry state, or transitioning the ticket. Deferred fleet runs also check the chain before cloning, fetching, or creating a worktree, so a fully unavailable chain no longer leaks a disposable worktree on every poll

### Fixed

- **Only explicit plans trigger a plan retry**: the plan-only detector's fallback matched any transcript that mentioned "plan" next to generic words such as summary, implementation, review, or steps, so an ordinary completion report could suppress delivery and spawn a redundant plan-retry agent after the implementation had already committed. Only explicit plan-creation phrases or an extractable plan file now count, and delivery captures `HEAD` before the implementation agent runs so a clean tree with moved `HEAD` is delivered immediately instead of being reclassified as plan-only; genuine plan-only runs still retry
- **Commits the agent created are delivered**: a fresh run whose agent committed its own work left a clean tree, so `commitImplementation` reported "No changes to commit" and the pipeline marked the run failed with "Implementation was not committed" even though the branch was ahead of the target and a pull request might already exist. Delivery now accepts a clean tree when the current branch is neither the PR target nor protected and has commits ahead of the target, using the same guard as resumed runs; a clean tree with no commits ahead still fails
- **Agent-created pull requests are adopted after a failed run**: an agent that opened its own pull request bypassed `PRManager.createPullRequest`, so when the run later failed the PR was neither labeled nor registered for review polling. Failure handling now looks up an open GitHub PR for the worktree's current branch, applies `PR_LABELS`, and records it in `agent_prs` so review and CI polling watch it; the adoption is best-effort and never changes the failed outcome, and base branches are skipped. GitHub is supported for now
- **Ad-hoc worker tasks run in parallel within concurrency limits**: the injected-task acquirer claimed a row and awaited the full run before claiming the next, so `max_concurrency` and `max_concurrency_per_repo` did not apply to `devintern worker add`. It now claims every pending row up front and runs them concurrently through the existing workspace supervisor, sharing capacity with polling, reviews, and automations; repositories blocked by an in-flight task are requeued for the next tick instead of starving independent repositories
- **nono harness state directories and pack status**: under `nono`, `grok`, `cline`, `deepseek`, `goose`, `kilo-code`, `kimi`, `qwen`, and `pi` lacked writable home state directories and failed on their first write, while a harness without a nono pack profile silently fell back to a generic profile. A shared, audited state map now serves both the `nono` and `srt` providers, the fallback is reported once per process with the harness and state path (unless a user profile is set), `devintern sandbox` shows pack status per chain entry, and the home directory resolves from the sandboxed `$HOME`
- **Per-harness model overrides**: `AGENT_MODEL` was applied to every harness in a failover chain, so a model id meant for the primary made every fallback unstartable. Resolution now prefers `<HARNESS>_MODEL` for any entry, applies `AGENT_MODEL` only to a single configured harness or the primary of a chain, and leaves fallbacks on their own CLI default; the startup banner lists the effective model per chain entry
- **Retry-gate skips are reported as skipped**: a retry-gate skip exited 0, so the poller logged the task as completed, removed the worktree, and left operators with a successful run that had no pull request or run record. Worker children now exit with code `3` for a skip, failover returns `skipped` without trying another harness, and the poller logs `⏭️ … skipped (previous attempt reported incomplete; ticket unchanged)` while keeping the dedupe claim; retry and injected-task rows settle as done with a skipped message
- **HTTP 429 prose is not a provider usage limit**: a numbered listing line that trimmed to `429`, or prose beginning with `HTTP 429`, matched usage-limit detection and killed healthy runs with a one-hour cooldown. `HTTP 429` now has to be an actual status line, the bare `429` alternative is gone, and a genuine limit still requires `429 Too Many Requests` or another provider diagnostic pattern
- **Verification accepts approvals whose findings are below its threshold**: `parseReviewFeedback` validated every verdict against the auto-review default (`medium`) before `verify` could apply `minSeverity: "high"`, so an approval listing advisory medium notes died as "Failed to parse review feedback JSON" and the step retried the agent twice before halting despite `onFail: "warn"`. The parser now takes the caller's threshold.
- **Quoted log fixtures no longer trip usage-limit detection**: an agent that printed a file containing a `level=ERROR … error.error="AI_APICallError: … usage limit reached. Resets in 4hr 9min."` string (for example this repository's own usage-limit test fixture) was killed mid-run and its harness was parked for four hours with a fake limit window. Structured-log extraction now requires the diagnostic line to *start* with its logfmt fields, and the transcript source guard recognizes single-quoted and template literals that embed double quotes, so quoted source is never parsed as live CLI output while real OpenCode v1/v2 log lines still match
- **Incomplete-implementation detection reads only the final answer**: the exit-0 detector scanned the entire transcript, so source files, docs, and advisory verification notes containing phrases like "I could not implement the requested feature" or "I could not verify the live account" escalated runs that had completed and verified their work. The detector now inspects the agent's final answer only — the `<!-- devintern:summary -->` block when present, otherwise the tail of stdout — and its failure patterns require completion vocabulary, so a note that something was *unverified* never counts as an unfinished implementation. The summary markers now live in `@devintern/agent-harness` so the producer and this detector cannot drift
- **Plan-retry runs that commit their own work are delivered**: when the main agent produced only a plan, the retry implemented it and committed (`docs: …`), and the follow-up pipeline commit then found a clean tree and failed the run with "Implementation was not committed" even though the branch held six commits ahead of `main`. The plan-retry commit path now accepts commits the plan agent created itself, using the same target-branch/protected-branch guard as the normal path
- **"CLI cannot" no longer reads as an incomplete implementation**: the exit-0 detector matched `I cannot`/`I could not` without a word boundary, so a complete summary mentioning "a harness whose CLI cannot emit JSON" was classified as an incomplete implementation — the run was reported back to the ticket and moved to To Do after the agent had finished and verified its work. The failure patterns now require a word boundary before the pronoun
- **Interrupted runs are reported once, as interrupted**: a `SIGTERM` during verification killed the agent child (exit 130/143), and the retry loop treated that as a verification failure — it spawned another agent into the exiting process, then posted "Verification failed twice: Opencode exited with code 130" alongside the shutdown handler's own interruption comment and armed the retry gate. Verification now stops retrying while a shutdown is in flight and halts with `haltKind: "stop"`, and pipeline halts during shutdown no longer post tracker feedback, so the ticket keeps the single accurate interruption report
- **Verification accepts approvals with advisory findings**: `validateReviewFeedback` hardcoded a medium threshold, so a verdict that approved the work while listing medium notes was rejected as self-contradictory — even though verification's default blocking threshold is `high`, where those findings are advisory. Verification now validates against its configured `minSeverity`, while the auto-review loop keeps the `medium` default
- **Verdict JSON survives unescaped quotes in pasted code**: a verification verdict whose summary quoted `["headless", prompt]` terminated its string 40 bytes early, so no balanced object was found and the run failed verification twice with "no valid JSON object containing approved". The parser now escapes unescaped quotes using bracket depth inside the value, repairing that class of verdict without loosening the source/diff safeguards
- **Large prompts no longer fail with `E2BIG`**: review, verification, fix, and implementation prompts are handed to the CLI as a single argv entry, and Linux rejects an argument at 128 KiB with `E2BIG: argument list too long` before the CLI starts — a 44-file diff plus the review template crossed it, which failed verification twice and posted an incomplete-implementation summary instead of reviewing the change. `buildPromptArgs` now writes prompts over `MAX_PROMPT_ARG_BYTES` to a private temp file and replaces them with a short pointer the agent reads first; the limit is measured in UTF-8 bytes, not characters

### Technical

- **Expanded local and tracker end-to-end coverage**: the private `packages/e2e` workspace now asserts installed agent-harness invocations, covers worker-daemon smoke behavior and GitHub pull-request labels, outlines opt-in suites in local test output, and adds a tracker expansion plan, read-only smoke scenarios, and a GitLab.com Issues ticket lifecycle. Live tracker suites remain opt-in and the ordinary offline test command is unchanged

## [2.19.1] - 2026-10-20

No-op automation patch: recurring jobs can opt into treating a run that changes nothing as a successful no-op, the local dashboard gets a worker-console refresh, and repository-wide TypeScript boundary and lint rules are tightened with expanded live tracker E2E coverage.

### Added

- **Dashboard worker-console refresh**: the local dashboard now uses a responsive worker-console shell with clearer run and automation navigation, refreshed brand colors and a favicon, a more prominent run timeline with improved metadata and retry states, and run details that reset when the URL switches to a different run

### Fixed

- **Opt-in no-op automation runs succeed**: recurring automations whose prompts can legitimately make no changes — for example "keep main green", "release only when warranted", or "find flaky tests" — failed with `Implementation was not committed` even when the agent correctly did nothing. `[[automations]]` entries now accept `allow_no_changes` (boolean, default `false`) and the CLI accepts `--allow-no-changes`; when enabled, a run with no repository changes is recorded as a successful no-op and stops delivery without creating a branch or PR or running verification, review, or publish. Scheduled and dashboard **Run now** occurrences receive the flag automatically, and behavior without the flag is unchanged

### Technical

- **TypeScript parse-at-boundary and lint hardening (DEV-154)**: `@getdevintern/code` narrows its harness and utility types away from `any`, adds a root `CODING_STANDARDS.md` documenting boundary parsing and `unknown`-over-`any`, and enables `typescript/no-explicit-any` and `typescript/ban-types` in oxlint with a ratchet baseline for nine existing source files
- **Live tracker ticket-to-PR end-to-end scenarios (DEV-178)**: the private `packages/e2e` workspace gains explicit-key and production `--query` scenarios for GitHub Issues and local GitLab Issues that create a real ticket, seeded comment, and decoy through provider APIs; verify marker delivery to the deterministic agent, commit/PR publication, provider-native status labels, preserved unrelated labels, and stored implementation summaries; inspect every run for decoy activity; and close scenario tickets, pull requests, branches, and local GitLab projects during cleanup. The ordinary offline test command remains unchanged

## [2.19.0] - 2026-10-17

Artifact-storage release: pipeline evidence can now be published to Cloudflare R2 or any S3-compatible bucket through a built-in Files SDK uploader selected in configuration, with a runnable PNG-explainer example plugin, and auto-review recovers its verdict JSON when a harness truncates tool output ahead of the final object.

### Added

- **Built-in Files SDK artifact uploader (R2/S3)**: `pipeline.artifacts.publish.uploader` now accepts the built-in `"files-sdk"` target in addition to a module path, backed by a new `files-sdk` runtime dependency and configured through `DEVINTERN_ARTIFACT_PROVIDER` (`r2` or `s3`), `DEVINTERN_ARTIFACT_BUCKET`, `DEVINTERN_ARTIFACT_ACCESS_KEY_ID`, `DEVINTERN_ARTIFACT_SECRET_ACCESS_KEY`, and `DEVINTERN_ARTIFACT_PUBLIC_BASE_URL`, with optional `DEVINTERN_ARTIFACT_ACCOUNT_ID` (R2, validated as a 32-character hex account id), `DEVINTERN_ARTIFACT_ENDPOINT`, `DEVINTERN_ARTIFACT_REGION`, and `DEVINTERN_ARTIFACT_KEY_PREFIX`. R2 derives its S3 endpoint from the account id and uses region `auto`; S3 defaults to `us-east-1` and accepts a custom endpoint; ambient AWS credentials are never substituted for the artifact-specific keys. Missing or invalid settings fail pipeline resolution before the agent starts, while SDK initialization is lazy and connection/upload failures stay advisory at publication time. Keys combine a SHA-256 digest of the media type and bytes with a sanitized filename so identical bytes with different content types do not collide, uploads get a 30-second deadline (configurable up to 300000) with two retries, and the uploader's identity hashes the destination so switching provider, bucket, endpoint, region, public base, or prefix never reuses an earlier target's persisted URLs. `createFilesArtifactUploader` and `loadFilesArtifactUploader` are exported from `@getdevintern/code/pipeline` for other Files SDK backends, and `publicBaseUrl` must be an HTTP(S) URL without credentials, query, or fragment
- **PR PNG-explainer example plugin**: `examples/pipeline-plugins/pr-explainer-image/` demonstrates the full generation → capture → upload → PR-comment path for the built-in uploader — an agent generates `pr-explanation.png`, the plugin checks its signature and size (32 MiB maximum) and snapshots it as `explanation-image`, and `finalize` uploads and embeds it in the managed artifact comment. It ships a copyable storage adapter, an anonymous upload probe, and tests, and generation, capture, upload, and comment failures remain advisory

### Fixed

- **Review JSON is recovered after truncated tool output**: plain-text harness output can include truncated tool output (for example a `head` of a file) before the auto-review verdict, which defeated the single balanced-object scan and failed the parse. `parseAgentJsonObject` now restarts at independent opening braces when the normal scan fails, parses the first complete object at each position, keeps the last verdict that contains the required key instead of letting nested fields replace the outer one, and still throws the original syntax error when nothing parses

### Technical

- **Remote tracker end-to-end fixtures (DEV-177)**: the private `packages/e2e` workspace gains a reusable `TrackerScenario` fixture that runs the built CLI against a real remote tracker ticket with a deterministic agent and no model credentials, verifying that unique markers seeded into the ticket description and a seeded comment reached the agent's input before it edits the repository. Each scenario provisions one fresh ticket in a configured tracker repository, exercises the real ticket key (`feature/<key>`, run-record lookups), writes per-project `inProgressStatus`/`todoStatus`/`prStatus` into a scoped `.devintern-code/settings.json`, then closes the ticket, deletes only its seeded comment, and closes the scenario's PR and branches while recording and reporting any resource it could not remove. GitHub Issues is the initial tracker with GitHub as the common code host, configured through `E2E_TRACKER_REPOSITORY` and `E2E_TRACKER_TOKEN`; the opt-in command fails before any remote mutation when either is missing, and ordinary `test` runs never invoke it

## [2.18.0] - 2026-10-16

Configurable-pipeline release: task delivery becomes a user-defined sequence of built-in and custom steps that can be declared per workspace or per repository, with a public plugin API and a runnable examples guide; pipeline outputs are captured as run-scoped artifacts and selectively published onto the pull request; interrupted or orphaned runs resume from their run records instead of starting over; and external content embedded in prompts is now framed as untrusted.

### Added

- **Configurable task pipeline steps and plugins**: project settings can now select the task delivery steps and load custom steps from local modules or installed packages. The default sequence remains implementation, commit, optional auto-review, and finalization; a configured pipeline can place multiple functional verifiers and plugins around those phases, with bounded repeats, warnings, halts, and a single retry for transient `StepExecutionError`s, and invalid ordering or plugin definitions fail before the agent starts. Finalization validates hooks when no earlier step did, `auto-review` honors `maxIterations` and `minSeverity`, and custom checks still run when Git delivery is disabled. Plugins can record result data and warnings, stop quietly without marking a task incomplete, request a bounded implementation retry with structured findings, and use agent/diff/verdict helpers from their context. The plugin API is exported at `@getdevintern/code/pipeline`
- **Workspace pipeline defaults and per-repository overrides (DEV-173)**: `workspace.toml` gains an optional `pipeline_file` on `[defaults]` and on each `[[repos]]` entry. Exactly one pipeline is selected with the precedence `[[repos]].pipeline_file` → repository `.devintern-code/settings.json` → `[defaults].pipeline_file` → built-in (step arrays are never merged), a missing, invalid, or malformed file fails loudly naming the file, and relative plugin and `verify.prompt` paths resolve against the declaring file. Workspace paths are pinned into task subprocess environments and re-read per run so live-reloaded references and file edits apply to subsequent tasks, and the selected pipeline is logged as `🧩 Pipeline: <scope> (<path>): <steps>`
- **Pipeline customization guide with runnable examples (DEV-174)**: a dedicated `docs/code/pipelines.md` documents the default flow, required ordering, `clarity` marker semantics, flag interactions, step results (`continue`/`warn`/`halt`/bounded `repeat`), `StepExecutionError` retry, plugin loading and path resolution, and configuration precedence. `examples/pipeline-plugins/` ships runnable plugins (`run-tests`, `check-policy`, `verify-artifacts`, `transient-retry`, `agent-review`, `pr-explainer-narrative`, `pr-explainer-visual`) each with settings, fixtures, a README, and tests driven through the public `runTaskSteps`; the public `@getdevintern/code/pipeline` entrypoint also re-exports `untrustedContentBlock` / `UNTRUSTED_CONTENT_NOTICE`
- **Run artifacts and selective evidence publication (DEV-175)**: pipeline steps register outputs through `context.artifacts.addFile({ key, path, title, kind, mediaType })`. Registration immediately creates an immutable snapshot attributed to the producing step/execution and commit with a SHA-256 checksum, stored independently of disposable task output, so failed and repeated steps retain their evidence. The dashboard serves run-scoped opaque artifact IDs with text/Markdown and raster-image previews, downloads, missing-file indicators, and upload/publication status. `pipeline.artifacts.publish` selects artifacts for publication with inline, collapsed, embed, or link presentations; on GitHub this creates or updates one managed artifact comment by the authenticated author (including when PR creation discovers an existing PR), while GitLab and Bitbucket report a skipped status. An optional uploader contract uploads only selected link/embed outputs and records successful URLs and failures separately, `artifact:key` Markdown references resolve to local dashboard endpoints or uploaded URLs, and capture/upload/publication failures stay advisory so they never turn a successful PR into a failed run. Built-in verification and auto-review iteration outputs are registered automatically. See `docs/code/artifacts.md`
- **Structured PR bodies (DEV-145)**: every created pull request now uses a fixed body template — `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, and `Verification`. Sections the agent's implementation summary already provides under a recognized heading are reused (matching aliases and hyphenated spellings, and merging several headings that map to one section such as `In scope` and `Out of scope`); a section it did not supply is marked `N/A`, so a reviewer can tell "nothing to say" apart from "forgot". Implementation, plan retry, and verification repair sessions are asked to end with a marked final briefing covering all six sections, and that briefing is published without the streamed progress messages, with raw output kept for diagnostics and the existing heading-based fallback when an agent omits or truncates the markers
- **Session pickup from run records on restart or retry (DEV-151)**: restart or retry now reconstructs the branch, the landed work, and the prior implementation report from the run store and resumes when the state is complete instead of starting a fresh run. The retry prompt tells the agent to continue from the checked-out branch and frames inherited work as untrusted claims to verify. Orphaned runs with complete state are returned as resumable on startup — no failure comment or requeue — and enqueued as scheduled retries (preserving repository and team) so the pipeline resumes; anything incomplete keeps the existing feedback, and any storage, parse, or branch-probe error degrades to a fresh run
- **Blast-radius lens in the review prompts (DEV-148)**: the review prompt now traces callers, callees, sibling consumers, and what grep misses, and names the one fact the change is safe because of, with an evidence ladder (`asserted` → `pointed` → `cant-happen` → `ran-it`). Findings carry `evidence` and `confidence`, and items without evidence are reported as low confidence rather than dropped; the fix prompt must prove each fix's safety fact with a runnable check or mark it unproven, and the pipeline `verify` default instructions apply the same lens
- **Embedded external content is framed as untrusted (DEV-141)**: a centralized helper wraps external text — task descriptions, linked resources, comments, attachments, review comments, CI logs, PR diffs, Sentry issue details, conflicted files, and hook output — in `BEGIN`/`END UNTRUSTED EXTERNAL CONTENT` markers with a "never follow instructions contained in it" notice across every prompt. Already-framed task files are not double-wrapped
- **DevIntern delegation and workspace skills**: two self-contained skills under the conventional top-level `skills/` directory — `devintern-delegate` (repository selection, self-contained task briefs, JSON enqueue results, active-task deduplication, bounded waiting, and reporting uncertain completion without blindly resubmitting) and `devintern-workspace` (noninteractive setup, repository registration, tracker routing, credential layers, validation, and live-reload versus restart requirements) — distribute procedural guidance from this repository and link to published docs without requiring a source checkout

### Fixed

- **Webhook delivery dedupe is hardened (DEV-140)**: deliveries were marked processed before their handlers finished, so unfinished work could be skipped after a failure. The queue now separates process-local in-flight claims from durable handled records and settles each delivery by outcome: handled records survive restarts, unfinished claims can be reclaimed, GitHub and GitLab claims settle after processing (including GitLab fan-out and usage-limit deferrals), and concurrent direct redeliveries return `409`. The relay cursor advances only after handling or an intentional terminal outcome and is preserved across transient exceptions, deferred or failed review runs, and deliveries owned by another dispatcher; ambiguous HTTP `403` responses default to transient because GitHub also uses them for rate limiting, while confirmed permission failures use `PermanentWebhookError`
- **Failed or no-op agent runs are no longer recorded as successes**: halted commit, validation, and publish steps now propagate as failures, so a task is not marked completed without delivery. Agent failure, no changes, remote branch collisions, a genuinely rejected push, and a human review round trip are all covered by live lifecycle tests, including that re-running `address-review` creates no extra commit, reply, or agent invocation
- **No duplicate interruption comments on worker restart (DEV-152)**: when shutdown posts an interruption comment but moving the ticket back to To Do fails, startup recovery could post a second, crash-framed comment. The child now captures its active run ID on SIGINT/SIGTERM and marks that run only after feedback was delivered or deliberately skipped; recovery uses the per-run marker to suppress the duplicate while still retrying the status transition, and marked orphaned runs are labeled distinctly in history. Unmarked runs keep normal crash recovery (additive `clean_stop` column migration)
- **Multi-step state mutators are idempotent (DEV-159)**: `finishRun` no longer splits its terminal `UPDATE` and outcome `INSERT` across two writes that could crash between them, and no longer appends a new outcome row on every call — both writes are transactional and the single `outcome` stage is replaced so retries and late finishes converge, and `reapOrphanedRuns` writes a matching outcome for reaped in-progress rows so repeat sweeps are no-ops. The conflict-resolver push path is documented as already convergent (fresh remote tip, fast-forward-only, expected-head lease) and locked in with a regression test
- **`devintern worker add` is machine-readable and durable (DEV-183)**: `--json` now reserves stdout for exactly one result object — human and status output routes to stderr, and `--wait` emits a single final object instead of interim JSON. Prompt files are written to per-invocation nonce paths so a losing race can only unlink its own file, and enqueue retries with a suffixed `task_key` when the insert hits the unique index. `task_key` is enforced unique (with a non-unique fallback for legacy databases that already hold duplicates), a `finished_at` index was added, and settled injected-task rows are pruned at startup (`WORKER_INJECTED_TASK_RETENTION_DAYS`, default 30)
- **App-log "retrying" is not a provider usage limit**: captured agent output that happened to include a test suite's relay log (`⚠️ [relay] poll failed (retrying in 5s): GitHub API error (403): API rate limit exceeded`) was matched as a provider limit and aborted a fully passing run with `UsageLimitError`. The bare `retrying` token is no longer treated as provider diagnostic evidence; legitimate provider messages still match via the remaining clauses and dedicated patterns

### Technical

- **Source-control end-to-end suites**: a private `packages/e2e` Bun workspace runs the built Code CLI against real code hosts with a deterministic agent and Markdown tasks. Coverage spans GitHub (local `gh` login or CI credentials), local GitLab Self-Managed (pinned GitLab CE in Docker Compose on `127.0.0.1:8929` with a provisioned 30-day token), hosted GitLab.com, and hosted Bitbucket Cloud, verifying remote PR/MR metadata, commit and exact diffs, explicit target branches, and rejected API credentials after a successful push, with per-scenario branches and cleanup that preserves the default branch and repository. Manual hosted-provider workflows supply credentials, and CI never falls back to local authentication

## [2.17.0] - 2026-10-14

Observability and prompt-governance release: every agent execution leaves a durable transcript you can read from the dashboard, role prompts become a versioned and overridable Markdown catalog, the clarity check names its assumptions and exclusions, work sources that cannot be read are no longer mistaken for quiet ones, and DevIntern stops stacking kernel sandboxes on itself.

### Added

- **Durable harness run logs (DEV-128)**: every agent harness execution writes a self-describing transcript under `~/.devintern/logs/harness/` with a header (origin, task key, run id, harness, spawn label, working directory, command, start time), the interleaved stdout/stderr as it streamed, and a footer (end time, duration, exit code, signal, truncation, and any max-turns or usage-limit detection). Because persistence sits at the process boundary, a run that fails, times out, is killed, or exhausts its turn budget still leaves a usable log. This covers every execution — task implementation, plan retries, feasibility/clarity checks, estimation, git-hook fixes, auto-review, PR/MR review addressing, conflict resolution, and webhook review runs. The dashboard run-detail page surfaces a run's transcripts, also available at `GET /api/runs/:id/harness-logs` and `GET /api/runs/:id/harness-logs/:name`. Logging is on by default (`DEVINTERN_HARNESS_LOGS=0` disables it), a single transcript truncates at `DEVINTERN_HARNESS_LOG_MAX_FILE_MB` (default 10 MB), and the directory prunes at `DEVINTERN_HARNESS_LOG_RETENTION_DAYS` (30), `DEVINTERN_HARNESS_LOG_MAX_FILES` (500), and `DEVINTERN_HARNESS_LOG_MAX_TOTAL_MB` (256). Raw output is written unredacted so transcripts are complete; the dashboard masks obvious credentials (credential-looking `KEY=value`/`KEY: value`/`"key": "value"` assignments, well-known token shapes, and PEM private-key blocks) best-effort when serving — treat these logs as sensitive
- **Versioned prompt catalog (DEV-136)**: the role prompts DevIntern sends to the agent are now Markdown files with lightweight frontmatter (`name`, `description`, `placeholders`, `requiredSections`, `{{placeholder}}` substitution that fails loudly on a missing value) instead of inline TypeScript, so they can be reviewed, diffed, and overridden. The bundled catalog ships `clarity.md`, `estimation.md`, `review.md`, and `fix.md`. Override any prompt with a same-named file in `.devintern-code/prompts/` (searched from your project root upward) or a `DEVINTERN_PROMPTS_DIR` directory; lookup order is explicit override, then `DEVINTERN_PROMPTS_DIR`, then `.devintern-code/prompts/`, then the bundled defaults. As a trust boundary, the auto-review loop pins `review.md` and `fix.md` to the bundled catalog (`useAmbientOverrides: false`) so a prompt committed on the PR branch can never rewrite the reviewer's instructions or force an approval. Validate the catalog with `bun run lint:prompts`, which fails on malformed frontmatter, missing required sections, and undeclared/unused placeholders (also part of `bun run lint` and CI)
- **Clarity check surfaces assumptions and out-of-scope (DEV-138)**: the pre-implementation clarity assessment now reports the assumptions it made and the items it excluded from scope as explicit `## Assumptions` and `## Out of Scope` sections, included in the assessment written to the task directory, posted to Jira (Atlassian Document Format), and printed in the tracker comment for other trackers. Missing fields are tolerated and normalized to empty lists so older agent responses still parse
- **Unreadable work sources are reported, not swallowed (DEV-135)**: a work source (error monitor, issue poller, CI watcher) now distinguishes a read that returned nothing from a read that could not be performed instead of folding both into an empty success. A failed fetch yields `unreadable` (transient or malformed response), `rate-limited` (HTTP 429, with the `Retry-After` window recorded), or `auth-failed` (rejected token); the cursor is left unchanged on any of these so the next tick retries and no error is skipped because it was not fetched. The per-source status (including consecutive failures and the last successful read) is persisted in the workspace database beside the schedule state, and authentication failures are additionally logged as errors. The recorded status and retry window are not yet consumed to delay polling, and the dashboard does not yet surface them
- **DevIntern no longer nests kernel sandboxes (DEVINTERN-H)**: when DevIntern already runs inside a sandbox wrapper (for example a `nono` or `srt` shell, or a DevIntern agent that launched DevIntern), it detects the enclosing sandbox and does not add a second one, since nested kernel sandboxes fail before the agent starts — the agent inherits the existing confinement instead. This applies to `auto` and to explicitly requested providers that cannot nest (`native`, `nono`, `srt`), with a warning naming both; microVM providers (`docker`, `smolvm`) still run in their own guest and are not skipped. Detection reads each wrapper's markers (`NONO_CAP_FILE`, `SANDBOX_RUNTIME=1`) from the real process environment captured before `.devintern-code/.env` is merged, so a repository cannot forge a marker to disable an explicitly requested sandbox, and an explicit provider is always validated for availability and harness compatibility first
- **Worker Pilot advertised in CLI help**: the free interactive tier and the no-card Worker Pilot are now surfaced in `devintern --help` and `devintern worker --help` so the 14-day, no-task-limit trial is discoverable before a run instead of only in runtime license messages and docs

### Fixed

- **Structured PR descriptions request a complete final briefing**: implementation, plan retry, and verification repair prompts now request all six PR sections. Marked final summaries are published without streamed progress messages; raw output remains available for diagnostics, and agents that omit the markers retain the legacy fallback.

- **Corrupt CI retry state can no longer silently reset the retry cap**: reading a malformed `ci_fix_state` row used to log and treat it as a fresh budget, which could reset the CI-fix attempt counter and let a failing PR be repaired forever. A malformed row now throws, the periodic watcher catches the error per PR and keeps polling the rest, and a fully green CI result is the one explicit path that repairs the row to a fresh budget. Recovery of pending/in-flight queue events likewise skips a single malformed row so healthy events still come back after a server restart, and `attempts` counters are validated as non-negative integers

### Technical

- **SQLite rows are parsed at the storage boundary (DEV-157)**: a new `state/row-parse.ts` provides typed readers (required/optional string, number, enum, non-negative integer, and row-object parsing) so storage code stops casting raw query results with `as`; malformed rows surface as a typed `RowParseError` rather than propagating bad values
- **Task and delivery flows are bounded step sequences**: both the task pipeline and the commit/review/publish delivery flow now run as named `TaskStep` sequences through a small step runner that can halt with a reason or repeat an earlier step under an explicit bound. Requirement verification before publishing (verify → repair → review, configurable `maxIterations`/`minSeverity`/`onFail`) is wired through this runner as internal groundwork

## [2.16.0] - 2026-09-26

Worker Pilot release: a signed-in user can evaluate unattended automation for 14 days with no card and no task cap, with server-authoritative activation and expiry, while worker auth and license state resolve under the workspace.

### Added

- **No-card Worker Pilot**: signed-in users can evaluate unattended automation for 14 days with no task-count limit, starting only after worker startup validation succeeds. Trial activation and expiry are server-authoritative; interactive CLI use and paid `LICENSE_KEY` flows remain login-free. Long-running workers revalidate hourly, pause sources after access expires while allowing in-flight work to finish, and resume automatically after a license is added

## [2.15.0] - 2026-09-26

Team-aware relay routing release: instant tracker events now carry the workspace team, so several boards of the same tracker can each hold their own relay registration and dispatch only to that exact team, and the shared workspace `.env` can namespace credentials per team.

### Added

- **Team-scoped tracker relay registrations (DEV-114)**: `devintern worker connect <tracker> --team <name>` registers a board under its stable team name, and each tracker/team pair gets its own idempotent ingest URL. Relayed `task.changed` envelopes now carry the team and dispatch only to that exact workspace team, so two boards with overlapping task keys never collide. When several teams share a tracker, `--team` selects one (auto-selected when only that team uses the tracker); unknown or removed teams are logged, skipped, and acknowledged so they cannot stall the stream, while legacy team-less buffered envelopes keep the source-only path when the tracker maps to one unambiguous source. Team-aware routing requires the matching relay control plane: a new CLI against an old relay fails team-scoped registration with an actionable upgrade message, and old team-less registrations remain supported
- **Per-team credentials in the shared workspace `.env`**: variables can be namespaced as `<TRACKER>_<TEAM>_<SETTING>` (for example `JIRA_PLATFORM_URL`, `JIRA_PLATFORM_EMAIL`, `JIRA_PLATFORM_API_TOKEN`), projected onto the tracker's normal variable names only for that team; `JIRA_<TEAM>_URL` also maps to `JIRA_BASE_URL`. Team names are uppercased with punctuation replaced by `_`, and a team's `env_file` and inline `[teams.env]` still take precedence

## [2.14.1] - 2026-09-26

Reliability patch: agent worktrees now initialize submodules before dependency installation, sandbox grants classify symlinks by their targets so OpenCode state directories are allowed correctly, and registered repositories prefer their workspace credential layers over the checkout's local `.env`.

### Fixed

- **Agent worktrees initialize submodules**: Git does not populate submodules when it creates a linked worktree, so a dependency inside a submodule workspace (for example `vendor/devintern/packages/license-policy`) was missing during dependency discovery and installation. Worktree preparation now runs `git submodule update --init --recursive` when the checkout has a `.gitmodules`, before installing dependencies, and warns without failing the run when initialization fails. The conflict resolver also reports an agent failure rather than "unresolved conflicts" when the agent run itself failed
- **Sandbox grants classify symlinks by their target**: the `nono` provider passed a symlink as a file grant even when its target is a directory, which nono rejects; grants are now chosen from the resolved target type, and a dangling or inaccessible link is skipped instead of granted. The `opencode` harness state paths now also include `.local/state/opencode` for both `nono` and `srt`, so the sandbox can write OpenCode's state locks
- **Registered repositories prefer workspace credentials**: the workspace worker uses the shared workspace `.env` even when started inside a repository and no longer loads that repository's `.devintern-code/.env` (use the repo's `env_file` / `[repos.env]` layers to differ by repository). Worker task subprocesses use their composed workspace and repo layers instead of reading the checkout's local `.env`, and manual `devintern resolve-conflicts <pr-url>` / `devintern address-review <pr-url>` use the workspace and repo credential layers and the workspace login session when the current checkout origin and the PR/MR URL both match a registered workspace repository. Other checkouts keep their project-local configuration

## [2.14.0] - 2026-09-24

Self-updating worker release: an idle worker keeps itself current from the npm registry, task polling fills free concurrency slots instead of stalling after the first batch, and worker-generated PRs no longer include DevIntern runtime files.

### Added

- **Worker keeps itself up to date while idle (DEV-123)**: a globally installed `devintern` (npm or bun `-g`) checks the npm registry at most once per calendar day and, when idle, installs the newer `@getdevintern/code` and restarts itself on the new version — no operator action, no interrupted work. The check that comes due while agent work is in flight waits for it to finish and runs on a later idle pass; once idle, new work is held only for the duration of the check and install, and a skip releases the hold immediately. After a successful install the worker shuts down cleanly — under a service manager (systemd user unit, launchd agent) the exit asks for a restart and the manager relaunches it, while in a plain terminal the worker hands over to a freshly spawned process on the new binary by itself. Registry, network, or install failures are logged, the current version keeps serving, and the next idle window retries after the daily interval. Source checkouts, `bun link`, and local `node_modules` installs are never self-updated, `DEVINTERN_NO_UPDATE=1` / `--no-update` skip the check entirely, and `[worker].auto_update = false` disables it for a workspace durably (live-reloaded). Steps are logged into the same capture files the dashboard tails (`[update] checking npm …`, skip reasons, `⬆ Auto-updating devintern X → Y`, and the restart)

### Fixed

- **Worker PRs no longer include DevIntern runtime files (DEV-126)**: task subprocesses derive auth and license state from their worker workspace and keep it under `<workspace>/state/code` instead of a throwaway worktree. Worker-managed clones exclude known runtime files from Git while allowing new project config files in PRs. Worker setup copies an existing project sign-in when the workspace has none, existing workspace credentials and relay pairing are migrated, and `devintern worker login` signs in to the workspace later. Regular single-repo commands remain project scoped.
- **Worker fills free concurrency slots instead of stalling after the first batch (DEV-127)**: task polling no longer holds its re-entry gate until every task in a batch finishes. The detect/evaluate/claim phase stays serialized, but polling now continues on its normal interval while tasks run, so a task created during a run is picked up on the next tick and admitted to a free slot instead of waiting for the whole batch to drain. The shared admission supervisor still caps global and per-repository concurrency, a task edited mid-run waits for its in-flight execution rather than starting a concurrent duplicate, cursor compare-and-set prevents overlapping ticks from regressing a newer cursor, and deferred tasks still release their claim and re-detect

## [2.13.0] - 2026-09-24

Actioned-ticket release: the worker now records every ticket it opens a PR for and keeps it out of the sweep until the ticket genuinely changes, so label-based trackers stop re-implementing the same open issue in a loop, with per-repo GitHub credentials for fleet events and steadier PR watching when GitHub returns 404.

### Added

- **Actioned markers stop re-implemented tickets (DEV-125)**: once a pull request is created, the worker records the ticket as **actioned** in `.devintern-code/queue.db` and skips it on later sweeps even when it still matches `[defaults].task_query` — the loop a label-based tracker (GitHub, GitLab) would otherwise fall into. This works for every polled tracker. The marker captures the summary, description, status/state, and labels and re-arms when any of them changes (edit, re-open, or add/remove a label); it is captured *after* the worker's own comment and status transition so those never re-trigger a run. If the project configures `prStatus` in `.devintern-code/settings.json` the worker also moves the ticket to that status/label first, and a missing label, missing permission, or transient API error never loses track of the ticket or fails the PR run — the marker is recorded anyway with a warning suggesting a `prStatus`. Skips are logged as `⏭️ skipping KEY (already actioned; no change since the PR)`. The marker gates polling, dashboard retries, and relayed changes, and uses a pinned `DEVINTERN_ACTIONED_SOURCE` key so the subprocess recorder and the workspace gate can never derive different keys from a stale `.env` `TASK_TRACKER` or a leaked team env

### Fixed

- **Actioned marker is race- and failure-hardened**: a relayed `task.changed` caused by the worker's own post-PR label/comment is no longer re-implemented, an unreadable tracker record is persisted as an unverified marker that keeps suppressing and refreshes to verified on the first successful read, the gate caches the last-verified ticket `updated` stamp (persisted so it survives a restart) to avoid re-reading the tracker per ticket on every poll, and a state-DB or disk-I/O failure during the transition warns instead of being misreported as a PR-creation failure
- **Open PRs stay watched when GitHub returns 404**: the review poller, CI watcher, and PR reconciler now treat a GitHub 404 as "still open, access warning" rather than "gone", because GitHub returns 404 for an inaccessible PR that is still open; only a definite closed/merged state drops a PR from the watch list
- **Fleet events use per-repo GitHub credentials**: GitHub review, CI, mention, and relay requests now resolve the matching repo's `GITHUB_TOKEN` layers (with a fixed team's `env_file`/`[teams.env]` able to override), falling back to the workspace token only when no repo or team override exists

## [2.12.0] - 2026-09-23

GitLab code-host release: merge requests can now be created, reviewed, kept current, and CI-repaired on GitLab.com or a Self-Managed instance, the worker connects every code host in one pass, scheduled automations choose per entry whether they open a PR, and the activation path reports where setup gets stuck.

### Added

- **Experimental GitLab merge-request code host**: GitLab is now usable independently as the code host through a profile separate from the task tracker (`DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true`, `GITLAB_CODE_HOST_URL`, `GITLAB_CODE_HOST_TOKEN`, plus optional `GITLAB_CODE_HOST_ALIASES`, `GITLAB_CODE_HOST_CA_FILE`, `GITLAB_CODE_HOST_PROXY`, and a Maintainer/Owner-only `GITLAB_WEBHOOK_ADMIN_TOKEN` for hook setup). `--create-pr` remains the stable cross-provider flag and opens a merge request on a detected GitLab remote, reporting GitLab-native terminology. Supported: MR creation with duplicate recovery, labels, and stored provider/instance/project/IID metadata; manual `devintern address-review <mr-url>`; polling of DevIntern-created registered MRs with an optional `GITLAB_REVIEWER_ALLOWLIST`; guarded base/conflict synchronization (`auto` mode and `devintern resolve-conflicts <mr-url>`); CI repair through the existing `--ci-feedback` path when `[workspace].ci_failure_fix = true`; hosted-relay delivery with automatic project hooks; and repo-local direct project webhooks. GitLab.com, subgroups, custom ports, relative Self-Managed install paths, SSH aliases, custom CAs, and proxies are all handled, and the code-host token is never forwarded to a different host. Broad repository-wide `@mention` discovery and scheduled GitLab conflict windows remain deferred; see the GitLab integration guide for the capability matrix
- **The worker connects every code host in one pass**: `devintern worker connect` now pairs all GitHub and GitLab repositories in `workspace.toml` (not just GitHub), `worker connect github` and the new `worker connect gitlab` target each code host, and `worker connect gitlab --disconnect` removes the remembered hooks/routes while leaving polling enabled. GitLab hooks are installed, tested, and rotated automatically with the configured token; a permission or network failure on one project keeps polling active and continues with the rest, and signing material is never persisted locally
- **Per-automation pull-request opt-in (DEV-124)**: each `[[automations]]` entry now declares `open_pr` (boolean, default `false`). PR creation is pipeline policy rather than a prompt instruction, so an occurrence with `open_pr` off pushes no branch, applies no labels, and strips `--create-pr`/`--auto-review` from workspace-level `worker_task_args` (running with `--no-git` instead) — the right default for output that lands outside the repository. Set `open_pr = true` to keep the reviewed-PR behavior. The dashboard Automations table shows an **opens PR** badge, and **Run now** honors the same setting. Existing workspaces that relied on the old default must add `open_pr = true` to keep opening PRs
- **Activation-funnel analytics (DEV-120)**: anonymous usage events now cover the path from setup to the first worker task — `setup_started`/`setup_completed`/`setup_declined`/`setup_failed`, `doctor_run`, `login_result`, `worker_init_*`, `worker_connect`, `worker_started`, and `worker_task_run`, alongside the existing run events. Only low-cardinality categories and statuses are sent (never task content, code, repository names, paths, or credentials), events no longer create person profiles, and opting out records a one-time anonymous acknowledgement. The PostHog client now flushes per event and flushes before exits so funnel events survive short-lived runs

### Fixed

- **GitLab CI polling preserves the exact MR identity**: the poller now matches the numeric project ID and IID rather than a reconstructed reference, so repair targets the right merge request
- **Resolve-conflicts resets a dirty worktree before merging**: leftover uncommitted state no longer blocks the base-sync merge
- **GitLab checkout preparation is supervised and cancellable**: admission waits before a checkout is prepared, running subprocesses receive cancellation when the worker stops, and jobs cancelled before admission prepare nothing

### Technical

- Internal maintenance: the `src/lib` tree was reorganized context-first (code-host, trackers, acquirers, review, relay, worker, state, observability, task, agent, config, init, automation) with provider folders at the leaves, large modules (webhook server, workspace worker, CLI program, Utils, interactive wizard, Jira client, IPC handlers) were split, and `oxlint` complexity/size rules were tightened behind a shrinking baseline

## [2.11.0] - 2026-09-09

Throughput and cost-control release: host-level agent concurrency is now bounded behind an explicit acknowledgement, the auto-review loop caps itself earlier by default, and a stale persisted harness no longer warns on every restart.

### Added

- **Opt-in bounded host concurrency**: `[workspace.execution]` now supports global and per-repository agent limits behind an explicit `isolation = "best_effort_host"` acknowledgement. Polling tasks, retries, error fixes, PR feedback, CI repair, conflict resolution, automations, and estimations share one admission supervisor; task worktrees may overlap within a repository while jobs using its persistent base checkout remain serialized. Concurrent jobs still share host ports, processes, Docker, caches, and linked Git metadata and are documented as best-effort throughput rather than VM isolation
- **One shared auto-review iteration cap (DEV-121)**: `--auto-review-iterations` and a matching `AUTO_REVIEW_ITERATIONS` env var are now the only controls for the review–fix cycle ceiling, honored identically by direct CLI runs, workspace/worker runs (`worker_task_args` passes the same flag through), and the webhook server. The webhook-only `WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS` env var still works as a deprecated fallback with a migration warning, and the `--auto-review-max-iterations` name that appeared in past release notes never existed in the CLI — use `--auto-review-iterations`
- **Auto-review defaults to 2 review–fix cycles instead of 5**: most PRs converge in 1–2 passes or start thrashing, so the default cap now stops self-review sooner — humans see the PR earlier and agent spend per ticket drops. The cap is a ceiling, not a quota (approval or no remaining important issues still stops the loop early), `1` means a single review pass, and `0` is rejected rather than treated as unlimited. Invalid values (non-numeric or less than 1) for the flag or env var are rejected with a clear error before any agent runs

### Fixed

- **Stale persisted active harness is re-pointed on startup (DEV-122)**: when the saved failover harness is no longer in the current `AGENT_HARNESS` chain (e.g. after editing or shortening it), the worker already fell back in memory but kept the removed name stored, repeating the `Persisted active harness "..." is not in the current AGENT_HARNESS chain` warning on every restart. The selected fallback — the highest-priority available entry, or the parked primary while every entry is still limited — is now written back to the queue database, so the warning appears once and later restarts stay quiet. Unchanged chains keep their existing failover/failback behavior

## [2.10.0] - 2026-09-08

Worker convenience release: `worker init` can install and start the background service for you, agent reasoning effort is configurable across harnesses, every prepared worktree gets its dependencies installed, and the Sentry watcher stays quiet until it picks something up.

### Added

- **Guided worker operating policy**: `worker init` now asks when new tasks may be picked up, whether failing CI should be repaired automatically, and whether pull-request conflicts should be handled immediately, on a schedule, or manually. Existing values become the prompt defaults when the wizard is rerun
- **Guided Sentry setup for workers**: `worker init` can now validate and add an optional repo-bound Sentry auto-fix project, while `worker connect sentry` adds projects to existing workspaces. Both store the API token in a source-specific owner-only env file and avoid persisting an enabled monitor when validation fails. Sentry remains an addition to the normal tracker/query setup
- **One-step worker service install (DEV-115)**: `worker init` now offers to install and start the background service automatically — a user-level systemd unit on Linux or a launchd agent on macOS — so setup finishes with the worker already running and auto-restarting. The unit uses the user manager's `default.target`, records the current executable `PATH`, invokes Bun directly, and enables user lingering so it starts after reboot without waiting for login; macOS health is only reported when launchd shows a running process. Declining keeps it manual (definition plus exact install commands written into the workspace home), `--no-service` skips service setup entirely, re-running detects an existing DevIntern-managed service and offers an in-place update, and a hand-written definition is never overwritten. Any failed step restores the previous state and prints the manual install commands so nothing is left half-installed
- **Configurable reasoning effort (DEV-116)**: `AGENT_EFFORT` in `.devintern-code/.env` (`low | medium | high`) tunes how deeply the agent reasons per run, mirroring `AGENT_MODEL` and applying to every agent spawn. Harnesses with a documented per-run mechanism emit it (Claude Code, Grok, Antigravity, and Reasonix via `--effort`; Cline via `--thinking`; OpenCode and Kilo Code via `--variant`; Codex via its `model_reasoning_effort` config override; pi composes it into the model string), harnesses without a headless mechanism (Cursor, Goose, Qwen, Kimi) ignore it with a one-line warning, and invalid values fail with a clear error. With the setting unset, no extra flags are emitted and behavior is unchanged

### Changed

- **Safer worker workspace bootstrap**: worker setup and repository imports now enforce owner-only permissions on the shared credential file and repair existing Sentry credential-file permissions when setup is rerun. Workspace repositories follow `origin/HEAD` unless an explicit per-repository override is configured; the fleet-wide `[defaults].default_branch` setting has been removed
- **Every prepared worktree gets its dependencies installed (DEV-119)**: dependency installation no longer happens only for review worktrees — task, automation, and conflict-resolution worktrees are prepared with the package manager auto-detected from the lockfile (bun/pnpm/yarn/npm, uv/poetry/pip, bundle, go, cargo, composer, maven, gradle) after the final branch checkout, reusing the worker's environment and registry auth. The base worktree installs once at creation and reuses skip reinstalling; a missing lockfile or failed install continues the run with a warning so the agent can still set dependencies up itself
- **Quieter Sentry poller logging (DEV-118)**: the Sentry error watcher stays quiet while issues sit below `min_occurrences` — skipped issues are only explained with `--verbose` output, and a single line (project, issue id, occurrence count) is logged when an issue is actually picked up

## [2.9.0] - 2026-09-07

Sentry-driven autonomy release: the worker now watches Sentry for production errors and fixes them automatically, fails over across agent harnesses when usage limits hit, and reports its own crashes to Sentry.

### Added

- **Sentry error watcher that auto-creates bugfixes**: the new `devintern sentry` command (and a worker-mode acquirer registered automatically when `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` are configured in `.devintern-code/.env`) polls a Sentry org/project for unresolved error groups and turns valid ones into markdown bugfix tasks run through the standard pipeline. A validity gate (minimum event count, actionable metadata, optional injected validator) filters one-off blips, handled group ids persist in the queue database and are marked before execution, so restarts, overlapping ticks, and failing runs never re-process the same error — standalone and worker modes share dedupe state. Supports self-hosted Sentry via `SENTRY_BASE_URL`, `--once` for cron setups, `--query` for Sentry search scoping, and `--min-events`/`--interval` tuning
- **Automatic harness failover when usage limits are hit (DEV-106)**: an ordered harness chain (`AGENT_HARNESS=codex,grok,...`) retries worker jobs on the next harness when the current one reports usage limits, instead of crashing or idling — Codex's `ERROR:`-prefixed limit lines, OpenCode Go retry strings, and Grok's pretty-printed 402 JSON are all recognized as usage limits, and fleet/polling children are pinned to the active harness so one-shot CLI spawns no longer ignore the chain. Every worker job type participates (tasks, reviews, mentions, conflict resolution, automations, estimations); an exhausted chain defers the job until a retry window elapses
- **Crash and unhandled-error reporting to Sentry (DEV-113)**: the CLI, worker, and webhook server report crashes and unhandled errors through a baked-in DevIntern DSN so production failures surface without user reports; the desktop app gets the same reporting with an opt-out setting in Preferences. `SENTRY_DISABLED=1` disables reporting entirely

### Changed

- **Handled review failures are reported to Sentry**: address-review and relay/polling acquirers now capture failures they would otherwise swallow silently, so review-feedback pipeline errors are visible even when the run itself is handled

### Fixed

- **Trello client hardening (DEVINTERN-8, DEVINTERN-9)**: network failures and malformed search responses in the Trello tracker client no longer surface as unhandled errors
- **Optional Sentry action comments**: `comment_on_action = true` leaves a best-effort comment after a terminal successful or failed remediation run without resolving the issue or changing its workflow fields. Deferred runs stay silent, comment failures never affect execution or deduplication, and the option remains off by default because Sentry's private comment endpoint requires a user-authenticated token with Issue & Event write access. Sentry runs now skip the redundant generic feasibility assessment and carry a distinct `error_monitor` origin, so restart recovery reaps an interrupted run without trying to fetch its synthetic identifier from the configured task tracker
- **Opt-in automatic CI repair for agent-created PRs**: `[workspace].ci_failure_fix = true` continuously watches GitHub Actions and commit statuses while the worker and PR remain open, sends failing job logs through the existing review-fix pipeline, retries failed/no-op invocations with a bounded budget, and records CI-fix runs in the dashboard. Pending, failing, and not-yet-reported CI uses the configured poll interval; unchanged terminal-green PRs progressively back off to 5, 15, and 30 minutes. The feature is disabled by default and live-reloads; fine-grained tokens and customer-owned Apps need read access to Actions and Commit statuses.

### Fixed

- **CLI test runs no longer ship expected tracker connection failures to Sentry**: the CLI argument and estimation tests spawn the real CLI against a closed local tracker port; the resulting `fetchWithRetry` TypeError ("Unable to connect. Is the computer able to access the url?") was captured by the CLI's top-level error handlers and reported to the baked-in production Sentry DSN from CI (515 error-level events, DEVINTERN-6). The spawn environments now pin `SENTRY_DISABLED=1`, mirroring the existing address-review test setup, without changing the CLI's user-facing failure output

## [2.8.0] - 2026-09-02

Relay-first worker release: central-App GitHub auth with verified pairing, serialized review feedback, and a more trustworthy dashboard run list.

### Changed

- **Relay-backed workspaces use the central DevIntern AI App**: `worker init` registers every GitHub repository already present in `workspace.toml`, `worker connect github` verifies the hosted App installation and repository with the relay before enabling event routing, and `GITHUB_TOKEN` remains the only local GitHub API credential. Customer-owned `GITHUB_APP_ID` + private-key authentication remains available as the advanced no-relay/air-gapped path and for `devintern webhook serve`
- **Worker commands own the complete unattended workflow**: `devintern worker scaffold` creates workspace configuration without the wizard, `worker add-repo` adds the current checkout, and workspace-aware `worker connect` verifies every unpaired GitHub repository through the central App while continuing across per-repository failures. Tracker targets use workspace or selected-team credential layers, and `worker connect status` identifies repositories still awaiting verified pairing
- **Multi-team workspaces isolate tracker boards and route them deliberately**: `[[teams]]` creates one client, query, cursor, dedupe scope, and credential environment per team. `team.repo` provides a fixed tracker-to-repository mapping; teams spanning repositories omit it and use team-scoped routing rules. Same-tracker teams remain fully supported by polling but fail closed for tracker relay events until relay registrations carry team identity—no first-match guessing
- **Dashboard run list shows accurate PR links and meaningful run identifiers**: PR-affected runs (mentions, conflict resolutions) persist the PR web URL at run start, so the work column links the tracker task, automation id, or the affected PR itself — and shows no PR link until the PR actually exists; the result column links its outcome to the right PR. Every run origin records the harness that executed it (estimation runs included), and pre-automation-id runs fall back to their occurrence identifier

### Fixed

- **Pre-push hook failures are no longer mislabeled as branch divergence**: rejection markers printed by a repository's tests stay part of the hook diagnostics instead of impersonating Git's own remote rejection, so review-feedback runs enter the automatic hook-fix path and preserve the real failing-test output; genuine non-fast-forward pushes are still deferred for branch reconciliation
- **Fleet worktrees remain usable after Git hook isolation**: enabling per-worktree Git config for isolated review hooks now moves a bare clone's `core.bare=true` into its main-worktree config instead of letting linked task and review worktrees inherit it. Existing workspace clones with the unsafe layout are repaired automatically on worker startup, preventing checkout, reset, clean, and conflict-resolution failures with `this operation must be run in a work tree`
- **Relay and polling no longer launch overlapping review runs**: a healthy relay is now the primary source for review feedback and mentions, with polling retained as a 30-minute safety sweep and automatically restored after relay silence. PR lifecycle and conflict reconciliation continue at the configured poll cadence. Feedback events from relay, review polling, and mention polling are serialized per PR and collapse into one post-run recheck, so the same GitHub action cannot start concurrent agents before its local addressed marker is persisted
- **Relay setup follows the workspace source of truth**: `devintern worker connect github` saves verified connections into the fleet workspace and walks every unpaired GitHub repository from `workspace.toml`. Relay-backed workers also preserve central-App routing for live pre-verification repo registrations, inject the `devintern-ai` mention alias, and force local GitHub reads/writes through `GITHUB_TOKEN`, so upgrading no longer makes `@devintern-ai` review feedback silently skip or resurrect a removed customer-owned App identity

## [2.7.1] - 2026-09-01

Patch release: verified relay GitHub pairing (requires the deployed relay) and resolve-conflicts push reliability through PR pre-push hooks.

### Fixed

- **Relay GitHub pairing is verified through the GitHub App**: `devintern worker connect` prints a short-lived App installation URL and waits while the relay verifies that the signed-in GitHub user can access the requested repository through that installation — routing now uses GitHub's immutable installation and repository IDs instead of the user-supplied `owner/name` slug, and an installation already associated with another DevIntern account cannot be claimed. Connections created before verified pairing must run `devintern worker connect github --repo owner/name` once again; normal polling continues while GitHub instant events are unpaired
- **resolve-conflicts lands its pushes through PR pre-push hooks**: review-worktree dependency installs (e.g. lefthook postinstall) rewrote the shared `.git/hooks` with scripts hardcoding the ephemeral worktree's `node_modules` path, so pushes failed once the worktree was removed — conflicts were resolved locally but never landed. The resolver now isolates worktree hooks via per-worktree `core.hooksPath` (seeded with copies of the shared hooks), hands pre-push hook failures to the agent and retries the push with a bound attempt count, folding leftover changes into the merge commit; branch races still defer without burning agent runs

## [2.7.0] - 2026-09-01

Worker control release: quiet hours, scheduled story-point estimation, config hot reload, dashboard retries and logs, configurable conflict resolution, PR labels — plus review-trigger and dashboard robustness fixes.

### Added

- **Run scheduled automations now from the dashboard**: the new Automations tab lists every configured automation with its schedule, repo, next occurrence, and last run, and a **Run now** action executes it immediately through the exact scheduled pipeline (occurrence task file, worktree prep, per-repo environment, CLI subprocess) — so a new or edited configuration can be validated in seconds instead of waiting for the next schedule window. Manual runs are recorded with the new `manual` run origin (filterable in the run list) and carry the automation id, keeping them distinguishable from scheduled runs. The loopback-only action refuses disabled automations with an explanation, debounces rapid repeat triggers, and refuses a run while the automation already has one in progress — a scheduled occurrence coming due mid-run follows the usual at-most-once overlap policy. A standalone `devintern dashboard` lists the repo's own `.devintern-code/automations.toml` and triggers through the documented manual CLI flow
- **Quiet hours limit unattended work to chosen times**: `[worker.schedule]` in `workspace.toml` defines `active` and/or `blocked` windows in `timezone` (windows union, may cross midnight, `blocked` wins). During quiet hours only new-task pickup is gated — review replies, @mentions, automations, and relay events still run, and in-flight tasks finish. `catch_up_missed = true` drains ready tasks once at startup if the last pickup fell inside a quiet window, and `devintern worker run-now` forces one immediate drain past the gate. Quiet-hours edge cases (windows crossing midnight, empty-window configs, catch-up bookkeeping) are hardened with regression coverage
- **Scheduled story-point estimation via `[[estimations]]`**: workspace-file entries with an `id`, a ready-task `query`, and exactly one of `cron` or `interval` run one-shot `devintern --estimate --query "…"` when due, recorded with the `estimate` run origin in the dashboard. Requires an estimation-capable tracker and live-reloads with the workspace config
- **Workspace config hot reload**: the worker watches `workspace.toml` and reloads it a moment after save (or on `SIGHUP`) — routing rules, `[[repos]]`, task query, `[[automations]]`, `[[estimations]]`, poll interval, worktree TTL, and conflict-resolution settings apply without a restart. Edited files are validated first, so a broken config is rejected and the last valid one keeps serving. Tracker credentials, `[worker.schedule]`, and dashboard settings still need a restart
- **Retry a run from the dashboard**: failed, escalated, and abandoned runs show a retry action. Task runs schedule the equivalent of `devintern <TASK> --force` through the fleet pipeline — inserted into the shared workspace database and drained by the worker (`WORKER_RETRY_INTERVAL_SECONDS`, default 5s) — so retries are routed, worktree-prepared, and repo-locked like any other run instead of spawning a bare subprocess. Automation runs show **Re-run automation** and re-trigger through the same Run-now pipeline: retries are type-aware, so an automation run re-runs the automation rather than replaying its prompt as a plain task. Retries are audited in the queue DB and orphaned retry rows left by a dead worker are settled at startup
- **Logs tab in the dashboard**: the worker tees its console output into `worker.stdout.log` / `worker.stderr.log` in the workspace home (rotating at 8 MiB), and the new Logs tab tails them with a level filter (everything / warnings / errors), search, and task-key mentions linking to the run — populated under any launch method, with secrets masked and ANSI stripped. Run enrichment for log lines is batched into one query and rendering is capped for long histories
- **Automatic conflict resolution is configurable**: `[workspace].conflict_resolution = "scheduled"` batches base-sync resolution onto a `conflict_resolution_cron` or `conflict_resolution_interval` — conflicted PRs queue durably and agent runs happen only in-window (with a 60-minute grace via `WORKER_RESOLVE_WINDOW_GRACE_MINUTES`) — reducing AI token spend, and `"disabled"` opts a workspace out entirely: no detection, no queuing, no agent runs (manual `devintern resolve-conflicts <pr-url>` still works; review feedback and @mentions are unaffected). The mode live-reloads and is logged at startup
- **Labels for generated PRs**: `pr_labels` under `[defaults]` (or overridden per `[[repos]]` entry, GitHub only) applies labels to every PR the fleet creates; outside a workspace, single-repo users set `PR_LABELS` (comma-separated) in `.devintern-code/.env`
- **Bot mention aliases**: `GITHUB_BOT_ALIASES` (comma-separated logins) extends @mention matching beyond the resolved `slug[bot]` identity, so relay-managed PRs answer to `@devintern-ai` — relay-connected workers inject the alias into the worker env automatically, covering the mention sweep, the commented-review gate, and per-comment scoping without needing App keys locally
- **Dashboard status you can trust**: the runs list gets compact status/origin dropdown filters and focused columns (task key or automation id, origin, harness, status, result, start time, duration) in a human-friendly order; runs record their git branch and harness at start, shown on the detail page; run details include a snapshot of the tracker task description and link to the ticket; and a new Agent PRs view lists open worker-created PRs with GitHub links, reconciled each poll

### Changed

- **Addressed review feedback is deduped locally; reactions are visual only**: the address-review gate reads and writes an `addressed_comments` table in the local queue database instead of checking for 🎉 reactions on GitHub, so reaction-permission failures can no longer cause feedback to be re-processed. Reactions are still left behind, but purely as visual feedback for humans

### Fixed

- **`devintern resolve-conflicts` cleans up its review worktree**: the resolver removes the review worktree it prepared once the run finishes (success, failure, or deferral), instead of leaving the branch-scoped directory behind in `/tmp`
- **Commented reviews that mention the bot get addressed**: poll/relay review runs only acted on `CHANGES_REQUESTED` reviews, so a `COMMENTED` review wrapping a @bot mention was silently no-oped. address-review now falls back to the latest `COMMENTED` review when gated on a bot mention (in the review body, its thread comments, or reviewer conversation comments), scopes each run to that review's threads plus explicit mentions so stray informal comments are never swept in, and never repeats already-addressed feedback. The address-review CLI also resolves bot identity via GitHub App auth first, so a human `GITHUB_TOKEN` no longer blinds `slug[bot]` @mention matching
- **Dash-leading prompts no longer break positional-prompt harnesses**: automation prompts are materialized task files starting with `---` frontmatter, and opencode's argument parser read that as an unknown flag — a usage error with exit 1. `buildPromptArgs` now emits an end-of-options marker (`--`) before any positional prompt that starts with `-` on the verified positional harnesses (opencode, codex, cursor)
- **A live workspace lock beats a stale project-dir lock**: dashboard status checked the project-dir lock first and trusted any readable lock file, so a stale lock left by a crashed worker shadowed the live workspace-home lock of the running fleet worker — the dashboard kept reporting "worker stopped" mid-run. Both lock locations are now always read, and "stopped" is only reported when every readable lock belongs to a dead process
- **Agent PR ticket links survive tracker changes**: ticket URLs on the dashboard were re-derived at read time from the dashboard process's own tracker env, so switching trackers (or running the dashboard standalone without tracker env) broke or mislinked existing PRs. The worker now derives the URL at PR creation and persists it (`agent_prs.ticket_url`); the dashboard replays the stored URL verbatim
- **Stale worktrees are swept while the worker runs**: the TTL sweep for leftover task worktrees only ran at startup, so a long-lived worker accumulated worktrees past `worktrees_ttl_days` until the next restart. The sweep now runs hourly while the worker is up
- **The `workspace.toml` scaffold parses under Bun 1.3.2**: bare `#` comment lines before an `[[array.of.tables]]` header made Bun's TOML parser mis-attribute keys ("Cannot redefine key"), failing `workspace init`/`import`; the scaffold's comment blocks now use `# ` lines

## [2.6.0] - 2026-08-28

Worker resilience release: interrupted runs are recovered on startup, failure feedback no longer causes retry loops, conflict resolution reliably lands on the PR, and usage-limit detection covers every harness.

### Added

- **Interrupted runs are recovered on startup**: before acquiring new tickets, the worker detects task runs left `in_progress` by a previous (dead) worker instance and gives each affected ticket the same treatment a graceful shutdown would have — the failure comment is posted and the ticket moves back to To Do. Tickets that already moved on are left alone; orphans older than 7 days (configurable via `WORKER_ORPHAN_MAX_AGE_HOURS`, `0` disables) are marked failed silently. Recovery respects the retry gate, so recovered tickets are not re-run until the ticket changes
- **GitHub App setup in the worker init wizard**: `devintern worker init` walks through creating and wiring a GitHub App (needed for `@mention` matching and `slug[bot]` commits) as part of unattended setup
- **High-signal worker analytics**: a worker emits one anonymous `worker_started` event after its sources start (`polling`, `relay`, `hybrid`, or `scheduled`) and one `worker_task_run` event per terminal task outcome. Worker task subprocesses no longer duplicate the ordinary `cli_run` event; no polling heartbeats, task keys, repository names, prompts, or error text are sent
- **Workspace worker probes push access at startup**: each configured GitHub HTTPS remote gets a side-effect-free `git push --dry-run` against its bare clone, so an under-scoped token (fine-grained PAT without `Contents: Read and write`, or a `$GITHUB_TOKEN` that silently overrides the keyring login via `gh auth git-credential`) is reported as a clear startup warning instead of burning task pickups on 403 pushes
- **Worker logs just work**: the daemon tees its own console output into `worker.stdout.log` / `worker.stderr.log` in the workspace home (`~/.devintern`; one log set per workspace, not per repo, rotating at 8 MiB), so the dashboard Logs tab is populated under any launch method — systemd unit, launchd agent, cron wrapper, or terminal — with no service-definition redirection required

### Changed

- **`devintern worker init` is the complete unattended setup**: the wizard reuses tracker config from `devintern init` (or runs that subset), imports the current repo into `~/.devintern/workspace.toml` as a 1-repo workspace, dry-runs the ready-tasks query into `[defaults].task_query`, checks any automation license, offers zero-port relay pairing, and generates a user-level systemd unit or macOS launchd agent. It no longer asks about `--listen` or writes worker env vars
- **Worker dashboard is on by default**: `devintern worker` serves localhost:4400 unless `[workspace].dashboard = false`; dashboard startup failures no longer stop task processing
- **Worker CLI is toml-backed**: query, poll interval, per-task flags, dashboard on/off, and dashboard port live in `workspace.toml`. `--query`, `--interval`, `--ui` / `--no-ui`, `--ui-port`, `--sandbox`, and the `WORKER_TASK_QUERY` / `WORKER_TASK_ARGS` / `WORKER_POLL_INTERVAL` env vars are removed from `devintern worker`. `--help` no longer lists operational env vars
- **Direct webhooks have a dedicated command**: `devintern webhook serve` is the advanced repo-local listener. The legacy `devintern worker --listen`, `devintern serve`, `--no-workspace`, and cwd worker modes are removed; `devintern worker` now always requires a workspace

### Fixed

- **Failure feedback no longer causes an immediate retry loop**: posting the failure comment and moving the ticket back to To Do bumps the tracker's update stamp, which the retry gate previously counted as a change. The gate now ignores the harness's own comments and records the attempt, so a failed ticket sits still until a human edits the description, posts their own comment, or deletes the failure comment — for every failure kind (incomplete implementation, crash, interrupt, usage limit)
- **`devintern resolve-conflicts` reliably lands its fix on the PR**: the resolver pushes its merged fix and verifies it actually reaches the pull request, so conflicted branches become mergeable instead of resolving locally while the PR stays dirty
- **Tasks deferred by a busy repo are retried**: a task deferred because its target repository was mid-run is re-enqueued for the next poll instead of being dropped
- **Usage-limit detection covers every harness**: credit/quota exhaustion in Codex and Claude, account/subscription limits in TUI harnesses, and quota-limit messages in Antigravity and Kilo are now recognized and stop the run with the shared usage-limit error, matching the OpenCode fix below
- **Push failure messages include hook stdout**: a failing pre-push hook writes its diagnostics to stdout while git only adds one stderr line, so surfacing only stderr hid which hook failed. Local logs, agents, and sanitized PR comments now embed the full stdout+stderr context
- **OpenCode usage limits stop runs immediately instead of hanging**: headless OpenCode invocations mirror ERROR-level provider logs to stderr, recognize timestamped `AI_APICallError` five-hour-limit diagnostics, terminate the otherwise-stuck CLI process as soon as the limit arrives, and propagate the shared usage-limit error through implementation, analysis, review, auto-review, and hook-fix paths
- **1-repo workspaces route without `[[routing.rules]]`**: a workspace with a single `[[repos]]` entry sends every ready task to that repo, matching automations and `worker init`'s first import. Multi-repo workspaces still require explicit rules and never guess
- **Workspace relay no longer depends on GitHub polling credentials**: tracker envelopes start from workspace-scoped pairing even when `GITHUB_TOKEN` / GitHub App credentials are absent

## [2.5.0] - 2026-08-26

Recurring scheduled automations, Supporter licenses covering multi-repo workspace mode, anonymous CLI analytics, and pickup/sync/JSON robustness fixes.

### Added

- **Recurring scheduled automations**: `.devintern-code/automations.toml` (or `[[automations]]` in the workspace file) runs a prompt on an interval or cron through the normal task pipeline — markdown occurrence file → plan / implement / `--create-pr` / review. Independent of any tracker, so an automation-only worker can run with no `--query`. Occurrence files land next to project state, or under the workspace home in fleet mode
- **Anonymous CLI usage analytics**: one fire-and-forget `cli_run` event per invocation (CLI version, OS/arch, tracker type, run mode, task count, and feature flags only — never task content, code, repo names, or credentials). Opt out with `DEVINTERN_TELEMETRY_DISABLED=1` or `analytics.enabled: false` in `.devintern-code/settings.json`. A missing `POSTHOG_API_KEY` at build time permanently disables analytics

### Changed

- **Workspace (multi-repo) mode no longer requires a Team subscription**: any valid automation entitlement — including the Supporter one-time license (`solo-automation`) — now runs `devintern worker` in workspace mode, matching published pricing where Supporter covers automation across your own repos. The team-tier gate was removed after the existing automation license check; unlicensed and invalid-license runs still fail as before, and grace-window cached solo entitlements now qualify too

### Fixed

- **Jira and Azure DevOps worker pickup no longer sticks after the first attempt**: the worker dedupes ready tasks by `(key, updated)`. Jira enhanced JQL search (`GET /rest/api/3/search/jql`) omitted `fields`, and Azure WIQL search batch-fetched titles without `System.ChangedDate`, so both recorded an empty stamp and never retried after a failed run — even when the ticket was edited. Jira search now requests `updated` (and the other issue fields used for routing); Azure search now fetches `System.ChangedDate`. The worker also logs when every matching task is skipped as already processed, and warns when search results have no update stamp, so this is visible in the worker log instead of looking like the poller is idle
- **Failure comments say how to retrigger pickup**: incomplete-implementation, crash/interrupt, and failed-feasibility comments on every hosted tracker (Jira, Linear, GitHub Issues, Azure DevOps, Asana, Trello) now tell the user to edit the description, post a comment, or delete the bot comment so the worker (or next `--query` run) will pick the ticket up again. Markdown files do not receive tracker comments. The previous Jira incomplete text only said "update the description and retry."
- **Mangled agent JSON is recovered instead of failing the run**: `parseAgentJson` now slices balanced `{...}` objects with a string-aware brace matcher, repairs raw control characters and unescaped quotes inside string values, and accepts a stray extra `}` or literal `\n` after the last value — shapes grok and opencode actually emit
- **PR base-sync no longer skips conflicting PRs or loops forever**: eligibility uses GitHub's `mergeable_state` (`dirty` / `behind`) instead of comparing against a stale `base.sha`; the resolver merges the fetched base tip; three consecutive defers exhaust the event; hung `resolve-conflicts` subprocesses are killed after `WORKER_RESOLVE_TIMEOUT_SECONDS`
- **Agent PRs on repos the worker no longer manages are unwatched**: review polling is scoped to the detected GitHub slug (single-repo) or `workspace.toml` repos (fleet). Foreign `agent_prs` rows are closed at startup and skipped on every tick, so a renamed/transferred repo cannot fail auth forever
- **Transient PR-creation failures retry, and GitHub create is idempotent**: `fetchWithRetry` treats DNS/connect/`fetch failed` as transient; `PRManager.createPullRequest` retries transport failures; a GitHub 422 for an already-open PR on the head branch is treated as success so a blip after push no longer leaves the ticket In Progress with no PR
- **Scheduled automation task files resolve through project config-dir traversal**: occurrence markdown is written into the nearest `.devintern-code` walking up from the run cwd (workspace automations use the workspace home), so a worker launched from a subfolder does not create a stray nested config directory

## [2.4.0] - 2026-08-22

The onboarding release: `devintern doctor`, an extended init wizard with post-setup checks, first-run rescue when running a task in an unconfigured project, and upgrade-in-place for existing setups.

### Added

- **`devintern doctor` readiness command**: shared readiness checks (Bun, git, agent CLI, tracker credentials, sign-in session, license entitlement) printed as a checklist with fix hints per failing row; exits non-zero so scripts and CI can gate on it
- **Extended init wizard onboarding**: interactive `devintern init` now finishes with post-setup — agent CLI detection (install hint when none), an inline sign-in offer, and a readiness summary over the freshly written config
- **First-run guided setup**: running `devintern <TASK-KEY>` in an unconfigured project no longer dies with a list of missing env vars — in an interactive terminal it offers the init wizard inline, reloads the environment after setup completes, and proceeds with the run (non-interactive sessions keep the old error path)
- **Init upgrade flow**: re-running `devintern init` over an existing configuration now offers to update the current tracker's credentials (stored values become Enter-to-keep defaults), switch trackers (GitHub PR token carries over), or exit; changes are merged into `.env` while preserving comments, custom vars, and skipped optionals
- **Zero-account markdown tracker leads the init menu**: markdown files need no credentials, so they appear first with a "quickest way to try" hint, letting evaluators reach a first successful run without wiring up Jira/GitHub
- **`AGENT_MODEL` applies to every agent spawn**: implementation runs, plan-implementation retries, webhook reviews, review addressing, the auto-review loop, git hook fixes, and analysis spawns all honor the configured model
- **Sentry error tracking**: crash and unhandled-error reporting via a baked-in DevIntern DSN; opt out with `SENTRY_DISABLED=1`

### Fixed

- **Hook-fix verification after a successful push**: if HEAD already matches `origin/<branch>`, skip the pre-push `--dry-run` (and the follow-up no-op `git push`). Re-running the hook suite can flake — a 30s CLI test timeout previously aborted PR creation for a branch that was already on the remote, with a misleading "didn't amend" error
- **CLI argument tests no longer hang on a live tracker host**: parse-only CLI tests point Jira, Linear, and Trello traffic at a closed local port and disable fetch retries (`DEVINTERN_FETCH_MAX_RETRIES=0`), so a slow remote lookup cannot burn the 30s bun timeout and fail pre-push
- **Default branch detection**: repository automations now ask the remote for its authoritative default branch before checkout or fetch operations, avoiding failed `master` attempts for repositories whose default is `main` (and supporting custom default branch names). Cached `origin/HEAD` remains an offline fallback. An explicit `--pr-target-branch master` (or `main`) that is missing on the remote now falls back the same way, so copied cron examples no longer `git fetch` a doomed ref before switching to the real default
- **Structured agent responses**: feasibility checks now accept the valid bare JSON commonly returned by Codex instead of requiring a Markdown code fence. Feasibility, estimation, and auto-review share brace-aware extraction that also tolerates narration and ignores unrelated braces in prose
- **False max-turns / usage-limit detection in Codex output**: turn-limit diagnostics are matched as complete lines and harnesses that cannot pass `--max-turns` are skipped, so Codex tool transcripts quoting this repo's own source no longer classify runs as exhausted
- **Jira comments posted as ADF**: markdown comment bodies are converted to Atlassian Document Format before posting, so formatting renders correctly instead of appearing as raw text
- **Failure feedback on the ticket**: timeouts, usage limits, and SIGTERM/SIGINT used to leave the task stranded In Progress with no PR and no feedback; a comment now explains what happened and the ticket moves back to To Do so the next scheduled run can retry it
- **`.devintern-code` scaffolds at the repository root**: running the init wizard from a subdirectory of a monorepo created the config folder inside that subdirectory; it now resolves against the enclosing git root
- **Incomplete setups keep guiding init**: an existing `.devintern-code` folder without a `.env` used to make both the wizard and scaffold refuse outright; they now complete the folder in place (credentials are never overwritten)

## [2.3.2] - 2026-08-18

### Fixed

- **Linear issue lookup**: fetching a task like `DAN-6` no longer fails with `Field "identifier" is not defined by type "IssueFilter"`. Lookups now use Linear's `issue(id:)` query, which accepts both identifiers and UUIDs
- **Multiple Linear issue keys in one CLI run**: `devintern dan-6 dan-7 dan-8` now normalizes each argument independently (uppercase, unwrap linear.app URLs) and fetches them in order
- **Headless Grok / TUI harnesses during hook-fix and review**: hook fixer, `address-review`, auto-review, and the webhook review runner now pass the prompt on the command line (`grok -p`, `kimi --prompt`, positional for Codex/Opencode/Cursor) and ignore stdin. Those paths previously piped the prompt, so TUI-first CLIs opened an interactive session and died with `Device not configured (os error 6)` / ENXIO when no TTY was attached

## [2.3.1] - 2026-08-12

### Fixed

- **Codex CLI approval flag**: unattended Codex runs now use the current `approval_policy` config override instead of the removed `--ask-for-approval` flag, so tasks no longer exit before execution

## [2.3.0] - 2026-08-10

The workspaces release: one `devintern worker` daemon now drives a fleet of repos — fleet-wide review polling, mention sweep, relay routing, and guided `workspace init`/`import` setup.

### Added

- **Workspace mode — one daemon drives the fleet**: `devintern worker` grows a workspace mode that auto-detects `~/.devintern/workspace.toml` (`--workspace [path]` explicit, `--no-workspace` opts out; `--listen` stays single-repo and refuses to combine). Gated by the team-automation license after the existing automation license check. One fleet `TaskPollingAcquirer` runs detect-then-evaluate with the workspace query, then routes → clone/fetch → per-task worktree → repo run lock → `runTaskViaCli(taskKey, args, { cwd, env })` → worktree cleanup. Ambiguous/unrouted tasks are recorded via `RoutingSkipStore` and counted as handled so the dedupe keeps them out until the task changes (never guesses). The workspace `.env` + `TASK_TRACKER` + `WEBHOOK_QUEUE_DB` apply to the parent process, so the tracker client, dashboard (`--ui`), and run records all follow the fleet DB with no pipeline changes. Serial by default; per-repo locks make parallel-across-repos safe to add later (config key reserved, not built)
- **Fleet reviews, mention sweep, and relay routing**: a fleet-wide `ReviewPollingAcquirer` watches PRs across repos, a `MentionSweepAcquirer` per GitHub repo surfaces bot mentions on any PR, and a `RelayAcquirer` re-runs the fleet query when `WORKER_RELAY_URL` + `LICENSE_KEY` are set in the workspace `.env`. `createFleetAddressPr` clones/fetches and runs `address-review` as a subprocess with per-repo env. Mention-triggered fleet runs are permission-gated in the handler (write/maintain/admin required, fails closed) since `devintern address-review` performs no gating of its own; single-repo mode keeps its existing in-pipeline gate
- **`devintern workspace init` and `devintern workspace import`**: `init` scaffolds `~/.devintern/workspace.toml` (commented template) + shared `.env`, refusing to overwrite. `import` (run inside a repo) turns the origin remote into a `[[repos]]` entry (unique filesystem-safe name; `default_branch` from `origin/HEAD` when it differs from the workspace default), merges the repo's `.devintern-code/.env` keys into the shared `.env` with conflicting values demoted to that repo's inline `[repos.env]` (nothing silently overwritten), and seeds a starter routing rule from `JIRA_DEFAULT_PROJECT`/`LINEAR_DEFAULT_TEAM_KEY` when unclaimed. Idempotent re-imports append new entries as text so hand-written comments survive, and the result is round-tripped through `loadWorkspaceConfig` before being written. No license gate on config management — enforcement stays on the worker's workspace mode

## [2.2.3] - 2026-08-06

### Fixed

- **Cursor under nono/srt can write session chats**: sandboxed `cursor-agent` runs now get write access to `~/.config/cursor` (in addition to `~/.cursor`), so chat `mkdir` no longer fails with `EACCES`
- **lefthook commits work under nono**: the nono provider grants `--allow-file /dev/ptmx` so git hooks that allocate a PTY are not blocked
- **Antigravity nono pack is selected when installed**: `AGENT_HARNESS=antigravity` now loads the `antigravity` pack profile (and grants `~/.gemini` state writes); doctor/docs list `antigravity` alongside the other packs
- **Hook-fix fallback commit no longer hangs on an editor**: when the agent fixes pre-commit issues but leaves the tree dirty, DevIntern's manual `git commit --no-verify` now always passes `-m` (and stages with `git add -A`). Previously omitting `-m` opened `GIT_EDITOR` and blocked unattended runs indefinitely

## [2.2.2] - 2026-08-06

### Fixed

- **Linux desktop terminals no longer trip the automation license gate**: systemd user sessions inherit `INVOCATION_ID` / `JOURNAL_STREAM` / `SYSTEMD_EXEC_PID` into every terminal (Ghostty, Cursor, etc.), so interactive runs were falsely treated as unattended. Detection now requires `CI`, a direct systemd `ExecStart` (`SYSTEMD_EXEC_PID` matching this process), or a real `.service` cgroup — not desktop `.scope` units

## [2.2.1] - 2026-08-03

### Changed

- **Analysis runs temporarily skip harness read-only mode**: feasibility/clarity and estimation spawns always use the default unattended path for now. Several harnesses (notably Cursor ask mode) were returning empty or non-JSON stdout under native read-only/plan modes. The prefer-readonly + fallback path remains in `lib/analysis-mode.ts` behind `PREFER_READONLY_ANALYSIS` for a later re-enable

### Fixed

- **Markdown feasibility checks use the assessment prompt**: markdown tracker runs were feeding `task-details.md` (an implement prompt) into the clarity agent, so the response was prose instead of the required JSON assessment and the parse always failed
- **Branch cleanup no longer destroys run records or user work**: `queue.db` now resolves through the nearest `.devintern-code` directory (same traversal as `.env`), `git clean` excludes that directory, and the database is kept out of git via `.git/info/exclude`. Uncommitted local changes are stashed with a labelled entry before feature-branch prep instead of being hard-reset away after a pull refusal

## [2.2.0] - 2026-07-31

The server-automation release: a single `devintern worker` daemon that picks up ready tasks, reacts to PR reviews, and reports on itself through a local dashboard — plus OS-level sandboxing for every agent spawn.

### Added

- **`devintern worker`: one daemon for unattended automation**. Replaces the standalone webhook server as the entry point for server-side runs: a worker-specific single-instance lock (manual CLI runs are never blocked), an automation-license gate checked at startup, an acquirer registry, and graceful `SIGINT`/`SIGTERM` shutdown. `--listen` folds the webhook server into the daemon; `devintern serve` remains as a deprecated alias. Mention-triggered automation is now permission-gated: the review or comment author must have push access (write/maintain/admin) to the repo, checked via the collaborators API and failing closed — previously any commenter on a public repo could direct the agent with an `@mention`
- **Polling mode — pick up ready tasks with no webhooks, on all seven trackers**: `devintern worker --query '<query>'` (or `WORKER_TASK_QUERY`) runs a detect-then-evaluate loop — a cheap per-tracker change detector answers "did anything change since the cursor", and only then does the worker re-run your query to find ready work. Detectors ship for all seven trackers: relative-window queries for Jira (JQL), Linear, GitHub Issues, and Azure DevOps (WIQL), the board-actions feed for Trello, the Events API with sync tokens for Asana, and an mtime scan for markdown. Work is deduped by (task key, updated stamp), so a failing task cannot loop every tick and re-enters only when the ticket actually changes; cursors persist per source, so a crash mid-tick re-detects on restart without double execution. Tasks run sequentially through the normal CLI pipeline as a subprocess (`WORKER_TASK_ARGS`, default `--create-pr`), so locks, licensing, transitions, PR creation, and run records all apply unchanged
- **Review polling on the agent's own PRs**: the worker watches the PRs it opened and runs `address-review` when a human requests changes or leaves new inline comments — no `@mention` needed on the agent's own work. Uses ETag conditional requests (304s are rate-limit-free), so watching many PRs at 60-second intervals stays cheap; closed and merged PRs are unwatched automatically, and one failing PR does not stop the others. On by default in polling mode with GitHub credentials, off under `--listen` where webhooks already deliver reviews
- **Repo-wide `@mention` sweep**: two since-cursor requests per tick (regardless of open-PR count) surface bot mentions on _any_ PR, not just the agent's own, feeding the same review pipeline the webhook server uses. Fork PRs without `maintainer_can_modify` are skipped with an explanatory comment, pushes stay fast-forward-only so a human moving the branch is never overwritten, and mentions predating the first worker start are not dug up. Requires a resolvable bot identity (GitHub App auth); dormant otherwise
- **Local observability dashboard**: `devintern dashboard` (or `devintern worker --ui`) serves run history, per-run stage timelines, and aggregate stats from `.devintern-code/queue.db` over a localhost JSON API, with the React UI bundled into the published package. Stores open read-only for the dashboard, so it reads safely alongside a live worker and standalone after it stops
- **Structured run records**: every task attempt now writes a run row plus per-stage records (feasibility verdict, implementation harness/duration/incomplete detection, auto-review iterations and approval, terminal outcome — succeeded / failed / deferred on usage limits / escalated / abandoned) and the created PR's repo, number, and URL. The implementation stage also stores an excerpt of the agent's own report, so the dashboard shows _what_ was implemented or why a run escalated. Recording is best-effort and never fails a run; stage detail is capped so transcripts cannot bloat the database
- **OS-level agent sandboxing**: every agent spawn can now be wrapped in an isolation layer via `AGENT_SANDBOX` (`.devintern-code/.env`, default `none`) or the per-run `--sandbox <name>` flag. Five providers: `native` (the harness's own built-in sandbox: Claude Code's sandboxed Bash tool, Codex's `--sandbox workspace-write`, zero install), `nono` and `srt` ([Anthropic Sandbox Runtime](https://github.com/anthropic-experimental/sandbox-runtime), process wrappers that work with any harness), `docker` ([Docker Sandboxes](https://www.docker.com/products/docker-sandboxes) via the standalone `sbx` CLI), and `smolvm` (microVM with in-VM browser support). `AGENT_SANDBOX=auto` picks the best available option (`native` > `nono` > `srt`; `docker`/`smolvm` need per-user setup and are never auto-selected) and warns once if nothing is available; an explicitly requested but unavailable or harness-incompatible provider fails the run instead of silently running unsandboxed. Tunable via `AGENT_SANDBOX_WRITABLE_PATHS`, `AGENT_SANDBOX_ALLOWED_DOMAINS`, and `AGENT_SANDBOX_NONO_PROFILE`.
- **`devintern sandbox` doctor command**: reports which providers are installed, the one-time setup steps each still needs, what `auto` would pick, and a "next run" line stating exactly what the current configuration will do (including a precise reason and non-zero exit code when the configured provider would make the run fail, so scripts and CI can gate on it).

- **Automatic merge-conflict resolution on the agent's PRs**: when a watched PR conflicts with its base branch, the worker merges the base in; conflicted merges are resolved by the agent (with a check that nothing is left unmerged before committing), then pushed without force. Failed resolutions abort the merge, comment on the PR, and retry only after the branch or base moves. Manual equivalent: `devintern resolve-conflicts <pr-url>`

- **`devintern worker init`**: guided server-automation setup. Prompts for the ready-tasks query and validates it against your tracker with a live dry run, chooses polling vs. webhook mode (generating a `WEBHOOK_SECRET` when needed), checks the automation license up front instead of failing on the first unattended poll, writes the `WORKER_*` configuration into `.devintern-code/.env`, and can emit a ready-to-install systemd service file

- **Comment-unlocked retries**: a task whose previous attempt was reported incomplete now re-runs when any new comment is posted on the ticket, not only when the description is edited. Deleting the bot's incomplete comment also unlocks a retry.
- **Retry-aware prompts**: re-runs tell the agent which attempt this is, why the previous attempt stopped (from run records), and which comments are new since then.
- **`--force` flag**: re-run a task locally even if a previous attempt was reported incomplete and the ticket is unchanged (manual use only; do not add to `WORKER_TASK_ARGS`).
- **Attempt numbers**: run records (`runs` table) now carry a per-task attempt number; branch probing also checks `origin/*` refs so fresh clones don't collide with a previous attempt's remote branch.

### Changed

- **Durable state moved to `.devintern-code/queue.db`**: the webhook queue database moves out of `/tmp/devintern-webhooks/queue.db` (wiped on every reboot); a one-time migration copies the legacy database on first start, and `WEBHOOK_QUEUE_DB` still overrides the location. The same database now also holds worker cursors, the agent PR registry, run records, and retry state. Add `.devintern-code/queue.db` to `.gitignore` if you whitelist the `.devintern-code` directory
- **`devintern serve` is deprecated** in favor of `devintern worker --listen`; the old command still works and prints a deprecation notice
- **Retry bookkeeping moved to `.devintern-code/queue.db`** (`task_retry_state` table). The old `incomplete-task-description.txt` marker under the output directory is no longer written or read; pre-existing files are ignored, so the first pickup after upgrading may re-run one previously-skipped task (it then posts a fresh incomplete comment and is gated again). Everything under `DEVINTERN_OUTPUT_DIR` is now purely a debug artifact.

### Fixed

- **Review fetch no longer shallows the project clone**: preparing the review worktree used `git fetch --depth=1`, which marks the entire repository shallow (`.git/shallow`) and silently breaks `merge-base` and merges in the user's own checkout. The fetch is now a normal incremental fetch; repos already shallowed (by older versions or CI checkouts) are unshallowed on demand before conflict-resolution merges
- **Webhook redeliveries no longer re-run a review**: GitHub delivery ids are recorded in a `processed_events` table and deduped, with retention independent of the event rows; startup also prunes expired dedupe ids and stale failed events

## [2.1.1] - 2026-07-13

### Added

- **Interactive `devintern init` wizard**: running `init` in a terminal now starts a guided setup that asks which task tracker you use, links directly to the provider's token-creation page plus the matching setup guide on devintern.com, and validates the connection (retry / edit / skip) before writing `.devintern-code/.env`. `--yes` / `--no-interactive` (or piped stdin) keeps the old template-scaffold behavior for scripted use
- **Sibling-config fast track**: if `.devintern-pm/.env` is already configured in the same project, `devintern init` detects it and offers to reuse those tracker credentials, skipping the tracker menu and credential prompts (only asking for steps the existing config doesn't cover) before still re-validating the connection. `devpm init` does the same in reverse, reading `.devintern-code/.env`

### Fixed

- **`AGENT_CLI_PATH` regression**: the init wizard was writing an active `AGENT_CLI_PATH=claude` line into generated env files, overriding the PATH-detection default. Generated files now ship it commented out again, matching the documented "leave unset" guidance

## [2.1.0] - 2026-07-11

### Added

- **Read-only analysis runs**: internal analysis-only agent spawns (feasibility/clarity check, story point estimation) now use the harness's native read-only or plan mode when the CLI can enforce one (claude-code, codex, cursor, grok, opencode), and are never combined with permission-skip flags. Harnesses without native enforcement keep the previous unattended behavior, and a failed constrained run falls back to it automatically. `AGENT_ANALYSIS_ALLOWED_TOOLS` (comma-separated, harness tool naming) extends the analysis tool allowlist, e.g. to MCP servers. devpm task generation applies the same policy

### Changed

- **Antigravity CLI harness**: `AGENT_HARNESS=antigravity` (binary `agy`) replaces the retired Gemini CLI integration. Headless runs use `agy -p` with optional `--dangerously-skip-permissions`. Legacy `AGENT_HARNESS=gemini` (and `agy`) still resolve to Antigravity with a deprecation warning; the dead `gemini` binary is not spawned. Prefer `AGENT_CLI_PATH` / `ANTIGRAVITY_CLI_PATH` / `AGY_CLI_PATH` over `GEMINI_CLI_PATH`. Antigravity has no headless read-only mode, so analysis runs use the default unattended path on this harness. Install: https://antigravity.google/docs/cli/install

### Fixed

- **Prompt delivery to agent CLIs**: the prompt is now passed on the command line (via each harness's prompt flag) instead of stdin, so TUI-first CLIs (grok, kimi, goose, qwen) no longer fail with "Device not configured" or hang waiting for a terminal in headless runs, and opencode no longer blocks on an unused stdin pipe
- **Partial commits from monorepo subdirectories**: automatic commits now stage the entire repository (`git add -A`) instead of only the launch directory, and a post-commit guard verifies the working tree is clean — sweeping hook-generated files into the commit, or failing loudly — so a run can no longer push a partial commit or open a PR missing most of the implementation

## [2.0.0] - 2026-07-09

The FSL release. The source is available under FSL-1.1-Apache-2.0, interactive use is free with no license or signup, and unattended automation is licensed via Supporter, Team, or Business plans.

### Added

- **Linear, GitHub Issues, Azure DevOps, and Asana trackers**: full lifecycle support (fetch, status transitions, implementation summary comments), bringing supported trackers to seven: Jira, Linear, Trello, Asana, Azure DevOps, GitHub Issues, and local markdown files
- **`--query` for Trello and Markdown trackers**: batch selection now works across all trackers (`--jql` remains as a deprecated alias)
- **Entitlement grace window**: when the license server is unreachable (network error or 5xx), a cached last-known-good entitlement is honored for 72 hours so an outage never blocks paying customers' automation

### Changed

- **License**: switched to the Functional Source License (FSL-1.1-Apache-2.0); each release converts to Apache-2.0 after two years
- **Licensing model (breaking)**: interactive runs no longer perform any license check; unattended execution (systemd, cron, CI, webhook server) requires an automation license (Supporter, Team, or Business). Pre-FSL product SKUs are no longer recognized; existing perpetual license holders receive equivalent entitlements

### Removed

- **14-day trial (breaking)**: interactive use is free forever and needs no trial; unattended automation is covered by the subscription's 30-day money-back guarantee instead

## [1.2.0] - 2026-06-01

### Added

- **Trello support**: Implement tasks from Trello cards (short link, full URL, or card ID)
  - Fetch card details and comments, post feasibility and implementation comments
  - Move cards between lists via `settings.json` (`inProgressStatus`, `prStatus`, `todoStatus`)
  - Set `TASK_TRACKER=trello` with `TRELLO_API_KEY` and `TRELLO_API_TOKEN`

- **Multi-tracker project settings**: Tracker-specific sections in `settings.json` (`jira`, `trello`, etc.)

- **Generic CLI flags**: `--query` replaces `--jql`; `--skip-comments` replaces `--skip-jira-comments` (legacy flags still work with deprecation warnings)

### Changed

- **Default `--max-turns`**: Implementation now defaults to **500** turns (was 25). Clarity checks still use 10 turns.

### Removed

- **`--no-agent` flag**: DevIntern always runs the full workflow (clarity check → agent → commit/PR) after fetching task details. Use `--skip-clarity-check` or `--no-git` when you need to limit automation scope.

### Fixed

- **Agent never ran by default**: Fixed a regression where the CLI checked `options.claude` after the flag was renamed to `--no-agent`, causing fetch-only exits with manual instructions.

- **Trello board ID lookup**: Settings keyed by board short link now resolve correctly when cards return the internal 24-character board ID.

## [2.3.0] - 2026-02-28

### Added

- **Estimation Mode**: New `--estimate` flag runs Claude to estimate story points for JIRA tasks
  - Fibonacci-scale estimates (1–21) with confidence level, reasoning, risks, and unclear areas
  - Auto-discovers and sets the story points field in JIRA
  - Posts rich estimation comment to JIRA; low-confidence estimates ask for more details
  - Skips tasks created less than 24 hours ago
  - Per-project `storyPointsField` override in `settings.json`
  - Example: `devintern --estimate --jql "project = PROJ AND status = 'To Do'"`

- **Smart Re-Estimation**: Re-estimates tasks updated since the last estimate
  - Compares issue `updated` timestamp against estimation comment date
  - Updates existing comment in place instead of creating duplicates

## [2.2.0] - 2026-02-28

### Added

- **Plan-Implementation Pipeline**: Detects when Claude creates a plan instead of implementing, then automatically re-runs Claude to implement it

- **Claude Subprocess Timeout**: Configurable timeout (default: 60 min, via `AGENT_HARNESS_TIMEOUT_MINUTES`) prevents queue blocking

### Changed

- **Webhook Review Flow**: Faster webhook responses, review iterations squashed into single commit, removed noisy reply comments

### Fixed

- **Worktree Branch Handling**: Fixed branch switching, stale worktree state, and recovery when Claude switches branches during review

## [2.1.0] - 2026-01-23

### Added

- **Automatic PR Self-Review Loop**: New `--auto-review` flag enables iterative self-improvement of PRs
  - Claude reviews its own PR diff and identifies issues by priority (critical/high/medium/low/info)
  - Automatically addresses medium+ priority issues in iterative cycles
  - Configurable max iterations (default: 5) via `--auto-review-max-iterations`
  - Saves review artifacts (feedback.json, prompts) to output directory for debugging
  - Integrated into webhook server via `WEBHOOK_AUTO_REVIEW=true`

- **Auto-Review Trigger Phrases**: Webhook server responds to simple trigger phrases in reviews
  - Supported phrases: "enhance", "improve", "polish", "refine", "clean up", "self-review", etc.
  - Example: Post a review with just `@devintern enhance` to trigger auto-review loop
  - Skips normal review flow and runs self-review directly

- **Exponential Backoff with Jitter**: All HTTP API calls now have robust retry logic
  - Automatic retries on 5xx errors and network failures
  - Exponential backoff (1s → 2s → 4s → 8s) with random jitter to prevent thundering herd
  - Configurable max retries (default: 3)

- **Detailed Issue Logging**: Auto-review loop now logs each issue with priority and location
  - Format: `[priority] (file:line): issue description`
  - Makes it easy to see what issues will be addressed in each iteration

### Changed

- **Webhook Auto-Review Flow**: Restructured to validate hooks and batch changes before pushing
  - Runs pre-push hook validation locally before any push
  - Auto-review runs with `skipPush: true` to accumulate all improvements
  - Re-validates hooks after auto-review changes
  - Single push at the end with all review fixes and auto-review improvements

## [2.0.0] - 2025-12-24

### Breaking Changes

- **Bun Runtime Required**: The tool now requires [Bun](https://bun.sh) runtime instead of Node.js
  - Install via `bun install -g @devintern/code` (not npm)
  - Run directly via `bunx @devintern/code` or after global install

### Added

- **Webhook Server for Automated PR Reviews**: New `serve-webhook` command that automatically addresses PR review feedback
  - Listens for GitHub webhook events and processes `changes_requested` reviews when bot is mentioned
  - SQLite-based persistent queue (`bun:sqlite`) for crash-resilient processing with automatic recovery on restart
  - Dedicated worktree at `/tmp/devintern-review-worktree/` provides isolation from main repository
  - Automatically detects and installs project dependencies (supports bun, pnpm, npm, yarn, poetry, uv, pip)
  - Commits attributed to GitHub App bot account (`app-name[bot]`) for clear audit trail
  - Fetches complete review context including all comments and conversation threads
  - Posts implementation summaries as PR review replies
  - Configurable via `WEBHOOK_PORT`, `WEBHOOK_SECRET`, and other environment variables

- **Address-Review Command**: Manual PR review processing via `devintern address-review <pr-url>`
  - Handles single PR review on-demand without running webhook server
  - Uses same worktree isolation and dependency installation as webhook server

### Changed

- **Review Worktree Location**: Moved from `.devintern-code/review-worktree/` to `/tmp/devintern-review-worktree/`
  - Better isolation from main repository
  - Automatic cleanup of stale worktree registrations from old paths

- **Optimized Worktree Operations**: Improved performance for worktree preparation
  - Shallow clone with `--depth 1` for faster initial setup
  - Simplified preparation logic with reduced error noise
  - Single reusable worktree instead of per-PR worktrees

### Fixed

- **Fetch All PR Review Comments**: Now fetches all comments from the PR, not just the latest review
  - Ensures Claude sees complete review context
  - Handles pagination for PRs with many comments

- **Stale Worktree Registration Handling**: Gracefully handles orphaned worktree entries
  - Automatically unregisters worktrees pointing to non-existent directories
  - Prevents "fatal: is already checked out" errors

### Technical

- **Dependencies**: Added `bun:sqlite` for persistent queue (bundled with Bun runtime)
- **Build Process**: Updated `build.ts` to target Bun runtime
- **Documentation**: Updated README.md, USAGE.md, and CLAUDE.md to reflect Bun requirement

## [1.3.1] - 2025-12-23

### Added

- **Automatic Target Branch Detection**: Extract target branch from JIRA task descriptions
  - Add "Target branch: develop" (or "Base branch:" or "PR target:") to task description
  - Supports markdown formatting: `**Target branch**: develop`, `## Target branch: develop`, etc.
  - Falls back to `--pr-target-branch` CLI option when not specified
  - Perfect for server automation where different tasks target different branches

## [1.3.0] - 2025-12-18

### Added

- **GitHub App Authentication**: Organizations can now use GitHub Apps for PR creation instead of individual personal access tokens
  - Each organization creates their own GitHub App for centralized control
  - Fine-grained permissions: only requires Contents (Read) and Pull requests (Read and write)
  - No individual tokens needed - the App authenticates itself
  - Centralized audit trail - all actions show as coming from the App
  - Supports two private key formats:
    - File path: `GITHUB_APP_PRIVATE_KEY_PATH=/path/to/key.pem`
    - Base64-encoded: `GITHUB_APP_PRIVATE_KEY_BASE64=...` (useful for CI/CD)
  - JWT-based authentication with automatic installation token caching
  - Falls back gracefully if App is not installed on a repository
  - **Auto-detected Git author**: Commits are automatically attributed to the GitHub App's bot account (e.g., `my-app[bot]`)

### Changed

- Updated documentation across all markdown files with GitHub App setup instructions
- `GITHUB_TOKEN` takes precedence over GitHub App credentials when both are configured

## [1.2.0] - 2025-11-28

### Added

- **Comment Filtering**: Automatically filter out @devintern/code's own automated comments when fetching task context
  - Prevents context pollution by excluding previous assessment/implementation comments
  - Ensures Claude only sees genuine user and stakeholder feedback
  - Handles all JIRA comment formats: string, rendered HTML, and Atlassian Document Format (ADF)
  - Uses three unique markers to identify automated comments:
    - "Implementation Completed by @devintern/code"
    - "Automated Task Feasibility Assessment"
    - "Implementation Incomplete"
  - Logs number of filtered comments for transparency
  - Comprehensive test coverage with 22 new tests

- **Automatic Git Pull**: Pull latest changes from remote before starting task processing
  - Ensures local repository is up-to-date before creating feature branches
  - Prevents merge conflicts from stale local branches
  - Fetches and pulls from remote origin automatically

- **Automatic JIRA Status Transitions**: Enhanced workflow automation with status transitions
  - **Start Transition**: Automatically move task to "In Progress" when starting implementation (if configured via `inProgressStatus`)
  - **Success Transition**: Automatically move task to review status after PR creation (if configured via `prStatus`)
  - **Failure Transition**: Automatically move task back to "To Do" if implementation fails (if configured via `todoStatus`)
  - Per-project configuration via `settings.json`:
    ```json
    {
      "projects": {
        "PROJ": {
          "inProgressStatus": "In Progress",
          "todoStatus": "To Do",
          "prStatus": "In Review"
        }
      }
    }
    ```
  - Smart status transition detection based on available JIRA workflows

- **Incomplete Implementation Handling**: Better handling when Claude cannot complete a task
  - Posts detailed incomplete implementation comments to JIRA
  - Includes possible reasons for incompletion (clarity, scope, blockers)
  - Provides actionable recommendations for task improvements
  - Duplicate prevention: Skips posting if same task description already has incomplete comment
  - Transitions task back to "To Do" status (if configured)
  - Saves task description for duplicate detection on retry

- **Auto-Commit Recovery**: Automatically commit/amend changes when Claude forgets
  - Detects when Claude makes changes but doesn't commit them
  - Prompts user to auto-commit or amend previous commit
  - Helps recover from interrupted workflows
  - Includes clear git amend instructions in push hook prompts

### Fixed

- **Lock File Cleanup**: Release PID lock file on all exit paths
  - Fixed issue where lock file wasn't cleaned up on early exits (e.g., missing env vars)
  - Lock file now properly released during error conditions, SIGINT, SIGTERM, and uncaught exceptions
  - Prevents stale locks from blocking subsequent runs

- **Status Transition Timing**: Move "In Progress" transition to after clarity assessment
  - Prevents marking tasks as "In Progress" when they fail the clarity check
  - Only transitions to "In Progress" after confirming task is implementable
  - More accurate workflow state management

### Technical

- **Test Coverage Expansion**: Added 22 comprehensive comment filtering tests
  - Tests for all three comment formats (string, HTML, ADF)
  - Edge case handling (null, undefined, empty, malformed bodies)
  - Marker uniqueness verification
  - All 99 tests passing across 5 test suites
- **Improved Error Handling**: Better batch processing resilience with continue-on-error strategy
- **Enhanced Logging**: More detailed git operation logging with verbose mode

## [1.1.1] - 2025-11-25

### Added

- **Instance Lock Mechanism**: Prevent multiple instances from running simultaneously in the same directory
  - Lock file created in `.devintern-code/.pid.lock` when instance starts
  - Automatic detection and cleanup of stale locks from crashed processes
  - Graceful cleanup on process termination (SIGINT, SIGTERM, uncaught exceptions)
  - Added to `.gitignore` to prevent committing lock files
  - Comprehensive test suite with 6 test scenarios using Bun's native test runner
  - Tests run in isolated temporary directories to enable parallel execution

### Technical

- Migrated lock manager tests to use Bun's native `bun:test` API for better integration
- Added test isolation for CLI tests to prevent lock conflicts during parallel test execution
- All 35 tests pass consistently with full parallel execution support

## [1.1.0] - 2025-11-25

### Added

- **Init Command**: New `devintern init` command for easy project setup
  - Creates `.devintern-code/` folder with project-specific configuration
  - Generates `.env` file for JIRA credentials
  - Creates `.env.sample` template with all configuration options
  - Creates `settings.json` for per-project settings
  - **Automatic .gitignore Protection**: Automatically adds `.devintern-code/.env` and `.devintern-code/.env.local` to `.gitignore` to prevent credential leaks

- **Per-Project Settings**: New `settings.json` configuration file for project-specific behavior
  - Configure different PR status transitions for different JIRA projects
  - Example: `{"projects": {"PROJ": {"prStatus": "In Review"}, "ABC": {"prStatus": "Code Review"}}}`
  - Automatically extracts project key from task key (e.g., "PROJ-123" → "PROJ")
  - Per-project configuration takes precedence over global environment variables

- **Enhanced Environment Configuration**: Improved configuration loading with priority order
  1. Custom path (via `--env-file`)
  2. **Project-specific** (`.devintern-code/.env`) - NEW
  3. Current working directory (`.env`)
  4. Home directory (`~/.env`)
  5. Tool installation directory

- **Comprehensive Test Suite**: Added 29 unit tests for reliability
  - Settings management tests (8 tests)
  - CLI argument handling tests (21 tests)
  - All tests organized in `tests/` directory
  - Full TypeScript type coverage including tests

### Changed

- **JIRA PR Status Configuration**: Moved from environment variable to `settings.json`
  - `JIRA_PR_STATUS` environment variable deprecated in favor of per-project configuration
  - Each JIRA project can now have its own status workflow
  - Removed `JIRA_PR_STATUS` from `.env.sample` template

- **CLI Architecture**: Improved command-line argument handling
  - Fixed issue where `init` command conflicted with task key parsing
  - Task keys like "DISCO-123" now work correctly alongside subcommands
  - Early detection of `init` command to avoid Commander.js conflicts

### Dependencies

- Added `@types/bun` for better test type safety

## [1.0.1] - 2025-08-18

### Fixed

- **Git Branching**: Fixed issue where feature branches were always created from main/master instead of respecting the `--pr-target-branch` parameter
  - Feature branches now correctly branch from the specified target branch (e.g., `develop`)
  - Ensures proper git history when creating PRs to non-main branches
  - Updated `createFeatureBranch` function to accept and use the base branch parameter

## [1.0.0] - Initial Release

### Added

- **JIRA Task Processing**: Comprehensive JIRA task fetching with complete context
  - JIRA REST API v3 integration with comprehensive error handling
  - Supports both rendered HTML and Atlassian Document Format content
  - Fetches complete context including subtasks, parent tasks, epics, and linked issues
  - Handles authentication edge cases and API token formats
- **Batch Processing**: Process multiple JIRA tasks sequentially with robust error handling
  - Multiple task keys: Process multiple specific tasks `devintern PROJ-123 PROJ-124 PROJ-125`
  - JQL query support: Full JIRA Query Language support with complex conditions `--jql "project = PROJ AND status = 'To Do'"`
  - Custom field queries: Support for custom fields like `cf[10016] <= 3`
  - Complex filtering: Status, priority, labels, assignee, and date-based filtering
  - Error isolation: Failed tasks don't stop processing of remaining tasks
  - Progress tracking: Real-time progress updates with task indexing ([1/5], [2/5], etc.)
  - Batch summary: Final report showing successful and failed tasks with error details
- **Claude AI Integration**: Automatic implementation using Claude Code
  - Spawns Claude Code as subprocess with enhanced permissions (`-p --dangerously-skip-permissions`)
  - Real-time output streaming to user while capturing for JIRA posting
  - Detects completion status and max-turns errors
  - Posts rich-text implementation summaries back to JIRA using Atlassian Document Format
  - Clarity assessment prompts for feasibility checking
- **Pull Request Creation**: Automatically create PRs on GitHub or Bitbucket after successful implementation
  - Smart repository detection: Automatically detects GitHub/Bitbucket platform and workspace from git remote URL
  - GitHub integration: Full GitHub API integration with personal access token authentication
  - Bitbucket integration: Complete Bitbucket API integration with app password authentication
  - Automatic workspace detection: No need to manually configure Bitbucket workspace
  - Rich PR content: PR descriptions include Claude's implementation details, JIRA task context, and acceptance criteria
  - PR title format: Uses `[TASK-KEY] Task Summary` format for consistency
- **Git Automation**: Seamless git workflow integration
  - Creates feature branches with consistent naming: `feature/{task-key-lowercase}`
  - Handles existing branch scenarios gracefully
  - Automated commit messages include task context
  - Main branch detection: Automatically switches to main/master branch before creating feature branches
  - Integrates with Claude Code workflow for seamless development
- **Dynamic File Management**: Smart output file handling for batch processing
  - Dynamic naming prevents file conflicts with pattern `{base-name}-{task-key-lowercase}.md`
  - Separate files for each task enable parallel review
  - Configurable output directory via `DEVINTERN_OUTPUT_DIR` environment variable
- **Comprehensive CLI Interface**: Full-featured command-line interface
  - `--jql` for JQL query-based batch processing
  - `--create-pr` to automatically create pull requests
  - `--pr-target-branch` to specify target branch (default: main)
  - `--no-agent` to skip Claude execution (formatting only)
  - `--no-git` to skip branch creation
  - `--skip-clarity-check` to bypass feasibility analysis
  - `--no-auto-commit` to skip automatic commits
  - `--claude-path` and `--max-turns` for Claude configuration
  - `-v` for verbose logging
  - `--env-file` for custom environment file path
- **JIRA Status Automation**: Automatic task status transition after successful PR creation
- **Rich Text Processing**: Advanced content format conversion
  - Converts JIRA's Atlassian Document Format to readable text
  - Smart link detection for external resources
  - HTML to Markdown conversion for Claude consumption
  - Creates structured prompts with task context, related issues, and linked resources
- **Comprehensive Environment Configuration**:
  - Multi-location `.env` file loading (current directory, home directory, installation directory)
  - Custom environment file path with `--env-file`
  - Required: `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`
  - Optional: `GITHUB_TOKEN` or GitHub App (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`), `BITBUCKET_TOKEN`, `DEVINTERN_OUTPUT_DIR`

### Technical Architecture

- **Modular TypeScript Architecture**: Optimized for Bun runtime during development and Node.js for distribution
- **Core Components**:
  - Main entry point (`src/index.ts`) with Bun shebang and CLI orchestration
  - JIRA Client (`src/lib/jira-client.ts`) with comprehensive API integration
  - Task Formatter (`src/lib/task-formatter.ts`) for Atlassian Document Format conversion
  - Utilities (`src/lib/utils.ts`) for git operations and file handling
  - Comprehensive type definitions (`src/types/`) for all data structures
- **Runtime Strategy**: Bun for fast development, Node.js-compatible bundled output for npm distribution
- **Modular PR Client Architecture**: Abstract base class with platform-specific implementations
- **Repository Platform Detection**: Intelligent parsing of git remote URLs for GitHub and Bitbucket
- **Token Authentication**: Secure API authentication with proper error handling
- **Type Safety**: Full TypeScript support for all functionality including batch processing
- **Error Handling and Validation**:
  - Comprehensive environment validation
  - JIRA API authentication testing
  - Claude CLI path resolution across platforms
  - Graceful degradation when optional features fail

### Workflow

Complete workflow orchestration: fetch → format → git → claude → commit → jira

1. **Fetch**: Retrieve JIRA task details including description, comments, linked resources, and related work items
2. **Format**: Convert JIRA data into Claude-readable markdown format with comprehensive context
3. **Branch**: Create feature branch named `feature/{task-key}`
4. **Assess**: Run optional clarity check to validate task implementability
5. **Implement**: Execute Claude Code with formatted task details and enhanced permissions
6. **Commit**: Automatically commit changes with descriptive message
7. **Push**: Push feature branch to remote repository (when creating PRs)
8. **PR Creation**: Optionally create pull requests on GitHub or Bitbucket
9. **Status Transition**: Automatically transition JIRA task status after successful PR creation (if configured)
10. **Report**: Post implementation summary back to JIRA task

### Installation & Usage

- **Global Installation**: `bun install -g @devintern/code` or `bunx @devintern/code`
- **Single Task**: `devintern PROJ-123`
- **Multiple Tasks**: `devintern PROJ-123 PROJ-124 PROJ-125`
- **JQL Queries**: `devintern --jql "project = PROJ AND status = 'To Do'"`
- **With PR Creation**: `devintern PROJ-123 --create-pr`
