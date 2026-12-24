import { readdirSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { join, relative } from "node:path";

/** Set to `1` to run the e2e tests against an out-of-date build on purpose. */
const ALLOW_STALE_CLI_ENV = "DEVINTERN_E2E_ALLOW_STALE_CLI";

const BUILT_CLI = "packages/code/dist/index.js";

/**
 * Everything `packages/code/build.ts` bundles or copies into `dist`, relative to
 * the repository root.
 */
const BUILD_INPUTS = [
  "packages/code/src",
  "packages/code/prompts",
  "packages/code/catalog",
  "packages/code/build.ts",
  "packages/code/package.json",
  "packages/agent-harness/src",
  "packages/auth/src",
  "packages/license-check/src",
  "packages/license-policy/src",
  "packages/text-formatter/src",
  "packages/utils/src",
  "packages/task-trackers/src",
  "packages/workspace/src",
  "packages/dashboard-ui/src",
  "packages/dashboard-ui/public",
  "packages/dashboard-ui/index.html",
  "packages/dashboard-ui/vite.config.ts",
  "plugins/devintern/skills",
];

interface SourceFile {
  path: string;
  mtimeMs: number;
}

/** Most recently modified file at or under `path`; dot entries and `node_modules` are skipped. */
function newestFile(path: string, stats: Stats | undefined): SourceFile | undefined {
  if (!stats) return undefined;
  if (!stats.isDirectory()) return { path, mtimeMs: stats.mtimeMs };
  let newest: SourceFile | undefined;
  for (const name of readdirSync(path)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const child = join(path, name);
    const candidate = newestFile(child, statSync(child, { throwIfNoEntry: false }));
    if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) newest = candidate;
  }
  return newest;
}

/**
 * Explain why the built CLI must not be tested, if it predates its sources.
 *
 * @param repoRoot - Monorepo root holding `packages/` and `plugins/`
 * @param env - Environment consulted for the opt-out variable
 * @returns The failure message, or `undefined` when the build is current, is
 *   missing (tests skip on their own), or the check is switched off
 */
export function staleCliMessage(
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (env[ALLOW_STALE_CLI_ENV] === "1") return undefined;
  const built = statSync(join(repoRoot, BUILT_CLI), { throwIfNoEntry: false });
  if (!built) return undefined;

  for (const input of BUILD_INPUTS) {
    const path = join(repoRoot, input);
    const newest = newestFile(path, statSync(path, { throwIfNoEntry: false }));
    if (newest && newest.mtimeMs > built.mtimeMs) {
      return (
        `${BUILT_CLI} is older than ${input} (newest: ${relative(repoRoot, newest.path)}). ` +
        `Rebuild first: bun run --filter @getdevintern/code build ` +
        `(or set ${ALLOW_STALE_CLI_ENV}=1 to test the old build anyway).`
      );
    }
  }
  return undefined;
}
