/**
 * The merge-safety agent review behind the worker's auto-merge watcher
 * (`[workspace].auto_merge_review = true`), fully offline.
 *
 * The worker opens PR #7 changing `src/greeting.ts`, outside
 * `auto_merge_safe_paths = ["docs/**"]`, so only an agent verdict can merge it.
 * The deterministic agent answers per `E2E_AGENT_MERGE_VERDICT` (see
 * `helpers/fake-agent.ts`). Wiring as in `worker-github-auto-merge.test.ts`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { checkedCommand } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<() => Promise<void>> = [];
afterEachCleanup(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Cleanup left residue");
});

/** Open the worker's PR with the agent review on and the given verdict. */
async function openReviewedPr(
  verdict: "safe" | "unsafe" | "none",
  options: { toml?: string[]; gated?: boolean } = {},
) {
  const fixture = new GitHubOfflineWorker({
    autoMergeToml: [
      "auto_merge = true",
      "auto_merge_review = true",
      'auto_merge_safe_paths = ["docs/**"]',
      ...(options.toml ?? []),
    ],
    env: { WORKER_AUTO_MERGE_QUIET_SECONDS: "1", E2E_AGENT_MERGE_VERDICT: verdict },
  });
  cleanups.push(() => fixture.dispose());
  await fixture.setup();
  const { worker, github } = fixture;
  const prompts = join(worker.root, "agent-prompts.txt");
  const gate = join(worker.root, "merge-review-gate");
  worker.env.E2E_AGENT_PROMPT_FILE = prompts;
  if (options.gated) worker.env.E2E_AGENT_MERGE_GATE = gate;
  const { branch } = await fixture.openAgentPr();
  const detail = () => fixture.detail();
  const reviews = () => worker.agentInvocations().filter((i) => i.mode === "merge-review").length;
  /** No unknown route was called, and the token never reached the worker's output. */
  const expectClean = () => {
    expect(github.unexpectedRequests, detail()).toEqual([]);
    for (const secret of [github.token, encodeURIComponent(github.token)]) {
      expect(worker.logs.includes(secret), "token leaked into worker output").toBe(false);
    }
    expect(worker.running, detail()).toBe(true);
  };
  return { fixture, worker, github, branch, prompts, gate, detail, reviews, expectClean };
}

cliTest(
  "a safe verdict merges the evaluated head, only after one review of the PR diff",
  async () => {
    const { worker, github, prompts, gate, detail, reviews, expectClean } = await openReviewedPr(
      "safe",
      { toml: ['auto_merge_method = "rebase"'], gated: true },
    );
    await worker.waitFor("the review to start", () => (reviews() > 0 ? true : undefined), 90_000);
    await Bun.sleep(2_000);
    expect(github.writes("PUT", "/merge"), "merged before the review answered").toEqual([]);
    writeFileSync(gate, "");

    await worker.waitFor(
      "the merged label",
      () => (github.labels.includes("auto-merged") ? true : undefined),
      60_000,
    );
    await Bun.sleep(3_000);
    expect(reviews(), detail()).toBe(1);
    const merges = github.writes("PUT", "/merge");
    expect(merges, detail()).toHaveLength(1);
    expect(merges[0]!.body, detail()).toMatchObject({
      sha: github.pr.headSha,
      merge_method: "rebase",
    });
    expect(github.merged).toBe(true);
    expect(github.labels).not.toContain("needs-human-review");
    const prompt = readFileSync(prompts, "utf8");
    expect(prompt).toContain("You are the last gate before a pull request is merged");
    expect(prompt).toContain('+export const greeting = "Hello, world!";');
    expectClean();
  },
  180_000,
);

// `recheckOnPush: true` is the positive control for the default: the same push
// and the same observation window do produce a second review there.
for (const recheckOnPush of [false, true]) {
  cliTest(
    `an unsafe verdict holds the PR; a later commit is ${recheckOnPush ? "" : "not "}reviewed again`,
    async () => {
      const { fixture, worker, github, branch, detail, reviews, expectClean } =
        await openReviewedPr("unsafe", {
          toml: recheckOnPush ? ["auto_merge_recheck_on_push = true"] : [],
        });
      await worker.waitFor(
        "the review label",
        () => (github.labels.includes("needs-human-review") ? true : undefined),
        90_000,
      );
      const statusComments = () =>
        github.comments.filter((c) => c.body.includes("<!-- devintern:auto-merge-status -->"));
      expect(statusComments(), detail()).toHaveLength(1);
      expect(statusComments()[0]!.body).toContain("E2E fixture unsafe verdict");
      expect(statusComments()[0]!.body).toContain("strict");
      expect(reviews(), detail()).toBe(1);

      const head = fixture.remoteSha(branch)!;
      await checkedCommand(["git", "fetch", "origin", branch], worker.seed, worker.env);
      const next = await fixture.commitForBase(
        "src/extra.ts",
        "export const extra = 1;\n",
        `refs/heads/${branch}`,
        head,
      );
      // The fake reads the head from the bare remote on each request, so every
      // PR read from here on reports `next`.
      const prReads = () => github.writes("GET", "/pulls/7").length;
      const before = prReads();
      const pushedAt = Date.now();
      await worker.waitFor(
        "the worker to read the new head past the quiet period",
        () => (prReads() >= before + 8 && Date.now() - pushedAt > 8_000 ? true : undefined),
        60_000,
      );
      if (recheckOnPush) {
        await worker.waitFor("a second review", () => (reviews() > 1 ? true : undefined), 60_000);
        await Bun.sleep(3_000);
      }

      expect(github.pr.headSha).toBe(next);
      expect(reviews(), detail()).toBe(recheckOnPush ? 2 : 1);
      expect(statusComments(), detail()).toHaveLength(1);
      expect(github.writes("PUT", "/merge"), detail()).toEqual([]);
      expect(github.merged).toBe(false);
      expect(github.labels).not.toContain("auto-merged");
      expectClean();
    },
    180_000,
  );
}

cliTest(
  "a verdict that is not the last line is no verdict: nothing merges",
  async () => {
    const { worker, github, detail, reviews, expectClean } = await openReviewedPr("none");
    await worker.waitForOutput(
      /failed: merge-safety agent returned no verdict/,
      90_000,
      "the missing verdict to be reported",
    );
    // The retry waits out a multi-minute backoff: one review so far.
    await Bun.sleep(3_000);
    expect(reviews(), detail()).toBe(1);
    expect(github.writes("PUT", "/merge"), detail()).toEqual([]);
    expect(github.merged).toBe(false);
    expect(github.labels, detail()).not.toContain("auto-merged");
    // The review ran in a child process; its usage row is on the worker's own run.
    const db = new Database(worker.env.WEBHOOK_QUEUE_DB, { readonly: true });
    const usage = db
      .query(
        `SELECT r.origin, u.step, u.harness FROM run_agent_usage u
         JOIN runs r ON r.id = u.run_id WHERE u.step = 'merge-review'`,
      )
      .all();
    db.close();
    expect(usage, detail()).toEqual([
      { origin: "auto_merge", step: "merge-review", harness: "claude-code" },
    ]);
    expectClean();
  },
  180_000,
);
