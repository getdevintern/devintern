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
- Evidence: `tests/local/worker-github-review-polling.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` against the loopback fake `providers/fake-github-worker-pulls.ts`. The worker runs an injected task, pushes `feature/<key>` to a local bare remote (`https://github.com/e2e-org/fixture.git` mapped by Git) and opens PR #7 (`POST /pulls`). The test then adds a bot-authored review comment (ignored) and a reviewer's `CHANGES_REQUESTED` review with an inline comment. Asserts: one agent run in review mode, a fast-forward push to the PR branch (no `--force` in the Git log), a reaction on the inline comment, and no second run, reaction, or push over further polls. Single inline comments by the token's own user (a `COMMENTED` review each, no mention, no bot identity) are covered too: one gets one run and a reaction, two sent before one poll get one run with a reaction and a thread reply, the worker's reply starts nothing, and neither does a read-only author's comment. `tests/local/worker-relay-github-events.test.ts` covers the same through the relay with `GITHUB_BOT_ALIASES` set.
- Missing: `APPROVED` reviews, `COMMENTED` reviews with only a body, issue-level comments, and a person's threaded follow-up. GraphQL review decision is not served. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-28

### GitHub: CI failure repair and retry budget

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-repair.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `ci_failure_fix = true` against the loopback fake `providers/fake-github-worker-pulls.ts`. After the worker opens PR #7, the test marks the head failing per SHA, as a failed commit status or as a failed Actions workflow run with a failed job and log. Asserts: exactly one CI-fix agent run, a fast-forward push to the PR branch (no `--force` in the Git log), no second run over further polls, and the combined status and workflow runs being revalidated by ETag (304). The workflow-run case also reads `actions/runs?head_sha=`, `.../runs/:id/jobs` and `.../jobs/:id/logs`. With `CI_FIX_MAX_ATTEMPTS=2`, a fix whose new head also fails ends in exactly one "could not fix ... after 2 attempt(s)" PR comment naming the failing check, and a further failure on that head spends no budget. `ci_failure_fix = false` runs nothing for a failing status and run. Every scenario asserts the product called no route the fake lacks (including the startup CI-permission probe).
- Missing: The live suite `tests/code/github-worker.test.ts` (`bun run --filter @devintern/e2e test:e2e:github`) is still unverified against real GitHub, so keep it `blocked`. Prerequisite: a token with Contents, Pull requests and Commit statuses write on the fixture repository (`E2E_GITHUB_REPOSITORY`, default `getdevintern/devintern-e2e`). On 2026-11-20 both the local `gh auth token` identity and the worker's `GITHUB_TOKEN` got HTTP 404 for that repository, so the preflight stopped the suite before it created anything. Until a green run, these are unverified: askpass-based push of the CI fix, the `--pr-target-branch` override, and that real GitHub returns the status, workflow-run, job and log shapes the fake serves (job logs are served as plain text without GitHub's redirect to blob storage). The offline fake does not cover Checks API (`check-runs`) failures, timed-out runs, in-progress runs, or a fork PR head. Observed (unconfirmed intent): without `--pr-target-branch`, a worker task targets the remote HEAD branch instead of `[[repos]].default_branch`, so the live fixture pins the PR target in `worker_task_args`.
- Last reviewed: 2026-12-05

### GitHub: CI repair with no change explains itself on the PR

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-explanation.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `CI_FIX_MAX_ATTEMPTS=1` against `providers/fake-github-worker-pulls.ts`. A CI-fix turn that edits nothing ends in exactly one "could not fix ... after 1 attempt(s)" comment naming the failing check, with the text of the agent's summary block quoted under "The agent's assessment", the re-run hint, and none of the text outside the block. Nothing is pushed, the PR head is unchanged, one `ci_fix` run is recorded as `failed`, and a further failure on that head adds no run or comment. Contrast: an attempt that crashes posts the comment with no assessment and no re-run hint.
- Missing: Real GitHub is not exercised. Not covered: an explanation from an earlier attempt when the last one crashes, a stale explanation for an older head, an answer with no summary block, and an empty answer.
- Last reviewed: 2026-12-23

### GitHub: a no-change CI repair re-runs the failed job once

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-rerun.test.ts`, a real `devintern worker` with the default attempt budget against `providers/fake-github-worker-pulls.ts`, which serves a re-run as the next attempt of the same run id. A CI-fix turn that edits nothing sends one `rerun-failed-jobs` request and no comment. A worker restart does not repeat it, and a passing re-run ends the matter. A failing re-run gets one more repair and then one comment that says the re-run failed too. A token without `Actions: Write` (403) gets one repair, one comment, and one log line.
- Missing: Real GitHub is not exercised. A restart during the request itself, a new head, and a crashed attempt are unit tests (`packages/code/tests/ci-no-change-rerun.test.ts`).
- Last reviewed: 2026-12-24

### GitHub: CI repair explanation is sanitized before it is stored and posted

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-explanation.test.ts`. An explanation over 1,500 characters holding a GitHub-token-shaped fake, an `@someone` mention and a `<!-- devintern:fake -->` comment is posted with the token as `[redacted]`, the mention and comment broken by a zero-width space, the last line kept and the start cut with a leading `…`. The raw token is absent from `worker runs show <id> --json` (which does hold the explanation) and from the worker log.
- Missing: Only the GitHub token shape is exercised (other shapes are unit tests of the shared redactor); control and ANSI sequences; secrets that match no known shape pass through by design.
- Last reviewed: 2026-12-23

