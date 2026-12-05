# GitHub code host e2e coverage

Scope: GitHub.com as the code host: push, PR, lifecycle, and worker parity (review polling, CI repair, conflicts, mentions). Shared delivery notes: [code-hosts.md](code-hosts.md).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### GitHub.com: implement, push, PR, base/title/body/diff/labels

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/github.test.ts`
- Missing: Draft PRs, branch protection, merge queue, SSH remotes, Enterprise.
- Last reviewed: 2026-11-17

### GitHub agent failure/no-change and existing-branch collision

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/github-lifecycle.test.ts`
- Missing: —
- Last reviewed: 2026-11-17

### GitHub: review feedback polling and reply/dedup

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-review-polling.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` against the loopback fake `providers/fake-github-worker-pulls.ts`. The worker runs an injected task, pushes `feature/<key>` to a local bare remote (`https://github.com/e2e-org/fixture.git` mapped by Git) and opens PR #7 (`POST /pulls`). The test then adds a bot-authored review comment (ignored) and a reviewer's `CHANGES_REQUESTED` review with an inline comment. Asserts: one agent run in review mode, a fast-forward push to the PR branch (no `--force` in the Git log), a reaction on the inline comment, and no second run, reaction, or push over further polls.
- Missing: Worker parity for plain review comments without a review, `COMMENTED`/`APPROVED` reviews, issue-level comments, `@mention` triggers, and threaded replies (the worker reacts to an addressed comment; it posted no reply in this scenario). Observed (unconfirmed intent): the poller answers an addressed inline comment with a reaction only, not a text reply. GraphQL review decision is not served. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-04

### GitHub: CI failure repair and retry budget

- Surface: External dependency: source control
- Status: `blocked`
- Evidence: `tests/code/github-worker.test.ts` (`bun run --filter @devintern/e2e test:e2e:github`); not yet run green.
- Missing: Prerequisite: a token with Contents, Pull requests and Commit statuses write on the fixture repository (`E2E_GITHUB_REPOSITORY`, default `getdevintern/devintern-e2e`). On 2026-11-20 both the local `gh auth token` identity and the worker's `GITHUB_TOKEN` got HTTP 404 for that repository, so the preflight stopped the suite before it created anything. Until a green run, these live behaviors are unverified: askpass-based push of the CI fix, the `--pr-target-branch` override, and polling of combined commit statuses. Keep this `blocked` until the scenarios pass against GitHub. Actions workflow-run failures (`/actions/runs?head_sha=`) and log excerpts are not exercised; the scenarios use classic commit statuses only. Observed (unconfirmed intent): without `--pr-target-branch`, a worker task targets the remote HEAD branch instead of `[[repos]].default_branch`, so the fixture pins the PR target in `worker_task_args`.
- Last reviewed: 2026-11-20

### GitHub: automatic merge-conflict resolution and scheduled mode

- Surface: External dependency: source control
- Status: `gap`
- Evidence: —
- Missing: Worker parity with the GitLab conflict scenario.
- Last reviewed: 2026-11-17

### GitHub: `@mention` handling

- Surface: External dependency: source control
- Status: `gap`
- Evidence: —
- Missing: —
- Last reviewed: 2026-11-17

### GitHub: `--auto-review` loop and iteration cap

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/cli-auto-review.test.ts`
- Missing: Provider parity: real PR review feedback on GitHub/GitLab remains live/opt-in.
- Last reviewed: 2026-11-17

### GitHub: devintern auto-merge gates (safe paths, deny paths, CI checks, merge method and labels)

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/github-auto-merge.test.ts` (`bun run --filter @devintern/e2e test`), against the loopback fake `providers/fake-github-pulls.ts`. Covers one-shot `devintern auto-merge <pr-url> --no-review`: a safe-path-only PR with green checks merges (`PUT .../merge` body carries the evaluated head `sha` and `--method`, default `squash`), with the merged label (default `auto-merged` or `--merged-label`) and a matching `--expected-head`; a built-in deny path (`.github/**`, `**/CODEOWNERS`) or a `--deny-path` hit sends no merge, names the path, and applies the review label (default `needs-human-review`, `--review-label`, or none with `--no-review-label`); a failing check run (`unstable`), a `failure` commit status (`clean`), and a pending check run send no merge (pending adds no label); a code PR outside the safe paths never merges with `--no-review`; `--dry-run` reports it would merge and writes nothing; a stale `--expected-head` refuses with no writes. Every scenario asserts the product called no route the fake does not serve.
- Missing: The agent merge-safety review (code PRs without `--no-review`, `--review-path`, `--policy`, large-diff checkout review); `--require-checks` and `--require-approval` (GraphQL `reviewDecision`); the fine-grained-token fallback (403 on check runs, GraphQL `statusCheckRollup`); `/pulls/:n/files` pagination past 100 files and the `changed_files` truncation guard; GitHub merge errors (409/405, `merged: false`); outstanding change requests; draft, fork, and non-`clean` mergeable states other than `unstable`. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-04

