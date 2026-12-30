# `devintern` command e2e coverage

Scope: the one-shot `devintern` task-run command and its flags, plus the standalone `address-review`, `resolve-conflicts`, `init`, `workspace`, `doctor`, and `report` commands. Dashboard, webhook, sandbox, and auth commands live in their own area files.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Single task key or local Markdown file

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli.test.ts`
- Missing: —
- Last reviewed: 2026-11-17

### Multiple task keys and mixed Markdown/tracker batches

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-batch.test.ts`
- Missing: Additional tracker combinations.
- Last reviewed: 2026-11-17

### `--query` across trackers

- Surface: `devintern` command surface
- Status: `default` / `live`
- Evidence: `tests/local/tracker-jira-fake.test.ts`, `tests/local/tracker-linear-fake.test.ts`, live tracker suites
- Missing: Additional tracker combinations.
- Last reviewed: 2026-11-17

### `--create-pr`, `--pr-target-branch` explicit

- Surface: `devintern` command surface
- Status: `default` / `live`
- Evidence: local + provider suites. GitHub one-shot: `tests/local/cli-create-pr-github.test.ts` (offline GitHub PR fake, local bare remote via `insteadOf`, Markdown task): without `--pr-target-branch` exactly one PR whose base is the remote's default branch (`e2e-base`) although the checkout starts on another branch; with the flag the base follows it. Both push the task branch cut from that base and record the PR URL on the run.
- Missing: Implicit target on GitLab is live-only. GitHub coverage does not include a remote whose HEAD cannot be read (the cached `origin/HEAD` and `main`/`master` fallbacks).
- Last reviewed: 2026-12-15

### `--skip-clarity-check`, `--skip-comments`, `--no-update`, `--agent-path`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: local suites
- Missing: —
- Last reviewed: 2026-11-17

### `--allow-no-changes`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-allow-no-changes.test.ts` (`bun run --filter @devintern/e2e test`): no-op exits non-zero without the flag, 0 with it; `--no-git` no-op succeeds either way (flag irrelevant); no PR or push; offline Jira comment/status; a fix round that reverts the implementation opens no PR (`noop` marker, no marker, no marker with the flag).
- Missing: Live code-host parity. Observed (unconfirmed intent): a no-op leaves the tracker ticket in progress with no comment.
- Last reviewed: 2026-11-17

### `--force`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/tracker-force-retry-gate.test.ts`
- Missing: Additional trackers.
- Last reviewed: 2026-11-17

### `--no-git`, `--no-auto-commit`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-git-delivery.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: —
- Last reviewed: 2026-11-17

### Commit identity on a host without git config

- Surface: task delivery (`git_author_*` setting, DevIntern fallback)
- Status: `default`
- Evidence: `tests/local/cli-git-delivery.test.ts` (`bun run --filter @devintern/e2e test`): the run gets no `GIT_AUTHOR_*`/`GIT_COMMITTER_*` and no global config, and the pushed commit carries the `DEVINTERN_GIT_AUTHOR_*` setting or the `DevIntern` fallback; no `user.*` is written to the checkout config
- Missing: the `GITHUB_TOKEN`-derived identity against the real `GET /user` (unit-tested with a fake API)
- Last reviewed: 2026-11-26

### `--estimate`

- Surface: `devintern` command surface
- Status: `partial`
- Evidence: offline fakes in `tests/local/tracker-jira-estimation.test.ts`, `tracker-linear-estimation.test.ts`, `tracker-asana-estimation.test.ts`, `tracker-azure-devops-estimation.test.ts`, and `tracker-gitlab-issues-estimation.test.ts`.
- Missing: GitHub Issues (comment-only) estimation. Trello has no estimation concept.
- Last reviewed: 2026-12-15

### `--auto-review`, `--auto-review-iterations`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-auto-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Provider parity: live PR review feedback remains opt-in.
- Last reviewed: 2026-11-17

### `--env-file`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-env-file.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: —
- Last reviewed: 2026-11-17

