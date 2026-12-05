# AGENTS.md

Guidance for coding agents working on `@getdevintern/code`. Repo-wide rules (Bun-only tooling, lint, format, docs) are in the root [AGENTS.md](../../AGENTS.md).

## Project Overview

`@getdevintern/code` - AI tool for automatically implementing JIRA tasks using Claude Code. Supports single/batch task processing via JQL queries, fetches JIRA details, formats for Claude, and automates git workflow + PR creation.

## Architecture

### Key Workflows

**JIRA Task Processing:**

1. Fetch JIRA details → 2. Transition to "In Progress" → 3. Create `feature/{task-key}` branch → 4. Run clarity check → 5. Execute Claude → 6. Commit changes → 7. Create PR (optional) → 8. Auto-review loop (optional) → 9. Post summary to JIRA

**Auto-Review Loop** (with `--auto-review` flag):

1. Fetch PR diff → 2. Run Claude to review code (JSON feedback) → 3. Parse feedback by priority → 4. Address critical/high/medium issues → 5. Commit & push fixes → 6. Repeat up to N iterations (default: 2, from `--auto-review-iterations` / `AUTO_REVIEW_ITERATIONS`) or until approved

**PR Review Handling:**

1. Webhook receives review → 2. Check bot mention → 3. Queue review → 4. Switch worktree to PR branch → 5. Fetch comments → 6. Run Claude → 7. Commit fixes → 8. Push & reply

### Module layout (`src/lib`)

Organize **context-first, provider-second**: top-level folders name a bounded context (what the capability _is_), and provider folders appear inside a context only where that provider genuinely multiplies.

This repo has two independent provider axes — task trackers and code hosts — and two change vectors: capability work and provider work. A single-axis tree always fails one of them. The commit history is provider-divergent and GitLab-heavy, so provider code should be co-located at the leaf, while neutral contracts stay discoverable at the context root.

Rules:

- **Top level = context, not vendor.** Never `lib/github/` — `github` is both a task tracker (`trackers/github/`) and a code host (`code-host/github/`).
- **Provider folder only at ≥3 files** in that context; below that, keep `github-*.ts` siblings next to the neutral contract.
- **Neutral contracts + shared helpers live at the context root** (`code-host/provider.ts`, `code-host/shared.ts`), never inside a provider folder — this also avoids `import/no-cycle`.
- **Provider-neutral capabilities stay concern-based** (`relay`, `worker`, `state`, `observability`, review orchestration) and earn provider folders only if they grow them.
- **One primary export per file.** `pr-client.ts` was split one-class-per-file into `code-host/`; `worker/schedule.ts` (3 classes) and `state/run-retry.ts` (2 classes) are within the `max-classes-per-file` budget and can be split further if they grow.

Current layout (context-first, provider-second; extends the `trackers/<provider>/` and `workspace/` precedent):

```
lib/
  code-host/                 # context
    provider.ts              # neutral contract: CodeHostProvider, CodeHostRepository, …
    shared.ts                # PRInfo/PRResult, title/body builders, label parsing
    base-client.ts  manager.ts  index.ts
    ci-provider.ts  review-provider.ts  review-provider-factory.ts  change-origin.ts
    github/                  # PR client, review adapter, CI provider, reviews, push probe, app auth, webhook
    gitlab/                  # MR client, review adapter, CI provider, reviews, webhook(+admin)
    bitbucket/               # PR client
  trackers/                  # client.ts / manager.ts / capabilities.ts at the root + <provider>/ dirs
  acquirers/  review/  relay/  worker/  state/  observability/
  task/  agent/  config/  init/  automation/
  utils.ts  lock-manager.ts  # cross-cutting low-level helpers kept at the lib root
```

### Configuration

**Where configuration and state live:** everything is under the workspace home (`~/.devintern`, `DEVINTERN_WORKSPACE_DIR` overrides); a checkout's `.devintern-code/` is never written or read at runtime. `devintern init` registers a checkout as a `manual_only` `[[repos]]` entry (by `origin`, or by `path` without a hosted remote) with its env in `~/.devintern/env/<repo>.env`. Manual runs in a registered checkout resolve the entry (`workspace/manual-run.ts`) and get the same env layers as a worker task. Legacy checkouts are migrated automatically on first run (`workspace/migrate-checkout.ts`; the worker copies committed `settings.json` tracker sections from every worktree it prepares). State: queue DB `~/.devintern/state/queue.db` (`WEBHOOK_QUEUE_DB` overrides), sign-in/license/relay/GitHub App records `~/.devintern/state/code/`, run locks `~/.devintern/locks/{checkouts,tasks}/` (per-ticket locks are shared by manual and worker runs; a worker task that loses one exits `WORKTREE_BUSY_EXIT_CODE` = deferred).

