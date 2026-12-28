# Azure DevOps tracker e2e coverage

Scope: Azure DevOps Boards: the offline fake lifecycle and worker WIQL polling.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Azure DevOps: offline fake key/`--query`, state, comment, decoy

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-azure-devops-fake.test.ts`
- Missing: Live project lifecycle.
- Last reviewed: 2026-11-17

### Azure DevOps polling: `ChangedDate` day delta, exactly-once pickup, dedupe, re-arm, cursor restart

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-polling.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live project; WIQL time zone. The actioned-with-PR gate is covered by the PR-path rows below.
- Last reviewed: 2026-11-17

### Azure DevOps: `--estimate` story points field, estimation comment, re-estimation

- Surface: CLI `--estimate`; External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-azure-devops-estimation.test.ts` (`bun run --filter @devintern/e2e test`)
- Missing: Live project. Known product defect, not fixed here: the shared `markdownToHtmlDescription` (`packages/text-formatter`) treats the `**Story Points:** N  |  **Confidence:** …` line as a pipe table and posts it inside `<pre>` with literal asterisks; the test accepts that or a `<strong>` rendering. The worker schedule and the `storyPointsField` override moved to their own rows below.
- Last reviewed: 2026-11-19

### Azure DevOps: worker `[[estimations]]` schedule, WIQL multi-item sweep, unchanged-item skip

- Surface: `devintern worker` surface; External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-scheduled-estimation.test.ts` (gap `e2e-tracker-azure-devops-scheduled-estimation`, `bun run --filter @devintern/e2e test`)
- Missing: Live project; `cron` schedules (only `interval`); a work item changed between sweeps (re-estimation through the worker; the CLI path is covered by the row above).
- Last reviewed: 2026-11-19

### Azure DevOps: configured `storyPointsField` override

- Surface: CLI `--estimate`; `.devintern-code/settings.json`
- Status: `default`
- Evidence: `tests/local/tracker-azure-devops-estimation.test.ts` ("writes Azure DevOps story points to the configured storyPointsField override"): with `{"azure-devops": {"projects": {"<AZURE_DEVOPS_PROJECT>": {"storyPointsField": "Custom.…"}}}}`, points land in the override and the default `Microsoft.VSTS.Scheduling.StoryPoints` is untouched.
- Missing: Live project; the worker `[[estimations]]` sweep with an override (the CLI path is covered).
- Last reviewed: 2026-11-19

### Azure DevOps worker dependency gate: Predecessor links hold a polled work item until the predecessor is done

- Surface: External dependency: Azure DevOps dependency links
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-dependencies.test.ts` ("a Predecessor link holds a polled Azure DevOps work item until the predecessor is done"; gap `e2e-tracker-azure-devops-dependency-gate`, `bun run --filter @devintern/e2e test`). DEP carries a `System.LinkTypes.Dependency-Reverse` relation to an `Active` BLK plus Successor and Hierarchy relations to another open item. Across three gate checks DEP has no run, agent call, state change, or comment, and `worker queue --json` lists it as a `tracker` item, `dependencyState: "waiting"`, `dependsOn: [BLK]` (the Successor/Hierarchy target is not listed), reason naming BLK and its state. After BLK moves to `Shipped`, a custom state outside the process-default done names that the fake's work-item-type states read puts in the Completed category, and DEP is edited, DEP runs exactly once while the Successor/Hierarchy target is still open.
- Missing: Live project; `merged`/`stacked` modes for a predecessor the worker implemented itself; the state-name fallback when the work-item type states cannot be read (the fake serves the states endpoint); `blocked` state.
- Last reviewed: 2026-11-21

### Azure DevOps predecessor read failure fails closed, and an unreadable predecessor is not treated as done

