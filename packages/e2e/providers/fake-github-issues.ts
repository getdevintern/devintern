/**
 * In-process GitHub Issues (REST) fake for offline worker suites.
 *
 * The product clients hard-code `https://api.github.com`, so a process reaches
 * this fake through `helpers/github-api-redirect-preload.cjs` (loaded with
 * `BUN_OPTIONS=--preload …`, which every Bun child inherits). Implements only
 * what `worker init --tracker github` and a polling worker call for one
 * repository:
 *
 * - `GET  /user`, `GET /repos/:owner/:repo` (private, unless
 *   {@link FakeGitHubIssues.publicRepo} is set)
 * - For a public repository: `GET .../collaborators/:login/permission` (only
 *   `e2e-user` can write) and `POST /graphql` (an issue's edit history)
 * - `GET  /search/issues` (`repo:`, `is:issue`, `is:open`, `label:`,
 *   `updated:>=` qualifiers; anything else in `q` fails the request)
 * - `GET|PATCH /repos/:owner/:repo/issues/:number`
 * - `GET|POST /repos/:owner/:repo/issues/:number/comments`
 * - `PATCH /repos/:owner/:repo/issues/comments/:id`
 * - `POST /repos/:owner/:repo/issues/:number/labels`,
 *   `DELETE /repos/:owner/:repo/issues/:number/labels/:name`
 * - `GET  /repos/:owner/:repo/issues/:number/dependencies/blocked_by` (404 by
 *   default: the API is not available, which the client treats as no blockers;
 *   scriptable with {@link FakeGitHubIssues.setBlockers} and
 *   {@link FakeGitHubIssues.failBlockers})
 * - `GET|POST /repos/:owner/:repo/labels`, `GET /repos/:owner/:repo/labels/:name`
 * - `GET|POST /repos/:owner/:repo/pulls`, `GET .../pulls/:n` (no reviews or comments);
 *   `GET .../issues/:n` also answers for a created pull request, as GitHub's does
 *
 * Search is hidden from an issue until {@link FakeGitHubIssues.publish} is
 * called, standing in for GitHub's search index catching up with the REST
 * API. {@link FakeGitHubIssues.stallNextSearch} holds one search open
 * without answering, like a stalled connection to GitHub. Any other route answers 404 and is kept in
 * {@link FakeGitHubIssues.unexpectedRequests}. Requests without the per-run
 * token answer 401. The request log keeps method, path, query and status
 * only, never headers.
 */

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  created_at: string;
  updated_at: string;
  comments: Array<{
    id: number;
    body: string;
    created_at: string;
    updated_at: string;
    author?: string;
  }>;
  author?: string;
  /** Last human edit of the body, as GraphQL `lastEditedAt`. */
  bodyEditedAt?: string;
  /** Label applications and who made them, as `labeled` timeline events. */
  labeled: Array<{ name: string; at: string; actor: string }>;
  /** Label set after each change, oldest first. */
  labelHistory: string[][];
  /** Visible to `/search/issues` (the search index caught up). */
  searchable: boolean;
}

/** A blocker in another repository; mutate `state` to close it. */
export interface FakeGitHubExternalBlocker {
  repository: string;
  number: number;
  state: "open" | "closed";
}

/** One request the fake answered. */
export interface FakeGitHubRequest {
  method: string;
  path: string;
  query: string;
  status: number;
  at: number;
}

