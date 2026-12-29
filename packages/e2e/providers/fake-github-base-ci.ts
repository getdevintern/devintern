/**
 * Several agent PRs plus GitHub Actions results for any commit, for scenarios
 * where the base branch's own CI matters.
 *
 * {@link FakeGitHubStackedPulls} answers every CI read green. This subclass
 * serves the workflow runs a test reports with {@link report}, their failed
 * job and its log, and `git/ref/heads/:branch` from the bare remote.
 */

import { FakeGitHubStackedPulls } from "./fake-github-stacked-pulls";

interface ReportedRun {
  id: number;
  name: string;
  /** `null` while the run is in progress. */
  conclusion: "failure" | "success" | null;
  log: string;
}

export class FakeGitHubBaseCi extends FakeGitHubStackedPulls {
  private readonly runs = new Map<string, ReportedRun>();
  private nextRunId = 9000;

  constructor(
    private readonly bareRepo: string,
    baseBranch: string,
  ) {
    super(bareRepo, baseBranch);
  }

  /** Replace the workflow run on `sha`; later reads see only this one. */
  report(sha: string, conclusion: ReportedRun["conclusion"], log = ""): void {
    this.runs.set(sha, { id: this.nextRunId++, name: "CI", conclusion, log });
  }

  /** CI polls of `sha` so far: how often its workflow runs were read. */
  runReads(sha: string): number {
    return this.requests.filter(
      (r) => r.path.endsWith("/actions/runs") && r.query.includes(`head_sha=${sha}`),
    ).length;
  }

  protected override extraRoute(
    request: Request,
    rest: string,
    body: unknown,
  ): Response | undefined {
    const answer = request.method === "GET" ? this.ciRead(rest, new URL(request.url)) : undefined;
    return answer ?? super.extraRoute(request, rest, body);
  }

  private ciRead(rest: string, url: URL): Response | undefined {
    const branch = /^\/git\/ref\/heads\/(.+)$/.exec(rest)?.[1];
    if (branch) return this.branchTip(decodeURIComponent(branch));
    const sha = url.searchParams.get("head_sha");
    if (rest === "/actions/runs" && sha) {
      const run = this.runs.get(sha);
      const workflow_runs = run
        ? [
            {
              id: run.id,
              name: run.name,
              status: run.conclusion === null ? "in_progress" : "completed",
              conclusion: run.conclusion,
              run_attempt: 1,
            },
          ]
        : [];
      return Response.json({ total_count: workflow_runs.length, workflow_runs });
    }
    // The fake's only job shares its run's id.
    const [, kind, id] = /^\/actions\/(runs|jobs)\/(\d+)\/(?:jobs|logs)$/.exec(rest) ?? [];
    const run = [...this.runs.values()].find((candidate) => String(candidate.id) === id);
    if (!run) return undefined;
    if (kind === "jobs") return new Response(run.log);
    const job = { id: run.id, name: "verify", status: "completed", conclusion: run.conclusion };
    return Response.json({ total_count: 1, jobs: [job] });
  }

  private branchTip(branch: string): Response {
    const ref = `refs/heads/${branch}`;
    const result = Bun.spawnSync(["git", `--git-dir=${this.bareRepo}`, "rev-parse", ref]);
    if (result.exitCode !== 0) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json({
      ref,
      object: { type: "commit", sha: result.stdout.toString().trim() },
    });
  }
}
