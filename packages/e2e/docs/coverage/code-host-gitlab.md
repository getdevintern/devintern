# GitLab code host e2e coverage

Scope: GitLab Self-Managed and GitLab.com as the code host, including the live GitLab worker suite. Shared delivery notes: [code-hosts.md](code-hosts.md).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### GitLab Self-Managed: MR, default branch, invalid API credentials

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/gitlab.test.ts`
- Missing: —
- Last reviewed: 2026-11-17

### GitLab Self-Managed: collision, rejected push, address-review

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/gitlab-lifecycle.test.ts`
- Missing: Standalone `address-review` CLI options.
- Last reviewed: 2026-11-17

### GitLab Self-Managed worker: injected task, polling, CI repair/escalation, review, conflict

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/gitlab-worker.test.ts`
- Missing: Automations, estimations, quiet hours, failover, orphan recovery, service, auto-update.
- Last reviewed: 2026-11-17

### GitLab.com: implement, push, MR, invalid API credentials

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/gitlab-com.test.ts`
- Missing: Worker/lifecycle/review/CI/conflict coverage.
- Last reviewed: 2026-11-17

### GitLab: CI repair gives up with one MR note quoting the agent

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-ci-escalation.test.ts` (`bun run --filter @devintern/e2e test`), a real `devintern worker` with `CI_FIX_MAX_ATTEMPTS=1`, a relayed `ci.changed` and `helpers/fake-gitlab-forge.ts`. A CI-fix turn that edits nothing ends in exactly one MR note, the only write to the forge, naming the failed job, "after 1 attempt(s)", the quoted summary block and the GitLab recovery sentence ("Push a new commit and I will take another look. Re-running the failed job is also an option."). One agent run, one failed `ci_fix` run, no push, MR head unchanged.
- Missing: Real GitLab and the polled (non-relay) trigger are not exercised. Not covered on GitLab: redaction and length cut of the explanation (covered on GitHub), the default budget of 3 attempts, budget renewal after a human push, and a failed note post.
- Last reviewed: 2026-12-23

### GitLab: CI escalation happens once per head, and without an assessment after a crash

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-ci-escalation.test.ts`. After the note, a new relay delivery for the same head, then a second failed job on it, each re-read the pipeline jobs but read no trace, start no run and add no note. An attempt where the agent crashes gives up with a note that has no assessment and no re-run hint.
- Missing: A worker restart after escalation. An explanation from an earlier attempt when the last one crashes.
- Last reviewed: 2026-12-23

### GitLab: pipeline artifacts in one managed MR note

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-artifact-note.test.ts` (`e2e-code-host-gitlab-artifact-note`), a real `devintern worker` whose `pipeline_file` plugin registers a text report and a PNG, against `helpers/fake-gitlab-forge.ts` with `providers/fake-gitlab-artifacts.ts`. The MR gets exactly one note, starting with the `devintern:artifacts:v1` marker, with the collapsed text, the image under an absolute URL on the forge's origin, and the private-project link-access notice. The upload was multipart with one `file` field, the file name, the media type and the exact PNG bytes. The token, plain or URL-encoded, is in no note, output, artifact or database.
- Missing: Real GitLab: a fake cannot detect provider drift in the uploads or notes API. `link` presentation, `artifact:` references, the `code-host` uploader, an instance under a path prefix, a custom CA or proxy, and a failed note request.
- Last reviewed: 2026-12-25

### GitLab: a refused artifact upload stays advisory

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-artifact-note.test.ts` (`e2e-code-host-gitlab-artifact-upload-failure`). With uploads answering 413, then 403, the MR is created and the task ends `done`. The note keeps the inline text and says the image was captured locally and why its upload failed; `worker runs artifacts` reports the same reason. Each upload is tried once.
- Missing: 401, 404 and 5xx answers, and a dropped connection. The instance's real size limit: the fake refuses by status, not by size.
- Last reviewed: 2026-12-25

