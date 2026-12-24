/**
 * Tracker-agnostic plumbing for worker PR-path tests through an offline GitLab
 * forge: a polled tracker ticket opens a real MR on a loopback
 * {@link FakeGitlabForge}, the worker records the PR-created actioned marker,
 * and later ticks skip the ticket until it is edited.
 *
 * The tracker side (fake, statuses, edits) stays in each test; this module
 * owns the forge wiring, the worker state reads, the poll-tick waiter, the
 * credential residue scan, and the cleanup pattern.
 */

import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  FAKE_GITLAB_PROJECT_PATH,
  FakeGitlabForge,
  installForgeGitRewrite,
} from "./fake-gitlab-forge";
import type { ForgePushHold } from "./fake-gitlab-forge";
import { checkedCommand } from "./process";
import type { WorkerActionedTask, WorkerFixture } from "./worker";

/** Replace every secret, raw and URL-encoded, with `[redacted]`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    redacted = redacted.replaceAll(secret, "[redacted]");
    redacted = redacted.replaceAll(encodeURIComponent(secret), "[redacted]");
  }
  return redacted;
}

/** Non-overlapping occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Inputs for {@link startForgeRemote}. */
export interface ForgeRemoteOptions {
  /** Absolute `git` binary (the wrapper must not record argv of itself). */
  gitBin: string;
  /** MR source branch the forge serves, normally `feature/<key lowercased>`. */
  sourceBranch: string;
  /** Per-test forge token, sent as `PRIVATE-TOKEN`. */
  token: string;
  /** Project labels the forge serves; defaults to none. */
  labels?: string[];
  /**
   * Instance URL the worker sees for the forge (remote URL and
   * `GITLAB_CODE_HOST_URL`), for example a front composing it with a tracker
   * fake. Defaults to the forge's own base URL.
   */
  instanceUrl?: (forge: FakeGitlabForge) => string;
  /**
   * Set `GITLAB_CODE_HOST_TOKEN` to `token` (default true). False leaves it
   * unset, so the code host must reuse (or refuse) the tracker token.
   */
  codeHostToken?: boolean;
  /** Hold each worker `git push` after it landed; see {@link ForgePushHold}. */
  holdPush?: ForgePushHold;
}

/**
 * Start a {@link FakeGitlabForge} with MR creation over the fixture's bare
 * remote and point the worker at it.
 *
 * Call after `worker.prepare()` and before `worker.start()`. Sets the GitLab
 * code-host env on `worker.env`, installs the git `insteadOf` rewrite of the
 * forge URL onto the bare repository, replaces the repo `remote` in
 * workspace.toml with the forge URL, and proves `git ls-remote` reaches the
 * bare repository through the rewrite. The caller owns `forge.stop()`.
 */
export async function startForgeRemote(
  worker: WorkerFixture,
  options: ForgeRemoteOptions,
): Promise<FakeGitlabForge> {
  const forge = new FakeGitlabForge({
    gitDir: worker.remote,
    gitBin: options.gitBin,
    sourceBranch: options.sourceBranch,
    targetBranch: worker.baseBranch,
    token: options.token,
    mergeRequestCreation: { labels: options.labels ?? [] },
  });
  try {
    const instanceUrl = options.instanceUrl?.(forge) ?? forge.baseUrl;
    const remoteUrl = `${instanceUrl}/${FAKE_GITLAB_PROJECT_PATH}.git`;
    Object.assign(worker.env, {
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
      GITLAB_CODE_HOST_URL: instanceUrl,
    });
    if (options.codeHostToken === false) delete worker.env.GITLAB_CODE_HOST_TOKEN;
    else worker.env.GITLAB_CODE_HOST_TOKEN = options.token;
    installForgeGitRewrite(worker, options.gitBin, remoteUrl, options.holdPush);
    const tomlPath = join(worker.workspaceDir, "workspace.toml");
    const remoteLine = `remote = "${worker.remote}"`;
    const toml = readFileSync(tomlPath, "utf8");
    if (!toml.includes(remoteLine)) throw new Error("workspace remote line was not found");
    writeFileSync(tomlPath, toml.replace(remoteLine, `remote = "${remoteUrl}"`));
    const heads = await checkedCommand(
      ["git", "ls-remote", "--heads", remoteUrl],
      worker.root,
      worker.env,
    );
    if (!heads.includes(`refs/heads/${worker.baseBranch}`)) {
      throw new Error(`git insteadOf did not reach the bare remote:\n${heads}`);
    }
    return forge;
  } catch (error) {
    forge.stop();
    throw error;
  }
}

