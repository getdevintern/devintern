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

## Test notes

### `tests/local/worker-gitlab-ci-escalation.test.ts` (default offline suite)

Proves what a GitLab MR gets when CI repair runs out of attempts: one note quoting the agent's explanation, nothing more for later events on the same head, and no assessment after a crashed attempt. `poll_interval` is an hour, so only relay envelopes start work. `E2E_CI_NO_CHANGE_FILE` supplies the agent's no-change answer and `E2E_FAIL_ONCE_FILE` the crash. Three tests, about 10 s.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-ci-escalation.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

### `tests/local/worker-gitlab-artifact-note.test.ts` (default offline suite)

Proves what reviewers see on a GitLab MR when a pipeline publishes artifacts: one note with the text and the uploaded image, a stated reason when the upload is refused, and an update in place on a later publication. A small plugin step copies evidence files the test writes, with a random PNG per run. The update test has the fake store the first note without answering, so the cancel always lands right after it. A refusing recording proxy proves nothing else was contacted. Three tests, about 7 to 30 s depending on machine load.

Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/worker-gitlab-artifact-note.test.ts` from `packages/e2e`. Prerequisites: the built CLI and `git`; no credentials, network or container. The tests skip when the CLI is not built.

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
