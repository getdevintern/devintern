/**
 * Offline GitHub fake for a real `devintern worker` that opens its own PR and
 * follows it up (review polling, the auto-merge watcher).
 *
 * Builds on {@link FakeGitHubPulls} (pull, files, merge, check runs, commit
 * status, labels, issue comments) and adds what a worker calls beyond it:
 *
 * - `POST /repos/:o/:r/pulls` creates the PR (number 7); `GET .../pulls?head=`
 *   finds it. The head SHA and changed files are read from the local bare
 *   remote on every request, so a push by the worker is visible at once.
 * - `GET /repos/:o/:r` serves the repository metadata (default branch, push
 *   access, and `private` per {@link repoPrivate}), or the HTTP error set in
 *   {@link repoStatus}.
 * - `GET .../collaborators/:login/permission` answers `write` for everyone (the
 *   review author gate only lets people with write access steer a run), `read`
 *   for {@link readOnlyLogins}, and the HTTP error set in
 *   {@link permissionStatus}.
 * - `GET .../pulls/7` with the diff media type serves `git diff base...head`.
 * - `GET .../commits/<base>/status|check-runs` answer empty (the CI-permission probe).
 * - `GET .../pulls/7/reviews` and `.../pulls/7/comments` serve reviews and
 *   inline review comments the test adds with {@link addReview} and
 *   {@link addReviewComment}; `POST .../comments/:id/replies` and the review
 *   comment / issue comment `reactions` routes record the worker's answers.
 *   The review list carries an ETag, so an unchanged list revalidates as 304.
 *
 * CI state for the worker's CI-repair loop is set per head SHA with
 * {@link failCommitStatus} and {@link failWorkflowRun}; it serves the combined
 * status, `actions/runs?head_sha=`, `actions/runs/:id/jobs` and
 * `actions/jobs/:id/logs` for a SHA the test marked, with an ETag the client
 * can revalidate (`If-None-Match` answers 304). A run with a `notStartedReason`
 * serves its job as GitHub does for a job it refused to start, with the reason
 * in `check-runs/:id/annotations`. With {@link canRerunJobs}, `POST
 * .../actions/runs/:id/rerun-failed-jobs` starts the next attempt of the same
 * run id, which {@link finishRerun} ends; otherwise it answers 403. Every other SHA falls through
 * to the base fake (no statuses, green check run). With
 * {@link deriveMergeability} the PR's `mergeable` / `mergeable_state` follow
 * the bare remote: `dirty` when the head cannot merge cleanly into the base,
 * `clean` otherwise.
 *
 * Everything else stays a loud 404 in `unexpectedRequests`.
 */

import { FAKE_GITHUB_LOGIN, FakeGitHubPulls } from "./fake-github-pulls";
import type { FakeGitHubPullsRequest } from "./fake-github-pulls";

/** A review submitted on the PR. */
export interface FakeReview {
  id: number;
  state: "CHANGES_REQUESTED" | "COMMENTED" | "APPROVED";
  body: string;
  user: { login: string; type: string };
  submitted_at: string;
}

/** An inline review comment (or reply) on the PR. */
export interface FakeReviewComment {
  id: number;
  body: string;
  path: string;
  line: number;
  side: "RIGHT";
  diff_hunk: string;
  user: { login: string; type: string };
  created_at: string;
  in_reply_to_id?: number;
  pull_request_review_id?: number;
}

/** A reaction the worker added to a comment. */
export interface FakeReaction {
  kind: "pulls" | "issues";
  commentId: number;
  content: string;
}

/** A failed Actions workflow run on a head SHA, with one failed job and its log. */
export interface FakeWorkflowRun {
  id: number;
  name: string;
  jobId: number;
  jobName: string;
  log: string;
  /** Attempt served for the run; a re-run keeps the id and raises it. */
  attempt: number;
  /** `null` while a re-run is in progress. */
  conclusion: "failure" | "success" | null;
  /** GitHub refused to start the job, for this reason: no runner, no steps, no log. */
  notStartedReason?: string;
}

