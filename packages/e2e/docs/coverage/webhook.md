# Direct webhook e2e coverage

Scope: `devintern webhook serve`, signature validation, and duplicate delivery handling.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Direct webhook server (`webhook serve`) and signature validation

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/webhook-serve.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live provider callbacks and event-specific pipelines; loopback HTTP only.
- Last reviewed: 2026-11-17

### `webhook serve`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/webhook-serve.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live provider callbacks and event-specific pipelines.
- Last reviewed: 2026-11-17

### webhook serve: signed GitLab MR note on a registered agent MR runs address-review

- Surface: External dependency: GitLab webhook payloads and MR discussions/notes REST API
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance (payload and API drift are pinned only by the loopback fake); positioned diff notes, multi-discussion and fork MRs; failed review runs. Usage-limited runs are in `e2e-webhook-usage-limit-failover-gitlab`.
- Last reviewed: 2026-12-24

### webhook serve: GitLab MR merge/close lifecycle and unregistered-MR deliveries

- Surface: External dependency: GitLab webhook payloads
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: `worker prs` output for webhook-closed rows (the test reads the state database).
- Last reviewed: 2026-11-24

### webhook serve: signed GitLab Pipeline/Job failure on a registered agent MR runs CI repair

- Surface: External dependency: GitLab Pipeline Hook and Job Hook payloads; MR, pipelines, pipeline jobs, commit statuses and job trace REST API
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-ci-sync.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance; failing external commit statuses (served empty) and `allow_failure` jobs; several failed jobs or paginated job lists; a failed or usage-limited repair run. Stale-SHA Job and Pipeline Hooks are in the stale-head row below.
- Last reviewed: 2026-11-27

### webhook serve: signed GitLab MR conflict delivery runs conflict resolution

- Surface: External dependency: GitLab Merge Request Hook `detailed_merge_status` payloads and MR mergeability REST API
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-ci-sync.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance; a conflict the agent cannot resolve. Legacy `merge_status` and a stale `last_commit` SHA are in the rows below.
- Last reviewed: 2026-11-27

### webhook serve: GitLab `X-Gitlab-Token` shared-secret mode on the review path

- Surface: External dependency: GitLab webhook secret-token header
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-ci-sync.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance. Both secrets configured at once is the next row.
- Last reviewed: 2026-11-27

### webhook serve: both `GITLAB_WEBHOOK_SECRET` and `GITLAB_WEBHOOK_SIGNING_TOKEN` configured, no downgrade from a forged signature

- Surface: External dependency: GitLab webhooks (Self-Managed and GitLab.com)
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-delivery-drift.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance; a stale or malformed `webhook-timestamp` together with a valid `X-Gitlab-Token` (only a wrong HMAC is sent).
- Last reviewed: 2026-11-27

### webhook serve: legacy `merge_status: cannot_be_merged` (no `detailed_merge_status`) runs conflict resolution

- Surface: External dependency: GitLab webhooks (Self-Managed and GitLab.com)
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-delivery-drift.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real older GitLab Self-Managed instance (the payload shape is pinned only by the test's builder); legacy `merge_status` values other than `cannot_be_merged` / `can_be_merged` (for example `unchecked`).
- Last reviewed: 2026-11-27

### webhook serve: conflict and Job/Pipeline deliveries for a stale head SHA run nothing

- Surface: External dependency: GitLab webhooks (Self-Managed and GitLab.com)
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-delivery-drift.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitLab instance; a stale delivery for an MR that is no longer `opened` on the forge (the other branch of the same guard); a stale `need_rebase` delivery.
- Last reviewed: 2026-11-27

### webhook serve: signed GitHub pull_request_review on a registered agent PR runs address-review

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitHub instance (the token-mode bot identity is a `Bot`-typed fake user; GitHub App auth is in `e2e-webhook-github-app-auth-review`); the auto-review trigger phrases; fork PRs; a failed run. Usage-limited runs are in `e2e-webhook-usage-limit-failover-github`; `issue_comment` mention runs and closed-PR mention replies have their own rows below. GitHub has no registered-PR table (unlike GitLab MRs), so "an agent PR the server knows about" is any open PR GitHub answers for.
- Observed (unconfirmed intent): redelivering the same review id under a new `X-GitHub-Delivery` runs the agent a second time (no inline comments left, only the review body); only the delivery id is deduplicated. GitHub redeliveries reuse the delivery id, so the test pins only that case.
- Last reviewed: 2026-12-25

### webhook serve: GitHub review deliveries that must not run

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A `pull_request_review` from a reviewer without write access (the gate is shared and is covered through `issue_comment`, see `e2e-webhook-github-mention-write-access`); a real GitHub instance.
- Last reviewed: 2026-12-27

### webhook serve: a GitHub review run that rebases or amends the PR branch replaces it with a lease

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review-rewrite.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitHub instance (branch protection or a server rule refusing the force push); an agent that pushes its own rewrite; the rewrite combined with a pre-push hook or auto-review; `devintern address-review`, which uses the same lease.
- Last reviewed: 2026-12-12

### webhook serve: a concurrent push to the PR branch blocks a review run's rewrite

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review-rewrite.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A push that lands between the run's remote read and its lease push (only Git's lease check covers it; the test pushes while the agent runs, so the run sends a plain push that Git rejects).
- Observed (unconfirmed intent): the run is recorded `failed` (stage `publish`, "Failed to publish review changes") and nothing is posted to the PR, no comment or reaction; the delivery is marked processed and the queue row removed, so the review is not retried. The reviewer only learns of it from the worker's logs or run records.
- Last reviewed: 2026-12-12