/** `POST merge_requests` calls the forge saw (created or answered 409). */
export function mergeRequestPosts(forge: FakeGitlabForge): number {
  return forge
    .mutations()
    .filter((request) => request.method === "POST" && request.path.endsWith("/merge_requests"))
    .length;
}

/** One `agent_prs` row the worker registered for review polling. */
export interface AgentPrRow {
  provider: string;
  web_url: string;
  branch: string;
}

/** `agent_prs` rows in the worker state DB, oldest first; empty before the table exists. */
export function agentPrs(dbPath: string): AgentPrRow[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return db
      .query("SELECT provider, web_url, branch FROM agent_prs ORDER BY rowid")
      .all() as AgentPrRow[];
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * The local actioned marker (`actioned_tasks`) for one ticket, or a thrown
 * error naming the source and key when none was recorded.
 *
 * The PR-created marker after a successful post-PR transition has
 * `transitioned = 1` and `transition_status` set to the PR status; after a
 * failed transition (and for the no-PR marker) `transitioned` is 0. The two
 * `transitioned = 0` cases differ only in the worker log line
 * (`Recorded <key> as actioned` versus `... as actioned (no PR)`).
 */
export function actionedMarker(
  worker: WorkerFixture,
  source: string,
  taskKey: string,
): WorkerActionedTask {
  const marker = worker.actionedTask(source, taskKey);
  if (!marker) throw new Error(`No actioned marker for ${source}/${taskKey} in ${worker.dbPath}`);
  return marker;
}

/**
 * Wait until `ticks` more poll ticks happened, counting the tracker requests
 * `isTick` selects (for example the user's task query, not detector deltas).
 *
 * @param requests - Live view of the tracker fake's recorded requests
 */
export async function waitForPollTicks<T>(
  worker: WorkerFixture,
  requests: () => readonly T[],
  isTick: (request: T) => boolean,
  ticks: number,
  timeoutMs = 30_000,
): Promise<void> {
  const target = requests().filter(isTick).length + ticks;
  await worker.waitFor(
    `${ticks} more poll tick(s)`,
    () => (requests().filter(isTick).length >= target ? true : undefined),
    timeoutMs,
  );
}

/** Recursively list files under `dir`, skipping git object stores and node_modules. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry.endsWith(".git") || entry === "node_modules") continue;
    const path = join(dir, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (stats.isDirectory()) files.push(...listFiles(path));
    else if (stats.isFile()) files.push(path);
  }
  return files;
}

/**
 * Where any secret, raw or URL-encoded, appears: `worker output`,
 * `posted body #<n>` (bodies sent to the fakes), or a fixture-relative file
 * path. Empty means no residue; the secrets themselves are never returned.
 */
export function tokenResidue(
  worker: WorkerFixture,
  secrets: readonly string[],
  posted: readonly string[],
): string[] {
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  const leaks = (text: string) => forms.some((form) => text.includes(form));
  const found: string[] = [];
  if (leaks(worker.logs)) found.push("worker output");
  posted.forEach((body, index) => {
    if (leaks(body)) found.push(`posted body #${index}`);
  });
  for (const path of listFiles(worker.root)) {
    if (leaks(readFileSync(path).toString("latin1"))) found.push(relative(worker.root, path));
  }
  return found;
}

/**
 * Run every cleanup step even after a failure, then return the error to
 * rethrow: the original `failure` when there was one (residue is logged), or
 * a redacted residue error when only cleanup failed.
 */
export async function releaseAll(
  steps: ReadonlyArray<readonly [label: string, step: () => Promise<void> | void]>,
  failure: unknown,
  secrets: readonly string[],
): Promise<unknown> {
  const residue: string[] = [];
  for (const [label, step] of steps) {
    try {
      await step();
    } catch (error) {
      residue.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (residue.length === 0) return failure;
  const residueError = new Error(
    redactSecrets(`Cleanup left residue:\n${residue.join("\n")}`, secrets),
  );
  if (failure) {
    console.error(residueError.message);
    return failure;
  }
  return residueError;
}