/** A failing legacy commit status on a head SHA. */
interface FakeFailedStatus {
  id: number;
  context: string;
  targetUrl: string;
}

/** A PR conversation comment as the repo-wide `issues/comments` feed serves it. */
export interface FakeFeedIssueComment {
  id: number;
  body: string;
  user: { login: string; type: string };
  created_at: string;
  html_url: string;
  issue_url: string;
}

/** The fields that decide whether a teammate's PR is eligible for auto-merge and base sync. */
export interface FakeTeamPr {
  /** `author_association` of the PR's author. */
  association: string;
  draft?: boolean;
  /** The repository's default branch (default: the PR's base branch). */
  defaultBranch?: string;
}

/** Login of the human reviewer the tests act as; never the token's user. */
export const FAKE_REVIEWER_LOGIN = "e2e-reviewer";

/** Author of a review or comment; GitHub reports Apps as `Bot` with a `[bot]` login. */
export interface FakeAuthor {
  login: string;
  type: "User" | "Bot";
}

const REVIEWER: FakeAuthor = { login: FAKE_REVIEWER_LOGIN, type: "User" };

export class FakeGitHubWorkerPulls extends FakeGitHubPulls {
  reviews: FakeReview[] = [];
  reviewComments: FakeReviewComment[] = [];
  reactions: FakeReaction[] = [];
  /** Derive `mergeable` / `mergeable_state` from the bare remote on every request. */
  deriveMergeability = false;
  /**
   * With {@link deriveMergeability}: GitHub is still computing the verdict, so
   * the PR reports `mergeable: null` / `mergeable_state: "unknown"`.
   */
  mergeabilityPending = false;
  /** PR conversation comments served by the repo-wide `issues/comments?since=` feed. */
  feedIssueComments: FakeFeedIssueComment[] = [];
  /** State the served PR reports (`"closed"` and `"merged"` both serve `state: "closed"`; merged sets `merged`). */
  pullState: "open" | "closed" | "merged" = "open";
  /** Head repository the served PR reports (a fork PR differs from {@link slug}). */
  headRepoFullName: string | undefined;
  /** Author the served PR reports (default: the token's user). */
  prAuthor: string | undefined;
  /**
   * Serve these fields, with the head repository, in the PR and in the open-PR
   * list. Without it the list names an `OWNER` and the PR has no association.
   */
  teamPr: FakeTeamPr | undefined;
  /** Logins whose collaborator permission is `read` instead of `write`. */
  readOnlyLogins = new Set<string>();
  /** Logins whose permission lookup fails with this HTTP status (404, 502, …). */
  permissionStatus = new Map<string, number>();
  /** Logins whose collaborator permission was probed, in request order. */
  permissionProbes: string[] = [];
  /** The token has `Actions: Write`; without it a re-run request answers 403. */
  canRerunJobs = false;
  /** `private` in the repository metadata; `undefined` omits the field. */
  repoPrivate: boolean | undefined;
  /** Fail the repository metadata read with this HTTP status (403, 404, …). */
  repoStatus: number | undefined;
  private readonly failedStatuses = new Map<string, FakeFailedStatus[]>();
  private readonly failedRuns = new Map<string, FakeWorkflowRun[]>();
  created: { title: string; body: string; head: string; base: string } | undefined;
  /** Bodies of `POST /pulls` without head/base (the doctor's permission probe). */
  readonly pullProbes: unknown[] = [];
  /** Bodies of `POST /pulls` that tried to create a PR. */
  readonly pullCreateAttempts: unknown[] = [];
  /** Answer the doctor's probe with this status instead of 422 (403, 404, 5xx). */
  probeResponse: { status: number; message: string } | undefined;
  /** Answer a real PR creation with this status instead of creating the PR. */
  createResponse: { status: number; message: string } | undefined;
  /**
   * Answers for the next `PUT .../merge` requests, consumed in order (one per
   * request); the PR is not merged by these. Empty falls through to the base
   * merge, which accepts a matching `sha` and answers 409 for a stale one.
   */
  mergeResponses: Array<{ status: number; body: Record<string, unknown> }> = [];
  /**
   * Move the PR head to this SHA when the next `PUT .../merge` arrives, as if a
   * push landed between the watcher's evaluation and the merge. The PUT (still
   * carrying the old `sha`) then fails with GitHub's 409; later requests report
   * the new head.
   */
  moveHeadOnNextMerge: string | undefined;
  private headShaOverride: string | undefined;
  private nextId = 100;

