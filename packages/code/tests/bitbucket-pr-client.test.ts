import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { BitbucketPRClient } from "../src/lib/code-host/bitbucket/pr-client";

const originalFetch = globalThis.fetch;
const originalRetries = process.env.DEVINTERN_FETCH_MAX_RETRIES;

beforeEach(() => {
  // Retryable statuses would otherwise back off for seconds.
  process.env.DEVINTERN_FETCH_MAX_RETRIES = "0";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRetries === undefined) delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
  else process.env.DEVINTERN_FETCH_MAX_RETRIES = originalRetries;
});

/** Create a PR against a `fetch` that behaves as `respond` does. */
async function createWith(respond: () => Promise<Response>) {
  globalThis.fetch = respond as unknown as typeof fetch;
  return new BitbucketPRClient("token", "workspace").createPullRequest({
    title: "[DEV-1] Test task",
    body: "PR body",
    sourceBranch: "feature/dev-1",
    targetBranch: "main",
    repository: "repo",
  });
}

const rejection = (status: number) => async () =>
  Response.json({ type: "error", error: { message: "Rejected" } }, { status });

describe("BitbucketPRClient.createPullRequest failures", () => {
  test.each([400, 404, 422])("%i is permanent", async (status) => {
    expect(await createWith(rejection(status))).toEqual({
      success: false,
      permanent: true,
      message: "Bitbucket PR creation failed: Rejected",
    });
  });

  test.each([401, 403, 429, 500, 502, 503])("%i stays retryable", async (status) => {
    expect(await createWith(rejection(status))).toEqual({
      success: false,
      message: "Bitbucket PR creation failed: Rejected",
    });
  });

  test("a network error stays retryable", async () => {
    const result = await createWith(async () => {
      throw new Error("fetch failed");
    });
    expect(result).toEqual({
      success: false,
      message: "Bitbucket PR creation failed: fetch failed",
    });
  });
});
