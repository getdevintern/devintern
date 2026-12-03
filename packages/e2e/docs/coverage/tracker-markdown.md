# Markdown tracker e2e coverage

Scope: local Markdown task files and mixed Markdown/tracker batches.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Markdown file tasks (single)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/cli.test.ts`, `WorkerFixture`
- Missing: Markdown directory queries and status semantics are limited by design.
- Last reviewed: 2026-11-17

### Multiple Markdown files and mixed tracker-key batches

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/cli-batch.test.ts`
- Missing: Additional tracker combinations.
- Last reviewed: 2026-11-17

### Markdown worker: Depends on line holds a polled task until its blocker is done

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-markdown-dependencies.test.ts` ("Markdown Depends-on line holds a polled task until its blocker is done or cancelled"; gap `MD-DEP-1`). `task-12` (`Depends on: api-schema`) and `task-13` (`Depends on: docs-update`) are `status: todo`, and both blockers are `in-progress`. `worker queue --json` lists each as a `markdown` tracker item with `dependencyState: "waiting"`, the blocker in `dependsOn`, and the reason `<blocker> not done (in-progress)`. Across two more gate re-checks there is no run record, no agent call, no pushed `feature/<key>` branch, and the file stays `todo`. Setting `api-schema` to `done` and then `docs-update` to `cancelled` (each followed by an edit of the dependent) releases each dependent exactly once: the run succeeds, the branch is pushed, the status leaves `todo`, the task leaves the queue, and it is not run again on later ticks. The blockers themselves are never run.
- Evidence (gap `MD-DEP-3`): same file, "Markdown Depends-on with several blockers waits until every one of them is done". `task-30` (`Depends on: auth-schema, auth-client`, comma) and `task-31` (`Depends on: ui-theme ui-icons`, space; the docs allow both separators) each have one `done` and one `in-progress` blocker. `worker queue --json` shows `dependencyState: "waiting"`, both blockers in `dependsOn` in written order, and a reason naming only the unfinished one (`auth-client not done (in-progress)`, `ui-icons not done (in-progress)`). Across two more gate re-checks there is no run, agent call, or pushed branch, and both files stay `todo`. Marking the last open blocker `done` (then editing the dependent) runs each dependent exactly once, while the other stays held until its own last blocker is done.
- Evidence (gap `MD-DEP-4`): same file, "Markdown Depends-on blockers marked complete, completed, or closed release their dependents". `task-40`, `task-41`, and `task-42` are held on `in-progress` blockers `export-1`, `export-2`, `export-3`; moving each blocker to `complete`, `completed`, and `closed` in turn releases its dependent exactly once while the remaining dependents stay held. This matches `docs/code/worker.md` ("done, complete(d), closed, or cancel(l)ed").
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`.
- Missing: A blocker the worker itself implemented in stacked mode (merged mode on GitLab is now covered by `MD-DEP-6`, below; stacked PR maintenance is GitHub-only, so it needs a GitHub PR fake); team-scoped keys in a multi-team workspace; release without editing the dependent (the waiting backoff path); status spellings with different case or surrounding whitespace (`Done`, `Closed`).
- Last reviewed: 2026-12-03

### Markdown worker: unknown ticket-shaped blocker waits as not found; non-key words are ignored

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-markdown-dependencies.test.ts` ("Markdown Depends-on unknown ticket-shaped keys wait as not found; prose words are ignored"; gap `MD-DEP-2`). `Depends on: PROJ-12, local-missing-thing` with no such task files holds the task with `dependsOn: ["PROJ-12", "local-missing-thing"]` (the tracker key keeps its case), a reason containing `PROJ-12` and `not found`, and the warning `names blockers markdown cannot find`. It stays held, with no run or branch, across two more gate re-checks. A task whose only lines are `Depends on: database (see task-99)` and `Depends on: misc words - after task-98` runs at once and exactly once: `database` and `misc words` are not key-shaped, and the key-shaped words after the parenthesis or dash are ignored. The product matches `docs/code/worker.md`.
- Evidence (gap `MD-DEP-5`): same file, "Markdown Depends-on ignores non-key words and resolves keys by case and with a .md suffix". `task-50` with only `Depends on: third-party, v2` (no such files) runs at once and exactly once, with no gate verdict row and no `names blockers markdown cannot find` warning: the words pass the markdown key check (hyphen or digit) but are not ticket-shaped, as `docs/code/worker.md` describes.
- Observed (unconfirmed intent): a key whose task file name differs only in case resolves to that file in both directions. `Depends on: orders-api, Ledger-9` with files `Orders-API.md` and `ledger-9.md` (both `in-progress`) holds `task-51` with `dependsOn: ["orders-api", "ledger-9"]` (the sanitized, lowercased file stem) and the reason `orders-api not done (in-progress); ledger-9 not done (in-progress)`, not `not found`; marking both files `done` runs it exactly once. The docs do not say whether keys are case-insensitive.
- Observed (unconfirmed intent): a key written with its `.md` suffix resolves to the file. `Depends on: billing-7.md` holds `task-52` with `dependsOn: ["billing-7"]` and the reason `billing-7 not done (in-progress)`; marking `billing-7` `done` runs it exactly once. The docs describe keys as "file names without `.md`" and do not mention the suffix form.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`.
- Missing: Confirmation in the docs of the case-insensitive and `.md`-suffix resolutions above; two files whose names differ only in case (which one wins is not covered).
- Last reviewed: 2026-12-01

### Markdown worker: a Depends-on blocker the worker implemented holds its dependent until the blocker's GitLab MR merges (merged mode)

