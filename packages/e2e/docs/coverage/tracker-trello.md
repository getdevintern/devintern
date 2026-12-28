# Trello tracker e2e coverage

Scope: Trello: the offline fake lifecycle, worker board-actions polling, the read-only smoke, and the planned Layer 2 live board lifecycle.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Trello: offline fake key/`--query`, list move, comment, decoy isolation, worker board-actions polling

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-trello-fake.test.ts`, `tests/local/worker-trello-polling.test.ts`, `test:trackers` read-only smoke
- Missing: Live board lifecycle, search indexing, and live action-feed semantics.
- Last reviewed: 2026-11-17

### Offline fake Trello server (incl. `GET /boards/{id}/actions`)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-trello-fake.test.ts`, `tests/local/worker-trello-polling.test.ts`
- Missing: Live board lifecycle.
- Last reviewed: 2026-11-17

### Trello polling through the board actions feed (null-cursor drain, `since` cursor, re-run on a new action, own writes, missing board id)

- Surface: `devintern worker` surface
- Status: `default`
- Evidence: `tests/local/worker-trello-polling.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: The post-PR actioned gate is covered by `tests/local/worker-trello-gitlab-pr.test.ts`, not here (the bare remote creates no PR); live board and real action-feed pagination.
- Last reviewed: 2026-11-17

### Trello worker dependency gate: a `Depends on:` card-description line holds a polled card until the blocker is archived or in a Done list

- Surface: External dependency: Trello dependency links
- Status: `default`
- Evidence: `tests/local/worker-trello-dependencies.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Live Trello card reads; several blockers on one line; other `Depends on:` markdown forms (headings, bold, tables), which are unit-tested only; worker-implemented blockers (merged/stacked modes) on Trello.
- Last reviewed: 2026-11-21

### Trello `Depends on:` unknown card waits as `not found`; blocker read failure fails closed

- Surface: External dependency: Trello dependency links
- Status: `default`
- Evidence: `tests/local/worker-trello-dependencies.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: A failure on the dependent's own card read (only the blocker status read is failed); Trello's real 400 `invalid id` answer for a malformed id; retries under the default `fetchWithRetry` budget (the test sets `DEVINTERN_FETCH_MAX_RETRIES=0`).
- Last reviewed: 2026-11-21

### Trello worker: polled card opens an MR, moves to the review list, and is skipped as PR-actioned (gap `e2e-tracker-trello-post-pr-actioned`)

- Surface: `devintern worker` surface; External dependencies: Trello API (Review list move), GitLab merge-request API
- Status: `default`
- Evidence: `tests/local/worker-trello-gitlab-pr.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Live Trello list lookup and card-move permissions; live GitLab MR creation; GitHub and Bitbucket forges; labels on the Trello MR path.
- Observed (unconfirmed intent): after an edit re-arms the card, the re-run opens a second MR from `feature/<key>-attempt-2` instead of continuing on the first MR (same as the Jira and Linear PR paths). The test asserts only that no two MRs share a source branch and the first MR is unchanged.
- Last reviewed: 2026-11-29

### Trello worker: a `pr_status` the tracker cannot apply degrades to the local actioned marker (gap `e2e-tracker-trello-post-pr-transition-failure`)

- Surface: `devintern worker` surface; External dependency: Trello API (board list lookup by name)
- Status: `default`
- Evidence: `tests/local/worker-trello-gitlab-pr.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Other transition failures (permission errors, transient HTTP 5xx from the card move); an edit re-arming the card after a failed transition.
- Last reviewed: 2026-11-29

### Trello worker: a failing card search keeps the cursor, also across a restart (gap `e2e-tracker-trello-poll-search-failure`)

- Surface: `devintern worker` surface; External dependency: Trello API (`GET /1/search`)
- Status: `default`
- Evidence: `tests/local/worker-trello-poll-errors.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: A failure on the card detail read that follows a successful search; network errors and timeouts instead of an HTTP status; the default retry budget (the test sets `DEVINTERN_FETCH_MAX_RETRIES=0`). The error is injected by a fake, which cannot detect a change in Trello's real error responses.
- Last reviewed: 2026-12-28

### Trello worker: a failing board actions feed (500, 429, 401) keeps the cursor (gap `e2e-tracker-trello-poll-feed-failure`)