### GitLab: a later artifact publication updates DevIntern's own MR note

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-artifact-note.test.ts` (`e2e-code-host-gitlab-artifact-note-update`). The first run is cancelled once its note is on the MR, then `worker add --resume` continues its branch and gets a 409 for the open MR. The second publication edits only DevIntern's note, with the new text, upload and access notice, and adds none. An older ordinary note and an older note with the same marker, both by other people, are unchanged.
- Missing: An own note beyond the first page of 100. Observed (unconfirmed intent): resuming a task that _succeeded_ does not reach its open GitLab MR. `PRManager.getChangeRequestState` only supports GitHub, so the run starts an `-attempt-2` branch and opens a second MR with its own note, while `docs/code/delegation-runs.md` says a branch whose PR is still open keeps working on that PR.
- Last reviewed: 2026-12-25

### GitLab: only Developer-or-higher members (and `GITLAB_REVIEWER_ALLOWLIST` names, when set) can start or feed a review run

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-review-access-gate.test.ts` (`e2e-code-host-gitlab-review-access-gate`, `bun run --filter @devintern/e2e test`), a real polling `devintern worker` on the MR it opened, against `helpers/fake-gitlab-forge.ts`. Notes by a Reporter (`access_level` 20) and a non-member (404) start no run, push nothing and post nothing, and the log names each author and "not a Developer-or-higher member". A Developer's note (30) then runs once; the prompt carries it, but neither outsider's note, nor a non-member's reply in the Developer's own thread. While the member lookup answers 500 nothing starts, and the log says access could not be checked (HTTP 500) and will be tried again, not that the author is no member; after it recovers the note runs once. With `GITLAB_REVIEWER_ALLOWLIST` naming one Developer (in different case), another Developer starts nothing and the listed one does.
- Missing: Real GitLab: a fake cannot detect provider drift in `members/all/:user_id` or its access levels, so live behavior is unproven. Relay and webhook triggers, `address-review`, access removed while a run is queued, a lookup that fails once a run has started, and bot accounts. Observed (unconfirmed intent): the allowlist only decides who starts a run. An unlisted Developer's open note still reaches the prompt of the run a listed one starts; `docs/code/gitlab-integration.md` only says "allowed to trigger", so the test does not assert either way.
- Last reviewed: 2026-12-27

### GitLab: a confidential tracker ticket is delivered as a neutral merge request

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-confidential.test.ts` (`e2e-code-host-gitlab-confidential-mr`, `bun run --filter @devintern/e2e test`), a real `devintern worker` polling `providers/fake-jira.ts` and delivering to `helpers/fake-gitlab-forge.ts`. A ticket labelled `Internal-Security`, with `CONFIDENTIAL_LABELS` listing `internal-security`, gives one commit `feat: implement <KEY>` and an MR titled `[<KEY>] Confidential change`. Unique markers from its title and description, one of them quoted in a commit the agent made itself, are in no request path or body sent to the forge, no commit message and no branch name. An ordinary ticket in the same workspace has its title in its commit and MR. A confidential run handed back as blocked is not pushed when the project's `visibility` is `public`, is missing, or its read answers 403 (the commit stays on the local branch); it is pushed with a neutral MR when `private`.
- Missing: Real GitLab: a fake cannot detect provider drift in the project or MR payloads, so live behavior is unproven. `internal` projects, `CONFIDENTIAL_TITLE_TAGS` and run artifacts on GitLab, labels from trackers other than Jira, runs that fail instead of being handed back, and review replies on a confidential MR.
- Last reviewed: 2026-12-26

### GitLab: nested subgroups, and an instance under a path prefix

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-subgroup-path-prefix.test.ts` (`e2e-code-host-gitlab-subgroup-path-prefix`, `bun run --filter @devintern/e2e test`), a real `devintern worker` against `helpers/fake-gitlab-forge.ts` serving `acme/platform/web/app`, at the server root and under `/gitlab`. An injected task pushes its branch and opens one MR; the run record, `agent_prs` (URL, instance URL, project path) and `worker prs --json` hold the full URL. Every API request is under the instance's `api/v4/`, for the numeric id or the fully encoded path, and a decoy `acme/web/app` on the same instance gets none. The fake serves nothing outside its prefix, a refusing proxy sees no other host, and the token, plain or URL-encoded, is in no output, posted body or stored file. Under `/gitlab`, a Developer's discussion starts one review run that pushes to the same branch and replies in that discussion; after the MR is merged the worker stops reading it, while it polls a second MR.
- Missing: Real GitLab: a fake cannot detect provider drift in project, MR or discussion payloads, or in how a relative-URL install reports them, so live behavior is unproven. SSH remotes and `GITLAB_CODE_HOST_ALIASES`, CI repair, conflict resolution, artifacts, `address-review` and relay or webhook triggers on a nested or prefixed project. A token leak to another loopback port would not be seen by the proxy.
- Last reviewed: 2026-12-28