  /** @param bare Local bare repository serving as `https://github.com/<slug>.git`. */
  constructor(
    private readonly bare: string,
    baseRef: string,
  ) {
    super({
      headSha: "",
      baseSha: "",
      headRef: "",
      baseRef,
      files: [],
      mergeableState: "clean",
      checkRuns: [{ name: "ci", status: "completed", conclusion: "success" }],
      statuses: [],
    });
  }

  /** Submit a review, by default as the human reviewer. */
  addReview(
    state: FakeReview["state"],
    body: string,
    author: FakeAuthor = REVIEWER,
    submittedAt = new Date().toISOString(),
  ): FakeReview {
    const review: FakeReview = {
      id: this.nextId++,
      state,
      body,
      user: { ...author },
      submitted_at: submittedAt,
    };
    this.reviews.push(review);
    return review;
  }

  /**
   * Add an inline comment, optionally belonging to `review`. The author
   * defaults to the review's author, else the human reviewer.
   */
  addReviewComment(
    body: string,
    path: string,
    review?: FakeReview,
    author: { login: string; type: string } = review?.user ?? REVIEWER,
  ): FakeReviewComment {
    const comment: FakeReviewComment = {
      id: this.nextId++,
      body,
      path,
      line: 1,
      side: "RIGHT",
      diff_hunk: "@@ -1 +1 @@\n-old\n+new",
      user: { ...author },
      created_at: new Date().toISOString(),
      ...(review ? { pull_request_review_id: review.id } : {}),
    };
    this.reviewComments.push(comment);
    return comment;
  }

  /**
   * Add a PR conversation comment to the repo-wide feed (and the PR's own
   * comment list is untouched). Returns it so a test can read its id.
   */
  addFeedIssueComment(
    body: string,
    user: { login: string; type: string } = { login: FAKE_REVIEWER_LOGIN, type: "User" },
  ): FakeFeedIssueComment {
    const id = this.nextId++;
    const comment: FakeFeedIssueComment = {
      id,
      body,
      user,
      created_at: new Date().toISOString(),
      html_url: `${this.prUrl}#issuecomment-${id}`,
      issue_url: `https://api.github.com/repos/${this.slug}/issues/${this.number}`,
    };
    this.feedIssueComments.push(comment);
    return comment;
  }

  /** Report a failing commit status `context` on `sha`; other SHAs stay unaffected. */
  failCommitStatus(sha: string, context: string): void {
    const id = this.nextId++;
    const list = this.failedStatuses.get(sha) ?? [];
    list.push({ id, context, targetUrl: `https://ci.example.test/builds/${id}` });
    this.failedStatuses.set(sha, list);
  }

  /** Report a failed Actions workflow run on `sha` whose failed job logs `log`. */
  failWorkflowRun(sha: string, name: string, log: string): FakeWorkflowRun {
    const run: FakeWorkflowRun = {
      id: this.nextId++,
      name,
      jobId: this.nextId++,
      jobName: `${name}-job`,
      log,
      attempt: 1,
      conclusion: "failure",
    };
    this.failedRuns.set(sha, [...(this.failedRuns.get(sha) ?? []), run]);
    return run;
  }

  /** Finish the re-run the worker requested for `run`. */
  finishRerun(run: FakeWorkflowRun, conclusion: "failure" | "success"): void {
    if (run.conclusion !== null) throw new Error(`Run ${run.id} is not being re-run`);
    run.conclusion = conclusion;
  }