### `--hook-retries` (task-run commit repair loop and cap)

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-hook-retries.test.ts` (`bun run --filter @devintern/e2e test`): real failing pre-commit hook; repaired retry, `Commit already completed during hook fix`, cap of 1, and 0 retries; a flaky pre-push hook whose repair agent pushes the commit is not run again
- Missing: webhook review loop. `address-review` hook repair is in the `e2e-cli-address-review-*` rows below (it takes its budget from `HOOK_RETRIES`, not this flag).
- Last reviewed: 2026-12-26

### `--max-turns`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-hook-retries.test.ts` (`bun run --filter @devintern/e2e test`): an argv-recording agent stub proves `--max-turns 7` reaches claude-code's `--max-turns` on both the implementation and the git-hook repair invocation, and the default `500` reaches both when the flag is omitted.
- Missing: Other harnesses' turn-limit flags through the CLI (builder-level only in `harness-invocation.test.ts`); push-side hook repair, auto-review, and worker paths.
- Last reviewed: 2026-11-19

### `--verbose`, deprecated `--jql`, `--claude-path`, `--skip-jira-comments`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-deprecated-flags.test.ts` (`bun run --filter @devintern/e2e test`) against the offline fake Jira: `--jql` prints `--jql is deprecated, use --query instead` and selects only the matching issue (decoy untouched); `--claude-path` routes the run to the given agent (recorded argv, and `--verbose` prints it as the resolved harness path); `--skip-jira-comments` prints `--skip-jira-comments is deprecated, use --skip-comments instead`, delivers the branch, and posts no comment or status change.
- Missing: `--claude-path` prints no deprecation warning (observed product behavior, asserted as-is). Precedence when an alias and its canonical flag are both passed is not asserted.
- Last reviewed: 2026-11-19

### `init`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-init.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`): with `--yes`, `--no-interactive`, and piped (non-TTY) stdin, a checkout with a GitHub `origin` gets exactly one `[[repos]]` entry (name, `remote`, `manual_only = true`, `env_file`) and a `0600` env file under `env/` that is a commented template, with no run-mode prompt and nothing written into the checkout; a fresh `git init` and a local-path `origin` are registered by `path`; `--help`/`-h` print usage, exit 0, and create no workspace. A one-shot Markdown task run (fake agent) from an init-registered checkout takes `DEVINTERN_OUTPUT_DIR` from the env file init wrote, over the ambient value.
- Missing: Interactive wizard and run-mode choice (needs a PTY). No egress proxy assertion: the tests never start a tracker or forge, and init in these modes makes no probe in the code path read, but a request would not be caught. Observed (unconfirmed intent): the non-interactive template leaves `TASK_TRACKER=jira` and `AGENT_HARNESS=claude-code` uncommented, and a Markdown file task ignores `TASK_TRACKER`, so it runs without edits.
- Last reviewed: 2026-12-06

### `init` re-run in a registered checkout

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-init.test.ts`: re-running `init --yes` and `init` with piped stdin keeps one `[[repos]]` entry, leaves `workspace.toml` and a user-edited env file byte-identical, adds no second env file, and prints the registered name, the env path to edit, and the `devintern worker init` hint.
- Missing: Non-interactively a re-run only prints guidance; it does not rewrite the env file (the interactive update path in `updateRegisteredCheckout` needs a PTY, so "updates that file" from `--help` is untested). Closing stdin at a prompt (one-line stop message) is unreachable without a TTY: prompts only open on a terminal, so that path is not covered.
- Last reviewed: 2026-12-06

### `init` legacy `.devintern-code/` migration

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-init.test.ts`: a checkout with `.devintern-code/.env` and `settings.json` is registered by `init` as a `manual_only` repo, the `.env` moves to `env/<repo>.env` (local copy removed), tracker status names from `settings.json` are copied into `workspace.toml`, `settings.json` stays, and the next task run uses the migrated `DEVINTERN_OUTPUT_DIR`.
- Missing: Sign-in/license-cache move to `state/code/`; migration on a plain task run (only `init` is driven); a checkout with `settings.json` only.
- Last reviewed: 2026-12-06

### `workspace`

- Surface: `devintern` command surface
- Status: `gap`
- Evidence: —
- Missing: Help/error redirect only; low value.
- Last reviewed: 2026-11-17

### `address-review`

