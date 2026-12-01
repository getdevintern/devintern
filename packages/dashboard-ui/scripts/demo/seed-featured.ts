/**
 * Demo fixture for the featured run: verification approved an earlier commit
 * than the one that shipped, and self-review reviewed the final head.
 *
 * Kept in its own file so the seed script stays under the repository's
 * line limit and the fabricated SHAs live in one place.
 */

export const FEATURED = "PROJ-1842";

export const FEATURED_DESCRIPTION = `# Rate limit the password reset endpoint

\`POST /v1/auth/password-reset\` can be called without limits, so an attacker can flood a user's inbox or probe which addresses are registered.

**Acceptance criteria**

- Limit to 5 requests per hour per email address and 20 per hour per IP.
- Return \`429\` with a \`Retry-After\` header once a limit is hit.
- Respond identically whether or not the account exists.
- Cover the limits with tests.`;

export const FEATURED_VERIFIED_SHA = "393ffda60123456789abcdef0123456789abcdef";
export const FEATURED_HEAD_SHA = "06f893b611111111111111111111111111111111";

/** Commits added between verification and the pushed head. */
export const FEATURED_COMMITS_AFTER = 1;

/** Summary line of the featured run's self-review stage. */
export const FEATURED_REVIEW_SUMMARY = "1 fix cycle(s), approved";

/**
 * Self-review detail for the featured run: two review rounds. Round 1 asked for
 * a fix and the fix pass reported what it changed; round 2 reviewed the pushed
 * head, approved, and left a low-priority note open.
 */
export function featuredReviewDetail(): Record<string, unknown> {
  const leftOpen = {
    priority: "low",
    category: "documentation",
    file: "src/auth/rate-limit.ts",
    line: "12",
    issue: "The window size constants have no comment explaining the chosen limits.",
  };
  return {
    iterations: 1,
    success: true,
    stopReason: "approved",
    commitSha: FEATURED_HEAD_SHA,
    rounds: [
      {
        iteration: 1,
        commitSha: FEATURED_VERIFIED_SHA,
        approved: false,
        summary: "The limiter works, but unknown accounts take a different code path.",
        blocking: 1,
        total: 2,
        items: [
          {
            priority: "high",
            category: "security",
            file: "src/routes/password-reset.ts",
            line: "41-48",
            issue:
              "Unknown emails return before the limiter runs, so response timing reveals which addresses are registered.",
          },
          {
            priority: "low",
            category: "testing",
            file: "tests/password-reset.test.ts",
            issue: "The 429 test does not assert the Retry-After value.",
          },
        ],
        fixed: 1,
        fixSummary:
          "Moved the limiter ahead of the account lookup so known and unknown emails share one code path, and added a test that both get identical responses.",
      },
      {
        iteration: 2,
        commitSha: FEATURED_HEAD_SHA,
        approved: true,
        summary: "Approved; one documentation note.",
        blocking: 0,
        total: 1,
        items: [leftOpen],
      },
    ],
    finalFeedback: { summary: "Approved; one documentation note.", items: [leftOpen] },
    unresolved: [],
  };
}

/** Insert the delivery stage for the featured run. */
export function featuredDelivery(
  stage: (
    name: string,
    status: string,
    summary: string,
    at: number,
    detail?: unknown,
  ) => void,
  at: number,
): void {
  stage("delivery", "succeeded", `Pushed ${FEATURED_HEAD_SHA.slice(0, 8)}`, at, {
    commitSha: FEATURED_HEAD_SHA,
    commitsAfterVerify: FEATURED_COMMITS_AFTER,
  });
}
