# Relay e2e coverage

Scope: the hosted relay: GitLab relay delivery, relay instant events, tracker `task.changed` delivery, and `worker connect` relay targets.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### GitLab relay: delivery, MR-close unwatch, `--disconnect`

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `live`
- Evidence: `tests/code/gitlab-relay.test.ts`
- Missing: GitHub relay delivery. Offline tracker `task.changed` delivery is covered in the worker surface (`tests/local/worker-relay-task-events.test.ts`).
- Last reviewed: 2026-11-17

### `worker connect` relay targets (`github`, `gitlab`, `linear`, `asana`, `trello`, `azure-devops`, `jira`, `status`)

- Surface: External dependency: relay, auth, licensing, and observability services
- Status: `partial`
- Evidence: `status` offline by default (gap `e2e-relay-worker-connect-status`): `tests/local/worker-connect-status.test.ts` (built CLI, fake Supabase auth, loopback relay; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`). `trello`, `asana`, and `azure-devops` offline by default: `tests/local/worker-connect-trackers.test.ts` (next three rows). `linear --api-key` and `jira --api-token` offline by default, in the same file: see the rows "`worker connect linear --api-key` registers the relay source and a Linear webhook" and "`worker connect jira --api-token` registers the relay source and prints the ingest-URL admin steps". Linear and Jira OAuth sign-in offline by default: `tests/local/worker-linear-oauth.test.ts` ([tracker-linear](tracker-linear.md)) and `tests/local/worker-jira-oauth.test.ts` ([tracker-jira](tracker-jira.md)). `gitlab` offline by default: `tests/local/worker-connect-gitlab.test.ts` (see the three `worker connect gitlab` rows at the end of this section), and live: `tests/code/gitlab-relay.test.ts`
- Missing: the `github` connect flow. For `status`: refreshing an expired session, the "Unverified workspace repositories" and GitLab project footer lines (the fixture workspace has no repositories), and an unreachable relay.
- Observed (unconfirmed intent), not asserted beyond the error text and exit code: when the relay rejects the stored relay token, `status` reuses it and prints only `Relay status failed: <relay error>`. No product caller passes `force` to `ensureRelayToken`, so a new token is not requested and no recovery step is named.
- Last reviewed: 2026-12-25

### `worker connect trello` (offline): relay source, then the board webhook

- Gap id: `e2e-relay-connect-trello-webhook`
- Surface: External dependency: relay `register-source`, Trello webhooks
- Status: `default`
- Evidence: `tests/local/worker-connect-trackers.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Text and `--json` success with a short board id, missing variables, and a 401 on webhook creation
- Missing: the live Trello and relay contracts; `--team`; an unknown board id; a callback URL that fails Trello's `HEAD` probe.
- Observed (unconfirmed intent), asserted: when webhook creation fails, the relay source stays registered and stays in `relay.json`.
- Last reviewed: 2026-12-27

### `worker connect asana` (offline): relay source, then the project webhook with its handshake

- Gap id: `e2e-relay-connect-asana-webhook`
- Surface: External dependency: relay `register-source`, Asana webhooks (`X-Hook-Secret` handshake)
- Status: `default`
- Evidence: `tests/local/worker-connect-trackers.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Text and `--json` success, missing variables, a 403 on webhook creation, and a relay that does not echo `X-Hook-Secret`
- Missing: the live Asana and relay contracts (the fakes only model the handshake: the fake Asana posts a secret to the fake ingest route, which echoes it); `X-Hook-Signature` on later deliveries; `--team`.
- Observed (unconfirmed intent), asserted: when webhook creation fails, the relay source stays registered and stays in `relay.json`.
- Last reviewed: 2026-12-27

### `worker connect azure-devops` (offline): relay source, then two service-hook subscriptions

- Gap id: `e2e-relay-connect-azure-devops-service-hooks`
- Surface: External dependency: relay `register-source`, Azure DevOps service-hooks subscriptions
- Status: `default`
- Evidence: `tests/local/worker-connect-trackers.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Text and `--json` success, missing variables, and a 403 on the second subscription
- Missing: the live Azure DevOps and relay contracts; `--team`.
- Observed (unconfirmed intent), asserted: when the second subscription fails, the first one remains in Azure DevOps (its id is not printed) and the relay source stays registered.
- Observed (unconfirmed intent), from the code: connect builds its client without `AZURE_DEVOPS_BASE_URL`, so the fake opt-in that other Azure DevOps commands honor does not apply; the test redirects `https://dev.azure.com` with a Bun preload instead.
- Last reviewed: 2026-12-15

### Relay instant events

- Surface: `devintern worker` surface
- Status: `live`
- Evidence: GitLab relay suite (`tests/code/gitlab-relay.test.ts`)
- Missing: live GitHub relay PR events. Offline, `pr.review_submitted` and `pr.comment_created` are covered (rows `e2e-relay-github-*` below; `helpers/github-api-redirect-preload.cjs` redirects `api.github.com` to a loopback fake), as are GitLab v2 `change.feedback`/`change.changed` events (see the next row).
- Last reviewed: 2026-12-22

### Relay v2 GitLab code-host events (offline): `change.feedback` and `change.changed` reconcile registered MRs; ignored envelopes do not pin the cursor

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-gitlab-events.test.ts` (loopback relay + fake GitLab forge + local bare remote; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: a relay hint that arrives while a poll tick is running (the reconcile is skipped by the poller's busy guard); real GitLab project hooks into the hosted relay (live suite only).
- Last reviewed: 2026-11-25

### Relay v2 GitLab `ci.changed` (offline): a failed pipeline on a registered MR's head runs CI repair once

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-gitlab-events.test.ts` ("relayed v2 GitLab ci.changed runs CI repair once on a failed head; …"), same fixture as the row above with `[workspace].ci_failure_fix = true` and a `FakeGitlabCiFailure` on the MR head
- Missing: CI-repair retry budget and escalation after a failed repair; real GitLab pipeline hooks into the hosted relay (live suite only). Several failed jobs and `allow_failure` jobs are covered in the next row.
- Last reviewed: 2026-12-02

### Relay v2 GitLab `ci.changed` (offline): several failed jobs reach one repair; allow_failure jobs are ignored

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-gitlab-ci-jobs.test.ts` ("relayed v2 GitLab ci.changed repairs several failed jobs in one run and ignores allow_failure and passing jobs" and "… runs nothing when the only failed job is allow_failure"); `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. A failed pipeline with two failed required jobs, one failed `allow_failure` job, and one passing job runs exactly one CI repair whose prompt has both required jobs' names and traces and neither the `allow_failure` nor the passing job's name or trace, reads only the two required traces, and pushes one commit. A pipeline served as `failed` whose only failed job is `allow_failure` reads the pipeline and jobs, then runs nothing, pushes nothing, and makes no forge write.
- Missing: more than five failed jobs (the repair reads at most five traces); `allow_failure` on external commit statuses (the fake serves none); CI-repair retry budget; real GitLab pipeline hooks into the hosted relay (live suite only).
- Last reviewed: 2026-12-02

### Relay v2 GitLab `ci.changed` (offline): passing pipeline, stale head SHA, and redelivered `deliveryId` run nothing

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-gitlab-events.test.ts` ("relayed v2 GitLab ci.changed runs CI repair once on a failed head; …": a `success` pipeline, then a `ci.changed` for the pre-repair SHA, then a replay of the failed envelope's `deliveryId`); `tests/local/worker-relay-gitlab-ci-jobs.test.ts` ("relayed v2 GitLab ci.changed waits out a running pipeline, then repairs once it fails": a `running` pipeline reads no trace and runs or pushes nothing, then the same SHA with a new `deliveryId` after the pipeline fails runs exactly one repair, so the running delivery consumed no dedupe key). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`
- Missing: a stale SHA that still has a failed pipeline of its own; a pipeline that stays `running` until the next poll tick. Note that the stale case passes because the worker always reads the MR's current head, not because it compares `ref.headSha`.
- Last reviewed: 2026-12-02

### Relay v2 GitLab `ref.headSha`-only envelopes (offline): `ci.changed` and `change.changed` with no `change` or `branch` reconcile the registered MR

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-gitlab-events.test.ts` ("relayed v2 GitLab ci.changed identified only by ref.headSha …"): an envelope carrying only the MR's current head SHA resolves registered MR !1 and runs one CI repair. `tests/local/worker-relay-gitlab-ci-jobs.test.ts` ("relayed v2 GitLab change.changed identified only by ref.headSha reconciles the registered MR, whatever SHA it names"): a `change.changed` carrying only the conflicting MR's current head runs conflict resolution once, the same effect as the `change`-addressed test (one push, the branch then merges cleanly). `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`
- Observed (unconfirmed intent), asserted: after the target branch moves again so the MR conflicts anew, a `change.changed` carrying an unrelated random `headSha` also reconciles MR !1 and runs a second conflict resolution. The relay matcher in `packages/code/src/lib/workspace/gitlab-fleet-events.ts` filters registered MRs by `change` and `branch` only and never compares `ref.headSha`.
- Missing: whether one `headSha`-only envelope reconciles every open registered MR in the project (the fake forge serves a single pre-registered MR, so a second one is not cheap to add); `ci.changed` with an unrelated `headSha`.
- Last reviewed: 2026-12-02

### Relay tracker `task.changed` delivery: query gate, cursor resume, `deliveryId` dedupe, outage backoff, bearer auth

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-task-events.test.ts` (fake Linear + loopback relay; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: New `deliveryId` for an unchanged task and relay/poll-sweep dedupe (both need the post-PR actioned marker, and the bare remote opens no PR); real tracker webhooks into the hosted relay.
- Last reviewed: 2026-11-17

### Sentry relay: `issue.*` envelope polls the matching error monitor at once

- Gap id: `e2e-relay-sentry-issue-event-instant-poll`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-sentry-events.test.ts` ("a relayed Sentry issue event polls the matching monitor at once …"); `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. With `poll_interval = 3600` and the default sentry.io `base_url` (redirected by `helpers/sentry-redirect-preload.cjs`), an `issue.created` burst for the watched project makes one issue-list read within the bound and runs the issue that crossed `min_occurrences`; the issue below it is read but not run. An envelope for another project logs `ignoring Sentry event for unwatched project` and causes no read.
- Missing: the 30-second minimum gap between requested polls (`REQUESTED_POLL_MIN_GAP_MS`) has no environment override, so only "four envelopes, one read" is asserted, not that a later burst waits out the gap; regional `*.sentry.io` hosts are redirected by the preload but not exercised; a monitor on a self-hosted `base_url` being ignored; real Sentry webhooks into the hosted relay.
- Last reviewed: 2026-12-15

### Sentry relay: `installation.deleted` marks the stored integration as needing re-authorization

- Gap id: `e2e-relay-sentry-installation-deleted`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-sentry-events.test.ts` ("a relayed installation.deleted flags the stored Sentry integration …"); same run commands. A seeded `credentials/sentry.json` is flagged `needsReauth` by a deletion carrying only `ref.installation`, and again (after re-seeding) by one carrying only `ref.org`, in a different letter case. Each prints the `🔒 [relay] … Run \`devintern worker connect sentry --org e2e-org\`` line. A deletion for an unknown installation id, and one naming neither id nor organization, leave the file unchanged and log nothing. The worker stays up and no token reaches its output.
- Missing: an uninstall older than the stored `connectedAt` (ignored by the store); what the monitor then does on its next poll (`SentryReauthRequiredError` health state); several installations in one file.
- Last reviewed: 2026-12-15

### `worker connect sentry` registers the saved installation with the relay

- Gap id: `e2e-relay-sentry-register-installation`
- Surface: External dependency: relay `register-sentry-app`, Sentry integration
- Status: `default`
- Evidence: `tests/local/worker-connect-sentry-register.test.ts`; same run commands. A seeded installation stands in for the browser OAuth hand-off, so the run reuses it (fake Supabase session, `FakeRelay` with `capabilities.sentryIntegration`, `FakeSentryServer` behind the sentry.io redirect, refusing proxy). It asserts one `register-sentry-app` request with the installation id and organization and no token-like field; a 403 `sentry_installation_not_verified` prints the "instant events are off" warning while the monitor is still written and the exit code is 0; a 409 `sentry_installation_owned_by_other_account` names `devintern worker connect sentry --takeover`.
- Observed (unconfirmed intent), asserted: re-running with `--takeover` does not re-register the saved installation. `authorizeSentry` skips saved installations when `takeover` is set, so the run asks the relay for a new authorization (`sentry-oauth-start` with `takeover: true`) and exits 2 with an `action_required` document, which is not the path the 409 hint suggests for a saved installation.
- Missing: finishing that takeover authorization (`--status`, the relay token exchange) and the `takeover` flag on the `register-sentry-app` request that follows; the interactive OAuth hand-off; a 5xx or malformed registration answer; the real relay contract.
- Last reviewed: 2026-12-15

### worker connect linear --api-key registers the relay source and a Linear webhook

- Gap id: `e2e-relay-worker-connect-linear-api-key`
- Surface: External dependency: relay `register-source`, Linear GraphQL `webhookCreate`
- Status: `default`
- Evidence: `tests/local/worker-connect-trackers.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Success: one `register-source` for `linear` with a generated 64-hex-character secret, then a webhook lookup and one `webhookCreate` with the returned ingest URL, that same secret, `allPublicTeams: true`, `resourceTypes: ["Issue"]`, and the API key as `Authorization`. Failures, each exit 1 with one error line and no stack trace: `LINEAR_API_KEY` unset, `webhookCreate.success: false`, a GraphQL `AUTHENTICATION_ERROR`, and an HTTP 401 for a wrong key. Neither the key nor the secret appears in output or fixture files.
- Missing: the live Linear and relay contracts; `Linear-Signature` verification of later deliveries; `--json`; the automatic API-key fallback on a relay without Linear OAuth.
- Observed (unconfirmed intent), asserted: when webhook creation fails (all three Linear failures above), the relay source stays registered with its secret and stays in `relay.json`.
- Observed (unconfirmed intent), asserted: without `LINEAR_API_KEY` no source is registered, but the key is checked only after relay requests have been sent (`issue-token` and the worker registration).
- Last reviewed: 2026-12-27

### worker connect jira --api-token registers the relay source and prints the ingest-URL admin steps

- Gap id: `e2e-relay-worker-connect-jira-api-token`
- Surface: External dependency: relay `register-source`
- Status: `default`
- Evidence: `tests/local/worker-connect-trackers.test.ts`; same run commands. Success: exit 0, one `register-source` for `jira` with this worker's id, the four numbered admin steps with exactly the ingest URL the fake relay returned, the "Keep the URL secret" line, and the source in `relay.json`. No capability probe, `jira-oauth-*` action, or Atlassian authorize URL, with a Cloud `JIRA_BASE_URL` set. A 403 on `register-source` exits 1 with one `Jira connect failed:` line and stores no source.
- Missing: the live relay contract; a real Jira webhook posting to the ingest URL; `--team`; `--json`; the automatic fallbacks to this flow (Data Center site, relay without Jira OAuth).
- Last reviewed: 2026-12-16

### Sentry integration token refresh, dead grant, and 15-minute recovery through the relay

- Gap id: `e2e-relay-sentry-token-refresh`
- Surface: `devintern worker` surface; External dependency: relay `sentry-oauth-refresh`
- Status: `default`
- Evidence: `tests/local/worker-sentry-token-refresh.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test` (or `bun test tests/local/worker-sentry-token-refresh.test.ts` from `packages/e2e`). A worker with one `[[error_monitors]]` entry on the default sentry.io URL and no `SENTRY_AUTH_TOKEN` uses a seeded installation. Rotation: a token with two minutes left is refreshed once (body is exactly `action`, the seeded `refreshToken`, `installationId`), the fake Sentry sees only the new bearer, `sentry.json` holds the new pair and a later `expiresAt` at mode 0600, and a second relayed poll sends no refresh. Dead grant (`reauth_required`): stored `needsReauth` with `recoveryCheckedAt`, no issue-list request, the `🔒 … devintern worker connect sentry --org e2e-org` line, and a later poll sends nothing. A 503 with the old token still valid keeps using it and marks nothing. Recovery: `recoveryCheckedAt` 20 minutes old gives one refresh, cleared flags, and a poll with the new token; one minute old sends no refresh and no Sentry request. No token (raw or URL-encoded) reaches worker logs; `relay.unexpectedRequests`, `sentry.unexpectedRequests`, and the refusing proxy stay empty.
- Missing: `invalid_grant` and `installation_not_registered` codes (only `reauth_required` is driven); a transient failure after the token has already expired (read fails as unreadable); concurrent refreshes from several monitors or processes sharing one lock; the real relay's status codes and body shapes (the fake answers 400 `{ error: "reauth_required" }`); an expired DevIntern session (the refresh then reports `relay_unavailable`); token refresh timing against a real clock near the margin.
- Last reviewed: 2026-12-21

### Relay GitHub `pr.review_submitted` (offline): a review on the worker's own PR starts address-review

- Gap id: `e2e-relay-github-pr-review-submitted`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-github-events.test.ts` ("a relayed pr.review_submitted addresses the worker's own PR once; redelivery runs nothing"); `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`
- Missing: the live relay and GitHub contracts; a review on a human PR (mention in the review body or a line comment, `ts` as the review's `submitted_at`); a `deferred` or `interrupted` run.
- Observed (unconfirmed intent), asserted: the addressed inline comment gets a reaction and no thread reply.
- Last reviewed: 2026-12-22

### Relay GitHub `pr.comment_created` (offline): only a mention on a human PR runs the agent

- Gap id: `e2e-relay-github-pr-comment-mention`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-relay-github-events.test.ts` ("a relayed pr.comment_created runs only for a mention, once across redelivery and a sweep"); same run commands
- Missing: the live relay and GitHub contracts; through the relay, a mention by a user without push access, by a bot author, on a closed or merged PR, on a fork PR, or in a deleted comment. The polling sweep covers the first (this test's restart step, and `tests/local/worker-github-mention-sweep.test.ts` on a fork PR), and that file also covers bot authors and closed, merged, and fork PRs; neither path covers a deleted comment. Also the `@devintern-ai` alias.
- Last reviewed: 2026-12-22

### Relay GitHub redelivery and mention-sweep dedupe (offline)

- Gap id: `e2e-relay-github-redelivery-dedupe`
- Surface: `devintern worker` surface
- Status: `default`
- Evidence: both tests in `tests/local/worker-relay-github-events.test.ts`; same run commands. A redelivery under a new `seq` with the same `deliveryId` makes no GitHub request, run, or push, and the next long poll carries the later cursor, as it does after the ignored (no mention) envelope. After a restart the startup sweep reaches a later mention without running the relayed one again.
- Missing: a sweep that runs while the relayed mention run is still in flight; a new `deliveryId` for an already addressed review or comment; a retryable failure rewinding the cursor.
- Last reviewed: 2026-12-22

### Jira OAuth refresh during a DevIntern sign-in outage: polling worker pauses and recovers

- Gap id: `e2e-relay-oauth-refresh-sign-in-outage-jira`
- Surface: `devintern worker` surface; External dependency: relay, DevIntern sign-in server
- Status: `default`
- Evidence: `tests/local/worker-oauth-refresh-outage.test.ts`; `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-oauth-refresh-outage.test.ts` from `packages/e2e`. Expired Jira token and expired session with the sign-in server refusing connections: the worker stays up across two failed ticks, logs the outage as temporary with no sign-in or reconnect advice, sends nothing to the relay or the Jira gateway, runs nothing and keeps the refresh token without `needsReauth`. After the server returns on the same port, without a restart: one session refresh, one `jira-oauth-refresh`, and the ready issue succeeds.
- Missing: a sign-in server answering 5xx or hanging (only refused connections); the real supabase-js backoff timing (collapsed by a preload).
- Last reviewed: 2026-12-23

### `worker doctor` during a DevIntern sign-in outage (Jira and Linear OAuth)

- Gap id: `e2e-relay-oauth-refresh-sign-in-outage-doctor`
- Surface: `devintern worker doctor`; External dependency: DevIntern sign-in server
- Status: `default`
- Evidence: `tests/local/worker-oauth-refresh-outage.test.ts`; `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-oauth-refresh-outage.test.ts` from `packages/e2e`. For Jira and for Linear, `doctor --json` fails the `credentials` check with the unreachable message, the network hint and the `retry-credentials` next step, with no sign-in or reconnect step, and leaves the stored connection in place.
- Missing: text (non-JSON) output; team-scoped credentials.
- Last reviewed: 2026-12-23

### GitHub user token refresh during a DevIntern sign-in outage

- Gap id: `e2e-relay-oauth-refresh-sign-in-outage-github`
- Surface: `devintern worker` and `worker doctor`; External dependency: relay, DevIntern sign-in server
- Status: `default`
- Evidence: `tests/local/worker-oauth-refresh-outage.test.ts`; `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-oauth-refresh-outage.test.ts` from `packages/e2e`. One queued task fails with `outcome_class` `environment` and the unreachable reason; no PR is attempted, the expired token reaches no API request, git gets no ambient or replacement credential, the connection keeps its refresh token without `needsReauth`, and doctor's `github-credential` row warns with the network hint.
- Observed (unconfirmed intent): git is still offered the expired stored access token, the agent runs and the branch is pushed, then the run fails with `pushed but PR creation failed`. The push works here because the remote is a local bare repository; real GitHub is expected to refuse an expired token, which was not tested. The test does not pin the push.
- Missing: an HTTPS remote that rejects the expired token; recovery after the outage.
- Last reviewed: 2026-12-23

### `worker connect gitlab` (offline): one managed hook, rotated by a second run

- Gap id: `e2e-relay-connect-gitlab`
- Surface: External dependency: relay GitLab registration, GitLab project hooks
- Status: `default`
- Evidence: `tests/local/worker-connect-gitlab.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. GitLab 19: access check, begin registration, hook create, hook test, and complete registration in that order; the hook has the relay's ingest URL, signing token, and note, merge request, and pipeline events; `relay.json` holds the route. A second run updates the same hook with the new registration's URL and secrets. GitLab 18: legacy secret token only, and the output says so
- Missing: the live contracts (a fake cannot detect real GitLab or relay drift; `tests/code/gitlab-relay.test.ts` is the live check); a hook test that really delivers to the ingest URL; the 400/422 fallback from a rejected signing token (unit-tested in `packages/code/tests/gitlab-webhook-admin.test.ts`); a remembered hook the user deleted or repurposed; several projects; gitlab.com; `--json`; `--takeover`; a relay that refuses the registration.
- Last reviewed: 2026-12-25

### `worker connect gitlab` refused (offline): low access or a failed hook test leaves no completed route

- Gap id: `e2e-relay-connect-gitlab-refused`
- Surface: External dependency: relay GitLab registration, GitLab project hooks
- Status: `default`
- Evidence: `tests/local/worker-connect-gitlab.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. A Developer token (the code-host token, used when `GITLAB_WEBHOOK_ADMIN_TOKEN` is unset) exits 1 naming Maintainer or Owner access, before any hook write or relay registration. A hook test answered with 422 exits 1, says polling stays enabled, sends no `complete-gitlab-registration`, and stores no route
- Missing: the live contracts, including GitLab's real error text for an untestable hook; no token at all; a relay failure while completing the registration.
- Observed (unconfirmed intent), not asserted: the code has no cleanup after a failed hook test. The hook just created stays in the project, its id is neither printed nor stored, and the next successful run creates a second hook beside it.
- Observed (unconfirmed intent), not asserted: when the hook test fails on a second run, the hook already points at the new registration that was never completed, while `relay.json` still lists the previous one as connected. Running connect again repairs it.
- Last reviewed: 2026-12-25

### `worker connect gitlab --disconnect` (offline): removes only the managed hook and its route

- Gap id: `e2e-relay-disconnect-gitlab`
- Surface: External dependency: relay GitLab registration, GitLab project hooks
- Status: `default`
- Evidence: `tests/local/worker-connect-gitlab.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Deletes the remembered hook, then sends `remove-gitlab-registration` for its registration and clears the route from `relay.json`; the user's own hook is unchanged. With the managed hook already deleted in GitLab (404), the command still removes the route and exits 0
- Missing: the live contracts; `--disconnect` with nothing connected; a GitLab error other than 404 on delete; a relay that refuses the removal after the hook is gone; several projects.
- Observed (unconfirmed intent), not asserted: after a successful `--disconnect` the last line still reads `All workspace GitLab projects are connected for relay delivery.`
- Last reviewed: 2026-12-25

### `worker connect --team` in a multi-team workspace (offline)

- Gap id: `e2e-relay-connect-team`
- Surface: External dependency: relay `register-source`, Linear webhooks, per-team credentials
- Status: `default`
- Evidence: `tests/local/worker-connect-team.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. Two Linear teams (`env_file` and namespaced `.env` keys): refusal without `--team`, each team's own key and connection, both owned in `worker status --json`; `--team` omitted with one Linear team
- Missing: the live Linear and relay contracts; `--team` with trackers other than Linear and with OAuth sign-in (stored tokens per team); inline `[teams.env]` credentials; `--team` with `--json`; an unknown team or one that uses another tracker (validation is in `worker-connect.test.ts`); a relay without team-scoped registrations; whether a worker then receives each team's events through these connections.
- Last reviewed: 2026-12-27

### `worker connect` on a tracker that already has the webhook (offline)

- Gap id: `e2e-relay-connect-existing-webhook`
- Surface: External dependency: relay `register-source`; Trello, Asana, and Linear webhooks; Azure DevOps service hooks
- Status: `default`
- Evidence: `tests/local/worker-connect-existing-webhook.test.ts`; `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`. For `trello`, `asana`, `linear --api-key`, and `azure-devops`: a second run exits 0, says "already registered", and creates nothing; a disabled webhook is repaired; an extra webhook for the same URL is named and kept. Linear's webhook always ends up with the secret the relay was last given. Azure DevOps after a half-failed run gets only the missing subscription. Paging, filtering by project and URL, and failed lookups are unit-tested in `packages/task-trackers/ensure-webhooks.test.ts`
- Missing: the live contracts. Undocumented by the providers and assumed: Trello's `active=true` re-enabling a webhook it disabled. Also assumed: the live relay returns the same ingest URL for a source, replaces Linear's secret, and keeps Asana's handshake secret when the source is registered again. `--json` and `--team` on the second run; a webhook created with another Trello or Asana token.
- Last reviewed: 2026-12-28

## Test notes

### Relay GitHub PR events (offline)

`tests/local/worker-relay-github-events.test.ts` starts a real
`devintern worker` against the loopback relay fake (`publishPullRequestEvent`)
and the fake GitHub (`providers/fake-github-worker-pulls.ts`), with Git mapped
onto a local bare repository. The seeded pairing lists the repository as
verified and `poll_interval = 3600`, so the pollers only run their startup
tick, before the work under test exists. The tests prove:

- a `pr.review_submitted` for the PR the worker opened starts one
  address-review run within 30 seconds, fast-forwards the branch, and reacts to
  the inline comment (a review left for 3 seconds with no envelope runs nothing);
- a `pr.comment_created` without a mention reads the comment and runs nothing;
  one with a mention by a user with push access runs once and pushes once;
- a redelivered `deliveryId` does nothing on GitHub and advances the cursor;
- after a restart the mention sweep re-reads the feed and does not run the
  relayed mention again. A later mention by a read-only user being refused
  shows that the sweep ran.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

No account or network access is needed.

### Relay `task.changed` delivery (offline)

`tests/local/worker-relay-task-events.test.ts` starts one real
`devintern worker` with fake Linear (`providers/fake-linear.ts`) as the tracker
and a loopback relay fake (`helpers/fake-relay.ts`) in place of the hosted
control plane. No relay account, Supabase session, Linear workspace, or network
access is required, and `worker connect` is never run. The test writes a fake
pairing into `<workspace>/state/code/relay.json` (`relayUrl`, `customerId`, and
a synthetic `drt_e2e…` token) and points `WORKER_RELAY_URL` at the fake.

The fake implements `GET /v1/events?cursor=<n>`: it returns buffered envelopes
with a `seq` above the cursor, holds empty long polls for up to a second, and
can answer the next N polls with a scripted 5xx. Its request log keeps the
cursor and a bearer-token-matched boolean, never the header value.

`[defaults].task_query` is a Linear title filter and `poll_interval = 3600`, so
Mode 1 polling only runs its startup tick. That tick finishes before the
eligible issue exists, so the relay is what triggers the run. The test proves:

- a `task.changed` envelope for the eligible issue produces exactly one
  implementation run (pushed `feature/<key>` branch, Linear state moved to In
  Progress, one implementation comment), and an envelope for a decoy that does
  not match `task_query` produces no run, branch, comment, or state change;
- the cursor advances to the last `seq`, and replaying the same `deliveryId`
  under a new `seq` does not run the task again;
- after a graceful restart, the first poll carries the persisted cursor (never
  `0`). That poll gets a scripted 503: the worker logs the 5s backoff, keeps
  running, retries with the same cursor, and then consumes a later envelope;
- every poll carried the bearer token, and neither it nor the fake Linear key
  appears in worker output.

Linear workflow states are committed to the fixture repo's base branch as
`.devintern-code/settings.json`, because the task child reads settings from
its worktree.

GitHub relay PR events have their own test (above). Not covered here: a new `deliveryId` for an unchanged task; and a later
poll sweep re-evaluating a task the relay already ran. Those last two rely on
the actioned marker, which is written only after a PR is created, and the local
bare remote exposes no code host.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Relay v2 GitLab code-host events (offline)

`tests/local/worker-relay-gitlab-events.test.ts` starts a real
`devintern worker` against the loopback relay fake (`helpers/fake-relay.ts`,
whose `publishCodeHostEvent` emits v2 envelopes with `codeHost` identity) and
the fake GitLab forge (`helpers/fake-gitlab-forge.ts`), fronted by
`helpers/gitlab-forge-proxy.ts`, which adds the project-membership lookup the
registered-MR poller uses to accept a reviewer. Git traffic to the forge URL is
rewritten onto a local bare repository. The relay pairing is seeded with
`helpers/relay-state.ts`, and the MR is registered directly in `agent_prs`.
`poll_interval = 3600` and the MR is registered only after the startup poll
tick, so only a relay envelope can start a job. The test proves:

- `change.feedback` for MR !1 starts address-review within 30 seconds: exactly
  one agent run whose prompt has the forge's reviewer comment, a new commit on
  the MR branch, one discussion reply, and the cursor advanced. Republishing
  the same `deliveryId` is skipped by relay dedupe before any forge request;
- a v1 envelope with `codeHost`, a `source`/`codeHost.provider` mismatch, a v2
  envelope with no `change`/`branch`/`headSha`, and v2 envelopes for an
  unregistered project or MR IID are acknowledged with no agent run and no
  forge request, and the valid envelope published after them still runs;
- `change.changed` for an MR whose branch conflicts with its target (with
  `[workspace].conflict_resolution = "auto"`) runs conflict resolution once:
  one push of the merged branch, after which it merges cleanly into the
  unchanged target. A second `change.changed` runs nothing;
- with `[workspace].ci_failure_fix = true` and the forge serving one pipeline
  and job for the MR head (`FakeGitlabCiFailure`), `ci.changed` (published
  with `FakeRelay.publishCiChanged`) while the pipeline passes reads the
  pipeline but no trace and runs nothing. After `FakeGitlabForge.setCiStatus`
  flips it to failed, the next `ci.changed` runs exactly one CI-repair agent
  whose prompt has the failed job name and trace, pushes one commit on top of
  the old head, and records a `ci_fix` run. A `ci.changed` for the pre-repair
  SHA reads only the new head's pipelines and runs nothing, and a replay of
  the failed envelope's `deliveryId` makes no forge request;
- a `ci.changed` that names the MR only by `ref.headSha` runs the same single
  CI repair;
- neither the relay token nor the forge token (raw or URL-encoded) appears in
  worker output or in any file under the fixture root.

Prerequisite: the built CLI only. No relay account, GitLab instance, or
network access is needed.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Relay v2 GitLab CI job shapes and `headSha`-only `change.changed` (offline)

`tests/local/worker-relay-gitlab-ci-jobs.test.ts` uses the same fixture as the
previous section, shared through `helpers/relay-gitlab-harness.ts`. The fake
forge's `FakeGitlabCiFailure` takes `allowFailure` for its main job and
`extraJobs` for more jobs in the same pipeline, each with its own status,
`allow_failure` flag, and trace. Job names and traces carry unique
`E2EPROMPTMARKER…` tokens, which the deterministic agent records when they
reach its prompt. The test proves:

- several failed jobs: two failed required jobs, one failed `allow_failure`
  job, and one passing job lead to exactly one CI repair. Its prompt has both
  required jobs' names and traces and nothing from the other two, only the two
  required traces are read, and one commit is pushed;
- `allow_failure` only: the pipeline is served as `failed` (GitLab itself
  usually reports such a pipeline as `success`, so `failed` is the stricter
  case: only a required failed job may start a repair). The worker reads the
  pipeline and its jobs, then runs nothing, pushes nothing, and writes nothing
  to the forge;
- `running` pipeline: `FakeGitlabForge.setCiStatus("running")` reads no trace
  and runs nothing. After it flips to `failed`, a new `deliveryId` for the same
  SHA runs exactly one repair;
- `change.changed` with only `ref.headSha` set to the conflicting MR's current
  head runs conflict resolution once. After the target branch moves again, one
  with an unrelated random `headSha` also runs it. This is observed behavior of
  the relay matcher, not confirmed intent;
- the relay stayed authorized, no relay or forge request went unrouted,
  neither token appears in worker output or fixture files, and the worker's
  `HTTP(S)_PROXY` (`helpers/recording-proxy.ts`, which refuses every request
  and bypasses only loopback) recorded no request. The shared harness applies
  that egress check to the tests in `worker-relay-gitlab-events.test.ts` too.

Prerequisite: the built CLI only.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `worker connect status` (offline)

`tests/local/worker-connect-status.test.ts` runs the built CLI in a workspace
made by `worker scaffold`, with a session file at
`<workspace>/state/code/.auth-session.json`. `helpers/supabase-redirect-preload.cjs`
(loaded through `BUN_OPTIONS`) rewrites the hardcoded Supabase origin onto
`providers/fake-supabase-auth.ts`, which accepts one fake JWT on
`GET /auth/v1/user`. `WORKER_RELAY_URL` points at `helpers/fake-relay.ts`, which
now also mints a relay token (`POST /v1/connect`, `issue-token`), takes a
scripted `/v1/status` body or error, and rejects a wrong bearer token there. The
test proves:

- signed in with no stored relay token: one token is minted and saved `0600`,
  and the output has the relay URL, customer and license source, this worker's
  label and id, worker count, upgrade notice, buffered envelopes, and both
  registration lines (team, buffered count, "served by this worker" against
  "served by <other label>");
- a stored token is reused, and an empty registration list prints
  `No registrations yet. Run: devintern worker connect`;
- a rejected relay token (401) and a failing status endpoint (503) exit 1 with
  `Relay status failed:`;
- with no session file, and with a session Supabase rejects, the command exits 1
  naming `devintern worker login` and the relay receives nothing. Without a
  session, `--json` exits 2 with `code: "not_signed_in"`;
- no access, refresh, or relay token (raw or URL-encoded) appears in stdout,
  stderr, or any fixture file other than the session and `relay.json`, and the
  refusing proxy (`helpers/recording-proxy.ts`) records no request.

Prerequisite: the built CLI only. No account, relay, or network access.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `worker connect trello`, `asana`, and `azure-devops` (offline)

`tests/local/worker-connect-trackers.test.ts` runs the built CLI in a workspace
made by `worker scaffold` with a stored session, checked against
`providers/fake-supabase-auth.ts`. `helpers/fake-relay.ts` (option `sources`)
accepts `register-source`, returns a per-registration ingest URL plus a
`source` registration, and serves that URL. The tracker fakes add the webhook
routes: `providers/fake-trello-webhooks.ts` probes the callback with `HEAD`,
`fake-asana-webhooks.ts` posts `X-Hook-Secret` and requires the echo (both
through `fake-webhook-probe.ts`, loopback targets only), and
`fake-azure-devops-hooks.ts` serves the project lookup and subscriptions.
`helpers/azure-devops-redirect-preload.cjs` sends `https://dev.azure.com` to the
Azure DevOps fake. For each tracker the test proves:

- success, in text and `--json`: exit 0, one `register-source` with that
  source, this worker's id, and a valid bearer; the webhook (or both
  `workitem.created` and `workitem.updated` subscriptions) targets exactly the
  returned ingest URL, Trello's `idModel` being the 24-character id resolved
  from the short URL id; the success line names every created id; `relay.json`
  lists the source;
- with the tracker variables unset: exit 1 naming all of them, no
  `register-source`, and no tracker request. Observed: the sign-in check, relay
  token mint, and worker registration still happen first;
- a tracker API error: exit 1 with `<Tracker> connect failed: …`, and the
  relay source stays registered;
- no unrouted relay or tracker request, the refusing proxy records nothing, no
  tracker credential (raw, URL-encoded, or the Basic form) appears in output or
  any fixture file, and no session or relay token appears outside its store.

Prerequisite: the built CLI only. No account, board, project, or network
access.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `worker connect linear --api-key` and `jira --api-token` (offline)

Both live in `tests/local/worker-connect-trackers.test.ts` and reuse the fixture
described in the previous section. `providers/fake-linear.ts` answers
`webhookCreate` through `providers/fake-linear-webhooks.ts`, which records each
mutation's input and `Authorization` header and can answer `success: false` or a
GraphQL authentication error; `LINEAR_API_URL` points at the fake. `FakeRelay`
keeps each source's signing secret out of its registration log
(`sourceSecret(ingestUrl)`) and can refuse `register-source`
(`rejectSourceRegistrations`). Secrets are compared as booleans, so a failing
assertion does not print them.

Prerequisite: the built CLI only. No account, Linear workspace, Jira site, or
network access.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `worker connect --team` and a second connect (offline)

Both reuse `helpers/connect-fixture.ts`. A tracker that sets
`persistentSources` gets a relay that returns the same ingest URL for the same
source and team and lists every registered source.

- `tests/local/worker-connect-team.test.ts`: with two Linear teams,
  `connect linear --api-key` without `--team` exits 1, names both, and sends
  nothing to the relay or Linear. With `--team`, the webhook is created with
  that team's key (never the other's or the shell's), only that team is
  recorded, the files holding the configuration and keys are unchanged, and
  after both connects `worker status --json` lists both as owned with no
  conflicts. With one Linear team, `--team` can be left out.
- `tests/local/worker-connect-existing-webhook.test.ts`: the same
  `connect trello`, `asana`, `linear --api-key`, or `azure-devops` command
  repeated. The Trello and Asana fakes refuse a duplicate (`refuseDuplicates`,
  off by default). The second run exits 0 and keeps the webhook, whose ingest
  URL still answers; a disabled one is repaired; an added duplicate is named
  and kept; no credential is printed.

Prerequisite: the built CLI only. No account or network access.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### `worker connect gitlab` (offline)

`tests/local/worker-connect-gitlab.test.ts` runs the built CLI in
`helpers/connect-fixture.ts`, the workspace, session, relay, and refusing proxy
it shares with `worker-connect-trackers.test.ts`.
`providers/fake-gitlab-hooks.ts` serves GitLab's version, project access, and
project hooks routes for one project. It checks `PRIVATE-TOKEN` and the access
level behind it, records hook writes in order, and starts with a hook the user
made. Every test checks that this hook is unchanged and was never written to.

The test file scripts the relay's three GitLab registration actions through
`FakeRelay`'s `connectActions`. GitLab requests and relay actions go to one
timeline, which is how the order across the two services is asserted. The admin
token, code-host token, signing token, and legacy secret are generated per run,
compared as booleans, and must not appear (raw or URL-encoded) in output or in
any fixture file, `relay.json` included. The session and relay tokens may appear
only in their own stores.

Prerequisite: the built CLI only. No account, GitLab project, or network access.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Relayed Sentry events and registration (offline)

Three Sentry paths share one loopback pattern: the monitor keeps the default
sentry.io `base_url` (relayed events only match sentry.io monitors), and
`helpers/sentry-redirect-preload.cjs` sends `https://sentry.io` and
`https://<region>.sentry.io` to `FakeSentryServer` when `E2E_SENTRY_API_URL` is
a loopback URL. `FakeRelay.bufferSentryEvent` buffers `source: "sentry"`
envelopes with any of `org`, `project`, `issueId`, and `installation`.
`helpers/sentry-installation.ts` seeds and reads `credentials/sentry.json`
(0600) and never returns tokens. Prerequisite: `bun run --filter @getdevintern/code build`.
Run with `bun test tests/local/worker-relay-sentry-events.test.ts` or
`tests/local/worker-connect-sentry-register.test.ts` from `packages/e2e`.

- `worker-relay-sentry-events.test.ts`, issue events: a worker with
  `poll_interval = 3600` and `min_occurrences = 5` reads two issues at startup
  (both below the threshold, no run). The test raises one issue's count, then
  buffers an `issue.created` for another project and three events for the
  watched one. It proves one extra read, timestamped within 20s of buffering
  (the acquirer waits 5s), one run for the issue above the threshold, none for
  the other, and the verbose `ignoring Sentry event for unwatched project` line.
  The worker authenticates with `SENTRY_AUTH_TOKEN`; the tests need no relay or
  Sentry account.
- `worker-relay-sentry-events.test.ts`, uninstall: see the row above. The
  worker needs a task source to start, so an idle monitor with its own token is
  configured; the installation file is re-seeded between the id-only and
  organization-only deletions.
- `worker-connect-sentry-register.test.ts`: runs the built CLI
  (`worker connect sentry --org e2e-org --project e2e-project`) three times
  against the fakes above plus `FakeSupabaseAuth` (the session is checked at
  `/auth/v1/user`). The relay's `connectActions` hook records each
  `register-sentry-app` and `sentry-oauth-start` body and scripts its answer.
  `FakeSentryServer` gained `GET /api/0/organizations/<org>/projects/` for the
  project check. Output and request bodies are checked for the Sentry tokens,
  and the recording proxy must see no request.

### Sentry integration token refresh (offline)

`tests/local/worker-sentry-token-refresh.test.ts` runs five scenarios, each a fresh worker, through `helpers/sentry-refresh-worker.ts` (`SentryRefreshRig`): `FakeRelay` with `accessToken` and a `connectActions` hook that records each `sentry-oauth-refresh` body and returns the scripted answer, `FakeSupabaseAuth` for the stored DevIntern session, `FakeSentryServer` behind the sentry.io redirect, and a refusing recording proxy. The seeded installation comes from `writeSentryInstallations` (now accepting `expiresAt`, `needsReauth`, `recoveryCheckedAt`); `readSentryInstallationDetails` returns flags, `expiresAt`, the file mode, and SHA-256 digests of the stored tokens, never the tokens. The monitor polls once at startup (`poll_interval = 3600`); later polls are requested with a relayed `issue.created` event, and "no request" checks wait 9s after delivery (the acquirer waits 5s). Prerequisite: the built CLI only.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/worker-sentry-token-refresh.test.ts
```

### OAuth refresh during a sign-in outage (offline)

`tests/local/worker-oauth-refresh-outage.test.ts` seeds an expired tracker or
GitHub token and an expired DevIntern session, then stops `FakeSupabaseAuth`
(`goDown`, later `comeUp` on the same port) so connections are refused.
`withJiraOAuthWorker` and `withGitHubOAuthWorker` take `expiredSession`, which
also preloads `helpers/fast-auth-backoff-preload.cjs`. It proves that the
outage reads as temporary for the Jira worker (which then recovers without a
restart), for `worker doctor` (Jira, Linear, GitHub) and for a GitHub run.
Prerequisite: the built CLI only.

```sh
bun run --filter @getdevintern/code build
cd packages/e2e && bun test tests/local/worker-oauth-refresh-outage.test.ts
```

### GitLab relay (live)

The separate opt-in `test:e2e:gitlab-relay` suite uses the **deployed** relay.
It installs a real managed project hook, proves review feedback arrives with
normal polling effectively disabled, verifies MR-close unwatching, and checks
that `--disconnect` removes the managed hook and stops deliveries. It needs a
signed-in Supabase session (`E2E_RELAY_AUTH_SESSION`, or the local
`~/.devintern/state/code/.auth-session.json`), an entitled account, and the
local GitLab container. It writes a temporary hook and relay route, then removes
both in cleanup. Run it with:

```sh
bun run --filter @devintern/e2e test:e2e:gitlab-relay
```

CI must provide `E2E_RELAY_AUTH_SESSION` explicitly; the suite is not part of
PR CI.