- Surface: `devintern` command surface
- Status: `partial`
- Evidence: GitLab live lifecycle. `tests/local/cli-address-review.test.ts` runs it standalone against the fake GitLab forge: default push and reply, `--no-push`, `--no-reply`, `--ci-feedback`, stale and current `--expected-head`, and the missing-value errors (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`). GitHub: `tests/local/cli-address-review-github.test.ts` runs it standalone against the offline GitHub PR fake (api.github.com redirected by the fetch preload, local bare remote via `insteadOf`): `--no-push`, stale and current `--expected-head`, a fast-forward push plus a `hooray` reaction on the review comment, and `--no-reply` (push, no reaction). GitHub `--ci-feedback`: the prompt carries the failing check name and log excerpt, `--no-push` leaves the remote unchanged, a stale `--expected-head` refuses with no agent run or push, a current one pushes a fast-forward fix, and none of these writes a comment, reply, or reaction on the PR.
- Missing: Live GitHub parity for `--ci-feedback`. Observed (unconfirmed intent): a stale `--expected-head` in plain review mode fails with "MR head changed before CI repair started; refusing stale feedback.", which names CI repair.
- Last reviewed: 2026-12-15

### `resolve-conflicts`

- Surface: `devintern` command surface
- Status: `partial`
- Evidence: `tests/local/worker-conflict-failover.test.ts` asserts the standalone first-harness-only contract and a nonzero exhausted-primary result. `tests/local/cli-resolve-conflicts.test.ts` runs it standalone on a conflicting MR against the fake GitLab forge: stale `--expected-head` / `--expected-base` defer with exit 2 and no agent run or push, `--no-push` leaves the remote unchanged, and current guards push a merge commit on top of the old head (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`). GitLab worker auto mode remains live. GitHub: `tests/local/cli-resolve-conflicts-github.test.ts` runs the same options against the offline GitHub PR fake: stale `--expected-head` / `--expected-base` defer with exit 2, `--no-push` leaves the remote unchanged, and current guards push a merge commit on the old head with one outcome comment on the PR.
- Missing: Scheduled/disabled worker modes. One-shot multi-harness failover is not implemented. Observed (unconfirmed intent): the parser takes `args[++i]` unchecked, so a trailing `--expected-head` with no value runs with no head guard instead of failing as a usage error.
- Last reviewed: 2026-12-04

### `doctor`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-doctor.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live session/license opt-in; nonexistent Markdown dir passes.
- Last reviewed: 2026-11-17

### `report`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/cli-report.test.ts`
- Missing: Additional platform permission scenarios.
- Last reviewed: 2026-11-17

### `e2e-cli-address-review-pre-push-hook-repair`

- Surface: `devintern address-review` (GitHub), real `pre-push` hook
- Status: `default`
- Evidence: `tests/local/cli-address-review-hooks.test.ts` (`bun run --filter @devintern/e2e test`): the hook rejects once, one `hook-fix` turn repairs, later verdicts pass, the PR branch gains one marker-free commit, and the comment gets its `hooray` reaction
- Missing: GitLab; a rebased branch published under a lease.
- Last reviewed: 2026-12-22

### `e2e-cli-address-review-pre-commit-hook-repair`

- Surface: `devintern address-review` (GitHub), real `pre-commit` hook
- Status: `default`
- Evidence: `tests/local/cli-address-review-hooks.test.ts` (`bun run --filter @devintern/e2e test`): one rejection, one `hook-fix` turn, one passing retry; no remote commit ever carried the marker; `hooray` reaction
- Missing: GitLab; hook managers such as lefthook or husky.
- Last reviewed: 2026-12-22

### `e2e-cli-address-review-hook-budget-exhausted`

- Surface: `devintern address-review` (GitHub), `HOOK_RETRIES`
- Status: `default`
- Evidence: `tests/local/cli-address-review-hooks.test.ts` (`bun run --filter @devintern/e2e test`): with `HOOK_RETRIES=2` and a `pre-commit` hook the agent never satisfies, two `hook-fix` turns, `Max retries (2) exceeded`, non-zero exit, remote head unchanged, no reaction or reply
- Also covered: the same budget on a `pre-push` hook whose `hook-fix` turns change files without fixing it; a `pre-push` fix turn that changes nothing stops repair after that one turn. Neither delivers anything.
- Missing: A `pre-push` repair that `pre-commit` rejects (unit-tested only).
- Last reviewed: 2026-12-28

### `e2e-cli-diverged-base`

- Surface: one-shot `devintern <task>` in a person's own checkout: a run whose local base branch differs from the remote starts from a clean, documented base
- Status: `default`
- Evidence: `tests/local/cli-diverged-base.test.ts` (`cd packages/e2e && bun test tests/local/cli-diverged-base.test.ts`): with one unpushed and one remote-only commit, the pushed task branch holds both plus the task's change, also under `pull.rebase=true` and `pull.ff=only`; when the two conflict, the run succeeds from the local base, which keeps the unpushed commit, with no merge state, unmerged entries or conflict markers left
- Missing: A base that cannot be fetched; a base checked out in another worktree; conflicts under the hostile pull settings. Offline GitHub fake and local bare remote only, so live behavior is unproven. The worker side is another area.
- Last reviewed: 2026-12-26