  /** Run ids of the `rerun-failed-jobs` requests, in request order. */
  rerunRequests(): number[] {
    return this.requests.flatMap((r) => {
      const id = /\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(r.path)?.[1];
      return r.method === "POST" && id ? [Number(id)] : [];
    });
  }

  /**
   * CI polls of `sha` so far. The combined status is the last thing the CI
   * watcher reads per poll, and without auto-merge nothing else reads it.
   * It carries no ETag unless the test failed a status, so a green head stays
   * on the fast cadence instead of backing off.
   */
  ciPolls(sha: string): number {
    return this.writes("GET", `/commits/${sha}/status`).length;
  }

  /** Replies the worker posted (comments authored by the token's user). */
  workerReplies(): FakeReviewComment[] {
    return this.reviewComments.filter((c) => c.user.login === FAKE_GITHUB_LOGIN);
  }

  /** HTTP statuses of the review-list reads, in request order (304 = ETag matched). */
  reviewListStatuses(): number[] {
    return this.requests
      .filter((r) => r.method === "GET" && r.path.endsWith(`/pulls/${this.number}/reviews`))
      .map((r) => r.status);
  }

  /** `since` of each review-comment read, in request order (unfiltered reads are skipped). */
  reviewCommentCursors(): string[] {
    return this.requests
      .filter((r) => r.method === "GET" && r.path.endsWith(`/pulls/${this.number}/comments`))
      .flatMap((r) => new URLSearchParams(r.query).get("since") ?? []);
  }

  /** A 404 the test configured is not an unknown route. */
  protected override isExpected404(entry: FakeGitHubPullsRequest): boolean {
    if (this.repoStatus === 404 && entry.path === `/repos/${this.slug}`) return true;
    if (entry.method === "POST" && entry.path === `/repos/${this.slug}/pulls`) return true;
    const login = /\/collaborators\/(.+)\/permission$/.exec(entry.path)?.[1];
    if (login && this.permissionStatus.get(login) === 404) return true;
    return super.isExpected404(entry);
  }

  protected override extraRoute(
    request: Request,
    rest: string,
    body: unknown,
  ): Response | undefined {
    const method = request.method;
    if (method === "POST" && rest === "/pulls") return this.createPull(body);
    if (method === "GET" && rest === "") return this.repository();
    const feed =
      this.feedRoute(request, rest) ??
      this.permissionRoute(request, rest) ??
      this.pullReadRoute(request, rest) ??
      this.scriptedMerge(request, rest);
    if (feed) return feed;
    // The CI-permission probe reads checks of the base branch; answer them empty.
    const probe = /^\/commits\/([^/]+)\/(status|check-runs)$/.exec(rest);
    if (method === "GET" && probe && probe[1] === this.pr.baseRef) {
      return Response.json(
        probe[2] === "status"
          ? { state: "success", total_count: 0, statuses: [] }
          : { total_count: 0, check_runs: [] },
      );
    }
    // The probe's `actions/runs?per_page=1` also runs before any PR exists.
    if (method === "GET" && rest === "/actions/runs" && !this.created) {
      return Response.json({ total_count: 0, workflow_runs: [] });
    }
    if (!this.created) return undefined;
    this.refreshFromRemote();
    const url = new URL(request.url);
    const ci = this.ciRoute(request, rest, url);
    if (ci) return ci;
    const pull = `/pulls/${this.number}`;
    if (method === "GET" && rest === "/pulls") return this.listPulls(url);
    if (method === "GET" && rest === `${pull}/reviews`) return this.listReviews(request, url);
    if (method === "GET" && rest === `${pull}/comments`) return this.listReviewComments(url);
    const reply = new RegExp(`^${pull}/comments/(\\d+)/replies$`).exec(rest);
    if (method === "POST" && reply) return this.reply(Number(reply[1]), body);
    const reaction = /^\/(pulls|issues)\/comments\/(\d+)\/reactions$/.exec(rest);
    if (method === "POST" && reaction) {
      const content = (body as { content?: string } | undefined)?.content ?? "";
      this.reactions.push({
        kind: reaction[1] as FakeReaction["kind"],
        commentId: Number(reaction[2]),
        content,
      });
      return Response.json({ id: this.nextId++, content }, { status: 201 });
    }
    return undefined;
  }

