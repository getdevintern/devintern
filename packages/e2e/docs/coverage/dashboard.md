# Dashboard e2e coverage

Scope: the standalone `devintern dashboard` server and API, the worker-embedded dashboard, automation Run now, the Host/Origin guard, and log readback.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Dashboard standalone server/API and run history

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/dashboard-api.test.ts` (read API and a worker-consumed ad-hoc retry); `tests/local/dashboard-embedded.test.ts` (Host/Origin guard with `--allow-origin` and `DASHBOARD_ALLOWED_ORIGINS`) (`bun run --filter @devintern/e2e test`)
- Missing: Run-now or retry for an automation with `open_pr = true` (a bare local remote has no code host to open the PR on).
- Last reviewed: 2026-11-20

### Worker/dashboard logs and artifacts

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/dashboard-embedded.test.ts` (`GET /api/logs` readback and secret redaction); `tests/local/dashboard-artifacts.test.ts` (artifact list, content and `/file` download, harness-log content, redaction, 4xx refusals, and `devintern worker runs artifacts|logs --json` parity) (`bun run --filter @devintern/e2e test`)
- Missing: Binary/image artifact previews, Markdown artifact reference resolution, and truncation of oversized artifacts or logs.
- Last reviewed: 2026-11-18

### `dashboard`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/dashboard-api.test.ts`, `tests/local/dashboard-embedded.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: `--workspace` mode's read-only workspace automation catalog.
- Last reviewed: 2026-11-19

### Dashboard embedded in the worker

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-embedded.test.ts`; `tests/local/dashboard-embedded-retry.test.ts` (ad-hoc retry re-queued through the worker's own queue, concurrent double-POST, Host/Origin guard on the retry route, audit and eligibility); `tests/local/dashboard-schedule-mode-tracker-retry.test.ts` (a failed polled offline-Jira run retried in schedule mode: one `scheduled_retries` row drained by the worker's retry queue, one re-run, one transition and comment per attempt, no extra run on later poll ticks) (`bun run --filter @devintern/e2e test`)
- Missing: A schedule-mode retry for a multi-team workspace (the persisted `team` pin) and a retry the drain defers because the repo is busy.
- Last reviewed: 2026-11-20

### GET /api/workspace redacted workspace view

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/dashboard-artifacts.test.ts` (repos, shared `.env`, syntax/validation/missing states); `tests/local/dashboard-workspace-sync.test.ts` (teams with inline env and `env_file`, `[[error_monitors]]` with `base_url` userinfo, `[error_monitors.env]` and `env_file`, a masked TOML syntax error) (`bun run --filter @devintern/e2e test`)
- Last reviewed: 2026-11-23

### GET /api/workspace configSync against a running worker

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-workspace-sync.test.ts` (worker-embedded dashboard: `applied` at startup, `applied` with a newer `appliedAt` after a hot reload, `rejected` for a startup-only `[[error_monitors]]` addition and for an invalid edit quoting a secret, with `rejectedReason` masked) (`bun run --filter @devintern/e2e test`)
- Missing: The `unconfirmed` state (needs a worker without an applied-config record) and asserting a transient `pending` (timing-dependent, deliberately not asserted).
- Last reviewed: 2026-11-23

### Inbox: worker runs create grouped notifications (GET /api/notifications, unread-count)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-inbox.test.ts` (first case: a failed ad-hoc run raises one high `retries_exhausted` row counted in `unread`/`unreadHigh`; marked read, a dashboard retry that fails again folds into the same row with `count` 2 and unread again; an escalated run adds an `escalated` row; `unresolved`, `severity`, `kind`, `limit`/`offset` subsets and ordering, and 400s for invalid filters; one row cross-checked against `queue.db`) (`bun run --filter @devintern/e2e test`)
- Missing: Normal-severity kinds (`work_spawned`, `pr_opened`, `pr_auto_merged`) and the DevIntern-side kinds (`internal_error`, environment `source_unhealthy`) from real runs, so `severity=normal` is only asserted empty; `automation_broke` from a real automation.
- Last reviewed: 2026-11-27