### `e2e-cli-target-branch-line`

- Surface: `Target branch:` in the task description sets the base branch and the PR target
- Status: `default`
- Evidence: `tests/local/cli-create-pr-github.test.ts` (`cd packages/e2e && bun test tests/local/cli-create-pr-github.test.ts`): the task branch is cut from the named branch and the PR targets it; the line wins over a different `--pr-target-branch`; `Base branch:` and `PR target:` work the same; a branch missing on the remote falls back to the default branch with a warning that names it
- Missing: Tracker descriptions (Markdown tasks only); GitLab and Bitbucket; Markdown-decorated lines such as `**Target branch**:`. Offline GitHub fake only, so live behavior is unproven.
- Last reviewed: 2026-12-26

### `e2e-cli-pre-push-hook-repair`

- Surface: one-shot `devintern <task> --create-pr`, real `pre-push` hook, `--hook-retries`
- Status: `default`
- Evidence: `tests/local/cli-hook-retries.test.ts` (`cd packages/e2e && bun test tests/local/cli-hook-retries.test.ts`): one rejection, one `hook-fix` turn whose prompt holds the hook's output, one repaired commit on the remote and one PR; a hook that never passes uses all 3 turns of `--hook-retries 3` when each turn changes files, stops after 1 turn that changes nothing, and gets none with `0`; one that keeps failing after each repair stops at a cap of 2; all with a non-zero exit naming the pre-push hook, no remote branch and no PR
- Missing: A hook that passes the local validation and then rejects the real `git push`; hook managers such as lefthook or husky. A repair that `pre-commit` rejects is unit-tested only. Offline GitHub fake only, so live behavior is unproven.
- Last reviewed: 2026-12-28

### `e2e-cli-prompt-overrides`

- Surface: one-shot `devintern <task>`, prompt overrides (`~/.devintern/prompts/`, `~/.devintern/prompts/<repo>/`, `DEVINTERN_PROMPTS_DIR`)
- Status: `default`
- Evidence: `tests/local/cli-prompt-overrides.test.ts` (`cd packages/e2e && bun test tests/local/cli-prompt-overrides.test.ts`): in the prompt the agent received, a workspace `clarity.md` is used and another repository's is not, the per-repository one wins over it, and `DEVINTERN_PROMPTS_DIR` wins over both; a committed `.devintern-code/prompts/clarity.md` is reported and the bundled prompt is used; an unknown placeholder fails the run with a message that names it, before any agent starts
- Missing: `estimation.md` (same loader); `review.md` and `fix.md` always coming from the bundled copy; worker tasks. Fake agent only, so how a live agent CLI receives the prompt is unproven.
- Last reviewed: 2026-12-27

### `e2e-cli-agent-timeout`

- Surface: one-shot `devintern <task> --create-pr`, `AGENT_HARNESS_TIMEOUT_MINUTES`
- Status: `default`
- Evidence: `tests/local/cli-agent-timeout.test.ts` (`cd packages/e2e && bun test tests/local/cli-agent-timeout.test.ts`): an agent that hangs after editing a file and starting a child process is stopped at the limit with that child, whether both exit on SIGTERM, both ignore it, or only the child does (on its own output), and neither runs once the CLI has exited; the run is `failed` with the timeout as its reason, with no commit, remote branch or PR; the same setup delivers a PR when the agent finishes
- Missing: The limit in clarity, estimation, review and hook-fix runs; sandboxed agents; worker tasks. The timer is fired by a preload, so the real minutes are not waited for. Stub agent and offline GitHub fake only, so how live agent CLIs react is unproven. Observed (unconfirmed intent, checked by hand): a child in its own session (`setsid`) that holds those streams keeps the CLI waiting past the limit.
- Last reviewed: 2026-12-28

### `e2e-cli-harness-transcripts`