- Surface: External dependency: Azure DevOps dependency links
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-dependencies.test.ts` ("an Azure DevOps predecessor read failure fails closed, and an unreadable predecessor is not done"; gap `e2e-tracker-azure-devops-blocker-read-fail-closed`, `bun run --filter @devintern/e2e test`). (a) The `$expand=relations` read answers HTTP 500: the item waits with reason `could not read <key>'s blockers from azure-devops: …`, `dependsOn: []`, is not started, and runs once after the read recovers and the item is edited. (b) The `errorPolicy=omit` batch returns a `null` entry for a predecessor that is `Closed` in the fake: the item waits with `dependsOn: [<predecessor>]` and the reason `<predecessor> not done`, and stays held after a fresh check.
- Missing: Live project; a failure of the batch request itself (only the relations read is injected); a predecessor id that does not exist at all.
- Last reviewed: 2026-11-21

### Azure DevOps worker: polled work item opens an MR, moves to the review state, and is skipped as PR-actioned

- Gap id: `e2e-tracker-azure-devops-post-pr-actioned`
- Surface: `devintern worker` surface; External dependency: Azure DevOps work-item state; GitLab merge requests
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-gitlab-pr.test.ts` ("worker opens one GitLab MR for a polled Azure DevOps work item, moves it to Resolved, and skips it as PR-actioned"; `bun run --filter @devintern/e2e test`). One MR from `feature/<key>` to the default branch with the fake agent's change; `System.State` writes `Active` then `Resolved`; one implementation comment; run `pr_url` and the `agent_prs` row are the MR URL; the actioned marker has `transitioned = 1`, `transition_status = Resolved`. Later ticks log `skipping <key> (already actioned; no change since the PR)` with no run, MR POST, or comment. An edit that bumps `System.ChangedDate` runs it exactly once more and it ends PR-actioned in `Resolved` again. No unexpected forge or Azure DevOps request, no auth failure, nothing reached the proxy, no token residue.
- Missing: Live project; `System.Rev` is not modelled by the fake (re-arm is driven by `System.ChangedDate`). Observed (unconfirmed intent): after an edit re-arms the work item, the re-run opens a second MR from `feature/<key>-attempt-2` instead of continuing on the first MR (same as the Jira and Linear PR paths). The test asserts only that no two MRs share a source branch and the first MR is unchanged.
- Last reviewed: 2026-11-29

### Azure DevOps worker: a `pr_status` the work-item type lacks degrades to the local actioned marker

- Gap id: `e2e-tracker-azure-devops-post-pr-transition-failure`
- Surface: `devintern worker` surface; External dependency: Azure DevOps work-item state
- Status: `default`
- Evidence: `tests/local/worker-azure-devops-gitlab-pr.test.ts` ("worker keeps the MR and records a local actioned marker when Azure DevOps rejects the pr_status state"; `bun run --filter @devintern/e2e test`). With `prStatus = "E2E Missing Review"` the product PATCHes exactly that `System.State`; the fake answers HTTP 400 `RuleValidationException` (TF401320) as the service does. The run succeeds, the MR stands, the output has `Failed to transition <key> to 'E2E Missing Review'` and `PR was created; recording the ticket as actioned locally instead.`, the work item stays `Active`, the marker has `transitioned = 0`, and later ticks skip it with no second MR or state write.
- Missing: Live project; other rejection causes (permissions 403, transient 5xx).
- Last reviewed: 2026-11-29

### Azure DevOps: `AttachedFile` relations download, with the PAT kept on the organization's hosts

- Surface: External dependency: Azure DevOps work item attachments
- Status: `default`
- Evidence: `tests/local/tracker-azure-devops-attachments.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: Live attachment responses, and images embedded in descriptions and comments, which are not downloaded.
- Last reviewed: 2026-12-28

## Tracker plan status

### Azure DevOps

