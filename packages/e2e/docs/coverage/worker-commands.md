# `devintern worker` subcommand e2e coverage

Scope: worker setup and control subcommands: `worker init`, `login`, `scaffold`, `add-repo`, `add` (including `--after` dependencies), `cancel`, `connect` (validation and Sentry), `run-now`, `worker proposals`, and the `devintern mcp` server that feeds it. Relay `connect` targets live in [relay.md](relay.md).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### `worker connect` validation, `--help`, and `sentry`

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/worker-connect.test.ts`: arg errors with no writes, non-TTY refusal, PTY happy path on `FakeSentryServer`, idempotent re-run, 401 fail-closed, repo resolution (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Live Sentry API drift.
- Last reviewed: 2026-11-17

### `worker init`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-init-noninteractive.test.ts`: `--non-interactive` Markdown happy path with a stub agent CLI (exit 0, one `devintern.worker-init` v1 JSON document, `result: "success"`, mode-0600 `.env`, `[defaults].tracker`/`task_query` and one `[[repos]]` entry for the local bare `origin`; a follow-up `worker doctor` reports the same tracker, query, repository, and harness checks), text mode, 0 matches as a `query` warning, no agent CLI on PATH as a `harness` failure with exit 1, input errors that write nothing and exit 1 with one `❌` line (missing flags in text and JSON, `--jira-token`, unsupported tracker, a 0644 `--env-file`, `--repo-from-cwd` outside Git and without `origin`, `--yes`/`--tracker` without `--non-interactive`), an existing workspace refused without `--yes` (bytes unchanged) and `--yes` changing only `task_query`, three concurrent runs with exactly one writer and one repo entry, plain `worker init` with no TTY pointing to `--non-interactive`, and `--env-file` secrets absent from stdout and stderr. `tests/local/worker-init-wizard.test.ts`: the interactive wizard on a Bun PTY. The Markdown path through every prompt (one sign-in step; declining it leaves relay pairing out) with the license check skipped ends exit 0 with every readiness check passing and "Worker setup complete — the worker is ready"; with licensing on, declining the sign-in saves the setup, shows the **Automation entitlement** readiness check as a 👉 action ("Not started: sign in to begin your 14-day free Worker Pilot, no card required"), and ends with "One step left" instead of "not ready yet". Ctrl+D and Ctrl+C at the first prompt (nothing written) and at the mid-flow query prompt each end with one clean line ("Input closed (Ctrl+D)" or "Interrupted (Ctrl+C)"), a non-zero exit, and no stack trace. The aborted workspace keeps `tracker = "markdown"` and a re-run completes. A relative `./tasks` is saved to `.env` as an absolute path and `worker doctor` run from another directory finds the task. A token typed at the hidden GitHub token prompt never appears in the terminal output and is saved to the 0600 `.env`. `tests/docker/worker-init.test.ts`: the same non-interactive scenarios on a blank Debian container with the packed CLI installed globally (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` and `test:docker`). `worker-init-noninteractive` also covers a missing sign-in: with licensing on and no session, `--non-interactive` exits 2 with `result: "action_required"`, an `action` entitlement check, and a `devintern worker login github` next step, and `worker doctor` exits 2 with the same 👉 row; with the check skipped doctor passes. `--start` in that state reports `start.result: "after_sign_in"`, writes the deferred-start intent, and leaves only the `sign-in` next step
- Missing: Non-Markdown trackers in `--non-interactive` mode have their own rows below (Jira, Linear, Trello, Azure DevOps, and Asana probes, `--remove-env-file`, GitLab `--create-label`); the GitHub Issues init probe has its own row below. The wizard's non-Markdown tracker prompts (so the hidden-input check uses the GitHub token prompt, not a tracker token), a GitHub remote's App step, and a "yes" to the service. The Jira `/myself` check with a wrong token, the GitHub `GITHUB_REPO` access check, and Trello short board id resolution are covered by unit tests in `packages/task-trackers/credential-probes.test.ts`, not here.
- Last reviewed: 2026-11-30

### `worker login`

- Surface: `devintern worker` surface
- Status: `gap`
- Evidence: —
- Missing: Session isolation from project login.
- Last reviewed: 2026-11-17

### `worker scaffold`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-workspace-bootstrap.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: —
- Last reviewed: 2026-11-17

### `worker add-repo`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-workspace-bootstrap.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: —
- Last reviewed: 2026-11-17

### `worker add`: `--title`, `--body`, `--json`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `WorkerFixture.addTask`
- Missing: —
- Last reviewed: 2026-11-17

### `worker add`: `--body-file`, `--idempotency-key`, `--resume`, `--wait`, `--wait-timeout`, `--workspace`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-add-options.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: —
- Last reviewed: 2026-11-17

### `worker connect`: validation and `sentry`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-connect.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Relay targets: see external section.
- Last reviewed: 2026-11-17

### `worker connect`: relay targets

- Surface: `devintern worker` surface
- Status: `gap`
- Evidence: —
- Missing: Signed-in relay session; see external section.
- Last reviewed: 2026-11-17

### `worker run-now`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-working-windows.test.ts`
- Missing: Additional scheduling scenarios.
- Last reviewed: 2026-11-17

### `worker add --after` and `Depends on:`: dependent waits, then runs after its dependency succeeds

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-add-dependencies.test.ts`: `--after` and `**Depends on**:` both store the dependency in `merged` mode; `worker queue --json` shows the dependents `waiting` on the running dependency; their runs start no earlier than its `finishedAt`; unknown and cross-repo `--after` keys exit non-zero and enqueue nothing; a stray `Depends on:` key warns and enqueues without a dependency (`bun run --filter @devintern/e2e test`)
- Missing: dependency cycles. Stacked mode, `--stack`, and `--wait-merge` on GitHub are in the three rows below; GitLab stacked mode is not maintained by the product and is not covered.
- Last reviewed: 2026-12-06

### `worker add --after --stack` on GitHub: the dependent starts while the dependency's PR is open and opens a stacked PR

- Surface: `devintern worker` surface (external dependency: the GitHub PR API)
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-dependencies.test.ts` ("--stack: …"), against the multi-PR fake `providers/fake-github-stacked-pulls.ts` and a local bare remote behind `https://github.com/e2e-org/fixture.git`; no `dependency_mode` is set. `worker add --after <A> --stack --json` reports `dependencyMode: "stacked"` and `dependsOn: [A]`. B starts once A's run succeeded while A's PR is still open; B's branch contains A's commit plus its own; B's PR is created with `base` = `feature/<A>`, and its body contains `Stacked on [#<A's PR>](…)` and ``(`feature/<A>`, task <A>)``. The fake's `unexpectedRequests` is empty (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a task with two unmerged dependencies (waits until at most one remains); a chain A → B → C; the stacked run's own base re-check when A merges or closes mid-run; live GitHub API drift.
- Last reviewed: 2026-12-26

### Stacked-PR maintainer: retarget and rebase after the base merges, rebase when the base moves, block when it closes

- Surface: `devintern worker` surface (external dependency: the GitHub PR API, `PATCH /pulls/:n`)
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-dependencies.test.ts` ("GitHub repos stack by default, and A merging retargets and rebases B", "A's PR closed without merging …"), with `WORKER_STACKED_PRS_INTERVAL_SECONDS=5` and `--after` without a mode flag (the GitHub default is stacked). A new commit pushed to A's open branch makes the worker rebase and force-push B's branch, which keeps exactly one commit on top of A's new head. When A's PR is merged on the fake (a squash commit on the bare remote's default branch, state `closed`, `merged: true`), the worker sends `PATCH /pulls/<B>` with `base` = the default branch, force-pushes B's branch again, and B then carries exactly one commit on top of the default branch. When A's PR closes without merging, the worker posts the `devintern:stack-blocked` comment on B's PR ("closed without merging"), never patches B's base, and a `--wait-merge` dependent of B shows `blocked` in `worker queue --json` with the reason `<A> PR #<n> closed without merging`. `unexpectedRequests` is empty (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a rebase that conflicts (see the three restack-conflict rows below); reopening A to lift the block; a chain A → B → C following along; a stacked PR merged into its base's branch; the 60-second default interval; a base closed while B is still running (`escalated`).
- Last reviewed: 2026-12-06

### Stacked-PR maintainer: a rebase that conflicts only because of an earlier conflict-resolution merge falls back to merging the base

- Surface: `devintern worker` surface (external dependency: the GitHub PR and mergeability API)
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-restack.test.ts` ("… earlier resolution merge falls back to merging the base"). B is stacked on A's open PR; a merge commit resolving an add/add conflict with A is pushed to B's branch in the bare remote, then A moves (a commit that leaves that file alone). The worker pushes a merge to B's branch: two parents, subject `Merge branch '<A branch>' into <B branch>`, B's old head and A's new head both ancestors (so the lease held). B's PR stays open on A's branch, no conflict-resolution run record and no `conflict`-mode agent invocation exist, and `unexpectedRequests` is empty (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: the same fallback after A squash-merges (retarget plus merge with `mergedBaseHead`); a merge that needs the stand-in commit for reverted work; push rejection by the remote.
- Last reviewed: 2026-12-15

### Stacked-PR maintainer: a restack whose merge also conflicts pushes nothing and leaves the PR to conflict resolution

- Surface: `devintern worker` surface (external dependency: the GitHub mergeability API)
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-restack.test.ts` ("… a merge that conflicts too pushes nothing …"). B and A both edit one file differently, then A moves. The worker log reports the conflict and `leaving it to base sync`, B's branch head in the bare remote is unchanged, and no conflict-resolution run exists. The test then makes the fake report B's PR `mergeable: false` / `dirty` (the stacked fake gained `deriveMergeability`, as in the single-PR fake), and the review poller's base sync starts a `conflict_resolution` run record for B's branch (the deterministic agent resolves it and pushes). `unexpectedRequests` is empty
- Missing: mergeability is switched on only after the maintainer's report, because with it on from the start the base sync reaches B first and the maintainer only logs `agent run in progress` (the nothing-pushed claim cannot then be isolated). A real host's `unknown` mergeable state; `conflict_resolution = disabled` leaving the hint to run `resolve-conflicts` by hand. The "no half-done rebase or merge left in the checkout" claim is not asserted: the restack checkout is a disposable worktree.
- Last reviewed: 2026-12-15

### Stacked-PR maintainer: a base rewritten by force-push is not merged back in

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-restack.test.ts` ("… a base rewritten by force-push is not merged back in"). A gains a commit that changes `src/greeting.ts` and the worker restacks B onto it; B then gets a commit changing the same line, and A is force-pushed back to its earlier head plus an unrelated commit (dropping the commit B was built on). The rebase conflicts, a merge would be clean but would restore the dropped commit, so B's branch head in the bare remote is unchanged, no conflict-resolution run starts, and the worker log carries `Rebase <B branch> by hand` and `no conflict resolution will run`
- Missing: the squash-merged variant (a base PR merged with commits B was built on dropped); the log wording is asserted by two stable fragments only.
- Last reviewed: 2026-12-15

### `worker add --wait-merge` on GitHub: the dependent waits for the dependency's PR to merge

- Surface: `devintern worker` surface (external dependency: the GitHub PR API)
- Status: `default`
- Evidence: `tests/local/worker-github-stacked-dependencies.test.ts` ("--wait-merge: …"): after A's run succeeded and its PR is open, `worker queue --json` shows B `waiting` with `dependencyMode: "merged"` and a reason naming `<A> PR #<n> not merged`; B has no run and no PR for several seconds. After the fake merges A's PR, B starts from the default branch (which now has A's squash commit), keeps exactly one own commit, and opens its PR with `base` = the default branch and no `Stacked on` note. `unexpectedRequests` is empty (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: the 5-minute GitHub merge poll for a PR no review poller watches (the fake is answered on every pass); a cross-repo dependency, which always waits for the merge; a stacked PR merged after its base (blocked dependents); Bitbucket and GitLab merge visibility.
- Last reviewed: 2026-12-06

### Ad-hoc dependent of a failed dependency is blocked, and `--resume` releases it

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-add-dependencies.test.ts`: a dependency failed through `E2E_FAIL_PROMPT_MARKER` leaves its `--after` dependent `blocked` (reason names it) with no run while a later task completes; `worker add --resume` on the dependency, once it succeeds, starts the dependent (`bun run --filter @devintern/e2e test`)
- Missing: Escalated, abandoned, and PR-closed dependencies.
- Last reviewed: 2026-11-21

### `worker wait` and the settled task `result`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-delegation-results.test.ts`: `worker add --wait --json` carries `result` (`outcome: "branch_pushed"`, branch, run id, duration) and `worker task show --json` returns the same `result`; `worker wait k1 k2 --json` exits 0 with one `{ tasks, timedOut }` object; an unknown key exits 2 and is listed; with no worker, a cancelled task exits 3 and a pending one fails fast with 1 (`bun run --filter @devintern/e2e test`)
- Missing: `pr_opened`/`pr_updated` against a code host, and the `--timeout` exit code 4 (unit-tested in `packages/code/tests/worker-wait-command.test.ts`).
- Last reviewed: 2026-12-03

### `worker cancel`: withdraw a pending ad-hoc task, stop a running one

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-cancel.test.ts`: `cancelled`, `already_cancelled` (first reason kept), and `not_found` outcomes and exit codes; the task moves to `cancelled` in `worker queue --json` and never runs; a background `worker add --wait --json` exits 3 with `status: "cancelled"`; a running slow task is cancelled to `cancelled` (its run settles `abandoned` and its branch is kept instead of being pushed); an `--after` dependent of a cancelled task is `blocked` (`bun run --filter @devintern/e2e test`)
- Missing: — (the dashboard **Cancel task** action and the `--resume` conditional refusal have their own rows below).
- Last reviewed: 2026-12-02

### Dashboard Cancel task (`POST /api/tasks/:id/cancel`): withdraw a pending ad-hoc task or stop a running one

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-cancel.test.ts` ("dashboard Cancel task …"), against a standalone `devintern dashboard` on the same workspace: by task key with `{ "reason": "e2e" }`, 200 `cancelled`, a background `worker add --wait --json` exits 3 with `status: "cancelled"`, and `worker queue --json` lists it as cancelled by `dashboard` with the reason; by numeric row id, 200 with the task key; a repeat returns 200 `already_cancelled`, an unknown key 404 `not_found`, and a running slow task answers 200/202 with `cancelled`/`cancelling` before settling `cancelled` (its run `abandoned`); a POST without the Origin/Content-Type guard headers (403), a numeric reason, and a 501-character reason (400) leave the row pending; after a later task completes, the pending-cancelled tasks have no run and no branch on the bare remote while the running cancel kept its branch only locally (`bun run --filter @devintern/e2e test`)
- Missing: The dashboard UI button itself (the test calls the API the button uses); an empty-body or malformed-JSON POST.
- Last reviewed: 2026-12-02

### `worker add --resume` refuses a task cancelled while still pending

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-cancel.test.ts` ("dashboard Cancel task …"): `worker add --resume <key> --json` on each pending-cancelled task exits non-zero, prints nothing on stdout, and names the task with "a cancelled task cannot be resumed" on stderr; `worker queue --json` gains no pending row and still lists the task as cancelled with its original actor and reason. A task cancelled while running keeps its run and branch, so `--resume` may continue it (`bun run --filter @devintern/e2e test`)
- Missing: `--resume --wait` on a running-cancelled task; a task cancelled through the CLI (the refusal does not depend on the actor).
- Last reviewed: 2026-12-02

### Read-only worker commands (status, overview, stats, prs, automations, logs, runs) and --json parity with the dashboard API

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-read-commands.test.ts`: on a worker with the embedded dashboard, one succeeded ad-hoc run, a scheduled automation, and a `blocked` queued dependent, `--json` equals the matching route for `runs` (unfiltered and `--task-key`/`--limit`), `runs show|logs <id> [<name>]|artifacts <id>`, `stats --window all|7d`, `automations`, `prs` (open and `--state merged`), `queue`, `status`, `overview`, and `logs --lines N --level info|warn`; only `overview.generatedAt` is removed. After the worker stops, every command still exits 0 from the state database (run history kept, `status`/`overview` report `stopped`), and each human form exits 0 with output. A missing `--workspace` (all eight commands), an invalid `--window` (also 400 on `/api/stats`), an invalid `--level`, and an unknown run id exit 1 with the error on stderr. All HTTP(S) goes through a refusing recorder that sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Non-empty `prs` bodies (needs a code host that records agent PRs); `runs artifacts <id> <artifact-id>` with a registered artifact; `--origin`/`--status`/`--automation`/`--offset` filters; `stats --tz`; a read-only (sandbox-mounted) state directory.
- Last reviewed: 2026-11-23

### worker doctor: readiness pass and fail paths

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-doctor.test.ts`: a `WorkerFixture` workspace (local bare remote, deterministic agent, one automation) passes every check and exits 0 without creating the state database or lock; `--offline` turns the repository and license checks into warnings, exit 0; with licensing on and no `LICENSE_KEY` or session, **Automation entitlement** is a 👉 sign-in action (exit 2, no network); a busy dashboard port is a warning; a missing `workspace.toml` (by `--workspace` and by default location), a nonexistent remote path (detail names git's `does not appear to be a git repository` cause), and unparseable TOML exit 1 with the failing check and its hint; `--json` prints the `devintern.worker-doctor` document with the same result and exit codes (2 `action_required` with a runnable `sign-in` next step, 0 `success`); a credential in the workspace `.env` never appears in output; zero requests reach the refusing proxy (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: GitHub remotes checked through the API; a signed-in entitlement; harness and sandbox failures. (Tracker credential and task-query checks have their own row below.)
- Last reviewed: 2026-11-25

### worker doctor: tracker credentials and task-query dry run (`[defaults]`, `[[teams]]`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers.test.ts` against `providers/fake-jira.ts`. `[defaults]` (Jira, credentials in the workspace `.env`): **Tracker credentials** passes and **Task query** reports `2 tasks match`, the fake records exactly the configured JQL once, exit 0. A query the fake rejects with 400 and Jira-style `errorMessages` exits 1 with the Jira error and the `Fix [defaults].task_query in workspace.toml` hint, after exactly one search. With `JIRA_API_TOKEN` absent, the credential row names the variable and the `.env` path, the dry run is `not run (missing tracker credentials)`, and no request reaches the fake. `[[teams]]`: two Jira teams on separate fakes (one via `env_file`, one via `[teams.env]`) both pass with their own JQL. A missing token or a rejected query fails only that team, labelled `jira (team "<name>")`, with the team hint (naming `env/alpha.env` when set). `--offline` still runs the local credential check (a missing token still exits 1) and turns each dry run into a `skipped (--offline)` warning with no fake request. Tokens never appear raw or URL-encoded in output; no state database or lock is created; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Markdown (GitHub Issues, Linear, Trello, Azure DevOps, Asana, and GitLab Issues have their own rows below); a dry-run timeout; namespaced team values in the workspace `.env` (`JIRA_<TEAM>_*`); live Jira `/search/jql` drift. Observed (unconfirmed intent): the **Work sources** detail pluralizes as `2 tracker querys` (not asserted).
- Last reviewed: 2026-11-28

### worker doctor: Linear tracker credentials and task-query dry run

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-more.test.ts` ("… Linear [defaults].task_query …") against `providers/fake-linear.ts` started with a random `apiKey` (any other key gets Linear's HTTP 401 `AUTHENTICATION_ERROR`). `[defaults]` with `tracker = "linear"`, an `IssueFilter` JSON `task_query`, and `LINEAR_API_KEY`/`LINEAR_API_URL` in the workspace `.env`. Pass, exit 0: `✅ Tracker credentials — linear ([defaults]): API key`, `✅ Task query — linear ([defaults]): 2 tasks match`, `✅ Everything looks good — …`; `searchRequests` holds exactly the configured filter once. Rejected filter (`rejectSearchFiltersContaining`: HTTP 400 with GraphQL `errors`), exit 1: `❌ Task query — linear ([defaults]): Linear API error (400): ` plus the escaped Linear message, `💡 Fix [defaults].task_query in workspace.toml (renamed status, project, or field?)`, `❌ Not ready — …`; one more search. Wrong key, exit 1: `❌ Tracker credentials — linear ([defaults]): Linear API error (401): ` with `Authentication required, not authenticated`, `❌ Task query — linear ([defaults]): not run`; exactly one 401 and no search. No Linear credential, exit 2: `👉 Tracker credentials — linear ([defaults]): Linear is not connected yet` with a hint naming `connect linear` or `LINEAR_API_KEY`, `⚠️  Task query — linear ([defaults]): not run (Linear is not connected yet)`; zero GraphQL operations reach the fake. Neither key appears raw or URL-encoded; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Linear `[[teams]]` sources; `--offline`; a dry-run timeout; live Linear GraphQL drift. Observed (unconfirmed intent): after a credential probe failure (wrong key, 401) the dry run still reads `not run (missing tracker credentials)` and the hint says `Add the missing variables to <workspace>/.env`, although no variable is missing (suffix and hint not asserted).
- Last reviewed: 2026-11-27

### worker doctor: Trello tracker credentials and task-query dry run

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-more.test.ts` ("… Trello [defaults].task_query …", "… Trello [[teams]] source …") against `providers/fake-trello.ts` started with a random `apiKey`/`apiToken` (any other pair gets Trello's HTTP 401 `invalid token`). `[defaults]` (credentials, `TRELLO_API_BASE_URL`, `TRELLO_DEFAULT_BOARD_ID` in the workspace `.env`, query `is:open <marker>`): pass, exit 0, `✅ Tracker credentials — trello ([defaults])`, `✅ Task query — trello ([defaults]): 2 tasks match`, `✅ Everything looks good — …`, and `searches` equals the configured query once. Rejected search (`rejectSearchesContaining`: HTTP 400 plain text), exit 1: `❌ Task query — trello ([defaults]): Trello API error (400): invalid value for query`, `💡 Fix [defaults].task_query in workspace.toml (renamed status, project, or field?)`; one more search. Wrong token, exit 1: `❌ Tracker credentials — trello ([defaults]): Trello API error (401): invalid token`, `❌ Task query — trello ([defaults]): not run`; no search. `TRELLO_API_TOKEN` absent, exit 1: `❌ Tracker credentials — trello ([defaults]): missing TRELLO_API_TOKEN`, `💡 Add the missing variables to <workspace>/.env`, `❌ Task query — trello ([defaults]): not run (missing tracker credentials)`; zero requests reach the fake. `[[teams]]` "ops" with credentials in `[teams.env]` (only the endpoint in the workspace `.env`): `✅ Workspace config — 1 repo, 1 team, 0 automations (…)`, `✅ Tracker credentials — trello (team "ops")`, `✅ Task query — trello (team "ops"): 1 task matches`; a rejected search gives `❌ Task query — trello (team "ops"): Trello API error (400): invalid value for query` and `💡 Fix task_query for [[teams]] "ops" in workspace.toml (renamed status, project, or field?)`; a missing `TRELLO_API_TOKEN` gives `❌ Tracker credentials — trello (team "ops"): missing TRELLO_API_TOKEN`, `💡 Add the missing variables to the workspace .env, a team env_file, or [teams.env] for "ops"`, the dry run `not run (missing tracker credentials)`, and zero requests. Key and tokens never appear raw or URL-encoded; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a Trello team `env_file`; `--offline`; a dry-run timeout; live Trello search drift. Observed (unconfirmed intent): as for Linear, a 401 from the credential probe is followed by `not run (missing tracker credentials)` and the `Add the missing variables` hint (not asserted).
- Last reviewed: 2026-11-27

### worker doctor: Azure DevOps tracker credentials and task-query dry run

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-more.test.ts` ("… Azure DevOps [defaults].task_query …") against `providers/fake-azure-devops.ts` started with a random `pat` (any `Authorization` other than `Basic base64(":PAT")` gets a bare HTTP 401). `[defaults]` with a WIQL `task_query`, `AZURE_DEVOPS_ORG`/`AZURE_DEVOPS_PAT`/`AZURE_DEVOPS_PROJECT`/`AZURE_DEVOPS_BASE_URL` in the workspace `.env`, and `DEVINTERN_E2E_FAKE_AZURE_DEVOPS=1` in the child environment. Pass, exit 0: `✅ Tracker credentials — azure-devops ([defaults])` (one `GET /_apis/projects` probe), `✅ Task query — azure-devops ([defaults]): 2 tasks match`, `✅ Everything looks good — …`; the fake records exactly the configured WIQL once. `--offline`, exit 0: the credential row passes, `⚠️  Task query — azure-devops ([defaults]): skipped (--offline)`, and no request. Rejected WIQL (`rejectWiqlContaining`: HTTP 400 with a `TF51005` `VssServiceException` body), exit 1: `❌ Task query — azure-devops ([defaults]): Azure DevOps API error (400): ` with the message, the `Fix [defaults].task_query` hint, `❌ Not ready — …`. Wrong PAT, exit 1: `❌ Tracker credentials — azure-devops ([defaults]): Azure DevOps API error (401)`, `❌ Task query — azure-devops ([defaults]): not run`; exactly one 401 and no WIQL. `AZURE_DEVOPS_PAT` absent, exit 1: `❌ Tracker credentials — azure-devops ([defaults]): missing AZURE_DEVOPS_PAT`, `💡 Add the missing variables to <workspace>/.env`, `❌ Task query — azure-devops ([defaults]): not run (missing tracker credentials)`; no request, nothing unexpected. The PAT appears neither raw, URL-encoded, nor as the base64 `:PAT` Basic-auth value in stdout or stderr; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `[[teams]]` sources; a dry-run timeout; live Azure DevOps WIQL drift. The earlier observation that the credential probe sent `CONNECT dev.azure.com` no longer reproduces: since PR #682 the probe honors `AZURE_DEVOPS_BASE_URL` under the fake opt-in, and the refusing proxy sees zero requests. Observed (unconfirmed intent): as for Linear, a 401 from the credential probe is followed by `not run (missing tracker credentials)` and the `Add the missing variables` hint (not asserted).
- Last reviewed: 2026-11-28

### worker doctor: Asana tracker credentials and task-query dry run

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-asana-gitlab.test.ts` ("… Asana project [defaults].task_query …") against `providers/fake-asana.ts` started with a random `apiToken` (any other Bearer token gets Asana's HTTP 401 `{"errors":[{"message":"Not Authorized",…}]}`). `[defaults]` with `tracker = "asana"`, `task_query = "project:<gid> <marker>"`, `ASANA_API_TOKEN`/`ASANA_DEFAULT_PROJECT_GID` in the workspace `.env`, and `DEVINTERN_E2E_FAKE_ASANA=1`/`ASANA_API_BASE_URL` in the child environment (the client reads them at import, before the `.env` loads). Pass, exit 0: `✅ Tracker credentials — asana ([defaults])` (one `GET /projects` probe), `✅ Task query — asana ([defaults]): 2 tasks match` (one project task listing; a decoy without the marker is not counted), `✅ Everything looks good — …`. Wrong token, exit 1: `❌ Tracker credentials — asana ([defaults]): Asana API error (401): ` with `Not Authorized`, `❌ Task query — asana ([defaults]): not run`, `❌ Not ready — …`; exactly one 401, no further probe and no listing. `ASANA_API_TOKEN` absent, exit 1: `❌ Tracker credentials — asana ([defaults]): missing ASANA_API_TOKEN`, `💡 Add the missing variables to <workspace>/.env`, `❌ Task query — asana ([defaults]): not run (missing tracker credentials)`; zero requests reach the fake, and nothing unexpected. Neither token appears raw or URL-encoded in stdout or stderr; no state database or lock is created; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a query the provider rejects (the product lists the project's tasks and filters locally, so Asana has no query text to reject; an unknown project GID is the closest case); `[[teams]]` sources; `--offline`; a dry-run timeout; live Asana API drift. Observed (unconfirmed intent): as for Linear, a 401 from the credential probe is followed by `not run (missing tracker credentials)` and the `Add the missing variables` hint (not asserted).
- Last reviewed: 2026-11-28

### worker doctor: GitLab Issues tracker credentials and task-query dry run

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-asana-gitlab.test.ts` ("… GitLab Issues label [defaults].task_query …") against `providers/fake-gitlab-issues.ts` (a random per-run `PRIVATE-TOKEN`; any other token gets GitLab's HTTP 401 `{"message":"401 Unauthorized"}`). `[defaults]` with `tracker = "gitlab"`, `task_query = "is:open label:<marker>"`, and `GITLAB_TOKEN`/`GITLAB_PROJECT`/`GITLAB_BASE_URL` in the workspace `.env`. Pass, exit 0: `✅ Tracker credentials — gitlab ([defaults])` (one `GET /api/v4/user`), `✅ Task query — gitlab ([defaults]): 2 tasks match` (a closed labelled issue and an unlabelled decoy are not counted), `✅ Everything looks good — …`; one issue search. Wrong token, exit 1: `❌ Tracker credentials — gitlab ([defaults]): GitLab API error (401): ` with `401 Unauthorized`, `❌ Task query — gitlab ([defaults]): not run`, `❌ Not ready — …`; the `/user` probe is answered 401 and no search runs. Nonexistent `GITLAB_PROJECT`, exit 1: `✅ Tracker credentials — gitlab ([defaults])` (the probe checks only the token), `❌ Task query — gitlab ([defaults]): GitLab API error (404): ` with `404 Project Not Found`, `❌ Not ready — …`; the only unrouted request is that project's `GET …/issues` (404). Neither token appears raw or URL-encoded in stdout or stderr; no state database or lock is created; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a missing `GITLAB_TOKEN`; `[[teams]]` sources; `--offline`; a dry-run timeout; live GitLab REST drift. Observed (unconfirmed intent): as for Linear, a 401 from the credential probe is followed by `not run (missing tracker credentials)` and the `Add the missing variables` hint; a nonexistent `GITLAB_PROJECT` (set in `.env`) gets the `Fix [defaults].task_query in workspace.toml (renamed status, project, or field?)` hint, and the credential row passes because the probe does not read the project (neither asserted).
- Last reviewed: 2026-11-28

### `worker init --non-interactive`: tracker credential probe and query dry run (Jira, Linear)

- Surface: `devintern worker` surface (external dependency: the tracker's search API)
- Status: `default`
- Evidence: `tests/local/worker-init-trackers.test.ts` ("… fake Jira …", "… fake Linear …"). Jira: `providers/fake-jira.ts` started with a random `apiToken` (any other Basic credential gets HTTP 401), credentials only in a 0600 `--env-file`. A wrong token exits 1 with `result: "failure"`, `filesWritten: []`, a failed `tracker-auth` check ("JIRA rejected the credentials (HTTP 401)" and the `Check JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN` hint), the `query` check `skipped`, a `fix-credentials` next step, exactly one 401 on `/rest/api/3/myself`, no search, and no workspace file. A JQL the fake rejects with 400 exits 1 with a failed `query` check, a `fix-query` next step, and no workspace file. The happy path exits 0, `result: "success"`, `tracker-auth` pass, `query` "2 tasks match" (the fake recorded exactly that JQL), `[defaults].tracker = "jira"` and the JQL in `workspace.toml`, the Jira values in the 0600 `.env`; `worker doctor` then reports the same rows with exit 0. A wrong token with `--yes` on the saved workspace exits 1 and leaves `workspace.toml` and `.env` byte-identical. Linear (`providers/fake-linear.ts`, random `apiKey`, `LINEAR_API_URL` in the child environment): exit 0, `Linear accepted LINEAR_API_KEY`, "1 task matches", doctor agrees. Linear without a key: exit 2, `action_required`, the setup is saved, doctor reports `setup: "action_required"`, and the `linear_authorize` command runs as written (signed out, so it exits 2). Tokens never appear raw or URL-encoded in stdout or stderr; afterwards the rejected token exists only in the test's own `--env-file` and the accepted one only in the workspace `.env`; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Trello, Azure DevOps, Asana, and GitHub Issues have their own rows below; a probe timeout; text-mode output for a rejected credential. Observed (unconfirmed intent): `LINEAR_API_URL` placed in the `--env-file` is ignored by the init probe (the Linear client reads it from the process environment only), so the probe goes to `api.linear.app`; the test therefore sets it in the child environment. A failed run leaves an empty `state/code` directory in the workspace (no files).
- Last reviewed: 2026-11-30

### `worker init --non-interactive --remove-env-file`

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-init-trackers.test.ts`: after a successful Linear run with `--env-file <0600 file> --remove-env-file`, the report has `envFileRemoved: true`, the file is gone, and its `LINEAR_API_KEY` is in the workspace `.env`. A failed run (the rejected Jira token) with `--remove-env-file` leaves the file in place. `--remove-env-file` without `--env-file` exits 1 with the one line `❌ --remove-env-file needs --env-file <path>. …`, empty stdout, and no workspace file. Without the flag (the Jira happy path) the file stays and `warnings` says it `still holds the credentials` and can be deleted (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a file that cannot be removed (the warning path); `--remove-env-file` pointing at the workspace `.env` itself (kept by design); a run whose result is `action_required`.
- Last reviewed: 2026-11-30

### `worker init --non-interactive --create-label` and the query-labels check (GitLab Issues)

- Surface: `devintern worker` surface (external dependency: the tracker's label API)
- Status: `default`
- Evidence: `tests/local/worker-init-trackers.test.ts` ("… fake GitLab Issues …") against `providers/fake-gitlab-issues.ts` with no project labels, the default query `is:open label:devintern`, and its random `PRIVATE-TOKEN` in a 0600 `--env-file`. Without `--create-label`: exit 0, `result: "success"`, the `label` check is `warn` ("GitLab has no devintern label yet, so the default query matches nothing", hint "Re-run with --create-label to create it, …"), and no label is created. With `--create-label`: the `label` check passes ("Created the devintern label in GitLab"), `labelCreated: true`, exactly one `POST /projects/:id/labels` (201) with name `devintern`, color `#5319e7`, and a description. A re-run with `--create-label` reports `unchanged`, the `label` check "GitLab has the devintern label", and no second POST. A custom `--task-query 'is:open label:<missing>'` (with `--yes`) exits 0 with a `query-labels` warning (`Label "<missing>" does not exist in <project>, …`) and a `fix-query` next step, and the label is not created. The token never appears raw or URL-encoded; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: GitHub Issues labels have their own row below; a token without permission to create labels (the `could not create` warning); a label lookup failure. Observed (unconfirmed intent): the `--create-label` run on an already-saved workspace reports `result: "unchanged"` although it created the label (`labelCreated: true` carries that); the label `warn` without `--create-label` adds no dedicated next step, only the check hint.
- Last reviewed: 2026-11-30

### `worker init --non-interactive`: tracker credential probe and query dry run (Trello, Azure DevOps, Asana)

- Surface: `devintern worker` surface (external dependency: the tracker's REST API)
- Status: `default`
- Evidence: `tests/local/worker-init-trackers-more.test.ts` ("… fake Trello …", "… fake Azure DevOps …", "… fake Asana …"), shared helpers in `helpers/worker-init-trackers.ts`. Each fake is started with random per-run credentials (any other gets the provider's 401) and the credentials go only through a 0600 `--env-file`. Trello (`providers/fake-trello.ts`, `TRELLO_API_BASE_URL` in the child environment): a wrong token exits 1 with `result: "failure"`, `filesWritten: []`, a failed `tracker-auth` check "Trello rejected the credentials (HTTP 401): Trello API error (401): invalid token" with the `Check TRELLO_API_KEY, TRELLO_API_TOKEN` hint, the `query` check `skipped`, a `fix-credentials` next step, no search, and no workspace file; a board short link the fake does not know (`TRELLO_DEFAULT_BOARD_ID`) passes the probe, then the board lookup gets Trello's plain-text 404 and the `query` check fails ("Trello API error (404): The requested resource was not found.", the `Fix [defaults].task_query …` hint, `fix-query` and `retry` next steps) with no search and no workspace file; the happy path exits 0 with "Trello accepted TRELLO_API_KEY, TRELLO_API_TOKEN", "2 tasks match", the query in `workspace.toml`, and the token and board id in the 0600 `.env`. Azure DevOps (`providers/fake-azure-devops.ts`, `DEVINTERN_E2E_FAKE_AZURE_DEVOPS=1` in the child environment, `AZURE_DEVOPS_BASE_URL` in the `--env-file`): a wrong PAT gets the bare 401 ("Azure DevOps rejected the credentials (HTTP 401)", the `Check AZURE_DEVOPS_ORG, AZURE_DEVOPS_PAT, AZURE_DEVOPS_PROJECT` hint), no WIQL runs, nothing is written; WIQL the fake rejects with a TF51005 400 fails the `query` check with nothing written; the happy path saves the WIQL and PAT ("2 tasks match"); a wrong PAT with `--yes` on the saved workspace exits 1 and leaves `workspace.toml` and `.env` byte-identical. Asana (`providers/fake-asana.ts`, `DEVINTERN_E2E_FAKE_ASANA=1` and `ASANA_API_BASE_URL` in the child environment): a wrong token gets Asana's 401 `Not Authorized` body ("Asana rejected the credentials (HTTP 401)", the `Check ASANA_API_TOKEN` hint), no project listing runs, nothing is written; a `project:<gid>` the token cannot see passes the probe and fails the `query` check with a 404 and nothing written (the product filters Asana tasks locally, so this is the closest rejected query); the happy path saves the query and token ("2 tasks match"). Secrets (and the Basic-encoded PAT) never appear raw or URL-encoded in stdout or stderr, no output has a stack trace, a rejected-only token is in no file except the test's own `--env-file`, and the refusing proxy sees zero requests (no `CONNECT api.trello.com`, `dev.azure.com`, or `app.asana.com`) (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: GitHub Issues has its own row below; a Trello search the API rejects with 400 (covered for `worker doctor` only); an Azure DevOps project that does not exist (`AZURE_DEVOPS_PROJECT`; the fake answers it with a routing 404, not Azure's `TF200016` body); the `--yes` byte-identical rollback for Trello and Asana (only Azure DevOps, Jira here); a probe timeout; text-mode output; live API drift. The Asana unknown-project 404 body is the fake's diagnostic in Asana's `errors` array shape, not Asana's exact message. Observed (unconfirmed intent): as with `LINEAR_API_URL`, `TRELLO_API_BASE_URL` placed only in the `--env-file` is ignored by the init probe, which then goes to `api.trello.com`; behind the refusing proxy that run reported `tracker-auth` as "Trello rejected the credentials (HTTP 403): Proxy refused to open a tunnel: 403 Forbidden", so a proxy or network refusal with a 403 is worded as a credential rejection (not asserted). `AZURE_DEVOPS_BASE_URL` in the `--env-file` is honored once the opt-in is in the process environment. The Azure DevOps 401 message ends in an empty body (`Azure DevOps API error (401):`).
- Last reviewed: 2026-12-01

### devintern mcp: stdio handshake, tools/list, delegate_task, get_task, list_my_tasks, cancel_task

- Surface: `devintern mcp` (external dependency: `@modelcontextprotocol/sdk` and what MCP clients send)
- Status: `default`
- Evidence: `tests/local/mcp-delegation.test.ts` ("MCP-1 …") with the hand-framed stdio client in `helpers/mcp-client.ts`, no worker daemon. `initialize` reports server name `devintern`; `tools/list` includes `delegate_task`, `wait_for_tasks`, `list_my_tasks`, `get_task`, `update_task`, `cancel_task`, `propose_task`, `propose_workspace_change`, `get_queue`, and `list_runs`. `delegate_task` with a repo, title, body, and idempotency key returns a `local-…` task key with `deduplicated: false`; `worker queue --json` and `worker task show <key> --json` show it pending with that title and body; a second call with the same key returns the same key with `deduplicated: true` and no second row. `get_task` returns the full brief, `list_my_tasks` with the key prefix returns exactly that task, `cancel_task` returns `outcome: "cancelled"`, and `task show` then reports `cancelled`. An unknown repo and a 20,001-character body each return `isError` with a readable message, the server keeps answering `tools/list`, and nothing is enqueued. Every stdout line of the server across the session is a JSON-RPC 2.0 message (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: the read tools' payloads (only their presence in `tools/list`); `--connect` bridge relay; a real MCP client (Claude Code, Codex) and SDK version drift beyond the handshake.
- Last reviewed: 2026-12-03

### devintern mcp: allow_direct_delegation = false routes to propose_task, and worker proposals list/show/apply/discard

- Surface: `devintern mcp` and `devintern worker proposals`
- Status: `default`
- Evidence: `tests/local/mcp-delegation.test.ts` ("MCP-2 …"), no worker daemon. With `[mcp] allow_direct_delegation = false`, `delegate_task` is an `isError` result that names `propose_task` and nothing is enqueued. Within the same server session, removing the setting lets the next `delegate_task` enqueue and restoring it refuses the next one again (read on every call). Two `propose_task` proposals appear in `worker proposals list --json`; `show <id> --json` returns kind `task` with repo, title, and body; `apply <id> --json` marks it `applied` and the task key in its result shows up in `worker queue --json`; a second `apply <id>` exits 1 with `code: "not_pending"` and enqueues nothing; `discard <id>` removes the other one from the pending list (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `propose_run_automation` and its apply through a running worker's dashboard; an interrupted (stale `applying`) apply; text-mode `worker proposals` output.
- Last reviewed: 2026-12-03

### devintern mcp: propose_workspace_change, then worker proposals apply writes workspace.toml (stale and secret-moving proposals refused)

- Surface: `devintern mcp` and `devintern worker proposals`
- Status: `default`
- Evidence: `tests/local/mcp-delegation.test.ts` ("MCP-3 …"), no worker daemon, with a fake inline secret in the repo's `[repos.env]`. `get_workspace_config` returns the text with that secret as `__DEVINTERN_SECRET_1__`. A proposal that moves the placeholder to another env key is refused at propose time ("used somewhere new") and stores nothing. A `max_concurrency` 1 → 2 edit is stored with a diff, and `worker proposals apply <id> --json` reports `reload: "no_worker"` and leaves `workspace.toml` equal to the original with exactly that line changed. A proposal made against the old `baseHash` is refused at propose time; a proposal whose `workspace.toml` the user edits before apply exits 1 with `code: "conflict"` and the file keeps the user's edit. The fake secret never appears in any MCP result, the server's stdout or stderr, or the `worker proposals` output (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: apply with a running worker (live reload applied, rejected, or restart required); URL-credential secrets moving host; `validate_workspace_config` errors; `[assistant] auto_apply`.
- Last reviewed: 2026-12-03

### worker doctor: GitHub Issues tracker credentials and task-query dry run

- Gap: `e2e-worker-commands-doctor-github-issues`
- Surface: `devintern worker` surface (external dependency: GitHub's REST and search APIs)
- Status: `default`
- Evidence: `tests/local/worker-doctor-trackers-github.test.ts` against `providers/fake-github-issues.ts`, with `GITHUB_TOKEN` and `GITHUB_REPO` only in the workspace `.env`, `gh` off PATH, and the relay pinned to a closed loopback port. A valid token passes **Tracker credentials** and **Task query** reports `2 tasks match` after one search, exit 0. A wrong token exits 1 with "GitHub rejected GITHUB_TOKEN (HTTP 401): …" and the new-token hint naming the `.env`; the dry run is `not run (tracker credential check failed)` and no search is sent. A missing token exits 1 with `missing GITHUB_TOKEN` and `not run (missing tracker credentials)`, and no request reaches the fake. A query answered with 422 exits 1 with the credential row passing, the GitHub API error, and the `Fix [defaults].task_query …` hint. Tokens never appear raw or URL-encoded; no write is sent, no state database or lock is created, and the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `[[teams]]` sources; `--offline`; a token without access to the repository (403/404 on `GITHUB_REPO`); a missing `GITHUB_REPO`; a stored GitHub sign-in; a dry-run timeout; live GitHub drift (the 422 body is the fake's, not GitHub's).
- Last reviewed: 2026-12-22

### `worker init --non-interactive`: tracker credential probe and query dry run (GitHub Issues)

- Gap: `e2e-worker-commands-init-github-issues-probe`
- Surface: `devintern worker` surface (external dependency: GitHub's REST and search APIs)
- Status: `default`
- Evidence: `tests/local/worker-init-trackers-github.test.ts` ("… a rejected token or query is never saved …", "… a query with no matches warns …") against `providers/fake-github-issues.ts`, credentials only in a 0600 `--env-file`, `gh` off PATH. A wrong token exits 1 with `filesWritten: []`, a failed `tracker-auth` check (HTTP 401), `query` `skipped`, a `fix-credentials` next step, no search, no workspace file, and the `--env-file` kept despite `--remove-env-file`. A query answered with 422 exits 1 with a failed `query` check, `fix-query`, and no workspace file. A valid setup reports `2 tasks match` and saves the default query and credentials (0600 `.env`). A wrong token with `--yes` over the saved workspace leaves `workspace.toml` and `.env` byte-identical. With no issues, `query` is a `warn` ("0 tasks match"), exit 0, and the workspace is written. Tokens never appear raw or URL-encoded; the refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `GITHUB_REPO` derived from a GitHub `origin` (the success path is in `worker-github-onboarding-pickup.test.ts`); a token without access to the repository; a `gh` CLI token or stored sign-in as the tracker credential; a probe timeout; text-mode output; live GitHub drift.
- Last reviewed: 2026-12-22

### `worker init --non-interactive --create-label` (GitHub Issues)

- Gap: `e2e-worker-commands-init-github-create-label`
- Surface: `devintern worker` surface (external dependency: GitHub's label API)
- Status: `default`
- Evidence: `tests/local/worker-init-trackers-github.test.ts` ("… --create-label creates the devintern label exactly once"): with the default query and no repository label, a plain run exits 0 with the `label` check `warn` and sends no write. `--create-label` sends exactly one `POST /repos/:slug/labels` (201; name `devintern`, color `5319e7`, a description) and reports `labelCreated: true`. A re-run passes the check ("GitHub has the devintern label") and sends no second write (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a token without permission to create labels; a label lookup failure; the `query-labels` warning for a custom query on GitHub (covered on GitLab only); live GitHub drift.
- Last reviewed: 2026-12-22

### devintern mcp: wait_for_tasks on real runs (`all` and `any`)

- Surface: `devintern mcp` with a running worker (external dependency: `@modelcontextprotocol/sdk` and what MCP clients send)
- Status: `default`
- Evidence: `tests/local/mcp-worker-wait.test.ts` ("MCP-W1 …"), gap `e2e-worker-commands-mcp-wait-for-tasks`. Two delegated tasks, one whose agent succeeds and one whose agent fails: `mode: "all"` returns `done` with `result.outcome: "branch_pushed"` and its branch for the first, `failed` with an error for the second, and `errorCode: "task_failed"`. With one task held in flight by a gated harness stub, `mode: "any"` returns once the other settles, lists the held one as `running` with no result, and has no `errorCode`. Both times `tasks` equals `worker wait --json` (`--any`), which exits 1 and 0. After release the held task is reported `done`. Every server stdout line is JSON-RPC and a refusing proxy records no request (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `pr_opened` and `pr_updated` results against a code host; a cancelled task in the awaited set; the 600-second cap; `delegate_task`'s own wait options; `--connect`; a real MCP client (Claude Code, Codex), so client or SDK drift is not detected.
- Last reviewed: 2026-12-25

### devintern mcp: wait_for_tasks that cannot finish (no worker, timeout, unknown key, cancelled call)

- Surface: `devintern mcp`, without and with a running worker (external dependency: MCP progress and cancellation notifications)
- Status: `default`
- Evidence: `tests/local/mcp-worker-wait.test.ts` ("MCP-W2 …" and "MCP-W3 …"), gap `e2e-worker-commands-mcp-wait-without-worker`. With no worker, a 100-second wait on a pending task returns within 30 seconds with `errorCode: "no_worker"`, `timedOut: false`, and a next step that starts the worker service; the task stays `pending` in `worker queue` and `worker task show`. A known and an unknown key together give an `isError` result with `not_found` that names only the unknown key. With a worker and a held task, `timeoutSeconds: 2` returns `timedOut: true`, `wait_timeout`, and status `running`. A second wait with a progress token gets its first `notifications/progress` after about 15 seconds (`total` is the timeout) and is then cancelled with `notifications/cancelled`: the server never answers it, keeps serving `tools/list`, `get_task`, and another `wait_for_tasks`, and the released task finishes in one `succeeded` run (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: that the server stops polling after a cancel (the SDK drops both the answer and progress of a cancelled call, so stdio cannot show it); a worker that dies during the wait and the restart grace; more than one progress notification.
- Observed (unconfirmed intent): with no worker running, the wait lists the task as `status: "failed"` with "The worker stopped before the task finished." although the row is still `pending` and no worker had ever started. `worker wait --json` does the same. The test pins the error and `no_worker`, and only that the status is not `done`.
- Last reviewed: 2026-12-25

### devintern mcp: update_task before and after the worker claims the task

- Surface: `devintern mcp` with a worker started after the edit
- Status: `default`
- Evidence: `tests/local/mcp-worker-wait.test.ts` ("MCP-W4 …"), gap `e2e-worker-commands-mcp-update-task`. Changing title, body, harness, and model of a queued task returns `outcome: "updated"` with `editCount: 1`, and `worker task show --json` shows all four. An update with a stale `expectedEditCount` is an `isError` result with `conflict` and leaves `task show` identical. Once the worker has claimed the task (the edited harness's stub holds it), an update is refused with `not_pending` and `task show` is again identical; the released task finishes in one `succeeded` run. The agent's recorded input holds the edited title, body, and `--model`, and none of the original, stale, or late text (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: `after`, `removeAfter`, `clearAfter`, `dependencyMode`, and `effort` through MCP; updating a settled task; invalid fields.
- Last reviewed: 2026-12-25

### `worker add --after`: merging the PR of a run its agent reported as blocked releases the dependent

- Surface: `devintern worker` surface (external dependency: the GitHub PR API)
- Status: `default`
- Evidence: `tests/local/worker-github-dependency-bases.test.ts` ("merging the PR of a run its agent reported as blocked …"), against `providers/fake-github-stacked-pulls.ts`. A and X report `blocked` (`E2EOUTCOMEBLOCKED`), open their PRs, and end `escalated`; their `--after` dependents are `blocked` in `worker queue --json` with a reason naming the upstream and have no run. After X's PR is closed (the worker's PR registry records `closed`) and A's PR is merged on the fake, B runs without further commands, succeeds, and its branch contains A's merge commit. A keeps `escalated` and its `blocked: …` reason. X's dependent is still `blocked` with no run or PR. `unexpectedRequests` is empty (`bun run --filter @getdevintern/code build`, then from `packages/e2e`: `bun test tests/local/worker-github-dependency-bases.test.ts`)
- Missing: the 5-minute GitHub merge lookup for a PR no review poller watches (here the poller sees the merge); a tracker ticket or cross-repo dependency; a blocked run that opened no PR; live GitHub behavior.
- Last reviewed: 2026-12-26

### `worker add --stack`: the dependent branches from what `origin` has for its base, not from the worker's local copy

- Surface: `devintern worker` surface (Git remote)
- Status: `default`
- Evidence: `tests/local/worker-github-dependency-bases.test.ts` ("--stack: the dependent branches from origin's rewritten base …"). After A's PR opens, a separate clone amends A's commit and force-pushes; the worker's local `feature/<A>` still points at the old commit. B, enqueued afterwards, succeeds, its branch contains A's new head and not the old commit, carries one own commit, targets `feature/<A>`, and no `MERGE_HEAD` or rebase directory is left in the worker's repository (`bun run --filter @getdevintern/code build`, then from `packages/e2e`: `bun test tests/local/worker-github-dependency-bases.test.ts`)
- Missing: a base branch whose fetch fails (last fetched copy or local branch); a local base with unpushed commits outside a stack; a manual (non-worker) checkout; a live host.
- Last reviewed: 2026-12-26

### `worker add --after --stack`: a `Target branch:` line overrides the stacked base

- Surface: `devintern worker` surface (external dependency: the GitHub PR API)
- Status: `default`
- Evidence: `tests/local/worker-github-dependency-bases.test.ts` ("Target branch: overrides the stacked base …"). While A's PR is open, B with `Target branch: release` opens its PR into `release`, contains the `release` head and not A's commit, has no `Stacked on` note, and the log says the line wins over the stacked base. C names a branch the remote lacks: its PR goes to the default branch (not A's), without A's commit or a `Stacked on` note, and the log says `not found on remote, falling back` (`bun run --filter @getdevintern/code build`, then from `packages/e2e`: `bun test tests/local/worker-github-dependency-bases.test.ts`)
- Missing: the `Base branch:` and `PR target:` spellings and markdown-formatted lines; tracker tickets; a non-GitHub host; live GitHub behavior.
- Last reviewed: 2026-12-26

### `worker suggestions` and `worker add --suggestion <id>`: list, delegate once, retry, and refusals

- Surface: `devintern worker` surface (with the embedded dashboard's `/api/suggestions`), gap `e2e-worker-commands-suggestions-cli`
- Status: `default`
- Evidence: `tests/local/worker-suggestions-cli.test.ts`. After an automation run that reported four suggestions, `worker suggestions` lists each with its kind, repository, automation, and title, and `--json` equals `GET /api/suggestions`. `worker add --suggestion <id> --idempotency-key <key> --json` queues one task for the suggestion's repository (not the run's), and the suggestion is `delegated` with that `taskKey` and gone from the open lists in the CLI and the dashboard API. While the task is active, the same key returns the same task with `deduplicated: true`; no key or another key is `conflict`. The task pushes to the right repository and its run links to the parent run; after it settles, the old key is `conflict` too. An unknown index or run (`not_found`), a `config` or `note` suggestion, a malformed id, `--resume` with `--suggestion`, and `--body` with `--body-file` (`invalid_arguments`), and a dismissed suggestion (`conflict`) each exit 1 with one JSON object, and leave the queue and the suggestions unchanged; the same arguments with a valid id are then accepted. The refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then from `packages/e2e`: `bun test tests/local/worker-suggestions-cli.test.ts`)
- Missing: more than 50 open suggestions; two concurrent `worker add` calls for one suggestion; `--parent-run` with `--suggestion`; a call from inside an agent run or its sandbox. The agent is a stub, so whether a live agent reports a valid suggestions block is unproven.
- Last reviewed: 2026-12-27

### `devintern automations add`: what it writes and what it refuses, with `automations list` and `show`

- Surface: `devintern automations` surface, gap `e2e-worker-commands-automations-add-refusals`
- Status: `default`
- Evidence: `tests/local/automations-add.test.ts`. `add <pack>` appends one entry behind the untouched original text and writes `prompts/<id>.md`; repeating it changes nothing; `--id` and `--disabled` are honored. After an edit to `cron`, `enabled`, `open_pr`, or the prompt file, or with a hand-written `prompts/<id>.md`, `add` exits 1, names the reason and the way out, and both files stay byte-identical. With several repositories, a missing, unknown, or `manual_only` `--repo` is refused without writing, and so are an unknown pack and a second repository under the same id. `show` prints the schedule, flags, and prompt that were installed, and `list` names exactly the bundled packs with their schedules. The refusing proxy sees zero requests (`bun run --filter @getdevintern/code build`, then from `packages/e2e`: `bun test tests/local/automations-add.test.ts`)
- Missing: `--workspace <path>`; an invalid `--id`; an entry with an inline `prompt` from an older release; a newer pack version; an unwritable workspace; a running worker picking up the CLI-added entry (`tests/local/dashboard-add-automation.test.ts` covers that for the dashboard). No live agent runs an installed prompt.
- Observed (unconfirmed intent): `docs/code/automation-packs.md` says `add` refuses when the entry was edited, but after adding `model` or `harness` to the entry it exits 0 with "already installed; unchanged". The files stay untouched, which is all the test asserts for that case.
- Last reviewed: 2026-12-27

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 7: `worker add` full option matrix (`--body-file`, idempotency, resume, wait, wait-timeout, workspace, validation and deduplication).
- Priority 8: `worker scaffold`, `add-repo`, `run-now`, and `connect status` in temp homes (`connect` validation and `connect sentry` are covered by `tests/local/worker-connect.test.ts`; `connect status` still needs a relay session).

## Test notes

### Worker `worker add` option matrix

The default local suite (`tests/local/worker-add-options.test.ts`) drives the built
CLI's `devintern worker add` through every documented option against a throwaway
workspace and a local bare Git remote seeded from `fixtures/simple-project`; no
tracker or hosted code host is involved. Enqueue-only cases cover `--title`,
`--body`, `--body-file <path>`, `--body-file -` stdin, `--idempotency-key`,
`--workspace`, `--json`, and the validation errors. Daemon cases cover `--wait`,
`--wait-timeout` (`0` and a bounded timeout through `E2E_AGENT_DELAY_MS`), and
`--resume`, asserting the pushed branch/commit directly on the bare remote rather
than a pull request.

### Worker workspace bootstrap (`worker scaffold` and `worker add-repo`)

The default local suite (`tests/local/worker-workspace-bootstrap.test.ts`) drives
the built CLI's non-interactive onboarding path in a temporary HOME and
workspace. It seeds a local bare Git remote and a checkout (no network, tracker,
or credentials), then asserts the on-disk result rather than CLI prose:

- `worker scaffold` writes `workspace.toml` and the shared `.env` with mode
  `0600`; a second run exits non-zero without changing either file.
- The generated TOML parses through a follow-up `worker add` invocation.
- `worker add-repo` derives a filesystem-safe `[[repos]]` name from the remote,
  does not pin a transient `origin/HEAD`, and seeds a `[[routing.rules]]` entry
  from `JIRA_DEFAULT_PROJECT_KEY` (or `LINEAR_DEFAULT_TEAM_KEY`).
- Missing repo env keys merge into the shared `.env`; conflicting values are
  demoted to the repo's inline `[repos.env]` instead of overwriting shared
  values.
- Re-running `add-repo` is idempotent, and running from a package subdirectory
  still resolves the repository-root `.devintern-code/.env`.
- A missing workspace or a checkout without an `origin` exits non-zero and
  writes nothing.

The temporary root (HOME, workspace, bare remote, and seed checkout) is removed
in `finally`; the run creates no resource outside it.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker connect validation and Sentry connect

`tests/local/worker-connect.test.ts` runs the built CLI's `devintern worker
connect` against a workspace bootstrapped with `worker scaffold` and
`worker add-repo`. `WORKER_RELAY_URL` and `DEVINTERN_API_BASE` point at a
loopback recorder, and every case asserts it received zero requests.

- Unsupported targets, `--team` with `status`/`sentry`, `--repo` with a
  target without error monitors, `--disconnect` with a non-GitLab target, and a missing
  `--workspace` each exit 1 with their exact error. `workspace.toml`, `.env`,
  and `env/` stay byte-identical. `--help` lists every target.
- `connect sentry` with piped (non-TTY) stdin exits 1 and writes nothing.
- The interactive Sentry flow runs on a Bun pseudo-terminal
  (`Bun.spawn({ terminal })`) against `providers/fake-sentry.ts`. A valid token
  writes exactly one `[[error_monitors]]` entry and a mode-`0600` token file,
  and the token stays out of `workspace.toml`. A re-run with `SENTRY_AUTH_TOKEN`
  in the environment adds no duplicate. Comma-separated projects get one monitor
  each, or nothing when one fails its check; a monitor whose `env_file` has no
  token gets the entered one, and `worker doctor --json` warns about a token
  that only the shell has until then. A token the fake rejects with 401
  writes nothing. An unknown `--repo` fails before any prompt, and in a
  two-repo workspace cwd's `origin` selects the repository.
- The token prompt is visible by design, so the PTY echoes the typed token once.
  The suite asserts it appears exactly once, right after its prompt, so the
  CLI's own log lines never repeat it.

PTY cases skip with a logged reason only where Bun has no pseudo-terminal
support (Windows). Relay targets need a signed-in relay session and stay out of
this offline suite.

### Worker ad-hoc task dependencies (`--after`, `Depends on:`)

`tests/local/worker-add-dependencies.test.ts` runs the built worker daemon
against a local bare remote with the deterministic fake agent. The workspace
omits `--create-pr`, so a dependency that succeeds without a PR satisfies
`merged` mode, the default for a repo without a code-host platform. State is
read only through `worker queue --json`, `worker runs --task-key … --json`, and
`worker runs show <id> --json`.

- A chain proves that `--after` and a `**Depends on**:` body line both hold a
  dependent `waiting` while its dependency runs (`E2E_AGENT_GATE` holds the
  agent until both are observed). Slots are free and a later independent task
  starts meanwhile, so only the dependency holds them back. Each dependent's run
  then starts no earlier than the dependency's `finishedAt`.
- Validation, with no daemon: an unknown `--after` key and a key from another
  `[[repos]]` entry exit non-zero and leave the queue unchanged; a
  `Depends on:` line naming no ad-hoc task prints the `Ignoring 'Depends on:'`
  warning and enqueues without a dependency.
- A dependency failed with `E2E_FAIL_PROMPT_MARKER` blocks its dependent, which
  has no run while a later task completes. After the marker is removed,
  `worker add --resume` on the dependency succeeds and the dependent runs.

### Worker GitHub stacked dependencies (`--stack`, `--wait-merge`, stacked-PR maintainer)

`tests/local/worker-github-stacked-dependencies.test.ts` runs the built worker
daemon with the deterministic fake agent against a local bare remote that the
git wrapper presents as `https://github.com/e2e-org/fixture.git`. The multi-PR
fake `providers/fake-github-stacked-pulls.ts` (a subclass of
`FakeGitHubWorkerPulls`, wired in through the new `createFake` option of
`helpers/github-offline-worker.ts`) keeps a table of PRs with `base.ref`,
`head.ref`, `state`, `merged`, and `merged_at`, serves list/find by `head=`,
`GET` and `PATCH /pulls/:n`, issue comments, and labels, and merges a PR with
`mergePr` (a squash commit on the bare remote's target branch). Prerequisite:
the built CLI (`bun run --filter @getdevintern/code build`). No network is used.

- Each task's prompt carries `E2ESTACKFILE<TOKEN>`, a new additive mode of
  `helpers/fake-agent.ts` that writes `src/stack-<token>.ts`, so a branch built
  on another task's branch still gets a distinct, non-conflicting commit.
- `WORKER_STACKED_PRS_INTERVAL_SECONDS=5` (the product minimum) bounds the
  maintainer's pass.
- Four tests: `--stack` opens a PR based on A's branch with the "Stacked on"
  note; the GitHub default (no flag) stacks, rebases B when A's branch moves,
  then retargets and rebases B after A's squash merge; A closed without merging
  leaves B untouched with the blocked notice and a blocked dependent;
  `--wait-merge` waits `waiting` until A is merged, then branches from the
  default branch.

### Worker GitHub stacked restack conflicts

`tests/local/worker-github-stacked-restack.test.ts` reuses the stacked fixture
(task A's and B's PRs open, B stacked on A, `WORKER_STACKED_PRS_INTERVAL_SECONDS=5`)
with `providers/fake-github-stacked-pulls.ts`, which now supports
`deriveMergeability` (an open PR is `dirty` while its head cannot merge into its
base). Content conflicts are built in a scratch clone and pushed straight to the
local bare remote; branch heads are read from the bare remote. Prerequisite: the
built CLI (`bun run --filter @getdevintern/code build`); run with
`bun test tests/local/worker-github-stacked-restack.test.ts` from `packages/e2e`.

- Merge fallback: an earlier resolution merge on B's branch makes the rebase
  conflict again; the worker pushes a two-parent merge of A's new head.
- Real conflict: nothing is pushed; once the fake reports B dirty, base sync
  starts a conflict-resolution run.
- Rewritten base: A is force-pushed past a commit B built on; nothing is pushed
  and the log asks for a hand rebase.

### Worker `worker cancel`

`tests/local/worker-cancel.test.ts` cancels a pending task with no worker
running, re-cancels it, cancels an unknown key, and checks that an `--after`
dependent of the cancelled task is `blocked`. With the daemon running a task
held by `E2E_AGENT_GATE` in the only slot, it cancels a second task that a
background `worker add --wait --json` is waiting on (the waiter exits 3 with
`status: "cancelled"` while the held task is still running), cancels the held
task (its row settles `cancelled` and its run `abandoned`, with the branch
kept), and runs a later task to completion to show no pending-cancelled or blocked task ever started.

A second test in the same file drives the dashboard **Cancel task** API
(`POST /api/tasks/:id/cancel`) on a standalone `devintern dashboard` bound to an
ephemeral loopback port against the same workspace. With no worker running, it
checks that a POST without the write-guard headers, a numeric reason, and a
501-character reason are rejected without changing the row, then cancels that
task by its numeric row id. With a held task in the only slot, it cancels a task
a background `worker add --wait --json` is waiting on (exit 3,
`status: "cancelled"`), stops the held task (200/202
`cancelled`/`cancelling`), and checks `already_cancelled` and `not_found`.
`worker add --resume` on each pending-cancelled task exits non-zero with
"a cancelled task cannot be resumed" and enqueues nothing; a running-cancelled
task keeps its branch and run so it can be resumed. A later task
then completes, and the pending-cancelled tasks have no run and no branch on the
bare remote while the running cancel never pushed its branch. This test keeps the default `--create-pr` task args, so runs push to the
bare remote.

Prerequisites: the built CLI only (no tracker, code host, network, or
credentials). Each test uses its own temporary HOME, workspace, and queue
database, and stops the dashboard, the worker, and any background `--wait`
process in `finally`.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker read-only commands and dashboard API parity

`tests/local/worker-read-commands.test.ts` starts a `WorkerFixture` with the
embedded dashboard on an ephemeral `127.0.0.1` port and one never-due
`[[automations]]` entry. Before the daemon starts it enqueues one ad-hoc task
for the deterministic agent, cancels a second task, and adds a third `--after`
the cancelled one, so the queue keeps one `blocked` item without a slow agent.
Once the run succeeds, each read command's `--json` body is compared with its
`GET /api/...` route. The route is read before and after each CLI call, and the
comparison runs only when both reads agree, so a log line the idle worker writes
in between cannot cause a false mismatch. Only `overview.generatedAt` (the
handler's wall-clock time) is removed before comparing.

A second test, on its own fixture with the same history, stops the worker and
runs the commands from the state database alone: exit 0, valid JSON, the run
still listed, `status` and `overview` reporting `stopped`. Each human form exits
0 with non-empty output, and an unknown run id exits 1. A third test, with no
worker, covers bad `--workspace`, `--window`, and `--level` inputs.
The daemon and every CLI call get `HTTP(S)_PROXY` pointing at a refusing
recorder (loopback bypassed), which must see zero requests.

### Worker doctor

`tests/local/worker-doctor.test.ts` runs `devintern worker doctor` against a
prepared but never started `WorkerFixture` workspace: a local bare remote, the
deterministic agent through `AGENT_CLI_PATH`, and one automation. It asserts
the rendered check lines and exit codes for the ready path, `--offline`,
licensing turned on with no key or session (fails closed in the isolated HOME
with no request sent), a busy dashboard port, a missing `workspace.toml`, a
nonexistent remote path, unparseable TOML, and the rejected `--json`. It
rewrites `workspace.toml` between cases. A random fake `GITHUB_TOKEN` in the
workspace `.env` must not appear in stdout or stderr, raw or URL-encoded.

### Worker doctor tracker checks

`tests/local/worker-doctor-trackers.test.ts` runs `devintern worker doctor`
against a prepared, never started `WorkerFixture` workspace with
`[defaults].tracker = "jira"` and in-process `FakeJiraTracker` servers on
loopback. Jira credentials live only in the workspace `.env`, a team
`env_file`, or `[teams.env]`, with random fake tokens; the child environment
carries none.

- `[defaults].task_query`: the ready path reports the dry-run match count and
  the fake's `searches` equal the configured JQL. A query rejected through
  `FakeJiraTracker.rejectSearchesContaining` (400 with `errorMessages`, as Jira
  answers an unknown status) fails with the `[defaults].task_query` hint. A
  `.env` without `JIRA_API_TOKEN` fails the credential row, the dry run is not
  run, and the fake records no search.
- `[[teams]]`: two teams on two fakes pass independently. Breaking one team's
  credentials (in `[teams.env]`, then in its `env_file`) or query fails only
  that team, and the other team's dry run still runs.
- `--offline` keeps the local credential check and skips every dry run as a
  warning with no request.

Prerequisites for all three: the built CLI only (no real tracker, code host,
network, or credentials; the tracker suite uses loopback fake Jira servers).
Each test owns one temporary root (HOME, workspace, state database, bare
remote) and removes it in `finally` together with the daemon, the recording
proxy, the fake trackers, and any listener it bound.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker doctor tracker checks: Linear, Trello, Azure DevOps

`tests/local/worker-doctor-trackers-more.test.ts` runs `devintern worker doctor`
the same way as the Jira file, against `FakeLinearTracker`,
`FakeTrelloTracker`, and `FakeAzureDevOpsTracker` on loopback. Each fake is
started with a caller-chosen random secret (`apiKey`, `apiToken`, `pat`
options) and answers any other credential with that provider's 401, so a
passing check proves doctor sent the configured secret. Shared helpers
(`doctorWithout`, `expectLines`, `dotenv`, `randomToken`) live in
`helpers/worker-doctor.ts` and are also used by the Jira file.

- Linear: pass with the match count and one recorded filter; a filter rejected
  through `rejectSearchFiltersContaining` (HTTP 400, GraphQL `errors`); a wrong
  key (one 401, no search); a missing `LINEAR_API_KEY` (no GraphQL operation).
  The fake answers the credential probe's `Teams` operation.
- Trello: the same matrix for `[defaults]` through `rejectSearchesContaining`
  (HTTP 400, plain text), plus a `[[teams]]` source with `[teams.env]`
  credentials that asserts the `trello (team "ops")` label and both team hints.
- Azure DevOps: pass with the match count and one recorded WIQL, `--offline`,
  WIQL rejected through `rejectWiqlContaining` (HTTP 400, `TF51005`), a wrong
  PAT (one 401, no WIQL), and a missing `AZURE_DEVOPS_PAT` (no request), with
  the PAT checked raw, URL-encoded, and as base64 `:PAT`.

Prerequisites: the built CLI only (no real tracker, network, or credentials).
Each test owns one temporary root and removes it in `finally` with the
recording proxy and the fake tracker.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker doctor tracker checks: Asana, GitLab Issues

`tests/local/worker-doctor-trackers-asana-gitlab.test.ts` runs `devintern
worker doctor` the same way, with the shared `withDoctorWorker` wrapper in
`helpers/worker-doctor.ts` (recording proxy, prepared but never started
`WorkerFixture`, and cleanup of the worker, fake, and proxy in `finally`). It
proves the credential probe and the dry run reach a fake that only accepts
the configured secret.

- Asana: `FakeAsanaTracker` started with a random `apiToken`, which it
  enforces on every route with Asana's 401 body. The fake opt-in and
  `ASANA_API_BASE_URL` are set in the child environment because the client
  reads them at import. Cases: pass (`GET /projects` probe, project-GID query
  with 2 matches), a wrong token (one 401, no listing), and a missing
  `ASANA_API_TOKEN` (no request).
- GitLab Issues: `FakeGitLabIssues` with its random `PRIVATE-TOKEN` and
  `GITLAB_BASE_URL` in the `.env`. Cases: pass (`/user` probe, label query
  with 2 matches), a wrong token (401, no search), and a nonexistent
  `GITLAB_PROJECT` (the fake answers GitLab's `404 Project Not Found`, so the
  dry run fails while the credential row passes).

GitHub Issues has its own section at the end of these notes.

Prerequisites: the built CLI only (no real tracker, network, or credentials).
Each test owns one temporary root and removes it in `finally` with the
recording proxy and the fake tracker.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker init (`worker init`, non-interactive and wizard)

`tests/local/worker-init-noninteractive.test.ts` runs the built CLI's
`devintern worker init --non-interactive` with stdin closed and no TTY. Each
test owns a temporary root (`helpers/worker-init.ts`): HOME, the workspace, a
Markdown task folder with one `status: todo` task, and a checkout whose
`origin` is a local bare repository, so the query and repository checks run
for real without a network. PATH is built from scratch (`git`, `which`, `bun`,
and a stub `claude` when the test wants an agent), so an agent CLI installed on
the host cannot change the harness verdict. Assertions read the `--json`
document and the files on disk rather than CLI prose, except for the one-line
input errors. Fake secrets (a `GITHUB_TOKEN` and a `LICENSE_KEY` in a 0600
`--env-file`) must reach the workspace `.env` and never stdout or stderr, raw
or URL-encoded, in JSON mode, text mode, or a follow-up `worker doctor`.

`tests/local/worker-init-wizard.test.ts` drives the interactive wizard on a Bun
pseudo-terminal (`Bun.spawn({ terminal })`) with no extra system packages.
Ctrl+D and Ctrl+C are sent as the raw bytes `\x04` and `\x03` through the PTY:
closing stdin, or `script` with `</dev/null`, never delivers EOF to the
wizard's raw-mode readline. Most cases skip the license check (`DEVINTERN_SKIP_LICENSE_CHECK=1`);
the check passes, so the sign-in step starts nothing and relay pairing is
skipped. The sign-in cases turn licensing on with no key or session instead:
the step prints the address and confirmation code with no yes/no before them,
Enter skips the wait without a second sign-in, and Ctrl+D or Ctrl+C there
pauses setup. The PATH has no `systemctl`, so no service step is offered.
HTTP(S) goes through a refusing loopback proxy that must see zero requests,
except the sign-in wait's own polling of devintern.com. The PTY cases skip only
where Bun has no PTY support (Windows). GitHub Issues cases run against
`FakeGitHubIssues` with an exported `GITHUB_TOKEN` and stop at the query prompt:
a GitHub `origin` is used without a repository or status-label question, the
repository is asked for a local `origin` or one with issues disabled, and
`--customize` asks both.

`tests/local/worker-init-try.test.ts` also covers GitHub, Linear and Jira picked
as the tracker with the DevIntern sign-in skipped, against a capabilities-only
relay: exit 2, one question and one wait, a saved tracker and query, the closing
list in order, the same steps from `worker doctor --json`, and the connection
offered again by `worker init` and `init`.

### Worker init against tracker fakes (`worker init --non-interactive`)

`tests/local/worker-init-trackers.test.ts` runs the built CLI's `devintern
worker init --non-interactive --json` with the `WorkerInitFixture` (temporary
HOME, workspace, local bare `origin`, stub `claude` CLI) behind a refusing
recording proxy that must see zero requests. Credentials go only through a
0600 `--env-file`, each fake is started with a random per-run secret and
answers any other with the provider's 401, so a passing probe proves init sent
the configured value.

- Jira (`FakeJiraTracker` with its opt-in `apiToken` option): a rejected token
  and a rejected JQL each exit 1 and leave no workspace file; the happy path
  saves the JQL and credentials and `worker doctor` agrees; a rejected token
  with `--yes` leaves the saved files byte-identical. Leftover files are
  scanned for both tokens.
- Linear (`FakeLinearTracker`): the same probe and dry run through a GraphQL
  API, with `--remove-env-file` deleting the `--env-file` after success, plus
  the `--remove-env-file`-without-`--env-file` input error.
- GitLab Issues (`FakeGitLabIssues`, which now also serves
  `GET /projects/:id/labels/:name` and records `POST /projects/:id/labels`):
  the missing `devintern` label warns without `--create-label`, is created
  once with it, is not created again on a re-run, and a custom query naming a
  missing label gets the `query-labels` warning without creating it.

`tests/local/worker-init-trackers-more.test.ts` runs the same flow (sharing
`helpers/worker-init-trackers.ts` with the file above) for the remaining
trackers that have an offline fake:

- Trello (`FakeTrelloTracker` with its `apiKey`/`apiToken` options, which now
  also serves `GET /1/boards/:id` and answers an unknown board with Trello's
  plain-text 404): a rejected token, then an unknown board short link (the
  probe passes, the dry run fails), each exit 1 with no workspace file; the
  happy path saves the query, board id, and token.
- Azure DevOps (`FakeAzureDevOpsTracker` with its `pat` option): a rejected
  PAT and a TF51005-rejected WIQL each exit 1 with no workspace file; the
  happy path saves the WIQL and PAT; a rejected PAT with `--yes` leaves the
  saved files byte-identical.
- Asana (`FakeAsanaTracker` with its `apiToken` option): a rejected token and
  an unknown project GID each exit 1 with no workspace file; the happy path
  saves the query and token.

Endpoint overrides go where the product reads them: `TRELLO_API_BASE_URL`,
`DEVINTERN_E2E_FAKE_AZURE_DEVOPS`, `DEVINTERN_E2E_FAKE_ASANA`, and
`ASANA_API_BASE_URL` in the child environment; `AZURE_DEVOPS_BASE_URL` in the
`--env-file` with the other Azure DevOps settings.

Prerequisites: the built CLI only (no real tracker, network, or credentials).
Each test removes its temporary root, the fake, and the proxy in `finally`,
attempting every step and reporting any that failed.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker init blank-machine smoke (Docker)

`tests/docker/worker-init.test.ts` is opt-in because it needs a Docker daemon.
`bun run --filter @devintern/e2e test:docker` (scripts/docker.ts) packs the
built CLI with `bun pm pack`, builds `docker/worker-init/Dockerfile` (the
`oven/bun:<host Bun version>-debian` image, git only, a non-root user with the
host's uid, and the CLI installed with `bun add -g`), and runs the file. Each
test starts a fresh container with `--network none` and runs commands through
`docker exec` without `-i`/`-t` (no TTY, stdin closed), so the CLI sees a
first-time install: the default `~/.devintern`, no agent CLI, no session or
license, and no skip flags except where a scenario sets the license skip itself.
Scenarios: the Markdown setup with a stub agent (exit 2, `action_required`, on the missing
sign-in alone with a `sign-in` next step, doctor exiting 2 and then passing
with the license skipped, re-run refusal, `--yes` changing only the query), no agent CLI,
0 matches, the input errors, no TTY, concurrent runs, and `--env-file`
redaction. The e2e-local workflow runs it after the local suite.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test:docker
```

### `devintern mcp` delegation and proposals

`tests/local/mcp-delegation.test.ts` starts `bun <cliPath> mcp --workspace
<tmp workspace>` from the built CLI and talks newline-delimited JSON-RPC over
stdio through `helpers/mcp-client.ts`, a minimal hand-written client (the e2e
package does not depend on `@modelcontextprotocol/sdk`). The client keeps every
raw stdout line, and each test asserts all of them are JSON-RPC 2.0 messages;
stderr is printed only when a test fails. The workspace and local bare remote
come from `WorkerFixture` (`prepare()` only, the daemon is never started), with
the isolated environment, and license, update, and telemetry checks off.
Results are cross-checked with `worker queue`, `worker task show`, and
`worker proposals` `--json` output. MCP-3 uses an obviously fake inline secret
and asserts it never appears in any captured output. The server is closed by
ending its stdin (killed after 5 s) and the fixture root is removed in
`finally`. No network, credentials, or agent run are needed.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `devintern mcp` waits and updates with a running worker

`tests/local/mcp-worker-wait.test.ts` runs the same stdio client next to a real
`WorkerFixture` daemon (two concurrent tasks). `configureFailover` supplies the
harness stubs: tasks run the fixture agent at once, and tasks pinned to `codex`
block in a gated stub until the test creates its gate file, which also happens
in `finally`. `startTool` in `helpers/mcp-client.ts` starts a call with a
progress token and can cancel it. MCP-W3 waits about 15 seconds for the first
progress notification, so the file takes about 30 seconds. All HTTP(S) goes to
the refusing recording proxy, which must see nothing. No credentials, network,
or real agent CLI are needed.

```sh
bun run --filter @getdevintern/code build
# from packages/e2e
bun test tests/local/mcp-worker-wait.test.ts
```

### Worker doctor and init tracker checks: GitHub Issues

`tests/local/worker-doctor-trackers-github.test.ts` and
`tests/local/worker-init-trackers-github.test.ts` run the built CLI against
`providers/fake-github-issues.ts`. `helpers/github-fake-env.ts` loads
`helpers/github-api-redirect-preload.cjs` through `BUN_OPTIONS`, which sends
`https://api.github.com` to the fake, and pins the relay to a closed port.
`gh` is off PATH, so only the per-run token under test can authenticate, and a
refusing proxy must see zero requests.

- Doctor: the token probe and query dry run pass, then fail for a wrong token,
  a missing token, and a query answered with 422.
- Init: rejected tokens and queries are never saved (or are rolled back), a
  valid setup reports the match count, and an empty result only warns.
- Label: nothing is written without `--create-label`; with it the `devintern`
  label is created once, and a re-run creates nothing.

Prerequisites: the built CLI only (no real tracker, network, or credentials).

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# one file, from packages/e2e
bun test tests/local/worker-doctor-trackers-github.test.ts
bun test tests/local/worker-init-trackers-github.test.ts
```

### Worker GitHub dependency bases (blocked-then-merged, rewritten base, `Target branch:`)

`tests/local/worker-github-dependency-bases.test.ts` shares its setup with the
stacked dependency tests (`helpers/stacked-worker.ts`: the worker on the multi-PR
fake, `worker add` with `E2ESTACKFILE<TOKEN>`, and Git handles on the local bare
remote). It proves that merging an agent-blocked run's PR releases its dependent
while closing one does not, that a stacked dependent follows a force-pushed base
on the remote, and that a `Target branch:` line beats the stacked base.
Prerequisite: the built CLI. No network or credentials are needed; the GitHub
token is random per run and must not appear in command output or the log tail.

```sh
bun run --filter @getdevintern/code build
# from packages/e2e
bun test tests/local/worker-github-dependency-bases.test.ts
```

### Worker suggestions CLI (`worker suggestions`, `worker add --suggestion`)

`tests/local/worker-suggestions-cli.test.ts` starts a worker with the embedded
dashboard through `helpers/run-suggestions.ts`, whose stub agent ends its
automation run with a suggestions block. Agents started after that run are held
with `helpers/agent-gate.ts`, so the delegated task is still active when the
idempotent retry runs. The first test lists, delegates, retries, and lets the
task finish; the second goes through every refusal and ends with an accepted
call as the positive control. The dashboard's own Delegate is covered by
`tests/local/dashboard-run-suggestions.test.ts`. Prerequisite: the built CLI.
No network or credentials are needed.

```sh
bun run --filter @getdevintern/code build
# from packages/e2e
bun test tests/local/worker-suggestions-cli.test.ts
```

### Automation packs CLI (`automations add`, `list`, `show`)

`tests/local/automations-add.test.ts` runs the built CLI on a `WorkerFixture`
workspace without starting a worker. Each refusal compares the exact bytes of
`workspace.toml` and every file in `prompts/` before and after, and each test
ends or continues with an accepted `add` as the positive control. Expected
settings and prompts are read from the bundled catalog
(`packages/code/dist/catalog`), so a changed pack does not need a test change.
Prerequisite: the built CLI. No network or credentials are needed.

```sh
bun run --filter @getdevintern/code build
# from packages/e2e
bun test tests/local/automations-add.test.ts
```
