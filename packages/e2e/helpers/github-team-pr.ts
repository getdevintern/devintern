/**
 * A teammate's PR in front of an offline `devintern worker`
 * (`auto_merge_team_prs`, `sync_team_prs`).
 *
 * PR #7 on the loopback GitHub is opened by a human from a branch of the same
 * repository. The worker has no PR of its own: a no-change task only gives it
 * configured work, so whatever happens to the PR comes from the team-PR sweep.
 */

import { existsSync } from "node:fs";
import type { FakeGitHubWorkerPulls, FakeTeamPr } from "../providers/fake-github-worker-pulls";
import { GitHubOfflineWorker } from "./github-offline-worker";
import type { GitHubOfflineWorkerOptions } from "./github-offline-worker";

export const TEAM_BRANCH = "feature/team-change";

/** How the worker lists open PRs to find teammates' ones (no other caller asks for 100). */
export function openPrListReads(github: FakeGitHubWorkerPulls): number {
  return github
    .writes("GET", "/pulls")
    .filter((r) => r.query === "?state=open&per_page=100" && r.status === 200).length;
}

/** Wait until the team-PR sweep listed the open PRs `count` more times. */
export async function waitForSweeps(fixture: GitHubOfflineWorker, count: number): Promise<void> {
  const target = openPrListReads(fixture.github) + count;
  await fixture.worker.waitFor(
    `${count} more open-PR sweeps`,
    () => (openPrListReads(fixture.github) >= target ? true : undefined),
    60_000,
  );
}

/**
 * Seed `teamPr` as PR #7, then start `fixture` and let its idle task finish.
 * `beforeStart` can still change the prepared worker's environment.
 */
export async function startWithTeamPr(
  fixture: GitHubOfflineWorker,
  teamPr: FakeTeamPr,
  beforeStart: () => void = () => {},
): Promise<{ headSha: string }> {
  await fixture.setup();
  const { worker, github } = fixture;
  const headSha = await fixture.seedHumanPr(TEAM_BRANCH, "e2e-teammate");
  github.teamPr = teamPr;
  // The merge gate asks whether the branch requires a review; it does not.
  github.pr.reviewDecision = null;
  const idle = await worker.addTask({ title: "Idle", body: "E2E_NO_CHANGE: change nothing." });
  beforeStart();
  worker.start();
  await worker.waitForReady();
  await worker.waitForSettled(idle.id);
  return { headSha };
}

/**
 * Start a worker whose `[[repos]]` entry carries `options.repoToml` and wait
 * for it to refuse the configuration. `sandbox` undefined leaves
 * `AGENT_SANDBOX` unset. Returns its exit code and output.
 */
export async function refusedStart(
  options: GitHubOfflineWorkerOptions,
  sandbox: string | undefined,
): Promise<{ exitCode: number | undefined; output: string; agentRan: boolean }> {
  const fixture = new GitHubOfflineWorker(options);
  try {
    await fixture.setup();
    const { worker } = fixture;
    if (sandbox === undefined) delete worker.env.AGENT_SANDBOX;
    else worker.env.AGENT_SANDBOX = sandbox;
    worker.start();
    const deadline = Date.now() + 30_000;
    while (worker.exitStatus === undefined && Date.now() < deadline) await Bun.sleep(100);
    const exitCode = worker.exitStatus;
    // Output is pumped asynchronously; stopping waits for the exit to settle.
    await worker.stop();
    if (worker.logs.includes(fixture.github.token)) throw new Error("the worker printed its token");
    return {
      exitCode,
      output: worker.logs,
      agentRan: existsSync(worker.env.E2E_AGENT_INVOCATIONS!),
    };
  } finally {
    await fixture.dispose();
  }
}
