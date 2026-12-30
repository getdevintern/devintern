# Auth, licensing, and observability e2e coverage

Scope: Supabase `login`/`logout`/`whoami`, the automation license gate, Sentry and Datadog error monitors, anonymous telemetry and update checks, and worker notification delivery (Slack, generic webhook).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Supabase login/logout/whoami and session refresh

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `tests/local/services-license-gate.test.ts` (`bun run --filter @devintern/e2e test`). Offline only: with Supabase refused by a recording proxy, an expired (refresh-retry) or unexpired (`getUser`) fake session resolves to signed out, prints no token, and the CLI exits normally; `logout` still removes the local session file.
- Missing: A successful refresh and signed-in `whoami` are covered offline (see the session refresh row at the end of this section): `helpers/supabase-redirect-preload.cjs` sends the hardcoded Supabase origin to `providers/fake-supabase-auth.ts`. `login` is covered offline through the devintern.com hand-off (see the two `login` rows at the end of this section); the real browser, a real identity provider, and a real Supabase project are not. Finding: with Supabase unreachable, supabase-js logs each failed fetch with `console.error(e)` (`@supabase/auth-js/dist/main/lib/fetch.js`), so stderr shows raw `ERR_PROXY_TUNNEL` error dumps with bundle source snippets (no tokens); and an expired session waits about 25 s on refresh retries before giving up (the suite collapses those backoff sleeps with `helpers/fast-auth-backoff-preload.cjs`; every attempt still runs).
- Last reviewed: 2026-12-25

### Automation license gate, Worker Pilot trial, offline/expired behavior

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `tests/local/services-license-gate.test.ts` (`bun run --filter @devintern/e2e test`). With `DEVINTERN_SKIP_LICENSE_CHECK` removed and all egress refused: an automated (`CI=1`) task run with no key and no session exits `77` (`AUTOMATION_ACCESS_EXIT_CODE`) with `LICENSE_KEY` guidance (and the Worker Pilot `devintern login` hint under `DEVINTERN_WORKER_TRIAL=1`) and no egress; a fake `LICENSE_KEY` with Polar and devintern.com unreachable fails closed (only `api.polar.sh` and the `devintern.com` fallback contacted, key never printed); an unrefreshable session with Supabase unreachable is denied as signed out; `devintern worker` exits `78` before draining a queued task. In every denial the agent never runs and no branch reaches the local bare remote. Without `CI`, a Bun preload (`helpers/fake-cgroup-preload.cjs`) pins the CLI's `/proc/self/cgroup` so both boundaries run on every Linux host: a terminal `.scope` skips the license check and pushes the head branch, while a systemd `.service` still counts as automated and exits `77`. `tests/local/services-license-key.test.ts` (same command; gap `e2e-services-license-key-validation-grace`) covers `LICENSE_KEY` verdicts for automated task runs against a loopback fake of Polar and devintern.com. A granted Solo or Team/Business benefit id runs the agent, pushes the head branch to the bare remote, writes `license-cache.json` (`devintern/code`, `automation: true`, the matching `entitlementSource`), and does not ask devintern.com. A revoked or nonexistent (404) key exits `77` with `LICENSE_KEY is invalid or revoked.`, and a benefit id outside the product's table exits `77` with `License key is valid but does not match this product.`; both remove a fresh cache, run no agent, and create no branch. When Polar answers 503 or 403 or refuses the connection, a devintern.com grant opens the gate (asked after Polar), and a devintern.com denial is final even with a fresh cache. Grace: after a real granted run writes the cache, with both services answering 500 or refusing connections, a task runs with the recorded time moved to 71 hours ago, stderr says `Using cached entitlement from <date>`, and the cache is left unchanged; at 73 hours the next task exits `77` with `License validation failed:`. The key, raw or URL-encoded, is in no output and no file under the fixture root.
- Missing: The signed-in entitlement check, its grace, and an active or expired Worker Pilot at `devintern worker` start are covered in the signed-in rows at the end of this section. An `available` Pilot's activation and losing access mid-run are covered in the last rows of this section. Still not driven: `worker init`'s license step. `LICENSE_KEY` is driven through one-shot task runs and through `devintern worker` (see the last rows of this section), but not through the worker's dashboard. The Polar and devintern.com response shapes come from a fake, so real API drift shows up only in the golden-path job, and only for the granted path. Observed (unconfirmed intent), from reading `readCachedEntitlement` and not asserted: the cache records no key identity, so during an outage a cache written for one key (or a signed-in entitlement) also admits a different `LICENSE_KEY`.
- Last reviewed: 2026-12-12

### Sentry error-monitor polling and auto-fix

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/worker-sentry-monitor.test.ts` (single-issue happy path, success comment, dedupe) and `tests/local/worker-sentry-selection.test.ts` (`bun run --filter @devintern/e2e test`). With five fake unresolved issues, `min_occurrences = 5`, `max_per_tick = 2`, and `query = "environment:production"`: the below-threshold issue is never actioned, an issue at exactly the threshold is, the first poll starts two runs and the third eligible issue waits for a later poll, an issue whose count is raised past the threshold mid-test gets one run on a later poll, and every eligible issue gets exactly one run and one success comment across repeated polls. Every issue-list request carries `is:unresolved environment:production`; the threshold is applied client-side, not in the query.
- Missing: Live Sentry project; issue status resolution after deployment.
- Last reviewed: 2026-11-19

### Anonymous telemetry opt-out and update check

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/cli-privacy-egress.test.ts` (`bun run --filter @devintern/e2e test`). Through a refusing recording proxy, `devintern doctor` makes zero requests with `DEVINTERN_TELEMETRY_DISABLED=1` or `analytics.enabled: false` (after a one-time `analytics_opt_out`), while enabled telemetry reaches the baked PostHog host; the update check contacts `registry.npmjs.org` from a Bun global install and is silenced by `DEVINTERN_NO_UPDATE=1` and `--no-update`.
- Missing: Only `devintern doctor` is probed (not task runs or the worker); events are never actually delivered, since the proxy refuses every tunnel.
- Last reviewed: 2026-11-18

### `login`, `logout`, `whoami`

- Surface: `devintern` command surface
- Status: `partial`
- Evidence: `tests/local/services-license-gate.test.ts` (`bun run --filter @devintern/e2e test`). With no session, `whoami` prints "Not signed in. Run `devintern login`." and `logout` prints `✅ Signed out`, both exit `0` with no egress; with an unverifiable session and Supabase unreachable, `whoami` reports signed out without tokens and `logout` removes the session file. `login github --no-wait` and `--complete`, signed-in `whoami`, and `logout` of a live session are covered by `tests/local/services-login-hand-off.test.ts` (see the two `login` rows at the end of this section).
- Missing: The real browser, a real identity provider, and the live devintern.com pages and pickup endpoint; the interactive `login` that waits in one process, and `login email`.
- Last reviewed: 2026-12-25

### Sentry error monitors

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-monitor.test.ts` and `tests/local/worker-sentry-selection.test.ts`: `min_occurrences`, `max_per_tick`, and `query` from `[[error_monitors]]` all reach the poll (see the polling row above).
- Missing: Live Sentry project.
- Last reviewed: 2026-11-19

### Sentry: failed remediation comment and comment_on_action = false

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-selection.test.ts`. A run that fails (the fake agent exits `18` before editing) is recorded `failed` and posts exactly the `SENTRY_ACTION_FAILED_COMMENT` text, never the success text; the issue stays claimed, so later polls neither retry nor comment again. With `comment_on_action = false`, a successful run is still recorded and no comment request reaches the fake. `tests/local/worker-sentry-comment-rejected.test.ts` (`bun run --filter @devintern/e2e test`): when the fake rejects the comment with 403 or 401 after a successful fix, or with 503, the worker stays up, the run stays recorded `succeeded`, the worker logs one `could not comment on <id>` warning (with the "Issue & Event write access" hint for 401/403), and later polls start no second run. Comment attempts stay bounded (at most 3 per issue) and at most one comment is posted after Sentry recovers. The token is absent from the worker log, run records, raw state database, and dashboard `/api/runs`, `/api/runs/:id` (plus harness logs and artifacts), `/api/logs`, `/api/sources`, and `/api/workspace`.
- Missing: Only a live project would prove the real comment endpoint accepts the body and returns these statuses. Observed (unconfirmed intent): a 5xx comment is sent once and never retried, unlike issue-list reads, which retry 5xx twice. After Sentry recovers, the dropped comment is never re-sent, because the issue stays claimed. The test asserts only the bound and "at most one comment", not that the comment is lost.
- Last reviewed: 2026-11-20

### Notification delivery: Slack and signed webhook channels from the worker

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-delivery.test.ts` (`bun run --filter @devintern/e2e test`). A real worker with `[notifications.slack]` and `[notifications.webhook]` (`url_env`, `secret_env`) reads both endpoint URLs and the signing secret only from the workspace `.env` and posts to a loopback receiver. A failed ad-hoc task (fake agent exits non-zero) raises one high-severity `retries_exhausted` notification. The webhook gets exactly one JSON `POST` with the documented payload (`source: "devintern"`, `version: 1`, `type: "notification"`, `event: "created"`, the notification's `kind`, `severity`, `repo`, `title`, `groupKey`, and `dashboardUrl` = `<dashboard_url>/#/runs/<id>`) and `X-DevIntern-Signature: sha256=<HMAC-SHA256 of the raw body>`. Slack gets one JSON `POST` with the title, repo, and an "Open in dashboard" link under `dashboard_url`. A later tick does not resend. Re-running the same task (`worker add --resume`) folds into the same group (count 2), and within the default 60-minute `rate_limit_minutes` nothing more is sent on either channel. A new group still reaches Slack while the webhook answers HTTP 500: the webhook is tried 3 times (one try plus two retries) and given up, the Slack send is not delayed by those retries, the worker logs `webhook delivery of notification #<id> failed: webhook answered HTTP 500`, and the run outcome is unchanged. Neither body nor the worker log contains the dummy Slack token path, the signing secret, their URL-encoded forms, or the receiver URL.
- Missing: The desktop channel (`notify-send`/`osascript` on a real notification daemon) and an inline webhook `url`. Filters, `digest_time` digests, the rate-limit release of a held repeat, resolve messages, and `worker doctor --test-notifications` have their own rows below. `retries_exhausted`, `work_spawned`, and `source_unhealthy` (see the Sentry source health rows below) are driven end to end; `escalated`, `internal_error`, and `automation_broke` have their own rows at the end of this section. No real Slack workspace is contacted, so Slack's acceptance of the body and its HTTP semantics are not proven.
- Last reviewed: 2026-12-01