### GitHub: automatic merge-conflict resolution and scheduled mode

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-conflict.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` against `providers/fake-github-worker-pulls.ts` with `deriveMergeability`, which computes `mergeable` / `mergeable_state` from the local bare remote (`dirty` when the PR head cannot merge into the base, `clean` otherwise). After PR #7 is open, the test pushes a conflicting commit to the base branch. `conflict_resolution = "auto"`: exactly one conflict-resolution agent run, a pushed head that descends from both the old head and the new base, the base branch untouched, no `--force` in the Git log, and no further run once the fake reports `clean`. `"disabled"`: the PR stays conflicting, no run, no push. `"scheduled"` with `conflict_resolution_cron`: no run while the window is closed (a cron for the next month); with `* * * * *` the window opens and exactly one run resolves it. `WORKER_BASE_SYNC_QUIET_SECONDS=1` shortens the quiet period. Base churn: a `post-receive` hook in the bare remote advances the base with another conflicting commit while the resolution is being pushed. One advance gives one `conflict_resolution` run with two agent turns, the "merging the new tip (round 2/3)" log line, a head containing both base commits that ends `clean`, no `--force`, and no further run. Three advances fail that run after round 3 as `environment` ("still conflicting after 3 merge rounds") with the "kept advancing" PR comment.
- Missing: Real GitHub is not exercised. Failed and exhausted runs and an `unknown` mergeable state have their own `e2e-code-host-github-conflict-*` rows below. Not covered: the `behind` state, an unchanged base that is still reported conflicting after the push (`landed-but-unconfirmed`), the later-poll retry after a `base-churn` failure, fork PR heads, `conflict_resolution_interval`, and the dashboard "open window now" action. The scheduled-open case waits for a cron minute boundary (up to about a minute).
- Last reviewed: 2026-12-28

### GitHub: `@mention` handling (worker sweep on a human PR)

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-mention-sweep.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` whose token user is a `Bot` against `providers/fake-github-worker-pulls.ts`, with PR #7 opened by a human (head branch seeded in the local bare remote). After the worker's first sweep read the repo-wide `issues/comments?since=` and `pulls/comments?since=` feeds, a collaborator @mentions the bot in a PR conversation comment (and, in a second test, an inline review comment). Asserts: one agent run in review mode, a fast-forward push to the PR head branch (old head is an ancestor, no `--force` in the Git log), an acknowledgement on the PR (reaction or comment), a run record, and no second run, answer or push over further sweep ticks (comment id dedupe). Every scenario asserts the product called no route the fake does not serve.
- Missing: Review-body mentions (the open-PR reviews feed), a rejected non-fast-forward push when a human moved the branch, `GITHUB_BOT_ALIASES`, a permission-denied author on an open same-repo PR, restart persistence of cursors, and retry after an interrupted or deferred run. The fake serves the feeds without pagination and answers `write` permission for everyone except logins the test marks read-only. GitHub's real responses are not exercised offline. Observed (unconfirmed intent): a worker with no task query and no injected task exits with "Workspace mode needs a task query", so these tests keep it alive with one idle injected task.
- Last reviewed: 2026-12-06

### GitHub: `@mention` on a closed or merged PR

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-mention-sweep.test.ts` (`bun run --filter @devintern/e2e test`), one test each for a `closed` and a `merged` PR #7. The mention gets exactly one PR comment ("This PR is already closed/merged ...") that persists over further sweep ticks, no agent run starts, no reaction is added, and the head branch is unchanged.
- Missing: Mentions on closed PRs through the relay or `webhook serve` paths, and a mention by an author without push access on a closed PR (expected: no reply).
- Last reviewed: 2026-12-06

### GitHub: `@mention` on a fork PR and by Bot users

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-mention-sweep.test.ts` (`bun run --filter @devintern/e2e test`). Fork: with `head.repo.full_name` differing from the base repo, no agent run starts and the head branch is untouched. A mention by a user without push access gets no comment, and the one by a collaborator gets exactly one explanatory comment. Bot authors: mentions authored by users of type `Bot` (with and without a `[bot]` login) start no run and produce no comment, reaction or push.
- Missing: Fork PRs where `maintainer_can_modify` is true (the product still skips them), a Bot-typed review comment or review body, and the worker's own comments carrying the `<!-- devintern` marker.
- Last reviewed: 2026-12-06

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
- Missing: The agent merge-safety review (code PRs without `--no-review`, `--review-path`, `--policy`, large-diff checkout review); `--require-checks` (needs the agent review path); GitHub merge errors on the one-shot command (409/405, `merged: false`); draft, fork, and non-`clean` mergeable states other than `unstable`. Unreadable check runs, `--require-approval` and long file lists have their own `e2e-code-host-github-auto-merge-*` rows below. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-25

### GitHub: worker auto-merge watcher merges the worker's own safe PR

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `[workspace].auto_merge = true`, `auto_merge_review = false`, `auto_merge_safe_paths = ["src/**"]` and `WORKER_AUTO_MERGE_QUIET_SECONDS=1` against `providers/fake-github-worker-pulls.ts`. The worker opens PR #7; the watcher spawns `devintern auto-merge` and sends one `PUT .../merge` whose body carries the evaluated head `sha` and `merge_method: squash`, then applies `auto-merged`. Negative controls: a failing check run (`unstable`) and a deny-path hit send no merge and apply `needs-human-review` with a status comment (the deny comment names the path). Every case asserts the product called no route the fake does not serve.
- Missing: The agent merge-safety review and recheck on push are covered by the three `e2e-code-host-github-auto-merge-agent-review-*` rows below. Still missing: the retry itself after a failure or hold (the multi-minute backoff is asserted as "no second merge PUT", never waited out). GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-26

### GitHub: worker auto-merge records GitHub's merge rejection as the run's error (not 'task process died') and does not label the PR auto-merged

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge.test.ts` (`bun run --filter @devintern/e2e test`), same worker setup as the row above, with `providers/fake-github-worker-pulls.ts` `mergeResponses` scripting the `PUT .../merge` answer. A 422 `{ "message": "Merge commits are not allowed on this repository." }` makes the `devintern auto-merge` child exit non-zero after writing its failure record: `worker runs --json` lists the auto-merge run as `failed` with GitHub's message and no "task process died". A 405 `{ "message": "Pull Request is not mergeable" }` is reported in the worker log as "Not ready: GitHub refused the merge: ... Pull Request is not mergeable". In both cases exactly one merge PUT is sent (no retry within the multi-minute backoff), nothing merges, no `auto-merged` label is applied, the worker keeps running, and the product called no route the fake lacks.
- Missing: Observed (unconfirmed intent): a 405 is classified `waiting`, not `failed`, so it leaves no run record and no PR label or comment (only the worker log names GitHub's reason); only a thrown error such as 422 becomes a `failed` run. The retry after the 5-minute (failure) or 10-minute (waiting) backoff, and the give-up after three failures, are not exercised. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-18

### GitHub: worker auto-merge when the PR head moves between evaluation and merge (409 head modified) does not merge a stale head

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge.test.ts`, with the fake's `moveHeadOnNextMerge`: the first merge PUT, which carries the head the watcher evaluated, gets GitHub's 409 `Head branch was modified. Review and try the merge again.` and the fake then reports a different head. Asserts exactly one PUT with the old (non-moved) `sha`, status 409, the worker log "PR head moved before the merge", no merge, no `auto-merged` label, no failed run, worker still running, and no unserved route.
- Missing: Observed (unconfirmed intent): after the 409 the watcher backs off for 10 minutes without even re-fetching the PR, so the moved head is not re-evaluated and merged on the next tick; that re-evaluation (PUT body `sha` equal to the new head) is therefore not asserted. The moved head is a fake SHA, not a real pushed commit.
- Last reviewed: 2026-12-18