### `e2e-webhook-github-issue-comment-mention-run`: a signed PR comment that mentions the bot runs address-review

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-issue-comment.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitHub instance or GitHub App; auto-review trigger phrases in a comment; comments on fork PRs; a failed or usage-limited run.
- Last reviewed: 2026-12-22

### `e2e-webhook-github-mention-write-access`: a mention without push access, or with a failing permission lookup, never runs the agent

- Surface: External dependency: GitHub collaborator permission REST API
- Status: `default`
- Evidence: `tests/local/webhook-github-issue-comment.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Recovery of this failed-lookup event on restart (crash recovery of an interrupted run is in `e2e-webhook-github-crash-recovery`). The server has no in-process retry after a failed lookup; the event is replayed only when the server restarts, and that replay is not exercised here (recovery is proven with a redelivery of the same delivery id, followed by a restart that replays nothing). Also not tested: a 404 lookup (deleted account), rate-limit responses, and the in-client retry backoff (disabled with `DEVINTERN_FETCH_MAX_RETRIES=0`).
- Last reviewed: 2026-12-22

### `e2e-webhook-github-closed-pr-mention-reply`: a mention on a merged or closed PR gets one reply and no run

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-issue-comment.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A failed reply post or an unreadable PR state; a real GitHub instance.
- Last reviewed: 2026-12-27

### `e2e-webhook-github-crash-recovery`: a review delivery cut off by a server crash runs once after restart

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-crash-recovery.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A crash after the commit or push but before the delivery is recorded; recovery of an `issue_comment` event; several queued events at once; a real GitHub instance.
- Last reviewed: 2026-12-23

### `e2e-webhook-gitlab-crash-recovery`: an MR note cut off by a server crash runs once after restart

- Surface: External dependency: GitLab webhook payloads and MR discussions/notes REST API
- Status: `default`
- Evidence: `tests/local/webhook-crash-recovery.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A delivery that fans out to several MRs with some already finished; recovery of CI, conflict and lifecycle events; a crash after the push or reply; a real GitLab instance.
- Last reviewed: 2026-12-23

### `e2e-webhook-review-hook-repair`: a webhook review run repairs a rejecting Git hook within `HOOK_RETRIES`

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-review-hooks.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A repair turn that commits itself; auto-review combined with hooks; a real GitHub instance.
- Observed (unconfirmed intent): when the retry budget runs out, the run is recorded `failed` (stage `commit`) but the delivery is marked processed and the queue row removed, so redelivering it does not retry and nothing is posted to the PR.
- Last reviewed: 2026-12-27

### `e2e-webhook-usage-limit-failover-github`: a usage-limited GitHub review is finished once by the next harness

- Surface: External dependency: agent CLI usage limits / GitHub webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-usage-limit.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: An `issue_comment` run that hits the limit itself; a limit during a hook repair or auto-review turn; an agent that leaves edits before the limit; failback to the primary; a real agent CLI.
- Limit windows: a limit reported as typed events (`event-limit` stub) holds claude-code until the stated reset an hour away; a text limit opens the 10-minute unconfirmed window (pinned in `packages/code/tests/webhook-usage-limit.test.ts`). When the primary's window ends mid-run, the limit is still charged to the fallback that ran (pinned in `packages/code/tests/review-push-lease.test.ts`).
- Last reviewed: 2026-12-24

### `e2e-webhook-usage-limit-pause-drain`: with every harness limited the queue pauses, survives a restart, and drains once

- Surface: External dependency: agent CLI usage limits / GitHub webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-usage-limit.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A window that ends while the server is down, and a restarted server that drains (the restart and the drain are separate tests); GitLab events in a paused queue; a second limit after the window (the confirmed-limit path); `worker harness clear-limit` against this server.
- Remembered limit: a completed review clears the harness's remembered text limit, so a later one is unconfirmed again (pinned in `packages/code/tests/review-push-lease.test.ts`, not here).
- Last reviewed: 2026-12-24

### `e2e-webhook-usage-limit-failover-gitlab`: a usage-limited GitLab MR note is finished once by the next harness

- Surface: External dependency: agent CLI usage limits / GitLab webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-usage-limit.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Every harness limited on this path (pause and requeue of a GitLab event); usage-limited CI repair and conflict runs; a real GitLab instance or agent CLI. That a deferred child adds no second limit is pinned in `packages/code/tests/gitlab-webhook-ci-dedupe.test.ts`.
- Last reviewed: 2026-12-24

