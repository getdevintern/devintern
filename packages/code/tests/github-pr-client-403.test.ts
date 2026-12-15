import { afterEach, describe, expect, test } from "bun:test";

import { GitHubPRClient } from "../src/lib/code-host/github/pr-client";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function create(status: number, message: string) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message }), { status })) as unknown as typeof fetch;
  const client = new GitHubPRClient("token");
  return client.createPullRequest({
    title: "t",
    body: "b",
    sourceBranch: "feature/x",
    targetBranch: "main",
    repository: "acme/app",
  } as never);
}

describe("GitHubPRClient credential denial", () => {
  test("403 Resource not accessible is permanent with a grant hint", async () => {
    const result = await create(403, "Resource not accessible by personal access token");
    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
    expect(result.message).toContain(
      "GitHub PR creation failed: Resource not accessible by personal access token.",
    );
    expect(result.message).toContain("acme/app");
    expect(result.message).toContain("Pull requests: Read and write");
  });

  test("403 rate limit and 401 stay retryable", async () => {
    expect((await create(403, "API rate limit exceeded")).permanent).toBeUndefined();
    expect((await create(401, "Bad credentials")).permanent).toBeUndefined();
  });
});