### GitHub: review-polling write-access gate (outsider, third-party bot, trusted bot, permission-lookup failures)

- Surface: External dependency: GitHub.com REST (collaborator permission, reviews)
- Status: `default`
- Evidence: `tests/local/worker-github-review-author-gate.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` against `providers/fake-github-worker-pulls.ts`, each case a `CHANGES_REQUESTED` review with an inline comment on the worker's PR #7. A read-only author and a 404 permission lookup start no run and get no reaction, reply, comment or push; the author is probed at most twice, then never again, the review list revalidates (304) and the comment cursor passes the comment. A 502 lookup starts nothing while neither ETag nor cursor advances, and after recovery exactly one run follows. A `some-review-app[bot]` review is never probed and starts nothing; in a maintainer's later run its newer review and comment stay out of the agent prompt. With `GITHUB_TRUSTED_BOTS=some-review-app[bot]` in the workspace `.env`, the bot's review and comment are what the one run acts on, while a read-only user named `some-review-app` is probed and denied. Every case asserts the product called no route the fake lacks.
- Missing: Observed (unconfirmed intent): the poller skips every bot author, so a `GITHUB_TRUSTED_BOTS` bot's review alone starts no polling run (seen with a one-off probe, not pinned by a test); the allowlist only admits its feedback into a run something else started, here a maintainer's review. Not covered: the worker's own bot identity and `GITHUB_BOT_ALIASES`, rate-limit (403/429) lookups, a lookup that fails inside an already started run, `maintain`/`triage` role names, comment-only feedback, fork PRs, and the webhook and relay paths. GitHub's real permission responses and `[bot]` conventions are not exercised offline.
- Last reviewed: 2026-12-07

### GitHub: confidential task delivers with neutral commit messages, PR title/body, and no artifacts

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-confidential.test.ts` (`bun run --filter @devintern/e2e test`). One built-CLI `--create-pr --auto-review` batch over three Markdown tasks (confidential by `labels: confidential`, confidential by a `[Security]` title tag, and an ordinary control) against a local bare remote and `providers/fake-github-worker-pulls.ts`. For both confidential tasks, every pushed commit (implementation and auto-review fix round, including one the agent made itself quoting the ticket) reads `feat: implement <key>`, the PR is titled `[<key>] Confidential change`, the body names the key and carries neither title, description marker nor agent summary, and the branch is `feature/<key>`. With artifact publication configured, the whole run writes exactly one PR comment, the control's. The control keeps its titled commit, PR title and summary body.
- Missing: Observed (unconfirmed intent): the YAML list form `labels: [confidential]` parses as a label literally named `[confidential]`, so such a task is not treated as confidential and its text would be published; only the comma-separated form `labels: confidential` matches (seen by calling the frontmatter parser, not pinned by a test). Not covered: `CONFIDENTIAL_LABELS`, the pre-push hook fixer and `verify` repair rounds, stacked PRs, GitLab and Bitbucket, and tracker-sourced labels. GitHub's real responses are not exercised offline.
- Last reviewed: 2026-12-11

### GitHub: a confidential run the agent hands back is not pushed unless the repository is confirmed private

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-confidential.test.ts` (`bun run --filter @devintern/e2e test`). A real `devintern worker` runs `[Security]` tasks whose fake agent reports `status=blocked`. With `GET /repos/:o/:r` answering `private: false`, omitting `private`, or failing with 404 or 403, the run is `escalated`, its outcome reason says the branch was not pushed (public, or visibility unconfirmed), no PR is requested, the remote gets no branch, and the neutrally named commit stays on the local branch checked out in a kept worktree. With `private: true` the branch is pushed and a PR with the neutral title is opened.
- Missing: Runs that fail rather than report blocked (the preserve-unfinished-work push gate with uncommitted changes), resuming a held run, a missing token, and network errors on the visibility read. Whether real GitHub still returns `private` for the token types in use is not exercised offline.
- Last reviewed: 2026-12-11

### `worker add`: a confidential-tagged ad-hoc title gets a neutral key (`local-task`, `local-task-2`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-github-confidential.test.ts` (`bun run --filter @devintern/e2e test`). `worker add --json` with `[Security]` and `[confidential]` titles returns `local-task` and `local-task-2`; the worker delivers both on `feature/local-task` and `feature/local-task-2` with neutral commits and PR payloads that do not repeat the titles. With `CONFIDENTIAL_TITLE_TAGS=[Embargo]` in the workspace `.env` the custom tag yields `local-task-3` and `[Security]` is slugged into the key; with an empty value `[Security]` is slugged too.
- Missing: The tag setting from a repo's or team's `env_file` or inline env, and the dashboard's `POST /api/tasks`. The `CONFIDENTIAL_TITLE_TAGS` variants check only the generated key, not delivery.
- Last reviewed: 2026-12-11

### GitHub: `worker doctor` checks GITHUB_TOKEN can open pull requests

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-doctor-github-pr-permission.test.ts` (`bun run --filter @devintern/e2e test`), the built CLI's online `worker doctor` on a workspace whose repo is `https://github.com/e2e-org/fixture.git` (mapped by a `git` wrapper to a local bare remote) with `GITHUB_TOKEN` only in the workspace `.env`, and `api.github.com` redirected to `providers/fake-github-worker-pulls.ts`. Only the answer to the probe's `POST /pulls` varies. 422: exit 0, "pull requests allowed". 403 "Resource not accessible by personal access token": exit 1, `❌ Repository access` naming `Pull requests: Read and write` and the GitHub message, and `--json` has `result: "failure"` with the failing `repo` check carrying the hint. 404, 500 and a non-credential 403: exit 0, "pull requests not verified (GitHub API <status>...)". Every case asserts exactly one probe whose body has no `head`/`base`, no PR created, no route the fake lacks, and the token absent (raw and URL-encoded) from stdout and stderr.
- Missing: Whether real GitHub answers 422 vs 403 per token type is unconfirmed offline (`packages/code/tests/repo-pr-probe-live.test.ts` is the gated live check). Not covered: a timeout or network error on the probe, and the combined push-denied plus PR-denied wording.
- Last reviewed: 2026-12-15