### Notification test messages: `devintern worker doctor --test-notifications`

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-doctor.test.ts` (`bun run --filter @devintern/e2e test`). With `[notifications.slack]` and a signed `[notifications.webhook]` reading their endpoints and secret only from the workspace `.env`: plain `worker doctor` lists both channels (`✅ Notification delivery — slack, webhook; links open <dashboard_url> (send a test with --test-notifications)`) and sends nothing. `--test-notifications` sends exactly one message per channel and exits `0` with `test message sent` under each channel line. The webhook body has `event: "test"`, `source: "devintern"`, `version: 1`, `type: "notification"` and `dashboardUrl` = `<dashboard_url>/#/inbox`, with `X-DevIntern-Signature: sha256=<HMAC-SHA256 of the raw body>` from the `secret_env` secret; Slack gets one unsigned JSON `POST` with an "Open in dashboard" link to `<dashboard_url>/#/inbox`. With the webhook answering HTTP 500, doctor exits `1` with `❌ Notification delivery — slack, webhook: 1 test message(s) failed`, `test failed: webhook answered HTTP 500` under the webhook line, the endpoint hint, and `Setup: not_ready — 1 check failed (Notification delivery).`; the webhook is tried 3 times (each signed) while Slack still gets its message. A refusing recording proxy sees no request, doctor creates no state database, and no output or body contains the dummy token, secret, or receiver URL.
- Missing: The desktop channel's test message, `--offline` skipping network channels, and a real Slack workspace.
- Last reviewed: 2026-11-28

### Notification filters: `kinds`, `exclude_kinds`, `min_severity`

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-filters.test.ts` (`bun run --filter @devintern/e2e test`). A real worker raises a high-severity `retries_exhausted` (failed ad-hoc task) and a normal-severity `work_spawned` (the fake agent delegates a follow-up with `worker add`, linked through `DEVINTERN_RUN_ID`). Slack sets `exclude_kinds = ["retries_exhausted"]` and keeps the default `min_severity = "high"`; the webhook sets `min_severity = "normal"` and no kind filter. The webhook receives both (one signed `event: "created"` message each, with the right `kind`, `severity`, and run link); Slack receives neither, and both of its delivery records are `skipped` (the first by kind, the second by severity). A later tick sends nothing more. An unknown kind in `kinds` or `exclude_kinds` fails `worker doctor` (exit `1`) with `❌ Workspace config — [notifications.<channel>].<key> has unknown kind "<name>"; known kinds: …` per entry. `tests/local/worker-notification-kinds.test.ts` (same command) covers the include-list and the combined filter with the same two notifications. Include-list: Slack with `kinds = ["work_spawned"]` and `min_severity = "normal"` gets exactly one message (the `work_spawned` title) and records `retries_exhausted` as `skipped`; the webhook with `kinds = ["retries_exhausted"]` (default severity) gets exactly one signed `event: "created"` message for `retries_exhausted` and records `work_spawned` as `skipped`. Combined: config load accepts `kinds` and `exclude_kinds` on one channel, and the exclusion wins (`kindAllowed` in `delivery/policy.ts` checks the include-list, then the exclude-list). With both kinds listed and `min_severity = "normal"`, Slack excluding `work_spawned` gets only `retries_exhausted`, and the webhook excluding `retries_exhausted` gets only a signed `work_spawned` message.
- Missing: Nothing known for immediate delivery. `pr_auto_merged` through these filters is covered in the `pr_auto_merged` row below, and kind filters together with `digest_time` in the digest row below.
- Last reviewed: 2026-12-22

### Notification resolve messages: `notify_resolved`

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-resolved.test.ts` (`bun run --filter @devintern/e2e test`). With `notify_resolved = true` on the webhook only, a one-shot failure (`E2E_FAIL_ONCE_FILE`) raises `retries_exhausted`, delivered as `event: "created"` to both channels. `worker add --resume` of the same task then succeeds, the run rules resolve the row, and the webhook gets exactly one signed `event: "resolved"` message for that notification (same `id`, `groupKey`, `title`, run link, and `resolvedAt` equal to the stored `resolved_at`). Slack gets no resolve message; the delivery records show `resolved_sent` 1 for the webhook and 0 for Slack; a later tick does not resend.
- Missing: Slack's `Resolved: <title>` rendering (not driven), a resolve send that fails and is retried on a later tick, and a resolve of a notification the channel never delivered.
- Last reviewed: 2026-11-28

### Notification `pr_opened` delivery after a real MR opens

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-kinds.test.ts` (`bun run --filter @devintern/e2e test`). Ad-hoc `worker add` tasks open real MRs on the offline GitLab forge (`helpers/tracker-forge-pr.ts`), the agent PR registry records them, and both channels (`kinds = ["pr_opened"]`, `min_severity = "normal"`) get one message: the signed webhook carries `kind: "pr_opened"`, `severity: "normal"`, `repo: "fixture/repo"`, the `pr_opened:fixture/repo:<day>` group key, and the MR URL in `notification.links`; Slack names `Opened fixture/repo#1` and the repo. A second MR the same day joins the same row (`count` 2, title `Opened 2 PRs in fixture/repo today`) and the default 60-minute group rate limit holds it, so no second message is sent on later ticks (`delivered_count` stays 1). Observed (unconfirmed intent): the Slack text has no MR link, only the dashboard link; the MR URL reaches Slack users only through the dashboard.
- Missing: the held count-2 `pr_opened` update going out once the window ends is not asserted here (the release itself is proven for `retries_exhausted` in the rate-limit row below); a reopened PR re-emitting `pr_opened`. `pr_auto_merged` has its own row below.
- Last reviewed: 2026-12-22

### Notification daily digest: `digest_time` (gap `e2e-services-notification-digest`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-timing.test.ts` (`bun run --filter @devintern/e2e test`). A real worker with `[notifications] timezone` set to a fixed-offset `Etc/GMT±N` zone near local noon (chosen from the current UTC hour, so the machine's TZ does not matter) and `digest_time` on both channels set to the first whole local minute at least 80 s ahead. The webhook sets `exclude_kinds = ["pr_opened"]`; Slack sets `kinds = ["pr_opened"]`. After the first delivery tick (which opens each channel's digest window, `last_digest_day` empty), a failed task raises `retries_exhausted` (high), a delegated follow-up raises `work_spawned` (normal), and MRs on the offline GitLab forge raise `pr_opened` (normal). Before `digest_time`: the webhook sends `retries_exhausted` immediately (one signed `event: "created"` message) and records `work_spawned` as `digest` and `pr_opened` as `skipped`; Slack sends nothing and records `pr_opened` as `digest`, the other two as `skipped`. At or after `digest_time` each channel gets exactly one digest: the webhook a signed JSON `type: "digest"` body (`source: "devintern"`, `version: 1`, `total: 1`, `countsByKind` `[{work_spawned: 1}]`, the item's run link, the inbox link, and a `since`..`until` window from the first tick to the digest time) with no `pr_opened` or `retries_exhausted`; Slack a `*DevIntern daily digest: 1 item*` text with `pr opened: 1`, the current `pr_opened` title and repo, and an "Open the inbox" link, without `work_spawned`. Three later ticks send no second digest, and both channels record today's local day in `last_digest_day`. No credential, forge token, or receiver URL appears in a body or the worker log, and nothing reaches the refusing proxy.
- Missing: The next-day digest and a first tick after `digest_time` (digest deferred to tomorrow) need a clock override and are not driven; the desktop channel's digest; review-hold `escalated` items routed to the digest. A digest over five items, a failed digest send, and `weekly_recap` have their own rows at the end of this section. No real Slack workspace renders the digest.
- Last reviewed: 2026-12-27

### Notification rate limit: release of a held repeat (gap `e2e-services-notification-rate-limit-release`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-timing.test.ts` (`bun run --filter @devintern/e2e test`). With `rate_limit_minutes = 1` on Slack and the signed webhook, a failed task sends one `retries_exhausted` message per channel (`event: "created"`, count 1). Two `worker add --resume` repeats of the same task fold into the same group (count 3) inside the 60 s window; a tick after the last repeat sends nothing and both delivery records stay `sent` with `delivered_count` 1. Once the window ends each channel gets exactly one follow-up, at least 60 s after its first message: the webhook a signed `event: "resurfaced"` message with the same `id` and `groupKey` and `count: 3`, Slack a message whose headline carries `(×3)`. Later ticks send nothing more, and both records end with `delivered_count` 3.
- Missing: Windows longer than a minute (the default 60) are only covered by the hold, not the release; a release whose send fails.
- Last reviewed: 2026-12-01

### Sentry source health: rejected token is auth-failed, raises one source_unhealthy notification, and resolves on recovery

- Surface: External dependency: Sentry error monitors
- Status: `default`
- Evidence: `tests/local/worker-sentry-source-health.test.ts` (`bun run --filter @devintern/e2e test`). With `poll_interval = 1`, the fake Sentry starts answering issue-list reads with 401 (and, in a second case with the same assertions, 403, a token without the needed scopes) even though the token is right. At the same moment the seeded issue crosses `min_occurrences`. `GET /api/sources` and the `sources` array on `GET /api/worker` show `status: "auth-failed"`, a nonzero `consecutiveFailures`, the kept `lastSuccessAt`, and `message` `Sentry rejected the auth token (HTTP 401)` (`HTTP 403` in the 403 case). No run starts. `GET /api/notifications?kind=source_unhealthy` holds exactly one unresolved row: severity `high`, group `source_unhealthy:sentry:<id>`, subject `source:sentry:<id>`, title `sentry source <id>: authentication failed`. The signed webhook gets exactly one `event: "created"` message for it (HMAC verified, `dashboardUrl` = `<dashboard_url>/#/inbox`). Three more rejected polls (one request each, since auth is not retried within a poll) and a later delivery tick add no second row, no count bump, and no second delivery. When the fake accepts the token again, the source returns to `ok` with zeroed counters, the row resolves, and with `notify_resolved = true` the webhook gets exactly one signed `event: "resolved"` message whose `resolvedAt` matches. The issue that became eligible during the outage then runs exactly once, so reads resumed where they stopped. The worker logs `source is readable again (was auth-failed)`.
- Missing: The dashboard header's "N sources need attention" text is not rendered; only the API it reads is asserted. Slack is not configured in this test.
- Last reviewed: 2026-12-19

### Sentry source health: unreadable reads notify only at the third in a row, once per transition