- Surface: agent transcripts in `~/.devintern/logs/harness/`, `DEVINTERN_HARNESS_LOGS`, `DEVINTERN_HARNESS_LOG_MAX_FILE_MB`, `DEVINTERN_HARNESS_LOG_MAX_FILES`
- Status: `default`
- Evidence: `tests/local/cli-harness-transcripts.test.ts` (`cd packages/e2e && bun test tests/local/cli-harness-transcripts.test.ts`): one run writes one `0600` transcript with the agent's stdout and stderr; `DEVINTERN_HARNESS_LOGS=0` writes none and leaves the output nowhere in the workspace home; output over 1 MB is cut at exactly that size and the exit code is still recorded; the file limit removes the oldest transcripts and keeps a non-`.log` file and a folder
- Missing: `DEVINTERN_HARNESS_LOG_RETENTION_DAYS` and `DEVINTERN_HARNESS_LOG_MAX_TOTAL_MB`; transcripts of failed or timed-out runs; worker tasks. Stub agent with plain output only, so live CLI event output is unproven. Observed (unconfirmed intent): the file limit is applied before the run adds its own transcript, so a limit of 2 leaves 3; any `.log` file in the directory counts as a transcript and can be removed (both checked by hand, not asserted).
- Last reviewed: 2026-12-27

### `e2e-cli-pre-push-repair-failed-turn-rewind`

- Surface: one-shot `devintern <task> --create-pr`, real `pre-push` hook, `--hook-retries`
- Status: `default`
- Evidence: `tests/local/cli-hook-retries.test.ts` (`cd packages/e2e && bun test --timeout 30000 tests/local/cli-hook-retries.test.ts`): with `--hook-retries 1`, a repair turn that resets the branch to before the implementation and exits 1 is not accepted, although the hook would now pass; non-zero exit, a `failed` run, no remote branch, no PR, and no claim that the agent committed its work
- Missing: A rewind on a resumed branch that is already published; a turn that rewinds and exits 0; a rewind with turns left in the budget; a turn that times out. Stub agent and offline GitHub fake only, so live behavior is unproven.
- Last reviewed: 2026-12-30

### `e2e-cli-pre-push-repair-failed-turn-committed`

- Surface: one-shot `devintern <task> --create-pr`, real `pre-push` hook, `--hook-retries`
- Status: `default`
- Evidence: `tests/local/cli-hook-retries.test.ts` (`cd packages/e2e && bun test --timeout 30000 tests/local/cli-hook-retries.test.ts`): with `--hook-retries 1`, a repair turn that commits its fix and exits 1 is delivered with no second turn, the fixed greeting at the remote tip and one PR; the same fix left uncommitted is not delivered
- Missing: A fix that amends the implementation commit instead of adding one; a failed turn whose commit the hook still rejects; a turn that times out after committing; exit codes 130 and 143 and signals. Stub agent and offline GitHub fake only, so live behavior is unproven.
- Last reviewed: 2026-12-30

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 6: ~~`--auto-review` loop and iteration cap on GitHub and GitLab~~ (the local loop/cap is implemented by `tests/local/cli-auto-review.test.ts`; provider parity with real PR review feedback remains live/opt-in).
- Priority 9: `resolve-conflicts` scheduled/disabled worker modes, and ~~GitHub `address-review` / `resolve-conflicts` options (needs an overridable GitHub API base)~~. Standalone GitLab options are covered by `tests/local/cli-address-review.test.ts` and `tests/local/cli-resolve-conflicts.test.ts`, standalone GitHub options by `tests/local/cli-address-review-github.test.ts` and `tests/local/cli-resolve-conflicts-github.test.ts`; the offline first-harness-only contract by `tests/local/worker-conflict-failover.test.ts`.

## Test notes

### `devintern init`

`tests/local/cli-init.test.ts` runs the built CLI (`bun run --filter @getdevintern/code build` first) in temp checkouts under a temp HOME and `DEVINTERN_WORKSPACE_DIR`, with no network, tracker, or forge. The GitHub-shaped `origin` is never contacted; init only parses it. `workspace.toml` is parsed as TOML and compared to the exact `[[repos]]` entries. Task-run tests use `FixtureWorkspace` with the fake agent and prove the env file is read through `DEVINTERN_OUTPUT_DIR`, which the file overrides from the ambient environment.

### Local auto-review loop

`tests/local/cli-auto-review.test.ts` runs the built CLI's `--auto-review` loop
against a local bare Git remote and the deterministic fixture agent, with no
hosted PR, account, or network access. The fixture agent gains two prompt-driven
modes: `auto-review-feedback` (the bundled `review.md` prompt) prints only a
JSON verdict, and `auto-review-fix` (the bundled `fix.md` prompt) edits
`src/greeting.ts` without committing or pushing. The reviewer reports one
`medium` finding on iteration 1 and approves from iteration 2, so the loop
converges; `E2E_AUTO_REVIEW_STUCK=1` keeps every iteration unapproved to prove
`--auto-review-iterations` caps the fix cycles: a cap of 1 still runs the fixer,
and a confirming review of that fix ends the loop (its findings land in
`unresolved`) rather than an unreviewed fix. With a higher cap, the same stuck
reviewer re-raises the addressed finding, so the loop stops early with
`stopReason: "non_convergent"`. Both modes are recorded
in `E2E_AGENT_INVOCATIONS` so the test asserts the exact
implement → review → fix → review sequence.