- Surface: `devintern worker` surface; External dependency: Trello API (`GET /1/boards/{id}/actions`)
- Status: `default`
- Evidence: `tests/local/worker-trello-poll-errors.test.ts` (`bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`)
- Missing: Trello's real rate-limit body and `Retry-After` handling (the fake sends neither, and retries are off); a feed that already fails on the first, null-cursor poll. A fake cannot detect a change in Trello's real error responses.
- Last reviewed: 2026-12-28

### Trello worker: a search index that lags behind the board actions feed loses the card (gap `e2e-tracker-trello-search-index-lag`)

- Surface: `devintern worker` surface; External dependency: Trello API (search indexing)
- Status: `blocked`
- Evidence: No committed test. Reproduced on 2026-12-28 at 796d53f0 with a throwaway test on the built worker and the Trello fake: with `poll_interval = 1` and a caught-up cursor, a new ready card was added to the feed while `/1/search` answered 200 without it. The next tick searched once, found nothing new, and saved the new action id as its cursor. All later ticks got an empty feed and never searched again: the search listed the card again, but 12 further polls, a worker restart and 4 more polls started no run. Only a new action on the card ran it.
- Missing: Prerequisite: the worker re-evaluates after an empty search. This is a product bug: `createTrelloChangeDetector` (`packages/code/src/lib/acquirers/change-detector.ts`) has no counterpart to the `DELTA_LOOKBACK_MS` overlap of the query-based trackers, so one search that misses the card is enough to skip it silently. The test should then hide a card from the fake's search for a few polls, show it again without a board action, and expect exactly one run. How long real Trello's index lags is unproven.
- Last reviewed: 2026-12-28

### Trello: card uploads download with the `Authorization: OAuth` header, sent only to Trello's download endpoint

- Surface: External dependency: Trello attachment download endpoint
- Status: `default`
- Evidence: `tests/local/tracker-trello-attachments.test.ts`, `bun run --filter @devintern/e2e test`
- Missing: A live download with a valid credential, and whether Trello redirects to storage. Checked by hand on 2026-12-28 with dummy credentials: `trello.com` and `api.trello.com` answer 401 `unauthorized permission requested` to query credentials and `invalid key` to the header.
- Last reviewed: 2026-12-28

## Tracker plan status

### Trello

- Default `test`: yes (offline fake)
- Opt-in suite: `test:trackers` (read-only smoke)
- Notes: Fake lifecycle: key/`--query`, list move, comment. Worker board-actions polling (`since` cursor, re-run on new action) is offline. Real board lifecycle remains Layer 2.
- Last reviewed: 2026-11-17

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 2: ~~Offline fake Trello server with the card/list/comment lifecycle~~ (implemented by `tests/local/tracker-trello-fake.test.ts`).
- Priority 4: Trello lifecycle against a dedicated board (Layer 2), when that board and token exist.

## Layer 2 plan (live dedicated board)

### Layer 2 fixture variables

