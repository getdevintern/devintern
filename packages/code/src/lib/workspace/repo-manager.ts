/**
 * Worker-managed repositories: bare clones + per-task worktrees.
 *
 * Fleet mode never runs the pipeline in a user checkout. Each configured
 * repo gets one bare clone under `<workspace>/repos/<name>.git`, and every
 * task run gets a disposable worktree under `<workspace>/worktrees/<name>/`.
 * The pipeline's tree-mutating steps (`createFeatureBranch` does
 * `git reset --hard` + `git clean -fd`) are safe there because the tree is
 * throwaway: removed after a successful run, kept for debugging on failure,
 * and swept by TTL on worker start. Git hooks are isolated as soon as each
 * worktree is created so later package installs cannot clobber the shared
 * `.git/hooks`. Task dependencies are installed by the task subprocess only
 * after it has checked out its final feature branch.
 *
 * Bare-clone gotcha: `git clone --bare` records `remote.origin.url` but NOT
 * a fetch refspec, so `git fetch origin` would never update
 * `refs/remotes/origin/*`. `ensureBareClone` writes the standard refspec and
 * points `origin/HEAD` (used by `Utils.getMainBranchName`) so worktrees and
 * default-branch resolution behave like a normal clone.
 */

import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "fs";
import { basename, dirname, join } from "path";
import { createHash, randomUUID } from "crypto";

import { Utils } from "../utils";
import { withRepoGitLock } from "../utils/repo-git-lock";
import { hasUncommittedWork } from "../utils/git-stage";
import { removeAbandonedConfigLock } from "../utils/config-lock-placeholder";
import { executeGitCommandWithConfigLockRetry } from "../utils/git-exec";
import { disableAutoWorktreePrune } from "../utils/worktree-setup";
import {
  clearWorktreeKept,
  isPersistentBaseCheckout,
  releaseSavedDeferredKeep,
  worktreeKeepReason,
} from "../utils/worktree-keep";
import { canTakeOverDeferredWorktree, isWorktreeInUse } from "./deferred-worktree";
import type { RepoConfig } from "./config";
import { reposDir, resolveWorkspaceDir, worktreesDir } from "./paths";
import { buildRepoCredentialEnv } from "./env";
import { pickGitCredentialEnv } from "../utils/git-credentials";
import { migrateCommittedTrackerSettings } from "./migrate-checkout";

type Env = Record<string, string | undefined>;

/** Variables besides the git tokens that decide whether a stored GitHub connection is selected. */
const GITHUB_SELECTION_ENV_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
  "DEVINTERN_GITHUB_OAUTH",
];