### GitHub: PR creation denied for a token without Pull requests: write fails permanently with the grant hint

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-pr-create-403.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` running one injected task against `providers/fake-github-worker-pulls.ts` whose `POST /pulls` answers 403 "Resource not accessible by personal access token". Asserts: `feature/<key>` is pushed to the local bare remote, no PR exists, one run recorded `failed`, the run outcome or `worker runs show --json` contains `Pull requests: Read and write` and the GitHub message, and after a further wait the fake saw exactly one PR-create attempt (no retry loop). The token never appears in the surfaced text.
- Missing: Not asserted: whether the failure is also posted to the tracker (injected tasks have no tracker), the one-shot `--create-pr` path, and non-credential 403s (rate limits, which stay retryable).
- Last reviewed: 2026-12-15

### Worker delivers with a stored GitHub OAuth user token (no GITHUB_TOKEN)

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-oauth-token.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with no `GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_APP_*` and only `<workspace>/credentials/github.json`, against `providers/fake-github-user-token.ts`, which accepts one `ghu_` token. Asserts: PR #7 is created with `Bearer <ghu_ token>` and no GitHub request carries anything else; for every clone, fetch, pull, ls-remote and push, `git credential fill` for `https://github.com` in that command's environment returns the user token (compared by SHA-256); author and committer of the pushed commit are `name` and `<userId>+<login>@users.noreply.github.com`; a token far from expiry is not refreshed; neither token appears raw or URL-encoded in the worker log, fixture files (run records, state database, task output) or the dashboard's `/api/runs` and `/api/runs/:id`.
- Missing: Git is rewritten to a local bare remote, so the credential git resolves is asserted, not GitHub accepting an HTTPS push with it. Not covered: team-scoped `credentials/github-<team>.json`, a non-expiring token without a refresh token (including its 401 handling), identity backfill for a credential without `login`/`userId`, a user's own git credential helper taking precedence, and follow-up loops (review polling, CI repair, conflicts, auto-merge) on a user token.
- Last reviewed: 2026-12-16

### Expired GitHub user token is refreshed through the relay before use

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-oauth-token.test.ts`, one scenario with `expiresAt` in the past and one inside the 15 minute refresh margin, against `helpers/fake-relay.ts` (`connectActions`). Asserts: exactly one `POST /v1/connect` with body `{ action: "github-oauth-refresh", refreshToken: <stored> }` and the signed-in session bearer; the rotated access token, refresh token and both expiries are persisted at mode 0600; the old access token never reaches GitHub; clone through push and PR creation all use the new token; a user without a profile name commits as `login`. Same leak checks as above, including both token pairs.
- Missing: The real relay and GitHub's real rotation are not exercised. Not covered: a transient refresh failure (5xx, relay too old, signed out), concurrent refreshes from several processes, a token expiring in the middle of a run, and the `expiresIn` / `accessTokenExpiresAt` response spellings.
- Last reviewed: 2026-12-16

### Relay refusal of a GitHub refresh marks the connection for re-authorization

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-oauth-token.test.ts`, one scenario each for a relay `400 { "error": "reauth_required" }` and `400 { "error": "bad_refresh_token" }`. Asserts: `needsReauth: true` persisted at mode 0600 after exactly one refresh request; the task and run fail before the agent starts, with no agent invocation, no branch or commit on the remote, no network git command (clone, fetch or push), and no PR creation attempt; `worker runs show --json` and the worker log name `devintern worker connect github`; GitHub receives no request at all; no token appears raw or URL-encoded in the worker log, fixture files, `runs show` output or the dashboard API.
- Missing: Not covered: a team-scoped connection needing re-authorization while a workspace-wide one is valid, and a grant revoked in the middle of a run. Known gap: with a GitHub App configured alongside a stored connection that needs re-authorization, the run is not stopped (an App keeps its precedence), but PR creation still selects the stored connection ahead of the App, so the run can push and then fail at PR creation.
- Last reviewed: 2026-12-16

### GitHub: worker auto-merge merges on a safe agent review verdict

- Gap: `e2e-code-host-github-auto-merge-agent-review-safe`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-review.test.ts` (`bun run --filter @devintern/e2e test`). A real worker with `auto_merge_review = true` on a PR outside `auto_merge_safe_paths` runs one agent review whose prompt carries the PR diff, sends no merge while that review is held open, then sends one `PUT .../merge` with the evaluated head `sha` and the configured `rebase` method and applies `auto-merged`.
- Missing: The rubric text of the `standard` and `relaxed` policies, inline `auto_merge_rules`, review instructions, the large-diff checkout review, `auto_merge_harness`, and the one-shot command. GitHub and a real agent CLI's final-answer format are not exercised offline.
- Last reviewed: 2026-12-27

### GitHub: worker auto-merge holds a PR on an unsafe agent review verdict

- Gap: `e2e-code-host-github-auto-merge-agent-review-unsafe`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-review.test.ts` (`bun run --filter @devintern/e2e test`). An unsafe verdict sends no merge, applies `needs-human-review`, and posts one status comment with the agent's reason and the `strict` policy name. After another commit on the PR branch, the default (`auto_merge_recheck_on_push = false`) starts no second review; with `true` the same push does (positive control), and the PR stays unmerged.
- Missing: A later commit that turns the verdict safe.
- Last reviewed: 2026-12-27

### GitHub: worker auto-merge never merges without a valid agent verdict

- Gap: `e2e-code-host-github-auto-merge-agent-review-no-verdict`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-review.test.ts` (`bun run --filter @devintern/e2e test`). Agent output where a `{"safe": true}` object is followed by more text is reported as `merge-safety agent returned no verdict`: no merge and no `auto-merged` label.
- Missing: The retry after 5 minutes and the comment posted after the last failed attempt; other malformed shapes (covered by unit tests); a review agent that exits non-zero.
- Last reviewed: 2026-12-22

### GitHub: devintern auto-merge reads the combined check state when check runs are unreadable

- Gap: `e2e-code-host-github-auto-merge-checks-rollup`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/github-auto-merge-gates.test.ts` (`bun run --filter @devintern/e2e test`). Check runs answer 403 as for a fine-grained token, commit statuses are readable, and GraphQL serves `statusCheckRollup`. A `SUCCESS` rollup merges once at the evaluated head `sha`. `FAILURE` (exit 0, `needs-human-review`) and `PENDING` (exit 0, comment but no label) send no merge and name the hidden check run. A GraphQL `errors` answer with a `null` rollup exits 1 with GitHub's reason, sends no merge and writes nothing to the PR.
- Missing: A failing or pending commit status next to the rollup, a commit with no checks, HTTP errors from GraphQL, and the comment after the worker's last failed attempt. A fake cannot detect a change in GitHub's real REST or GraphQL answers.
- Last reviewed: 2026-12-25

### GitHub: devintern auto-merge --require-approval follows GitHub's review decision