/** Repository-scoped fake GitHub Issues API on `127.0.0.1:0`. */
export class FakeGitHubIssues {
  readonly owner = "e2e-org";
  readonly repo = "fixture";
  readonly token = `ghp_e2e_${crypto.randomUUID().replace(/-/g, "")}`;
  readonly requests: FakeGitHubRequest[] = [];
  readonly unexpectedRequests: FakeGitHubRequest[] = [];
  /** Bodies of the `POST /repos/:owner/:repo/labels` requests that created a label. */
  readonly labelCreations: Array<{ name: string; color: string; description?: string }> = [];
  private readonly issues = new Map<number, FakeIssue>();
  private readonly labels: string[];
  /** Anyone can open and comment on issues of a public repository. */
  publicRepo = false;
  /** The repository's `has_issues`; GitHub turns issues off on forks. */
  issuesEnabled = true;
  private nextNumber = 100;
  private nextCommentId = 1;
  /** Created pull requests, oldest first; numbered from 1. */
  readonly pulls: Array<{ number: number; head: { ref?: string } } & Record<string, unknown>> = [];
  private readonly blockers = new Map<number, Array<number | FakeGitHubExternalBlocker>>();
  private readonly blockerFailures = new Map<number, number>();
  private stalledSearches = 0;
  private readonly server: ReturnType<typeof Bun.serve>;

