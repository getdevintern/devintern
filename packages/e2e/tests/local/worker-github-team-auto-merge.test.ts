/**
 * `auto_merge_team_prs`: the worker's auto-merge watcher on a teammate's PR,
 * fully offline.
 *
 * A human's PR #7 is served by `providers/fake-github-worker-pulls.ts` with the
 * fields GitHub decides eligibility by (`teamPr`). `auto_merge_review = false`
 * needs neither an agent nor a sandbox. Each "not merged" phase is followed, in
 * the same worker, by the one change that makes the same PR eligible, so the
 * merge that follows is the positive control.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import {
  openPrListReads,
  refusedStart,
  startWithTeamPr,
  waitForSweeps,
} from "../../helpers/github-team-pr";
import type { FakeGitHubWorkerPulls } from "../../providers/fake-github-worker-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const AUTO_MERGE = ["auto_merge = true", 'auto_merge_safe_paths = ["src/**"]'];
const OPT_IN = "auto_merge_team_prs = true";

let fixture: GitHubOfflineWorker | undefined;
afterEachCleanup(async () => {
  const open = fixture;
  fixture = undefined;
  await open?.dispose();
});

function teamWorker(repoToml: string[]): GitHubOfflineWorker {
  return (fixture = new GitHubOfflineWorker({
    autoMergeToml: [...AUTO_MERGE, "auto_merge_review = false"],
    repoToml,
    env: { WORKER_AUTO_MERGE_QUIET_SECONDS: "1" },
  }));
}

/** Requests only the merge gate sends: the PR's file list, and the merge itself. */
const gateRequests = (github: FakeGitHubWorkerPulls) => [
  ...github.writes("GET", `/pulls/${github.number}/files`),
  ...github.writes("PUT", "/merge"),
];

/** The PR is merged exactly once, at the head the watcher evaluated. */
async function expectMergedOnce(f: GitHubOfflineWorker, headSha: string): Promise<void> {
  const { worker, github } = f;
  await worker.waitFor("the merge", () => (github.merged ? true : undefined), 90_000);
  await worker.waitFor(
    "the merged label",
    () => (github.labels.includes("auto-merged") ? true : undefined),
    30_000,
  );
  await waitForSweeps(f, 3);
  const merges = github.writes("PUT", "/merge");
  expect(merges, f.detail()).toHaveLength(1);
  expect(merges[0]!.body).toMatchObject({ sha: headSha, merge_method: "squash" });
  // The idle task is the only agent run: this path needs no review.
  expect(worker.agentInvocations().map((i) => i.mode)).toEqual(["no-change"]);
  expect(github.unexpectedRequests, f.detail()).toEqual([]);
  expect(worker.logs.includes(github.token)).toBe(false);
}

cliTest(
  "a teammate's safe PR is left alone until the repo opts in, then merged once",
  async () => {
    const f = teamWorker([]);
    const { headSha } = await startWithTeamPr(f, { association: "MEMBER" });
    const { worker, github } = f;
    await worker.waitForOutput(/Auto-merge enabled; poll interval 1s/);
    // Several watcher intervals; the opt-in below proves the watcher is alive.
    await Bun.sleep(5_000);
    expect(openPrListReads(github), f.detail()).toBe(0);
    expect(gateRequests(github), f.detail()).toEqual([]);

    const tomlPath = join(worker.workspaceDir, "workspace.toml");
    const toml = readFileSync(tomlPath, "utf8");
    writeFileSync(tomlPath, toml.replace("[[repos]]\n", `[[repos]]\n${OPT_IN}\n`));
    await worker.waitForOutput(/auto-merge of team PRs enabled on: e2e-org\/fixture/);
    await expectMergedOnce(f, headSha);
  },
  180_000,
);

cliTest(
  "an outsider's, draft, fork or non-default-branch PR is never merged, the same PR without that is",
  async () => {
    const f = teamWorker([OPT_IN]);
    const { headSha } = await startWithTeamPr(f, { association: "CONTRIBUTOR" });
    const { github } = f;
    const eligible = { association: "COLLABORATOR" };
    for (const { name, teamPr, headRepo } of [
      { name: "outside contributor", teamPr: { association: "CONTRIBUTOR" } },
      { name: "no association", teamPr: { association: "NONE" } },
      { name: "draft", teamPr: { ...eligible, draft: true } },
      { name: "fork head", teamPr: eligible, headRepo: "outsider/fixture" },
      { name: "non-default base", teamPr: { ...eligible, defaultBranch: "trunk" } },
    ]) {
      github.teamPr = teamPr;
      github.headRepoFullName = headRepo;
      // Longer than the 1 s quiet period, after which an eligible PR is evaluated.
      await waitForSweeps(f, 5);
      expect(gateRequests(github), `${name}\n${f.detail()}`).toEqual([]);
    }
    const skipped = "auto-merged only into the default branch; its base is e2e-base, not trunk";
    expect(f.worker.logs.includes(skipped), f.detail()).toBe(true);

    github.teamPr = eligible;
    await expectMergedOnce(f, headSha);
  },
  240_000,
);

cliTest(
  "auto_merge_team_prs with the agent review on is refused without an explicit sandbox",
  async () => {
    // `auto_merge_review` is on by default.
    const options = { autoMergeToml: AUTO_MERGE, repoToml: [OPT_IN] };
    const { exitCode, output, agentRan } = await refusedStart(options, undefined);
    expect(exitCode, output).toBe(1);
    expect(output).toContain("require an explicit agent sandbox provider");
    expect(output).toContain("fixture (AGENT_SANDBOX=<unset>)");
    expect(agentRan).toBe(false);
  },
  90_000,
);