  /** The configured answer for this merge request, or `undefined` for the base merge. */
  private scriptedMerge(request: Request, rest: string): Response | undefined {
    if (!this.created || request.method !== "PUT" || rest !== `/pulls/${this.number}/merge`) {
      return undefined;
    }
    if (this.moveHeadOnNextMerge !== undefined) {
      this.headShaOverride = this.moveHeadOnNextMerge;
      this.moveHeadOnNextMerge = undefined;
      this.pr.headSha = this.headShaOverride;
      return Response.json(
        { message: "Head branch was modified. Review and try the merge again." },
        { status: 409 },
      );
    }
    const next = this.mergeResponses.shift();
    return next ? Response.json(next.body, { status: next.status }) : undefined;
  }

  /** `GET pulls/:n` answers that replace the base fake's JSON, and the PR's base branch tip. */
  private pullReadRoute(request: Request, rest: string): Response | undefined {
    return (
      this.diffRoute(request, rest) ??
      this.overriddenPullRoute(request, rest) ??
      this.baseTipRoute(request, rest)
    );
  }

  /** `GET git/ref/heads/<base>`: read once a base sync has used up its attempts. */
  private baseTipRoute(request: Request, rest: string): Response | undefined {
    const ref = `heads/${this.pr.baseRef}`;
    if (!this.created || request.method !== "GET" || rest !== `/git/ref/${ref}`) return undefined;
    this.refreshFromRemote();
    return Response.json({
      ref: `refs/${ref}`,
      object: { type: "commit", sha: this.pr.baseSha },
    });
  }