  /** @param labels - Repository labels (status labels must exist for transitions) */
  constructor(labels: string[]) {
    this.labels = [...labels];
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // A stalled search must stay open until the client gives up, not until
      // the server's own idle timeout drops the connection.
      idleTimeout: 0,
      fetch: (request) => this.handle(request),
    });
  }

  get slug(): string {
    return `${this.owner}/${this.repo}`;
  }

  /** Base URL that replaces `https://api.github.com` in the preload. */
  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Create an open issue; it stays out of search until {@link publish}. */
  createIssue(
    title: string,
    body: string,
    labels: string[],
    options: { createdAt?: string; state?: "open" | "closed"; author?: string } = {},
  ): number {
    const now = options.createdAt ?? new Date().toISOString();
    const number = this.nextNumber++;
    this.issues.set(number, {
      number,
      title,
      body,
      state: options.state ?? "open",
      labels: [...labels],
      labelHistory: [],
      // Labels set at creation (as by an issue template) are the author's own.
      labeled: labels.map((name) => ({ name, at: now, actor: options.author ?? "e2e-user" })),
      author: options.author,
      created_at: now,
      updated_at: now,
      comments: [],
      searchable: false,
    });
    return number;
  }

  /** Let `/search/issues` return the issue (the search index caught up). */
  publish(number: number): void {
    this.issue(number).searchable = true;
  }

  /**
   * Hold the next `/search/issues` request open without answering until the
   * client aborts it (or the fake stops); it is logged only after that.
   */
  stallNextSearch(): void {
    this.stalledSearches++;
  }

  /** Answer `blocked_by` of `number` with these (a bare number is an issue of this repo). */
  setBlockers(number: number, blockers: Array<number | FakeGitHubExternalBlocker>): void {
    this.blockers.set(number, blockers);
  }

  /** Answer `blocked_by` of `number` with this error status until cleared. */
  failBlockers(number: number, status: 403 | 500): void {
    this.blockerFailures.set(number, status);
  }

  clearBlockerFailure(number: number): void {
    this.blockerFailures.delete(number);
  }

  /** `blocked_by` reads of one issue, oldest first. */
  blockerReads(number: number): FakeGitHubRequest[] {
    const path = `/repos/${this.slug}/issues/${number}/dependencies/blocked_by`;
    return this.requests.filter((request) => request.path === path);
  }

  /** A human closes the issue. */
  closeIssue(number: number): void {
    this.issue(number).state = "closed";
    this.touch(number);
  }

  /** Someone comments on the issue. */
  addComment(number: number, author: string, body: string): void {
    const now = new Date().toISOString();
    const comment = { id: this.nextCommentId++, body, created_at: now, updated_at: now, author };
    this.issue(number).comments.push(comment);
    this.touch(number);
  }

  /** The author edits the description, at `at`. */
  editBody(number: number, body: string, at: string): void {
    Object.assign(this.issue(number), { body, bodyEditedAt: at });
    this.touch(number);
  }

  /** A maintainer applies a label (again), at `at`. */
  applyLabel(number: number, name: string, at: string): void {
    const issue = this.issue(number);
    if (!issue.labels.includes(name)) issue.labels.push(name);
    issue.labeled.push({ name, at, actor: "e2e-user" });
    this.touch(number);
  }

  /** Current labels of an issue. */
  issueLabels(number: number): string[] {
    return [...this.issue(number).labels];
  }

  /** Label set of an issue after each change the API made, oldest first. */
  labelHistory(number: number): string[][] {
    return this.issue(number).labelHistory.map((labels) => [...labels]);
  }

  issueState(number: number): "open" | "closed" {
    return this.issue(number).state;
  }

  issueComments(number: number): Array<{ id: number; body: string }> {
    return this.issue(number).comments.map(({ id, body }) => ({ id, body }));
  }

  /** A human edit: bumps `updated_at` without going through the API. */
  touch(number: number): void {
    this.issue(number).updated_at = new Date().toISOString();
  }

  /** Requests that could change the repository (anything but `GET`). */
  writes(): FakeGitHubRequest[] {
    return this.requests.filter((request) => request.method !== "GET");
  }

  /** Search requests whose `q` contains `fragment`. */
  searches(fragment: string): FakeGitHubRequest[] {
    return this.requests.filter(
      (request) => request.path === "/search/issues" && request.query.includes(fragment),
    );
  }

  stop(): void {
    this.server.stop(true);
  }

  /** {@link stop} in the shape the doctor and init fixtures release fakes with. */
  async cleanup(): Promise<void> {
    this.stop();
  }

  private issue(number: number): FakeIssue {
    const issue = this.issues.get(number);
    if (!issue) throw new Error(`fake GitHub: no issue #${number}`);
    return issue;
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const response = await this.route(request, url);
    const entry = {
      method: request.method,
      path: url.pathname,
      query: decodeURIComponent(url.search),
      status: response.status,
      at: Date.now(),
    };
    this.requests.push(entry);
    if (response.status === 404 && !url.pathname.endsWith("/dependencies/blocked_by")) {
      this.unexpectedRequests.push(entry);
    }
    return response;
  }

  private async route(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${this.token}`) {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    const { pathname } = url;
    const method = request.method;
    if (method === "GET" && pathname === "/user") {
      return Response.json({ login: "e2e-user", id: 1, type: "User" });
    }
    if (method === "GET" && pathname === "/search/issues") {
      if (this.stalledSearches > 0) {
        this.stalledSearches--;
        return stalled(request);
      }
      return this.search(url.searchParams.get("q") ?? "");
    }
    const prefix = `/repos/${this.slug}`;
    if (!pathname.startsWith(prefix)) return this.outsideRepository(request, pathname);
    const rest = pathname.slice(prefix.length);
    if (method === "GET" && rest === "") {
      return Response.json({
        full_name: this.slug,
        name: this.repo,
        owner: { login: this.owner },
        private: !this.publicRepo,
        has_issues: this.issuesEnabled,
        default_branch: "main",
        permissions: { admin: false, push: true, pull: true },
      });
    }
    if (method === "GET" && rest === "/labels") {
      // One page holds every label; later pages are empty, ending pagination.
      const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
      const labels = page > 1 ? [] : this.labels;
      return Response.json(labels.map((name, id) => ({ id, name, color: "ededed" })));
    }
    if (method === "POST" && rest === "/labels") {
      const body = (await request.json()) as (typeof this.labelCreations)[number];
      // GitHub refuses a second label of the same name.
      if (this.labels.includes(body.name)) {
        return Response.json({ message: "Validation Failed" }, { status: 422 });
      }
      this.labels.push(body.name);
      this.labelCreations.push(body);
      return Response.json(body, { status: 201 });
    }
    const label = /^\/labels\/(.+)$/.exec(rest);
    if (method === "GET" && label) {
      const name = decodeURIComponent(label[1]!);
      return this.labels.includes(name) ? Response.json({ name, color: "ededed" }) : notFound();
    }
    const pulls = await this.pullRoute(request, rest);
    if (pulls) return pulls;
    const comment = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (method === "PATCH" && comment) return this.editComment(request, Number(comment[1]));
    return this.collaboratorOrIssueRoute(request, rest);
  }

  /** Creating and reading pull requests; `undefined` for any other request. */
  private async pullRoute(request: Request, rest: string): Promise<Response | undefined> {
    const method = request.method;
    if (rest === "/pulls") {
      if (method === "GET") return Response.json([]);
      if (method === "POST") {
        const body = (await request.json()) as Partial<
          Record<"title" | "head" | "base" | "body", string>
        >;
        const number = this.pulls.length + 1;
        const pull = {
          number,
          state: "open",
          title: body.title,
          body: body.body,
          html_url: `https://github.com/${this.slug}/pull/${number}`,
          head: { ref: body.head },
          base: { ref: body.base },
        };
        this.pulls.push(pull);
        return Response.json(pull, { status: 201 });
      }
    }
    // The worker's review poll of its own PRs: open, with no feedback.
    const polled = /^\/(pulls|issues)\/(\d+)(\/reviews|\/comments)?$/.exec(rest);
    const pull = polled ? this.pulls[Number(polled[2]) - 1] : undefined;
    if (method === "GET" && polled && pull) {
      if (polled[1] === "pulls") return Response.json(polled[3] ? [] : pull);
      if (polled[3] === "/comments") return Response.json([]);
    }
    return undefined;
  }

  private async outsideRepository(request: Request, pathname: string): Promise<Response> {
    if (request.method === "POST" && pathname === "/graphql") return this.issueHistory(request);
    return notFound();
  }

  private async collaboratorOrIssueRoute(request: Request, rest: string): Promise<Response> {
    const permission = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (request.method !== "GET" || !permission) return this.issueRoute(request, rest);
    const login = decodeURIComponent(permission[1]!);
    return Response.json({ permission: login === "e2e-user" ? "write" : "read" });
  }

  private async issueHistory(request: Request): Promise<Response> {
    const { variables } = (await request.json()) as { variables: { number: number } };
    const issue = this.issue(variables.number);
    const nodes = issue.labeled.map(({ name, at, actor }) => ({
      __typename: "LabeledEvent",
      createdAt: at,
      label: { name },
      actor: { __typename: "User", login: actor },
    }));
    const history = { lastEditedAt: issue.bodyEditedAt ?? null, timelineItems: { nodes } };
    return Response.json({ data: { repository: { issue: history } } });
  }

  private async editComment(request: Request, id: number): Promise<Response> {
    const comment = [...this.issues.values()]
      .flatMap((issue) => issue.comments)
      .find((entry) => entry.id === id);
    if (!comment) return notFound();
    comment.body = ((await request.json()) as { body: string }).body;
    comment.updated_at = new Date().toISOString();
    return Response.json(commentJson(comment));
  }

  private async issueRoute(request: Request, rest: string): Promise<Response> {
    const match =
      /^\/issues\/(\d+)(\/comments|\/labels(?:\/.+)?|\/dependencies\/blocked_by)?$/.exec(rest);
    const issue = match ? this.issues.get(Number(match[1])) : undefined;
    const pull = match && !match[2] ? this.pulls[Number(match[1]) - 1] : undefined;
    if (request.method === "GET" && pull) return Response.json(pull);
    if (!match || !issue) return notFound();
    const method = request.method;
    const sub = match[2];
    if (sub === "/dependencies/blocked_by") return this.blockedBy(issue.number);
    if (sub?.startsWith("/labels")) return this.labelRoute(request, issue, sub);
    if (sub === "/comments") {
      if (method === "GET") return Response.json(issue.comments.map(commentJson));
      if (method === "POST") {
        const { body } = (await request.json()) as { body: string };
        const now = new Date().toISOString();
        const comment = { id: this.nextCommentId++, body, created_at: now, updated_at: now };
        issue.comments.push(comment);
        issue.updated_at = now;
        return Response.json(commentJson(comment), { status: 201 });
      }
      return notFound();
    }
    if (method === "PATCH") {
      const patch = (await request.json()) as {
        labels?: Array<string | { name: string }>;
        state?: "open" | "closed";
      };
      if (patch.state) issue.state = patch.state;
      if (patch.labels) {
        issue.labels = patch.labels.map((entry) =>
          typeof entry === "string" ? entry : entry.name,
        );
        issue.labelHistory.push([...issue.labels]);
      }
      issue.updated_at = new Date().toISOString();
    } else if (method !== "GET") {
      return notFound();
    }
    return Response.json(this.issueJson(issue));
  }

  private blockedBy(number: number): Response {
    const failure = this.blockerFailures.get(number);
    if (failure) {
      const message =
        failure === 403 ? "Resource not accessible by personal access token" : "Server Error";
      return Response.json({ message }, { status: failure });
    }
    const blockers = this.blockers.get(number);
    if (!blockers) return notFound();
    return Response.json(
      blockers.map((entry) => {
        const blocker =
          typeof entry === "number"
            ? { repository: this.slug, number: entry, state: this.issue(entry).state }
            : entry;
        return {
          number: blocker.number,
          state: blocker.state,
          repository_url: `https://api.github.com/repos/${blocker.repository}`,
        };
      }),
    );
  }

  private async labelRoute(request: Request, issue: FakeIssue, sub: string): Promise<Response> {
    if (request.method === "POST" && sub === "/labels") {
      const { labels } = (await request.json()) as { labels: string[] };
      for (const name of labels) if (!issue.labels.includes(name)) issue.labels.push(name);
    } else if (request.method === "DELETE" && sub.startsWith("/labels/")) {
      const name = decodeURIComponent(sub.slice("/labels/".length));
      if (!issue.labels.includes(name)) return notFound();
      issue.labels = issue.labels.filter((label) => label !== name);
    } else {
      return notFound();
    }
    issue.labelHistory.push([...issue.labels]);
    issue.updated_at = new Date().toISOString();
    return Response.json(issue.labels.map((name) => ({ name })));
  }

  private search(q: string): Response {
    const terms = q.split(/\s+/).filter(Boolean);
    let since: number | undefined;
    const labels: string[] = [];
    for (const term of terms) {
      if (term === `repo:${this.slug}` || term === "is:issue" || term === "is:open") continue;
      if (term.startsWith("label:")) {
        labels.push(term.slice("label:".length));
      } else if (term.startsWith("updated:>=")) {
        since = Date.parse(term.slice("updated:>=".length));
      } else {
        return Response.json(
          { message: `fake GitHub: unsupported qualifier ${term}` },
          { status: 422 },
        );
      }
    }
    const items = [...this.issues.values()]
      .filter((issue) => issue.searchable && issue.state === "open")
      .filter((issue) => labels.every((name) => issue.labels.includes(name)))
      .filter((issue) => since === undefined || Date.parse(issue.updated_at) >= since)
      .map((issue) => this.issueJson(issue));
    return Response.json({ total_count: items.length, incomplete_results: false, items });
  }

  private issueJson(issue: FakeIssue): Record<string, unknown> {
    return {
      id: issue.number,
      node_id: `I_${issue.number}`,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      labels: issue.labels.map((name) => ({ name })),
      assignees: [],
      user: { login: issue.author ?? "e2e-user" },
      comments: issue.comments.length,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      html_url: `https://github.com/${this.slug}/issues/${issue.number}`,
    };
  }
}

function commentJson(comment: {
  id: number;
  body: string;
  created_at: string;
  updated_at: string;
  author?: string;
}) {
  const { author, ...rest } = comment;
  return { ...rest, user: { login: author ?? "e2e-user" } };
}

function notFound(): Response {
  return Response.json({ message: "Not Found" }, { status: 404 });
}

/** A response that never reaches the client: settles only once the client aborts. */
function stalled(request: Request): Promise<Response> {
  // oxlint-disable-next-line promise/avoid-new -- settles only on the client's abort.
  return new Promise((resolve) => {
    request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 200 })), {
      once: true,
    });
  });
}
