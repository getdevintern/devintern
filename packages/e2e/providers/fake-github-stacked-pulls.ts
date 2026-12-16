/**
 * Multi-PR offline GitHub fake for stacked-dependency coverage.
 *
 * {@link FakeGitHubWorkerPulls} serves one PR (number 7). A stacked chain opens
 * several PRs whose base is another PR's branch, so this subclass keeps a
 * table of PRs and answers, for any number:
 *
 * - `POST /pulls` (numbers start at 11), `GET /pulls?head=<owner>:<branch>&state=`
 * - `GET /pulls/:n` (live head SHA from the bare remote; a merged PR keeps the
 *   head it merged with), `PATCH /pulls/:n` (base change)
 * - `GET /pulls/:n/files|reviews|comments` (empty), commit status/check-runs
 *   (green), issue comments and labels per PR
 *
 * With `deriveMergeability` an open PR reports `dirty` while its head cannot
 * merge into its base, like the single-PR fake.
 *
 * Tests drive the host side with {@link mergePr} (a squash commit on the bare
 * remote's target branch plus the merged state) and {@link closePr}. Every
 * write is in the base class's `requests` log; unknown routes stay in
 * `unexpectedRequests`.
 */

import { FAKE_GITHUB_LOGIN } from "./fake-github-pulls";
import { FakeGitHubWorkerPulls } from "./fake-github-worker-pulls";

/** One pull request in the fake's table. */
export interface StackedFakePr {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "closed";
  merged: boolean;
  mergedAt?: string;
  /** Head SHA frozen when the PR merged. */
  mergedHeadSha?: string;
  labels: string[];
  comments: Array<{ id: number; body: string }>;
}

export class FakeGitHubStackedPulls extends FakeGitHubWorkerPulls {
  readonly prs = new Map<number, StackedFakePr>();
  private nextNumber = 11;
  private nextIssueCommentId = 500;

  constructor(
    private readonly bareRemote: string,
    private readonly defaultBranch: string,
  ) {
    super(bareRemote, defaultBranch);
  }

  /** The PR whose head branch is `branch`, newest first. */
  prForHead(branch: string): StackedFakePr | undefined {
    return [...this.prs.values()].reverse().find((pr) => pr.head === branch);
  }

  /** Merge `number` the way GitHub's "squash and merge" does onto its current base. */
  mergePr(number: number): string {
    const pr = this.require(number);
    const baseSha = this.git("rev-parse", `refs/heads/${pr.base}`);
    const headSha = this.headSha(pr);
    const tree = this.git("merge-tree", "--write-tree", baseSha, headSha);
    const commit = this.git(
      "-c",
      "user.name=E2E GitHub",
      "-c",
      "user.email=github@example.com",
      "commit-tree",
      tree,
      "-p",
      baseSha,
      "-m",
      `${pr.title} (#${pr.number})`,
    );
    this.git("update-ref", `refs/heads/${pr.base}`, commit, baseSha);
    pr.mergedHeadSha = headSha;
    pr.merged = true;
    pr.state = "closed";
    pr.mergedAt = new Date().toISOString();
    return commit;
  }

  /** Close `number` without merging it. */
  closePr(number: number): void {
    this.require(number).state = "closed";
  }

  protected override extraRoute(
    request: Request,
    rest: string,
    body: unknown,
  ): Response | undefined {
    const method = request.method;
    const url = new URL(request.url);
    if (method === "POST" && rest === "/pulls") return this.create(body);
    if (method === "GET" && rest === "/pulls") return this.list(url);
    const pull = /^\/pulls\/(\d+)(\/.*)?$/.exec(rest);
    if (pull) return this.pullRoute(method, this.prs.get(Number(pull[1])), pull[2] ?? "", body);
    const issue = /^\/issues\/(\d+)\/(comments|labels)(?:\/(.+))?$/.exec(rest);
    if (issue) return this.issueRoute(method, this.prs.get(Number(issue[1])), issue, body);
    const comment = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (comment && method === "PATCH") return this.patchComment(Number(comment[1]), body);
    // Green CI for every commit; the CI-permission probe also reads runs.
    if (method === "GET" && /^\/commits\/[^/]+\/status$/.test(rest)) {
      return Response.json({ state: "success", total_count: 0, statuses: [] });
    }
    if (method === "GET" && /^\/commits\/[^/]+\/check-runs$/.test(rest)) {
      return Response.json({ total_count: 0, check_runs: [] });
    }
    if (method === "GET" && rest === "/actions/runs") {
      return Response.json({ total_count: 0, workflow_runs: [] });
    }
    return super.extraRoute(request, rest, body);
  }

  private create(body: unknown): Response {
    const { title, body: text, head, base } = body as Record<string, string>;
    const pr: StackedFakePr = {
      number: this.nextNumber++,
      title: title ?? "",
      body: text ?? "",
      head: head ?? "",
      base: base ?? this.defaultBranch,
      state: "open",
      merged: false,
      labels: [],
      comments: [],
    };
    this.prs.set(pr.number, pr);
    return Response.json(this.json(pr), { status: 201 });
  }

