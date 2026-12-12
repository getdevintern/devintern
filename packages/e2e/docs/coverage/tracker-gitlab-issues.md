# GitLab Issues tracker e2e coverage

Scope: local GitLab and GitLab.com Issues as the task tracker. Live run setup is in the [README](../../README.md#remote-tracker-fixtures).

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Local GitLab Issues: key and `--query`, status labels, comment, decoy

- Surface: External dependency: task trackers
- Status: `live`
- Evidence: `tests/code/gitlab-tracker.test.ts`
- Missing: Issue URL forms and estimation against a live instance (both covered offline below).
- Last reviewed: 2026-11-23

### GitLab.com Issues: key and `--query`

- Surface: External dependency: task trackers
- Status: `live`
- Evidence: `tests/code/gitlab-com-tracker.test.ts`
- Missing: Estimation, reopen/closed handling.
- Last reviewed: 2026-11-17

### GitLab Issues worker: offline polling, status labels, and is_blocked_by dependency gate

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-dependencies.test.ts`, `providers/fake-gitlab-issues.ts`
- Missing: Real Premium blocking links on a live instance (the fake stands in for `GET /projects/:id/issues/:iid/links`); blocker read failures are covered by the fail-closed row below; `merged`/`stacked` modes for a blocker the worker implemented; numeric `GITLAB_PROJECT` ids; `assignee:@me` and free-text `search` queries in worker mode.
- Last reviewed: 2026-11-22

### GitLab Issues: `--estimate` comment-only estimation (offline fake)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-gitlab-issues-estimation.test.ts`, `providers/fake-gitlab-issues.ts`; run with `bun run --filter @devintern/e2e test`
- Missing: Estimation against a live GitLab instance; ~~`--query` selection and `--skip-comments` with `--estimate`~~ (covered, gap `e2e-tracker-gitlab-issues-estimate-query-skip-comments`); ~~scheduled `[[estimations]]` sweeps for GitLab~~ (covered by the row below); free-text `search` and `assignee:` qualifiers in an estimation query; the run output states only that no story points field exists, the comment-only wording is in `--help`. Observed (unconfirmed intent): `--skip-comments --estimate` on GitLab writes nothing, then counts the attempt as failed (`Estimation wrote nothing to the tracker`), records a `failed` run, and exits 1. The docs define only that no comment is posted, so the test asserts the no-write part and logs the rest.
- Last reviewed: 2026-12-01

### GitLab Issues: scheduled `[[estimations]]` sweep (gap `e2e-tracker-gitlab-issues-scheduled-estimation`)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-scheduled-estimation.test.ts`, `providers/fake-gitlab-issues.ts`, `helpers/worker.ts` (`estimations`), `helpers/recording-proxy.ts`; run with `bun run --filter @devintern/e2e test`
- Missing: A sweep against a live GitLab instance; cron schedules, `team`-scoped GitLab estimations, and usage-limit aborts mid-sweep for GitLab (covered generically for other trackers only); more than 100 matches (the client reads one page).
- Last reviewed: 2026-12-01

### GitLab Issues: issue URL task arguments (offline fake)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-gitlab-issues-url-forms.test.ts`, `providers/fake-gitlab-issues.ts`; run with `bun run --filter @devintern/e2e test`
- Missing: Live-instance URLs. Limitation: only the iid is read from a URL. A URL whose host or project differs from `GITLAB_BASE_URL`/`GITLAB_PROJECT` runs the same-numbered issue of the configured project instead of being rejected (not asserted). `/-/work_items/<iid>` URLs are rejected as invalid references.
- Last reviewed: 2026-11-23

### GitLab Issues worker: blocker read failure holds the issue (fail-closed, offline fake)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-dependencies.test.ts` (failing blocker read scenario), `providers/fake-gitlab-issues.ts` (`failLinks`); run with `bun run --filter @devintern/e2e test`
- Missing: Network errors and timeouts on the links read (only HTTP 503 is injected); 404 from a GitLab Free instance on the links endpoint; a failing read on a live instance.
- Last reviewed: 2026-11-23

### GitLab Issues worker: post-PR status label and PR-actioned dedupe via offline GitLab forge (same instance, reused tracker token)

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-gitlab-pr.test.ts` (first test), `helpers/gitlab-instance-front.ts`, `helpers/tracker-forge-pr.ts`, `providers/fake-gitlab-issues.ts`; run with `bun run --filter @devintern/e2e test`
- Missing: A live GitLab instance; a tracker project that is also the code-host project (the fakes use two projects on one origin). Whether the re-run after an edit should open a second MR is unconfirmed intent, as for the sibling trackers: the test asserts only that no source branch gets two MRs and the first MR is unchanged.
- Last reviewed: 2026-11-30

### GitLab Issues worker: unappliable `prStatus` label degrades to the local actioned marker

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-gitlab-pr.test.ts` (second test); run with `bun run --filter @devintern/e2e test`
- Missing: A `prStatus` missing from `GITLAB_STATUS_LABELS` but defined on the project (only the project-label case is covered: it is what `transitionIssueStatus` rejects); a label catalog over one page.
- Last reviewed: 2026-11-30

### GitLab Issues worker: tracker token is not reused for a different code-host instance

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/worker-gitlab-issues-gitlab-pr.test.ts` (third test); run with `bun run --filter @devintern/e2e test`
- Missing: Instance URLs that differ only in form (trailing slash, case, default port), which `normalizeCodeHostUrl` treats as equal; the token-reuse branch for the relay, review-conflict, and artifact-upload callers of `resolveGitLabCodeHostConfig`.
- Last reviewed: 2026-11-30

### GitLab Issues: full-URL uploads download through the project uploads API with a pinned PRIVATE-TOKEN

- Surface: External dependency: task trackers
- Status: `default`
- Evidence: `tests/local/tracker-gitlab-issues-attachments.test.ts`, `providers/fake-gitlab-issues.ts` (`serveUpload`, `uploadRequests`), `providers/fake-linear-uploads.ts` (redirect target); run with `bun run --filter @devintern/e2e test`
- Missing: A live GitLab.com or Self-Managed instance (real uploads API, sign-in and object-storage behaviour, and the 17.4+ version requirement); an instance under a base path; numeric `GITLAB_PROJECT`; uploads of another project (the download always asks the configured project); uploads in related issues (GitLab returns none).
- Last reviewed: 2026-12-12

## Tracker plan status

### Local GitLab Issues

- Default `test`: no
- Opt-in suite: `test:e2e:tracker:gitlab`
- Notes: Existing live suite; creates and deletes a dedicated project.
- Last reviewed: 2026-11-17

### GitLab.com Issues

- Default `test`: no
- Opt-in suite: `test:e2e:tracker:gitlab-com`
- Notes: Existing live suite; pre-created project, issues only, project retained.
- Last reviewed: 2026-11-17

## Test notes

`tests/local/worker-gitlab-issues-dependencies.test.ts`, `tests/local/worker-gitlab-issues-scheduled-estimation.test.ts`, `tests/local/tracker-gitlab-issues-estimation.test.ts`, and `tests/local/tracker-gitlab-issues-url-forms.test.ts` run in the default offline suite and need no GitLab account, token, or container:

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

`providers/fake-gitlab-issues.ts` is a loopback GitLab REST v4 stand-in (`127.0.0.1:0`) that serves only the issue endpoints the worker calls: issue list (`state`, `labels`, `search`, `updated_after`, `X-Total`), single issue get/update (`add_labels`, `remove_labels`, `state_event`), project labels, notes, issue links, and `/user`, and project uploads (bytes, redirect, HTML page, or 404 as each test configures; only how the token header compared is recorded). It checks `PRIVATE-TOKEN` against a random per-run token (401 otherwise), answers any other route or project with 404, and records method, path, and status only.

Scenarios:

1. Polling: with `task_query = "is:open label:e2e-todo"` and `poll_interval = 1`, the ready issue runs once: branch on the bare remote, a succeeded run record, `e2e-todo` swapped for `e2e-in-progress` (a non-status label survives), and one implementation comment. An unlabelled open decoy and a closed labelled decoy are never written to, and later ticks do not re-run the issue.
2. Dependency gate: the ready issue `is_blocked_by` an open same-project issue (keyed by iid) and an open cross-project issue (keyed `group/project#iid`), and also has `relates_to` and `blocks` links to open issues. Across several link reads it gets no label change, comment, or branch, and `worker queue --json` lists it as a waiting `tracker` item with both blockers in `dependsOn`. Closing the same-project blocker leaves it waiting on the cross-project one; closing that too runs it exactly once. Each release bumps the dependent's `updated_at` instead of waiting out the gate's backoff.
3. Blocker read failure: the ready issue's links read answers HTTP 503 on every call. Across several reads the issue gets no run, agent call, label change, note, or branch; `worker queue --json` lists it as `waiting` with no `dependsOn` and a reason naming the failed read, and the worker log records the wait. Once the fault is cleared (and `updated_at` bumped), it runs exactly once.

`tests/local/tracker-gitlab-issues-estimation.test.ts` runs one-shot `devintern <issue> --estimate` against the fake, with the issue backdated two days because the CLI skips issues created less than 24 hours ago. It proves:

- `--help` describes GitLab estimation as comment-only, and the run logs that no story points field was found.
- The first run posts exactly one estimation note on the selected issue and writes nothing else: title, description, labels, and state are unchanged. It records one `estimate` run, writes no branch or commit, and leaves the decoy untouched.
- A second run on the unchanged issue is skipped before the agent is called.
- After a human edit, the next run rewrites the same note in place (`PUT …/notes/:note_id`) with the new points, with no second note.
- `--query "is:open label:e2e-needs-estimate" --estimate` sends one issue list with `state=opened&labels=e2e-needs-estimate` (no free-text `search`), posts one note on each of the two labelled open issues, records two `estimate` runs, and never writes to an open unlabelled decoy or a closed labelled decoy.
- `--query … --estimate --skip-comments` calls the agent once but writes nothing to the issue (no note, label, or `updated_at` change) and logs both `Skipping estimation comment (--skip-comments)` and `No story points field found`. The docs (`usage.md`) define only that no comment is posted. The exit code (1) and the `failed` run record with `Estimation wrote nothing to the tracker` are printed by the test as `[observed]`, not asserted.

`tests/local/worker-gitlab-issues-scheduled-estimation.test.ts` runs a real `devintern worker` with `[defaults].tracker = "gitlab"` pointed at the fake and one `[[estimations]]` entry (`interval = "15m"`, `query = "is:open label:e2e-needs-estimate"`). Each sweep is made due by stopping the worker, moving the schedule cursor back, and restarting it. It proves:

- The first start only registers the schedule (`interval:15m`) with no search, run, or write.
- Sweep 1 sends one filtered issue list, posts exactly one estimation note on each of two backdated matching issues, and changes no labels. It records two succeeded `estimate` runs attributed to `gitlab-groom` (no branch, PR, or repo), also shown by `worker runs --json`. A just-created matching issue is selected and skipped (`< 24h`); an open unlabelled decoy and a closed labelled decoy get no write.
- Sweep 2 on unchanged issues searches again but calls no agent and writes nothing.
- After a description edit, sweep 3 re-estimates only that issue with a single `PUT …/notes/:note_id` on its existing note (new points, no second note); the other issue is skipped.
- The bare remote and seed checkout stay at the fixture commit, the refusing recording proxy sees no request, the fake sees no unrouted or 401 request, the token is absent from the worker log, and the worker stops gracefully.

Prerequisites are the built CLI and `git`. The test owns its temporary root, the fake, and the proxy, and releases each in `finally` independently, reporting any that fail.

`tests/local/tracker-gitlab-issues-url-forms.test.ts` passes three issue URLs to one batch run: `<base>/<project>/-/issues/<iid>`, the legacy `<base>/<project>/issues/<iid>/` with a trailing slash, and `…/-/issues/<iid>?scope=all#note_…`. Each resolves to its own issue, the same as the bare iid. Each gets a run record keyed by the iid, a `feature/<iid>` branch, its own prompt, a status-label swap, and one implementation note. A decoy carrying the ready label is never written to. A `/-/work_items/<iid>` URL fails with `Invalid GitLab issue reference` and makes no writes or agent call.

`tests/local/tracker-gitlab-issues-attachments.test.ts` runs one-shot `devintern <iid>` against the fake, with `127.0.0.1` as the instance and a second loopback host addressed as `localhost`. It reads the prompt the fake agent received (`E2E_AGENT_PROMPT_FILE`). It proves:

- Full-URL uploads in the description and in comments (`<project>/uploads/…`, `<project>/-/uploads/…`, `-/project/<id>/uploads/…`, a percent-encoded name, and an `.html` file) are each requested once from `GET /api/v4/projects/<project>/uploads/<secret>/<filename>` with `PRIVATE-TOKEN`. They are written to `<output>/<iid>/attachments` (a repeated name gets a `-2` suffix), and the prompt links the local paths.
- A redirect from the uploads API to the second host is followed and saved, and that host receives the token in no header.
- A relative `/uploads/…` link, an upload URL on another origin, and an instance URL under `/api/…` cause no upload request.
- A 200 `text/html` sign-in page for `diagram.png` and a 404 save nothing; the prompt keeps the original links and the run succeeds.
- A name that decodes to `../escape.png` is saved as `escape.png` inside the attachment directory and nowhere else.
- The token appears in neither CLI output nor any file under the test root.

Run it alone with `bun test tests/local/tracker-gitlab-issues-attachments.test.ts` from `packages/e2e` after building the CLI.

All these files need only the built CLI and `git`. Each test owns a temporary root (HOME, workspace, state databases, output directory, and bare remote), a loopback fake on `127.0.0.1:0` with a random token, and the deterministic `helpers/fake-agent.ts`. All of it is removed in `finally`. The tests assert that the token never appears in CLI output or the worker log.

`tests/local/worker-gitlab-issues-gitlab-pr.test.ts` covers the worker PR path for a polled GitLab issue. The repo remote is a loopback GitLab project (`helpers/fake-gitlab-forge.ts`), so the real MR client opens an MR. The poll query is `is:open <marker>`, so it matches the issue in every status label and only the actioned gate keeps it from running again. `GITLAB_STATUS_LABELS` lists the todo, in-progress, review, and missing-review labels.

1. Same instance, reused token: `helpers/gitlab-instance-front.ts` serves the issues fake and the forge from one origin (the tracker project's `/issues…` and `/labels` go to the issues fake, everything else to the forge, and `web_url` values are rewritten to the front). `GITLAB_BASE_URL` and `GITLAB_CODE_HOST_URL` are both the front, the forge expects the tracker token, and `GITLAB_CODE_HOST_TOKEN` is unset. The issue opens exactly one MR, gets a succeeded run with that MR URL, one `agent_prs` row, and one summary note. Its labels move from `e2e-todo` to `e2e-review` (a non-status label survives), and the actioned marker is verified with `transition_status = e2e-review`. Later ticks skip it with no run, MR POST, note, or label write. An `updated_at` bump alone keeps it skipped; a description edit re-runs it exactly once without a second MR from the same branch.
2. Unappliable `prStatus`: `e2e-missing-review` is not a project label, so the post-PR transition fails with `Failed to transition …`. The MR is still opened once, the run succeeds, the issue keeps `e2e-in-progress`, the marker has `transitioned = 0`, and later ticks do not re-run it.
3. Token scope: the tracker is the issues fake and `GITLAB_CODE_HOST_URL` is the forge (two origins), with no `GITLAB_CODE_HOST_TOKEN`. The branch is pushed, but the run is `failed` with the outcome reason and log line `GitLab code-host client not configured. Set GITLAB_CODE_HOST_TOKEN; the tracker token is reused only when both instance URLs match.` The forge receives no request, no MR or `agent_prs` row exists, and the no-PR actioned marker stops re-runs. The worker is then restarted with `GITLAB_CODE_HOST_TOKEN` set to the forge token and the issue edited: one MR opens, the forge records no token mismatch (every forge route checks `PRIVATE-TOKEN`), and the issue moves to `e2e-review`.

Prerequisites are the built CLI and `git`. Each test owns its temporary root, the loopback fakes, the front, and a refusing recording proxy that must see no request, and removes all of them in `finally`. Tokens are random per run; the tests assert that neither the raw nor the URL-encoded token appears in worker output, posted bodies, the state DB, or leftover files.
