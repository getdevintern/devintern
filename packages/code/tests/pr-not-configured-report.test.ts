/**
 * A pull request that cannot be opened because no GitHub credential is set up
 * is the user's setup problem: it is flagged on the run but not reported to
 * error tracking. Any other PR failure still is.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

const utilsModule = await import("@devintern/utils");

const { createGitHelpers } = await import("../src/lib/agent/run-harness-git");
const { PRManager } = await import("../src/lib/code-host");
const { Utils } = await import("../src/lib/utils");
const { runContext } = await import("../src/lib/cli/context");

const originalOptions = runContext.options;
let captureError: ReturnType<typeof spyOn<typeof utilsModule, "captureError">>;

beforeEach(() => {
  captureError = spyOn(utilsModule, "captureError").mockImplementation(() => {});
});

afterEach(() => {
  runContext.options = originalOptions;
  mock.restore();
});

describe("createPrAndTransition failure reporting", () => {
  test.each([
    { failureCode: "github_not_configured" as const, reported: 0 },
    { failureCode: undefined, reported: 1 },
  ])("PR creation failing with %p", async (row) => {
    spyOn(Utils, "getCurrentBranch").mockResolvedValue("feature/eng-cfg");
    spyOn(Utils, "isProtectedBranch").mockResolvedValue(false);
    spyOn(Utils, "remoteBranchExists").mockResolvedValue(true);
    spyOn(PRManager.prototype, "createPullRequest").mockResolvedValue({
      success: false,
      permanent: true,
      message: "PR failed",
      ...(row.failureCode ? { failureCode: row.failureCode } : {}),
    });
    runContext.options = { ...originalOptions, verbose: false };

    const { createPrAndTransition } = createGitHelpers({
      task: { key: "ENG-CFG", summary: "Add search" },
      prTargetBranch: "main",
      prTargetBranchExplicit: true,
      skipComments: true,
    } as unknown as Parameters<typeof createGitHelpers>[0]);
    await createPrAndTransition("done");

    expect(captureError).toHaveBeenCalledTimes(row.reported);
  });
});