The scenarios assert the pushed `feature/<task-key>` branch, the exact
`src/greeting.ts` diff, the two commits ahead of base (the implementation plus
`fix: address PR review feedback`), and the
`DEVINTERN_OUTPUT_DIR/<task-key>/auto-review-summary.json` artifact
(`iterations`, `success`, `unresolved`, and `history`). Per-iteration verdicts are saved under
`iteration-<n>/feedback.json`. A non-approved loop still exits 0 and delivers
the branch; the local remote has no supported PR host, so `--create-pr` pushes
and exits without a PR URL.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Local git-hook repair loop

`tests/local/cli-hook-retries.test.ts` installs a real executable pre-commit
hook (by repointing the fixture's pinned `core.hooksPath` at a per-test hooks
directory) that rejects the commit while staged `src/greeting.ts` carries a
per-test marker. With `E2E_HOOK_MARKER` set, the fixture agent's implementation
edit plants that marker, so the production commit fails through real
`git commit`. The bundled hook-fix prompt selects the prompt-driven `hook-fix`
mode, whose outcome `E2E_HOOK_FIX` controls: `fix` removes the marker and leaves
the commit to the production retry, `fix-commit` also commits itself, `noop`
changes nothing, and `edit` changes another file but leaves the marker in place. Each repair turn is recorded in
`E2E_AGENT_INVOCATIONS` as `hook-fix`.

The scenarios prove a repaired retry pushes one marker-free implementation
commit to a local bare remote and writes
`DEVINTERN_OUTPUT_DIR/<task-key>/git-hook-errors.log` for attempt 1;
`--hook-retries 1` with an unrepairable hook runs exactly one repair turn,
prints `Max retries (1) exceeded`, exits non-zero, and pushes nothing;
`--hook-retries 0` fails without any repair turn; and an agent that commits
during the fix is delivered without a duplicate commit.

The `pre-push` scenarios run against the loopback GitHub fake
(`GitHubStandaloneScenario`), so a created PR, or its absence, is observable.
The hook logs each verdict and prints a random rejection line, which must reach
the `hook-fix` prompt and not the implementation prompt. The product runs the
hook locally before it pushes, so that validation is where the first rejection
happens. One repair delivers one marker-free commit and one PR. For the cap, the
hook rejects its odd runs only: each repair passes the product's check and the
next validation fails again until `--hook-retries 2` is used up. A hook that
never passes runs with 0 retries, with 3 and an agent that changes a file each
turn (all 3 are used), and with 3 and an agent that changes nothing (1 is used). Every failing case checks that the work was
committed locally while the remote has no task branch and no PR was requested.

Three more `pre-push` scenarios make the repair turn itself fail:
`E2E_HOOK_FIX_EXIT=1` sets its exit code after any `E2E_HOOK_FIX` outcome, and
the budget is one turn. `fix-commit` is delivered. `fix`, which leaves the
repair uncommitted, is not. `rewind` resets the branch to the commit before the
implementation; the test then runs the hook itself to show that it would pass,
and the hook's log to show that the product did not run it again.
Prerequisites: `git` and the built CLI.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `address-review` git-hook repair and retry budget

