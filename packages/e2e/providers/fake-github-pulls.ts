/**
 * In-process GitHub pull-request (REST) fake for offline `devintern
 * auto-merge` suites.
 *
 * The product clients hard-code `https://api.github.com`, so a process reaches
 * this fake through `helpers/github-api-redirect-preload.cjs` (loaded with
 * `BUN_OPTIONS=--preload …`). It serves one open pull request and only the
 * routes `devintern auto-merge --no-review` calls for it:
 *
 * - `GET  /user` (the status comment's author)
 * - `GET  /repos/:owner/:repo/pulls/:n`, `.../pulls/:n/files`, `.../pulls/:n/reviews`
 * - `GET  /repos/:owner/:repo/commits/:sha/check-runs`, `.../commits/:sha/status`
 * - `PUT  /repos/:owner/:repo/pulls/:n/merge` (409 when `sha` is not the head)
 * - `GET|POST /repos/:owner/:repo/issues/:n/comments`, `PATCH .../issues/comments/:id`
 * - `POST /repos/:owner/:repo/issues/:n/labels`, `DELETE .../issues/:n/labels/:name`
 *
 * Files and reviews follow `per_page` and `page`; every other list answers one
 * page. Any other route answers 404 and is kept in
 * {@link FakeGitHubPulls.unexpectedRequests}. `POST /graphql` is one of those
 * unless the scenario opts in, per field: `checkRunsForbidden` serves the head
 * commit's `statusCheckRollup`, and `reviewDecision` serves that field, so a
 * product change that starts calling either fails loudly. Requests without the
 * per-run token answer 401; with {@link FakeGitHubPulls.app} set, the App
 * decides which credential each endpoint accepts instead. The request log
 * keeps method, path, query, status and the JSON body of writes, never headers.
 */

import type { FakeGitHubApp } from "./fake-github-app";

/** One Checks API run on the head commit. */
export interface FakeCheckRun {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "skipped" | "cancelled" | null;
}

/** One legacy commit status on the head commit. */
export interface FakeCommitStatus {
  context: string;
  state: "success" | "failure" | "error" | "pending";
}

/** One submitted review, oldest first as GitHub lists them. */
interface FakePullReview {
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  user: { login: string };
}

/** Settable per-scenario state of the pull request. */
export interface FakePullRequestState {
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  files: string[];
  mergeableState: string;
  checkRuns: FakeCheckRun[];
  statuses: FakeCommitStatus[];
  /** `changed_files` of the pull request, when GitHub lists fewer than that (default: all). */
  changedFiles?: number;
  /** Submitted reviews (default: none). */
  reviews?: FakePullReview[];
  /**
   * Answer check runs with a fine-grained token's 403, and serve GraphQL
   * `statusCheckRollup`, derived from `checkRuns` and `statuses`.
   */
  checkRunsForbidden?: boolean;
  /** Serve GraphQL `reviewDecision`; `null` means no branch rule requires a review. */
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  /** Refuse the served GraphQL fields: they come back `null` next to an error with this message. */
  graphqlError?: string;
}

/** One request the fake answered. */
export interface FakeGitHubPullsRequest {
  method: string;
  path: string;
  query: string;
  status: number;
  body?: unknown;
}

/** Login of the token's own user (`GET /user`). */
export const FAKE_GITHUB_LOGIN = "e2e-bot";
const LOGIN = FAKE_GITHUB_LOGIN;