function pickGitHubSelectionEnv(env: Env): Record<string, string> {
  const picked: Record<string, string> = pickGitCredentialEnv(env);
  for (const key of GITHUB_SELECTION_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

/**
 * Environment for git calls made from this process on behalf of one run:
 * `baseEnv` with the credential selection of the run's own environment, so the
 * clone and fetch authenticate like the run itself (a token that only the
 * routing team's `env_file` has, a team's App or stored sign-in). Undefined
 * without a run.
 */
export function runGitEnv(
  baseEnv: Env,
  runEnv: Env | undefined,
): Record<string, string> | undefined {
  if (!runEnv) return undefined;
  const picked = pickGitHubSelectionEnv(runEnv);
  for (const key of ["DEVINTERN_WORKSPACE_TEAM", "DEVINTERN_GITHUB_CREDENTIAL_TEAM"]) {
    const value = runEnv[key];
    if (value !== undefined) picked[key] = value;
  }
  return { ...baseEnv, ...picked } as Record<string, string>;
}

/** Name of the persistent per-repo worktree used for review/mention runs. */
export const BASE_WORKTREE_NAME = "base";

/**
 * Name of the persistent per-repo checkout PR jobs start from. Separate from
 * the base checkout, which an automation may hold on its own branch.
 */
export const PR_JOB_WORKTREE_NAME = "pr-jobs";

/** Fetch attempts when another process's fetch holds a ref lock. */
const FETCH_LOCK_ATTEMPTS = 3;
const FETCH_LOCK_RETRY_MS = 500;

/** Git's lock-contention failures (another fetch is updating the same refs). */
function isRefLockError(message: string | undefined): boolean {
  return /cannot lock ref|unable to (create|lock)|\.lock'?: File exists/i.test(message ?? "");
}

/** Longest task prefix kept as is; leaves room for `-<ms>-<uuid>` and `-kept-<ms>-<uuid>` under 255 bytes. */
const MAX_TASK_PREFIX_CHARS = 100;

/** Directory-name prefix of a task's worktrees (`<safe-key>-<ms>-<uuid>`). */
export function taskWorktreePrefix(taskKey: string): string {
  const safe = taskKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (safe.length <= MAX_TASK_PREFIX_CHARS) return safe;
  // Keep the tail (a path-shaped key ends in its file name) plus a hash of the
  // full key, so long keys sharing a prefix stay distinct and the name stays short.
  const hash = createHash("sha256").update(taskKey).digest("hex").slice(0, 10);
  const tail = safe.slice(-(MAX_TASK_PREFIX_CHARS - hash.length - 1)).replace(/^[-.]+/, "");
  return `${tail}-${hash}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class RepoManager {
  private workspaceDir: string;
  private readonly adminTails = new Map<string, Promise<void>>();
  /**
   * Per-repo code-host credentials (`env_file` / `[repos.env]` overrides of
   * GITHUB_TOKEN and friends) for this process's own clone and fetch, so they
   * authenticate like the repo's task subprocesses and `worker doctor` do.
   */
  private readonly gitEnvs = new Map<string, NodeJS.ProcessEnv>();

  constructor(workspaceDir: string = resolveWorkspaceDir()) {
    this.workspaceDir = workspaceDir;
  }

  private rememberGitEnv(repo: RepoConfig): void {
    try {
      const env = pickGitHubSelectionEnv(buildRepoCredentialEnv(repo, this.workspaceDir));
      // Without a repo token, name the repo so its OAuth connection is found.
      const context = {
        DEVINTERN_WORKSPACE_DIR: this.workspaceDir,
        DEVINTERN_WORKSPACE_REPO: repo.name,
      };
      this.gitEnvs.set(repo.name, { ...env, ...context });
    } catch {
      // An unreadable env file leaves git on the process environment.
    }
  }

  private gitEnvOption(repoName: string, runEnv?: Env): { env: NodeJS.ProcessEnv } {
    const remembered = this.gitEnvs.get(repoName);
    const env = runGitEnv(remembered ?? {}, runEnv) ?? remembered;
    // Always named, so git commands recognize this workspace's shared clones.
    return { env: { ...env, DEVINTERN_WORKSPACE_DIR: this.workspaceDir } };
  }

  /** Absolute path of a repo's bare clone. */
  bareClonePath(repoName: string): string {
    return join(reposDir(this.workspaceDir), `${repoName}.git`);
  }

  /** Directory holding a repo's worktrees. */
  repoWorktreesDir(repoName: string): string {
    return join(worktreesDir(this.workspaceDir), repoName);
  }

  /** Absolute path of a repo's persistent base worktree. */
  baseWorktreePath(repoName: string): string {
    return join(this.repoWorktreesDir(repoName), BASE_WORKTREE_NAME);
  }

  /** Absolute path of a repo's persistent PR-job checkout. */
  prJobWorktreePath(repoName: string): string {
    return join(this.repoWorktreesDir(repoName), PR_JOB_WORKTREE_NAME);
  }

  /**
   * Ensure the bare clone for a repo exists and is fetch-ready.
   *
   * Clones on first use, then fixes the missing fetch refspec and resolves
   * `origin/HEAD`. Idempotent; cheap when the clone already exists.
   *
   * @param options.runEnv - Environment of the run this clone is for; its code-host
   *   credentials (for example a team's token or App) are what git uses
   * @throws When cloning or configuring the repository fails.
   */
  async ensureBareClone(repo: RepoConfig, options: { runEnv?: Env } = {}): Promise<string> {
    this.rememberGitEnv(repo);
    return this.withAdminLock(repo.name, () => this.ensureBareCloneUnlocked(repo, options.runEnv));
  }

  private async ensureBareCloneUnlocked(repo: RepoConfig, runEnv?: Env): Promise<string> {
    const clonePath = this.bareClonePath(repo.name);
    if (existsSync(clonePath)) {
      // Before any config write below; two of them stop the task when they fail.
      removeAbandonedConfigLock(clonePath);
      const currentRemote = await Utils.executeGitCommand(["remote", "get-url", "origin"], {
        cwd: clonePath,
      });
      if (!currentRemote.success) {
        throw new Error(
          `Failed to read origin for repo "${repo.name}": ${currentRemote.error || currentRemote.output}`,
        );
      }
      if (currentRemote.output.trim() !== repo.remote) {
        const updateRemote = await executeGitCommandWithConfigLockRetry(
          ["remote", "set-url", "origin", repo.remote],
          { cwd: clonePath },
        );
        if (!updateRemote.success) {
          throw new Error(
            `Failed to update origin for repo "${repo.name}": ${updateRemote.error || updateRemote.output}`,
          );
        }
        console.log(`🔄 [config] updated origin for repo ${repo.name}`);
      }
      const worktreeConfig = await Utils.enableWorktreeConfig(clonePath);
      if (!worktreeConfig.success) {
        throw new Error(
          `Failed to configure worktrees for repo "${repo.name}": ${worktreeConfig.error}`,
        );
      }
      await disableAutoWorktreePrune(clonePath);
      return clonePath;
    }

    const parent = reposDir(this.workspaceDir);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true });
    }

    const clone = await Utils.executeGitCommand(["clone", "--bare", repo.remote, clonePath], {
      cwd: parent,
      ...this.gitEnvOption(repo.name, runEnv),
    });
    if (!clone.success) {
      throw new Error(`Failed to clone ${repo.remote} for repo "${repo.name}": ${clone.error}`);
    }

    const refspec = await Utils.executeGitCommand(
      ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      { cwd: clonePath },
    );
    if (!refspec.success) {
      throw new Error(`Failed to set fetch refspec for repo "${repo.name}": ${refspec.error}`);
    }

    const worktreeConfig = await Utils.enableWorktreeConfig(clonePath);
    if (!worktreeConfig.success) {
      throw new Error(
        `Failed to configure worktrees for repo "${repo.name}": ${worktreeConfig.error}`,
      );
    }

    // Before the first fetch, which already starts automatic maintenance.
    await disableAutoWorktreePrune(clonePath);
    await this.fetchUnlocked(repo.name, { runEnv });

    // origin/HEAD backs Utils.getMainBranchName; ignore failure (repos with
    // an explicit default_branch never consult it).
    await Utils.executeGitCommand(["remote", "set-head", "origin", "-a"], {
      cwd: clonePath,
      ...this.gitEnvOption(repo.name, runEnv),
    });

    return clonePath;
  }

  /**
   * Update `refs/remotes/origin/*` from the remote.
   *
   * Queued behind this process's other admin operations on the repo, but
   * never under the cross-process git metadata lock: a fetch is network-bound
   * and can take minutes, and PR job subprocesses must not time out waiting
   * on it. Git locks each ref it updates itself; a fetch that loses a ref
   * lock to a concurrent fetch in another process is retried.
   *
   * @param repoName - Configured repository name
   * @param options.timeoutMs - Bound the network operation (startup probes
   *   that must not block on an unreachable remote, and PR jobs)
   * @param options.runEnv - As for {@link ensureBareClone}
   * @throws When the fetch fails (network, auth, missing clone, timeout).
   */
  async fetch(repoName: string, options?: { timeoutMs?: number; runEnv?: Env }): Promise<void> {
    await this.withAdminLock(repoName, () => this.fetchUnlocked(repoName, options), {
      crossProcess: false,
    });
  }

  private async fetchUnlocked(
    repoName: string,
    options?: { timeoutMs?: number; runEnv?: Env },
  ): Promise<void> {
    const gitOptions = {
      cwd: this.bareClonePath(repoName),
      ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...this.gitEnvOption(repoName, options?.runEnv),
    };
    for (let attempt = 1; ; attempt++) {
      const result = await Utils.executeGitCommand(["fetch", "--prune", "origin"], gitOptions);
      if (result.success) return;
      const message = result.error || result.output;
      if (attempt >= FETCH_LOCK_ATTEMPTS || !isRefLockError(message)) {
        throw new Error(`Failed to fetch repo "${repoName}": ${result.error}`);
      }
      await Bun.sleep(FETCH_LOCK_RETRY_MS * attempt);
    }
  }

  /**
   * Resolve the branch task worktrees start from.
   *
   * Config wins; otherwise `origin/HEAD` (set during `ensureBareClone`).
   */
  async resolveDefaultBranch(repo: RepoConfig): Promise<string> {
    if (repo.defaultBranch) {
      return repo.defaultBranch;
    }
    return Utils.getMainBranchName({ cwd: this.bareClonePath(repo.name) });
  }

  /**
   * Ensure the persistent base worktree (default branch) exists and is current.
   *
   * Review and mention runs need a normal checkout to operate from; task
   * runs use disposable worktrees instead. Hooks are isolated on first
   * creation; task subprocesses install dependencies after preparing their
   * final branch, including every reuse by an automation.
   *
   * A reused checkout is reset to the fetched default branch. A previous
   * automation can leave it on its own feature branch at an old commit;
   * without the reset the next automation would start from that stale head
   * instead of the default branch.
   *
   * A checkout marked as holding uncommitted work (a deferred or failed run
   * that could not commit) is never reset: it is moved aside, still on its
   * branch and still marked, and a fresh base checkout takes its place. The
   * run that resumes the branch takes the work back from there. A checkout git
   * refuses to move (initialized submodules, a locked worktree) stays where it
   * is, untouched, and the next free sibling (`base-alt`, `base-alt-2`, ...)
   * serves as the base checkout until someone removes it.
   *
   * @returns Absolute path of the checkout to use
   */
  async ensureBaseWorktree(repo: RepoConfig): Promise<string> {
    return this.withAdminLock(repo.name, async () => {
      const branch = await this.resolveDefaultBranch(repo);
      for (let index = 0; ; index++) {
        const path = this.baseWorktreeCandidate(repo.name, index);
        if (!existsSync(path)) {
          await this.addWorktreeUnlocked(repo.name, path, `origin/${branch}`);
          return path;
        }
        const kept = await this.setAsideKeptWorktreeUnlocked(repo.name, path);
        if (kept === "stuck") continue;
        if (kept === "moved") {
          await this.addWorktreeUnlocked(repo.name, path, `origin/${branch}`);
        } else {
          await this.syncBaseWorktreeUnlocked(path, branch);
        }
        return path;
      }
    });
  }

  private baseWorktreeCandidate(repoName: string, index: number): string {
    const base = this.baseWorktreePath(repoName);
    if (index === 0) return base;
    return index === 1 ? `${base}-alt` : `${base}-alt-${index}`;
  }

  /**
   * Move a marked worktree with uncommitted work out of `path`. A marker on a
   * clean worktree is dropped instead: its commits live on their branch.
   *
   * @returns `free` when `path` can be synced in place, `moved` when the
   *   worktree was moved away, `stuck` when it holds work and git refused the move
   */
  private async setAsideKeptWorktreeUnlocked(
    repoName: string,
    path: string,
  ): Promise<"free" | "moved" | "stuck"> {
    const reason = await worktreeKeepReason(path);
    if (!reason) return "free";
    const work = hasUncommittedWork(path);
    if (work.success && !work.dirty) {
      await clearWorktreeKept(path, "");
      return "free";
    }
    const aside = join(
      this.repoWorktreesDir(repoName),
      `${BASE_WORKTREE_NAME}-kept-${Date.now()}-${randomUUID()}`,
    );
    const moved = await Utils.executeGitCommand(["worktree", "move", path, aside], {
      cwd: this.bareClonePath(repoName),
    });
    if (!moved.success) {
      console.warn(
        `⚠️  [fleet] base worktree at ${path} holds unsaved work (${reason}) and could not be moved aside (${moved.error}); leaving it in place and using another checkout. Remove it by hand once the work is saved.`,
      );
      return "stuck";
    }
    console.warn(`⚠️  [fleet] base worktree holds unsaved work (${reason}); moved it to ${aside}`);
    return "moved";
  }

  /**
   * Ensure the persistent PR-job checkout exists, detached at the fetched
   * default branch.
   *
   * PR jobs (reviews, CI fixes, base syncs) run their CLI subprocess from
   * here, so it must be the default branch, not whatever an automation left
   * in the base checkout. The agents themselves work in branch-scoped
   * PR worktrees. Several PR jobs share this checkout, so it is only moved
   * when it lags `origin/<branch>`, and a failed move (another job's git
   * command holding its index) keeps the previous default-branch commit
   * instead of failing the job.
   */
  async ensurePrJobWorktree(repo: RepoConfig): Promise<string> {
    return this.withAdminLock(repo.name, async () => {
      const path = this.prJobWorktreePath(repo.name);
      const branch = await this.resolveDefaultBranch(repo);
      if (!existsSync(path)) {
        await this.addWorktreeUnlocked(repo.name, path, `origin/${branch}`);
        return path;
      }
      const [head, target] = await Promise.all([
        Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: path }),
        Utils.executeGitCommand(["rev-parse", `origin/${branch}`], { cwd: path }),
      ]);
      if (head.success && target.success && head.output.trim() === target.output.trim()) {
        return path;
      }
      try {
        await this.syncBaseWorktreeUnlocked(path, branch);
      } catch (error) {
        console.warn(`⚠️  [fleet] ${(error as Error).message}; using the checkout as is`);
      }
      return path;
    });
  }

  /**
   * Detach a reused base worktree at `origin/<branch>`, discarding tracked
   * changes left by an interrupted run without moving the branch the previous
   * run created. Untracked files are kept (they include installed
   * dependencies); `--force` replaces any that would block the checkout.
   */
  private async syncBaseWorktreeUnlocked(path: string, branch: string): Promise<void> {
    const result = await Utils.executeGitCommand(
      ["checkout", "--force", "--detach", `origin/${branch}`],
      { cwd: path },
    );
    if (!result.success) {
      throw new Error(
        `Failed to sync base worktree at ${path} to origin/${branch}: ${result.error}`,
      );
    }
  }

  /**
   * Create a disposable, detached worktree for one task run.
   *
   * Git hooks are isolated before the worktree is returned. The task
   * subprocess installs dependencies after preparing its final branch, when
   * the workspace's layered environment is active.
   *
   * @param repo - Workspace repo the task routed to
   * @param taskKey - Task key; used in the directory name for debuggability
   * @param options.reusePath - Path of an earlier worktree of this task to
   *   create this one at, when it is gone or holds nothing unsaved. Agent CLIs
   *   scope their sessions to a directory, so resuming one needs the same path.
   * @param options.takeOverBranch - Branch of the deferred run that ran in
   *   `reusePath`. When that worktree still holds the run's uncommitted work on
   *   this branch, it is handed over as it is instead of being recreated.
   * @returns Absolute worktree path: `reusePath` when it could be taken, else unique per call.
   */
  async createTaskWorktree(
    repo: RepoConfig,
    taskKey: string,
    options: { reusePath?: string; takeOverBranch?: string } = {},
  ): Promise<string> {
    return this.withAdminLock(repo.name, async () => {
      if (options.reusePath && options.takeOverBranch) {
        const kept = this.taskWorktreePathOf(repo.name, taskKey, options.reusePath);
        const takeOver = {
          workspaceDir: this.workspaceDir,
          taskPrefix: taskWorktreePrefix(taskKey),
          branch: options.takeOverBranch,
        };
        if (kept && (await canTakeOverDeferredWorktree(kept, takeOver))) return kept;
      }
      const branch = await this.resolveDefaultBranch(repo);
      const reused = options.reusePath
        ? await this.reuseTaskWorktreePathUnlocked(repo.name, taskKey, options.reusePath)
        : undefined;
      if (reused) {
        try {
          await this.addWorktreeUnlocked(repo.name, reused, `origin/${branch}`);
          return reused;
        } catch (error) {
          console.warn(
            `⚠️  [fleet] could not recreate the worktree at ${reused}; using a new path (${(error as Error).message})`,
          );
        }
      }
      const path = join(
        this.repoWorktreesDir(repo.name),
        `${taskWorktreePrefix(taskKey)}-${Date.now()}-${randomUUID()}`,
      );
      await this.addWorktreeUnlocked(repo.name, path, `origin/${branch}`);
      return path;
    });
  }

  /**
   * Free `requested` for a new worktree of `taskKey`.
   *
   * @returns The free path, or undefined when it is not a worktree path of this
   *   task or what is there must stay (unsaved work, a detached HEAD)
   */
  private async reuseTaskWorktreePathUnlocked(
    repoName: string,
    taskKey: string,
    requested: string,
  ): Promise<string | undefined> {
    const path = this.taskWorktreePathOf(repoName, taskKey, requested);
    if (!path || !existsSync(path)) return path;
    if (isWorktreeInUse(path, this.workspaceDir)) return;
    await releaseSavedDeferredKeep(path);
    if (await worktreeKeepReason(path)) return;
    const work = hasUncommittedWork(path);
    if (!work.success || work.dirty) return;
    // Commits on a branch outlive the worktree; a detached HEAD's may not.
    const head = await Utils.executeGitCommand(["symbolic-ref", "--quiet", "HEAD"], { cwd: path });
    if (!head.success) return;
    const removed = await Utils.executeGitCommand(["worktree", "remove", "--force", path], {
      cwd: this.bareClonePath(repoName),
    });
    return removed.success ? path : undefined;
  }

  /** `requested` as a path in the repo's worktrees directory, when it is named for `taskKey`. */
  private taskWorktreePathOf(
    repoName: string,
    taskKey: string,
    requested: string,
  ): string | undefined {
    const parent = this.repoWorktreesDir(repoName);
    const name = basename(requested);
    if (!name.startsWith(`${taskWorktreePrefix(taskKey)}-`) || !existsSync(parent)) return;
    // A recorded path can outlive its workspace directory (moved or restored elsewhere).
    if (!existsSync(dirname(requested))) return;
    if (realpathSync(dirname(requested)) !== realpathSync(parent)) return;
    return join(parent, name);
  }

  /**
   * Remove a task worktree (after a successful run).
   *
   * Failed runs keep their worktree for debugging; the TTL sweep collects
   * them later.
   */
  async removeTaskWorktree(repoName: string, worktreePath: string): Promise<void> {
    await this.withAdminLock(repoName, () =>
      this.removeTaskWorktreeUnlocked(repoName, worktreePath),
    );
  }

  private async removeTaskWorktreeUnlocked(repoName: string, worktreePath: string): Promise<void> {
    const cwd = this.bareClonePath(repoName);
    await Utils.executeGitCommand(["worktree", "remove", "--force", worktreePath], { cwd });
    await Utils.executeGitCommand(["worktree", "prune"], { cwd });
  }

  /**
   * Bound the worktrees kept "for debugging" for one task.
   *
   * A task that keeps failing (an agent CLI that cannot start, say) keeps one
   * worktree per attempt until the TTL sweep, which can mean dozens of copies
   * of the repository. Keep only the newest `keep` of them; a worktree in
   * `inUse` or held by a live run's checkout lock, or marked as holding
   * unsaved work (`utils/worktree-keep.ts`), is never removed and does not
   * count.
   *
   * @param repoName - Workspace repo
   * @param taskKey - Task whose worktrees to prune
   * @param options.keep - Newest debug worktrees to keep (at least 1)
   * @param options.inUse - Worktree paths still owned by a run
   * @returns Paths that were removed
   */
  async pruneTaskWorktrees(
    repoName: string,
    taskKey: string,
    options: { keep: number; inUse?: ReadonlySet<string> },
  ): Promise<string[]> {
    const dir = this.repoWorktreesDir(repoName);
    if (!existsSync(dir)) return [];
    const pattern = new RegExp(
      `^${escapeRegExp(taskWorktreePrefix(taskKey))}-(\\d+)-[0-9a-f-]{36}$`,
    );
    const candidates = readdirSync(dir)
      .map((entry) => ({ entry, match: pattern.exec(entry) }))
      .filter((item): item is { entry: string; match: RegExpExecArray } => item.match !== null)
      .map(({ entry, match }) => ({ path: join(dir, entry), createdAt: Number(match[1]) }))
      .filter(({ path }) => !options.inUse?.has(path) && !isWorktreeInUse(path, this.workspaceDir))
      .sort((a, b) => b.createdAt - a.createdAt);
    const removable: string[] = [];
    for (const { path } of candidates) {
      if (await worktreeKeepReason(path)) continue;
      removable.push(path);
    }
    const removed: string[] = [];
    for (const path of removable.slice(Math.max(1, options.keep))) {
      await this.removeTaskWorktree(repoName, path);
      if (!existsSync(path)) removed.push(path);
    }
    return removed;
  }

  /**
   * Remove leftover task worktrees older than the TTL.
   *
   * Runs on worker start. The base checkouts (including `base-alt` siblings)
   * and the PR-job worktree are never swept, nor is a worktree a live run holds
   * the checkout lock on or one marked as holding unsaved work (`utils/worktree-keep.ts`).
   *
   * @returns Paths that were removed.
   */
  async sweepStaleWorktrees(repoName: string, ttlDays: number): Promise<string[]> {
    const dir = this.repoWorktreesDir(repoName);
    if (!existsSync(dir)) {
      return [];
    }
    const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
    const removed: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (isPersistentBaseCheckout(entry) || entry === PR_JOB_WORKTREE_NAME) {
        continue;
      }
      const path = join(dir, entry);
      try {
        if (statSync(path).mtimeMs >= cutoff) {
          continue;
        }
      } catch {
        continue;
      }
      // A live run may hold the checkout lock on a deferred worktree for the
      // whole retry; never drop its marker or remove it under that run.
      if (isWorktreeInUse(path, this.workspaceDir)) continue;
      // A run that could not push its work marked the worktree as its only copy.
      await releaseSavedDeferredKeep(path);
      const keep = await worktreeKeepReason(path);
      if (keep) {
        console.warn(
          `⚠️  Not sweeping ${path}: it holds unsaved work (${keep}). Remove it by hand once saved.`,
        );
        continue;
      }
      await this.removeTaskWorktree(repoName, path);
      if (!existsSync(path)) {
        removed.push(path);
      }
    }
    return removed;
  }

  /**
   * Add a worktree at `path` and isolate its git hooks.
   *
   * This must happen before the task subprocess installs packages: postinstall
   * tools such as lefthook would otherwise rewrite the shared bare-clone
   * `.git/hooks`. Isolation is best-effort, matching review worktrees.
   */
  private async addWorktreeUnlocked(repoName: string, path: string, ref: string): Promise<void> {
    const parent = this.repoWorktreesDir(repoName);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true });
    }
    const result = await Utils.executeGitCommand(["worktree", "add", "--detach", path, ref], {
      cwd: this.bareClonePath(repoName),
    });
    if (!result.success) {
      throw new Error(`Failed to add worktree at ${path} (${ref}): ${result.error}`);
    }
    await Utils.isolateWorktreeHooks(path);
    // Repos that still commit `.devintern-code/settings.json` keep their
    // status names: copy new tracker keys into workspace.toml [trackers].
    migrateCommittedTrackerSettings(this.workspaceDir, path);
  }

  /**
   * Serialize compound Git administration without nesting public locks.
   *
   * Within this process the calls queue per repo; across processes (PR job
   * CLI subprocesses preparing review worktrees from the same bare clone)
   * the repository's git metadata lock is held around the operation, unless
   * `crossProcess` is false (network fetches). The first clone runs without
   * it: the bare clone directory, which holds the lock file, does not exist
   * yet.
   */
  private async withAdminLock<T>(
    repoName: string,
    operation: () => Promise<T>,
    options: { crossProcess?: boolean } = {},
  ): Promise<T> {
    const previous = this.adminTails.get(repoName) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => turn);
    this.adminTails.set(repoName, tail);
    await previous;
    try {
      const clonePath = this.bareClonePath(repoName);
      return options.crossProcess !== false && existsSync(clonePath)
        ? await withRepoGitLock(clonePath, operation)
        : await operation();
    } finally {
      release();
      if (this.adminTails.get(repoName) === tail) {
        this.adminTails.delete(repoName);
      }
    }
  }
}
