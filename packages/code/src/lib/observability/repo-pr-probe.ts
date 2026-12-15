/**
 * Side-effect-free pull-request permission probe for `worker doctor`: may
 * GITHUB_TOKEN open pull requests on a repository?
 *
 * Contents: write (a working push) says nothing about Pull requests: write,
 * and `GET /repos/{slug}` reports the token owner's role, not the token's. The
 * probe POSTs an intentionally invalid body (no `head`/`base`) to the
 * pull-request endpoint. The assumption is that GitHub authorizes before it
 * validates, so a token that may open pull requests gets 422 and nothing is
 * created, while one that may not gets a 403 credential denial.
 *
 * Verification status: an unauthenticated POST was observed to return 401
 * ("Requires authentication") rather than 422, which is consistent with
 * authorization running first, but the per-token 422/403 split has NOT been
 * confirmed against real fine-grained tokens (the unit tests mock fetch).
 * `tests/repo-pr-probe-live.test.ts` checks it when given an allowed and a
 * denied token; run it before relying on the result. Any other status
 * (404, a non-credential 403, 5xx) is `unknown` and never fails the doctor.
 */

import { classifyGitHubAuthError } from "../code-host/github/github-errors";

/** `allowed`: authorization passed. `denied`: credential lacks the permission. `unknown`: anything else. */
export type PrProbeOutcome =
  | { status: "allowed" }
  | { status: "denied"; reason: string }
  | { status: "unknown"; reason: string };

/** Classify the probe's HTTP response. Pure; exported for tests. */
export function classifyPrProbeResponse(status: number, message: string): PrProbeOutcome {
  if (status === 422) return { status: "allowed" };
  if (status === 403 && classifyGitHubAuthError(`GitHub API error (403): ${message}`)) {
    return { status: "denied", reason: message };
  }
  return { status: "unknown", reason: `GitHub API ${status}${message ? `: ${message}` : ""}` };
}

/** Ask GitHub whether `token` may create pull requests on `slug`. Never throws. */
export async function probePullRequestAccess(
  slug: string,
  token: string,
  timeoutMs: number,
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
): Promise<PrProbeOutcome> {
  try {
    const response = await fetchFn(`https://api.github.com/repos/${slug}/pulls`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "devintern-worker-doctor",
      },
      // No head/base: GitHub rejects it with 422 after authorizing, creating nothing.
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : "";
    return classifyPrProbeResponse(response.status, message);
  } catch (error) {
    return { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}
