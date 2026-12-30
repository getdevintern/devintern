/**
 * Actions jobs that GitHub refuses to start (a failed payment, a spending
 * limit) get one PR comment and no agent, fully offline. A later re-run of the
 * same commit that executes and fails is repaired as usual.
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

const REASON =
  "The job was not started because recent account payments have failed or your spending " +
  "limit needs to be increased.";

cliTest(
  "jobs GitHub never started get one comment and no agent; a real failure is repaired",
  async () => {
    const fixture = new GitHubOfflineWorker({ workspaceToml: ["ci_failure_fix = true"] });
    cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
    await fixture.setup();
    const { worker, github } = fixture;
    const answerFile = join(worker.root, "ci-answer.md");
    await Bun.write(answerFile, "The failure does not come from this PR.\n");
    worker.env.E2E_CI_NO_CHANGE_FILE = answerFile;
    const { branch, detail } = await fixture.openAgentPr();
    const head = fixture.remoteSha(branch)!;
    const run = github.failWorkflowRun(
      head,
      "build",
      `error: E2E_CI_FIX_MARKER_${crypto.randomUUID()} expected Hello, CI!`,
    );
    run.notStartedReason = REASON;
    const ciRuns = () => worker.agentInvocations().filter((i) => i.mode === "ci").length;
    /** Several more CI polls; polls never overlap, so at least two are complete. */
    const quiet = async () => {
      const target = github.ciPolls(head) + 4;
      await worker.waitFor(
        "4 more CI polls",
        () => (github.ciPolls(head) >= target ? true : undefined),
        90_000,
      );
    };

    const comment = await worker.waitFor(
      "the 'did not start' comment",
      () => github.comments.find((c) => c.body.includes("did not start")),
      90_000,
    );
    expect(comment.body, detail()).toContain("- build");
    expect(comment.body, detail()).toContain(`> ${REASON}`);
    await worker.waitForOutput(/never started; not repairing: build/, 30_000, "the log");
    await quiet();
    await worker.stop();
    // A restarted worker exits when nothing is configured for it to do.
    worker.appendAutomation({ id: "dormant", cron: "0 0 1 1 *", prompt: "Unused." });
    worker.start();
    await quiet();
    expect(ciRuns(), detail()).toBe(0);
    expect(github.rerunRequests(), detail()).toEqual([]);
    expect(github.comments, detail()).toHaveLength(1);

    // A person fixes the cause and re-runs the job, which now fails for real.
    run.notStartedReason = undefined;
    run.attempt = 2;
    await worker.waitFor("the repair", () => (ciRuns() > 0 ? true : undefined), 90_000);
    expect(fixture.remoteSha(branch), detail()).toBe(head);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);