### `e2e-webhook-github-app-auth-review`: a signed GitHub review handled with GitHub App credentials

- Surface: External dependency: GitHub App JWTs, installation lookup, and installation tokens
- Status: `default`
- Evidence: `tests/local/webhook-github-app.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A real GitHub App: the endpoint shapes and JWT rules come from the product's schemas and GitHub's API docs, so a fake cannot detect provider drift. Also a token that expires mid-run, a suspended installation or missing App permissions, an unreadable or malformed key, `issue_comment` runs with an App, and Git push authentication (the push goes to a local bare remote; the docs require separate Git credentials).
- Observed (unconfirmed intent): a review on a repository without the App is classified as transient, so its queue row stays `pending` after the error, unlike the 404 of an unknown PR, which settles. The tests do not pin this.
- Last reviewed: 2026-12-25

### `e2e-webhook-auto-review-before-push`: `WEBHOOK_AUTO_REVIEW=true` runs the self-review loop on a review fix before it is pushed

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-auto-review.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Auto-review combined with Git hooks (the re-validation after the loop) or with a rewritten branch; the trigger phrases that start the loop alone; a loop that fails, hits a usage limit or is refused by the provider's network; the default cap of 2 and the deprecated `WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS`; GitLab. Live behavior is unproven: the reviewer is a fixture with canned verdicts, so a real agent's review output and a real GitHub instance are not covered.
- Last reviewed: 2026-12-26

### `e2e-webhook-provider-network-block`: a review whose agent is refused by the provider's network (HTTP 403) moves to the next harness, or waits, and is not counted as failed

- Surface: External dependency: agent CLI provider access / GitHub webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-provider-network-block.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live behavior is unproven: a stub prints the refusal text and result event, so a change in Claude Code's wording or events goes unnoticed. Also the retry when the 5-minute cooldown ends, its doubling to 30 minutes, and the return to claude-code without a restart (no override shortens the cooldown); a refusal in a hook repair or auto-review turn; `issue_comment` and GitLab events.
- Last reviewed: 2026-12-26

### `e2e-webhook-github-ip-validation`: `WEBHOOK_VALIDATE_IP=true` refuses deliveries from outside GitHub's hook ranges

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-ip-validation.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Whether the ranges are current: they are hard-coded in the product (IPv4 only), GitHub can change its published list, and an offline test cannot notice. Only 140.82.112.0/20 is exercised. Also `X-Real-IP`, a real reverse proxy, and GitLab deliveries.
- Observed: a request with neither `X-Forwarded-For` nor `X-Real-IP` is checked by its socket address, so one from a local proxy that sets no header is refused, and the log says which headers the proxy must set. The first `X-Forwarded-For` entry is trusted on purpose, so behind a proxy that appends to the header a sender can claim an address inside a range; the docs require a proxy that overwrites it. The signature is still required. The tests do not pin the appended-header case.
- Last reviewed: 2026-12-27

### `e2e-webhook-github-review-payload-skips`: comment reviews without a mention, dismissed reviews, and reviews on closed or merged PRs start nothing

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review-states.test.ts` (`cd packages/e2e && bun test tests/local/webhook-github-review-states.test.ts`)
- Missing: Live behavior is unproven: the payloads are written by hand, so a change in the fields or values GitHub sends goes unnoticed. Also `edited` reviews, a review with an empty body, and a review whose PR closes after the delivery was sent.
- Last reviewed: 2026-12-27

