/**
 * Environment that points a built-CLI process at
 * `providers/fake-github-issues.ts`: the fetch preload for
 * `https://api.github.com`, inherited by every Bun child.
 */
import { join } from "node:path";

const PRELOAD = join(import.meta.dir, "github-api-redirect-preload.cjs");

/**
 * The relay is pinned to a closed loopback port, so no hosted "Sign in with
 * GitHub" can stand in for the token under test.
 */
export function githubFakeEnvironment(fakeUrl: string): Record<string, string> {
  return {
    BUN_OPTIONS: `--preload ${PRELOAD}`,
    E2E_GITHUB_API_URL: fakeUrl,
    WORKER_RELAY_URL: "http://127.0.0.1:1",
  };
}
