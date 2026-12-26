/**
 * A CI repair that changes nothing leads to one re-run of the failed Actions
 * job, fully offline.
 *
 * Same wiring as `worker-github-ci-explanation.test.ts` with the default
 * attempt budget: the worker opens PR #7, a workflow run fails on its head,
 * and the CI-fix agent explains itself without editing. The fake GitHub
 * serves the re-run as the next attempt of the same run id, as GitHub does.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<{ label: string; run: () => Promise<void> }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

const EXPLANATION = "The runner lost its network connection; no code change is needed.";

/** Open the agent PR and fail a workflow run on its head. */
async function failRun(canRerunJobs: boolean) {
  const fixture = new GitHubOfflineWorker({ workspaceToml: ["ci_failure_fix = true"] });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  github.canRerunJobs = canRerunJobs;
  const answerFile = join(worker.root, "ci-answer.md");
  await Bun.write(
    answerFile,
    `<!-- devintern:summary:start -->\n${EXPLANATION}\n<!-- devintern:summary:end -->\n`,
  );
  worker.env.E2E_CI_NO_CHANGE_FILE = answerFile;
  const { branch, detail } = await fixture.openAgentPr();
  const head = fixture.remoteSha(branch)!;
  const run = github.failWorkflowRun(
    head,
    "build",
    `error: E2E_CI_FIX_MARKER_${crypto.randomUUID()} connection reset`,
  );
  const ciRuns = () => worker.agentInvocations().filter((i) => i.mode === "ci").length;
  const rerunRequested = () =>
    worker.waitFor(
      "the re-run request",
      () => (github.rerunRequests().length > 0 ? true : undefined),
      90_000,
    );
  /**
   * Several more CI polls that must start nothing. Polls never overlap, so once
   * the fourth arrives at least two have started and ended in here. Counting
   * them, not seconds, also covers a daemon that is still restarting.
   */
  const quiet = async () => {
    const target = github.ciPolls(head) + 4;
    await worker.waitFor(
      "4 more CI polls",
      () => (github.ciPolls(head) >= target ? true : undefined),
      90_000,
    );
  };
  const expectNothingPushed = () => {
    expect(fixture.remoteSha(branch), detail()).toBe(head);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  };
  return { worker, github, run, detail, ciRuns, rerunRequested, quiet, expectNothingPushed };
}

cliTest(
  "a no-change CI fix re-runs the failed job once, across a restart, and a pass ends it",
  async () => {
    const { worker, github, run, detail, ciRuns, rerunRequested, quiet, expectNothingPushed } =
      await failRun(true);
    await rerunRequested();
    await worker.waitForOutput(/re-running the failed job\(s\) once: build/, 30_000, "the log");

    await worker.stop();
    // A restarted worker exits when nothing is configured for it to do.
    worker.appendAutomation({ id: "dormant", cron: "0 0 1 1 *", prompt: "Unused." });
    worker.start();
    await quiet();
    github.finishRerun(run, "success");
    await worker.waitForOutput(/CI passed; resetting CI fix counter/, 60_000, "the green result");
    await quiet();

    expect(github.rerunRequests(), detail()).toEqual([run.id]);
    expect(ciRuns(), detail()).toBe(1);
    expect(github.comments, detail()).toEqual([]);
    expectNothingPushed();
  },
  180_000,
);

cliTest(
  "a re-run that fails again gets one more repair and then the PR comment",
  async () => {
    const { worker, github, run, detail, ciRuns, rerunRequested, quiet, expectNothingPushed } =
      await failRun(true);
    await rerunRequested();
    await quiet();
    expect(ciRuns(), detail()).toBe(1);
    github.finishRerun(run, "failure");

    const comment = await worker.waitFor(
      "the 'could not fix' comment",
      () => github.comments.find((c) => c.body.includes("could not fix")),
      90_000,
    );
    expect(comment.body).toContain("after 2 attempt(s)");
    expect(comment.body).toContain(`> ${EXPLANATION}`);
    expect(comment.body).toContain(
      "I also re-ran the failed job(s) once on the same commit, and they failed again.",
    );
    expect(comment.body).not.toContain("Re-running the failed job is also an option.");
    await quiet();
    expect(ciRuns(), detail()).toBe(2);
    expect(github.rerunRequests(), detail()).toEqual([run.id]);
    expect(github.comments, detail()).toHaveLength(1);
    expectNothingPushed();
  },
  180_000,
);

cliTest(
  "a token without Actions: Write hands the PR over after one repair",
  async () => {
    const { worker, github, run, detail, ciRuns, quiet, expectNothingPushed } =
      await failRun(false);
    const comment = await worker.waitFor(
      "the 'could not fix' comment",
      () => github.comments.find((c) => c.body.includes("could not fix")),
      90_000,
    );
    expect(comment.body).toContain("after 1 attempt(s)");
    expect(comment.body).toContain(`> ${EXPLANATION}`);
    expect(comment.body).toContain("Re-running the failed job is also an option.");
    await quiet();
    expect(ciRuns(), detail()).toBe(1);
    expect(github.rerunRequests(), detail()).toEqual([run.id]);
    expect(github.comments, detail()).toHaveLength(1);
    expect(worker.logs.split("optional permission Actions: Write").length - 1, detail()).toBe(1);
    expectNothingPushed();
  },
  180_000,
);
