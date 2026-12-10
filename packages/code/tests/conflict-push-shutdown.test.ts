/**
 * The signal that cancels a resolver reaches its hook-fix agent too, and the
 * process only exits after its telemetry flushes. Nothing may push meanwhile.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { beginShutdown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { pushWithHookFixLoop } from "../src/lib/review/conflict-push";

describe("pushWithHookFixLoop during shutdown", () => {
  afterEach(() => resetShutdownState());

  async function run(options: { onAgent: () => { success: boolean; output: string } }) {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let pushes = 0;
    let agentRuns = 0;
    let settled = false;
    void pushWithHookFixLoop({
      workDir: "/nonexistent",
      branch: "feature/x",
      leaseSha: undefined,
      verbose: false,
      agentRunner: async () => {
        agentRuns++;
        return options.onAgent();
      },
      pushOnce: async () => {
        pushes++;
        return { success: false, message: "hook failed", hookError: "lint failed" };
      },
    }).finally(() => {
      settled = true;
    });
    await Bun.sleep(50);
    logSpy.mockRestore();
    return { pushes, agentRuns, settled };
  }

  test("does not push again when the hook-fix agent dies with the process", async () => {
    const outcome = await run({
      onAgent: () => {
        beginShutdown();
        return { success: false, output: "killed" };
      },
    });

    expect(outcome).toEqual({ pushes: 1, agentRuns: 1, settled: false });
  });

  test("does not push at all once shutdown has begun", async () => {
    beginShutdown();

    const outcome = await run({ onAgent: () => ({ success: true, output: "" }) });

    expect(outcome).toEqual({ pushes: 0, agentRuns: 0, settled: false });
  });
});