- Gap: `e2e-code-host-github-auto-merge-require-approval`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/github-auto-merge-gates.test.ts` (`bun run --filter @devintern/e2e test`). `APPROVED` merges once at the evaluated head `sha`. `REVIEW_REQUIRED` and `CHANGES_REQUESTED` hold the PR with distinct reasons (exit 0, no writes), and a GraphQL `errors` answer exits 1 without a merge. `null` (the base branch requires no review) adds no hold: the PR merges when a reviewer's change request was dismissed, and stays open while a reviewer's latest decisive review requests changes, even after that reviewer comments or someone else approves.
- Missing: An approval dismissed between the first check and the re-check before the merge, more than 100 reviews, and `auto_merge_team_prs` in a worker. A fake cannot detect a change in GitHub's real `reviewDecision` semantics.
- Last reviewed: 2026-12-25

### GitHub: devintern auto-merge with long and truncated file lists

- Gap: `e2e-code-host-github-auto-merge-file-list-limits`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/github-auto-merge-gates.test.ts` (`bun run --filter @devintern/e2e test`). The fake pages `/pulls/:n/files` by `per_page` and `page`. 120 safe files are read as two pages of up to 100 and merge once at the evaluated head `sha`. A `--deny-path` hit that is only on page 2 sends no merge and names the path. 120 listed files with `changed_files: 150` send no merge, and the output and PR comment say "GitHub listed only 120 of 150 changed files".
- Missing: GitHub's real 3000-file limit (30 pages), which is simulated by a larger `changed_files`. A fake cannot detect a change in GitHub's real paging.
- Last reviewed: 2026-12-25

### GitHub: worker auto-merge covers teammates' PRs only where opted in (`auto_merge_team_prs`)

- Gap: `e2e-code-host-github-auto-merge-team-prs`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-team-auto-merge.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `auto_merge = true` and `auto_merge_review = false`, and a human's PR #7 on the loopback fake. Without the opt-in the worker never lists the repository's open PRs and never runs the merge gate; adding `auto_merge_team_prs = true` to the live config then merges the same `MEMBER` PR with one `PUT .../merge` carrying the evaluated head `sha`. With the opt-in on, a `CONTRIBUTOR` or `NONE` author, a draft, a fork head and a PR into a non-default branch each go through five open-PR sweeps without a merge-gate request, and the same PR by a `COLLABORATOR` is then merged once. With the agent review on (the default) and no `AGENT_SANDBOX`, the worker exits 1 and names the repository.
- Missing: Live behavior is unproven: a fake cannot detect a change in GitHub's open-PR list, `author_association`, `draft` or fork fields. Not covered: `OWNER`, required approvals on a teammate's PR in a worker, the agent review of a teammate's PR in a sandbox, a reload refused for a missing sandbox, the refusal of `none` and `auto` with this setting, and more than 100 open PRs.
- Last reviewed: 2026-12-26

### GitHub: base sync resolves conflicts on teammates' PRs only where opted in (`sync_team_prs`)

- Gap: `e2e-code-host-github-sync-team-prs`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-team-base-sync.test.ts` (`bun run --filter @devintern/e2e test`). With `sync_team_prs = true`, the worker exits 1 and names the repository when `AGENT_SANDBOX` is unset or `auto`. With `AGENT_SANDBOX=native`, a conflicting PR by a `CONTRIBUTOR` gets no agent run and no push over five sweeps; once its author is a `MEMBER`, one conflict run pushes one merge commit (parents: the teammate's head and the new base) without force, and that agent was started with the native sandbox settings file. A `CHANGES_REQUESTED` review with an inline comment then starts no run, reply or push, while the same comment with a bot mention does start one.
- Missing: Live behavior is unproven: a fake cannot detect a change in GitHub's `author_association` or mergeability fields. The `native` provider hands its settings to the agent CLI, and the fake agent ignores them, so confinement of a teammate's code is not proven; on Linux the `bwrap` probe is answered by a stub. Not covered: `nono`, `docker` and `container`, the refusal of `none`, a reload refused for a missing sandbox, draft and fork heads, `conflict_resolution = "disabled"` or `"scheduled"` for teammates' PRs, a repository without the opt-in, and a PR that closes during its sync.
- Last reviewed: 2026-12-26

### GitHub: a PR is created with customer-owned GitHub App credentials and no `GITHUB_TOKEN`

- Gap: `e2e-code-host-github-app-pr-create`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/cli-create-pr-github-app.test.ts` (`bun run --filter @devintern/e2e test`), one-shot `devintern <task> --create-pr` against `providers/fake-github-app.ts`, which verifies each App JWT. With only `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_BASE64`, one `POST /pulls` carries an installation token, and the JWT reaches only App endpoints. With a token as well, the token creates the PR and no App endpoint is called. With an App that is not installed on the repository, the branch is pushed, no PR creation is attempted, and the output and the `failed` run record give the reason. No key, JWT, issued token or personal token appears in the output, raw or URL-encoded.
- Missing: Live behavior is unproven: a fake cannot detect a change in GitHub's JWT or token-exchange rules, and the push goes to a local repository, so pushing with App credentials is not exercised. Not covered: `GITHUB_APP_PRIVATE_KEY_PATH`, an invalid key, an App without the pull request permission, and App-only worker runs. Observed (unconfirmed intent): when the App is not installed, the run prints "Run not delivered" and is recorded as `failed`, but the one-shot CLI exits 0; the test does not assert the exit code.
- Last reviewed: 2026-12-26

### GitHub: worker auto-merge reviews a safe path that is also a review path (`auto_merge_review_paths`)

- Gap: `e2e-code-host-github-auto-merge-review-paths`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-policy.test.ts` (`bun run --filter @devintern/e2e test`). With `**/*.md` safe and `**/AGENTS.md` a review path, a worker PR that changes only `AGENTS.md` starts one reviewer run, whose prompt lists the file as always reviewed, and nothing merges while that run is held open. A `safe` verdict then sends one merge at the PR head. An `unsafe` verdict sends none, applies `needs-human-review`, and the status comment names the file and the setting. Positive control: a PR that changes only `NOTES.md` merges with no reviewer run.
- Missing: Per-repo `auto_merge_review_paths`, a path that is also a deny path, a rename out of a review path, and a PR mixing review-path and other files. Live behavior is unproven: a fake cannot detect a change in GitHub's real file list, checks, comments or merge API, and the reviewer is a deterministic agent.
- Last reviewed: 2026-12-27

### GitHub: worker auto-merge with the `custom` policy and a rules file

- Gap: `e2e-code-host-github-auto-merge-custom-rules`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-policy.test.ts` (`bun run --filter @devintern/e2e test`). With the rules file missing, and then empty, no reviewer starts, nothing merges, the PR gets `needs-human-review`, and its one status comment says which problem the file has. Once the file has text, the same PR gets one review whose prompt carries that text in the operator-rules block, and a `safe` verdict merges it. An `unsafe` verdict under valid rules holds the PR and the comment names `custom: merge-rules.md`.
- Missing: Inline `auto_merge_rules`, per-repo rules, an unreadable or too long rules file, and whether a real agent applies the rules correctly. Live behavior is unproven: a fake cannot detect a change in GitHub's real file list, checks, comments or merge API, and the reviewer is a deterministic agent.
- Last reviewed: 2026-12-27