### Inbox: read, read-all, resolve, mute and unmute through the dashboard

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-inbox.test.ts` (first case: `POST /api/notifications/:id/read`, `read-all` (`updated` count, second call 0), `:id/resolve` (drops out of `unresolved=true` and the unread count, stays listed), `mute`/`unmute` with `{ "groupKey" }` (hidden by default, in `GET /api/notifications/mutes`, shown with `includeMuted=true`; a later failing retry of the muted task leaves the row unchanged and hidden); a write with no Origin and one with a foreign Origin return 403 and change nothing; 404/400 for unknown or malformed ids and an empty mute body) (`bun run --filter @devintern/e2e test`)
- Missing: Dashboard UI clicks (bell, Overview "Needs you") are not driven; only the HTTP API is. `read-all` marking resolved rows read too (`updated` counts them) is asserted as documented ("every row").
- Last reviewed: 2026-11-27

### Inbox: a later successful run auto-resolves the task's notification

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-inbox.test.ts` (second case: a task that fails once raises a `retries_exhausted` row; its dashboard retry succeeds and the run rules resolve the row with no Inbox write, so it leaves `unresolved=true` and the unread count while an unrelated failing task's row stays open) (`bun run --filter @devintern/e2e test`)
- Missing: Auto-resolve of `escalated` rows by a PR merge/close and of `internal_error`/environment rows that fold several tasks.
- Last reviewed: 2026-11-27

### GET /api/agent-prs/diff and /discussion for a GitHub agent PR

- Surface: External dependency: GitHub pull request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-github.test.ts` (first case: a PR opened by a real worker run; two and three pages of files, patches and omission reasons, the 300-file cap, description, paginated conversation comments, review and line comments, the repo's own token; also the task title on `GET /api/agent-prs`, and title, state and latest run on `/summary` without a host request) (`bun run --filter @devintern/e2e test`)
- Missing: GitHub App credentials; the 2 MiB total patch budget and the description/comment size limits; the Diff view in the UI (only the HTTP API is driven); the worker-embedded dashboard (the worker is stopped so it does not act on the seeded reviews).
- Last reviewed: 2026-12-28

### GET /api/agent-prs/diff and /discussion: bad queries, unknown PRs, missing credentials, and host errors

- Surface: External dependency: GitHub pull request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-github.test.ts` (second case: 400s, 404s, rebound Host and cross-origin write refusals, host 500/403 and truncated JSON on `/files`, a failing comment list, no token or App, where `/summary` still answers; first case: a rejected token) (`bun run --filter @devintern/e2e test`)
- Missing: A failing GitHub App token request, an unreachable host, the 45 s read deadline and the route's longer idle timeout, and a PR whose repo is no longer registered. Observed (unconfirmed intent): a GET with a foreign `Origin` and a loopback `Host` is answered (200, no CORS header, so a page cannot read it), although it makes the dashboard call the code host with the repo's token.
- Last reviewed: 2026-12-28

### GET /api/agent-prs/diff and /discussion for a GitLab agent MR

- Surface: External dependency: GitLab merge request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-gitlab.test.ts` (an MR opened by a real worker run; paginated diffs and discussions, system and internal notes left out, the repo's own token, `instance` choosing between two hosts, host 500/403, no token) (`bun run --filter @devintern/e2e test`)
- Missing: A self-managed instance under a relative path, custom CA or proxy settings, and the 300-file cap.
- Last reviewed: 2026-12-12

### e2e-dashboard-port-retry-recovers: worker retries a busy dashboard port

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-dashboard-port-retry.test.ts` (first case: a child process holds the port; the worker keeps running, logs the busy warning, still settles an injected task, then after the holder is killed logs `Dashboard came up after retrying on port <port>.` once and answers `/api/health` and `/api/runs` with 200) (`bun run --filter @devintern/e2e test`)
- Missing: A bind failure other than address-in-use (the one-shot warning with no retry).
- Last reviewed: 2026-12-19

### e2e-dashboard-port-holder-named: the busy-port warning names the holder once

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-dashboard-port-retry.test.ts` (second case: on Linux the warning contains `Port <port> is held by <name> (pid <child pid>)` from the real `/proc` lookup, and it appears once across the first retries and after recovery) (`bun run --filter @devintern/e2e test`)
- Missing: The `lsof` fallback on non-Linux platforms (only the holder-name assertion is skipped there, with a logged reason), and a holder that changes between retries.
- Last reviewed: 2026-12-19

### e2e-dashboard-port-retry-stop: stopping the worker cancels a pending dashboard retry

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-dashboard-port-retry.test.ts` (third case: SIGTERM through the fixture's `stop()` while the port is still held exits cleanly; after the holder is released and the next retry window passes, the port is still free and no recovery line was logged) (`bun run --filter @devintern/e2e test`)
- Missing: A stop that lands while a bind attempt is in flight (a timing race, not driven).
- Last reviewed: 2026-12-19

### e2e-dashboard-run-suggestions-stored: suggestions of an automation run are stored and read back

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-run-suggestions.test.ts` (`bun run --filter @devintern/e2e test`). Covers GET /api/runs/:id and /suggestions, `worker runs suggestions --json`, the `delivered` counts in GET /api/runs and `worker runs --json`, and a report trimmed past the block.
- Missing: Observed (unconfirmed intent): an ad-hoc task is not told about suggestions, but a block it prints anyway is stored too; `docs/code/automations.md` describes them for scheduled and manual runs only. Also uncovered: a scheduled (not manual) run, the 10-item cap, invalid JSON.
- Last reviewed: 2026-12-23

### e2e-dashboard-run-suggestions-delegate: POST /api/tasks delegates a task suggestion once

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-run-suggestions.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A retry with the same idempotency key, batch delegation, and delegation through the assistant.
- Last reviewed: 2026-12-23

### e2e-dashboard-run-suggestions-dismiss: dismiss, reopen and state across a worker restart

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-run-suggestions.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: The `read`/`act` access levels on these routes.
- Last reviewed: 2026-12-23

### e2e-dashboard-proposal-task-apply: apply an edited task proposal, discard another

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-proposals.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Two applies at the same moment, a proposal linked to a run suggestion, and the `read`/`act` access levels. Observed (unconfirmed intent): after an edited apply, `worker proposals show` still prints the proposed title and body in `details`, not the edited ones that were queued.
- Last reviewed: 2026-12-26

### e2e-dashboard-proposal-config-apply: apply a config proposal on a running worker, conflict after a hand edit

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-proposals.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A change the worker's reload rejects, and a startup-only change (`restart_required`). `[assistant] auto_apply` has its own rows below.
- Last reviewed: 2026-12-28

### e2e-dashboard-proposal-run-automation: apply a proposed automation run

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-proposals.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: A disabled automation, one removed between propose and Apply, and `worker proposals apply` for this kind.
- Last reviewed: 2026-12-24

### e2e-dashboard-agent-pr-diff-bitbucket: the diff of a Bitbucket agent PR

- Surface: External dependency: Bitbucket Cloud pull request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-bitbucket.test.ts` (first case: a PR opened by a real worker run; two diffstat pages and the raw diff, both behind Bitbucket's 302; modified, added, deleted, renamed and binary files with counts and patches; the repo's own token; a `next` URL on another host is never requested and the files read so far are returned with Bitbucket's total) (`bun run --filter @devintern/e2e test`)
- Missing: Live Bitbucket: a fake cannot detect provider drift, and its redirects are relative where the real ones may be absolute. The 300-file cap, a raw diff over the read limit, a file absent from the raw diff, and quoted (non-ASCII) paths. Observed (unconfirmed intent): when paging stops at a foreign `next` URL, the answer has `moreFiles: false` although `totalFiles` is larger than the list; not asserted.
- Last reviewed: 2026-12-25

### e2e-dashboard-agent-pr-discussion-bitbucket: the description and comments of a Bitbucket agent PR

- Surface: External dependency: Bitbucket Cloud pull request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-bitbucket.test.ts` (second case: the description the worker's run wrote, conversation comments, inline comments on a new and on a removed line, two pages in order, deleted and pending comments left out, a foreign `next` URL never requested) (`bun run --filter @devintern/e2e test`)
- Missing: Live Bitbucket: a fake cannot detect provider drift. The three-page and size limits, and replies (`parent`). Observed (unconfirmed intent): when paging stops at a foreign `next` URL, the answer has `commentsTruncated: false` and no error; not asserted.
- Last reviewed: 2026-12-25

### e2e-dashboard-agent-pr-bitbucket-errors: missing Bitbucket credentials and host errors

- Surface: External dependency: Bitbucket Cloud pull request reads
- Status: `default`
- Evidence: `tests/local/dashboard-agent-pr-diff-bitbucket.test.ts` (third case: 401 and 404 on both endpoints in the dashboard's own words, a failing raw diff, failing comments that keep the description, and no `BITBUCKET_TOKEN`: `available: false` with the reason and no request to the host) (`bun run --filter @devintern/e2e test`)
- Missing: Live Bitbucket: a fake cannot detect provider drift. 403, 429, malformed JSON, an unreachable host, and the 45 s read deadline.
- Last reviewed: 2026-12-25

### e2e-dashboard-proposal-pr-feedback: apply a PR change request on an open agent PR

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-proposal-pr-feedback.test.ts` (`bun run --filter @devintern/e2e test`): the worker opens the PR, the edited request runs once, is pushed as a fast-forward and answered on the PR; the optional comment is posted first with the mention defused and starts nothing; merged, closed, non-agent PRs and `worker proposals apply` are refused.
- Missing: Live GitHub: a fake cannot detect provider drift, and the comment is added to the fake's mention feed by hand. The proposal is made by the page chat's tools served from source over stdio, so the chat, its Unix socket bridge and the card are not driven. A retry reusing an already posted comment, a failed or deferred (usage limit) run, a worker restart before the run, a request with no code change from the first send, a GitHub App or relay setup, and the refusal after the worker has already recorded the closure.
- Last reviewed: 2026-12-26

### e2e-dashboard-proposal-automation-prompt: apply an automation prompt proposal

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-proposal-automation-prompt.test.ts` (`bun run --filter @devintern/e2e test`): the prompt file is replaced and the next Run now sends the new text; a hand edit is a conflict; files outside `prompts/`, directly or through a symlink, are refused and unchanged.
- Missing: A file shared by several automations, a `prompts/` directory that is itself a symlink, an automation repointed between propose and Apply, `worker proposals apply` for this kind, and the chat card. A scheduled (not manual) run after the change. A real agent is not run.
- Last reviewed: 2026-12-26

### e2e-dashboard-assistant-chat-turn: a chat turn over HTTP with a stub harness

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-chat.test.ts` (first case: SSE stream to `[DONE]`, chats API, session resume in the stub's argv, reconnect mid-turn and 204 afterwards, a config proposal made over the turn's MCP bridge and applied) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live Claude Code and Codex: a stub cannot detect CLI stream or resume drift. The AI SDK client reading the stream, a session that can no longer be resumed, `max_concurrent_turns`, page chats (nono or native sandbox only), and browser rendering. `auto_apply` has its own rows below.
- Last reviewed: 2026-12-28

### e2e-dashboard-assistant-stop-and-limit: stop a running turn, then hit a usage limit

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-chat.test.ts` (second case: the harness process exits, the partial answer is kept, the next message resumes, a limit on stderr and one in Claude Code's recorded `stream-json` events show in the status API, the first also in `worker status --json`, a message in the window starts no harness) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live provider limits. A harness that ignores SIGTERM, and dashboard shutdown during a turn.
- Last reviewed: 2026-12-27

### e2e-dashboard-assistant-attachments: a chat attachment reaches the turn and a delegated run

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-chat.test.ts` (third case: the upload's path in the harness prompt, `delegate_task` from the chat gives the run its own readable copy, 11 files are a 400 with no harness) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live agents. The size limits, binary files and pasted images, duplicate names, a proposed (not directly delegated) task that names a file, and browser upload.
- Last reviewed: 2026-12-27

### e2e-dashboard-auto-apply-allowed: an allowlisted change is applied without a click

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-auto-apply.test.ts` (first case: `max_concurrency` proposed in a chat turn is written with the rest of the file unchanged, the stored card says it was applied automatically, `worker proposals show` names an auto-apply actor, the running worker confirms the new value, and Apply by hand afterwards does not write again) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live Claude Code and Codex: a stub cannot detect drift in their stream or tool results. The other allowlisted settings (unit tests only), a conflict or a rejected reload during auto-apply, and browser rendering of the card.
- Last reviewed: 2026-12-28

### e2e-dashboard-auto-apply-held: a change outside the allowlist waits for a person

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-auto-apply.test.ts` (second case: a `[repos.env]` secret, a remote, `auto_merge`, an `[assistant]` setting, and a mix of `max_concurrency` with `max_concurrency_per_repo` each leave the file untouched and the proposal pending; the card names the setting and no value; Apply over HTTP then works for the `[assistant]` one) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live agents, as above. `[dashboard]`, `[notifications]`, paths and `pipeline_file` (unit tests only), more than five held settings, and applying the other held proposals by hand.
- Last reviewed: 2026-12-28

### e2e-dashboard-auto-apply-other-kinds: a proposed task waits for a person

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/dashboard-assistant-auto-apply.test.ts` (third case: two `propose_task` calls queue nothing although a config proposal between them is applied automatically; the one a person applies runs once and the other stays pending) (`bun run --filter @devintern/e2e test`; needs a Unix socket, skips where refused)
- Missing: Live agents, as above. Automation run, automation prompt and PR change request proposals with `auto_apply` on.
- Last reviewed: 2026-12-28

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- ~~Priority 10: Retry through the worker-embedded dashboard. Embedded mode, embedded run-now, the Host/Origin guard, and log redaction are covered by `tests/local/dashboard-embedded.test.ts`; the standalone server, its read API, and a successful ad-hoc retry by `tests/local/dashboard-api.test.ts`.~~ Done: `tests/local/dashboard-embedded-retry.test.ts`.

## Test notes

### Standalone dashboard API

`tests/local/dashboard-api.test.ts` starts the built CLI as `devintern dashboard`
against a real `WorkerFixture` workspace, after the worker has drained one
injected task. The fixture picks a free port on the requested loopback host,
builds the health URL from that same host (bracketing IPv6 literals, so
`--host ::1` polls `http://[::1]:<port>`), and stops the process with SIGTERM in
`finally`; it never waits on a fixed timer and never binds a non-loopback
interface. The worker fixture's temporary HOME, workspace, output and queue
database are the only inputs, so no account, license, tracker, or network is
involved.

The suite asserts the read surface over that real run: health; the `/api/runs`
list with id, status, origin, task key and timestamps plus a bounded `limit`
(and the 400 for an invalid one); run detail with stages, retry eligibility,
harness-log and artifact arrays; the harness-log and artifact list routes; task
activity; empty agent-PR and automation catalogs; worker status; the worker log
tail including the daemon's captured startup banner; the documented 404 for an
unknown run id; stats with at least one succeeded run; and the 405
`{ error: "method not allowed" }` response for a non-GET `/api/runs`.
It also proves the daemon lock is observed as `running`, then stops the worker
and asserts the standalone dashboard reports `stopped` or `unknown` instead of a
phantom live worker. The write-route refusal paths are covered without side
effects: retrying the succeeded run returns 409 "not retriable: this run already
succeeded" before any spawn, a non-integer retry id returns 400, and an unknown
automation id returns 404. A separate case starts the CLI with `--host 0.0.0.0`,
asserts a non-zero exit with the loopback error, no "Dashboard running" line,
and that the chosen port is still free afterwards; another starts the fixture
with `--host ::1` (skipped only when the host cannot bind IPv6 loopback) and
asserts the bracketed health URL answers.

The same file also retries a real failed ad-hoc run. The deterministic agent
exits once before editing (`E2E_FAIL_ONCE_FILE`), so the shared fixture and the
base branch stay at the seeded greeting. After that run is `failed` and eligible
(`kind: "injected"`), two near-concurrent `POST /api/runs/:id/retry` requests
hit the running dashboard. Exactly one returns 202 `{ status: "scheduled",
runId, taskKey }` and writes one `run_retry_audit` row (`action: "scheduled"`,
actor `local-dashboard`); the other returns 409 with the documented in-flight
rejection. The row goes back to `pending`/`running` in `injected_tasks` and
`scheduled_retries` stays empty. The still-running worker drains that row once.
The suite then asserts the durable records: the original run stays `failed`
(attempt 1, nothing pushed), the new run is `succeeded` (attempt 2) on
`feature/<task-key>-attempt-2`, and that branch's only change is
`src/greeting.ts` exporting `Hello, world!`. No account, license, tracker, or
network is involved. Prerequisites are the built CLI and a local bare Git
remote, both created by the fixture:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

Worker-embedded dashboard mode, automation "Run now", the Host/Origin guard,
and log redaction are covered by `tests/local/dashboard-embedded.test.ts`
(below).

### Worker-embedded dashboard, Run now, and the Host/Origin guard

`tests/local/dashboard-embedded.test.ts` runs in the default offline suite. Its
first case starts a `WorkerFixture` with `dashboard: { port }`, which writes
`[workspace].dashboard = true`, `dashboard_port` (a free `127.0.0.1` port), and
a `[dashboard]` table with one `allowed_origins` entry and
`tailscale_autodetect = false`; the isolated environment also sets
`DASHBOARD_TAILSCALE_AUTODETECT=0`, so the host's `tailscale` state never
widens trust. One `[[automations]]` entry uses a January 1st cron, so it never
fires by itself. The case asserts:

- the embedded server answers `/api/health`, `/api/worker` (the daemon's pid,
  `running`), and `/api/automations` (the configured entry, its far-future next
  occurrence, no last run);
- rejected requests: a foreign `Origin`, a rebound `Host:
attacker.example:<port>` (on writes and on a GET), an allowlisted origin with
  a foreign Host, an allowlisted Host with a foreign Origin, and a missing
  Origin all return 403 with the documented error; a loopback Origin with
  `text/plain` returns 415. None of them creates a run, an occurrence file, or
  an agent invocation;
- the allowlisted origin with its own Host reads (200) and reaches the write
  route (404 for an unknown automation id);
- `POST /api/automations/<id>/run` with the loopback Origin returns 202
  `{ status: "triggered" }` and runs the automation once through the pipeline
  with the deterministic agent (held for 4s by `E2E_AGENT_DELAY_MS`). A second
  trigger while it runs returns 409, either the scheduler's "already running"
  or the dashboard's "already has a run in progress" refusal. The run record
  has origin `manual` and the automation id, and appears in
  `/api/runs?automationId=…`, `/api/runs?origin=manual`, and as the
  automation's `lastRun`;
- `GET /api/logs` returns the daemon's banner and its "starting manual run
  (dashboard)" line. A live edit to `workspace.toml` that the worker rejects
  echoes two seeded fake values (a `ghp_`-shaped token and an
  `E2E_API_TOKEN=…` assignment) into the raw daemon output; the dashboard log
  view shows them as `[redacted]`, and neither raw value nor its URL-encoded
  form appears in the response. The worker keeps its previous config.

The second case starts the standalone `devintern dashboard` with
`--allow-origin https://flag.e2e.example`, `DASHBOARD_ALLOWED_ORIGINS=
https://env.e2e.example:8443`, and `--no-tailscale-autodetect` against an
unstarted worker workspace. Writes go to `POST /api/tasks`, so each accepted
write is an `injected_tasks` row and each rejected one is not. Foreign Origin,
rebound Host, an allowlisted origin with a foreign Host or the wrong port, and
another loopback port's Origin are all refused with 403 and leave the queue
empty. Both allowlisted origins (with their own Host) and the loopback Origin
enqueue one row each with actor `local:dashboard`.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or just this file
cd packages/e2e && bun test tests/local/dashboard-embedded.test.ts
```

### Retry through the worker-embedded dashboard

`tests/local/dashboard-embedded-retry.test.ts` runs in the default offline
suite. It starts a `WorkerFixture` with `dashboard: { port }` and one injected
task that the deterministic agent fails once before editing
(`E2E_FAIL_ONCE_FILE`), then drives the retry through the worker's own
dashboard port, with no standalone `devintern dashboard`. It asserts:

- the failed run is eligible (`kind: "injected"`); a retry POST with no Origin,
  a foreign Origin, or a rebound Host returns 403, and `text/plain` returns 415.
  None of them re-queues the row or writes an audit entry;
- two concurrent `POST /api/runs/:id/retry` requests with the loopback Origin:
  one returns 202 `{ status: "scheduled", runId, taskKey }` with no `pid` or
  `command` (nothing was spawned), the other 409 with the documented in-flight
  refusal. There is one `run_retry_audit` row (`scheduled`, actor
  `local-dashboard`) and no `scheduled_retries` row;
- the same daemon completes the re-queued row: attempt 2 `succeeded` on
  `feature/<task-key>-attempt-2` with the greeting edit on the remote, nothing
  pushed for the failed attempt, and the base branch and seed unchanged;
- `GET /api/runs/:id` afterwards reports the success as not retriable ("this
  run already succeeded") and keeps the single audit entry on the failed run.

### Schedule-mode tracker retry through the embedded dashboard

`tests/local/dashboard-schedule-mode-tracker-retry.test.ts` runs in the default
offline suite. It starts a `WorkerFixture` with the embedded dashboard,
`tracker = "jira"` against the offline fake Jira, a `task_query`, 1 s polling,
and `WORKER_RETRY_INTERVAL_SECONDS=1`. The deterministic agent fails the first
run once (`E2E_FAIL_ONCE_FILE`). It asserts:

- the polled run is `failed`; the ticket was moved to In Progress and back to
  To Do, has one failure comment, and three more poll ticks start no run;
- two concurrent retries through the worker's dashboard: one returns 202
  `{ status: "scheduled", runId, taskKey }`, the other 409 (`a retry of <key> is
already scheduled or running`, or the in-progress refusal if the drain
  already started). One audit row (`scheduled`, `local-dashboard`, `queued for
the worker`) and one `scheduled_retries` row;
- the worker's retry queue logs one `re-running <key>`, settles the row
  `done`, and records attempt 2 `succeeded` on `feature/<key>-attempt-2` with
  the greeting edit on the remote;
- three later poll ticks skip the ticket as already actioned. The fake Jira
  saw exactly three transitions (In Progress, To Do, In Progress), one failure
  comment and one implementation comment, and no unexpected request;
- retrying the succeeded run returns 409 "this run already succeeded".

The fake Jira records accepted transitions (`FakeJiraTracker.transitions`)
so the test counts them instead of reading only the final status.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-schedule-mode-tracker-retry.test.ts
```

### Run artifact and harness-log readback, and the redacted workspace view

`tests/local/dashboard-artifacts.test.ts` runs in the default offline suite and
needs only the built CLI (the existing `dist/` skip guard is the only skip).

The first case drains one injected task through a `WorkerFixture` whose
`[defaults].pipeline_file` adds a `verify` step (`implement → commit → verify →
finalize`). The verify prompt carries `E2EVERIFYVERDICT`, which makes the
deterministic agent (`helpers/fake-agent.ts`, `verify` mode) print an approving
JSON verdict. The worker env sets `E2E_AGENT_LEAK_TOKEN` to a fake `ghp_`-shaped
value; the agent echoes it to stdout (the raw harness transcript) and into an
extra verdict field that the product persists in the `verify-feedback.json`
artifact, once bare and once as `E2E_API_TOKEN=<value>`. Product redaction is
pattern-based (token shapes and credential-named keys), not env-based. The
secret is kept out of the verdict summary and items because run stages are
served unredacted. Through the standalone dashboard the case asserts:

- `GET /api/runs/:id/artifacts` lists the `verification` (JSON) and
  `verification-prompt` (text) artifacts for the run;
- `GET /api/runs/:id/artifacts/:artifactId` keeps the verdict's non-secret
  fields and shows the echoed note as `token [redacted] and
E2E_API_TOKEN=[redacted]`; the `/file` download returns the same sanitized
  bytes as an `application/octet-stream` attachment with `nosniff`;
- every `GET /api/runs/:id/harness-logs/:name` body is free of the token, and
  the verify turn's transcript shows the same `[redacted]` placeholders;
- none of these responses contains the raw or URL-encoded token;
- an unknown artifact id (content and `/file`) and an unknown log name return
  404; a non-integer run id returns 400 `run id must be an integer` on the
  artifact and harness-log routes (404 `not found` on `/file`, whose route only
  matches integer ids);
- `devintern worker runs artifacts <id> <artifact-id> --json` and `devintern
worker runs logs <id> <name> --json` print bodies equal to the HTTP ones.

The second case starts the standalone dashboard against a hand-written
`workspace.toml`: one repo with fake credentials in its remote
(`https://e2e-user:<fake>@git.e2e.invalid/...`), an `env_file`, a `[repos.env]`
table with a `ghp_`-shaped value, and a shared workspace `.env`. `GET
/api/workspace` returns `status: "ok"` with the repo structure, the remote
without userinfo, and env files and tables reduced to sorted key names. No env
value (secret or not) appears in the body. The same file is then rewritten as a
TOML syntax error with an unquoted token (`status: "invalid"`, `Failed to
parse ...`, value masked), as a validation error next to a credentialed remote
(`Invalid ...` with the problem list), and removed (`status: "missing"`). Each
response is 200 and never contains any seeded secret. The Host/Origin guard is
covered by `dashboard-embedded.test.ts` and is not repeated here.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or just this file
cd packages/e2e && bun test tests/local/dashboard-artifacts.test.ts
```

### Teams and error-monitor redaction, and configSync against a running worker

`tests/local/dashboard-workspace-sync.test.ts` runs in the default offline
suite and needs only the built CLI (the `dist/` skip guard is the only skip).
Every credential is a random fake per run, checked in raw, URL-encoded, and
base64 form (and base64 `user:password`, as a Basic auth header would carry
it); failure messages name the secret's index, never its value.

The first case starts the standalone `devintern dashboard` against a
hand-written `workspace.toml` (the worker is never started): two `[[teams]]`
(`alpha` with an inline `[teams.env]` token, `beta` with an `env_file`), a repo
with a `[repos.env]` token and an `https://user:<fake>@…` remote, and an
`[[error_monitors]]` Sentry entry whose `base_url` embeds `user:<fake>@` on an
unused loopback port (the standalone dashboard never polls monitors) plus
`[error_monitors.env]` and an `env_file`. `GET /api/workspace` returns
`status: "ok"`, no `configSync` (no running worker), teams and the monitor
with their names, trackers, queries and sorted env key names, the repo remote
and monitor `baseUrl` without userinfo but with scheme, host, port and path,
and no env value or userinfo name anywhere. A TOML syntax error with an
unquoted token in `[teams.env]` then returns 200 `status: "invalid"`,
`Failed to parse …`, with the token masked.

The second case starts a `WorkerFixture` with the embedded dashboard and one
never-due automation, and polls the worker's own `/api/workspace` (100 ms
interval, bounded deadline; no fixed sleeps):

- startup: `configSync: "applied"` with `appliedConfig.appliedAt`;
- appending an automation (hot-reloadable): `applied` again with a newer
  `appliedAt`, and the new automation in the view;
- adding a credentialed `[[error_monitors]]` (startup-only): `rejected` with
  `rejectedReason` "[[error_monitors]] is startup-only; …", the config view
  still `ok` with the monitor's `baseUrl` stripped, and no monitor secret
  anywhere in the body;
- an automation whose `repo` is a token-shaped value: `rejected` with
  `rejectedReason` containing `.repo "…" does not match any [[repos]] name.`
  while the worker's own stderr carries the raw value. The applied file version
  is unchanged and `/api/automations` still lists only the applied entries.
  The dashboard's own `invalid` load masks the value in `problems` too, and
  the secret scan covers the whole body.

The fixture's temporary root (HOME, workspace, queue database, bare remote) is
removed in `finally`, and the daemon is stopped there too.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-workspace-sync.test.ts
```

### Inbox notifications API

Proves: Inbox rows written by real worker runs (CLI child processes) are
grouped, counted, filtered, and changed through the worker-embedded
dashboard's `/api/notifications…` routes as `docs/code/dashboard.md#inbox`
describes.

How: `tests/local/dashboard-inbox.test.ts` runs in the default offline suite
and starts a `WorkerFixture` with `dashboard: { port }` per case. Outcomes come
from the deterministic agent: a task whose body carries `E2E_FAIL_PROMPT_MARKER`
fails on every attempt, one with `E2E_INCOMPLETE_PROMPT_MARKER` escalates, and
`E2E_FAIL_ONCE_FILE` fails only the first invocation. Repeats go through
`POST /api/runs/:id/retry`, which re-queues the same ad-hoc task. Reads and
writes use the typed helpers in `helpers/dashboard.ts` (`listNotifications`,
`notificationUnreadCount`, `notificationMutes`, `notificationWrite`, which
sends `dashboardWriteHeaders`). Every wait is a bounded poll. No
`[notifications.*]` delivery channel is configured.

- First case: task A fails (`retries_exhausted`, high, unread 1/1), is marked
  read, then fails again on retry and folds into the same row (`count` 2,
  unread again). Task B escalates and task C fails, giving three rows for the
  `kind`, `severity`, `unresolved`, and `limit`/`offset` checks. An unguarded
  and a cross-origin write return 403. Resolve, read-all, mute (with a third
  failing retry of A that stays hidden), and unmute are then checked against
  the list, mutes, and unread-count responses.
- Second case: task D fails once, task E keeps failing; D's retry succeeds and
  D's row is resolved by the run rules alone, while E's stays open.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-inbox.test.ts
```

Prerequisites: the built CLI only (the `dist/` skip guard is the only skip).
The file takes about 10 s.

### Agent PR diff and discussion

Proves: the dashboard reads a registered PR/MR from its code host with the
credentials of that repository, and answers failures without credentials or
upstream text.

How: all three files let a real worker run open the PR (GitHub:
`GitHubOfflineWorker`; GitLab: `startForgeRemote`; Bitbucket: `FakeBitbucket`
behind a fetch preload), so the `agent_prs` row is the product's own. The
worker is then stopped and the built CLI's standalone `devintern dashboard`
reads over the same database. Stopping it first matters: its pollers would
treat the seeded reviews and notes as feedback to address.
`providers/fake-github-pr-diff.ts`, `providers/fake-gitlab-mr-reads.ts` and
`providers/fake-bitbucket-pr-reads.ts` serve the diff and discussion once a
test sets them. For the token check, the fake is switched to a new random token
that only the repo's `[repos.env]` holds, while the process keeps the old one.
The one hand-inserted row is the second GitLab host used for `instance`. Each
test ends by scanning response bodies, dashboard and worker output, and the
fixture's files for the tokens.

The Bitbucket file has one case per row, each with its own worker run. Its fake
returns `next` URLs on the real `https://api.bitbucket.org` origin, which the
preload sends back to the fake. The foreign `next` host starts with that same
name (`api.bitbucket.org.e2e-foreign.invalid`), and a refusing recording proxy
takes every request that is not for the fake, so a followed URL would show there.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-agent-pr-diff
```

Prerequisites: the built CLI only (the `dist/` skip guard is the only skip).
The three files take about 20 s.

### Worker dashboard port retry

Proves: a worker whose dashboard port is already taken keeps running, retries
in the background, names the holder once, recovers when the port frees, and
cancels the retry on stop.

How: `tests/local/worker-dashboard-port-retry.test.ts` spawns a small `bun`
child that binds a free loopback port (own PID, process name `bun`), then
starts a `WorkerFixture` with `dashboard: { port }`. Waits use the fixture's
`waitForOutput`/`waitFor`; the only fixed sleeps are for the two negative
checks (no repeated warning across the first retries, no late bind after stop).
The first case also runs an injected task to completion while the port is
held. Cleanup hooks kill every blocker and stop and dispose every worker even
after a failed assertion.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/worker-dashboard-port-retry.test.ts
```

Prerequisites: the built CLI only. The holder-name assertion runs on Linux
(`/proc` lookup); on other platforms it is skipped with a logged reason while
the recovery assertions still run. The file takes about 30 s.

### Automation run suggestions

`tests/local/dashboard-run-suggestions.test.ts` runs in the default offline
suite. Setup is in `helpers/run-suggestions.ts`: a `WorkerFixture` with two
repositories, the embedded dashboard, and one manual-only automation started
with **Run now**. `E2E_AGENT_REPORT_APPEND_FILE` makes the deterministic agent
print a summary block over 10,000 characters and then a suggestions block; the
file is removed before any later run.

- Stored: the API, run detail and `worker runs suggestions --json` return the
  four valid items in order. The item with an unknown kind is dropped (ids keep
  their block index), and an unregistered repository becomes the run's
  repository. The stored report is cut before the block and holds no marker. An
  ad-hoc task's prompt carries no suggestions instructions.
- Delegate: a `note` or `config` returns 400 and an unknown id 404, queuing
  nothing. A `task` returns 201, is marked `delegated` with the task key, and is
  run by the worker. A second delegation returns 409. Both runs' `lineage` link
  them.
- Dismiss: a dismissed item cannot be delegated until reopened; a delegated one
  cannot be dismissed or reopened. After a worker restart the API and CLI
  report the same states.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-run-suggestions.test.ts
```

Prerequisites: the built CLI and local bare Git remotes only. The file takes
about 6 s.

### Assistant proposals: apply and discard

Proves: a person's decision on a stored proposal takes effect once on a running
worker, and a refused one changes nothing.

How: `helpers/dashboard-proposals.ts` starts a `WorkerFixture` with its embedded
dashboard and a `devintern mcp` client on the same workspace. Proposals are made
with the MCP `propose_*` tools and decided over
`POST /api/assistant/proposals/:id/apply|discard`. No assistant chat starts. The
workspace has one automation that is never due, because a worker with no
configured work refuses to start.

- Task: nothing is queued before Apply, and a `title` without a `body` is a 400
  that leaves the proposal pending. Applying with edits queues one task, and
  the prompt markers show that the agent got only the edited brief. Repeats
  return the first answer. A discarded proposal answers `discarded` again, and
  applying it is a 409.
- Config: `max_concurrency` 1 to 2 is written, and the worker confirms it (the
  reload record in the answer, `configSync` with a newer `appliedAt`, the reload
  log). After a hand edit a second proposal is a 409 `conflict`: the file keeps
  the edit and the worker still runs a task. A fake `[repos.env]` secret, raw or
  URL-encoded, is in no MCP message, HTTP response or CLI output.
- Automation run: Apply starts one manual run, and repeats start no other. While
  `E2E_AGENT_GATE` holds that run open, a second proposal is a 422 with the
  reason and stays pending. It applies once the run has settled.

The fixed 2.5 s pauses only prove that nothing more starts.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-proposals.test.ts
```

Prerequisites: the built CLI only (the `dist/` skip guard is the only skip).
The file takes about 11 s.

### Assistant proposals: PR change requests

Proves: **Send to DevIntern** acts once on DevIntern's own open PR, and posts
only what the person chose.

How: `ProposalWorker` with `wireGitHubWorker` and
`FakeGitHubWorkerPulls`; one ad-hoc task makes the worker open PR #7.
`propose_pr_feedback` is not a `devintern mcp` tool, only a page chat one, so
`helpers/page-mcp-server.ts` feeds stdio into the product's MCP bridge from
source. Apply goes through the built worker's dashboard. `E2E_AGENT_GATE`
holds the follow-up run to show what is posted before it finishes, and
`E2E_AGENT_PROMPT_FILE` shows the agent got the edited text.

- First case: a 1s poll interval. After both sends, several mention sweep ticks
  start no run; a real mention afterwards does, so the sweep was live.
- Second case: a 3600s poll interval, so the worker does not record the closure
  before Apply reads the PR. The same proposal is sent once the PR is open
  again.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-proposal-pr-feedback.test.ts
```

Prerequisites: the built CLI and local bare Git remotes only (the `dist/` skip
guard is the only skip). The file takes about 15 s.

### Assistant proposals: automation prompts

Proves: Apply writes only an automation's prompt file under `prompts/`, and
only when it is still what the proposal was made against.

How: `ProposalWorker` with three never-due automations: a file in `prompts/`,
one outside it, and one reaching outside through a symlink. Proposals use
`devintern mcp`; Apply and Run now use the dashboard API, and
`E2E_AGENT_PROMPT_FILE` records the run's prompt. The last step swaps the
proposed file for a symlink to an outside file with matching text, so only the
location check can refuse it.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-proposal-automation-prompt.test.ts
```

Prerequisites: the built CLI only (the `dist/` skip guard is the only skip).
The file takes about 2 s.

### Assistant chat turns

Proves: a chat message over HTTP runs the harness once and streams a reply that
is stored; the next message resumes the session; a client can reconnect; stop,
usage limits and attachments behave as `docs/code/dashboard-assistant.md` says.

How: `helpers/assistant-chat.ts` starts a `WorkerFixture` with its embedded
dashboard and `[assistant] allow_unsandboxed = true`, with
`helpers/fake-chat-agent.ts` as `claude`. The stub prints stream-json lines,
calls the turn's real `devintern mcp` tools, and hands task runs to
`fake-agent.ts`. A gate file holds a turn open. Each case scans responses, CLI
and worker output and the stub's prompts for a random `[repos.env]` secret, and
requires that a refusing recording proxy saw only the test's control request.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/dashboard-assistant-chat.test.ts
```

Prerequisites: the built CLI, a local bare Git remote, and Unix sockets for the
MCP bridge. Where the environment refuses them the three cases skip (in CI that
is an error). A skip is not a pass.

### Assistant auto-apply

Proves: with `[assistant] auto_apply = true`, only a change made up entirely of
allowlisted settings is written without a person; every other proposal waits.

How: `AssistantChatFixture` with `assistantToml: "auto_apply = true"`. The stub
proposes through the turn's real `devintern mcp` tools (`proposeConfig`,
`proposeTask`).

- Allowed: after the automatic write the test puts the original text back, so a
  second write would pass the conflict check and be seen.
- Held: five proposals against one unchanged file, compared by content and
  modification time. The new and the existing `[repos.env]` secret are random
  and must not appear in the reply, the stored chat, the CLI or the worker's
  output. Applying one by hand is the positive control.
- Other kinds: the automatically applied config is the positive control that
  auto-apply is on. The person's task is proposed last and runs to the end,
  so the earlier one would have been queued by then.

Run:

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test --timeout 30000 tests/local/dashboard-assistant-auto-apply.test.ts
```

Prerequisites: as for the assistant chat turns above, including Unix sockets;
where they are refused the three cases skip, and a skip is not a pass.