- Default `test`: yes (offline fake)
- Opt-in suite: none
- Notes: Fake lifecycle: key/`--query`, state transition, comment, decoy isolation. Worker polling (WIQL `ChangedDate` delta, dedupe, re-arm, cursor restart) is offline. CLI `--estimate` (story points field, HTML estimation comment, in-place re-estimation, <24h skip, `--skip-comments`) is offline. Worker `[[estimations]]` sweep over a WIQL query is offline. The `storyPointsField` project override is offline. The worker dependency gate on Predecessor links (including fail-closed reads) is offline. The worker PR path through an offline GitLab forge (post-PR `Resolved` transition, PR-actioned skip, re-arm, rejected `pr_status`) is offline.
- Last reviewed: 2026-11-29

## Layer 3 fake (implemented)

`tests/local/worker-azure-devops-polling.test.ts` starts the built worker with
`tracker = "azure-devops"` and a ready-state WIQL `task_query` against the
Azure DevOps fake. The fake evaluates `>=`/`>`/`<=`/`<` on `System.ChangedDate`
and `System.CreatedDate` with day precision for `YYYY-MM-DD` literals (UTC),
records every WIQL request, and can stamp dates from the wall clock
(`realClock`). The test asserts the product's delta query text, exactly-once
pickup with branch, run record, comment, and state, over-reported same-day ticks
without duplicate work, re-arm when another item enters the ready state, and
resume from the persisted cursor after a graceful restart. A final phase runs
with `--skip-comments`, so the processed item keeps matching at the same
`ChangedDate` and the `(key, updated)` dedupe is the only guard against a
re-run.

## Test notes

### Azure DevOps fake endpoints

The Azure DevOps fake covers
project-scoped WIQL, batch and single work-item reads, work-item JSON-patch
updates (including `System.State` and
`Microsoft.VSTS.Scheduling.StoryPoints`), and work-item comments:

- `POST /{org}/{project}/_apis/wit/wiql`
- `GET /{org}/_apis/wit/workitems?ids=…` and `GET /{org}/_apis/wit/workitems/{id}`:
  the batch read returns only the requested `fields`, and with
  `errorPolicy=omit` answers a missing or unreadable id with a `null` entry;
  the single read includes `relations` only under `$expand=relations` or `all`
- `PATCH /{org}/_apis/wit/workitems/{id}`: requires
  `Content-Type: application/json-patch+json` (415 otherwise) and an array of
  `add`/`replace` operations on `/fields/<reference name>`; a `System.State`
  the work-item type lacks is answered with HTTP 400 `RuleValidationException`
  and no field is applied
- `GET /{org}/{project}/_apis/wit/workitemtypes/{type}/states`: the fake's
  configured states with their process category (`Proposed`, `InProgress`,
  `Resolved`, `Completed`, plus `Removed`)
- `GET`/`POST /{org}/{project}/_apis/wit/workItems/{id}/comments`
- `PATCH /{org}/{project}/_apis/wit/workItems/{id}/comments/{commentId}`:
  edits the comment in place (same id and `createdDate`, new `text` and
  `modifiedDate`, bumps `System.ChangedDate`); the body must be exactly
  `{ "text": string }`, and an unknown comment id is a recorded 404

Every comments route requires a `-preview` `api-version` (the product sends
`7.1-preview.3`), as the real service does; any other version is recorded as an
unexpected request and answered with 400. Fixture helpers `getStoryPoints`,
`getField`, `rawComments` (stored HTML plus timestamps), and `setNow` support
estimation assertions. The CLI reaches the
fake through the existing `AZURE_DEVOPS_BASE_URL` test/proxy override, which
replaces the organization root (`https://dev.azure.com/<organization>` by
default) for the subprocess only; production behavior is unchanged when the
variable is absent.

Run just the Azure DevOps lifecycle with:

```sh
bun run --filter @devintern/e2e test
# or directly, from packages/e2e
bun test tests/local/tracker-azure-devops-fake.test.ts
```

### Worker Azure DevOps polling

