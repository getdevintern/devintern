/**
 * Point a prepared {@link WorkerFixture} at a loopback GitHub, offline.
 *
 * The repository remote becomes `https://github.com/<slug>.git`, a logging
 * `git` wrapper maps it back onto the local bare repository, and the fetch
 * preload every Bun child inherits via `BUN_OPTIONS` sends
 * `https://api.github.com` to the fake.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installGitlabGitRewrite } from "./gitlab-worker-follow-up";
import type { WorkerFixture } from "./worker";

const PRELOAD = join(import.meta.dir, "github-api-redirect-preload.cjs");

/** Call after `worker.prepare()`; returns the log of `git` argv the worker runs. */
export function wireGitHubWorker(
  worker: WorkerFixture,
  github: { slug: string; token: string; url: string },
): string {
  const url = `https://github.com/${github.slug}.git`;
  const tomlPath = join(worker.workspaceDir, "workspace.toml");
  const toml = readFileSync(tomlPath, "utf8");
  writeFileSync(tomlPath, toml.replace(`remote = "${worker.remote}"`, `remote = "${url}"`));
  const gitLog = installGitlabGitRewrite(worker, Bun.which("git") ?? "git", url);
  Object.assign(worker.env, {
    GITHUB_TOKEN: github.token,
    BUN_OPTIONS: `--preload ${PRELOAD}`,
    E2E_GITHUB_API_URL: github.url,
    NO_PROXY: "127.0.0.1,localhost,::1",
  });
  return gitLog;
}