  private list(url: URL): Response {
    const head = url.searchParams.get("head");
    const base = url.searchParams.get("base");
    const state = url.searchParams.get("state") ?? "open";
    const matches = [...this.prs.values()].filter(
      (pr) =>
        (!head || head.endsWith(`:${pr.head}`) || head === pr.head) &&
        (!base || base === pr.base) &&
        (state === "all" || (state === "open") === (pr.state === "open")),
    );
    return Response.json(matches.map((pr) => this.json(pr)));
  }

  private pullRoute(
    method: string,
    pr: StackedFakePr | undefined,
    suffix: string,
    body: unknown,
  ): Response | undefined {
    if (!pr) return notFound();
    if (suffix === "" && method === "GET") return Response.json(this.json(pr));
    if (suffix === "" && method === "PATCH") {
      const patch = (body ?? {}) as { base?: string; state?: string; title?: string };
      if (patch.base) pr.base = patch.base;
      if (patch.state === "closed" && pr.state === "open") pr.state = "closed";
      if (patch.title) pr.title = patch.title;
      return Response.json(this.json(pr));
    }
    if (method === "GET" && ["/files", "/reviews", "/comments"].includes(suffix)) {
      return Response.json([]);
    }
    return undefined;
  }

  private issueRoute(
    method: string,
    pr: StackedFakePr | undefined,
    match: RegExpExecArray,
    body: unknown,
  ): Response {
    if (!pr) return notFound();
    if (match[2] === "labels") {
      if (method === "POST") {
        for (const name of (body as { labels?: string[] }).labels ?? []) {
          if (!pr.labels.includes(name)) pr.labels.push(name);
        }
      }
      if (method === "DELETE" && match[3]) {
        pr.labels = pr.labels.filter((label) => label !== decodeURIComponent(match[3]!));
      }
      return Response.json(pr.labels.map((name) => ({ name })));
    }
    if (method === "POST") {
      const comment = {
        id: this.nextIssueCommentId++,
        body: (body as { body?: string }).body ?? "",
      };
      pr.comments.push(comment);
      return Response.json(commentJson(comment), { status: 201 });
    }
    return Response.json(pr.comments.map(commentJson));
  }

  private patchComment(id: number, body: unknown): Response {
    for (const pr of this.prs.values()) {
      const comment = pr.comments.find((c) => c.id === id);
      if (comment) {
        comment.body = (body as { body?: string }).body ?? "";
        return Response.json(commentJson(comment));
      }
    }
    return notFound();
  }

  private require(number: number): StackedFakePr {
    const pr = this.prs.get(number);
    if (!pr) throw new Error(`fake GitHub has no PR #${number}`);
    return pr;
  }

  private headSha(pr: StackedFakePr): string {
    return pr.mergedHeadSha ?? this.git("rev-parse", `refs/heads/${pr.head}`);
  }

  private json(pr: StackedFakePr): Record<string, unknown> {
    const baseSha = Bun.spawnSync([
      "git",
      `--git-dir=${this.bareRemote}`,
      "rev-parse",
      `refs/heads/${pr.base}`,
    ]);
    const mergeable = this.mergeableState(pr);
    return {
      number: pr.number,
      html_url: `https://github.com/${this.slug}/pull/${pr.number}`,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.mergedAt ?? null,
      draft: false,
      mergeable: mergeable !== "dirty",
      mergeable_state: mergeable,
      author_association: "OWNER",
      user: { login: FAKE_GITHUB_LOGIN },
      labels: pr.labels.map((name) => ({ name })),
      head: { ref: pr.head, sha: this.headSha(pr), repo: { full_name: this.slug } },
      base: { ref: pr.base, sha: baseSha.exitCode === 0 ? baseSha.stdout.toString().trim() : "" },
    };
  }

  /**
   * `dirty` when {@link deriveMergeability} is on, the PR is open, and its
   * head cannot merge cleanly into its base (`merge-tree` exits 1); else `clean`.
   */
  private mergeableState(pr: StackedFakePr): "clean" | "dirty" {
    if (!this.deriveMergeability || pr.state !== "open") return "clean";
    const merge = Bun.spawnSync([
      "git",
      `--git-dir=${this.bareRemote}`,
      "merge-tree",
      "--write-tree",
      `refs/heads/${pr.base}`,
      `refs/heads/${pr.head}`,
    ]);
    return merge.exitCode === 0 ? "clean" : "dirty";
  }

  private git(...args: string[]): string {
    const result = Bun.spawnSync(["git", `--git-dir=${this.bareRemote}`, ...args]);
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")}: ${result.stderr.toString().trim()}`);
    }
    return result.stdout.toString().trim();
  }
}

function commentJson(comment: { id: number; body: string }) {
  return { ...comment, user: { login: FAKE_GITHUB_LOGIN } };
}

function notFound(): Response {
  return Response.json({ message: "Not Found" }, { status: 404 });
}
