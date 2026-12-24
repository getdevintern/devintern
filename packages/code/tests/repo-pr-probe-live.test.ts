import { describe, expect, test } from "bun:test";

import { probePullRequestAccess } from "../src/lib/observability/repo-pr-probe";

/**
 * Live check of the probe's core assumption (GitHub authorizes before it
 * validates). Skipped unless run against real tokens:
 *
 *   PR_PROBE_LIVE_SLUG=owner/repo \
 *   PR_PROBE_TOKEN_ALLOWED=<token with Pull requests: write> \
 *   PR_PROBE_TOKEN_DENIED=<token without it> \
 *   bun run test tests/repo-pr-probe-live.test.ts
 */
const slug = process.env.PR_PROBE_LIVE_SLUG;
const allowed = process.env.PR_PROBE_TOKEN_ALLOWED;
const denied = process.env.PR_PROBE_TOKEN_DENIED;

describe.skipIf(!slug || !allowed || !denied)("pull-request probe (live GitHub)", () => {
  test("token with Pull requests: write is allowed", async () => {
    expect((await probePullRequestAccess(slug!, allowed!, 10_000, fetch)).status).toBe("allowed");
  });

  test("token without Pull requests: write is denied", async () => {
    expect((await probePullRequestAccess(slug!, denied!, 10_000, fetch)).status).toBe("denied");
  });
});