### GitHub: worker auto-merge reviews a held PR again after a policy or rules change

- Gap: `e2e-code-host-github-auto-merge-recheck`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-auto-merge-policy.test.ts` (`bun run --filter @devintern/e2e test`). A PR held by an `unsafe` verdict gets exactly one more review after `auto_merge_policy` changes in `workspace.toml` (live reload, `strict` to `standard`) and after the text of the rules file changes; further polls and rewriting the file with the same text start none. With `auto_merge_recheck_on_push` unset, a new commit starts no review while the same worker polls on; with `true` the same commit starts one (positive control). The re-check reviews the new head and edits the same status comment.
- Missing: Re-checks after a change to the safe, deny or review paths, `auto_merge_review`, `auto_merge_require_checks` or the review instructions; a re-check that turns the verdict safe; a worker restart between the hold and the change. Live behavior is unproven: a fake cannot detect a change in GitHub's real file list, checks, comments or merge API, and the reviewer is a deterministic agent.
- Last reviewed: 2026-12-27

### GitHub: a conflict the agent does not resolve pushes nothing and is reported on the PR

- Gap: `e2e-code-host-github-conflict-unresolved`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-conflict-failure.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` in `auto` mode, once with an agent that finishes but leaves the unmerged file and its markers alone, once with an agent that runs `git add` on the file with its markers and exits 0, and once with an agent that stages a resolution and then exits non-zero. In all three cases the remote PR branch keeps its head, no commit on any ref of the remote (or in the log of accepted pushes) contains a conflict marker, nothing is force-pushed, no `MERGE_HEAD` is left in the workspace (one is there while the agent runs), and the run is recorded `failed` with class `agent` and the reason. The PR gets one comment with that reason and "manual resolution needed", without the token or a local path. The next attempt on the same head, with an agent that resolves, succeeds.
- Missing: Markers in a merge the agent committed itself, and in a `git rerere` replay, are covered only by unit tests (`packages/code/tests/conflict-markers.test.ts`). Not covered: failures of the merge commit or push hooks, a dependency reinstall failure, a timed-out resolver, and a failure comment that GitHub rejects. Live behavior is unproven: a fake cannot detect a change in GitHub's real mergeability, comment or ref answers, and the agent is deterministic.
- Last reviewed: 2026-12-28

### GitHub: failed conflict attempts back off, stop at the budget, and restart on a new PR commit

- Gap: `e2e-code-host-github-conflict-retry-and-give-up`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-conflict-failure.test.ts` (`bun run --filter @devintern/e2e test`), with `WEBHOOK_MAX_RETRIES=2` and a daemon clock the test moves. After the first failure, four more poll ticks of the conflicting PR inside the 30 s backoff start nothing; once the clock is past it, the second attempt runs. Then twelve poll ticks five hours later, with the base unmoved, start none: two agent runs, two `failed` run records (attempts 1 and 2), nothing pushed. A person's commit on the PR branch starts a new attempt 1, which resolves the conflict with one push; later polls start nothing.
- Missing: Observed (unconfirmed intent): every failed attempt posts its own comment, so the same text appears once per attempt (twice here, three times with the default budget), and no comment says that the worker has stopped trying. Not covered: the doubling of the backoff after the second failure, the extra attempt after the base moves on (at least 3 hours later), exhaustion through worker restarts, and a worker restart between attempts. Live behavior is unproven: a fake cannot detect a change in GitHub's real mergeability, comment or ref answers, and the agent is deterministic.
- Last reviewed: 2026-12-28

### GitHub: conflict resolution waits while mergeability is `unknown`

- Gap: `e2e-code-host-github-conflict-mergeable-unknown`
- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-conflict-failure.test.ts` (`bun run --filter @devintern/e2e test`). The base gets a conflicting commit while the fake answers `mergeable: null` / `mergeable_state: "unknown"` (`mergeabilityPending`). Over six poll ticks no agent run, run record, queued base-sync event, comment or push appears. When the same head then reports `dirty`, exactly one resolution runs and pushes, and later polls start nothing.
- Missing: `unknown` between detecting a conflict and starting its run, `unknown` during the check after the push, and `unknown` on a PR whose attempts are used up. How long GitHub really stays `unknown` is not exercised. Live behavior is unproven: a fake cannot detect a change in GitHub's real mergeability, comment or ref answers, and the agent is deterministic.
- Last reviewed: 2026-12-28

### GitHub: a PR's own Jest failure is repaired while the base branch is red (`e2e-code-host-github-ci-own-jest-failure-red-base`)

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-own-failure.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `ci_failure_fix = true` against `providers/fake-github-base-ci.ts`. The base tip and two agent PRs fail the job `verify` with a modeled Jest log. A PR with the base's failure plus one more failing test, or with a different failing test, gets one CI-repair run and a pushed fix while the base is still red. A PR with only the base's failure (other duration, line position and passed count) gets one "also fails on the base branch" line, no repair and no push.
- Missing: Real GitHub is not exercised. The logs are modeled, so drift in Jest or GitHub Actions output is not detected. Not covered: verbose (`✕`) output, a crashed suite, and several failed jobs.
- Last reviewed: 2026-12-30

### GitHub: a PR's own Go failure is repaired while the base branch is red (`e2e-code-host-github-ci-own-go-failure-red-base`)

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-github-ci-own-failure.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `ci_failure_fix = true` against `providers/fake-github-base-ci.ts`. The base tip and two agent PRs fail the job `verify` with a modeled `go test` log. A PR with the base's failure plus one more failing test, or with a different failing test, gets one CI-repair run and a pushed fix while the base is still red. A PR with only the base's failure (other duration, line position and passed count) gets one "also fails on the base branch" line, no repair and no push.
- Missing: Real GitHub is not exercised. The logs are modeled, so drift in Go or GitHub Actions output is not detected. Not covered: compile errors, `gotestsum`, subtests, panics, and several failed jobs.
- Last reviewed: 2026-12-30

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 5: GitHub worker parity: ~~review polling~~, ~~CI repair~~, ~~conflict resolution~~, ~~mention~~.

## Test notes

### `tests/local/worker-github-ci-explanation.test.ts` (default offline suite)