Required variables (exact names open for review); see the shared rules in
[trackers.md](trackers.md#fixture-configuration).

| Variable                      | Meaning                                            |
| ----------------------------- | -------------------------------------------------- |
| `E2E_TRELLO_BOARD_ID`         | Dedicated board that hosts test cards.             |
| `E2E_TRELLO_TODO_LIST`        | Initial list (default `To Do`).                    |
| `E2E_TRELLO_IN_PROGRESS_LIST` | In-progress list (default `Doing`).                |
| `E2E_TRELLO_REVIEW_LIST`      | List applied after PR creation (default `Review`). |

### Trello specifics

- Use a dedicated board, or at minimum dedicated lists, so list moves and labels
  do not touch the worker board.
- Lists are statuses: create the card in the todo list, move it to the review
  list after PR creation, and assert the card's list.
- Comments are card actions; delete only the scenario's comment actions.
- Cleanup deletes or archives only scenario-owned cards. Board-scoped labels are
  created idempotently and are either left in place or deleted only when the
  fixture created them.

## Layer 3 fake (implemented)

`providers/fake-trello.ts` serves the Trello REST subset the product calls on
`127.0.0.1:0` and owns the board, lists, labels, cards, comment actions,
checklists, and attachments in memory. `tests/local/tracker-trello-fake.test.ts`
seeds an expected card plus a decoy outside the selector, writes per-board list
statuses into `.devintern-code/settings.json`, and runs the production Trello
client through the built CLI for both explicit short-link and `--query`
selection. The list name is the status, so a run moves the card from the todo
list to the configured actioned list. It reads state back through the fixture
rather than CLI stdout.

Endpoints covered:

- `GET /members/me/boards`
- `GET /boards/{id}/lists`
- `GET /boards/{id}/labels`
- `GET` / `POST /cards`
- `GET` / `PUT /cards/{id}` (card detail, list moves, label replacement)
- `GET /cards/{id}?fields=…&list=true&list_fields=name` (blocker status: `closed`
  and the nested list name; recorded per request, and switchable to an HTTP error)
- `GET /cards/{id}/actions?filter=commentCard`
- `POST /cards/{id}/actions/comments`
- `GET /cards/{id}/checklists`, `POST /checklists`, `POST /checklists/{id}/checkItems`
- `GET` / `POST /cards/{id}/attachments`
- `GET /search` (optional `idBoards` scope, `is:open`, `list:"<name>"`, free text)
- `GET /boards/{id}/actions` (newest first; `since` as an action id or ISO
  date returns only newer actions; comma-separated `filter`; `limit` default 50,
  max 1000). Every card create/update/move/archive/comment/checklist/attachment
  appends one board action with a monotonic 24-hex id.

Any other route returns a diagnostic 404 naming the method and path, and the
test asserts no unexpected request occurred. The fake accepts any query
`key`/`token` credentials, never logs them, and makes no outbound requests.
Scenarios assert the pushed `feature/<short-link>` branch and exact
`src/greeting.ts` diff, the run record, the configured final list, the surviving
unrelated label, the implementation comment, the seeded comment, and
`--skip-comments` on a second run. The local bare Git remote is the code host; no
PR, GitHub token, Trello credentials, or model credentials are required. The
only skip is the existing built-CLI guard.

`tests/local/worker-trello-polling.test.ts` drives the same fake from a real
worker: the board-actions change detector's null-cursor backlog drain, the
`since=<newest action id>` idle ticks with no `/search`, the worker's own list
move and comment not looping, a human edit re-running the card exactly once,
and the startup refusal without `TRELLO_DEFAULT_BOARD_ID`.

What remains live: creating, moving, commenting on, and archiving cards on a real
dedicated board (Layer 2), including Trello's eventual search indexing. Trello
has no estimation concept, so there is no estimation coverage to add.

## Test notes

### Worker Trello polling (board actions feed)

`tests/local/worker-trello-polling.test.ts` starts the real `devintern worker`
with `[defaults].tracker = "trello"`, a one-second `poll_interval`, and a
`task_query` of `list:"To Do" is:open <marker>` against the in-process Trello
fake (`providers/fake-trello.ts`). Trello polling detects changes through
`GET /1/boards/{id}/actions`, not card search, so the fake appends a board
action for every card create, update, list move, archive, comment, checklist,
and attachment, honors `since` (action id or date), `filter`, and `limit`, and
records the parameters of every request in `boardActionRequests`.

The suite proves that the first tick (null cursor) drains the backlog once and
leaves a decoy on the same board untouched; that later ticks send
`since=<newest action id>` and, with an empty feed, never call `/search` or
re-run the card; that the worker's own list move and implementation comment
are detected but do not loop (the in-progress move takes the card out of the
query); and that a human edit (new description, moved back to To Do) triggers
exactly one more run. A second test drops `TRELLO_DEFAULT_BOARD_ID` and proves
the worker refuses to start ("Could not initialize the trello change
detector") without polling or running cards.

No Trello account, PR, or network access is needed; the local bare remote is
the code host. Build the CLI first; the tests skip only when
`packages/code/dist` is absent, and a skip is not a pass.

```bash
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or only this suite, from packages/e2e:
bun test tests/local/worker-trello-polling.test.ts
```

### Worker Trello dependency gate (`Depends on:`)

`tests/local/worker-trello-dependencies.test.ts` starts the real `devintern worker`
against the Trello fake with a one-second `poll_interval` and a `task_query` that
matches only the dependent card (DEP). DEP's description names the blocker card
(BLK) on a `Depends on:` line. The suite proves that:

- While BLK sits in an open list, DEP is held over several ticks: no run record,
  no fake-agent call, no list move, no comment. `worker queue --json` lists it as
  a `tracker` item, `waiting`, with `dependsOn: [BLK]` and the reason
  `BLK not done (Doing)`.
- Moving BLK to `Done` (card URL form) or archiving it (bare short link form),
  then editing DEP, runs DEP exactly once, and it leaves the queue.
- A short link that matches no card waits with `not found` and logs the
  "names blockers trello cannot find" warning.
- When the blocker status read returns HTTP 500, DEP waits with
  `could not read DEP's blockers from trello: …` and runs once reads recover.

Prerequisites: none beyond the built CLI. No Trello account or network access is
needed. The tests skip only when `packages/code/dist` is absent.

```bash
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or only this suite, from packages/e2e:
bun test tests/local/worker-trello-dependencies.test.ts
```

### Worker Trello polling through a GitLab forge (PR path)

`tests/local/worker-trello-gitlab-pr.test.ts` runs the real `devintern worker`
with `--create-pr --skip-clarity-check` against the Trello fake, with a
one-second `poll_interval` and a `task_query` of `is:open <marker>` that matches
the card in every list. The repo remote is a loopback GitLab project
(`helpers/fake-gitlab-forge.ts` with merge-request creation, wired through
`helpers/tracker-forge-pr.ts`), so the run opens a real MR. The board lists come
from `.devintern-code/settings.json` committed to the repo, and a refusing
recording proxy proves nothing else is contacted. The fake records every list
move the product makes (`listMoves`).

The first test proves that the polled card gets exactly one MR from
`feature/<key>` to the default branch, moves to `Doing` and then `Review`, gets
one implementation comment, and is recorded with the forge MR URL in the run
record and `agent_prs`, with a PR-created actioned marker (`transitioned = 1`,
`transition_status = Review`). The worker's own move and comment are new board
actions, yet later ticks log `skipping <key> (already actioned; no change since
the PR)` and run nothing. A human edit runs the card exactly once more, leaves
the first MR unchanged, and ends in `Review` again. It also checks that the
forge and the fake saw no unexpected or unauthenticated requests and that no
token leaked into output, posted bodies, or fixture files.

The second test sets `pr_status` to `E2E Missing Review`, a list the board does
not have. The run still succeeds and keeps its MR, the worker logs
`Failed to transition <key> to 'E2E Missing Review'` and records the card as
actioned locally (`transitioned = 0`), the card stays in `Doing` (no list is
created or picked instead), and later ticks skip it without a second MR.

Prerequisites: none beyond the built CLI. The tests skip only when
`packages/code/dist` is absent.

```bash
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or only this suite, from packages/e2e:
bun test tests/local/worker-trello-gitlab-pr.test.ts
```

### Worker Trello polling through failed polls

`tests/local/worker-trello-poll-errors.test.ts` runs the real `devintern worker`
with a one-second `poll_interval` against the Trello fake, which can fail the
board actions feed or the card search with an HTTP status (`pollFailures`,
`providers/fake-trello-poll-failures.ts`). Both tests let the worker handle one
card, then create a second ready card during the failure.

- Card search: `/1/search` answers 503, before and after a worker restart.
- Board actions feed: it answers 500, 429 and 401 in turn, and the worker never
  searches meanwhile.

Both prove that the worker stays up, logs each failed tick, keeps its saved
cursor, repeats the old `since` value, and starts no agent. After recovery the
second card runs exactly once without another board action, and the first card
does not run again. The key and token travel in the URL, so the tests also check
that neither, raw or URL-encoded, reaches the worker output or a file in the
fixture. A refusing recording proxy proves that nothing else was contacted.

Prerequisites: none beyond the built CLI. The tests skip only when
`packages/code/dist` is absent.

```bash
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
# or only this suite, from packages/e2e:
bun test --timeout 30000 tests/local/worker-trello-poll-errors.test.ts
```

### Trello attachments

`tests/local/tracker-trello-attachments.test.ts` runs the built CLI once through `helpers/attachment-run.ts`, which routes
the download hosts to two loopback `FakeUploadHost`s and checks that no
credential is printed or saved. Uploads on `trello.com` and `api.trello.com` are fetched with the header; a redirect target, an upload on a storage host, and another path on `trello.com` are fetched without it. A renamed upload keeps its original file name on disk. A 404 and a 401 are each warned about. An attached link is ignored. Two files called `spec.txt` are both
kept, `../../escape.txt` stays in the attachment directory, and the prompt links
every saved file. It skips when `packages/code/dist/index.js` is absent.