`tests/local/worker-azure-devops-polling.test.ts` starts the built worker
daemon with `tracker = "azure-devops"`, a ready-state WIQL `task_query`,
`poll_interval = 1`, the deterministic agent, a local bare remote, and the same
fake (constructed with `realClock: true` so `System.ChangedDate` falls on the
real UTC day). It asserts the fake received the product's day-precision delta
`SELECT [System.Id] FROM WorkItems WHERE [System.ChangedDate] >= '<YYYY-MM-DD>'`,
that the ready item is implemented once (branch, run record, comment, state)
while a decoy in another state is untouched, that several over-reported
same-day ticks add no run, agent invocation, or comment, that moving another
item into the ready state runs it once, and that a graceful restart on the same
queue database resumes from the persisted cursor. After the restart the
workspace switches to `--skip-comments`, so a processed item keeps matching the
query at the same `ChangedDate`. Only the `(key, updated)` dedupe then keeps it
from re-running. The prerequisite is the built CLI
(`bun run --filter @getdevintern/code build`); no credentials are needed.

```sh
# from packages/e2e
bun test tests/local/worker-azure-devops-polling.test.ts
```

### Azure DevOps fake

`tests/local/tracker-azure-devops-fake.test.ts` exercises key and WIQL selection, state transitions, comments, and decoy isolation against a loopback fake API. The test subprocess opts in with `DEVINTERN_E2E_FAKE_AZURE_DEVOPS=1`; project configuration cannot enable the endpoint override. `tests/local/worker-azure-devops-polling.test.ts` drives the worker daemon's Azure DevOps change detector against the same fake: delta WIQL shape, exactly-once pickup, over-reported same-day ticks, re-arm, cursor persistence across a restart, and the `(key, updated)` dedupe.

### Azure DevOps `--estimate`

`tests/local/tracker-azure-devops-estimation.test.ts` runs the built CLI with
`devintern <id> --estimate` against the fake and the deterministic agent in
`estimate` mode, with no `.devintern-code/settings.json`, so the product must
use its default `Microsoft.VSTS.Scheduling.StoryPoints` field. It proves:

- A first run writes 3 points through the work-item JSON patch, posts exactly
  one HTML estimation comment (marker heading, `<strong>` labels, no markdown
  headings), writes `estimation-result.json`, records one `estimate` run, and
  leaves the state unchanged.
- An unchanged item is skipped (no agent call, comment, or run). After a human
  comment bumps `System.ChangedDate`, a re-estimate edits the same comment in
  place through the comments `PATCH` route (same id and `createdDate`, later
  `modifiedDate`, new body with 5 points) and writes 5 points; a third run
  skips because the durable baseline absorbs the estimation's own writes.
- An item created less than 24 hours ago is skipped without any write.
- `--skip-comments` writes the field only, and a repeat run is a no-op.
- Every case: no branch, commit, or push on the local bare remote, and no
  unexpected route reached the fake.

The prerequisite is the built CLI (`bun run --filter @getdevintern/code build`);
no credentials are needed.

```sh
# from packages/e2e
bun test tests/local/tracker-azure-devops-estimation.test.ts
```

- The `storyPointsField` override test writes
  `.devintern-code/settings.json` with
  `"azure-devops".projects.<project>.storyPointsField = "Custom.E2EStoryPointsOverride"`
  and asserts the points land in that field and not in the default one.

### Worker Azure DevOps scheduled estimation

`tests/local/worker-azure-devops-scheduled-estimation.test.ts` starts the built
worker with `tracker = "azure-devops"` and one `[[estimations]]` entry
(`interval = "15m"`, WIQL `[System.Tags] CONTAINS '<marker>'`) against the fake.
It seeds two old matching work items, a decoy outside the query, and a matching
item created "now" (via `setNow`). It proves:

- The first start only registers the schedule (`interval:15m`, no run, no WIQL).
- After the cursor is moved to a missed due time, one sweep runs: a single WIQL
  request with the configured query returning all three matches, two
  `estimate`-origin runs attributed to the estimation id (no branch, repo, or
  PR), 3 points in `Microsoft.VSTS.Scheduling.StoryPoints` and one estimation
  comment on each old item, the new item skipped (`< 24h`), the decoy untouched,
  and the state unchanged.