### GitLab worker: a rejected merge request runs the ticket once

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/worker-gitlab-mr-rejected.test.ts` (`e2e-code-host-gitlab-mr-rejected`, `bun run --filter @devintern/e2e test`), a real polling `devintern worker` against `providers/fake-linear.ts` and `helpers/fake-gitlab-forge.ts` answering the create with 400. One agent run and one `POST merge_requests`; the branch is pushed, the run is `failed` with GitLab's message, the ticket comment says the worker will not run it again, and later polls skip it as actioned. Status classification (404, 422, the retryable statuses, network errors and the pre-creation failures) is covered by `packages/code/tests/gitlab-mr-client.test.ts`.
- Missing: Real GitLab: a fake cannot detect provider drift in which status a rejection uses, so live behavior is unproven. A retryable failure followed by a successful attempt on GitLab.
- Last reviewed: 2026-12-29

## Test notes

### `tests/local/worker-gitlab-mr-rejected.test.ts` (default offline suite)

Proves that a merge request GitLab rejects as invalid costs one agent run, not three. The forge's `mergeRequestCreation.rejection` option refuses the create. "Not re-run" is asserted after more polls of the task query, not after a sleep. One test.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-mr-rejected.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The test skips when the CLI is not built.

### `tests/local/worker-gitlab-ci-escalation.test.ts` (default offline suite)

Proves what a GitLab MR gets when CI repair runs out of attempts: one note quoting the agent's explanation, nothing more for later events on the same head, and no assessment after a crashed attempt. `poll_interval` is an hour, so only relay envelopes start work. `E2E_CI_NO_CHANGE_FILE` supplies the agent's no-change answer and `E2E_FAIL_ONCE_FILE` the crash. Three tests, about 10 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-ci-escalation.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### `tests/local/worker-gitlab-artifact-note.test.ts` (default offline suite)

Proves what reviewers see on a GitLab MR when a pipeline publishes artifacts: one note with the text and the uploaded image, a stated reason when the upload is refused, and an update in place on a later publication. A small plugin step copies evidence files the test writes, with a random PNG per run. The update test has the fake store the first note without answering, so the cancel always lands right after it. A refusing recording proxy proves nothing else was contacted. Three tests, about 7 to 30 s depending on machine load.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-artifact-note.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### `tests/local/worker-gitlab-review-access-gate.test.ts` (default offline suite)

Proves who can steer an agent run on a GitLab MR: outsiders start nothing and stay out of the prompt, a failing member lookup starts nothing until it recovers, and `GITLAB_REVIEWER_ALLOWLIST` narrows who starts a run. The worker opens the MR itself, so it is registered for polling the normal way. "Nothing started" is asserted after more polls of the MR's discussions, not after a sleep. Three tests, about 35 to 50 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-review-access-gate.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### `tests/local/worker-gitlab-confidential.test.ts` (default offline suite)

Proves that a Jira ticket marked confidential by a custom label keeps its title and description out of commits, branch names and everything sent to GitLab, and that a blocked confidential run is pushed only when GitLab reports the project as private. The fake forge records every write body for the search. Two tests, about 10 to 30 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-confidential.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### `tests/local/worker-gitlab-subgroup-path-prefix.test.ts` (default offline suite)

Proves that a project three subgroups deep is delivered to the right project and recorded under its full MR URL, also when the instance is installed under a path, and that review follow-up and unwatching work there. The forge's `projectPath`, `pathPrefix` and `decoyProjectPaths` options default to the old `fixture/repo` at the server root. "Stopped watching" is asserted while a second MR's discussions are being polled, not after a sleep. Two tests, about 13 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test --timeout 30000 tests/local/worker-gitlab-subgroup-path-prefix.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### Local GitLab lifecycle

Local GitLab additionally covers an actual rejected push using a read-only project
token, plus a review round trip. A Developer project bot opens an MR, a separate
human identity posts feedback, and `address-review` edits and pushes to that same
MR and replies to the discussion. A second CLI invocation must add no commit,
reply, or agent invocation. GitLab updates MR metadata asynchronously; the suite
waits for the pushed SHA before asserting the new head. Both project tokens expire
the next day and are removed with their disposable project.

### Local GitLab worker

Local GitLab also runs the worker daemon itself (`tests/code/gitlab-worker.test.ts`),
not the one-shot CLI. Each scenario provisions a separate private project and a
Developer project token, then starts the built `devintern worker` against a real
workspace. Coverage includes an injected task producing a labelled MR, GitLab
Issues polling with status transition and actioned deduplication, registered-MR
review polling, CI repair through an external failed commit status, retry-budget
escalation, and automatic conflict resolution after the base branch advances.
Hosted relay delivery, `worker connect gitlab` hook installation, and real
project-hook callbacks remain out of scope for the ordinary worker suite: they
need relay infrastructure or a GitLab container-to-worker callback path. The
relay's tracker `task.changed` contract is covered offline against a loopback
fake; see [Relay `task.changed` delivery (offline)](relay.md#relay-taskchanged-delivery-offline).
