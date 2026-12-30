# Linear tracker e2e coverage

Scope: Linear: the offline GraphQL fake lifecycle and worker polling through `updatedAt` deltas. Relay `task.changed` delivery against the same fake lives in [relay.md](relay.md).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Linear: offline fake key/`--query`, workflow state, comment, decoy isolation

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-linear-fake.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live team/project lifecycle, live estimation, attachment uploads.
- Last reviewed: 2026-11-18

### Offline fake Linear server (default lifecycle)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-linear-fake.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live team/project lifecycle, live estimation, attachment uploads.
- Last reviewed: 2026-11-18

### Linear worker polling: `updatedAt.gt` delta, pickup, `(key, updated)` dedupe, re-arm, cursor restart

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-polling.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live Linear filter semantics; actioned-PR gate (no PR on a bare remote).
- Last reviewed: 2026-11-17

### Linear: `--estimate` native estimate field, estimation comment, re-estimation

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-linear-estimation.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear estimation (team estimate scales, real `IssueUpdateInput`/`CommentUpdateInput` validation); the worker `[[estimations]]` schedule is covered by [Linear: scheduled `[[estimations]]` sweep](#linear-scheduled-estimations-sweep-gap-e2e-tracker-linear-scheduled-estimation).
- Last reviewed: 2026-11-20

### Linear: scheduled `[[estimations]]` sweep (gap `e2e-tracker-linear-scheduled-estimation`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-scheduled-estimation.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear estimation (team estimate scales, real `IssueFilter` and `IssueUpdateInput.estimate` validation); cron-expression schedules for a Linear entry (interval only).
- Last reviewed: 2026-11-20

### Linear worker dependency gate: "blocks" relations hold a polled issue until the blocker is completed or canceled (gap `e2e-tracker-linear-dependency-gate`)

- Surface: External dependency: Linear dependency links
- Status: `default`
- Evidence: `tests/local/worker-linear-dependencies.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear relation payloads (the fake models `inverseRelations` as `LinearClient.getIssueBlockers` selects it); a blocker the worker implemented itself (merged/stacked rules); the `blocked` verdict; re-check backoff timing (every release is followed by an edit); more than 100 relations (the client reads `first: 100`).
- Last reviewed: 2026-11-21

### Linear blocker read failure fails closed (gap `e2e-tracker-linear-blocker-read-fail-closed`)

- Surface: External dependency: Linear dependency links
- Status: `default`
- Evidence: `tests/local/worker-linear-dependencies.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Network-level failures (connection refused, timeouts); a failing gate state DB (the "could not evaluate" path).
- Last reviewed: 2026-11-21

### Linear worker: polled issue opens an MR, moves to the review workflow state, and is skipped as PR-actioned (gap `e2e-tracker-linear-post-pr-actioned`)

- Surface: `devintern worker` surface; External dependencies: Linear API (In Review), GitLab merge-request API
- Status: `default`
- Evidence: `tests/local/worker-linear-gitlab-pr.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear workflow-state lookup and `issueUpdate` permissions; live GitLab MR creation; GitHub and Bitbucket forges; labels on the Linear MR path.
- Observed (unconfirmed intent): after an edit re-arms the issue, the re-run opens a second MR from `feature/<key>-attempt-2` instead of continuing on the first MR (same as the Jira PR path). The test asserts only that no two MRs share a source branch and the first MR is unchanged.
- Last reviewed: 2026-11-29

### Linear worker: a `pr_status` the tracker cannot apply degrades to the local actioned marker (gap `e2e-tracker-linear-post-pr-transition-failure`)

- Surface: `devintern worker` surface; External dependency: Linear API (workflow state lookup by name)
- Status: `default`
- Evidence: `tests/local/worker-linear-gitlab-pr.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Other transition failures (permission errors, transient HTTP 5xx or GraphQL errors from `issueUpdate`); an edit re-arming the issue after a failed transition.
- Last reviewed: 2026-11-29

### Linear agent session: relay task.delegated runs the issue and reports activities, plan, PR link and started state (offline)

- Surface: External dependency: Linear Agent API + DevIntern relay
- Status: `default`
- Evidence: `tests/local/worker-linear-agent-session.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear Agent API (GraphQL `agentActivityCreate`, `agentSessionUpdate`, `delegate`) and the live relay envelope; envelope `guidance` and `promptContext` reaching the agent prompt (only sent, not asserted); a `LINEAR_API_KEY`-only delegation (no session activities). Replies that are not a stop are the three `e2e-tracker-linear-session-reply-*` rows.
- Last reviewed: 2026-12-22

### Linear agent session: a stop signal from task.prompted halts the running run (offline)

- Surface: External dependency: Linear Agent API + DevIntern relay
- Status: `default`
- Evidence: `tests/local/worker-linear-agent-session.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear prompt activities and their `signal` field; the "cannot stop this run" wording (a stop while the run has already started its agent is not distinguished here); a stop for a queued, not yet started delegation. A stop during publishing is covered by the three rows at the end of `## Coverage`.
- Last reviewed: 2026-12-19

### Linear OAuth: `worker connect linear` round trip through the relay, then the worker polls with the stored token (gap `e2e-tracker-linear-oauth-connect`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-oauth.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear consent page, token exchange, and relay action contract; `--complete` with a pasted callback address, the browser-waiting form, a denied or expired authorization, and `--team` connections.
- Last reviewed: 2026-12-10

### Linear OAuth: expired access token refreshed through the relay during worker polling (gap `e2e-tracker-linear-oauth-token-refresh`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-oauth.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live Linear refresh-token rotation; a transient relay failure inside the refresh margin; concurrent refreshes from several processes (unit-tested only).
- Last reviewed: 2026-12-10

### Linear OAuth: revoked grant marks the credential for re-authorization (gap `e2e-tracker-linear-oauth-revoked-grant`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-oauth.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: The live status and error body the relay returns for a revoked grant (the fake answers `400 {"error":"invalid_grant"}`); reconnecting afterwards; a revoked access token that has not reached its expiry.
- Last reviewed: 2026-12-10

### Linear: issue attachments and embedded uploads download to the output dir with the credential pinned to uploads.linear.app (gap `e2e-tracker-linear-attachment-auth-pinning`)

- Surface: External dependency: Linear uploads host (`uploads.linear.app`)
- Status: `default`
- Evidence: `tests/local/tracker-linear-attachments.test.ts`, `bun run --filter @devintern/e2e test`. The production tracker client (from source, in a child process) covers download, credential pinning, redirect, and path confinement over loopback HTTP; the built CLI run covers the same fetches, the files saved under the task's `attachments` dir, and the agent input referencing them.
- Missing: Live Linear upload URL shapes and signed-URL redirects; an upload embedded only in a comment through the built CLI (unit-tested); worker runs (same pipeline, not run).
- Last reviewed: 2026-12-11

### Linear agent session: stop while the merge request is being created leaves the merge request (gap `e2e-tracker-linear-stop-pr-left-as-is`)

- Surface: External dependency: Linear Agent API + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-agent-session.test.ts` ("stop while the merge request is being created leaves the merge request"), `bun run --filter @devintern/e2e test`
- Missing: Live Linear and GitLab; the same stop against GitHub or Bitbucket creates (unit-tested); a stop before the create request is sent is the push-in-flight row below. Which side wins when the MR create is cancelled before the forge answers is not asserted: the fake creates the MR on arrival.
- Last reviewed: 2026-12-19

### Linear agent session: stop while the branch push is in flight reports the pushed branch and no merge request (gap `e2e-tracker-linear-stop-branch-pushed`)

- Surface: External dependency: Linear Agent API + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-agent-session.test.ts` ("stop while the branch push is in flight reports the pushed branch"), `bun run --filter @devintern/e2e test`
- Missing: Live Linear and GitLab; a push that is stopped before it lands (the answer then says no pull request was opened and does not name a branch); the late shutdown check right before the create request is not isolated from the stop killing the process during the push.
- Last reviewed: 2026-12-19

### Linear agent session: stop with a failing open-MR lookup says it could not check (gap `e2e-tracker-linear-stop-lookup-failed`)

- Surface: External dependency: Linear Agent API + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-agent-session.test.ts` ("stop with a failing merge request lookup says it could not check"), `bun run --filter @devintern/e2e test`
- Missing: A lookup that hangs past the 10 second limit (that answer also says the push could not be checked); a failing branch read; live GitLab error shapes.
- Last reviewed: 2026-12-19

### Linear agent session: a reply after the merge request is open is applied to it once (gap `e2e-tracker-linear-session-reply-applied`)

- Surface: External dependency: Linear Agent API + DevIntern relay + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-session-reply.test.ts` ("a reply after the merge request is open is applied to it once and answered"), `bun run --filter @devintern/e2e test`
- Missing: Live Linear prompt activities and relay envelope; GitHub pull requests (the same handler, unit-tested); a reply whose feedback run fails (the `error` activity).
- Last reviewed: 2026-12-22

### Linear agent session: a reply during an unfinished run is queued and applied afterwards (gap `e2e-tracker-linear-session-reply-queued`)

- Surface: External dependency: Linear Agent API + DevIntern relay + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-session-reply.test.ts` ("a reply during an unfinished run is queued and applied once after its merge request opens"), `bun run --filter @devintern/e2e test`
- Missing: Live Linear and relay; several queued replies and their order; a worker restart with a reply still queued.
- Last reviewed: 2026-12-22

### Linear agent session: a reply with nothing to change is explained (gap `e2e-tracker-linear-session-reply-nothing-to-change`)

- Surface: External dependency: Linear Agent API + DevIntern relay + GitLab merge request API
- Status: `default`
- Evidence: `tests/local/worker-linear-session-reply.test.ts` ("a reply on an issue with no run and no open change is explained and starts nothing"), `bun run --filter @devintern/e2e test`
- Missing: Live Linear and relay; a merged or closed merge request; a pull request on a code host replies cannot be applied to (Bitbucket).
- Last reviewed: 2026-12-22

### Linear worker: a failed poll keeps the change (gap `e2e-tracker-linear-poll-errors`)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-linear-poll-errors.test.ts` (`bun test tests/local/worker-linear-poll-errors.test.ts`)
- Missing: Live Linear error shapes (the fake models them, so provider drift goes undetected); a real HTTPS proxy refusing the tunnel; retry backoff without a `Retry-After` header (`Retry-After` waits are the `e2e-tracker-linear-long-retry-after` and `e2e-tracker-linear-short-retry-after` rows).
- Last reviewed: 2026-12-27

### Linear worker: second page of a poll fails (gap `e2e-tracker-linear-partial-page-error`)

- Surface: `devintern worker` surface
- Status: `blocked`
- Evidence: none. `LinearClient.searchIssues` (`packages/task-trackers/src/clients/linear.ts`) sends one `issues(filter, first: 50)` query without `after` or `pageInfo`, so a poll has no second page to fail.
- Missing: Everything in the gap. Prerequisite: the product pages the issue search. Until then, a poll reads at most the first 50 matches.
- Last reviewed: 2026-12-27

### Linear worker: a `Retry-After` above 60 seconds fails the poll at once (gap `e2e-tracker-linear-long-retry-after`)

- Surface: `devintern worker` surface; External dependency: Linear API rate limiting
- Status: `default`
- Evidence: `tests/local/worker-linear-poll-errors.test.ts` (`bun test --timeout 30000 tests/local/worker-linear-poll-errors.test.ts`)
- Missing: Linear's real rate-limit status, body and headers (modeled, so drift goes undetected); the exact 60-second boundary (unit-tested only); a long wait on a mutation or an issue read; the same limit through the Trello, Jira, GitHub and GitLab clients.
- Last reviewed: 2026-12-30

### Linear worker: a short `Retry-After` is waited out and the poll succeeds (gap `e2e-tracker-linear-short-retry-after`)

- Surface: `devintern worker` surface; External dependency: Linear API rate limiting
- Status: `default`
- Evidence: `tests/local/worker-linear-poll-errors.test.ts` (`bun test --timeout 30000 tests/local/worker-linear-poll-errors.test.ts`)
- Missing: Linear's real rate-limit status, body and headers (modeled, so drift goes undetected); the HTTP-date form of a short wait; a short wait repeated until the retries run out.
- Last reviewed: 2026-12-30

## Tracker plan status

### Linear

- Default `test`: yes (offline fake)
- Opt-in suite: none
- Notes: Fake lifecycle: key/`--query`, workflow state, comment, decoy isolation. Worker polling, relay `task.changed` delivery, CLI `--estimate`, and the scheduled `[[estimations]]` sweep are offline too. Live Layer 2 team/project lifecycle, live estimation, and attachments remain future work.
- Last reviewed: 2026-11-20

## Layer 3 fake (implemented)

`providers/fake-linear.ts` serves a strict Linear GraphQL subset on
`127.0.0.1:0` and owns one team, its workflow states, issues, labels, and
markdown comments in memory. `tests/local/tracker-linear-fake.test.ts` seeds an
expected issue plus a decoy outside the selector, writes per-team statuses into
`.devintern-code/settings.json`, and runs the production Linear client through
the built CLI for both explicit-key and JSON IssueFilter `--query` selection.
State is read back through the fixture rather than CLI stdout. The fixture sets
`TASK_TRACKER=linear`, a synthetic `LINEAR_API_KEY`, and
`LINEAR_API_URL=http://127.0.0.1:<port>/graphql`.

Operations covered:

- `IssueById` (identifier/UUID lookup with the full issue-detail field set)
- `IssueComments` (markdown bodies, fixed advancing timestamps)
- `TeamStates` (workflow state ids and names)
- `CommentCreate` (markdown comment bodies)
- `CommentUpdate` (`input.body` only; rewrites the comment in place, keeps
  its id and `createdAt`, and advances its and the issue's `updatedAt`)
- `IssueUpdate` (`stateId`, plus `estimate`/`labelIds`/title/description fields)
- `SearchIssues` (JSON IssueFilter with `title`/`description` string
  conditions, `state.name`/`team.key` equality, `updatedAt`
  `gt`/`gte`/`lt`/`lte` date bounds, and `and`/`or`, plus plain-text title
  contains); every request is recorded in `searchRequests`
- `IssueById` selecting `inverseRelations(first: 100) { nodes { type issue
{ identifier state { name type } } } }` (the `getIssueBlockers` query,
  matched exactly): answers from relation fixtures (`addRelation`), records
  every read in `blockerRequests`, and can fail on demand
  (`setBlockerFailure("graphql-error" | "http-500")`)

`tests/local/worker-linear-polling.test.ts` drives the worker daemon against
the same fake (with `clock: "wall"` so `updatedAt` falls inside the detector's
real-time window). It pins the change detector's bare
`{"updatedAt":{"gt":"<cursor - 5m>"}}` request, status-query pickup and re-arm,
`(key, updatedAt)` dedupe for an unchanged ready issue, and reuse of the saved
cursor after a graceful restart on the same queue DB.

The fake also records answered operation names in `operations` (names only),
so a worker test can tell when a poll tick has already read its state.
`tests/local/worker-relay-task-events.test.ts` uses that to drive a worker
whose `task_query` is a JSON IssueFilter through the loopback relay fake
(`helpers/fake-relay.ts`); see [relay.md](relay.md).

Any other operation or malformed payload returns a diagnostic GraphQL error and
is recorded in `unexpectedOperations`, which both scenarios assert is empty.
Live Layer 2 coverage — real team/project lifecycle, live estimation, and attachment
uploads — remains future work; there is intentionally no live Linear suite.

## Test notes

### Offline fake Linear server

The same default suite also includes an in-process Linear GraphQL fake
(`providers/fake-linear.ts`), so the built CLI exercises the Linear tracker
lifecycle without a Linear workspace, token, or network access.
`tests/local/tracker-linear-fake.test.ts` skips only when the built CLI is
absent.

The fake binds `127.0.0.1:0` on a single `POST /graphql` endpoint, accepts any
`Authorization` header without logging it, and serves one in-memory team with
Todo/In Progress/In Review workflow states, issues, labels, and markdown
comments. It implements only the operations the product calls: `IssueById`,
`IssueComments`, `TeamStates`, `CommentCreate`, `CommentUpdate`, `IssueUpdate`, and
`SearchIssues` (filters on `title`/`description`, `state.name`, `team.key`,
and `updatedAt` comparators; anything else is rejected). Any other operation
or malformed payload returns a diagnostic GraphQL error and fails the test through `unexpectedOperations`.

The fixture supplies `TASK_TRACKER=linear`, a synthetic `LINEAR_API_KEY`, and
`LINEAR_API_URL=http://127.0.0.1:<port>/graphql`; no environment variable is
inherited. Two scenarios run the production Linear client through explicit-key
and JSON IssueFilter `--query` selection against a seeded issue and a decoy
outside the selector. Read-back goes through the fake fixture, not CLI stdout:
the pushed `feature/<key>` branch and exact `src/greeting.ts` diff, the run
record, the configured workflow state, surviving unrelated labels, the
implementation summary comment, delivery of the seeded description/comment
markers to the deterministic agent, and an untouched decoy. The local bare Git
remote is the code host; no PR, GitHub token, or model credentials are required.

### Linear worker polling

`tests/local/worker-linear-polling.test.ts` runs the built `devintern worker`
daemon with `tracker = "linear"`, a status-based JSON IssueFilter
`task_query` (team key plus the `Todo` state), `poll_interval = 1`, the
deterministic agent, and a local bare remote, against the same in-process
Linear fake (`LINEAR_API_URL` points at loopback; `NO_PROXY` covers loopback).
It records every `SearchIssues` request the fake receives and asserts:

- the first tick evaluates the user's query directly (no cursor yet), picks up
  the one ready issue, pushes `feature/<key>`, writes a run record and the
  implementation comment, and moves the issue to In Progress; a Backlog decoy
  is never touched;
- later ticks send the bare change-detector filter
  `{"updatedAt":{"gt":"<ISO>"}}`, whose bound is the previous tick's detection
  time minus the 5-minute `DELTA_LOOKBACK_MS`;
- idle polls start no run, moving a Backlog issue to `Todo` runs it exactly
  once, and after a graceful stop/start on the same queue DB the first request
  is the delta built from the saved cursor;
- with `--skip-comments` (no tracker writes) an unchanged ready issue keeps
  matching the query yet is skipped by the no-PR actioned marker across polls
  and the restart, and a human description edit (new `updatedAt`) runs it once
  more.

The fake runs with `clock: "wall"` so its `updatedAt` stamps fall inside the
detector's real-time window. No prerequisites beyond the built CLI; the test
skips when `packages/code/dist/index.js` is absent. Run it alone with
`bun test tests/local/worker-linear-polling.test.ts` from `packages/e2e`.

### Linear worker poll errors

`tests/local/worker-linear-poll-errors.test.ts` runs the built
`devintern worker` daemon against the Linear fake with
`searchFailures.set(...)`, for four cases: an empty 403, HTTP 200 with
`data: null` and GraphQL `errors`, `RATELIMITED` (HTTP 429), and
`RATELIMITED` on the task query only, after the delta query has answered. Each
case proves:

- one ready issue runs before the failure (positive control);
- an issue moved to `Todo` during the failure starts no run across three
  further failed polls, the worker stays up, and its log gives the reason
  without the API key;
- the saved cursor does not move, and every delta query up to the first one
  after recovery asks from it. The 15-minute lookback would otherwise hide a
  wrongly advanced cursor;
- after recovery the new issue runs once, the earlier one (which still matches
  the query) does not run again, and the cursor advances.

These four run with `DEVINTERN_FETCH_MAX_RETRIES=0`. The other cases leave it
unset, so the default retries are active:

- a 429 with `Retry-After: 3600`, and one with an HTTP date an hour ahead, pass
  the same checks as above. Each answered search also logs its own failed tick,
  so nothing is waited on or retried;
- one 429 with `Retry-After: 2`: the same search arrives again no earlier than
  about 2 seconds later, no tick fails, and the issue that became ready runs
  once.

Linear's real rate-limit status, body and headers are modeled by the fake, so
these tests cannot detect drift. Every case uses a refusing recording proxy
that must see no request. Prerequisites: Git and a built CLI
(`bun run --filter @getdevintern/code build`); the tests skip without it. Run
with `bun test --timeout 30000 tests/local/worker-linear-poll-errors.test.ts`
from `packages/e2e`.

### Linear `--estimate`

`tests/local/tracker-linear-estimation.test.ts` runs the built
`devintern <key> --estimate` (and `--query <IssueFilter> --estimate`) against
the same in-process Linear fake with the deterministic agent in `estimate`
mode and a local bare remote. Linear estimation writes the native `estimate`
field (`IssueUpdate` with `input.estimate`), so no story-points settings are
needed. Read-back goes through the fake (`getEstimate`, `listComments`,
answered `operations`), not CLI stdout. It asserts:

- the issue's `estimate` equals the agent's points, exactly one comment
  carries the `Automated Story Points Estimation` marker,
  `estimation-result.json` is written, the run record has origin `estimate`,
  and a decoy issue is untouched;
- an unchanged issue is skipped without an agent attempt; after a human
  description edit (new `updatedAt`) the next run re-estimates and rewrites
  the same comment through exactly one `CommentUpdate` (same id, new body, new
  estimate), and a further no-change run is skipped (the estimation's own
  writes are not treated as a user change);
- an issue created less than 24 hours ago (fake `clock: "wall"`) is skipped:
  no agent call, no `IssueUpdate`, no comment, no run record;
- `--skip-comments` with `--query` selection writes the field without
  `CommentCreate`, and a repeat run is a no-op through the persisted
  estimation state;
- every scenario leaves the workspace on the base branch with a clean tree,
  pushes no `feature/<key>` branch to the bare remote, and records no
  unexpected GraphQL operation.

No prerequisites beyond the built CLI; the test skips only when
`packages/code/dist/index.js` is absent. Run it alone with
`bun test tests/local/tracker-linear-estimation.test.ts` from `packages/e2e`.

### Linear scheduled `[[estimations]]` sweep

`tests/local/worker-linear-scheduled-estimation.test.ts` runs the built
`devintern worker` daemon with `tracker = "linear"`, the deterministic agent
in `estimate` mode, a local bare remote, and one `[[estimations]]` entry
(`interval = "15m"`, `query` = a JSON IssueFilter on a per-run title marker)
against the in-process Linear fake. Instead of waiting out the interval, the
test stops the worker, moves the durable `estimation:<id>` schedule row into
the past, and starts it again. It asserts:

- the first start only registers the schedule (`interval:15m`, no run, no
  Linear request);
- a due sweep sends one `SearchIssues` with the configured filter, sets the
  native `estimate` and posts exactly one estimation comment on each of the two
  matching issues, records one `estimate`-origin run per issue attributed to
  the estimation id (no branch, repo, or PR), and advances the schedule
  cursor; a decoy with the marker only in its description is never selected,
  and a matching issue created "now" (fake `setNow`) is skipped as `< 24h`;
- a second due sweep with unchanged issues re-queries Linear but spawns no
  agent, writes nothing, and keeps each comment id;
- after a human edit to one issue, a third sweep re-estimates only that issue
  (one `IssueUpdate`, one `CommentUpdate` rewriting the same comment with the
  new points) and skips the other;
- the bare remote and seed checkout stay at the fixture commit, no task
  worktree is left behind, and no unexpected GraphQL operation is recorded.

No prerequisites beyond the built CLI; the test skips only when
`packages/code/dist/index.js` is absent. Run it alone with
`bun test tests/local/worker-linear-scheduled-estimation.test.ts` from
`packages/e2e`.

### Linear worker dependency gate

`tests/local/worker-linear-dependencies.test.ts` runs the built
`devintern worker` daemon with `tracker = "linear"`, a status-based
`task_query` (team key plus `Todo`), `poll_interval = 1`, tracker writes on,
the deterministic agent, and a local bare remote, against the in-process
Linear fake with relation fixtures. Held-back issues are read through
`devintern worker queue --json --workspace <path>`. It proves:

- an issue with a `blocks` relation from an `In Progress` (`started`) issue is
  held across several gate evaluations: no run record, agent call, state
  change, comment, branch, or `updatedAt` change, and the queue lists it as a
  `tracker` item with `dependencyState: "waiting"`, `dependsOn` equal to the
  blocker alone, and the reason `<blocker> not done (In Progress)`;
- open `related` and `duplicate` relations on the same issue are not
  dependencies: they are absent from `dependsOn` and do not hold the issue;
- moving the blocker to a `completed` state, or (second scenario) a
  `canceled` state, then editing the dependent runs it exactly once and
  removes it from the queue;
- a blocker read answered with a GraphQL error (HTTP 200 with `errors`) or
  HTTP 500 keeps the issue waiting with `could not read <key>'s blockers from
linear: …` and never starts it; once the fake recovers, an edit runs it once.

No prerequisites beyond the built CLI; the test skips only when
`packages/code/dist/index.js` is absent. Run it with
`bun run --filter @devintern/e2e test`, or alone with
`bun test tests/local/worker-linear-dependencies.test.ts` from `packages/e2e`.

### Linear worker PR path through a GitLab forge

`tests/local/worker-linear-gitlab-pr.test.ts` runs the built `devintern worker`
daemon with `tracker = "linear"`, a `task_query` that matches the issue's
description marker in every workflow state (so only the actioned gate can stop
a re-run), `poll_interval = 1`, `--create-pr --skip-clarity-check` with tracker
writes on, and the Linear workflow states committed in
`.devintern-code/settings.json`. The repo remote is a loopback GitLab project
(`helpers/fake-gitlab-forge.ts` with MR creation, wired through
`helpers/tracker-forge-pr.ts`), and a refusing recording proxy is the HTTP(S)
proxy. Per-test random tokens are used for Linear and the forge.

The first test proves:

- the polled issue gets exactly one MR from `feature/<key>` to the default
  branch with the agent's change; the fake records the `In Progress` then
  `In Review` workflow-state writes and one implementation comment; the run
  record's `pr_url` and the `agent_prs` row are the MR URL; the actioned
  marker is the PR-created one (`transitioned = 1`,
  `transition_status = In Review`);
- later ticks log `skipping <key> (already actioned; no change since the PR)`
  with no second run, MR request, or comment;
- a description edit runs the issue exactly once more, no two MRs share a
  source branch, the first MR is unchanged, and the issue ends PR-actioned in
  `In Review`;
- the forge, the Linear fake, and the proxy saw no unexpected or
  unauthenticated requests, and neither token appears in worker output,
  posted bodies, or files under the fixture root.

The second test sets `pr_status` to `E2E Missing Review`, which the fake team
does not have. The run still succeeds with its MR, the worker logs
`Failed to transition <key> to 'E2E Missing Review'` and
`PR was created; recording the ticket as actioned locally instead.`, the issue
stays `In Progress`, the marker is recorded with `transitioned = 0`, and later
ticks skip the issue without a second MR.

No prerequisites beyond the built CLI; the tests skip only when
`packages/code/dist/index.js` is absent. Run them with
`bun run --filter @devintern/e2e test`, or alone with
`bun test tests/local/worker-linear-gitlab-pr.test.ts` from `packages/e2e`.

### Linear agent sessions over the relay

The shared scenario (`helpers/linear-session-scenario.ts`) used by
`tests/local/worker-linear-agent-session.test.ts` runs the built `devintern worker`
daemon with `tracker = "linear"`, a `task_query` the issue does not match,
`--create-pr --skip-clarity-check`, the deterministic agent held at
`E2E_AGENT_GATE`, and a loopback GitLab forge for the merge request. Linear
auth is a seeded OAuth credential (`credentials/linear.json`, far from expiry,
no `LINEAR_API_KEY`), so the in-process Linear fake accepts only
`Authorization: Bearer <token>`. The fake's Agent API lives in
`providers/fake-linear-agent-sessions.ts` (`tracker.agentSessions`): app user
and issue delegate, recorded activities, plan updates, external URLs, and the
prompts a test adds to a session. `FakeRelay.publishAgentSessionEvent`
publishes `task.delegated` / `task.prompted` envelopes with `ref.agentSession`.

Delegation test:

- after the startup poll has read Linear, one `task.delegated` envelope for a
  delegated issue starts the run (the poller never sees it); a `thought` lands
  within 8 seconds of the envelope while the agent is still held, a plan is
  already set, and the issue is in the started state;
- once released, the run succeeds with one MR from `feature/<key>`; the session
  ends with exactly one `response` carrying the MR URL, a finished plan, the MR
  as the session's external URL, and the MR attached to the issue; the issue's
  only state write is the started state; the session row is `settled`;
- the relay cursor advances past the envelope, and redelivering the same
  `deliveryId` under a new `seq` starts no run, posts no activity, and opens no
  second MR.

Stop test: the same setup, but after the run is in progress a user stop
message (`signal: "stop"`) is added to the session and `task.prompted` is
published. The worker kills the run and answers `Stopped. No pull request was
opened.` once; the run record is neither `succeeded` nor `in_progress` with no
PR, the forge has no MR, no branch is pushed, the plan has no step left in
progress, the session is settled (nothing pending to retry), the agent ran
once, and the worker keeps running.

Stop-while-publishing tests (same file): the agent is released at once and
the stop is sent once the publish step is at a known point, so no sleep
orders anything.

- Merge request in flight: `FakeGitlabForge.holdMergeRequestCreate()` makes
  the forge create the MR on arrival and answer only when released. After the
  create request arrives the stop is sent. The answer is `Stopped. The pull
request was left as is: <MR url>`, the forge saw one create POST, the run's
  push is recorded as confirmed, and the MR is registered in `agent_prs`.
- Push in flight: `startForgeRemote({ holdPush })` makes the logging `git`
  wrapper let `git push` land, write a marker file, then wait for a release
  file (120 second cap). The stop is sent at the marker. The answer is `Stopped.
No pull request was opened. The branch <branch> was already pushed.`, the
  remote branch is at the run's recorded commit, the push is not recorded as
  confirmed, and the forge got no MR POST and holds no MR.
- Lookup failed: the same hold, then `failMergeRequestLookup(503)` and
  `DEVINTERN_FETCH_MAX_RETRIES=0` so the open-MR lookup fails without backoff.
  The answer is `Stopped. The branch <branch> was already pushed. DevIntern
could not check whether a pull request was opened.`

Each also checks the session's last activity is the single response, the run
is neither `succeeded` nor `in_progress`, the worker keeps running, and no
credential appears in the worker logs or session activities. The forge's
branch route now serves `commit.id` and its MR routes `created_at`, which the
stop lookup parses.

Every test records no unexpected GraphQL operation or relay request, and no
token reaches the worker logs. No prerequisites beyond the built CLI; they skip
when `packages/code/dist/index.js` is absent. Run them alone with
`bun test tests/local/worker-linear-agent-session.test.ts` from `packages/e2e`.

### Linear agent session replies

`tests/local/worker-linear-session-reply.test.ts` shares the agent session
scenario (`helpers/linear-session-scenario.ts`) and publishes `task.prompted`
without a stop signal. It sets `poll_interval = 2`, which also times the retry
of waiting replies.

- Applied: the reply reaches one extra agent run, which pushes a fast-forward
  commit to the same branch; there is still one merge request, one "Applying
  your reply" thought and a final "Handled your reply" response. Redelivering
  the envelope, then sending a new delivery for the same message, starts nothing.
- Queued: while the gate holds the delegated run, the session gets one "not
  finished" thought across several retries and no extra agent run; after the
  gate opens the reply is applied exactly once.
- Nothing to change: with no run, the session gets one `elicitation` and there
  is no agent run, branch or merge request. The other two tests are the positive
  control.

Each test also requires that the relay, the Linear fake and the forge saw no
unexpected request. Prerequisites: Git and a built CLI
(`bun run --filter @getdevintern/code build`). Run with
`bun test tests/local/worker-linear-session-reply.test.ts` from `packages/e2e`.

### Linear OAuth through the relay

`tests/local/worker-linear-oauth.test.ts` runs the built CLI and worker with
Linear OAuth as the only Linear credential (no `LINEAR_API_KEY`), a stored
DevIntern session checked against `FakeSupabaseAuth` through
`helpers/supabase-redirect-preload.cjs`, and a `FakeRelay` that advertises
`linearOAuth`. `providers/fake-linear-oauth.ts` answers `linear-oauth-start`,
`-poll`, `-token`, `-refresh`, and `register-linear-app` through the relay's
`connectActions` hook: the exchange checks the PKCE verifier, each refresh
rotates both tokens, and a spent or revoked refresh token gets
`400 invalid_grant`. The GraphQL fake (`LINEAR_API_URL`) accepts only the
OAuth fake's current access token.

- Connect: `worker connect linear --no-wait --json` exits `2` with
  `result: "action_required"`, the authorize URL, and a `--status` command.
  Run as printed it reports `pending` and stores nothing; after approval it
  reports `connected` and writes `credentials/linear.json` (mode `0600`) with
  the relay's access token, refresh token, and expiry. The exchange request
  carries only `state`, `code`, and the PKCE verifier. The worker then polls
  with that bearer token and implements the ready issue without refreshing.
- Refresh: with an expired stored token, the worker sends exactly one
  `linear-oauth-refresh` with the stored refresh token, saves the rotated pair,
  implements the issue using only the new bearer, and does not refresh again on
  later ticks.
- Revoked grant: after one refused refresh the credential keeps its tokens and
  gains `needsReauth`; later ticks fail without another refresh or any Linear
  request, the worker stays up and runs no agent, and
  `worker doctor --json` fails the `credentials` check with a
  `linear_authorize` step running `devintern worker connect linear`.

Every test asserts that no sign-in, relay, or Linear token, authorization code,
or PKCE verifier appears in CLI output, worker logs, or run records, and that
the recording proxy saw no request. No prerequisites beyond the built CLI; they
skip when `packages/code/dist/index.js` is absent. Run them alone with
`bun test tests/local/worker-linear-oauth.test.ts` from `packages/e2e`.

### Linear attachment downloads

`tests/local/tracker-linear-attachments.test.ts` serves an issue with
attachments and embedded upload links from the Linear fake
(`createTicket({ attachments })`). `helpers/linear-uploads-redirect-preload.cjs` sends
`https://uploads.linear.app/*` to one loopback `FakeUploadHost`
(`providers/fake-linear-uploads.ts`) and `*.e2e.invalid` or plain-http
`uploads.linear.app` URLs to a second, foreign one. It rewrites only the URL,
so the product still handles each redirect hop itself. The hosts record the
path and whether the Linear key arrived, never the header value.

- Client test: `helpers/linear-attachment-download.ts` calls the production
  `downloadAttachments` and `downloadAttachmentsFromContent` in a child
  process. Uploads are fetched with the key and saved under their titles.
  Foreign, lookalike-host, and plain-http attachments and the embedded foreign
  image are never requested. A 302 from the upload host to the foreign host is
  followed without the key, and its body is saved. `../../escape.txt` is saved
  as `escape.txt` and `..` falls back to the URL's base name; nothing is
  written outside the output dir.
- Built CLI test: a one-shot run on the same issue succeeds, never prints the
  key, fetches each upload with it, sends nothing to the foreign host with it,
  saves the files only under the task's `attachments` dir, and writes
  `task-details.md` that links the local files instead of the upload URLs.

The client test needs no build; the CLI test skips when
`packages/code/dist/index.js` is absent. Run them with
`bun test tests/local/tracker-linear-attachments.test.ts` from `packages/e2e`.