  /** `GET pulls/:n` asking for the diff media type, served from the bare remote. */
  private diffRoute(request: Request, rest: string): Response | undefined {
    if (!this.created || request.method !== "GET" || rest !== `/pulls/${this.number}`) {
      return undefined;
    }
    if (!request.headers.get("accept")?.includes(".diff")) return undefined;
    this.refreshFromRemote();
    const result = Bun.spawnSync([
      "git",
      `--git-dir=${this.bare}`,
      "diff",
      `${this.pr.baseSha}...${this.pr.headSha}`,
    ]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return new Response(result.stdout.toString(), {
      headers: { "content-type": "text/plain" },
    });
  }

  /** `GET /repos/:o/:r`, with the visibility the test configured. */
  private repository(): Response {
    if (this.repoStatus !== undefined) {
      return Response.json({ message: "Unavailable" }, { status: this.repoStatus });
    }
    return Response.json({
      full_name: this.slug,
      default_branch: this.repoDefaultBranch,
      permissions: { admin: false, push: true, pull: true },
      ...(this.repoPrivate === undefined ? {} : { private: this.repoPrivate }),
    });
  }

  /**
   * `GET collaborators/:login/permission`: the {@link permissionStatus} error
   * when set, else `read` for {@link readOnlyLogins} and `write` for the rest.
   */
  private permissionRoute(request: Request, rest: string): Response | undefined {
    const collaborator = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (request.method !== "GET" || !collaborator) return undefined;
    const login = decodeURIComponent(collaborator[1]!);
    this.permissionProbes.push(login);
    const status = this.permissionStatus.get(login);
    if (status !== undefined) {
      const message = status === 404 ? "Not Found" : "Server Error";
      return Response.json({ message }, { status });
    }
    const level = this.readOnlyLogins.has(login) ? "read" : "write";
    return Response.json({ permission: level, role_name: level });
  }

  /** Repo-wide `issues/comments` and `pulls/comments` feeds, filtered by `since`. */
  private feedRoute(request: Request, rest: string): Response | undefined {
    if (request.method !== "GET") return undefined;
    const url = new URL(request.url);
    const since = url.searchParams.get("since") ?? "";
    const single = /^\/(issues|pulls)\/comments\/(\d+)$/.exec(rest);
    if (single) {
      const id = Number(single[2]);
      const found =
        single[1] === "issues"
          ? this.feedIssueComments.find((c) => c.id === id)
          : this.pullFeedComments().find((c) => c.id === id);
      return found
        ? Response.json(found)
        : Response.json({ message: "Not Found" }, { status: 404 });
    }
    // No PR yet: GitHub lists none (the mention sweep's reviews feed asks).
    if (rest === "/pulls" && !this.created) return Response.json([]);
    if (rest === "/issues/comments") {
      return pageOf(
        this.feedIssueComments.filter((c) => c.created_at >= since),
        url,
      );
    }
    if (rest === "/pulls/comments") {
      return pageOf(
        this.pullFeedComments().filter((c) => c.created_at >= since),
        url,
      );
    }
    return undefined;
  }

  /** Inline review comments as the repo-wide feed serves them (with their PR URL). */
  private pullFeedComments() {
    const pullUrl = `https://api.github.com/repos/${this.slug}/pulls/${this.number}`;
    return this.reviewComments.map((c) => ({
      ...c,
      pull_request_url: pullUrl,
      html_url: `${this.prUrl}#r${c.id}`,
    }));
  }

  /** `GET pulls/:n` with the scenario overrides; falls through when none is set. */
  private overriddenPullRoute(request: Request, rest: string): Response | undefined {
    if (request.method !== "GET" || rest !== `/pulls/${this.number}`) return undefined;
    if (!this.created || !this.pullOverridden()) return undefined;
    this.refreshFromRemote();
    return Response.json(this.overriddenPull());
  }

  private pullOverridden(): boolean {
    return (
      this.pullState !== "open" ||
      this.headRepoFullName !== undefined ||
      this.prAuthor !== undefined ||
      this.teamPr !== undefined
    );
  }

  private get repoDefaultBranch(): string {
    return this.teamPr?.defaultBranch ?? this.pr.baseRef;
  }

  /** The served PR with the mention-scenario and {@link teamPr} overrides applied. */
  private overriddenPull(): Record<string, unknown> {
    const merged = this.merged || this.pullState === "merged";
    const team = this.teamPr;
    return {
      number: this.number,
      title: "Human change",
      body: null,
      state: this.pullState === "open" && !merged ? "open" : "closed",
      merged,
      draft: team?.draft ?? false,
      ...(team ? { author_association: team.association } : {}),
      html_url: this.prUrl,
      user: { login: this.prAuthor ?? FAKE_GITHUB_LOGIN, type: "User" },
      maintainer_can_modify: false,
      head: {
        ref: this.pr.headRef,
        sha: this.pr.headSha,
        repo: { full_name: this.headRepoFullName ?? this.slug },
      },
      base: {
        ref: this.pr.baseRef,
        sha: this.pr.baseSha,
        ...(team ? { repo: { full_name: this.slug, default_branch: this.repoDefaultBranch } } : {}),
      },
      mergeable: !(team && this.pr.mergeableState === "dirty"),
      mergeable_state: this.pr.mergeableState,
      changed_files: this.pr.files.length,
    };
  }

  /** Status, workflow-run, job and log routes for SHAs the test marked failing. */
  private ciRoute(request: Request, rest: string, url: URL): Response | undefined {
    const rerun = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest);
    if (request.method === "POST" && rerun) return this.rerunFailedJobs(Number(rerun[1]));
    if (request.method !== "GET") return undefined;
    const status = /^\/commits\/([^/]+)\/status$/.exec(rest);
    if (status && this.failedStatuses.has(status[1]!)) {
      const sha = status[1]!;
      const statuses = this.failedStatuses.get(sha)!.map((s) => ({
        id: s.id,
        state: "failure",
        context: s.context,
        target_url: s.targetUrl,
      }));
      return withEtag(request, {
        state: "failure",
        sha,
        total_count: statuses.length,
        statuses,
      });
    }
    if (rest === "/actions/runs") {
      const sha = url.searchParams.get("head_sha");
      const runs = (sha ? this.failedRuns.get(sha) : undefined) ?? [];
      return withEtag(request, {
        total_count: runs.length,
        workflow_runs: runs.map((run) => ({
          id: run.id,
          name: run.name,
          status: run.conclusion === null ? "in_progress" : "completed",
          conclusion: run.conclusion,
          run_attempt: run.attempt,
          head_sha: sha,
          html_url: `https://github.com/${this.slug}/actions/runs/${run.id}`,
        })),
      });
    }
    const all = [...this.failedRuns.values()].flat();
    const jobs = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest);
    if (jobs) {
      const run = all.find((r) => r.id === Number(jobs[1]));
      return Response.json({
        total_count: run ? 1 : 0,
        jobs: run
          ? [
              {
                id: run.jobId,
                name: run.jobName,
                status: "completed",
                conclusion: "failure",
                ...(run.notStartedReason === undefined
                  ? { runner_id: 1, runner_name: "e2e", steps: [{ name: "test", number: 1 }] }
                  : { runner_id: 0, runner_name: "" }),
              },
            ]
          : [],
      });
    }
    const annotations = /^\/check-runs\/(\d+)\/annotations$/.exec(rest);
    if (annotations) {
      const reason = all.find((r) => r.jobId === Number(annotations[1]))?.notStartedReason;
      return Response.json(
        reason === undefined ? [] : [{ annotation_level: "failure", message: reason }],
      );
    }
    const logs = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest);
    if (logs) {
      const run = all.find((r) => r.jobId === Number(logs[1]));
      if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
      return new Response(run.log, { headers: { "content-type": "text/plain" } });
    }
    return undefined;
  }

  private rerunFailedJobs(id: number): Response {
    const run = [...this.failedRuns.values()].flat().find((r) => r.id === id);
    if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
    if (!this.canRerunJobs) {
      return Response.json(
        { message: "Resource not accessible by personal access token" },
        { status: 403 },
      );
    }
    run.attempt += 1;
    run.conclusion = null;
    return Response.json({}, { status: 201 });
  }

  /**
   * Serve a pull request that already exists on the bare remote (a standalone
   * `address-review` / `resolve-conflicts` run) instead of waiting for a
   * worker's `POST /pulls`.
   */
  servePull(head: string, base: string): void {
    this.created = { title: "Existing pull request", body: "", head, base };
    this.pr.headRef = head;
    this.pr.baseRef = base;
    this.refreshFromRemote();
  }

  private createPull(body: unknown): Response {
    const request = (body ?? {}) as { head?: unknown; base?: unknown };
    // The worker doctor's permission probe sends no head/base: GitHub authorizes,
    // then fails validation with 422 and creates nothing.
    const isProbe = request.head === undefined && request.base === undefined;
    if (isProbe) this.pullProbes.push(body);
    else this.pullCreateAttempts.push(body);
    const configured = isProbe ? this.probeResponse : this.createResponse;
    if (configured) {
      return Response.json({ message: configured.message }, { status: configured.status });
    }
    if (isProbe) {
      return Response.json({ message: "Validation Failed" }, { status: 422 });
    }
    const {
      title,
      body: text,
      head,
      base,
    } = body as {
      title: string;
      body: string;
      head: string;
      base: string;
    };
    this.created = { title, body: text ?? "", head, base };
    this.pr.headRef = head;
    this.pr.baseRef = base;
    this.refreshFromRemote();
    return Response.json(this.createdJson(), { status: 201 });
  }

  private createdJson(): Record<string, unknown> {
    return {
      number: this.number,
      html_url: this.prUrl,
      title: this.created?.title,
      state: "open",
      head: { ref: this.pr.headRef, sha: this.pr.headSha },
    };
  }

  private listPulls(url: URL): Response {
    const head = url.searchParams.get("head");
    const matches = !head || head.endsWith(`:${this.pr.headRef}`);
    const pull = () => (this.teamPr ? this.overriddenPull() : this.fullPull());
    return Response.json(matches && !this.merged && this.pullState === "open" ? [pull()] : []);
  }

  private fullPull(): Record<string, unknown> {
    return {
      ...this.createdJson(),
      draft: false,
      base: { ref: this.pr.baseRef, sha: this.pr.baseSha },
      mergeable_state: this.pr.mergeableState,
      author_association: "OWNER",
      user: { login: FAKE_GITHUB_LOGIN },
    };
  }

  /** Later pages stay empty; an unchanged list revalidates as 304. */
  private listReviews(request: Request, url: URL): Response {
    const first = Number(url.searchParams.get("page") ?? "1") <= 1;
    return withEtag(request, first ? this.reviews : []);
  }

  private listReviewComments(url: URL): Response {
    const since = url.searchParams.get("since");
    const comments = since
      ? this.reviewComments.filter((c) => c.created_at >= since)
      : this.reviewComments;
    return pageOf(comments, url);
  }

  private reply(parentId: number, body: unknown): Response {
    const parent = this.reviewComments.find((c) => c.id === parentId);
    if (!parent) return Response.json({ message: "Not Found" }, { status: 404 });
    const text = (body as { body?: string } | undefined)?.body ?? "";
    const user: FakeAuthor = { login: FAKE_GITHUB_LOGIN, type: "User" };
    const comment: FakeReviewComment = {
      ...parent,
      id: this.nextId++,
      body: text,
      user,
      created_at: new Date().toISOString(),
      in_reply_to_id: parentId,
      // GitHub files every thread reply as a review of its own, without a body.
      pull_request_review_id: this.addReview("COMMENTED", "", user).id,
    };
    this.reviewComments.push(comment);
    return Response.json(comment, { status: 201 });
  }

  /** Head SHA, base SHA and changed files as the bare remote has them now. */
  private refreshFromRemote(): void {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", `--git-dir=${this.bare}`, ...args]);
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")}: ${result.stderr.toString().trim()}`);
      }
      return result.stdout.toString().trim();
    };
    this.pr.baseSha = git("rev-parse", `refs/heads/${this.pr.baseRef}`);
    // A moved head (see moveHeadOnNextMerge) is not a real commit: keep the
    // files the PR had and report the moved SHA.
    if (this.headShaOverride !== undefined) {
      this.pr.headSha = this.headShaOverride;
      return;
    }
    this.pr.headSha = git("rev-parse", `refs/heads/${this.pr.headRef}`);
    this.pr.files = git("diff", "--name-only", `${this.pr.baseSha}...${this.pr.headSha}`)
      .split("\n")
      .filter(Boolean);
    if (this.deriveMergeability && this.mergeabilityPending) {
      this.pr.mergeableState = "unknown";
    } else if (this.deriveMergeability) {
      // `merge-tree --write-tree` exits 1 when the merge has conflicts.
      const merge = Bun.spawnSync([
        "git",
        `--git-dir=${this.bare}`,
        "merge-tree",
        "--write-tree",
        this.pr.baseSha,
        this.pr.headSha,
      ]);
      this.pr.mergeableState = merge.exitCode === 0 ? "clean" : "dirty";
    }
  }
}

/** A JSON response with a content ETag that answers 304 to a matching `If-None-Match`. */
function withEtag(request: Request, payload: unknown): Response {
  const text = JSON.stringify(payload);
  const etag = `"${new Bun.CryptoHasher("sha1").update(text).digest("hex")}"`;
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { etag } });
  }
  return new Response(text, { headers: { "content-type": "application/json", etag } });
}

/** One page of `items` (`page` defaults to 1; later pages are empty). */
function pageOf(items: unknown[], url: URL): Response {
  const page = Number(url.searchParams.get("page") ?? "1");
  return Response.json(page <= 1 ? items : []);
}