- A second due sweep re-runs the same WIQL and skips both unchanged items: no
  new run, agent call, field write, or comment.
- No branch, commit, or push on the local bare remote, and no unexpected route
  reached the fake.

The prerequisite is the built CLI (`bun run --filter @getdevintern/code build`);
no credentials are needed.

```sh
# from packages/e2e
bun test tests/local/worker-azure-devops-scheduled-estimation.test.ts
```

### Worker Azure DevOps dependencies

`tests/local/worker-azure-devops-dependencies.test.ts` starts the built worker
with `tracker = "azure-devops"`, a ready-state WIQL `task_query`,
`poll_interval = 1`, the deterministic agent, and a local bare remote against
the fake (`realClock: true`). The fake stores work-item relations
(`addRelation`, in the `{ rel, url: …/workItems/<id>, attributes }` shape
`AzureDevOpsClient.listPredecessors` parses), can fail one item's
`$expand=relations` read with HTTP 500 (`failRelationReads`), can make an
`errorPolicy=omit` batch return `null` for an item (`setUnreadable`), and
records every relations and predecessor batch read (`blockerRequests`). It
proves that a Predecessor link to an open item holds the dependent (no run,
agent call, transition, or comment; a `waiting` `tracker` item in
`worker queue --json`), that Successor and Hierarchy links do not hold it, that
it runs exactly once after the predecessor is closed and the dependent is
edited, that a failed relations read fails closed and recovers, and that an
unreadable predecessor is not treated as done. The prerequisite is the built
CLI (`bun run --filter @getdevintern/code build`); no credentials are needed.

```sh
# from packages/e2e
bun test tests/local/worker-azure-devops-dependencies.test.ts
```

### Worker Azure DevOps polling through a GitLab forge (PR path)

`tests/local/worker-azure-devops-gitlab-pr.test.ts` starts the built worker
with `tracker = "azure-devops"`, a tag WIQL `task_query`
(`[System.Tags] CONTAINS '<marker>'`, matching the work item in every state so
only the actioned gate can stop a re-run), `poll_interval = 1`,
`--create-pr --skip-clarity-check`, the deterministic agent, and project states
in a force-added `.devintern-code/settings.json`. The repo remote is a loopback
GitLab project (`helpers/fake-gitlab-forge.ts` with MR creation, wired by
`helpers/tracker-forge-pr.ts`), and a refusing recording proxy is the only
`HTTP(S)_PROXY`. The Azure DevOps fake records every `System.State` write
(`stateWrites`), rejects a state outside the work-item type's workflow with
HTTP 400 `RuleValidationException`, and `editTicket` bumps
`System.ChangedDate` like a board edit. The first test proves the MR, the
`Active` → `Resolved` transition, the PR-created actioned marker, the
PR-actioned skip, and the re-arm on edit; the second proves that a rejected
`pr_status` keeps the MR and records the local marker with `transitioned = 0`.
Both check that no token (raw, URL-encoded, or as the Basic credential)
appears in worker output, posted bodies, or fixture files. The prerequisite is
the built CLI (`bun run --filter @getdevintern/code build`); no credentials are
needed.

```sh
# from packages/e2e
bun test tests/local/worker-azure-devops-gitlab-pr.test.ts
```

### Azure DevOps attachments

`tests/local/tracker-azure-devops-attachments.test.ts` runs the built CLI once through `helpers/attachment-run.ts`, which routes
the download hosts to two loopback `FakeUploadHost`s and checks that no
credential is printed or saved. The run uses the production `https://dev.azure.com` root. Attachments are fetched with the PAT, a redirect to another host without it, and a relation on a foreign host is refused with no request. The refusal and a 404 are each warned about and keep the original link in the prompt. A `Hyperlink` relation is ignored. Two files called `spec.txt` are both
kept, `../../escape.txt` stays in the attachment directory, and the prompt links
every saved file. It skips when `packages/code/dist/index.js` is absent.