### `e2e-webhook-github-closed-pr-review-mention`: a review that mentions the bot on a merged or closed PR gets one reply and no run

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-github-review-states.test.ts` (`cd packages/e2e && bun test tests/local/webhook-github-review-states.test.ts`)
- Missing: Live behavior is unproven (fake GitHub, hand-written payloads). A mention only in an inline comment of the review; a review by a user without push access (covered through `issue_comment`); a failed reply post.
- Last reviewed: 2026-12-27

### `e2e-webhook-review-pre-push-hook`: a webhook review run repairs a rejecting `pre-push` hook, or pushes nothing

- Surface: External dependency: source control / webhook delivery
- Status: `default`
- Evidence: `tests/local/webhook-review-hooks.test.ts` (`cd packages/e2e && bun test tests/local/webhook-review-hooks.test.ts`)
- Missing: Live behavior is unproven (local bare repository, stub agent). A repair turn that commits or pushes itself; a repair that `pre-commit` rejects (unit-tested only); a hook that keeps rejecting only the real push; a branch the agent rewrote; hooks combined with auto-review; GitLab reviews; server-side hooks.
- Observed (unconfirmed intent): a run that gives up is recorded `failed` (stage `publish`) and the delivery settles with nothing posted to the PR, so the reviewer is not told.
- Last reviewed: 2026-12-28

### `e2e-webhook-gitlab-note-access-gate`: an MR note by a non-member or a Reporter starts nothing

- Surface: External dependency: GitLab Note Hook `user.id` and `GET /projects/:id/members/all/:user_id`
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-note-access.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live behavior is unproven: a loopback fake cannot detect GitLab drift in the payload or the member lookup. Guests and inherited or expired group memberships; a payload without an author; `X-Gitlab-Token` mode; `GITLAB_REVIEWER_ALLOWLIST`, which this path does not read (whether that is intended is open).
- Last reviewed: 2026-12-29

### `e2e-webhook-gitlab-note-access-lookup-failure`: an MR note whose access check fails is kept and runs once later

- Surface: External dependency: GitLab `GET /projects/:id/members/all/:user_id`
- Status: `default`
- Evidence: `tests/local/webhook-gitlab-note-access.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live behavior is unproven: a loopback fake cannot detect GitLab drift. Only HTTP 500 is served: no rate limit, timeout or refused connection, and not 401, which is permanent by design. The in-client retries (disabled with `DEVINTERN_FETCH_MAX_RETRIES=0`); a lookup that keeps failing until the attempts are used up; a lookup that fails only inside the `address-review` child. The server has no in-process retry: the note waits for a redelivery or a restart.
- Last reviewed: 2026-12-29

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- ~~Priority 11: `webhook serve` with signed GitHub/GitLab payloads. The GitLab half
  is covered: note → address-review (signature and `X-Gitlab-Token` modes),
  merge/close lifecycle, unregistered MR, failed Pipeline/Job Hook → CI repair,
  and `conflict`/`need_rebase` Merge Request Hook → conflict resolution.~~ The
  GitHub review pipeline is now covered offline too: `helpers/github-api-redirect-preload.cjs`
  redirects `https://api.github.com` to a loopback fake, so a signed
  `pull_request_review` runs address-review and the deliveries that must not run
  are pinned. Remaining GitHub webhook work is listed in the two GitHub rows
  above (~~mention-triggered `issue_comment` runs~~, ~~App auth~~).

## Test notes

### Direct webhook serve

`tests/local/webhook-serve.test.ts` starts the built CLI as
`devintern webhook serve` on an ephemeral `127.0.0.1` port with a temporary
queue database, then sends real HTTP requests. It runs in the default offline
suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

The suite starts with no provider secret and asserts the documented
`WEBHOOK_SECRET, GITLAB_WEBHOOK_SECRET, or GITLAB_WEBHOOK_SIGNING_TOKEN is
required` preflight failure before the process listens. The running fixture
polls `GET /health` (it never waits on a fixed timer), checks queue and failover
state, and verifies `GET /` documents the GitHub, GitLab and health endpoints.

Signature coverage is local-only: GitHub HMAC-SHA256 over the exact raw body
(including whitespace and a one-byte tamper), GitLab's `X-Gitlab-Token`, and
GitLab Standard Webhooks (`webhook-id`, `webhook-timestamp` and the canonical
`id.timestamp.rawBody` signature). Each mode asserts the accepted and rejected
status codes, and the GitHub/GitLab duplicate-delivery paths assert that a
replay is acknowledged as a duplicate (or rejected as in progress) without
creating a second queue row. The startup preflight and the "only GitHub secret
configured" GitLab 503 case use short-lived extra server processes.

No real GitHub/GitLab host, token, webhook, relay, or hook installation is used.
Secrets are random per run, the server is bound to loopback only, and
`WEBHOOK_VALIDATE_IP` stays unset. The fixture seeds a future harness rate-limit
window before startup so an accepted review delivery remains in flight and the
dedupe branch is deterministic; this also keeps the asynchronous review pipeline
away from any provider API. Because the CLI resolves its agent harness at startup
even for `webhook serve`, the fixture pins `AGENT_CLI_PATH` to an inert stub in
its temporary root, so the server starts on machines without an agent CLI (as on
CI runners) and a delivery can never reach a real agent. The fixture also creates
the queue database inside its temporary root before spawning the server, which is
the precondition that makes `WebhookQueue` skip its one-time copy of the hardcoded legacy
`/tmp/devintern-webhooks/queue.db`; the suite asserts that precondition from
`WebhookServerFixture.preSpawnQueueDb` rather than moving the product-global
path. The temporary root (HOME, workspace, output and queue database) is removed
in `finally`, even when an assertion fails.

### GitLab MR deliveries through the review pipeline

`tests/local/webhook-gitlab-review.test.ts` proves that a signed GitLab
delivery for a registered agent MR really drives the pipeline, which
`webhook-serve.test.ts` deliberately keeps paused. It runs in the default
offline suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

Each test seeds a local bare repository (base branch plus agent branches),
starts the loopback `FakeGitlabForge` with one unresolved reviewer discussion,
and starts `devintern webhook serve` through `WebhookServerFixture` without
the rate-limit seed, with `GITLAB_CODE_HOST_URL` pointing at the fake and the
seeded checkout as its working directory. The checkout's origin is the fake's
HTTP URL; a `git` wrapper and `url.<bare>.insteadOf` send fetch and push to the
bare repository. Registered MRs are `agent_prs` rows written into the isolated
state database. Deliveries carry Standard Webhooks headers signed with a random
`whsec_` token.