`tests/local/cli-address-review-hooks.test.ts` uses the standalone GitHub
fixture with one inline review comment. After seeding, it installs a
`pre-commit` or `pre-push` hook in the checkout's `.git/hooks` (the review
worktree copies it) and neutralizes the fixture's `core.hooksPath=/dev/null`
override. The hook rejects `src/greeting.ts` while it carries a per-test marker
and logs `reject` or `pass`. `E2E_HOOK_MARKER_MODE=review` makes the fake agent
plant the marker in its review edit, and `E2E_HOOK_FIX_GREETING` makes a fix
restore the reviewer's greeting. It proves repair on both hooks, the
`HOOK_RETRIES` cap on both, that a push repair which changes nothing ends after
one turn, and that an unrepaired push delivers nothing. Prerequisites: `git` and the built CLI.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/cli-address-review-hooks.test.ts
```

### Incomplete task retry gate

`tests/local/tracker-force-retry-gate.test.ts` verifies that an unchanged incomplete Jira task is skipped until `--force` requests a retry.

### No-op runs (`--allow-no-changes`)

`tests/local/cli-allow-no-changes.test.ts` runs the built CLI with the fixture agent's `no-change` mode against a local bare remote. Without the flag, `--create-pr` exits non-zero with `Implementation was not committed` and records a `failed` run. With `--allow-no-changes`, it exits 0, records a `succeeded` run with no `pr_url`, and pushes no branch or commit. With `--no-git` the commit step is skipped, so the flag has no effect there: a no-op succeeds with or without it, and the suite runs both forms as a regression guard. Against the offline Jira fake, the failure path posts a failure comment and moves the ticket back to its todo status. The no-op path currently posts no comment and leaves the ticket in its in-progress status. The test asserts this as observed behaviour, not as a confirmed product contract.

### `--max-turns` forwarding

`tests/local/cli-hook-retries.test.ts` also proves the turn cap reaches the
harness. `helpers/argv-recorder.ts` writes an agent stub that appends its argv
as a JSON line and then runs the fixture agent with the same argv. The test
moves the fixture agent behind the stub at the `--agent-path` location, reuses
the failing pre-commit hook with the `fix` repair outcome, and asserts both
recorded invocations (implementation and `# Git Hook Error - Fix Required`)
carry exactly one `--max-turns 7`, or `--max-turns 500` when the flag is
omitted. The fixture's harness is `claude-code`.

### Deprecated flag aliases

`tests/local/cli-deprecated-flags.test.ts` runs the built CLI with an explicit
argv against the offline fake Jira (an expected issue plus a decoy). One run
passes `--jql`, `--claude-path` (the argv-recording stub), and `--verbose`: it
asserts the `--jql` warning, the fake's recorded search, a single succeeded
run for the matching issue, the implementation comment, the untouched decoy,
one recorded stub invocation, and the verbose `resolved to: <stub>` line. A
second run passes `--skip-jira-comments` and asserts its warning, a delivered
branch, and unchanged comments and status. `--claude-path` has no warning in
the product, so none is asserted.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Standalone `address-review` and `resolve-conflicts` (GitLab)

`tests/local/cli-address-review.test.ts` and `tests/local/cli-resolve-conflicts.test.ts` run the built CLI directly from the seeded checkout, with no worker or `webhook serve`. They use `openStandaloneScenario` in `helpers/gitlab-webhook-scenario.ts`: the same bare repo, loopback `FakeGitlabForge`, git `insteadOf` rewrite, and deterministic agent as the webhook tests. Credentials come from a plain project env (`GITLAB_CODE_HOST_URL`, `GITLAB_CODE_HOST_TOKEN`). No workspace is registered, so `workspaceCredentialsForChange` finds no `workspace.toml` and leaves the env alone.