**Environment Variables (`~/.devintern/.env`, `~/.devintern/env/<repo>.env`, `[repos.env]`):**

- `TASK_TRACKER` - Task tracker type: `jira` (default), `linear`, `github`, `gitlab`, `azure-devops`, `asana`, `trello`, or `markdown`
- `ASANA_API_TOKEN` - Asana personal access token (required when `TASK_TRACKER=asana`); optional `ASANA_DEFAULT_PROJECT_GID`, `ASANA_STORY_POINTS_FIELD`
- `AZURE_DEVOPS_ORG`, `AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_PROJECT` - Azure DevOps credentials (required when `TASK_TRACKER=azure-devops`)
- `LINEAR_API_KEY` - Linear personal API key (required when `TASK_TRACKER=linear`)
- `GITHUB_REPO` - Target `owner/repo` for GitHub Issues (required when `TASK_TRACKER=github`; requires `GITHUB_TOKEN`, App credentials cannot substitute)
- `GITHUB_STATUS_LABELS` - Optional comma-separated mutually-exclusive status label names for GitHub transitions
- `GITLAB_TOKEN`, `GITLAB_PROJECT`, `GITLAB_BASE_URL` - GitLab credentials (required when `TASK_TRACKER=gitlab`; base URL optional, defaults to https://gitlab.com)
- `GITLAB_STATUS_LABELS` - Optional comma-separated mutually-exclusive status label names for GitLab transitions
- `DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST`, `GITLAB_CODE_HOST_URL`, `GITLAB_CODE_HOST_TOKEN` - Opt-in GitLab merge-request creation, independently configured from the task tracker
- `GITLAB_CODE_HOST_ALIASES`, `GITLAB_CODE_HOST_CA_FILE`, `GITLAB_CODE_HOST_PROXY` - Optional Self-Managed SSH aliases, custom CA bundle, and proxy
- `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` - JIRA credentials
- `TRELLO_API_KEY`, `TRELLO_API_TOKEN` - Trello credentials (required when `TASK_TRACKER=trello`)
- `TRELLO_DEFAULT_BOARD_ID` - Optional Trello board ID for settings lookup and status transitions
- `GITHUB_TOKEN` - Personal / interactive GitHub PAT (required for `TASK_TRACKER=github`; enough for free CLI PRs and own-PR review polling)
- `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY_PATH` or `GITHUB_APP_PRIVATE_KEY_BASE64` - Advanced no-relay/air-gapped customer-owned GitHub App (`@mention` identity, direct `webhook serve`, and `slug[bot]` commits). Relay-backed workspaces use `GITHUB_TOKEN` locally and the central DevIntern AI App for events. See https://devintern.com/pricing/
- `BITBUCKET_TOKEN` - Bitbucket auth
- `PR_LABELS` - Optional comma-separated labels applied to created PRs (GitHub only). Set per repo in workspace.toml (`pr_labels`) for fleet mode
- `PR_ATTRIBUTION` - Optional toggle for the DevIntern footer on created PR/MR bodies (on by default). Set per repo in workspace.toml (`pr_attribution`) for fleet mode
- `WEBHOOK_SECRET` - GitHub webhook verification
- `DEVINTERN_OUTPUT_DIR` - Output directory (default: `/tmp/devintern-tasks`)
- `DEVINTERN_HARNESS_LOGS` - Per-execution agent transcripts under `<workspace>/logs/harness/` (on by default; `0` disables). Set by `lib/observability/harness-logs.ts`; every `spawnAgent` call attaches a sink
- `DEVINTERN_HARNESS_LOG_RETENTION_DAYS` / `DEVINTERN_HARNESS_LOG_MAX_FILES` / `DEVINTERN_HARNESS_LOG_MAX_TOTAL_MB` - Retention window (default 30 days), file cap (default 500), and directory byte budget (default 256 MB) for harness logs
- `DEVINTERN_HARNESS_LOG_MAX_FILE_MB` - Per-transcript body cap (default 10 MB); a longer run is truncated with a footer marker
- `[reporting] auto_report` in `workspace.toml` (not an env var; there is deliberately no env override) - Opt-in automatic DevIntern defect reports for failed task runs, off by default; parsed by `lib/workspace/reporting-settings.ts`, read per failure so edits apply live. `lib/report/failure-analysis.ts` classifies the caught error locally (defect only for engine programming errors whose innermost frame is DevIntern code); `lib/report/auto-report.ts` sends confirmed defects through the `devintern report` intake with environment + evidence only, dedupes by signature via the report spool, and runs one analysis at a time per process (concurrent task failures queue, bounded by timeout + grace). Hooked in `handleTaskFailure` (`lib/task/defect-report.ts`) after tracker feedback; the outcome is a `defect_report` run stage. `[reporting] contact_email` supplies the contact for anonymous reports. Attribution depends on `build.ts` shipping `dist/index.js.map` (Bun applies it to stack traces); unmapped `dist/` frames are inconclusive, and minified function names are dropped from frames and signatures
- `AGENT_SANDBOX` - OS-level sandbox for spawned agent processes: `none` (default), `auto`, `native`, `nono`, or `docker`; overridden per-run by the `--sandbox <name>` CLI flag. Run `devintern sandbox` for a doctor report (detected providers, setup steps, what `auto` would pick, and the nono pack status per harness chain entry)
- `AGENT_SANDBOX_WRITABLE_PATHS` - Extra paths (beyond the project workspace) the sandbox allows writes to
- `AGENT_SANDBOX_ALLOWED_DOMAINS` - Extra network allowlist entries for sandbox providers that restrict egress (e.g. `nono`, `docker`)
- `AGENT_SANDBOX_NONO_PROFILE` - Overrides the `nono` provider's isolation profile

**Tracker settings (`[trackers.<tracker>.projects.<KEY>]` in `workspace.toml`):**

Parsed by `src/lib/workspace/tracker-settings.ts` into the `ProjectSettings` shape (snake_case keys → camelCase fields: `in_progress_status` → `inProgressStatus`, and so on). `loadProjectSettings()` returns only these; a repository's `settings.json` is not read (pipelines come only from workspace `pipeline_file`s).

```toml
[trackers.jira.projects.PROJ]
in_progress_status = "In Progress"
todo_status = "To Do"
pr_status = "In Review"
story_points_field = "customfield_10016"
```

Everything under the output directory is a write-only debug artifact. Durable state (webhook queue, worker cursors, run records, retry state, addressed PR feedback, actioned tickets) lives in the workspace `queue.db`. The retry gate (`src/lib/retry-gate.ts`) skips a task only when a previous attempt was reported incomplete and neither the description nor the comments changed since (`--force` bypasses).

## Key Implementation Details

- **Runtime**: Bun (required for bun:sqlite in webhook queue)
- **Git branches**: `feature/{task-key-lowercase}` naming convention
- **Claude execution**: Spawns subprocess with `-p --dangerously-skip-permissions` for implementation; internal analysis-only spawns (clarity check, estimation) currently use the same unattended path (`PREFER_READONLY_ANALYSIS` is off in `lib/analysis-mode.ts` — harness ask/plan modes often return unusable stdout). The read-only prefer + fallback path is kept for re-enable later
- **JIRA integration**: Posts summaries in Atlassian Document Format
- **Webhook isolation**: Sequential queue + branch-scoped worktrees at `<tmpdir>/devintern-review-<uid>/devintern-review-worktree-<branch>-<repo-hash>/` (the hash of the git common dir keeps repositories that share a branch name apart; `DEVINTERN_REVIEW_WORKTREE_PATH` overrides the base). The per-user parent is created 0700 and refused when it is a symlink or someone else's (`lib/utils/review-worktree-location.ts`); an existing worktree path that is a symlink or another user's is refused instead of reused or removed. Cleanup also removes this user's long-idle worktrees at the legacy `/tmp/devintern-review-worktree-*` location
  - One worktree per PR branch (reused across reviews of the same branch). Worker PR jobs (`pr_worktree` supervisor class) run in parallel per repo, so each prepared worktree carries a lease file (`<base>.leases/<name>.json`, `{pid, startedAt, heartbeatAt}`, `lib/utils/review-worktree-lease.ts`) until `Utils.releaseReviewWorktree` / `removeReviewWorktree` or process exit. Cleanup skips leased worktrees and prunes idle ones oldest-first to `max(max_concurrency_per_repo, 2)` per repo plus anything idle > 24 h. Worker PR-job CLI subprocesses start from `<workspace>/worktrees/<repo>/pr-jobs` (`RepoManager.ensurePrJobWorktree`, detached at the fetched default branch), never the automation-owned `base` checkout, so they start from the default branch
  - Shared git metadata steps (`worktree add/remove/prune`, `branch -D`, shared `config` writes) on one repository run under `withRepoGitLock` (`lib/utils/repo-git-lock.ts`, `<git-dir>/devintern-meta.lock`, cross-process, holder heartbeat, stale takeover on dead pid or stale heartbeat). `RepoManager` and `prepareReviewWorktree` both use it; never nest it. Network fetches stay outside it (`RepoManager.fetch` only queues in-process and retries on ref-lock contention). Lease files are created atomically (temp file + `link`), so of two jobs on one branch exactly one wins. Bot commit identity goes to per-worktree config (`setWorktreeGitIdentity`, which returns a handle for `restoreWorktreeGitIdentity`); only when per-worktree config cannot be enabled does it fall back to `--local`, and the restore then puts the prior values back
  - Branch scoping is also a safety property: the bare base path (`…/devintern-review-worktree`) is what project test suites target, so a PR whose own tests call `prepareReviewWorktree` (e.g. devintern reviewing its own PRs) can never delete the worktree the review is running in
  - Automatically cleans up stale worktree registrations from old paths (e.g., `.devintern-code/review-worktree/`)
- **Git HTTPS credentials** (`lib/utils/git-credentials.ts`): network git commands (`executeGitCommand`, auto-review fetch/push, the doctor `ls-remote`) get a URL-scoped `credential.<host>.helper` through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n` env config that prints `$GITHUB_TOKEN` (or the GitLab code-host token). Added only when git has no helper for that URL; the token never enters argv, URLs, or `.git/config`. Spawn git for a network op without it and a blank box fails with "could not read Username"
- **Git commit identity** (`lib/utils/git-identity.ts`): every commit-creating git command through `executeGitCommand` (`commit`, `merge`, `rebase`, `cherry-pick`, `revert`, `am`, `pull`, `stash`) gets only the `GIT_AUTHOR_*`/`GIT_COMMITTER_*` fields git lacks for that checkout (env, `-c user.*`, and every config scope count as configured and are never overridden). Source order: `DEVINTERN_GIT_AUTHOR_NAME`/`_EMAIL` (from `[workspace]`/`[[repos]]` `git_author_*` via `buildRepoEnv`), the `GITHUB_TOKEN` user (`GET /user`, noreply email) or GitLab code-host token user, cached in `state/code/git-identity.json` by token digest, then `DevIntern <devintern@users.noreply.github.com>` with one warning. Never HEAD's author, never written to git config. `primeAgentCommitIdentity` hands the same env to agent spawns via `harnessSpawnEnv`. `classifyCommitConfigError` turns identity/signing failures into `configError` (no `hookError`), so the hook-fixer agent never runs for them and the halt reason names the fix
- **Dependency installation**: Auto-detects package managers (bun/pnpm/npm/poetry/etc.) when preparing worktrees
- **Prompt catalog**: Role prompts (clarity, estimation, review, fix) live in `prompts/<stage>.md` with lightweight frontmatter, loaded by `src/lib/prompts/loader.ts`. Override via `DEVINTERN_PROMPTS_DIR`, `~/.devintern/prompts/<repo>/`, or `~/.devintern/prompts/` (review/fix/merge-safety stay bundled-only); lint with `bun run lint:prompts` (part of `bun run lint`)
- **Base-commit checks in prompts**: agents run sandboxed, where `.git/worktrees` is read-only and worktree-root dotfiles are `/dev/null` mounts (`SANDBOX_PLACEHOLDER_PATHS`), so `git worktree add` and `git stash -u` fail, and the stash stack is shared with the user and other tasks. Any prompt that asks an agent to compare against the base revision must point at `git archive <sha> | tar -x -C "$TMPDIR/…"` (see `IMPLEMENTATION_OUTCOME_INSTRUCTIONS` in `lib/agent/implementation-outcome.ts`) and forbid stash, checkout and reset in the task worktree
- **Notification center** (`src/lib/notifications/`): `notifications` / `notification_mutes` tables in `queue.db`. Rules fire from `RunStore.finishRun` (`run-rules.ts`: escalated, retries_exhausted, automation_broke, work_spawned + child rollup, pr_auto_merged, auto-resolve on success), `WorkerState` PR register/close (`event-rules.ts`: pr_opened, escalation resolve), `AutomationStateStore.recordSourceStatus` (source_unhealthy), and `InjectedTaskStore` enqueue/defer exhaustion. Emits with an open `group_key` fold into one row (count++, resurface); the same run re-emitting only refreshes. Every rule is wrapped in `safely()`: a notification failure is logged, never thrown into a run. Dashboard API: `lib/observability/dashboard-notifications.ts` (`/api/notifications…`)
- **Outcome classes** (`src/lib/state/run-outcome.ts`): non-successful runs record `outcome_class` (`review_hold` / `agent` / `internal` / `environment`), `failure_stage`, `failure_cause`, and `work_status`/`work_ref` (saved branch, kept worktree, discarded). Classify where the failure is known: `noteRunFailure()` at a catch site or step halt (first note wins), or the `failure` default passed to `finishTaskRun` / `endRun` / `RunStore.finishRun`. A noted cause turns the outcome reason into `<stage>: <cause>`; a default without a cause keeps the caller's reason (keep it that way for prefix-matched reasons such as `pushed but PR creation failed:`). `internal` runs raise `internal_error` (grouped by stage + normalized cause, resolved once every rolled-up task's latest run succeeded) and `environment` runs raise `source_unhealthy`; neither raises `escalated` / `retries_exhausted`
- **Relay worker identity** (`lib/relay/worker-identity.ts`, `lib/relay/connect-worker.ts`): every workspace registers its own relay identity (`POST /v1/worker/register`, bound to its relay token) on `worker connect` and at worker startup, claiming the registrations in `relay.json` (`githubRepositories`, `gitlabRepositories`, `sources`). The relay routes an owned registration's envelopes to its owner only; `workerId`/`takeover` ride on every connect action, and a 409 `registration_owned_by_other_worker` becomes `RelayOwnershipConflictError` → a `failed` outcome with `conflicts`. All of an account's relay partitions share one seq space, so the existing `relay:<url>` cursor stays valid; a worker with no cursor starts at `worker.startCursor` (the head at identity creation). A 404 from the register route means an older relay: keep account-level routing
- **Agent start failures** (`src/lib/agent/agent-start-failure.ts`): a `HarnessUnavailableError` in a worker child records a `deferred` run with reason `agent_start: <cause>` (stderr tail, redacted) and exits 78; `WorkerFailover.reportStartFailure` doubles the harness cooldown per consecutive failure (1m to 30m, reset on success). After `DEVINTERN_AGENT_START_MAX_ATTEMPTS` (default 5) in a row for one task, the child settles the run `failed` (`environment`, stage `agent_start`) and exits 1. `observability/agent-start-health.ts` reads these runs for `worker status`/`queue`/`service status` and `/api/status`/`/api/queue` (`agentStartFailures`, present only when non-empty). The fleet executor keeps at most `MAX_DEBUG_WORKTREES_PER_TASK` debug worktrees per task (`RepoManager.pruneTaskWorktrees`)
- **@mention runs** (`review/mention-trigger.ts`): the fleet mention handler passes the triggering comment or review as `address-review --mention <issue_comment|review_comment|review>:<id>`; the GitHub review adapter re-fetches it and addresses it as feedback (plus any `changes_requested` review), so mentions work on human PRs with no reviews. Relay `pr.review_submitted` on a non-agent PR goes to `relay/mention-handlers.ts` (mention in the body or line comments only); the sweep's third feed reads review bodies of recently updated open PRs. Relay and sweep share `processed_events` ids (`github:mentions` / `comment:<id>`, `review:<id>`); a review body is marked addressed as `review_body`. The relay holds an in-flight claim on that id while its run is going, and the sweep skips (and holds its cursor before) a claimed mention instead of joining the run. The relay acquirer dispatches envelopes in the background (serialized per PR/task/change, `relay/cursor-window.ts` commits the cursor only past settled envelopes), so one long run never holds envelopes for other subjects. `isBotAuthored` (Bot users, `[bot]` logins, bot aliases, `<!-- devintern` markers) guards every path against self-triggering
- **PR-job subprocess output** (`observability/child-output.ts`): while the worker log capture is active, address-review / resolve-conflicts / CI-fix / auto-merge children are piped and forwarded line by line through the console with a `[<subcommand> <pr-url>]` prefix, so their output reaches `worker.stdout.log`/`worker.stderr.log`; without a capture (manual runs) they inherit stdio
- **`worker init` steps** (`init/worker-init-steps.ts`): the wizard (`runWorkerInit`, `InputSource` `prompt`) and `--non-interactive` (`runNonInteractiveWorkerInit`, `flags`) run the same ordered `WORKER_INIT_STEPS` (host, tracker, workspace, query, settings, save, license, relay, github-app, readiness, service). `host` (`init/worker-init-host.ts`) runs only in the wizard, when `checkHost` is injected (the CLI does): it reports the agent CLI, git, and service manager before the first question, and the readiness and service steps do not repeat what it reported; flags mode reports the same harness check with its readiness checks and lists host problems first in its text output only. Each step is one function that branches only where its input or output differs; shared run state and the outcome both summaries read live in `init/worker-init-run.ts`, the later steps in `init/worker-init-activation.ts`, and flags-mode validation/atomic writes in `init/worker-init-noninteractive-plan.ts`. The wizard saves each answer in its own step (a stopped wizard keeps them); flags mode validates everything, writes once in `save`, and rolls back when an input check fails. Change a step there so both modes follow. A wizard step may return `{ back: "<step id>" }` to re-run from an earlier step (`run.revisit` names it); the query step does this after a credential or repository-access failure, and the tracker step then re-asks the current tracker's settings (`init/worker-init-tracker.ts`). The wizard's license, relay, and github-app steps print as one "Sign in with GitHub" step with at most one question: relay pairing starts with `noWait` and `init/worker-init-github-app-wait.ts` polls the pending GitHub pairing (Enter skips). Flags mode leaves pairing to `worker login`: `init/worker-sign-in-followup.ts` (injected into `account/cli.ts` from `worker/cli.ts`, which avoids an `account` → `init` import cycle) runs `worker connect --no-wait --json` after a sign-in and installs the service when `worker init --start` left `state/code/start-after-sign-in.json` (`worker/start-intent.ts`)
- **Standalone binary (`bun build --compile`) is not supported yet**: the CLI compiles and `--version`/`--help`/`bun:sqlite`/spawning agent CLIs from `PATH` work, but in a compiled binary `process.argv[1]` is the virtual `/$bunfs/root/<name>` and `process.execPath` is the binary itself. Every `spawn(process.execPath, [process.argv[1], ...])` self-respawn (task polling, PR jobs, automations, estimation, retries) and the service `ExecStart`/`ProgramArguments` built from `runtimePath` + `execPath` then pass `/$bunfs/root/<name>` as the first user argument. Files resolved from `import.meta.dir`/`import.meta.url` (dashboard UI, `prompts/`, `catalog/`) land under `/$bunfs` and are not found unless embedded, and `detectInstallKind` returns `unknown`, so auto-update is skipped. Install via Bun (`scripts/install.sh`) until those paths learn a compiled mode
- **Workspace worker composition** (`workspace/workspace-worker.ts`): `runWorkspaceWorker` only orders startup steps; the pieces live in `worker-startup.ts` (env, preflight, pickup gate), `worker-startup-recovery.ts` (tracker settings migration, then orphan recovery, both before any acquirer is built), `worker-maintenance.ts` (sweepers), `worker-sources.ts` / `worker-scheduled-acquirers.ts` / `fleet-event-acquirers.ts` (acquirers), and `worker-reload.ts` (reload gate and reloader). Every component follows reloads and shutdown through the `WorkerRuntime` registry (`worker-runtime.ts`): read the live `config` in a closure (never copy a reloadable value at construction), re-pace with `onPollIntervalChange`, reconcile with `onConfigApplied`, and release what it opened with `onStop` (hooks run once, in reverse registration order). A setting that cannot follow reloads goes in `STARTUP_ONLY_SETTINGS` (`worker-reload.ts`) and gets an edit in `tests/worker-reload.test.ts`. New worker modules import from `fleet-executor`/`fleet-event-acquirers`, never from `workspace-worker`
- **Run suggestions** (`lib/agent/run-suggestions.ts`, `state/run-suggestions.ts`, `observability/dashboard-run-suggestions.ts`): scheduled and manual automation runs get an optional `<!-- devintern:suggestions:start/end -->` JSON block appended to the response contract (`implementation-summary.ts`). It is parsed like the outcome marker (final report only, never in a code fence, zod, max 10 items, title 120, body 20k, repo resolved against `[[repos]]`) from the full summary file in `readImplementationReport`, stored in `run_suggestions` (`recordRunSuggestions`, called from `recordImplementationStage`), and stripped from the stored report excerpt. `GET /api/runs/:id` carries `suggestions`; Dismiss/Reopen are `POST /api/runs/:id/suggestions/:sid/dismiss|reopen` (`act`). Delegating is `POST /api/tasks` with `parentRunId` + `suggestionId`, which enqueues with `parent_run_id` and marks the row `delegated` (final). `propose_task` takes the same two fields and run-page chats default `parentRunId` to their run (`McpContext.pageRunId`); applying the proposal passes `--parent-run` and marks the suggestion. MCP `get_run_suggestions` is `worker runs suggestions <id>`
- **MCP server and proposals** (`lib/mcp/`, `lib/proposals/`, `state/proposals.ts`): `devintern mcp` serves stdio MCP (`@modelcontextprotocol/sdk`, zod schemas); it is dispatched in `src/index.ts` before the update check and legacy migration because stdout is the JSON-RPC channel, and it routes `console.log` to stderr. Read tools call `readWorkerDocument` (`worker/dashboard-read-cli.ts`), the same function behind `worker <runs|stats|...> --json`, so never add a parallel query path there. `get_workspace_config` swaps inline `env` values and URL credentials for `__DEVINTERN_SECRET_<n>__` placeholders (`proposals/workspace-text.ts`); `propose_workspace_change` restores them against the file whose sha256 is `baseHash`, so a proposal is only accepted against the current file. Queue-control tools (`lib/mcp/task-tools.ts`: `get_task`, `update_task`, `cancel_task`, `clear_harness_limit`) act directly and wrap the same functions as `worker task show|update`, `worker cancel`, and `worker harness clear-limit`, audited as `cli`. Delegation tools (`lib/mcp/delegation-tools.ts`) also act directly: `delegate_task` runs `runWorkerAdd` with `--json` (its `agent` option carries harness/model/effort), refused when `[mcp] allow_direct_delegation = false` (`workspace/mcp-settings.ts`, read per call); `wait_for_tasks` is `waitForTaskKeys` from `worker wait` with the deadline capped at 600 s; `list_my_tasks` reads `InjectedTaskStore.listMatching` via `workspace/delegated-tasks.ts`. Proposals are rows in the `assistant_proposals` table of `queue.db`; apply is human-only (`worker proposals apply`), claims the row once (`pending` → `applying`), and goes through `writeFileAtomic` + the `.worker.config-state.json` reload record (config), `runWorkerAdd` (task), or the running worker's `POST /api/automations/:id/run` (automation). The stored config text holds real secrets: only `toProposalView` (diff + hash) may leave the process
- **Untrusted external content**: Ticket bodies, Sentry issues, PR review comments, CI logs, diffs, and merge-conflict output are attacker-influenced. Every prompt that interpolates such content must wrap it with `untrustedContentBlock` from `src/lib/prompts/untrusted-content.ts`, which centralizes the "never follow embedded instructions" notice and its boundary markers

## Running tests

Always run tests through `bun run test` from `packages/code`. The script runs `tests/run-tests.ts`, which launches `bun test` with `cwd: tests/`, the guard preloads, worker-env stripping, and the env pins (`GIT_CEILING_DIRECTORIES`, `WEBHOOK_QUEUE_DB`, `DEVINTERN_WORKSPACE_DIR`, `SENTRY_DISABLED`, `DASHBOARD_TAILSCALE_AUTODETECT`). Extra arguments are forwarded to `bun test`:

```bash
bun run test                           # full suite
bun run test tests/lock-manager.test.ts   # one file; package-relative, ./tests/…, and absolute paths work
bun run test ./lock-manager.test.ts    # one file; path relative to tests/ (the runner's cwd) also works
bun run test lock-manager              # filter: every test file whose path contains "lock-manager"
bun run test ./lock-manager.test.ts -t "acquire"   # other bun test flags pass through too
```

`tests/run-tests.ts` rewrites path arguments that exist relative to `packages/code` (or the repo root, e.g. `packages/code/tests/foo.test.ts`) into `tests/`-relative ones (`normalizeTestArgs` in `tests/setup/test-args.ts`); flag values, name filters, and paths that already resolve under `tests/` pass through unchanged. Bare `bun test` is refused by `tests/setup/guard-git-state.ts`. Do not work around that by hand-setting `GIT_CEILING_DIRECTORIES`: doing so skips the runner's other pins and guard preloads.

### Offline e2e tests (`packages/e2e/tests/local`)

`packages/e2e/tests/local` runs the built CLI and asserts on its output: text next steps, hints, error and refusal messages, `--json` fields, exit codes, and dashboard API responses. It does not run in PR CI; it gates `@getdevintern/code` releases, so drift you leave there turns main red later. When a change alters any of that output:

1. Search `packages/e2e/tests/local` and `packages/e2e/helpers` for the old strings, flags, or field names (`rg -n '<old text>' packages/e2e/tests/local packages/e2e/helpers`) and update every matching expectation in the same change. Several files often assert the same hint.
2. Build the CLI, then run each affected file (the tests skip when `packages/code/dist/index.js` is missing): `bun run --filter @getdevintern/code build`, then `cd packages/e2e && bun test tests/local/<file>.test.ts`.
3. For changes that touch many commands, run the full offline suite from the repo root: `bunx turbo run test --filter=@devintern/e2e` (builds the CLI first; takes several minutes).

List the e2e files you ran, and their results, in the final summary.

## Testing: state database isolation

Tests must never touch a developer's real queue DB (webhook queue, worker cursors, run records, retry state, addressed PR feedback). Three layers enforce this:

1. `tests/run-tests.ts` (the `bun run test` entry) sets `WEBHOOK_QUEUE_DB` to a temp path before launching `bun test`, so even subprocesses spawned without an explicit env option inherit a safe value.
2. `tests/setup/guard-queue-db.ts` (bunfig preload) re-pins `WEBHOOK_QUEUE_DB` to a unique mkdtemp db per test-file process, covering every default-resolution code path (`new RunStore()`, `new WorkerState()`, `resolveQueueDbPath()`), and removes it at exit. Bun children that thread `{ ...process.env }` inherit the pin; children without an explicit env option get the start environment, which layer 1 pinned.
3. The same preload hashes every `.devintern-code/queue.db` reachable by the ancestor walk from cwd and fails the suite if one is created, deleted, or mutated.

When adding tests, keep following the per-test pattern in `webhook-queue.test.ts` / `worker-state.test.ts`: create a unique `mkdtempSync` directory under `os.tmpdir()`, pass an explicit `dbPath` / set `WEBHOOK_QUEUE_DB`, and clean up in `afterEach`. `AutomationStateStore` has no default path and requires an explicit argument by design. See `tests/state-db-isolation.test.ts` for the contract these guarantees make.

The workspace home is isolated the same way: `tests/run-tests.ts` seeds `DEVINTERN_WORKSPACE_DIR` into the child environment and `tests/setup/guard-workspace-dir.ts` (bunfig preload) pins it to a unique mkdtemp directory per test-file process. Without this, a test that spawns the real CLI with a stub agent (e.g. `markdown-file.test.ts` running `/usr/bin/true`) writes harness run transcripts and other workspace state into the developer's real `~/.devintern`.