- Note on a registered MR: the response reports `matchedMergeRequests: 1`;
  `address-review` fetches the discussion, the deterministic agent receives a
  prompt with the discussion's unique marker (the delivery's own note text has
  none), a new commit lands on the MR branch, and the run replies to the
  discussion and makes no other forge write. A replay of the settled delivery
  returns `Duplicate delivery` with no second agent run.
- Merge and close hooks mark their rows closed with `close_reason` `merged` and
  `closed` (merge target and GitLab merge time recorded for the merge) and make no
  agent run and no forge request; a later note for the merged MR no longer matches.
- A valid note for an unregistered MR iid, both before and after rows exist,
  returns `No registered GitLab MR matched` and makes no agent run and no forge
  request.

Isolation: HOME, workspace, queue/state database, review worktree, bare remote
and fake agent live under one temporary root, removed after each test along
with the server and fake forge. The GitLab token and signing secret are random
per run, and the test asserts that neither (raw or URL-encoded) appears in the
server output. The fake forge records method and path only, rejects any other
token, and records requests it does not serve as unexpected. Waits poll the
delivery dedupe row, never a fixed timer.

The shared setup (seeding, forge, server, signed or token deliveries, payload
builders, state-database reads) lives in `helpers/gitlab-webhook-scenario.ts`.

### GitLab CI, conflict and shared-token deliveries

`tests/local/webhook-gitlab-ci-sync.test.ts` reuses that setup for the `ci`
and `sync` delivery kinds and for the `X-Gitlab-Token` mode. It needs only the
built CLI and runs in the default offline suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

- Pipeline Hook: the forge's opt-in `ci` option serves one failed pipeline and
  job for the MR head, plus that job's trace. A `running` pipeline is
  acknowledged with no forge request. A `failed` pipeline for a stale SHA reads
  the MR but fetches no CI data and makes no agent run. A `failed` pipeline for
  the current head makes exactly one CI-repair run whose prompt carries the job
  name and trace markers, and pushes one commit on top of the old head. The
  payload carries the pipeline's own `object_attributes.iid`, which must not be
  read as the MR iid.
- Job Hook: a `success` job is ignored. A `failed` job matches the MR by branch
  (Job Hooks carry no MR iid) and runs the same repair.
- Merge Request Hook `detailed_merge_status: conflict`: the target branch has
  a conflicting commit. One conflict-resolution agent run happens, and the MR
  branch gets a merge commit whose parents are the old head and the target tip.
  The push is a fast-forward, not a force push. The branch now merges cleanly,
  and the target branch and the MR merge endpoint are untouched.
- Merge Request Hook `detailed_merge_status: need_rebase`: the target moved
  without conflicts. The same resolve path merges it with no agent run, pushes
  the merge commit, and posts one MR note.
- `X-Gitlab-Token` mode (`GITLAB_WEBHOOK_SECRET`, no signing token): a wrong or
  missing token returns 401 with no forge request, agent run or queue row. The
  matching token runs address-review as in the signed test. A replay with the
  same `Idempotency-Key` is a duplicate.

Isolation and cleanup match the review test. The webhook secret, forge token,
shared token and a wrong token are random per run. Tests assert that none of
them appears in server output, raw or URL-encoded.

### GitLab secret precedence, legacy `merge_status` and stale-SHA deliveries

`tests/local/webhook-gitlab-delivery-drift.test.ts` reuses the same setup for
payload and auth shapes that differ between GitLab versions. It needs only the
built CLI and runs in the default offline suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

- Both secrets configured (`GITLAB_WEBHOOK_SECRET` and
  `GITLAB_WEBHOOK_SIGNING_TOKEN`): a delivery signed with a random unknown
  `whsec_` secret is rejected with 401 even when it also carries the correct
  `X-Gitlab-Token`. The same goes for a forged signature alone and for a
  delivery with neither header. None of them makes a forge request, an agent
  run or a queue row. A token-only delivery with the right token is accepted
  and settled. A correctly signed note on the registered MR runs
  address-review. The forged-signature-plus-token delivery is still refused
  after that run.
- Legacy mergeability: Merge Request Hooks built by `mergeabilityHook` with
  `legacyOnly`, so they carry `merge_status` and no `detailed_merge_status`.
  `can_be_merged` is acknowledged with no forge request or agent run.
  `cannot_be_merged` on a branch that really conflicts runs one
  conflict-resolution run, with the same merge-commit and fast-forward checks
  as the `detailed_merge_status: conflict` test.
- Stale head SHA: `advanceAgentBranch` pushes a commit to the MR branch through
  a throwaway clone, so the fake forge reports a newer head. A conflict Merge
  Request Hook, a failed Job Hook and a failed Pipeline Hook that name the old
  SHA are each accepted (200, one matched MR) and settle. The MR is read, but
  no CI data is fetched, no agent runs, and nothing is pushed or written. The
  same conflict delivery or failed Job Hook naming the current head then runs
  conflict resolution or CI repair, which shows the head-SHA guard is what
  skipped the stale ones. For the CI case, `FakeGitlabForge.setCiSha` moves the
  served failed pipeline to the new head.

