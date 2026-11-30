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

/** Self-review detail fields: the final reviewed commit and every round's SHA. */
export function featuredReviewDetail(): {
  commitSha: string;
  rounds: Array<{ iteration: number; commitSha: string }>;
} {
  return {
    commitSha: FEATURED_HEAD_SHA,
    rounds: [
      { iteration: 1, commitSha: FEATURED_VERIFIED_SHA },
      { iteration: 2, commitSha: FEATURED_HEAD_SHA },
    ],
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