- `address-review`: a missing `--ci-feedback` / `--expected-head` value exits 1 with no forge request or agent run. `--no-push` commits locally (the checkout's branch moves, the bare remote does not) and posts no reply. A stale `--expected-head` exits 5 (head moved; the worker treats the CI repair as superseded) with no agent run. The current head pushes a fast-forward and posts one discussion reply. `--no-reply` pushes and posts nothing. `--ci-feedback` (the `CiFailureFeedback` JSON the worker writes) puts the check name and log excerpt in the prompt, pushes the CI fix, and posts no reply even though the MR has an open discussion.
- `resolve-conflicts`: a stale `--expected-head` or `--expected-base` prints `Deferred: ...` and exits 2. `--no-push` runs the agent and leaves the remote and forge untouched. Current guards (`--expected-base` is GitLab's `diff_refs.base_sha`, the merge base) push a merge commit with parents `[old head, target tip]` and post one outcome note.

Every run asserts the forge token is absent from stdout and stderr, raw and URL-encoded. Run with the commands in [Run locally](../../README.md#run-locally).

### Standalone `address-review` and `resolve-conflicts` (GitHub)

`tests/local/cli-address-review-github.test.ts` and `tests/local/cli-resolve-conflicts-github.test.ts` mirror the GitLab pair against `FakeGitHubWorkerPulls` (`servePull` serves an existing PR #7 from the bare remote). `helpers/github-standalone-scenario.ts` seeds the same repository, sets `origin` to `https://github.com/e2e-org/fixture.git`, maps it to the bare remote with a Git `insteadOf` rule, and redirects `https://api.github.com` through `helpers/github-api-redirect-preload.cjs` (`BUN_OPTIONS`). Run `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`; the tests skip when the built CLI is missing. Prerequisites: `git` and the built CLI only.

- `address-review`: the fake serves a `CHANGES_REQUESTED` review with one inline comment. Observed: GitHub acknowledges an addressed comment with a `hooray` reaction (`POST /pulls/comments/:id/reactions`), not a reply, and that is the only write; `--no-push` and a stale `--expected-head` (exit 5) write nothing. `--ci-feedback` (the `CiFailureFeedback` JSON the worker writes) puts the check name and log excerpt in the prompt and writes nothing to GitHub, with or without `--no-push`.
- `resolve-conflicts`: `--expected-base` is compared with the PR's `base.sha` (the base tip). The only GitHub write on success is one issue comment on the PR.

Both assert the fake saw no unexpected route and that the token is absent from output. The `--ci-feedback` case also scans every file under the fixture root for it.

### One-shot `--create-pr` (GitHub)

`tests/local/cli-create-pr-github.test.ts` uses the same fixture with `servePull: false`, so the CLI creates the PR itself from a Markdown task. The remote's HEAD is `e2e-base`: without `--pr-target-branch` the run starts on another branch and the PR still targets `e2e-base`; with the flag it targets that branch. Both assert one `POST /pulls`, a pushed task branch whose parent is the base head, the PR URL on the run record, no unexpected route, and no token in output or fixture files. Run `bun run --filter @getdevintern/code build`, then `bun test tests/local/cli-create-pr-github.test.ts` from `packages/e2e`.

The same file covers the base branch named in the task description. Each case writes one line (`Target branch:`, `Base branch:` or `PR target:`) into the Markdown task and checks both the PR base and the parent of the pushed commit. The precedence case passes `--pr-target-branch` with a third branch, so neither the flag nor the default could satisfy it. The missing-branch case starts on another branch and expects the default branch plus the warning.

### Diverged base branch in a person's checkout

`tests/local/cli-diverged-base.test.ts` uses the same fixture. It commits on the checkout's base without pushing, and pushes a different commit to the remote base from a second clone. With separate files, the local base must become a merge of the two and be the only parent of the pushed task commit. The case with `pull.rebase=true` and `pull.ff=only` sets them in a private `GIT_CONFIG_GLOBAL` file and first shows that a plain `git pull` refuses. With both commits editing `README.md`, the output must report the merge conflict, and then the local base, index, tree and Git state must be as before. Prerequisites: `git` and the built CLI.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/cli-diverged-base.test.ts
```

### Prompt overrides

`tests/local/cli-prompt-overrides.test.ts` runs a Markdown task with the clarity check on. Every override is the bundled `clarity.md` plus a marker for its location, and the fixture agent records the markers it received, so the expected list `[[marker], []]` shows which file the clarity prompt came from and that the implementation prompt had none. `workspace.toml` registers the checkout by `path`, which gives the run its repository name. The project-checkout case commits the file first, as a pull request would. Prerequisites: `git` and the built CLI.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/cli-prompt-overrides.test.ts
```

### Agent timeout

`tests/local/cli-agent-timeout.test.ts` uses the standalone GitHub fixture. A shell stub edits the greeting, starts a child (on the same output streams, except in the case where only the child ignores SIGTERM), writes both process ids to a file and hangs. `helpers/agent-timeout-preload.cjs` makes the CLI's 7-minute agent timer fire once that file exists, so no test depends on how fast the agent starts. The cases that ignore SIGTERM wait for the product's real 10-second step to SIGKILL. The last test keeps the preload and swaps in the fixture agent, which must produce a PR. Cleanup kills any recorded process that is still running. Prerequisites: `git`, `ps` and the built CLI.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/cli-agent-timeout.test.ts
```

### Harness transcripts

`tests/local/cli-harness-transcripts.test.ts` wraps the fixture agent so it first prints a random line on stderr, optional filler, and a random line on stdout. Each run must show that last line in the CLI output, so a missing transcript is not a silent agent. The size case prints 1.5 MB against a 1 MB limit. The file-limit case seeds four transcripts with older timestamps plus a text file and a folder; it does not assert the third-newest one, whose survival is the off-by-one noted in the coverage row. Prerequisites: `git` and the built CLI.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/cli-harness-transcripts.test.ts
```