Waits poll the delivery dedupe row in the state database, never a fixed timer.
Isolation, random credentials, the no-secret-in-output assertions and cleanup
match the tests above.

### GitHub review deliveries through the review pipeline

`tests/local/webhook-github-review.test.ts` starts the built CLI's
`devintern webhook serve` from a seeded checkout whose `origin` is
`https://github.com/e2e-org/fixture.git`. A `git` wrapper maps that URL onto a
local bare repository and logs every invocation. The in-process
`FakeGitHubWorkerPulls` answers `https://api.github.com` through
`helpers/github-api-redirect-preload.cjs` (`BUN_OPTIONS=--preload`,
`E2E_GITHUB_API_URL`), and `helpers/fake-agent.ts` is the agent. The fake token
is a `Bot`-typed user, so the `@e2e-bot` mention gate has a name to match. The
review queue is not paused. It needs only the built CLI and runs in the default
offline suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

- Signed review: a `changes_requested` delivery whose inline comment (served by
  the fake, not carried in the payload) holds the prompt marker. It is accepted
  (`Review processing started`), the delivery id lands in `processed_events`,
  the agent runs once in review mode, and the PR branch moves by one commit
  whose parent is the old head (no `--force` in any logged `git push`). The
  base branch is unchanged, the comment gets one `hooray` reaction, and nothing
  else is written to GitHub. Replaying the same `X-GitHub-Delivery` answers
  `Duplicate delivery` with no new GitHub request, agent run or push.
- Must not run: a bot-authored review, an `approved` review, and a bot-authored
  PR comment are skipped on the payload alone (no queue row, no GitHub call). An
  `issue_comment` that does not mention the bot and a review on an unknown PR
  number are queued and settle without an agent run, a push, or any GitHub
  write; the unknown PR fails at its first REST call (404).

Waits poll the delivery dedupe row; the "must not run" checks watch a short
fixed quiet period afterwards. The webhook secret and token are random per run,
and the test asserts neither appears in server output, raw or URL-encoded.
Everything lives under one temporary root; `afterEach` stops the server and the
fake and removes it, even after a failed assertion.

### GitHub review runs that rewrite the PR branch

`tests/local/webhook-github-review-rewrite.test.ts` uses the scenario above
with PR #7 on `feature/e2e-greeting`, because only `feature/` branches may be
rewritten. It needs only the built CLI and runs in the default offline suite:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

- Amend (`E2E_REVIEW_AMEND` in the inline comment): the agent amends the head
  commit. The bare remote's PR branch points at a new commit with the same
  parent, the old head is no longer in its history, and the only logged push is
  `push --force-with-lease=refs/heads/<branch>:<start sha> origin
HEAD:refs/heads/<branch>`. The run is recorded `succeeded` and the comment
  gets its `hooray` reaction (the usual answer; no reply text is posted).
- Rebase (`E2E_REVIEW_REBASE`): the base branch gains a commit first. The agent
  rebases onto it and leaves the review edit for the CLI to commit. The same
  lease push and success checks apply, and the new head contains the new base
  commit.
- Concurrent push: the agent waits on `E2E_AGENT_GATE` while the test pushes a
  second commit to the PR branch from a throwaway clone, then amends. The remote
  branch stays at that commit, the only push is a plain one that Git rejects as
  non-fast-forward, the run is recorded `failed`, nothing is written to GitHub,
  and the delivery settles.

The token and webhook secret are checked absent, raw and URL-encoded, from
server output and from every file under the scenario root (git argv log, agent
invocation record, state database, checkouts and bare remote, with loose Git
objects inflated). `afterEach` stops the server and fake and removes the temporary
root and the gate directory, even after a failed assertion.

### GitHub PR comment mentions

`tests/local/webhook-github-issue-comment.test.ts` uses the scenario above with
signed `issue_comment` deliveries. It needs only the built CLI and runs in the
default offline suite; to run it alone:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-github-issue-comment.test.ts
```

- Run: a commenter with push access mentions the bot. The server reads the PR
  to find the head branch, checks the permission, runs the agent once on the
  comment's prompt marker, and fast-forwards only the PR branch with one push.
  Nothing is written to GitHub, and a redelivery answers `Duplicate delivery`.
- Read access: nothing runs, is pushed or written, and the delivery settles. The
  control flips the same user to `write` and gets one run.
- Permission lookup 502: nothing runs while it fails, the queue row returns to
  `pending`, and the delivery is not marked processed. Redelivering it after the
  lookup recovers runs once, and restarting the server afterwards replays nothing.
- Merged and closed PR: each mention gets exactly one conversation comment with
  `<!-- devintern:closed-pr-mention -->` and the matching state, with no run,
  push or reaction, also after a redelivery. A mention by a read-only user on a
  merged PR gets no reply.

### Crash recovery of review deliveries

`tests/local/webhook-crash-recovery.test.ts` holds the agent on
`E2E_AGENT_GATE`, sends SIGKILL to the server and all its descendants
(`WebhookServerFixture.crash`), and starts a new server on the same checkout and
queue database. It needs the built CLI and `ps`:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-crash-recovery.test.ts
```