- Surface: External dependency: task trackers; code host: GitLab
- Status: `default`
- Evidence: `tests/local/worker-markdown-dependency-merged-mr.test.ts` ("Markdown Depends-on blocker the worker implemented holds its dependent until the blocker's GitLab MR merges"; gap `MD-DEP-6`; the task brief named it `MD-DEP-5`, which the row above already uses). The repo remote is the loopback `FakeGitlabForge` with MR creation, and the dependency mode is the GitLab default (`merged`, not set in the workspace). Blockers `task-60` and `task-62` and dependents `task-61` (`Depends on: task-60`) and `task-63` (`Depends on: task-62`) all start `todo`. Each blocker runs once, opens one MR against the default branch, is registered in `agent_prs` as an open `gitlab` row, and its file is set to `Done` by the run. With the tracker saying done but the MR open, `worker queue --json` shows each dependent with `dependencyMode: "merged"`, `dependencyState: "waiting"`, and the reason `<blocker> PR #<n> not merged`, across three more gate re-checks with no run, branch, or MR. Serving `task-60`'s MR as `merged` (with `merged_at`) makes the GitLab MR poller log `is merged; unwatching` and close the `agent_prs` row with `close_reason = merged`, `host_merged_at` equal to the served `merged_at`, and `merged_into` the default branch. `task-61` then runs exactly once: its branch contains the default-branch tip and not the blocker's branch, and its MR targets the default branch. Closing `task-62`'s MR without merging while its file says `in-review` makes `task-63` `blocked` with `task-62 PR #<n> closed without merging` (three re-checks, no run); setting the file to `done` then runs it exactly once, as `docs/code/worker.md` describes. No unserved forge route, no auth failure, no forge mutation other than MR creation, and no token residue.
- Run: `bun run --filter @getdevintern/code build`, then `bun run --filter @devintern/e2e test`.
- Missing: Stacked mode (GitHub only; needs a GitHub PR fake). A real git merge on the remote (the fake only serves the merged state, so the dependent's base does not contain the blocker's commit). Observed (unconfirmed intent): after opening the MR, the Markdown run itself writes `status: Done` to the blocker file, and the tracker's done status overrides a locally blocked blocker (`trackerBlockerFacts`). So when the blocker's MR is closed without merging and nobody edits the file, the dependent is released and runs on the next check instead of staying blocked. This was observed once with a throwaway variant of the test and is not asserted. `docs/code/worker.md` says a blocker whose PR was closed without merging "keeps the ticket blocked" until it is marked done; it does not say that the worker's own post-PR status write counts as marking it done.
- Last reviewed: 2026-12-03

## Tracker plan status

### Markdown

- Default `test`: no
- Opt-in suite: `test:trackers` (read-only path)
- Notes: Plain files, no credentials.
- Last reviewed: 2026-11-17

## Test notes

### Worker dependency gate

`tests/local/worker-markdown-dependencies.test.ts` starts the built worker with the default `markdown` tracker, `MARKDOWN_TASKS_DIR` pointed at a tasks folder inside the fixture root, `task_query = "status=todo"`, and `poll_interval = 1`. It uses the deterministic fake agent with a unique description marker. Markdown has no fake server to count ticks against, so the suite counts gate re-checks through the `updated_at` of the dependent's `tracker_dependencies` row in `queue.db`. It releases a dependent by editing the blocker's `status:` and then touching the dependent: the new modification time is a new update stamp, so the task is re-checked on the next tick instead of after the waiting backoff.

The file holds five tests, each with its own worker and tasks folder:

| Test                                                                          | Gap        | What it proves                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "... holds a polled task until its blocker is done or cancelled"              | `MD-DEP-1` | One blocker per line; `done` and `cancelled` release the dependent once.                                                                                           |
| "... unknown ticket-shaped keys wait as not found; prose words are ignored"   | `MD-DEP-2` | Missing ticket-shaped keys hold as `not found`; prose and words after `(` or `-` are ignored.                                                                      |
| "... with several blockers waits until every one of them is done"             | `MD-DEP-3` | Comma- and space-separated lists; the task is held, with only the unfinished blocker in the reason, until the last blocker is done.                                |
| "... blockers marked complete, completed, or closed release their dependents" | `MD-DEP-4` | Each of the three status spellings counts as done and releases its dependent exactly once.                                                                         |
| "... ignores non-key words and resolves keys by case and with a .md suffix"   | `MD-DEP-5` | `third-party` and `v2` are ignored; a key resolves to a file whose name differs only in case, and a `.md` suffix is accepted (both recorded as observed behavior). |

Run it with the default offline suite (`bun run --filter @devintern/e2e test`) after `bun run --filter @getdevintern/code build`. It has no prerequisites: no network, no credentials, and no tracker account.

### Worker dependency gate with a GitLab MR blocker

`tests/local/worker-markdown-dependency-merged-mr.test.ts` (gap `MD-DEP-6`) starts the built worker with the default `markdown` tracker (`MARKDOWN_TASKS_DIR` inside the fixture root, `task_query = "status=todo"`, `poll_interval = 1`) and points the repo remote at a loopback `FakeGitlabForge` through `startForgeRemote` (`helpers/tracker-forge-pr.ts`): `GITLAB_CODE_HOST_URL` and a per-test fake token, and a git `insteadOf` rewrite onto the local bare repository. The GitLab MR poller shares the 1-second poll interval. The test marks MRs merged or closed with `FakeGitlabForge.mergeMergeRequest` and `closeMergeRequest`, which only change the state the forge serves (`state`, `merged_at`); no branch moves. Gate re-checks are counted through the dependent's `tracker_dependencies.updated_at`, and a held dependent is re-checked by touching its file. It runs in about 35 seconds.

Run it with the default offline suite (`bun run --filter @devintern/e2e test`) after `bun run --filter @getdevintern/code build`. It has no prerequisites: no network, no credentials, and no tracker or GitLab account.