- Surface: External dependency: Sentry error monitors
- Status: `default`
- Evidence: `tests/local/worker-sentry-source-health.test.ts` (`bun run --filter @devintern/e2e test`). The fake answers issue-list reads with 503. Each poll sends 3 requests (one try plus the client's two 5xx retries) before it records one `unreadable` read; the test counts polls through the persisted `source_status.unreadable_streak`, not requests. After the first and second unreadable polls, `/api/sources` shows `status: "unreadable"` with `Sentry API error (HTTP 503)`, and there is no `source_unhealthy` notification. At the third poll in a row there is exactly one: severity `high`, title `sentry source <id>: cannot be read`, with the redacted error as the body. The webhook gets one signed `event: "created"` message. Polls four and five and a later tick add nothing. Recovery resets the streak to 0, resolves the row, and sends one signed `event: "resolved"` message.
- Missing: Network errors and timeouts (also `unreadable`) and an unreadable JSON body are not driven; only 503 is. A streak broken by a rate-limited read is unit-tested only.
- Last reviewed: 2026-12-02

### Sentry source health: 429 Retry-After is rate-limited, never notifies, and the wait survives a restart

- Surface: External dependency: Sentry error monitors
- Status: `default`
- Evidence: `tests/local/worker-sentry-source-health.test.ts` (`bun run --filter @devintern/e2e test`). The fake answers one issue-list read with 429 and `Retry-After: 20`, then answers normally again, so only the honored window keeps the worker from reading. `/api/sources` shows `status: "rate-limited"`, `retryAfterAt` exactly `checkedAt` + 20 s (within 2 s of the fake's answer), and the persisted `retry_after_at` equals it. The 429 is not retried within the poll, and the worker logs `rate-limited; skipping reads until …`. The worker is stopped and started again inside the window. The new process logs the skip again and sends no issue-list request before the persisted `retry_after_at`. The first read after the window gets 200 and the source returns to `ok` with no `retryAfterAt`. No `source_unhealthy` notification exists, and the webhook receives nothing. A `Retry-After` of ten days is clamped: the worker logs `clamping the retry window to 3600s` (`max(10 × poll_interval, 1 hour)`), and `retryAfterAt − checkedAt` is exactly one hour.
- Missing: The HTTP-date form of `Retry-After` and a 429 without `Retry-After` (retried on the next tick) are not driven. A persisted window beyond the cap from an older build is unit-tested only.
- Last reviewed: 2026-12-02

### Signed-in worker entitlement and Worker Pilot verdicts (gap `e2e-services-signed-in-worker-entitlement`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-signed-in-entitlement.test.ts` (`bun run --filter @devintern/e2e test`). A real `devintern worker` with a stored session, no `LICENSE_KEY`, and a queued ad-hoc task asks `GET /api/license/check?productKey=devintern/code&server=1&trial=1` with the session's access token. A `team-automation` entitlement logs `✅ Entitlement confirmed via DevIntern Team.`, runs the agent, pushes the branch, and writes `license-cache.json` (`source: "entitlement"`, `entitlementSource: "team-automation"`); the task subprocess checks once more without `trial=1`. An `active` Pilot with a future `endsAt` does the same, logs `⏳ Free Worker Pilot active until <endsAt>.`, removes any cache, and the subprocess also asks with `trial=1`. An `active` Pilot with a past `endsAt`, `entitled: false` with `Worker Pilot has ended`, another refusal reason, and a 401 each stop the daemon with exit `1` and their own message (the 401 says the session was rejected and to run `devintern worker login`), after exactly one check request, with no agent run, no new branch, the task still `pending`, and the cache removed. The 401 also triggers one refresh attempt. No token, raw or URL-encoded, is in the output or any fixture file except the session file.
- Missing: Real devintern.com response shapes (the fake defines them). An `available` Pilot, a 401 whose refresh succeeds, and mid-run expiry have their own rows below. These signed-in denials exit `1`, not the `78` of a signed-out worker, because they are marked retryable (`noLicenseResult`). Observed (unconfirmed intent): the past-`endsAt` message (`The license server returned an invalid or expired Worker Pilot response.`) names no next step and no docs link, unlike the other denials.
- Last reviewed: 2026-12-12

### Signed-in entitlement offline grace (gap `e2e-services-signed-in-entitlement-grace`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-signed-in-entitlement.test.ts` (`bun run --filter @devintern/e2e test`). After a real entitled start writes the cache, with `/api/license/check` answering 500 or refusing connections: with `checkedAt` moved to 71 hours ago the worker starts, logs `Using cached entitlement from <date>`, runs a new task, pushes its branch, and leaves the cache unchanged; at 73 hours it exits `1` with `License entitlement check failed: …`, runs no agent, and pushes nothing. Against the 500, each check sends exactly 3 requests.
- Missing: Timeouts and other 5xx or 429 statuses; the window running out while the daemon is already up.
- Last reviewed: 2026-12-10

### Supabase session refresh and signed-in whoami (gap `e2e-services-session-refresh`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-signed-in-entitlement.test.ts` (`bun run --filter @devintern/e2e test`). With an expired access token and a valid refresh token stored, `devintern whoami` prints `Signed in as e2e@example.invalid` and saves the new access token and rotated refresh token to the session file. A following `devintern worker` start sends the new token as the bearer to `/api/license/check` and runs a task. The fake sees exactly one refresh grant across all processes, and neither old nor new tokens appear in output or any other fixture file.
- Missing: A real Supabase project; two processes racing to refresh the same session; a refresh that happens while the daemon is already running.
- Last reviewed: 2026-12-10

### Signed-in worker with an available Worker Pilot activates it once the worker is ready

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-worker-pilot-activation.test.ts` (`bun run --filter @devintern/e2e test`; gap `services-worker-pilot-available-activation`). With `trial: { status: "available" }` from the check, a real `devintern worker` logs `Free Worker Pilot available; it starts after the worker is ready.`, sends one `POST /api/license/trial` with the session's bearer token and `{ "productKey": "devintern/code" }` while it holds the workspace lock and before any agent run, logs `Free Worker Pilot active until <endsAt>.` before the injected-task drain starts, then runs the queued ad-hoc task and pushes its branch. The task subprocess's check then finds the Pilot active and posts nothing. An activation answering 409 (one request) or 500 (three requests) exits `1` with `Could not start the free Worker Pilot (HTTP <status>: <reason>).`, runs no agent, pushes nothing, leaves the task `pending`, and writes no license cache.
- Missing: Real devintern.com response shapes (the fake defines them), an activation that gets no response, a 200 that does not activate the Pilot, and activation from the periodic access check of a running worker. A 409 or 500 exits `1`, not `78`, so a service manager restarts the worker and it tries the activation again.
- Last reviewed: 2026-12-12

### Signed-in worker: a 401 entitlement check refreshes the session and retries

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-worker-pilot-activation.test.ts` (`bun run --filter @devintern/e2e test`; gap `services-entitlement-401-refresh-retry`). The stored access token is unexpired and accepted by the fake Supabase, but the license server accepts only the token a refresh would issue. The worker's first check gets 401, it sends exactly one refresh grant, saves the new access and refresh tokens, repeats the check with the new bearer, logs `Entitlement confirmed via DevIntern Team.`, and runs the task. The task subprocess uses the saved token without refreshing again. No old or new token is in the output or any file except the session file.
- Missing: A real Supabase project, and a 401 from the periodic access check or the activation request.
- Last reviewed: 2026-12-12

### Signed-in worker: entitlement lost mid-run stops new work at the periodic access check

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-worker-pilot-activation.test.ts` (`bun run --filter @devintern/e2e test`; gap `services-entitlement-mid-run-expiry`). A worker starts on a paid entitlement and runs a task; the fake then answers `entitled: false`. At the next access check the worker pauses (it does not exit): it logs `Automation access paused: This account has no automation license, and the license server did not grant a Worker Pilot (Subscription canceled).` and `In-flight work may finish; no new work will be acquired.` once, and removes the license cache. A task queued afterwards stays `pending` across two more daemon checks, with no task subprocess started, no agent run and no new branch. When the fake grants again, the next check logs `Automation access restored; worker acquisition resumed.` and that task runs. `helpers/fast-access-check-tick-preload.cjs` shortens the hourly check to 2 s. The state database gets one `worker_access` notification (`The worker is not taking new work`) after a second denial, resolved when access returns.
- Missing: A task already running when access is lost, the extra recheck 5 minutes after a retryable denial, a Worker Pilot ending mid-run (only a paid entitlement is withdrawn), and pausing sources other than the injected-task drain.
- Last reviewed: 2026-12-28

### Signed-in worker: a Worker Pilot close to its end stores one notification

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-worker-pilot-activation.test.ts` (`bun run --filter @devintern/e2e test`). With an active Pilot ending in 48 hours, a real `devintern worker` runs a task, is restarted, and runs another. The state database holds exactly one unresolved `worker_access` notification, titled `Your Worker Pilot ends in 2 days (…)`.
- Missing: Delivery of either access notice to a channel (only the default channel filters are unit-tested) and a Pilot entering its last 72 hours while the worker runs.
- Last reviewed: 2026-12-28

### Sentry: a handled issue that regresses is picked up again, once per regression

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-regression.test.ts` (`bun run --filter @devintern/e2e test`; gap `e2e-services-sentry-regression-rerun`). Two fake issues are each handled once. While both list rows are `ongoing`, later polls make no issue-details read and start no run, even with a fresh `set_regression` entry in one issue's activity. A `regressed` row whose only `set_regression` predates the handled run costs one details read (cached while `lastSeen` holds) and starts nothing. A `set_regression` newer than the handled run starts exactly one `error_monitor` run with task key `...-regression-<unix seconds>`, and the agent's input contains `regressed on <ISO date>`. Later polls with the same regression start nothing; a second, newer entry with a changed `lastSeen` starts exactly one more (runs for the issue: 1, 2, 2, 3). When the issue-details read for a regression answers 500 (gap `e2e-services-sentry-regression-read-failure`), later polls read again, no run starts, and `processed_events` gets no `@regressed:` row; the log says `could not check for a regression` and `It will be checked again on a later poll`. Once the read works, exactly one regression run starts, and later polls start nothing more. The Sentry token, raw or URL-encoded, is absent from the daemon's output, its capture log files, and dashboard `/api/runs`.
- Missing: Live Sentry project, so drift in the real `substatus` or `activity` payload shape is not detected. A rate-limited (429), rejected (401/403), or timed-out issue-details read is not driven here.
- Last reviewed: 2026-12-29

### Sentry: a regression is not re-run while the earlier fix PR is still open

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-regression.test.ts` (`bun run --filter @devintern/e2e test`; gap `e2e-services-sentry-regression-open-fix-pr`). The first fix run opens a PR on a GitHub remote (local bare repo, loopback `api.github.com`). A regression while the fake serves the PR as open starts no run and opens no PR, and the worker logs `regressed, but its fix PR is still open` with the PR URL. After the fake reports the PR closed (one case) or merged (the other), the next regression starts exactly one run with its own branch and PR, and later polls start no more.
- Missing: Live GitHub and Sentry; GitLab and Bitbucket fix-PR lookups (unit-tested only); a code host that errors or times out during the lookup. Observed: a regression first seen while the PR is open stays claimed by design (`IssueClaimer.claim`), so closing or merging the PR does not replay it, and the re-run needs a newer `set_regression`. The test asserts this. Unconfirmed intent for a PR closed without merging: that regression then gets no fix run at all until the issue regresses again.
- Last reviewed: 2026-12-16

### Sentry: fix PR title and commit use "<SHORT-ID>: <title>" with no closing keyword

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-regression.test.ts` (`bun run --filter @devintern/e2e test`; gap `e2e-services-sentry-pr-title-no-closing-keyword`). The fake issue's own title starts with `Fixes <SHORT-ID>` and contains brackets. The recorded create-PR request's title is exactly `[<task key>] <SHORT-ID>: <sanitized title>` (keyword broken with a zero-width space, brackets as parentheses), and the fix commit's subject in the bare repo contains the same heading. Neither the PR title, the PR body, nor the commit message has `fix`/`close`/`resolve`/`implement` (or their `s`/`d` forms) in front of the short ID. The Sentry success comment links the PR URL. Fake Sentry and GitHub tokens are absent from the daemon's output, its capture log files, and dashboard `/api/runs`.
- Missing: Whether real Sentry, GitHub, or GitLab parse the text as non-closing; a GitLab merge request; commits the agent writes itself.
- Last reviewed: 2026-12-16

### T3 Code thread reports: a delegated task's settled result is sent back to the thread (gap `e2e-services-t3-thread-report`)

- Surface: External dependency: notifications (T3 Code CLI)
- Status: `default`
- Evidence: `tests/local/worker-t3-thread-report.test.ts` (`bun run --filter @devintern/e2e test`), with `providers/fake-t3-cli.ts` as the only `t3`, reachable through the captured `T3CODE_CLI_PATH`. Success: a `done` task is reported once; the fake sees `thread show <id> --json` and then `thread send <id> -`, the stdin message starts `[DevIntern automated result] <task key>`, names the title and an `Outcome:` line, and carries no decoy token; the child environment holds exactly the captured `T3CODE_HOME` (a decoy `T3CODE_TOKEN` in the worker environment and `T3CODE_THREAD_ID`/`T3CODE_CLI_PATH` are stripped); later ticks send nothing more. Pending question: `pendingRequestCount: 1` gives no send; after the state flips to 0 exactly one send follows. An archived thread, and a `show` document with no `thread`, give no send, one `show` call, and the log line `gave up reporting <task key> to T3 Code thread <id>: thread is archived` / `... was not found`; the worker keeps running and the task row's status, message, and finish time are unchanged. A task added with `--no-notify-thread` settles with no `t3` call at all while a captured task in the same worker still reports.
- Missing: The real `t3` CLI, so drift in its `thread show --json` shape or exit codes is not detected (the fake mirrors the shape the product parses). A failed task's report, a `show`/`send` that exits non-zero or times out (retry and backoff, at-most-once on a send timeout), an invalid thread id, and plan-proposal reports are covered only by unit tests (`packages/code/tests/task-thread-report.test.ts`). Observed: a `show` that exits non-zero is retried with a 30 s backoff rather than given up; only an archived thread or a document without `thread` is dropped at once.
- Last reviewed: 2026-12-18

### Datadog Error Tracking monitor: a polled issue becomes one pull request, once per regression

- Surface: External dependency: Datadog Error Tracking
- Status: `default`
- Evidence: `tests/local/worker-datadog-monitor.test.ts` (`bun run --filter @devintern/e2e test`). The search reaches `api.datadoghq.eu` with the quoted service, the parenthesized `query`, a 7-day window, `persona: "ALL"`, and `states: ["OPEN"]`. The issue gets one run (`origin = error_monitor`, `tracker = datadog`) and one pull request titled with its short id; its details are read once. The task file has the framed error facts and stack frame, and neither the sample's raw `event` nor the token. A later `regressed_at` starts exactly one more run. The same file checks the `datadog-credentials` row of `worker doctor --json` for a working token, a token that only the shell has (an extra warning), a 401, a 403, and an unreachable site.
- Missing: A live Datadog account, so the real response shapes, search syntax, permissions, and rate limit headers are only modeled from Datadog's documentation. Source health transitions run through the same acquirer as Sentry and are not repeated here.
- Last reviewed: 2026-12-29

### `worker connect datadog` with flags and at a terminal

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-connect-datadog.test.ts` (`bun run --filter @devintern/e2e test`). A working token writes one monitor and a mode-`0600` token file, a second run is refused with `monitor_exists`, and `--yes` replaces only the token. A 401, a 403, and one failing service among several leave `workspace.toml` and `env/` unchanged. A service without open issues is added with a warning. On a pseudo-terminal, comma-separated services get one monitor each, a token that only the shell exports is saved for a monitor without one, and a monitor with an inline token is left alone. No output holds the token.
- Missing: Rejected prompt answers and the hidden token prompt are covered by unit tests only (`packages/code/tests/worker-connect-datadog.test.ts`).
- Last reviewed: 2026-12-29

### Sentry auto-fix from a deep workspace path gets a short task worktree name (gap `e2e-services-sentry-long-worktree-name`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-sentry-long-worktree-name.test.ts` (`bun run --filter @devintern/e2e test`). The fixture root sits under six nested 48-character directories, so each error-monitor brief path sanitises to over 300 characters. Two fake issues both run and are recorded `succeeded`. The worker's `[fleet] <key> → <repo> (<path>)` log line gives each task worktree path (the worktree is removed when the run settles). Each basename is at most 255 bytes and at most 100 characters before the `-<ms>-<uuid>` suffix, ends in the brief's file name plus a 10-hex hash (`...-e2e-700N.md-<hash>`), and the two names differ.
- Missing: The kept-work set-aside name (`-kept-<ts>-<uuid>` in `set-aside-kept-work.ts`) for a long key is not driven: it needs a task that leaves unsaved work and is then re-run, which the deterministic agent cannot produce from the built CLI without product changes. Blocked on that. The Unix socket path limit was not hit at this depth (about 400 characters of path); a deeper root was not tried.
- Last reviewed: 2026-12-19

### Worker with a `LICENSE_KEY` in the workspace `.env` and nobody signed in (gap `e2e-services-worker-license-key`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/services-worker-license-key.test.ts` (`bun run --filter @devintern/e2e test`). The key is only in the workspace `.env`, with no session and `DEVINTERN_SKIP_LICENSE_CHECK` removed. A granted Solo or Team/Business key: `worker doctor --json` reports the entitlement check as `pass` with `LICENSE_KEY (Solo license)` or `LICENSE_KEY (Team/Business license)` and no Worker Pilot text; the worker starts, logs `License key is valid.`, runs an injected task, and its branch reaches the local bare remote; only Polar is asked, and every request carried exactly that key. A revoked key (200) or an unknown key (404): the worker exits `78` (the permanent startup code) with `❌ License check failed`, `LICENSE_KEY is invalid or revoked.`, the Worker Pilot docs link, `Set LICENSE_KEY in the workspace .env`, and `The worker will not retry until this is fixed`; it never reaches `Draining injected tasks`, runs no agent, creates no branch, leaves the queued task `pending`, and devintern.com is not asked. The key, raw or URL-encoded, is in no output, worker log, run database, or file but the `.env`, and the recording proxy saw no other egress.
- Missing: Only Polar's verdicts are driven here; the devintern.com fallback, offline grace, and wrong-product denials for a worker start are covered for one-shot runs only (`services-license-key.test.ts`). A Polar outage at worker start (the worker exits `1` rather than `78` when the denial is retryable) is not driven. `worker status --json` and the dashboard are not checked for a licensed state. A key in the process environment instead of the `.env` is not driven.
- Last reviewed: 2026-12-21

### Worker: a `LICENSE_KEY` revoked mid-run pauses new pickup, in-flight work finishes (gap `e2e-services-worker-license-key-revoked-mid-run`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/services-worker-license-key.test.ts` (same command). A worker starts on a granted key from the workspace `.env`; the fake agent holds the first task in flight (`E2E_AGENT_GATE`). The fake Polar then answers revoked. At the next access check (`helpers/fast-access-check-tick-preload.cjs`, 2 s) the worker logs `Automation access paused: LICENSE_KEY is invalid or revoked.` and `In-flight work may finish; no new work will be acquired.` once and keeps running. A second task queued afterwards stays `pending` across two further rechecks, and only one agent run exists. Opening the gate lets the first task finish and its branch reach the remote; the second task is still not started after that. When Polar grants again, the next check logs `Automation access restored; worker acquisition resumed.` and the second task runs to a pushed branch without a restart. The key never appears in output or files other than the `.env`.
- Missing: The extra recheck 5 minutes after a retryable denial (a Polar outage rather than a revocation), the devintern.com fallback during a mid-run check, and the cached entitlement's effect on a mid-run check. A revocation seen by a task subprocess that starts just before the pause is not driven.
- Last reviewed: 2026-12-21

### Notification `pr_auto_merged` delivery after a worker auto-merge (gap `e2e-services-notification-pr-auto-merged`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-auto-merged.test.ts` (`bun run --filter @devintern/e2e test`). A real worker with `auto_merge = true`, `auto_merge_review = false` and `auto_merge_safe_paths = ["src/**"]` opens PR #7 on the loopback GitHub fake and merges it. With Slack and the signed webhook at `kinds = ["pr_auto_merged"]`, `min_severity = "normal"`: one notification row (`normal`, repo `e2e-org/fixture`, title `Auto-merged e2e-org/fixture#7`, `count` 1, group key `pr_auto_merged:e2e-org/fixture:<day>`), one message per channel, a valid `X-DevIntern-Signature`, the PR URL in the webhook's `notification.links`, the title in the Slack text, and the same run's `pr_opened` recorded `skipped` on both. With the webhook at the default severity, Slack sends and the webhook records `skipped`. A PR held by a failing check raises no `pr_auto_merged` row and nothing is sent. No channel secret, endpoint URL, or GitHub token appears in worker output or payloads. Observed (unconfirmed intent): as for `pr_opened`, the Slack text has no PR link, only the dashboard link.
- Missing: A second auto-merge the same day joining the group (`Auto-merged <n> PRs in <repo> today`); a failed or refused merge raising no `pr_auto_merged` (only the held PR is driven); `pr_auto_merged` in a daily digest. No real Slack workspace or GitHub merge.
- Last reviewed: 2026-12-22

### Free for public repositories: injected tasks, `worker add` refusal, doctor and headless init

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/services-public-repos.test.ts` (`bun run --filter @devintern/e2e test`): a public repository runs with the mandatory PR footer while one of unknown visibility is held; `worker add` refuses a private repository and a queued task on it stays pending; doctor and headless init list each repository's coverage.
- Missing: GitLab and Bitbucket visibility lookups; a failed or rate-limited GitHub lookup (unit only, `packages/code/tests/public-repos.test.ts`). `webhook serve` is in another area.
- Last reviewed: 2026-12-23

### Free for public repositories: visibility change on a running worker (gap `e2e-services-public-repos-visibility-change`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/services-public-repos-worker.test.ts` (`bun run --filter @devintern/e2e test`): a queued task on a private repository is held; after the repository turns public it runs once and opens its PR; after it turns private again the next task is held and the worker keeps running.
- Missing: the 5-minute timer recheck (`VISIBILITY_TTL_MS`) is not waited out; the test triggers the lookup with a config reload. A change while a run is in flight.
- Last reviewed: 2026-12-23

### Free for public repositories: scheduled automations and estimations held (gap `e2e-services-public-repos-scheduled-work-held`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/services-public-repos-worker.test.ts` (`bun run --filter @devintern/e2e test`): of two due automations only the one on the public repository runs; the one on an unknown-visibility repository and a Jira estimation stay due, with no run record, agent run or tracker request, and one estimation notice; after a paid verdict and the access check, each runs once.
- Missing: an automation without `repo` in a multi-repository workspace; dashboard "Run now" on a held entry; the other held pollers (review, CI fix, conflict, auto-merge, stacked PRs).
- Last reviewed: 2026-12-23

### `devintern login`: start, finish, and use a sign-in through the hand-off (gap `e2e-services-login-hand-off`)

- Surface: `devintern` command surface; external dependencies: Supabase Auth and the devintern.com pickup endpoint
- Status: `default`
- Evidence: `tests/local/services-login-hand-off.test.ts` (`bun run --filter @devintern/e2e test`): `login github --no-wait --json` prints one document whose address carries the hand-off id, the hash of the confirmation code, and an S256 challenge, saves a 0600 pending file, contacts nobody, and starts no browser. `login --complete --json` polls past one "pending" answer, exchanges the code with the verifier behind the challenge, saves a 0600 session, and removes the pending file. `whoami` shows the same account; `logout` revokes and removes the session, and `whoami` then reports signed out. The code, verifier, and tokens appear in no output and in no file but the session and pending files.
- Missing: The real browser, a real identity provider, and the live site: the pickup endpoint's server code is in another repository, so a fake cannot detect drift there or in Supabase. The interactive `login` that waits in one process, `login email`, the Google and X methods, and the reuse of a waiting sign-in are not driven here.
- Last reviewed: 2026-12-25

### `devintern login --complete`: refused completions leave no session (gap `e2e-services-login-refused`)

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/services-login-hand-off.test.ts` (`bun run --filter @devintern/e2e test`): a provider error from the site (`oauth-error`), a pasted address from another sign-in (`mismatch`), no pending sign-in (`missing`), and a pending file readable by others (`unsafe`) each exit `1` with the next step in the JSON `error`, before any code exchange. Each runs signed out, where no session is written, and signed in, where the session file is unchanged and `whoami` still works. The provider error and the unsafe file delete the pending sign-in; the mismatch keeps it.
- Missing: Expired and corrupt pending files, a rejected code exchange, and the 10-minute wait running out (unit only, `packages/auth/tests/pending-login.test.ts`). Observed (unconfirmed intent): from reading `packages/auth/src/index.ts`, not driven here: a pasted address that carries a provider error is not checked against the pending sign-in, so one from another sign-in deletes the waiting one.
- Last reviewed: 2026-12-25

### Pipeline artifacts uploaded with the built-in Files SDK uploader (S3-compatible endpoint) (gap `e2e-services-artifact-s3-upload`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `default`
- Evidence: `tests/local/services-artifact-s3-upload.test.ts` (`bun run --filter @devintern/e2e test`). A real worker's `uploader: "files-sdk"` pipeline stores the exact PNG bytes as `image/png` under the configured key prefix, the MR note embeds the public URL and never the endpoint, and `worker runs artifacts <id> --json` reports the same URL. Each `PUT` carries the configured access key id and region, not the ambient `AWS_ACCESS_KEY_ID` or `AWS_REGION` that the task process inherited, and no session token although `AWS_SESSION_TOKEN` and `S3_SESSION_TOKEN` are set. A 403 leaves the run succeeded with its MR, names `Access Denied` in the note, and keeps the artifact available locally. Without `DEVINTERN_ARTIFACT_BUCKET` the run fails naming the variable, with no agent invocation, push, MR, or bucket request. The secret access key is in no output, note, run record, or fixture file the test did not write it to.
- Missing: Live S3 behavior is unproven: the fake cannot detect provider drift and parses only the `Credential` scope without verifying signatures, so which secret signed a request is not proven. R2 is uncovered, because its endpoint is always `https://<account>.r2.cloudflarestorage.com` and cannot point at a fake. Only an MR on a fake GitLab is driven, not a GitHub PR; `link` presentation, the other required settings, repository `env_file` overrides, and custom uploader modules are not. The run record's `outcome_reason` for the missing setting can be truncated before the variable name; the worker log has it in full.
- Last reviewed: 2026-12-26

### Notification weekly recap: `weekly_recap` (gap `e2e-services-weekly-recap`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-recap.test.ts` (`bun run --filter @devintern/e2e test`). A real worker opens and auto-merges a PR on the loopback GitHub fake and finishes one automation run; a 2 h run inside the window and a 5 h run outside it are seeded. With the worker's clock at Monday 08:30 in `[notifications] timezone`, a whole delivery tick sends nothing. At 09:05 (no `digest_time`, so 09:00 applies) the signed webhook gets exactly one `type: "weekly_recap"` body. Its merged, auto-merged, teammate, and automation counts, agent time, offline time and share, and share link match `worker stats --window 7d --json` run at the same shifted time. The body holds no repository name, task key, title, branch, PR URL, or automation id. Ticks at 18:00 and after a restart send nothing more. Slack, configured without `weekly_recap`, gets none from the same ticks.
- Missing: Live behavior is unproven: no real Slack workspace or webhook consumer is contacted, and a fake cannot detect provider drift. The clock is simulated, so a daemon that stays up across a real week, a DST zone, a recap at a channel's `digest_time`, a worker that is down all Monday, a non-zero `teamPrsAutoMerged`, and the desktop channel are not driven.
- Last reviewed: 2026-12-27

### Notification weekly recap: quiet week and failed send (gap `e2e-services-weekly-recap-quiet-and-failed`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-recap.test.ts` (`bun run --filter @devintern/e2e test`). Quiet week: with only a short run and an open PR, Monday's tick sends nothing on Slack or the webhook and records the week as handled; 2 h of agent time added for that morning, followed by a restart and a later tick, still sends nothing that day. The next Monday both channels get one recap of those 2 h, with the exact Slack text. Failed send: a webhook answering HTTP 500 is tried 3 times, the failure is logged, and the week stays open while Slack gets its recap. After the receiver recovers and the 15-minute retry delay passes, the webhook gets the recap once, and later ticks that day send nothing on either channel.
- Missing: Live behavior is unproven (loopback receiver, simulated clock). A receiver that stays down until Tuesday, a restart between the failure and the retry, and unreadable stats are not driven.
- Last reviewed: 2026-12-27

### Notification daily digest: more items than listed, and a failed send (gap `e2e-services-digest-overflow-and-retry`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-digest-retry.test.ts` (`bun run --filter @devintern/e2e test`). Seven `work_spawned` items (tasks delegated with `worker add --parent-run`) are open at digest time. Slack's digest says 7 items, lists 5, and ends with `…and 2 more`. The webhook answers HTTP 500 to its 3 attempts; the failure is logged and its digest window stays open. An eighth item arrives during the outage. After recovery and the 15-minute retry delay the webhook gets one signed digest with the original `since`, `total: 8`, and the five newest items; later ticks send nothing more on either channel.
- Missing: Live behavior is unproven (loopback receiver, simulated clock). The webhook body has no "more" text, only `total` next to at most five `top` items. A digest that fails until the next day and one with over 1,000 items are not driven.
- Last reviewed: 2026-12-27

### Notification `escalated`: a handed-back task, and its resolve on Slack (gap `e2e-services-notification-escalated`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-failure-kinds.test.ts` (`bun run --filter @devintern/e2e test`). The fake agent hands an ad-hoc task back as incomplete (run `escalated`, class `agent`). Slack, with the documented `kinds = ["internal_error", "escalated"]`, gets one message with the title and the reason, which names the pushed branch and the `devintern worker add --resume <key>` command. The webhook, with no filter, gets one signed `event: "created"` of kind `escalated`, severity `high`, whose body holds the reason, `Work saved on branch feature/<key>` (the branch is on the remote), and the `devintern worker add --resume <key> --message "<your reply>"` hint. Following the hint makes the task succeed and resolves the row: Slack (`notify_resolved = true`) gets one `Resolved: <title>`, the webhook gets nothing. Later ticks send nothing more. Slack shows the first body line only, so its hint mentions `--message` without the full example that the webhook body carries.
- Missing: Escalations that are review holds, alone or in a digest; a run whose work was kept in a worktree or discarded; a hand-back through `status=blocked` or open questions. The receiver is a loopback fake, so a change in Slack's webhook format or in a customer's consumer is not detected.
- Last reviewed: 2026-12-28

### Notification `internal_error`: a failed DevIntern step, its repeat, and the credential contrast (gap `e2e-services-notification-internal-error`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-failure-kinds.test.ts` (`bun run --filter @devintern/e2e test`). GitHub answers the PR creation with a plain 500 after the push (`DEVINTERN_FETCH_MAX_RETRIES=0`). The run is `failed`, class `internal`, and raises only `internal_error` (`Likely DevIntern bug: publish failed`): one Slack message (the documented `kinds` filter) and one signed webhook `POST`, with no `retries_exhausted` or `escalated` on the unfiltered webhook. A second task failing the same way joins the row (`count` 2, `(×2)`), and the default rate limit holds its message on both channels. The same step answered 401 `Bad credentials` is class `environment` and raises only `source_unhealthy`; the `internal_error` row is unchanged and Slack gets nothing.
- Missing: Other internal steps (verify, worktree setup, a crash), a network-level failure of the publish step, and the resolve of a row that spans several tasks. The fake's 500 and 401 bodies are not checked against real GitHub, and no real Slack workspace is contacted.
- Last reviewed: 2026-12-28

### Notification `automation_broke`: first failure after a success, once, until it recovers (gap `e2e-services-notification-automation-broke`)

- Surface: External dependency: notifications (Slack incoming webhooks, generic JSON webhook)
- Status: `default`
- Evidence: `tests/local/worker-notification-failure-kinds.test.ts` (`bun run --filter @devintern/e2e test`). One automation runs four times: success, failure, failure, success. The first failure raises one `automation_broke` (severity `high`, a link to the failed run), delivered once to Slack and once, signed, to the webhook. The second failure raises nothing. The next success resolves the row, and the webhook (`notify_resolved = true`) gets one `resolved` event; Slack gets none.
- Missing: An automation whose run escalates instead of failing, a failure of class `internal` (which raises `internal_error` too), and a failure after a trial run. Runs are made due through the stored schedule cursor and a restart, not by a real cron boundary or **Run now**. A loopback receiver cannot detect provider drift.
- Last reviewed: 2026-12-28

### Datadog: a worker killed while it reads issue details does not lose the issue (gap `e2e-services-error-monitor-crash-during-details`)

- Surface: External dependency: Datadog Error Tracking
- Status: `default`
- Evidence: `tests/local/worker-error-monitor-details.test.ts` (`bun run --filter @devintern/e2e test`). The fake holds the details response open, and the worker is killed with SIGKILL once the fake has received that read. No run is recorded and `processed_events` has no row for the issue, so the test fails if the claim is written before the read. A second worker on the same workspace reads the details once more and gives the issue exactly one `error_monitor` run and one pull request; two more polls start nothing.
- Missing: A live Datadog account: the fake is modeled from Datadog's documentation and cannot detect drift. A crash between the claim and the run record, and the same crash during a Datadog regression, are not driven here.
- Last reviewed: 2026-12-29

### Datadog: a rate-limited details read waits out `Retry-After`, then the issue is fixed once (gap `e2e-services-datadog-details-rate-limited`)

- Surface: External dependency: Datadog Error Tracking
- Status: `default`
- Evidence: `tests/local/worker-error-monitor-details.test.ts` (`bun run --filter @devintern/e2e test`). The issue search works while the details read answers 429 with `Retry-After: 8`. No run starts, the issue is not claimed, and `source_status` has `rate-limited` with the matching `retry_after_at`. The worker sends Datadog no request of any kind before that time. Afterwards the source is `ok` and the issue gets exactly one run and one pull request, and its task file has the stack frame.
- Missing: A live Datadog account: the 429 and its headers are modeled from Datadog's documentation and cannot detect drift. `X-RateLimit-Reset` without `Retry-After`, and a details read that fails another way (the issue then runs without its stack trace), are not driven here.
- Last reviewed: 2026-12-29

### `LICENSE_KEY` check when a license server accepts a request and never answers (gap `e2e-services-license-key-server-stalls`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `tests/local/services-license-key.test.ts` (`bun run --filter @devintern/e2e test`). Offline only, built CLI, real 15 s limit. Polar sends headers and part of the body, then stalls: devintern.com grants the key, the task runs, and each service was asked once, in that order. Polar and devintern.com both never answer: a cached entitlement 71 hours old runs the task, stderr names both timeouts and the cached date, and the cache file is unchanged.
- Missing: devintern.com stalling halfway through its body; both stalling with no cache or an expired one (the denial); the signed-in Worker Pilot activation (`POST /api/license/trial`) stalling; the live services and a real stalling proxy or firewall.
- Last reviewed: 2026-12-30

### Signed-in worker when the entitlement check never answers (gap `e2e-services-signed-in-entitlement-stalls`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `tests/local/services-signed-in-entitlement.test.ts` (`bun run --filter @devintern/e2e test`). Offline only, built worker. `GET /api/license/check` never answers: the daemon and the task subprocess each try three times, then run the queued task on a cached paid entitlement 71 hours old, which stays unchanged. `helpers/request-timeout-preload.cjs` shortens each 15 s limit to 2 s.
- Missing: the real 15 s per attempt (unit-tested only); a stall halfway through the body; a stall with no cache or an expired one; the hourly access check of a running worker stalling; live devintern.com.
- Last reviewed: 2026-12-30

### Session refresh when the sign-in server never answers (gap `e2e-services-session-refresh-stalls`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `tests/local/services-signed-in-entitlement.test.ts` (`bun run --filter @devintern/e2e test`). Offline only, built CLI, real 15 s limit. An automated task run with an expired access token and a stalling refresh route exits 77, reports that the sign-in server could not be reached, does not ask to sign in, and keeps the stored session file unchanged. With the server answering again, the same refresh token buys a new session and the task runs.
- Missing: `worker start` during the stall (it is meant to stay up and check again every 5 minutes, so it does not exit); a stalling `GET /auth/v1/user` with an unexpired token; live Supabase.
- Observed (unconfirmed intent): `devintern whoami` during the same stall prints "Not signed in. Run `devintern login`." although the session is kept (seen in a manual probe; not asserted). `runWhoamiCommand` uses `getAuthenticatedUser`, which returns `null` both for signed out and for an unreachable sign-in server.
- Last reviewed: 2026-12-30

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- ~~Priority 15: Sentry auto-fix with a fake or opt-in project.~~
- ~~Priority 16: Auth/license (`login`, `logout`, `whoami`, trial, expired/offline) with a safe fake or explicit account suite. Offline signed-out, fail-closed, `LICENSE_KEY` (verdicts, fallback, grace), signed-in entitlement and grace, available/active/expired Worker Pilot, session refresh, mid-run expiry, and `login` hand-off paths are covered.~~

## Test notes

### `tests/local/services-license-gate.test.ts`

- Proves: the automation license gate fails closed offline for task runs (exit `77`) and `devintern worker` (exit `1`) with the exact `checkLicense` guidance, no agent invocation, and no branch on the local bare remote; and the signed-out `whoami`/`logout` behavior with no session and with an unverifiable session while Supabase is unreachable (`logout` still removes the session file).
- How: unsets `DEVINTERN_SKIP_LICENSE_CHECK` for these children only and routes HTTP(S) through `helpers/recording-proxy.ts`, which refuses every tunnel and records target hosts. Assertions allow only `api.polar.sh` and `devintern.com` (fake `LICENSE_KEY`) or the hardcoded Supabase host (fake session). Credentials are obviously fake strings, and the tests assert none appears in stdout or stderr. Session files are written to `<project>/.devintern-code/.auth-session.json`.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-license-gate.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. The two expired-session cases preload `helpers/fast-auth-backoff-preload.cjs`, which skips the sleeps between supabase-js refresh retries (about 25 s otherwise) while every attempt still reaches the refusing proxy.

### `tests/local/services-license-key.test.ts`

- Proves: what automated task runs do with a `LICENSE_KEY` when the license services answer or fail: granted (Solo and Team/Business), revoked, nonexistent, wrong product, the devintern.com fallback granting or denying, and the 72-hour grace window on both sides of its edge, with the key never printed or written to disk.
- How: `FixtureWorkspace` with a local bare remote and the deterministic agent, `DEVINTERN_SKIP_LICENSE_CHECK` removed and `CI=1`. `helpers/license-api-redirect-preload.cjs`, loaded into the CLI process only, sends `https://api.polar.sh` and `https://devintern.com` to `providers/fake-license.ts`: one loopback listener per service (so either can refuse connections), a shared ordered request log that stores no key or header, and a 422 for any request with the wrong path, key, or Polar organization id. `helpers/recording-proxy.ts` refuses everything else and must see no request. The cache window is tested by editing `checkedAt` in `license-cache.json`, not the clock. The key path uses no retry backoff, so no timer preload is needed.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-license-key.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 5 s.

### `tests/local/services-worker-license-key.test.ts`

- Proves: a signed-out `devintern worker` with a `LICENSE_KEY` in the workspace `.env` starts and runs a task for a granted Solo or Team/Business key (and `worker doctor --json` reports a licensed state); exits `78` before any work for a revoked or unknown key; and, when the key is revoked while it runs, pauses new pickup at the periodic access check, lets the in-flight task finish and deliver, and resumes pickup without a restart once the key is granted again.
- How: a `WorkerFixture` with the key written to `<workspace>/.env` only, `DEVINTERN_SKIP_LICENSE_CHECK` removed, `BUN_OPTIONS` carrying `helpers/license-api-redirect-preload.cjs` (so the task subprocess is redirected too) to `providers/fake-license.ts`, and a refusing recording proxy that must see nothing. Tasks are queued with `enqueue` from `helpers/signed-in-worker.ts` (gate off for `worker add` only). The mid-run test adds `helpers/fast-access-check-tick-preload.cjs` (2 s check) and holds the first task in the fake agent with `E2E_AGENT_GATE`, then switches the fake Polar answer. The key leak check covers worker logs, command output, and every file under the fixture root except the `.env`.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-worker-license-key.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 20 s for all five tests.

### `tests/local/services-signed-in-entitlement.test.ts`

- Proves: a signed-in `devintern worker` with no `LICENSE_KEY` starts on a paid entitlement or an active Worker Pilot and is refused on an expired Pilot, a refusal, or a 401; a cached entitlement covers a license-check outage for 72 hours; and an expired session is refreshed once, saved, and used.
- How: `helpers/signed-in-worker.ts` (shared with the activation tests): `WorkerFixture` with a local bare remote and the deterministic agent, `DEVINTERN_SKIP_LICENSE_CHECK` removed for the daemon (set only while `worker add` queues a task, since that command checks the license too). `BUN_OPTIONS` preloads `helpers/supabase-redirect-preload.cjs` and `helpers/license-api-redirect-preload.cjs` into the daemon and its task subprocess. `providers/fake-license.ts` now serves `/api/license/check` (`answerCheck`), rejecting a wrong query or bearer and logging only whether they matched; `providers/fake-supabase-auth.ts` now serves a one-time refresh grant (`allowRefresh`). `helpers/recording-proxy.ts` must see no request. The grace window is tested by editing `checkedAt`, not the clock; the product's own retry backoff (1.5 s per failed check) runs unshortened.
- Run: `bun run --filter @devintern/e2e test`, or `bun test ./tests/local/services-signed-in-entitlement.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 30 s.

### `tests/local/services-worker-pilot-activation.test.ts`

- Proves: a signed-in `devintern worker` activates an `available` Worker Pilot once, after it holds the workspace lock and before any work, and stops if the activation fails; a 401 from the license check is recovered by one session refresh and a retry; and losing access while the daemon runs pauses new work until a later check grants it again.
- How: the signed-in fixture in `helpers/signed-in-worker.ts`. `providers/fake-license.ts` now also serves `POST /api/license/trial` (`answerTrial`): it checks the method, product key, and bearer, and after a successful activation its check route reports the Pilot active. The 401 case needs no scripting: the fake rejects every bearer but the one given to `answerCheck`. The mid-run test loads `helpers/fast-access-check-tick-preload.cjs` into the daemon only (`daemonBunArgs`), which turns every one-hour `setInterval` into 2 s, so no product code changes; it switches the fake's answer while the daemon runs and waits on log lines and the fake's request log.
- Run: `bun run --filter @devintern/e2e test`, or `bun test ./tests/local/services-worker-pilot-activation.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 30 to 60 s.

### `tests/local/worker-sentry-selection.test.ts`

- Proves: Sentry issue selection across several unresolved issues (`min_occurrences` threshold including the boundary, the `max_per_tick` budget per poll with the remainder taken by later polls, an issue crossing the threshold between polls, exactly one run and one comment per eligible issue, and the configured `query` on every list request); the failed-run comment text; and that `comment_on_action = false` posts nothing while still recording the run.
- How: `WorkerFixture` with `[[error_monitors]]` pointing at `providers/fake-sentry.ts` (now able to seed several issues, change an issue's count, and timestamp each list request). Runs per poll are derived from run records: each run is attributed to the latest list read before its `started_at`, which is exact because a poll is single-flight and runs its picks one after another. The failure uses the fake agent's `E2E_FAIL_ONCE_FILE`. The Sentry token is a random fake string and is never printed.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-sentry-selection.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 10 s for all three tests.

### `tests/local/worker-sentry-comment-rejected.test.ts`

- Proves: a Sentry comment rejected after remediation (403 and 401 on two issues in one poll; 503 on a single issue, which then recovers) does not crash the worker or change the run outcome. The issue stays claimed, so no duplicate run starts. Comment attempts stay bounded with at most one comment after recovery, a warning is logged, and the Sentry token never appears in the worker log, run records, state database, or dashboard API responses.
- How: `WorkerFixture` with the embedded dashboard on a free loopback port and `[[error_monitors]]` pointing at `providers/fake-sentry.ts`. The fake now rejects comment writes with a chosen status (`rejectCommentsWith`, per-issue `commentRejections`, or `setCommentRejection` mid-test) and records each attempt's status. The token is a random fake string; diagnostics redact it, and leak checks assert booleans so a failure cannot print it.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-sentry-comment-rejected.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 10 s for both tests.

### `tests/local/worker-notification-delivery.test.ts`

- Proves: worker notification delivery from a failed run to Slack and a signed generic webhook (payload shape, HMAC signature, dashboard links), no resend on later ticks, the per-group rate limit holding a repeat, a failing webhook (HTTP 500, bounded retries) not blocking Slack or changing the run outcome, and no credential in request bodies or the worker log.
- How: `WorkerFixture` with `[notifications]` tables in `workspaceTomlExtra`, endpoint URLs and a generated dummy signing secret in the workspace `.env` (shared setup in `helpers/notification-delivery.ts`), and `helpers/notification-receiver.ts`, a loopback server that records method, path, headers, and raw body and can answer a chosen status per path. The fake agent fails prompts carrying `E2E_FAIL_PROMPT_MARKER`. A preload (`helpers/fast-notification-tick-preload.cjs`, the `daemonBunArgs` fixture option) shortens the daemon's 30 s delivery interval to 2 s; the delivery, filters, and resolved tests use it. A channel only delivers notifications newer than its first tick, so the test enqueues the failing task after the first tick and waits for ticks through the queue DB (`notification_delivery_ticks`) instead of fixed sleeps. Secret comparisons assert booleans, and diagnostics redact the token and secret.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-delivery.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 20 s.

### `tests/local/worker-notification-doctor.test.ts`

- Proves: `worker doctor --test-notifications` sends exactly one test message per configured channel (signed webhook with `event: "test"` and the documented envelope; Slack with an inbox link), plain `worker doctor` sends nothing, and a webhook answering HTTP 500 fails the notification row (exit `1`, the product's failure line and hint) after 3 attempts while Slack still gets its message.
- How: `WorkerFixture` (prepared, never started) with the `[notifications]` block from `helpers/notification-delivery.ts`, endpoint URLs and a generated dummy secret in the workspace `.env`, `helpers/notification-receiver.ts` as the loopback endpoint, and `helpers/recording-proxy.ts` refusing all egress. Leak checks assert booleans.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-doctor.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 5 s.

### `tests/local/worker-notification-filters.test.ts`

- Proves: per-channel `exclude_kinds` and `min_severity` decide delivery (the unfiltered `min_severity = "normal"` webhook gets a high `retries_exhausted` and a normal `work_spawned`; Slack, excluding `retries_exhausted` at the default `high`, gets neither), and an unknown kind name is rejected at config load.
- How: `WorkerFixture` with the shared notification setup and a refusing recording proxy. `work_spawned` comes from the fake agent's `E2EDELEGATEFOLLOWUP` marker (added to `helpers/fake-agent.ts`), which runs the built CLI's `worker add` from inside the run, so the queue links the follow-up to the delegating run. Ticks are read from the queue DB (`notification_delivery_ticks`), and the test waits for all four `notification_deliveries` records before checking counts. The config check runs `worker doctor` on a workspace with misspelled kinds.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-filters.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 10 s.

### `tests/local/worker-notification-resolved.test.ts`

- Proves: with `notify_resolved = true` on the webhook, a notification resolved by a later successful run of the same task sends exactly one signed `event: "resolved"` message there, none to Slack (no `notify_resolved`), and no resend on later ticks.
- How: `WorkerFixture` with the shared notification setup and a refusing recording proxy. The fake agent's `E2E_FAIL_ONCE_FILE` sentinel is planted after the warm-up so only the task under test fails, once; `worker add --resume` then succeeds (as `tests/local/dashboard-inbox.test.ts` does for auto-resolve). Delivery state (`resolved_sent`) is read from the queue DB.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-resolved.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 10 s.

### `tests/local/worker-notification-kinds.test.ts`

- Proves: an include-list `kinds` channel delivers only its listed kinds; `kinds` and `exclude_kinds` on one channel load fine and the exclusion wins; `pr_opened` is delivered once, naming the repo (and, on the webhook, the MR URL), after a real MR opens, and a second MR the same day joins the same group without a second message.
- How: `WorkerFixture` with the shared notification setup (`helpers/notification-delivery.ts`, `helpers/notification-receiver.ts`, `FAST_TICK_BUN_ARGS`) and a refusing recording proxy. The first two tests raise `retries_exhausted` (fake agent `E2E_FAIL_PROMPT_MARKER`) and `work_spawned` (`E2EDELEGATEFOLLOWUP`) after the first delivery tick and wait for all four delivery records plus a later tick. The `pr_opened` test points the repo remote at `helpers/fake-gitlab-forge.ts` through `startForgeRemote`, warms up with a failing task (no MR, and a kind outside the filter) so both MRs open after the first tick, and reads `notifications`, `notification_deliveries`, and `agent_prs` from the queue DB. Webhook signatures are verified with `expectedSignature`; leak checks assert booleans, and `tokenResidue` scans the run artifacts for the forge token.
- Run: `bun run --filter @devintern/e2e test`, or `bun test ./tests/local/worker-notification-kinds.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 30 s for all three tests.

### `tests/local/worker-notification-timing.test.ts`

- Proves: with `digest_time` and kind filters, high-severity items go out immediately, normal-severity items are recorded `digest` (or `skipped` when their kind is filtered), and exactly one digest per channel arrives at `digest_time` listing only the channel's allowed kinds, signed and shaped like other webhook deliveries, with no second digest on later ticks; and with `rate_limit_minutes = 1`, repeats of a group are held inside the window and released once it ends as one `resurfaced` message with the latest count.
- How: `WorkerFixture` with the shared notification setup (`helpers/notification-delivery.ts`, whose `notificationsToml` now also takes top-level `[notifications]` lines such as `timezone`; `helpers/notification-receiver.ts`; `FAST_TICK_BUN_ARGS`) and a refusing recording proxy. The digest test picks an `Etc/GMT±N` zone whose local hour is about 12 and a `digest_time` 80–140 s ahead, raises `retries_exhausted` (fake agent `E2E_FAIL_PROMPT_MARKER`), `work_spawned` (`E2EDELEGATEFOLLOWUP`), and `pr_opened` (MRs on `helpers/fake-gitlab-forge.ts` through `startForgeRemote`), and fails with a clear message if the items were not handled before the digest was due. It reads `notification_delivery_channels` (`last_digest_day`, `last_digest_at`) and `notification_deliveries` from the queue DB. The rate-limit test reads `notification_delivery_groups.last_sent_at` and fails if the repeats outlive the window. Webhook signatures are verified with `expectedSignature`; leak checks assert booleans, and `tokenResidue` scans the run artifacts for the forge token.
- Run: `bun run --filter @devintern/e2e test`, or `bun test ./tests/local/worker-notification-timing.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH` (the digest test fails without it). No network or account. About 3.5 minutes for both tests, most of it waiting for `digest_time` and the 60 s window.

### `tests/local/worker-sentry-source-health.test.ts`

- Proves: failed Sentry issue-list reads are classified and shown, and they notify only on a transition. A 401 or 403 with the right token is `auth-failed` and raises one high `source_unhealthy` notification at once. 503 is `unreadable` and notifies only at the third poll in a row. A 429 is `rate-limited` and never notifies. Each notification is delivered once to a signed webhook, and the next `ok` read resolves it with one resolve message. A `Retry-After` window holds reads, survives a worker restart, and is clamped to one hour. Reads resume where they stopped: an issue that became eligible during an outage runs once afterwards. The Sentry token never appears in worker logs, the state database, `/api/sources`, `/api/worker`, `/api/notifications`, `/api/logs`, or channel payloads.
- How: `helpers/sentry-source-health.ts` starts a `WorkerFixture` with the embedded dashboard on a free port, one `[[error_monitors]]` source (`poll_interval = 1`) on `providers/fake-sentry.ts`, a signed `[notifications.webhook]` with `notify_resolved = true` on `helpers/notification-receiver.ts`, `FAST_TICK_BUN_ARGS`, and a refusing recording proxy. The fake now has `setIssueListFailure({ status, retryAfterSeconds })`, which fails reads even with the right token, and `issueListRequests`, which records every issue-list request with the status it got. Each test waits for a first `ok` read and the first delivery tick before it injects a failure, because a channel delivers only notifications newer than its first tick. Streaks come from the persisted `source_status` row, statuses and notifications from the dashboard API, and ticks from `notification_delivery_ticks`. The rate-limit test restarts the worker with `stop()`/`start()` inside the 20 s window. Leak checks assert booleans, and diagnostics redact the token and the channel secrets.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-sentry-source-health.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 60 s for all three tests, most of it the 20 s `Retry-After` window and 5xx retry backoff.

### `tests/local/worker-sentry-regression.test.ts`

- Proves: a handled Sentry issue is re-run once per regression, not while its earlier fix PR is open and not lost when its details cannot be read, and a Sentry fix PR's title and commit carry `<SHORT-ID>: <title>` without a closing keyword.
- How: `providers/fake-sentry.ts` (now with `updateIssue` for `substatus`/`lastSeen`, `addRegression` for the issue-details `activity` feed, `issueDetailsRequestCount`, and `setIssueDetailsFailure`) behind the monitor's `base_url`. The PR scenarios add `helpers/github-offline-worker.ts`, so only the GitHub API needs a fetch preload, and flip `FakeGitHubWorkerPulls.pullState` to close or merge the PR. A regression run's task key has one-second resolution, so consecutive regressions are dated in different seconds.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-sentry-regression.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 60 s for all five tests.

### `tests/local/worker-connect-datadog.test.ts`

- Proves: `worker connect datadog --json` checks every service against Datadog before it writes a monitor and its token file.
- How: the built CLI in a temp workspace, with `providers/fake-datadog.ts` behind `helpers/datadog-redirect-preload.cjs`.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-connect-datadog.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account.

### `tests/local/worker-datadog-monitor.test.ts`

- Proves: a Datadog Error Tracking issue is polled, fixed in one pull request, and re-run once per regression, without leaking the token or raw event data; `worker doctor` tells token and network problems apart.
- How: `helpers/github-offline-worker.ts` plus `providers/fake-datadog.ts`. `site` only accepts real Datadog sites, so `helpers/datadog-redirect-preload.cjs` sends `https://api.<site>` to the loopback fake.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-datadog-monitor.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account.

### `tests/local/worker-sentry-long-worktree-name.test.ts`

- Proves: a Sentry auto-fix whose workspace is deep (brief path over 300 sanitised characters) still creates its task worktree, runs, and records `succeeded`, with a worktree name of at most 100 prefix characters ending in the brief's file name and a short hash, and a different name for a second issue.
- How: `WorkerFixture` with `root` set to a deep nested temp directory (the test removes the outer directory in `finally`, since the fixture removes only the innermost root), two seeded issues on `providers/fake-sentry.ts`, and worktree paths read from the worker log.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-sentry-long-worktree-name.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 2 s.

### `tests/local/worker-t3-thread-report.test.ts`

- Proves: a delegated task's settled result is sent to the T3 Code thread that created it exactly once, only after a `show` that found the thread unarchived with no pending question; it is held while a question is pending and sent once after it clears, dropped with a logged give-up for an archived or unknown thread, and never attempted for a task added with `--no-notify-thread`.
- How: `providers/fake-t3-cli.ts` writes an executable `t3` into the fixture root. It records argv, stdin, and the `T3CODE_*` variables of each call to a JSONL file and answers `thread show <id> --json` from a per-thread state file the test sets with `setThread`. Tasks are enqueued with `worker.runAdd` and `T3CODE_THREAD_ID`, `T3CODE_CLI_PATH` (the fake), and `T3CODE_HOME`, then run by a real `WorkerFixture` worker with the deterministic fake agent. The worker environment carries a decoy `T3CODE_TOKEN`. The reporter's retry backoff is fixed at 30 s with no override, so the pending-question test waits for the first retry. Cleanup runs in `afterEachCleanup` and reports any fixture or fake directory it could not remove.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-t3-thread-report.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network, account, or real T3 Code. About 70 s for all five tests, mostly the 30 s backoff.

### `tests/local/worker-notification-auto-merged.test.ts`

- Proves: a worker auto-merge of its own PR records one `pr_auto_merged` and delivers it to Slack and the signed webhook; a channel at the default severity skips it; a held PR raises and sends nothing.
- How: `helpers/github-offline-worker.ts` (now with `workspaceTomlTables` and `daemonBunArgs` options) with the shared notification setup. The daemon loads the GitHub redirect preload through `BUN_OPTIONS` and `FAST_TICK_BUN_ARGS`. The fake agent is held (`E2E_AGENT_GATE`) until the first delivery tick, because a channel delivers only notifications newer than it. Only one channel per type can be configured, so the default-severity case is a second run.
- Run: `bun run --filter @devintern/e2e test`, or `bun test ./tests/local/worker-notification-auto-merged.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 35 s for all three tests.

### `tests/local/services-public-repos.test.ts`

- Proves: a signed-in worker with no paid license runs only repositories confirmed public, keeps the PR footer, refuses `worker add` for a private repository, and reports coverage in doctor and headless init.
- How: `helpers/public-repos-worker.ts` wraps `helpers/github-offline-worker.ts` with a fake session (`providers/fake-supabase-auth.ts`), a `public-repos` verdict (`providers/fake-license.ts`), and a refusing recording proxy.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-public-repos.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account.

### `tests/local/services-public-repos-worker.test.ts`

- Proves: the visibility-change and scheduled-work rows above.
- How: the same `helpers/public-repos-worker.ts` workspace. `github.repoPrivate` flips the visibility and appending a disabled automation makes the worker look it up again. For scheduled work, the cursors are moved with `setScheduleNextDue` while the worker is stopped, the estimation uses `providers/fake-jira.ts` with an old enough ticket, and `helpers/fast-access-check-tick-preload.cjs` shortens the hourly access check before the license fake starts answering with a paid entitlement.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-public-repos-worker.test.ts` from `packages/e2e`.
- Prerequisites: as above. About 50 s, mostly the 30 s recheck of held schedules.

### `tests/local/services-login-hand-off.test.ts`

- Proves: the two `login` rows above: a two-step sign-in through the devintern.com hand-off, from the printed address to `logout`, and four refused completions, each signed out and signed in.
- How: the built CLI in a temporary workspace, with the session in `<workspace>/state/code/`. The test plays the browser: it reads the hand-off id from the address and arms `providers/fake-cli-auth.ts`, which answers "pending" once, hands the result out once, and rejects any other id, method, content type, or body. `providers/fake-supabase-auth.ts` accepts the code only with the verifier of the address's challenge (`allowCodeExchange`) and revokes the session on `/auth/v1/logout`. `BUN_OPTIONS` preloads the two redirect helpers; `helpers/recording-proxy.ts` must see no request. `DISPLAY` is set and `PATH` starts with fake `xdg-open` and `open` launchers that only leave a mark, so an attempted browser launch is harmless and fails the test.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-login-hand-off.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. No network or account. About 10 s, partly the product's 2 s poll interval.

### `tests/local/services-artifact-s3-upload.test.ts`

- Proves: the Files SDK uploader row above.
- How: `WorkerFixture` with a fake GitLab forge (`providers/fake-gitlab-artifacts.ts` serves the notes) and `providers/fake-s3.ts`, a loopback bucket that records `PUT` and `HEAD`, can refuse with 403, and lists any other route. Storage settings are written to the fixture workspace's `.env`; decoy `AWS_*` values and an `S3_SESSION_TOKEN` are in the daemon environment, and the evidence step (`helpers/artifact-evidence.ts`, shared with the GitLab artifact test) records that the task process saw them. `helpers/recording-proxy.ts` must see no request.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/services-artifact-s3-upload.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network, account, or bucket. About 7 s.

### `tests/local/worker-notification-recap.test.ts`

- Proves: the two weekly recap rows above.
- How: `helpers/clocked-notify-worker.ts` runs `GitHubOfflineWorker` with both notification channels, a refusing recording proxy, and `helpers/shifted-clock-preload.cjs`, which shifts `Date` in the daemon only by an offset the test rewrites while it runs. Real runs finish at real time first. `upcomingMonday` picks a Monday 09:00 from 1 hour to 6.5 days ahead in one of three fixed-offset zones, so those runs stay in the window on any weekday and hour; `TZ` is pinned to UTC. "Nothing sent" is checked after a whole delivery tick at the new time, read from `notification_delivery_ticks`.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-recap.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 2.5 minutes for its three tests.

### `tests/local/worker-notification-digest-retry.test.ts`

- Proves: the digest overflow and failed-send row above.
- How: the same clocked worker, moved to `digest_time` (11 to 12 hours ahead) and then past the retry delay. The delegated tasks stay held by `E2E_AGENT_GATE`, so none settles and changes its item.
- Run: `bun run --filter @devintern/e2e test`, or `bun test tests/local/worker-notification-digest-retry.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 1 minute.

### `tests/local/worker-notification-failure-kinds.test.ts`

- Proves: the `escalated`, `internal_error`, and `automation_broke` rows above, one test each.
- How: `helpers/clocked-notify-worker.ts` with its clock left at real time, for the offline GitHub, both channels, and the refusing recording proxy. Each test starts after a finished run and a delivery tick. The hand-back uses `E2E_INCOMPLETE_PROMPT_MARKER`, dropped at a restart so the re-queued task succeeds; the publish failure uses the fake's `createResponse`; the automation is made due at each restart and failed with `E2E_FAIL_ONCE_FILE`. "Nothing more was sent" is checked after two further whole delivery ticks. Every test ends with no unexpected GitHub request, no egress, and no credential outside the workspace `.env`.
- Run: `bun run --filter @devintern/e2e test`, or `bun test --timeout 30000 ./tests/local/worker-notification-failure-kinds.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 2 minutes for its three tests.

### `tests/local/worker-error-monitor-details.test.ts`

- Proves: the two Datadog details rows above: a killed worker and a throttled details read both leave the issue unclaimed, and it is then fixed exactly once.
- How: `helpers/datadog-monitor-worker.ts` (shared with `worker-datadog-monitor.test.ts`) puts one Datadog monitor on `helpers/github-offline-worker.ts`. `providers/fake-datadog.ts` can hold only the details route (`holdDetails`/`releaseDetails`) or fail it (`detailsFailure`), and `requestTimes` records the arrival of every request, which proves the quiet retry window. Claims and source status are read from the workspace database read-only. The fakes are modeled from the providers' documentation and cannot detect drift; live behavior is unproven.
- Run: `bun run --filter @devintern/e2e test`, or `bun test --timeout 30000 tests/local/worker-error-monitor-details.test.ts` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the file skips. `git` on `PATH`. No network or account. About 20 s for both tests.

### Stalled license and sign-in servers

- Proves: the three "never answers" rows above. The tests are in `tests/local/services-license-key.test.ts` and `tests/local/services-signed-in-entitlement.test.ts`.
- How: a `stall` answer in `providers/fake-license.ts` and `stallRefresh` in `providers/fake-supabase-auth.ts` log the request on arrival, turn off Bun's idle timeout for it, and hold it until the fake closes. `helpers/request-timeout-preload.cjs` is used by the signed-in entitlement case only.
- Run: `bun run --filter @devintern/e2e test`, or `bun test --timeout 30000 tests/local/<file>` from `packages/e2e`.
- Prerequisites: the built CLI (`bun run --filter @getdevintern/code build`); otherwise the files skip. `git` on `PATH`. No network or account. The four stall tests add about 2 minutes.