It proves for one GitHub `pull_request_review` and one GitLab MR note that the
new server announces one recovered event, runs it again, answers a redelivery
with 409 without adding an attempt, and produces one fast-forward push (and one
GitLab discussion reply). Afterwards the queue is empty, redeliveries are
duplicates, and another restart recovers nothing. The crash happens before the
agent edits anything. Cleanup also kills the server tree, so a failed test does
not leave a held agent behind.

### Git hook repair in webhook review runs

`tests/local/webhook-review-hooks.test.ts` installs a `pre-commit` hook in the
checkout that rejects a marker in the agent's review edit, and re-enables hooks
by replacing the fixture's `core.hooksPath` override. It needs the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-review-hooks.test.ts
```

With a repairing agent, the hook rejects once, then passes, and one commit is
pushed without `--no-verify`. With `HOOK_RETRIES=1` and a repair that changes
nothing, the hook runs twice, nothing is pushed or written to GitHub, and the
run is recorded `failed`.

### Usage limits in webhook review runs

`tests/local/webhook-usage-limit.test.ts` runs the GitHub and GitLab scenarios
above with `AGENT_HARNESS=claude-code,codex`, where both CLIs are shell stubs
from `helpers/harness-stubs.ts` that report a usage limit or hand over to the
fixture agent. It needs only the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-usage-limit.test.ts
```

- GitHub failover: claude-code hits a limit and codex finishes the review. Each
  is started once, the PR branch gets one fast-forward push, the comment one
  `hooray` reaction, and the run history a `deferred` and a `succeeded` run.
  `GET /health` shows codex active and claude-code's window. A redelivery runs
  nothing.
- Structured limit: the same failover with a limit reported as typed events.
  `GET /health` shows claude-code held until the reset an hour away.
- Pause and restart: both harnesses are limited. The review stays `pending`, a
  signed PR comment is accepted and also waits, and nothing is pushed or written
  to GitHub. A restarted server recovers both events, keeps the same windows,
  starts no agent, and answers a redelivery of the review with 409.
- Drain: only codex's window is short (10 seconds), so the pause does not depend
  on timing between the two stubs. When it ends, the review and the comment each
  run exactly once on codex and settle.
- GitLab failover: the same chain through the `address-review` child process,
  with one commit, one discussion reply and one settled delivery.

The "runs nothing" checks watch a short fixed quiet period; every other wait
polls observable state. Tokens and webhook secrets are checked absent from
server output, raw and URL-encoded, and in the GitHub tests also from every file
under the scenario root. `afterEach` stops the server and fakes and removes the
temporary root, even after a failed assertion.

### GitHub App authentication

`tests/local/webhook-github-app.test.ts` uses the GitHub review scenario above
with `providers/fake-github-app.ts` set as the fake's `app`. That provider makes
an RSA key pair per run and serves `GET /app`, the installation lookup, and the
token exchange. It verifies each JWT's signature, `iss`, `iat` and `exp`, accepts
only JWTs on those endpoints, and only tokens it issued on every other one. It
needs only the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-github-app.test.ts
```

- App alone (`GITHUB_APP_PRIVATE_KEY_PATH`, no `GITHUB_TOKEN`): the server
  announces `@<slug>[bot]`, the review runs the agent once and pushes one commit
  whose author and committer are `<slug>[bot]` with the App's noreply address.
  The run looks up the installation and exchanges a token once, and its
  repository calls share that token.
- App beside a personal token (`GITHUB_APP_PRIVATE_KEY_BASE64`): the same
  result, and no request carries the personal token.
- App not installed (lookup 404), with and without a personal token: the error
  names the repository, and no agent run, push, token exchange or GitHub write
  happens. The personal token is never tried, because a token is only a fallback
  when no App is configured.
- Fake self-check: a JWT signed with another key, with a wrong `iss`, expired,
  too long-lived or issued in the future is refused, and so is each credential
  on the other kind of endpoint.

The fixture's `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables are removed from the
server, because they would hide the bot identity. The private key (each PEM line
and the base64 form), every JWT, the installation tokens, the personal token and
the webhook secret are checked absent from server output and from every file under
the scenario root; the only match allowed is the key file the test wrote. All
other HTTP(S) goes to a refusing proxy, which must record nothing.

### Self-review before the push

