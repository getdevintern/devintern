import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { beginShutdown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { pushWithHookFixLoop } from "../src/lib/review/conflict-push";

const hookFailure = { success: false, message: "push failed", hookError: "pre-push failed" };

describe("pushWithHookFixLoop during shutdown", () => {
  // Not a git repository, so a regression cannot amend a real commit.
  const workDir = mkdtempSync(join(tmpdir(), "push-shutdown-"));
  afterEach(() => resetShutdownState());
  afterAll(() => rmSync(workDir, { recursive: true, force: true }));

  test("a push killed by the shutdown signal starts no agent and no second push", async () => {
    let pushes = 0;
    let agentRuns = 0;
    const result = await pushWithHookFixLoop({
      workDir,
      branch: "feature",
      leaseSha: undefined,
      verbose: false,
      agentRunner: async () => {
        agentRuns++;
        return { success: true, output: "" };
      },
      pushOnce: async () => {
        pushes++;
        beginShutdown();
        return hookFailure;
      },
    });

    expect(result).toEqual(hookFailure);
    expect({ pushes, agentRuns }).toEqual({ pushes: 1, agentRuns: 0 });
  });

  test("a shutdown during the hook-fix agent run does not push again", async () => {
    let pushes = 0;
    await pushWithHookFixLoop({
      workDir,
      branch: "feature",
      leaseSha: undefined,
      verbose: false,
      agentRunner: async () => {
        beginShutdown();
        return { success: false, output: "killed" };
      },
      pushOnce: async () => {
        pushes++;
        return hookFailure;
      },
    });

    expect(pushes).toBe(1);
  });
});