Proves what the "could not fix" comment says when the CI-fix agent changes nothing: the quoted assessment, its absence after a crashed attempt, and the redaction, mention and HTML-comment defusing and length cut. Same wiring as the CI-repair tests; `E2E_CI_NO_CHANGE_FILE` names the file whose content `helpers/fake-agent.ts` prints as its CI-fix answer without editing. Three tests, about 25 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-github-ci-explanation.test.ts` from `packages/e2e`. Prerequisites: the built CLI; no credentials or network. The tests skip when the CLI is not built.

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

The auto-merge file also covers GitHub rejecting the merge: three further tests script the merge answer with `FakeGitHubWorkerPulls.mergeResponses` (405, 422) or `moveHeadOnNextMerge` (409 for a head that moved), and read `worker runs --json`, the worker log, the fake's recorded requests and labels. Same run command and prerequisites as above; each takes under 10 s.

### `tests/local/worker-github-ci-repair.test.ts` and `tests/local/worker-github-conflict.test.ts` (default offline suite)

Use the same worker harness as the review-polling and auto-merge files (`helpers/github-offline-worker.ts`, whose `openAgentPr()` runs one task to PR #7 and `workspaceToml` sets `[workspace]` keys). `providers/fake-github-worker-pulls.ts` adds `failCommitStatus(sha, context)` and `failWorkflowRun(sha, name, log)`, which serve the combined status, `actions/runs?head_sha=`, jobs and job logs for a failing head SHA only (with ETag/304) and answer the startup CI-permission probe. `deriveMergeability` makes `mergeable` / `mergeable_state` follow the bare remote. The deterministic fake agent recognizes CI-fix runs by `E2E_CI_FIX_MARKER` in the failing check's name or log, and conflict runs by the bundled conflict prompt. Each test has its own HOME, workspace, queue database, bare repository and per-run fake token; nothing reaches the network, and the worker, fake and temporary directories are torn down after each test. The CI file takes about 55 s and the conflict file about 3 minutes.

The two base-churn cases in the conflict file add `GitHubOfflineWorker.commitForBase()` / `setBaseTip()` (conflicting base commits built off-branch) and `advanceBaseOnPush()`, a `post-receive` hook in the bare remote that moves the base to the next of them after each push to the PR branch. The hook runs before the push returns, so nothing races the worker. Each round waits out the product's post-push verification window (about 15 s).

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-ci-repair.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI and Git 2.38+ (`git merge-tree --write-tree`); the files skip when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-mention-sweep.test.ts` (default offline suite)

Runs the built CLI as a long-lived `devintern worker` (`GitHubOfflineWorker` with `botUser: true`, so `GET /user` reports a `Bot` and the `@e2e-bot` mention has a bot name to match) against `providers/fake-github-worker-pulls.ts`. The fake serves the repo-wide `issues/comments?since=` and `pulls/comments?since=` feeds, single-comment lookups, collaborator permission (`readOnlyLogins` downgrades a login), and a human-authored PR #7 whose head branch `seedHumanPr()` pushes to the bare remote; `pullState`, `headRepoFullName` and `prAuthor` change what `GET pulls/7` reports (closed, merged, fork). The worker is kept alive by one injected idle task (`E2E_NO_CHANGE`, which opens no PR); the tests wait until its first sweep read both feeds, because the cursors start then, and only then create the mention. Each test has its own HOME, workspace, queue database, bare repository and per-run fake token; nothing reaches the network, and the worker, fake and temporary directories are torn down after each test. About 40 s for the six tests.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-mention-sweep.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-review-author-gate.test.ts` (default offline suite)

Uses the same worker harness. `providers/fake-github-worker-pulls.ts` takes the author (`User` or `Bot`) in `addReview()` / `addReviewComment()`, answers permission lookups from `readOnlyLogins` or `permissionStatus` (login to HTTP error status), records `permissionProbes`, and serves the review list with an ETag. "No run" is judged after further review polls rather than a fixed sleep. Each test has its own HOME, workspace, queue database, bare repository and per-run fake token; nothing reaches the network. About 85 s for the five tests.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-review-author-gate.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-confidential.test.ts` (default offline suite)

Uses the same worker harness. The first test runs the built CLI one-shot from the fixture checkout (its `origin` repointed at the `https://github.com/` URL) with a pipeline file, passed as `DEVINTERN_WORKSPACE_PIPELINE_DEFAULT`, that publishes the `auto-review` artifact. `providers/fake-github-worker-pulls.ts` takes `repoPrivate` (`undefined` omits the field) and `repoStatus` (HTTP error) for `GET /repos/:o/:r`. The fake agent commits on its own with a message containing `E2ECOMMITQUOTE<TOKEN>` when the prompt carries that token, and reports a blocked outcome for `E2EOUTCOMEBLOCKED`. Each test has its own HOME, workspace, queue database, bare repository and per-run fake token; nothing reaches the network, and the worker, fake and temporary directories (including kept worktrees) are removed after each test. About 50 s for the three tests.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-confidential.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-doctor-github-pr-permission.test.ts` (default offline suite)

Proves the CLI's side of the doctor PR-permission contract: the probe request shape (a `POST /repos/:o/:r/pulls` with no `head`/`base`, nothing created), classification of 422 / credential 403 / 404 / 500 / non-credential 403, the doctor's text and `--json` output, exit codes, and that the token never reaches output. Reuses `GitHubOfflineWorker` (git URL rewrite and `api.github.com` preload) and the fake's `probeResponse` option. The repo read, git `ls-remote` and push dry run all succeed locally, so only the PR outcome varies.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-doctor-github-pr-permission.test.ts` from `packages/e2e`. Prerequisites: the built CLI; no credentials or network. The test skips when the CLI is not built.

### `tests/local/worker-github-pr-create-403.test.ts` (default offline suite)