`tests/local/webhook-auto-review.test.ts` uses the GitHub review scenario above.
`E2E_AUTO_REVIEW_FIX_NOTE` makes the fixture agent's self-review fix add its own
line, so the feedback fix and the self-review fix are separate commits. It needs
only the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-auto-review.test.ts
```

- `WEBHOOK_AUTO_REVIEW=true`: the agent runs review feedback, self-review, fix,
  self-review. The only push comes after the loop, and the new head is the
  self-review fix on top of the feedback fix on top of the old head.
- Setting off: only the feedback turn runs, and one commit is pushed.
- `AUTO_REVIEW_ITERATIONS=1` with a reviewer that never approves: one fix cycle,
  stop reason `cap`, and both fixes are still pushed once.

Each case also checks one `hooray` reaction, one `succeeded` run, and that the
token and webhook secret are absent from server output and from every file under
the scenario root.

### Refused provider network in webhook review runs

`tests/local/webhook-provider-network-block.test.ts` uses the same scenario with
a claude-code stub from `helpers/harness-stubs.ts` that ends with the refusal
Claude Code reports (HTTP 403). It needs only the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-provider-network-block.test.ts
```

- `AGENT_HARNESS=claude-code,codex`: each harness starts once and codex finishes
  the review with one push and one `hooray` reaction. The run history holds a
  `deferred` and a `succeeded` run, `GET /health` shows no usage limit, and a
  redelivery runs nothing.
- claude-code alone: the log names the cause and a future retry time, the event
  stays `pending` with no attempt used, nothing is pushed or written to GitHub,
  `GET /health` answers 200, and a redelivery gets 409. The cooldown is not
  waited out: the server is restarted with a working agent, recovers the event
  and runs it once.

### GitHub IP validation

`tests/local/webhook-ip-validation.test.ts` sends signed deliveries with and
without an `X-Forwarded-For` header. It needs only the built CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-ip-validation.test.ts
```

- Setting on: a review and a comment from a documentation address, and from the
  first address after a listed range, get 403. The comment from inside the range
  with a wrong signature gets 401. None of them adds a queue row or a GitHub
  request. The comment without a client address header gets 403 for the loopback
  socket address, and the log says what the proxy must set.
  The same comment, signed, from inside the range is then accepted and
  settles, which also shows no refused review was waiting in the queue.
- Setting off: the outside address, and a request without the header, are accepted.

The accepted deliveries are comments that do not mention the bot, so they settle
without an agent run.

### GitHub review and pull request states

`tests/local/webhook-github-review-states.test.ts` sends signed
`pull_request_review` deliveries to one server per test. It needs only the built
CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/webhook-github-review-states.test.ts
```

- Skips: a comment review without a mention, a dismissed review that does
  mention the bot, and `changes_requested` reviews on a closed and a merged PR,
  with and without an `@` for somebody else. Each is answered 200 and logs its
  reason, with no agent run, push, comment or reaction. Those refused on the
  payload also cause no GitHub request.
- Closed-PR mention: a review that mentions the bot on a merged and on a closed
  PR gets one comment naming the state, and a redelivery adds nothing. The same
  mention sent as a PR comment is answered with identical text. No agent runs.

Both tests end with a comment review that mentions the bot on the open PR, which
runs once on the same server and pushes one commit. A refusing proxy records any
request that leaves loopback; there must be none.

### Pre-push hooks in webhook review runs

`tests/local/webhook-review-hooks.test.ts` (see "Git hook repair in webhook
review runs" above for the setup and commands) also installs a `pre-push` hook:

- Repair: the hook rejects the agent's edit in the local validation, or only in
  the real `git push`. The repair turn's prompt holds the hook's output, the hook
  passes on the repaired commit, and one commit reaches the PR branch. No Git
  command uses `--no-verify`, including the one that commits the repair. The
  comment gets its reaction.
- Giving up: a repair turn changes nothing (repair stops after it), or each turn
  changes something and the hook still fails until `HOOK_RETRIES` is used up. The PR branch does not move, the only
  pushes are dry runs, nothing is written to GitHub, and the run is recorded
  `failed`.

### GitLab notes and project access

`tests/local/webhook-gitlab-note-access.test.ts` uses the GitLab scenario above.
An open discussion by a Developer (access level 30) is on the MR from the start,
so a run started by anybody's note would find work to do. It needs only the built
CLI:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test --timeout 30000 tests/local/webhook-gitlab-note-access.test.ts
```

- Access gate: signed notes by a non-member (lookup 404) and a Reporter (level 20)
  settle as handled. The log names each author, and there is no agent run, push
  or forge write. Redelivering the non-member's note is a duplicate and makes no
  forge request. The Developer's note then gives one run, one push and one reply
  on the same server, and the prompt has no marker from the other two authors' open
  discussions.
- Failed lookup, then a redelivery: with the lookup answering 500 the log says
  access could not be verified, nothing runs, and the event stays `pending` and
  unhandled. After recovery the same delivery id runs once and settles.
- Failed lookup, then a restart: the new server replays the note once.

After both recoveries a redelivery is a duplicate and another restart replays
nothing. Pushes are counted in the bare remote's reflog. The GitLab token and
signing token are checked absent from the server output, raw and URL-encoded. The
fake answers as GitLab is documented to; it cannot detect GitLab drift.
