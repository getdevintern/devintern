import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";

/**
 * Seed a local bare Git remote so the run exercises the production git path
 * without a hosted code host. `--create-pr` still pushes and exits 0 because
 * no supported platform is detected.
 *
 * @param run - Fixture workspace whose isolated environment is reused
 */
async function prepareLocalRemote(run: FixtureWorkspace): Promise<void> {
  const remote = join(run.root, "remote.git");
  await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
  await run.prepare(remote, "test-token", {});
}

/**
 * Path of the auto-review summary the CLI writes under the output directory.
 *
 * @param run - Fixture workspace that ran the task
 */
function autoReviewDir(run: FixtureWorkspace): string {
  return join(run.env.DEVINTERN_OUTPUT_DIR, run.taskKey.toLowerCase());
}

/**
 * Read and parse a JSON artifact, failing with its path when it is absent.
 *
 * @param path - Artifact path inside the fixture's temporary output directory
 */
function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) throw new Error(`Expected artifact was not written: ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** The exact base-to-head diff the two auto-review commits must produce. */
const EXPECTED_GREETING_DIFF = [
  "diff --git a/src/greeting.ts b/src/greeting.ts",
  "--- a/src/greeting.ts",
  "+++ b/src/greeting.ts",
  "@@ -1 +1 @@",
  '-export const greeting = "Hello";',
  '+export const greeting = "Hello, reviewer!";',
].join("\n");

test.skipIf(!existsSync(cliPath))(
  "the local --auto-review loop fixes a finding, approves, and pushes both commits",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareLocalRemote(run);
      const result = await run.runTask({
        extraArgs: ["--auto-review", "--auto-review-iterations", "2"],
      });

      expect(result.exitCode).toBe(0);
      // The local bare remote has no supported PR host: the documented behavior
      // is still to push the branch and exit successfully, without a PR URL.
      expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));
      expect(await run.git("branch", "--show-current")).toBe(run.head);

      // The loop's fix commit lands on the same task branch: implementation
      // plus exactly one review-fix commit.
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("2");
      expect(await run.git("log", "-1", "--format=%s")).toBe("fix: address PR review feedback");
      expect(await run.git("diff", "--name-only", `${run.base}...HEAD`)).toBe("src/greeting.ts");
      expect(await run.git("show", "HEAD:src/greeting.ts")).toBe(
        'export const greeting = "Hello, reviewer!";',
      );
      const diff = await run.git("diff", `${run.base}...HEAD`, "--", "src/greeting.ts");
      expect(
        diff
          .split("\n")
          .filter((line) => !line.startsWith("index "))
          .join("\n"),
      ).toBe(EXPECTED_GREETING_DIFF);

      const outputDir = autoReviewDir(run);
      const summary = readJson(join(outputDir, "auto-review-summary.json"));
      expect(summary.iterations).toBe(1);
      expect(summary.success).toBe(true);
      expect(summary.stopReason).toBe("approved");
      expect(summary.history).toHaveLength(2);

      // The implementation report (PR body, tracker comment, and the run's
      // implementation stage) keeps the original summary and appends the fix.
      const report = readFileSync(join(outputDir, "implementation-summary.md"), "utf8");
      expect(report).toContain("Updated src/greeting.ts to export Hello, world!.");
      expect(report).toContain("### Changes after review");
      expect(report).toContain("**Auto-review fix 1:**");
      expect(report).toContain("now exports Hello, reviewer!");
      expect(report).toContain("Findings addressed:\n- [medium] The fixture test only checks");
      // A check the fix pass could not run is lifted above the earlier results.
      expect(report).toContain("- Auto-review fix 1: Not run: fixture tests");

      const firstFeedback = readJson(join(outputDir, "iteration-1", "feedback.json")) as {
        items: Array<Record<string, unknown>>;
      };
      expect(firstFeedback.items).toHaveLength(1);
      expect(firstFeedback.items[0]).toMatchObject({
        priority: "medium",
        category: "code-quality",
      });
      expect(firstFeedback.items[0].issue).toBeTruthy();
      expect(firstFeedback.items[0].suggestion).toBeTruthy();
      expect(firstFeedback.items[0].evidence).toBeTruthy();

      // One implementation turn, then review → fix → review: the second review
      // approves and ends the loop before the cap.
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([
        "implement",
        "auto-review-feedback",
        "auto-review-fix",
        "auto-review-feedback",
      ]);

      expect(result.stdout).toContain(
        "Auto-review loop finished after 1 fix cycle(s) and 2 review(s)",
      );
      // The loop stops on "no important issues to address" before its
      // `approved` check, so the converged success is this line plus the
      // success status, not the unreachable `PR approved` branch.
      expect(result.stdout).toContain("No important issues to address. Review loop complete!");
      expect(result.stdout).toContain("Status: ✅ Success");
      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
      expect(await run.git("status", "--porcelain")).toBe("");
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "the --auto-review-iterations cap still runs the fixer and ends on a review of the fix",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareLocalRemote(run);
      run.env.E2E_AUTO_REVIEW_STUCK = "1";
      const result = await run.runTask({
        extraArgs: ["--auto-review", "--auto-review-iterations", "1"],
      });

      // A non-approved review is reported, not fatal: the branch is still
      // delivered with the fix commit. The cap counts fix cycles, so a cap of 1
      // still runs the fixer, and a confirming review checks that fix. Its
      // findings are reported instead of fixed without a review.
      expect(result.exitCode).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([
        "implement",
        "auto-review-feedback",
        "auto-review-fix",
        "auto-review-feedback",
      ]);
      expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("2");
      expect(await run.git("show", "HEAD:src/greeting.ts")).toBe(
        'export const greeting = "Hello, reviewer!";',
      );

      const summary = readJson(join(autoReviewDir(run), "auto-review-summary.json"));
      expect(summary.iterations).toBe(1);
      expect(summary.success).toBe(false);
      expect(summary.stopReason).toBe("cap");
      expect(summary.history).toHaveLength(2);
      // The findings still open after the last review are in the summary file.
      expect(summary.unresolved).toHaveLength(1);
      expect((summary.unresolved as Array<Record<string, unknown>>)[0]).toMatchObject({
        priority: "medium",
        file: "src/greeting.ts",
      });

      expect(result.stdout).toContain(
        "Auto-review loop finished after 1 fix cycle(s) and 2 review(s)",
      );
      expect(result.stdout).toContain("Reached the 1-fix-cycle cap with 1 unresolved");
      expect(result.stdout).toContain("Incomplete");
      expect(result.stdout).toContain("Unresolved medium+ priority finding(s): 1");
      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
      expect(await run.git("status", "--porcelain")).toBe("");
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "a review that re-raises an addressed finding stops the loop early, before the cap",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareLocalRemote(run);
      run.env.E2E_AUTO_REVIEW_STUCK = "1";
      const result = await run.runTask({
        extraArgs: ["--auto-review", "--auto-review-iterations", "4"],
      });

      // The second review repeats the finding the fixer already addressed, so
      // the loop stops there instead of spending fix cycles 2 to 4, and the run
      // still delivers the branch.
      expect(result.exitCode).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([
        "implement",
        "auto-review-feedback",
        "auto-review-fix",
        "auto-review-feedback",
      ]);
      expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));

      const summary = readJson(join(autoReviewDir(run), "auto-review-summary.json"));
      expect(summary.iterations).toBe(1);
      expect(summary.history).toHaveLength(2);
      expect(summary.success).toBe(false);
      expect(summary.stopReason).toBe("non_convergent");
      expect(summary.nonConvergence).toBe("repeated_findings");
      expect(summary.unresolved).toHaveLength(1);

      expect(result.stdout).toContain("Stopping early: most of the 1 medium+ priority finding(s)");
      expect(result.stdout).toContain("Stop reason: non_convergent (repeated_findings)");
      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
