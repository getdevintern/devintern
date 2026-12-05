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
 * - `GET /repos/:o/:r` serves the repository metadata (default branch, push access).
 * - `GET .../collaborators/:login/permission` answers `write` for everyone (the
 *   review author gate only lets people with write access steer a run).
 * - `GET .../commits/<base>/status|check-runs` answer empty (the CI-permission probe).
 * - `GET .../pulls/7/reviews` and `.../pulls/7/comments` serve reviews and
 *   inline review comments the test adds with {@link addReview} and
 *   {@link addReviewComment}; `POST .../comments/:id/replies` and the review
 *   comment / issue comment `reactions` routes record the worker's answers.
 *
 * Everything else stays a loud 404 in `unexpectedRequests`.
 */

import { FAKE_GITHUB_LOGIN, FakeGitHubPulls } from "./fake-github-pulls";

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

/** Login of the human reviewer the tests act as; never the token's user. */
export const FAKE_REVIEWER_LOGIN = "e2e-reviewer";

export class FakeGitHubWorkerPulls extends FakeGitHubPulls {
  reviews: FakeReview[] = [];
  reviewComments: FakeReviewComment[] = [];
  reactions: FakeReaction[] = [];
  created: { title: string; body: string; head: string; base: string } | undefined;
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

  /** Submit a review by the human reviewer. */
  addReview(state: FakeReview["state"], body: string): FakeReview {
    const review: FakeReview = {
      id: this.nextId++,
      state,
      body,
      user: { login: FAKE_REVIEWER_LOGIN, type: "User" },
      submitted_at: new Date().toISOString(),
    };
    this.reviews.push(review);
    return review;
  }

  /** Add an inline comment by the human reviewer, optionally belonging to `review`. */
  addReviewComment(body: string, path: string, review?: FakeReview): FakeReviewComment {
    const comment: FakeReviewComment = {
      id: this.nextId++,
      body,
      path,
      line: 1,
      side: "RIGHT",
      diff_hunk: "@@ -1 +1 @@\n-old\n+new",
      user: { login: FAKE_REVIEWER_LOGIN, type: "User" },
      created_at: new Date().toISOString(),
      ...(review ? { pull_request_review_id: review.id } : {}),
    };
    this.reviewComments.push(comment);
    return comment;
  }

  /** Replies the worker posted (comments authored by the token's user). */
  workerReplies(): FakeReviewComment[] {
    return this.reviewComments.filter((c) => c.user.login === FAKE_GITHUB_LOGIN);
  }

  protected override extraRoute(
    request: Request,
    rest: string,
    body: unknown,
  ): Response | undefined {
    const method = request.method;
    if (method === "POST" && rest === "/pulls") return this.createPull(body);
    if (method === "GET" && rest === "") {
      return Response.json({
        full_name: this.slug,
        default_branch: this.pr.baseRef,
        permissions: { admin: false, push: true, pull: true },
      });
    }
    const collaborator = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (method === "GET" && collaborator) {
      return Response.json({ permission: "write", role_name: "write" });
    }
    // The CI-permission probe reads checks of the base branch; answer them empty.
    const probe = /^\/commits\/([^/]+)\/(status|check-runs)$/.exec(rest);
    if (method === "GET" && probe && probe[1] === this.pr.baseRef) {
      return Response.json(
        probe[2] === "status"
          ? { state: "success", total_count: 0, statuses: [] }
          : { total_count: 0, check_runs: [] },
      );
    }
    if (!this.created) return undefined;
    this.refreshFromRemote();
    const url = new URL(request.url);
    const pull = `/pulls/${this.number}`;
    if (method === "GET" && rest === "/pulls") return this.listPulls(url);
    if (method === "GET" && rest === `${pull}/reviews`) return pageOf(this.reviews, url);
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
    return Response.json(matches && !this.merged ? [this.fullPull()] : []);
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
    const comment: FakeReviewComment = {
      ...parent,
      id: this.nextId++,
      body: text,
      user: { login: FAKE_GITHUB_LOGIN, type: "User" },
      created_at: new Date().toISOString(),
      in_reply_to_id: parentId,
    };
    delete comment.pull_request_review_id;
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
    this.pr.headSha = git("rev-parse", `refs/heads/${this.pr.headRef}`);
    this.pr.baseSha = git("rev-parse", `refs/heads/${this.pr.baseRef}`);
    this.pr.files = git("diff", "--name-only", `${this.pr.baseSha}...${this.pr.headSha}`)
      .split("\n")
      .filter(Boolean);
  }
}

/** One page of `items` (`page` defaults to 1; later pages are empty). */
function pageOf(items: unknown[], url: URL): Response {
  const page = Number(url.searchParams.get("page") ?? "1");
  return Response.json(page <= 1 ? items : []);
}
