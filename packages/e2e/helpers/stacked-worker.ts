/**
 * Shared setup for the GitHub dependency tests: a worker on the multi-PR fake
 * `providers/fake-github-stacked-pulls.ts`, `worker add` with a distinct file
 * per task (`E2ESTACKFILE<TOKEN>`), and Git handles on the bare remote.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeGitHubStackedPulls } from "../providers/fake-github-stacked-pulls";
import { afterEachCleanup } from "./cleanup-hooks";
import { GitHubOfflineWorker } from "./github-offline-worker";
import { cliQueue, singleJson, waitForSettledRun } from "./worker-cli-state";
import type { CliQueuedItem } from "./worker-cli-state";

export type Cleanups = Array<{ label: string; run: () => Promise<void> | void }>;

/** Register this test file's cleanup list; call once at module level. */
export function registerCleanups(): Cleanups {
  const cleanups: Cleanups = [];
  afterEachCleanup(async () => {
    const residue: string[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup.run();
      } catch (error) {
        residue.push(`${cleanup.label}: ${(error as Error).message}`);
      }
    }
    if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
  });
  return cleanups;
}

export interface AddJson {
  taskKey: string;
  dependsOn?: string[];
  dependencyMode?: string;
}

/** A worker (not yet started) on the stacked fake, with its diagnostics. */
export async function startStackedWorker(cleanups: Cleanups) {
  const fixture = new GitHubOfflineWorker({
    createFake: (bare, base) => new FakeGitHubStackedPulls(bare, base),
    env: { WORKER_STACKED_PRS_INTERVAL_SECONDS: "5" },
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker } = fixture;
  const github = fixture.github as FakeGitHubStackedPulls;
  const detail = () => fixture.detail();
  return { fixture, worker, github, detail, cleanups };
}

export type Started = Awaited<ReturnType<typeof startStackedWorker>>;

/** `worker add --json` for one task; `body` defaults to adding the token's own file. */
export async function addStackTask(
  { worker }: Started,
  token: string,
  extra: string[] = [],
  body = `Add a file for ${token.toLowerCase()}. E2ESTACKFILE${token}`,
): Promise<AddJson & { json: string }> {
  const result = await worker.runAdd([
    "--title",
    `Stack ${token.toLowerCase()}`,
    "--body",
    body,
    ...extra,
    "--json",
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  return { ...singleJson<AddJson>(result), json: result.stdout };
}

export async function queuedItem(
  worker: Started["worker"],
  key: string,
): Promise<CliQueuedItem | undefined> {
  return (await cliQueue(worker)).items.find((item) => item.taskKey === key);
}

/** Wait for a task's run to succeed and for its PR to exist on the fake. */
export async function waitForPr(started: Started, key: string) {
  const { worker, github, detail } = started;
  const [run] = await waitForSettledRun(worker, key, 1, 120_000);
  expect(run!.status, detail()).toBe("succeeded");
  return await worker.waitFor(`PR for ${key}`, () => github.prForHead(`feature/${key}`), 30_000);
}

/** A scratch clone of the bare remote on `branch`; `git` throws on failure. */
export function cloneRemote({ worker, cleanups }: Started, branch: string) {
  const dir = mkdtempSync(join(tmpdir(), "devintern-e2e-stack-push-"));
  cleanups.push({
    label: `push clone ${dir}`,
    run: () => rmSync(dir, { recursive: true, force: true }),
  });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=E2E Reviewer", "-c", "user.email=reviewer@example.com", ...args],
      { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } },
    );
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.toString().trim();
  };
  git("clone", "--quiet", "--branch", branch, worker.remote, ".");
  return { dir, git };
}

/** Push one more commit onto `branch` of the bare remote, the way a reviewer's fix would. */
export function pushCommit(started: Started, branch: string, file: string): string {
  const { git } = cloneRemote(started, branch);
  git("commit", "--allow-empty", "-m", `review fix in ${file}`);
  git("push", "--quiet", "origin", branch);
  return git("rev-parse", "HEAD");
}

/** Commit subjects on `branch` that are not on `base`, in the bare remote. */
export function ownCommits({ worker }: Started, branch: string, base: string): string[] {
  const result = Bun.spawnSync([
    "git",
    `--git-dir=${worker.remote}`,
    "log",
    "--format=%s",
    `refs/heads/${base}..refs/heads/${branch}`,
  ]);
  return result.stdout.toString().split("\n").filter(Boolean);
}

/** Whether `ancestor` is contained in `branch` of the bare remote; throws on a Git error. */
export function remoteContains({ worker }: Started, branch: string, ancestor: string): boolean {
  const result = Bun.spawnSync([
    "git",
    `--git-dir=${worker.remote}`,
    "merge-base",
    "--is-ancestor",
    ancestor,
    `refs/heads/${branch}`,
  ]);
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(result.stderr.toString());
  return result.exitCode === 0;
}