### GitHub: worker auto-merge watcher merges the worker's own safe PR

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `[workspace].auto_merge = true`, `auto_merge_review = false`, `auto_merge_safe_paths = ["src/**"]` and `WORKER_AUTO_MERGE_QUIET_SECONDS=1` against `providers/fake-github-worker-pulls.ts`. The worker opens PR #7; the watcher spawns `devintern auto-merge` and sends one `PUT .../merge` whose body carries the evaluated head `sha` and `merge_method: squash`, then applies `auto-merged`. Negative controls: a failing check run (`unstable`) and a deny-path hit send no merge and apply `needs-human-review` with a status comment (the deny comment names the path). Every case asserts the product called no route the fake does not serve.
- Missing: The agent merge-safety review (`auto_merge_review = true`), `auto_merge_method` other than the default, `auto_merge_team_prs`, recheck on push, backoff/retry after failures, and a PR whose head moves between evaluation and merge. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-04

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 5: GitHub worker parity: ~~review polling~~, CI repair, conflict resolution, mention.

## Test notes

### `tests/code/github-worker.test.ts` (live, opt-in)

Runs the built CLI as a `devintern worker` daemon against unique refs in the GitHub fixture repository, using `GITHUB_TOKEN` token mode (no App credentials, no relay) and the deterministic fake agent. A single token is enough: the worker opens the PR and posts the escalation comment, and the test posts the failing commit statuses.

- **Repair and dedupe:** a failing commit status on the PR head triggers one CI-fix agent run, which pushes a new head commit. The handled status is recorded, and later poll ticks do not run a second fix.
- **Budget exhaustion:** with `CI_FIX_MAX_ATTEMPTS=2`, the first failure gets a pushed fix and the second fix attempt on the new head fails. The worker then posts one "could not fix" comment from the token identity. A further failure on that head runs no more fixes and posts no second comment.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test:e2e:github`. Prerequisites: `E2E_GITHUB_TOKEN` or a working `gh auth login`, with write access to `E2E_GITHUB_REPOSITORY` for contents, pull requests and commit statuses. A preflight explains what to set when the repository is unreadable or not writable. Direct `bun test` skips the file.

Cleanup closes this run's PRs and deletes the unique `e2e/base-<uuid>` and `feature/local-e2e-<id>-…` branches, even when an assertion fails. Commit statuses cannot be deleted. They remain on the run's unique head SHAs, and failure messages list them.

### `tests/local/github-auto-merge.test.ts` (default offline suite)

Runs the built CLI's `devintern auto-merge https://github.com/e2e-org/fixture/pull/7 --no-review --safe-path 'docs/**' ...` against `providers/fake-github-pulls.ts`, a loopback GitHub pull-request API reached through `helpers/github-api-redirect-preload.cjs` (`BUN_OPTIONS=--preload`, `E2E_GITHUB_API_URL`). Each test gets its own temporary HOME, workspace, queue database, local bare repository (the PR's base and head SHAs are real commits there), fake server, and per-run fake token; nothing reaches the network and no agent runs.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/github-auto-merge.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-review-polling.test.ts` and `tests/local/worker-github-auto-merge.test.ts` (default offline suite)

Run the built CLI as a long-lived `devintern worker` (`helpers/github-offline-worker.ts` over `WorkerFixture`) against `providers/fake-github-worker-pulls.ts`, which extends `FakeGitHubPulls` with PR creation, reviews, review comments and reactions. The worker's repository remote is `https://github.com/e2e-org/fixture.git`; a logging `git` wrapper maps it onto a local bare repository, and `https://api.github.com` reaches the fake through `helpers/github-api-redirect-preload.cjs` (`BUN_OPTIONS=--preload`). The fake reads the head SHA and changed files from the bare remote on each request, so the worker's pushes are visible at once. Each test has its own HOME, workspace, queue database, bare repository and per-run fake token; nothing reaches the network. `[defaults].poll_interval = 1` and `WORKER_AUTO_MERGE_QUIET_SECONDS=1` keep the files at about 10 s per test.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-review-polling.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the files skip when `packages/code/dist/index.js` is missing.