/** Repository-scoped fake GitHub pull-request API on `127.0.0.1:0`. */
export class FakeGitHubPulls {
  readonly owner = "e2e-org";
  readonly repo = "fixture";
  readonly number = 7;
  /** The only accepted bearer token; a test may replace it. */
  token = `ghp_e2e_${crypto.randomUUID().replace(/-/g, "")}`;
  /** Authenticate as this GitHub App's installation instead of with {@link token}. */
  app: FakeGitHubApp | undefined;
  readonly requests: FakeGitHubPullsRequest[] = [];
  readonly unexpectedRequests: FakeGitHubPullsRequest[] = [];
  labels: string[] = [];
  comments: Array<{ id: number; body: string }> = [];
  merged = false;
  /**
   * `type` of the token's user (`GET /user`). The product only treats the token
   * user as the bot (so `@mention` gating works) when this is `"Bot"`.
   */
  userType: "User" | "Bot" = "User";
  protected nextCommentId = 1;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(public pr: FakePullRequestState) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
  }

  get slug(): string {
    return `${this.owner}/${this.repo}`;
  }

  get prUrl(): string {
    return `https://github.com/${this.slug}/pull/${this.number}`;
  }

  /** Base URL that replaces `https://api.github.com` in the preload. */
  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Logged requests with this method whose path ends with `suffix`. */
  writes(method: string, suffix: string): FakeGitHubPullsRequest[] {
    return this.requests.filter((r) => r.method === method && r.path.endsWith(suffix));
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Hook for subclasses: observe every request before it is routed. */
  protected onRequest(_request: Request): void {}

  /** Body of `GET /user` for the accepted token. */
  protected userJson(): Record<string, unknown> {
    return { login: LOGIN, id: 1, type: this.userType };
  }

  private async handle(request: Request): Promise<Response> {
    this.onRequest(request);
    const url = new URL(request.url);
    let body: unknown;
    if (request.method !== "GET" && request.method !== "DELETE") {
      body = await request.json().catch(() => undefined);
    }
    const response = this.route(request, url.pathname, body);
    const entry: FakeGitHubPullsRequest = {
      method: request.method,
      path: decodeURIComponent(url.pathname),
      query: decodeURIComponent(url.search),
      status: response.status,
      ...(body === undefined ? {} : { body }),
    };
    this.requests.push(entry);
    if (response.status === 404 && !this.isExpected404(entry)) this.unexpectedRequests.push(entry);
    return response;
  }

  /** Removing a label the PR lacks is a 404 the client tolerates; so is a missing installation. */
  protected isExpected404(entry: FakeGitHubPullsRequest): boolean {
    if (this.app?.installed === false && entry.path === `/repos/${this.slug}/installation`) {
      return true;
    }
    return entry.method === "DELETE" && entry.path.includes("/labels/");
  }

  private route(request: Request, pathname: string, body: unknown): Response {
    if (this.app) {
      const answer = this.app.answer(request, this.slug);
      if (answer) return answer;
    } else if (request.headers.get("authorization") !== `Bearer ${this.token}`) {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    const method = request.method;
    if (method === "GET" && pathname === "/user") {
      return Response.json(this.userJson());
    }
    if (method === "POST" && pathname === "/graphql") return this.graphql(body);
    const prefix = `/repos/${this.slug}`;
    if (!pathname.startsWith(prefix)) return notFound();
    const rest = pathname.slice(prefix.length);
    const extra = this.extraRoute(request, rest, body);
    if (extra) return extra;
    const pull = `/pulls/${this.number}`;
    const issue = `/issues/${this.number}`;
    const commit = `/commits/${this.pr.headSha}`;
    if (method === "GET" && rest === pull) return Response.json(this.pullJson());
    if (method === "GET" && rest === `${pull}/files`) {
      const files = this.pr.files.map((filename) => ({ filename, status: "modified" }));
      return Response.json(requestedPage(request, files));
    }
    if (method === "GET" && rest === `${pull}/reviews`) {
      return Response.json(requestedPage(request, this.pr.reviews ?? []));
    }
    if (method === "PUT" && rest === `${pull}/merge`) return this.merge(body);
    if (method === "GET" && rest === `${commit}/check-runs`) return this.checkRunsJson();
    if (method === "GET" && rest === `${commit}/status`) {
      return Response.json({
        state: "pending",
        sha: this.pr.headSha,
        total_count: this.pr.statuses.length,
        statuses: this.pr.statuses,
      });
    }
    if (rest === `${issue}/comments` || rest.startsWith("/issues/comments/")) {
      return this.commentRoute(method, rest, body);
    }
    if (rest === `${issue}/labels` || rest.startsWith(`${issue}/labels/`)) {
      return this.labelRoute(method, rest.slice(`${issue}/labels`.length), body);
    }
    return notFound();
  }

  /**
   * Hook for subclasses: answer a repository-scoped request (`rest` is the
   * path after `/repos/:owner/:repo`) before the built-in routes, or return
   * `undefined` to fall through.
   */
  protected extraRoute(_request: Request, _rest: string, _body: unknown): Response | undefined {
    return undefined;
  }

  private checkRunsJson(): Response {
    if (this.pr.checkRunsForbidden) {
      const message = "Resource not accessible by personal access token";
      return Response.json({ message, status: "403" }, { status: 403 });
    }
    const runs = this.pr.checkRuns.map((run, id) => ({ id, conclusion: null, ...run }));
    return Response.json({ total_count: runs.length, check_runs: runs });
  }

  /** The two GraphQL reads of the merge gate, each only when the scenario opted in. */
  private graphql(body: unknown): Response {
    const { query = "", variables = {} } = (body ?? {}) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const sameRepo = variables.owner === this.owner && variables.repo === this.repo;
    const error = this.pr.graphqlError;
    if (query.includes("statusCheckRollup") && this.pr.checkRunsForbidden) {
      const statusCheckRollup = error === undefined ? this.checkRollup() : null;
      const known = sameRepo && variables.sha === this.pr.headSha;
      return graphqlAnswer(
        { object: known ? { statusCheckRollup } : null },
        ["repository", "object", "statusCheckRollup"],
        error,
      );
    }
    if (query.includes("reviewDecision") && this.pr.reviewDecision !== undefined) {
      const reviewDecision = error === undefined ? this.pr.reviewDecision : null;
      const known = sameRepo && variables.number === this.number;
      return graphqlAnswer(
        { pullRequest: known ? { reviewDecision } : null },
        ["repository", "pullRequest", "reviewDecision"],
        error,
      );
    }
    return notFound();
  }

  /** GitHub's combined state over check runs and statuses; `null` without any. */
  private checkRollup(): { state: string; contexts: { totalCount: number } } | null {
    const states = [
      ...this.pr.checkRuns.map((run) => {
        if (run.status !== "completed") return "pending";
        const passes = ["success", "neutral", "skipped"].includes(run.conclusion ?? "");
        return passes ? "success" : "failure";
      }),
      ...this.pr.statuses.map((status) => status.state),
    ];
    if (states.length === 0) return null;
    const state = ["failure", "error", "pending"].find((s) => states.some((x) => x === s));
    return {
      state: (state ?? "success").toUpperCase(),
      contexts: { totalCount: states.length },
    };
  }

  private merge(body: unknown): Response {
    const { sha } = (body ?? {}) as { sha?: string };
    if (sha !== undefined && sha !== this.pr.headSha) {
      return Response.json({ message: "Head branch was modified." }, { status: 409 });
    }
    this.merged = true;
    return Response.json({ sha: "f".repeat(40), merged: true, message: "Pull Request merged" });
  }

  private commentRoute(method: string, rest: string, body: unknown): Response {
    const text = (body as { body?: string } | undefined)?.body ?? "";
    if (method === "GET") return Response.json(this.comments.map(commentJson));
    if (method === "POST") {
      const comment = { id: this.nextCommentId++, body: text };
      this.comments.push(comment);
      return Response.json(commentJson(comment), { status: 201 });
    }
    const existing = this.comments.find((c) => rest === `/issues/comments/${c.id}`);
    if (method !== "PATCH" || !existing) return notFound();
    existing.body = text;
    return Response.json(commentJson(existing));
  }

  /** `rest` is the path after `/issues/:n/labels`: empty, or `/:name`. */
  private labelRoute(method: string, rest: string, body: unknown): Response {
    if (method === "POST" && rest === "") {
      for (const name of (body as { labels: string[] }).labels) {
        if (!this.labels.includes(name)) this.labels.push(name);
      }
      return Response.json(this.labels.map((name) => ({ name })));
    }
    if (method === "DELETE" && rest !== "") {
      const name = decodeURIComponent(rest.slice(1));
      if (!this.labels.includes(name)) return notFound();
      this.labels = this.labels.filter((label) => label !== name);
      return Response.json(this.labels.map((label) => ({ name: label })));
    }
    return notFound();
  }

  private pullJson(): Record<string, unknown> {
    return {
      number: this.number,
      title: "Update docs",
      body: null,
      state: this.merged ? "closed" : "open",
      merged: this.merged,
      draft: false,
      html_url: this.prUrl,
      head: { ref: this.pr.headRef, sha: this.pr.headSha, repo: { full_name: this.slug } },
      base: { ref: this.pr.baseRef, sha: this.pr.baseSha },
      mergeable:
        this.pr.mergeableState === "clean"
          ? true
          : this.pr.mergeableState === "dirty"
            ? false
            : null,
      mergeable_state: this.pr.mergeableState,
      changed_files: this.pr.changedFiles ?? this.pr.files.length,
    };
  }
}

function commentJson(comment: { id: number; body: string }) {
  return { ...comment, user: { login: LOGIN } };
}

/** The slice of `items` a list request asks for (GitHub: 30 per page by default, 100 at most). */
function requestedPage<T>(request: Request, items: readonly T[]): T[] {
  const query = new URL(request.url).searchParams;
  const size = Math.min(Number(query.get("per_page") ?? 30), 100);
  const start = (Number(query.get("page") ?? 1) - 1) * size;
  return items.slice(start, start + size);
}

/** A GraphQL answer: HTTP 200 even when a field was refused. */
function graphqlAnswer(
  repository: Record<string, unknown>,
  path: string[],
  error: string | undefined,
): Response {
  const errors =
    error === undefined ? {} : { errors: [{ type: "FORBIDDEN", path, message: error }] };
  return Response.json({ data: { repository }, ...errors });
}

function notFound(): Response {
  return Response.json({ message: "Not Found" }, { status: 404 });
}