Proves that a credential-denying 403 from PR creation ends the run `failed` once, after the branch was pushed, with the `Pull requests: Read and write` hint, and is not retried (the fake's `createResponse` option, and its `pullCreateAttempts` count). Run and prerequisites as above, with the test file name replaced.

### `tests/local/cli-github-reauth-preflight.test.ts` (default offline suite)

Runs the built CLI as a one-shot `devintern <task>` with a seeded `needsReauth` connection and no other GitHub credential. The run stops before the agent for `--create-pr` (HTTPS and SSH), for HTTPS without a PR, and for SSH without a PR when git has no commit identity; it reaches the agent for SSH without a PR when git has an identity, and with `--no-git`.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/cli-github-reauth-preflight.test.ts` from `packages/e2e`. No credentials or network. About 10 s.

### `tests/local/worker-github-oauth-token.test.ts` (default offline suite)

Runs the built CLI as a `devintern worker` whose only GitHub credential is a seeded `credentials/github.json` (`helpers/github-oauth-credential.ts`). `helpers/github-oauth-worker.ts` puts `GitHubOfflineWorker` behind `providers/fake-github-user-token.ts`, adds a signed-in session (`providers/fake-supabase-auth.ts`), `helpers/fake-relay.ts` for `github-oauth-refresh`, and a refusing recording proxy. It removes `GIT_AUTHOR_*` / `GIT_COMMITTER_*` from the worker environment so the commit identity comes from the product. Because the remote URL is rewritten to a local path, git never asks for a credential itself: a `git` wrapper runs `git credential fill` for `https://github.com` before each network command and logs a SHA-256 of the answer. Each test has its own HOME, workspace, queue database, bare repository and per-run fake tokens. About 20 s for the five tests.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-oauth-token.test.ts` from `packages/e2e`). Prerequisites: the built CLI and `sha256sum` or `shasum`; no credentials or network. The tests skip when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-auto-merge-review.test.ts` (default offline suite)

Same wiring as the auto-merge file above, with the agent review on. `helpers/fake-agent.ts` answers the merge-safety prompt (`E2E_AGENT_MERGE_VERDICT` = `safe`, `unsafe` or none; `E2E_AGENT_MERGE_GATE` holds the answer back) and never edits files. The fake serves the PR diff from the bare remote. Four tests prove: a safe verdict merges only after one review; an unsafe verdict holds the PR, with and without recheck on push; output without a verdict never merges.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-github-auto-merge-review.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/github-auto-merge-gates.test.ts` (default offline suite)

Shares `helpers/github-auto-merge-scenario.ts` with `github-auto-merge.test.ts`: the same one-shot command, preload and per-test isolation, plus a refusing recording proxy for all other HTTP(S). Every PR changes only safe paths and is `clean`, so the gate under test alone decides. Each test asserts the merge `PUT` count and body, the exit code, no unexpected fake or proxy request, and no token in the output or in any file under the test directory. `providers/fake-github-pulls.ts` serves GraphQL only for scenarios that set `checkRunsForbidden` (`statusCheckRollup`, derived from the scenario's checks) or `reviewDecision`; otherwise `POST /graphql` counts as unexpected.

Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/github-auto-merge-gates.test.ts` from `packages/e2e`). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-team-auto-merge.test.ts` and `tests/local/worker-github-team-base-sync.test.ts` (default offline suite)

A real worker with a PR that a human opened (`helpers/github-team-pr.ts`). The fake's `teamPr` option sets the PR's `author_association`, draft flag and the repository's default branch, and tests change it while the worker runs: each "nothing happens" phase waits for completed open-PR sweeps, and the same PR is then made eligible as the positive control. The first file proves that auto-merge covers only eligible PRs of opted-in repositories; the second proves the same for base sync, with no feedback runs. Both prove that the worker refuses to start without an explicit sandbox. The base-sync test uses the `native` provider, which passes sandbox settings to the agent CLI instead of wrapping it, so the fake agent runs under it on any host with a stubbed `bwrap`.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-github-team-auto-merge.test.ts` (about 45 s) or `bun test tests/local/worker-github-team-base-sync.test.ts` (about 20 s) from `packages/e2e`. Prerequisites: none beyond the built CLI; the files skip when `packages/code/dist/index.js` is missing.

### `tests/local/cli-create-pr-github-app.test.ts` (default offline suite)

Same wiring as `cli-create-pr-github.test.ts`, with a customer-owned App (a fresh RSA key per test). Three tests prove which credential creates the PR with the App alone, with a token beside it, and what is reported when the App is not installed on the repository.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/cli-create-pr-github-app.test.ts` from `packages/e2e` (about 10 s). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-auto-merge-policy.test.ts` (default offline suite)

Same worker wiring as `worker-github-auto-merge-review.test.ts`, plus a refusing recording proxy for all other HTTP(S). The fake agent's opt-in `E2E_AGENT_IMPLEMENT_FILE` makes it write only the named file, so a test decides which path the PR changes; its recorded prompts show what the reviewer was told. Seven tests prove: a review path wins over a safe path (`safe` merges, `unsafe` holds), an unlisted safe path merges unreviewed, a missing or empty rules file holds the PR until it is fixed, each edit of the rules starts one review, and a new commit starts one only with `auto_merge_recheck_on_push = true` while a policy change always does. Each "no review" phase waits for further polls of the PR and is paired with a change or setting that does start one. Every test also asserts no unknown route, no other egress, and no token in the worker log or on disk.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-github-auto-merge-policy.test.ts` from `packages/e2e` (2 to 4 minutes). Prerequisites: none beyond the built CLI; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-conflict-failure.test.ts` (default offline suite)

Same worker wiring as `worker-github-conflict.test.ts`, through `helpers/github-conflict-failure.ts`. Five tests prove: an agent that leaves the conflict, stages the file with its markers, or crashes after staging a resolution, changes nothing on the PR but a comment (three tests); the retry backoff, the attempt budget and the fresh start on a new commit; and the wait while mergeability is `unknown`. `E2E_AGENT_CONFLICT_OUTCOME_FILE` names a file (`unresolved`, `staged-markers` or `fail`; missing resolves) that `helpers/fake-agent.ts` reads on each conflict turn, so a test can change the agent of a running worker. `helpers/shifted-clock-preload.cjs` moves only the daemon's clock, and holds it inside the backoff while polls are counted, so a slow machine cannot let the backoff run out. A `post-receive` hook in the bare remote logs every accepted push. Every test also asserts no unknown route, no other egress (refusing proxy), and no token in the worker log, in posted bodies or on disk.

Run: `bun run --filter @getdevintern/code build`, then `bun test --timeout 30000 tests/local/worker-github-conflict-failure.test.ts` from `packages/e2e` (about 1 minute). Prerequisites: none beyond the built CLI and Git 2.38+; the file skips when `packages/code/dist/index.js` is missing.

### `tests/local/worker-github-ci-own-failure.test.ts` (default offline suite)

Four cases, Jest and `go test` times two kinds of own failure. Each opens two agent PRs, makes the base tip fail, and asserts that only the PR with a failure of its own is repaired while the other is held over further CI polls. The "different failing test" cases have the same failed totals and failing file or package as the base, so only the test name tells the logs apart. The logs are written in the test, modeled on Jest, Go and GitHub Actions output; they cannot detect drift in those formats.

Run: `bun run --filter @getdevintern/code build`, then `bun test --timeout 30000 tests/local/worker-github-ci-own-failure.test.ts` from `packages/e2e` (about 40 s on an idle machine, a few minutes under load). Prerequisites: none beyond the built CLI; no credentials or network. The tests skip when `packages/code/dist/index.js` is missing.
