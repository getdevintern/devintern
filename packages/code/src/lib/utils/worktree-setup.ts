import { spawn } from "child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "fs";
import { isAbsolute, join, resolve } from "path";
import { explainConfigLockPlaceholder } from "./config-lock-placeholder";
import { executeGitCommandWithConfigLockRetry } from "./git-exec";
import { Utils } from "./registry";
import {
  EXCLUDES_FILE_CONFIG_ARGS,
  inheritedExcludesFileFrom,
  SANDBOX_PLACEHOLDER_PATHS,
} from "./sandbox-placeholders";
import { AUTO_WORKTREE_PRUNE_KEY } from "./shared-clone-git-env";

/**
 * Point a linked review worktree's `core.hooksPath` at a private directory
 * (via per-worktree git config) seeded with copies of the shared hooks.
 *
 * A linked worktree shares `.git/hooks` with the user's checkout. Dependency
 * postinstalls that rewrite hooks (lefthook's `lefthook install`) would
 * therefore clobber the user's real hooks with scripts hardcoding this
 * ephemeral worktree's `node_modules` path — breaking every later push once
 * the worktree is removed. Redirecting hooks first confines those rewrites
 * to the private directory, where they stay valid for this run's pushes and
 * vanish together with the worktree.
 *
 * The private directory lives in the worktree's git admin area
 * (`<repo>/.git/worktrees/<name>/hooks`), which keeps it outside the working
 * tree (invisible to `git status`, `git clean`, and `git add -A`) and lets
 * `git worktree remove` clean it up automatically. The per-worktree config
 * lives in the same admin area; `extensions.worktreeConfig` stays enabled in
 * the shared config, which is harmless.
 *
 * The same per-worktree config also hides the agent sandbox's placeholder
 * mount points from `git status` (see {@link excludeSandboxPlaceholders}).
 */
export async function isolateWorktreeHooks(
  worktreePath: string,
  options?: { verbose?: boolean },
): Promise<void> {
  const verbose = options?.verbose ?? false;

  const gitDir = await Utils.executeGitCommand(["rev-parse", "--absolute-git-dir"], {
    cwd: worktreePath,
  });
  if (!gitDir.success || !gitDir.output.trim()) {
    console.warn(`⚠️  Could not locate worktree git dir; hooks stay shared: ${gitDir.error}`);
    return;
  }
  const hooksDir = join(gitDir.output.trim(), "hooks");

  // Existing shared hooks (e.g. plain scripts installed outside a package's
  // postinstall) keep working in the worktree: copy them into the isolated
  // directory. This must run before `core.hooksPath` is set, because
  // `git rev-parse --git-path hooks` resolves through it.
  const sharedHooks = await Utils.executeGitCommand(["rev-parse", "--git-path", "hooks"], {
    cwd: worktreePath,
  });
  if (sharedHooks.success && sharedHooks.output.trim() && existsSync(sharedHooks.output.trim())) {
    const sharedDir = sharedHooks.output.trim();
    try {
      Utils.ensureDirectoryExists(hooksDir);
      for (const entry of readdirSync(sharedDir)) {
        if (entry.endsWith(".sample")) continue;
        const source = join(sharedDir, entry);
        if (!statSync(source).isFile()) continue;
        copyFileSync(source, join(hooksDir, entry));
        chmodSync(join(hooksDir, entry), 0o755);
      }
    } catch (error) {
      console.warn(
        `⚠️  Could not copy shared git hooks into the worktree: ${(error as Error).message}`,
      );
    }
  }

  const enable = await Utils.enableWorktreeConfig(worktreePath);
  if (!enable.success) {
    console.warn(`⚠️  Could not enable per-worktree git config: ${enable.error}`);
    return;
  }
  await excludeSandboxPlaceholders(worktreePath, gitDir.output.trim());
  const setPath = await Utils.executeGitCommand(
    ["config", "--worktree", "core.hooksPath", hooksDir],
    { cwd: worktreePath },
  );
  if (!setPath.success) {
    console.warn(`⚠️  Could not redirect worktree git hooks: ${setPath.error}`);
    return;
  }
  if (verbose) {
    console.log(`   🔒 Git hooks isolated to ${hooksDir}`);
  }
}

const SANDBOX_EXCLUDE_FILE = "sandbox-exclude";

async function inheritedExcludesFile(worktreePath: string): Promise<string> {
  const configured = await Utils.executeGitCommand(EXCLUDES_FILE_CONFIG_ARGS, {
    cwd: worktreePath,
  });
  return inheritedExcludesFileFrom(
    configured.success ? configured.output : undefined,
    worktreePath,
  );
}

/**
 * Hide the agent sandbox's placeholder mount points (`.bashrc`, `.mcp.json`,
 * `.claude/agents`, ...) from `git status` in this worktree only.
 *
 * Git has no per-worktree `info/exclude` (it always reads the shared one,
 * which for review worktrees is the user's own checkout), so this writes an
 * excludes file into the worktree's admin dir and points the per-worktree
 * `core.excludesFile` at it. That setting replaces the user's global excludes
 * file, so the file starts with a copy of it; that copy is refreshed each
 * time setup runs (before every agent run), so later edits to the user's
 * global excludes reach `git status` here only then. Patterns are anchored to
 * the worktree root; tracked files are unaffected.
 *
 * The patterns hide whole paths regardless of content, so staging
 * (`git-stage.ts`) does not use this file: it lists untracked files with the
 * inherited excludes file and decides by content, so a real new `.mcp.json`
 * or `.claude/skills/...` file is still committed. Checks for uncommitted
 * work (`hasUncommittedWork`, `uncommittedWorkStatus`) and stashes that must
 * not lose it (`realWorkStashArgs`) do the same. Best-effort: on failure the
 * placeholders are only untracked noise, and staging still skips them.
 */
async function excludeSandboxPlaceholders(worktreePath: string, gitDir: string): Promise<void> {
  const excludesPath = join(gitDir, SANDBOX_EXCLUDE_FILE);
  try {
    const inherited = await inheritedExcludesFile(worktreePath);
    const userPatterns =
      inherited !== excludesPath && existsSync(inherited) ? readFileSync(inherited, "utf8") : "";
    const lines = [
      "# Written by DevIntern: the user's global excludes, then the agent sandbox's",
      "# placeholder mount points (not project content).",
      userPatterns.trimEnd(),
      ...SANDBOX_PLACEHOLDER_PATHS.map((path) => `/${path}`),
    ].filter((line) => line !== "");
    writeFileSync(excludesPath, `${lines.join("\n")}\n`);
  } catch (error) {
    console.warn(
      `⚠️  Could not write the sandbox placeholder excludes file: ${(error as Error).message}`,
    );
    return;
  }
  const current = await Utils.executeGitCommand(
    ["config", "--worktree", "--get", "core.excludesFile"],
    { cwd: worktreePath },
  );
  if (current.success && current.output.trim() === excludesPath) return;
  const set = await Utils.executeGitCommand(
    ["config", "--worktree", "core.excludesFile", excludesPath],
    { cwd: worktreePath },
  );
  if (!set.success) {
    console.warn(`⚠️  Could not hide sandbox placeholders from git status: ${set.error}`);
  }
}

/**
 * Enable per-worktree config without making linked worktrees from a bare
 * repository inherit `core.bare=true` from the shared config.
 *
 * Git normally treats a linked worktree created from a bare repository as a
 * work tree. Once `extensions.worktreeConfig` is enabled, however, a shared
 * `core.bare=true` overrides that detection and every linked worktree starts
 * rejecting checkout/reset/merge operations. Move the bare-only value to the
 * main worktree's config before enabling the extension, as required by Git's
 * worktree-config layout.
 *
 * This also repairs repositories where the extension was already enabled in
 * the unsafe layout.
 *
 * Every write is skipped when the value is already in place. Each fleet task
 * start calls this against the shared bare clone, and `git config` takes
 * `<file>.lock` for every write and fails at once ("could not lock config
 * file") while any other writer holds it — a concurrent task's
 * `git push --set-upstream`, or a placeholder an agent sandbox mounts to deny
 * config writes. A steady-state repository therefore needs no shared-config
 * write at all, and the writes that remain retry briefly on lock contention.
 */
export async function enableWorktreeConfig(
  cwd: string,
): Promise<{ success: boolean; output: string; error?: string }> {
  const commonDirResult = await Utils.executeGitCommand(["rev-parse", "--git-common-dir"], {
    cwd,
  });
  if (!commonDirResult.success || !commonDirResult.output.trim()) {
    return commonDirResult;
  }

  const commonDir = isAbsolute(commonDirResult.output.trim())
    ? commonDirResult.output.trim()
    : resolve(cwd, commonDirResult.output.trim());
  const sharedConfig = join(commonDir, "config");
  const mainWorktreeConfig = join(commonDir, "config.worktree");
  const sharedBare = await Utils.executeGitCommand(
    ["config", "--file", sharedConfig, "--get", "core.bare"],
    { cwd },
  );

  if (sharedBare.success && sharedBare.output.trim().toLowerCase() === "true") {
    const preserveBare = await writeGitConfig(
      ["config", "--file", mainWorktreeConfig, "core.bare", "true"],
      cwd,
    );
    if (!preserveBare.success) {
      return preserveBare;
    }

    const removeSharedBare = await writeGitConfig(
      ["config", "--file", sharedConfig, "--unset-all", "core.bare"],
      cwd,
    );
    if (!removeSharedBare.success) {
      // Another worker may have completed the same idempotent migration
      // after our read. Only fail if the unsafe value is still present.
      const remainingSharedBare = await Utils.executeGitCommand(
        ["config", "--file", sharedConfig, "--get", "core.bare"],
        { cwd },
      );
      if (remainingSharedBare.success) {
        return removeSharedBare;
      }
    }
  }

  const extension = await Utils.executeGitCommand(
    ["config", "--file", sharedConfig, "--get", "extensions.worktreeConfig"],
    { cwd },
  );
  if (extension.success && extension.output.trim().toLowerCase() === "true") {
    return extension;
  }

  return writeGitConfig(
    ["config", "--file", sharedConfig, "extensions.worktreeConfig", "true"],
    cwd,
  );
}

/** Clones whose pruning setting could not be written; each is reported once until it is. */
const autoPruneWarned = new Set<string>();

/**
 * Stop git's automatic maintenance from pruning worktrees in a shared clone.
 *
 * `git fetch` (and commit, merge, rebase) starts `git maintenance run --auto`
 * as a detached process that outlives the command, so the repository's git
 * metadata lock does not cover it. Its worktree-prune task deletes any
 * `worktrees/<id>` without a `gitdir` file, whatever the expiry, which is
 * what a concurrent `git worktree add` looks like before it has written its
 * files; the add then fails with "could not open 'worktrees/<id>/locked'".
 * DevIntern prunes under its own lock, so only this task is turned off and
 * repacking keeps running. Git versions without the task ignore the setting.
 *
 * DevIntern's own git commands carry the setting in their environment
 * (`sharedCloneGitEnv`); this config entry covers git commands agents
 * run. It is therefore best-effort: a sandbox placeholder on the lock is
 * reported without trying, since no retry outlasts it, and the problem
 * is reported once per clone until the write succeeds. The write is skipped when the value is in
 * place, for the reason given at {@link enableWorktreeConfig}.
 */
export async function disableAutoWorktreePrune(clonePath: string): Promise<void> {
  const current = await Utils.executeGitCommand(
    ["config", "--local", "--get", AUTO_WORKTREE_PRUNE_KEY],
    { cwd: clonePath },
  );
  let problem: string | undefined;
  if (!current.success || current.output.trim() !== "0") {
    problem = explainConfigLockPlaceholder(join(clonePath, "config.lock"));
    if (!problem) {
      const set = await writeGitConfig(
        ["config", "--local", AUTO_WORKTREE_PRUNE_KEY, "0"],
        clonePath,
      );
      if (!set.success) problem = set.error || set.output || "git config failed";
    }
  }
  if (!problem) {
    autoPruneWarned.delete(clonePath);
    return;
  }
  if (autoPruneWarned.has(clonePath)) return;
  autoPruneWarned.add(clonePath);
  console.warn(
    `⚠️  Could not turn off automatic worktree pruning in the config of ${clonePath}. ` +
      `DevIntern's own git commands still run with it off; git commands agents run do not. ${problem}`,
  );
}

/**
 * What {@link setWorktreeGitIdentity} changed, so
 * {@link restoreWorktreeGitIdentity} undoes exactly that: same config scope,
 * prior values put back.
 */
export interface GitIdentityRestore {
  /** Config scope the identity was written to. */
  scope: "worktree" | "local";
  /** Values the scope held before (null: unset). */
  previous: { "user.name": string | null; "user.email": string | null };
}

const IDENTITY_KEYS = ["user.name", "user.email"] as const;

/**
 * Set the commit identity of one linked worktree through its per-worktree
 * config.
 *
 * PR jobs on one repository run in parallel worktrees of the same repository,
 * and a plain `git config user.name` writes the *shared* config: concurrent
 * jobs then race on `config.lock` and overwrite or restore each other's
 * identity mid-run. `--worktree` keeps the value private to this worktree.
 * Falls back to the repository's own (`--local`) config only when
 * per-worktree config cannot be enabled; the returned handle records the
 * prior values there so the restore puts the user's identity back.
 *
 * @param worktreePath - Linked worktree to configure
 * @param author - Identity to set
 * @returns What to pass to {@link restoreWorktreeGitIdentity}
 */
export async function setWorktreeGitIdentity(
  worktreePath: string,
  author: { name: string; email: string },
  options?: { verbose?: boolean },
): Promise<GitIdentityRestore> {
  const verbose = options?.verbose ?? false;
  const enabled = await Utils.enableWorktreeConfig(worktreePath);
  const scope: GitIdentityRestore["scope"] = enabled.success ? "worktree" : "local";
  const previous: GitIdentityRestore["previous"] = { "user.name": null, "user.email": null };
  for (const key of IDENTITY_KEYS) {
    const current = await Utils.executeGitCommand(["config", `--${scope}`, "--get", key], {
      verbose: false,
      cwd: worktreePath,
    });
    previous[key] = current.success && current.output.trim() ? current.output.trim() : null;
  }
  await Utils.executeGitCommand(["config", `--${scope}`, "user.name", author.name], {
    verbose,
    cwd: worktreePath,
  });
  await Utils.executeGitCommand(["config", `--${scope}`, "user.email", author.email], {
    verbose,
    cwd: worktreePath,
  });
  return { scope, previous };
}

/**
 * Undo {@link setWorktreeGitIdentity}: in the scope it wrote, restore each
 * prior value, or unset the key when there was none.
 *
 * @param worktreePath - Worktree the identity was set on
 * @param restore - Handle returned by the set call
 */
export async function restoreWorktreeGitIdentity(
  worktreePath: string,
  restore: GitIdentityRestore,
): Promise<void> {
  for (const key of IDENTITY_KEYS) {
    const value = restore.previous[key];
    await Utils.executeGitCommand(
      value === null
        ? ["config", `--${restore.scope}`, "--unset", key]
        : ["config", `--${restore.scope}`, key, value],
      { verbose: false, cwd: worktreePath },
    );
  }
}

/** Run a `git config` write, retrying while another process holds the lock. */
function writeGitConfig(
  args: string[],
  cwd: string,
): Promise<{ success: boolean; output: string; error?: string }> {
  return executeGitCommandWithConfigLockRetry(args, { cwd });
}

/**
 * Prepare a worktree for an agent run: isolate git hooks, initialize
 * submodules, then install dependencies.
 *
 * Shared by the review path (`prepareReviewWorktree`) and the fleet path
 * (`RepoManager.addWorktree`) so the two cannot drift: hook isolation must
 * always precede the install, because dependency postinstalls (lefthook)
 * rewrite the shared `.git/hooks` otherwise.
 *
 * Both steps are non-fatal and this method never throws: a missing package
 * manager on PATH or a failed install only logs a warning, so the agent
 * still starts and can attempt setup itself.
 */
export async function prepareWorktreeForAgent(
  worktreePath: string,
  options?: { verbose?: boolean },
): Promise<{ success: boolean; packageManager?: string; error?: string }> {
  const verbose = options?.verbose ?? false;

  try {
    // Confine hook rewrites by dependency postinstalls (lefthook) to this
    // worktree, before `bun install` gets a chance to touch the shared
    // `.git/hooks`.
    await Utils.isolateWorktreeHooks(worktreePath, { verbose });

    // Git does not populate submodules when it creates a linked worktree.
    // A package manager may need a workspace inside one of them (for example,
    // vendor/devintern/packages/license-policy), so initialize them before
    // dependency discovery and installation.
    if (existsSync(join(worktreePath, ".gitmodules"))) {
      const submodules = await Utils.executeGitCommand(
        ["submodule", "update", "--init", "--recursive"],
        {
          cwd: worktreePath,
          verbose,
        },
      );
      if (!submodules.success) {
        console.warn(
          `⚠️  Failed to initialize submodules: ${submodules.error || submodules.output}`,
        );
      }
    }

    if (verbose) {
      console.log(`📦 Installing dependencies...`);
    }
    const installResult = await Utils.installDependencies(worktreePath, { verbose });

    if (verbose) {
      console.log(`   ✓ Dependency installation completed (success: ${installResult.success})`);
    }

    if (!installResult.success) {
      // Log warning but don't fail - Agent can still work without dependencies in some cases
      console.warn(`⚠️  Failed to install dependencies: ${installResult.error}`);
      console.warn(`   Agent may not be able to run tests or build commands`);
    }

    return installResult;
  } catch (error) {
    const message = (error as Error).message;
    console.warn(`⚠️  Dependency preparation failed: ${message}`);
    console.warn(`   Agent may not be able to run tests or build commands`);
    return { success: false, error: message };
  }
}

/** One auto-detected package manager: its manifest, lockfile(s), and install command. */
interface PackageManagerSpec {
  name: string;
  manifestFile: string;
  lockFile: string | string[] | null;
  command: string;
  args: string[];
}

// Define package managers for each language/ecosystem
const PACKAGE_MANAGERS: PackageManagerSpec[] = [
  // JavaScript/TypeScript (only with lock files)
  {
    name: "bun",
    manifestFile: "package.json",
    // Bun switched to a text `bun.lock` in 1.2; older repos still carry
    // the binary `bun.lockb`.
    lockFile: ["bun.lockb", "bun.lock"],
    command: "bun",
    args: ["install"],
  },
  {
    name: "pnpm",
    manifestFile: "package.json",
    lockFile: "pnpm-lock.yaml",
    command: "pnpm",
    args: ["install", "--frozen-lockfile"],
  },
  {
    name: "yarn",
    manifestFile: "package.json",
    lockFile: "yarn.lock",
    command: "yarn",
    args: ["install", "--frozen-lockfile"],
  },
  {
    name: "npm",
    manifestFile: "package.json",
    lockFile: "package-lock.json",
    command: "npm",
    args: ["ci"],
  },

  // Python
  {
    name: "uv",
    manifestFile: "pyproject.toml",
    lockFile: "uv.lock",
    command: "uv",
    args: ["sync"],
  },
  {
    name: "poetry",
    manifestFile: "pyproject.toml",
    lockFile: "poetry.lock",
    command: "poetry",
    args: ["install", "--no-root"],
  },
  {
    name: "pip",
    manifestFile: "requirements.txt",
    lockFile: null,
    command: "pip",
    args: ["install", "-r", "requirements.txt"],
  },
  {
    name: "pipenv",
    manifestFile: "Pipfile",
    lockFile: "Pipfile.lock",
    command: "pipenv",
    args: ["install", "--deploy"],
  },

  // Ruby
  {
    name: "bundle",
    manifestFile: "Gemfile",
    lockFile: "Gemfile.lock",
    command: "bundle",
    args: ["install"],
  },

  // Go
  {
    name: "go",
    manifestFile: "go.mod",
    lockFile: "go.sum",
    command: "go",
    args: ["mod", "download"],
  },

  // Rust
  {
    name: "cargo",
    manifestFile: "Cargo.toml",
    lockFile: "Cargo.lock",
    command: "cargo",
    args: ["fetch"],
  },

  // PHP
  {
    name: "composer",
    manifestFile: "composer.json",
    lockFile: "composer.lock",
    command: "composer",
    args: ["install", "--no-interaction"],
  },

  // Java (no lock files, so only install if we find these files)
  {
    name: "maven",
    manifestFile: "pom.xml",
    lockFile: null,
    command: "mvn",
    args: ["dependency:resolve"],
  },
  {
    name: "gradle",
    manifestFile: "build.gradle",
    lockFile: null,
    command: "gradle",
    args: ["dependencies", "--quiet"],
  },
  {
    name: "gradle",
    manifestFile: "build.gradle.kts",
    lockFile: null,
    command: "gradle",
    args: ["dependencies", "--quiet"],
  },
];

/** Basenames of every manifest and lockfile `installDependencies` keys on. */
const DEPENDENCY_FILE_NAMES: ReadonlySet<string> = new Set(
  PACKAGE_MANAGERS.flatMap((pm) => [
    pm.manifestFile,
    ...(pm.lockFile === null ? [] : Array.isArray(pm.lockFile) ? pm.lockFile : [pm.lockFile]),
  ]),
);

/**
 * Whether a repo-relative path is a dependency manifest or lockfile that the
 * worktree install step keys on (at any depth, so workspace `package.json`
 * files count). A change to one of these means installed dependencies may
 * be stale.
 */
export function isDependencyFile(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return DEPENDENCY_FILE_NAMES.has(base);
}

/**
 * Auto-detect package managers and install project dependencies in a worktree.
 *
 * @param workingDir - Repository root to inspect
 * @param options - Verbose logging
 */
export async function installDependencies(
  workingDir: string,
  options?: { verbose?: boolean },
): Promise<{ success: boolean; packageManager?: string; error?: string }> {
  const verbose = options?.verbose ?? false;

  // Find all applicable package managers for this project
  // Prioritize those with lock files, only use manifest-only as fallback
  const pmsWithLock = PACKAGE_MANAGERS.filter((pm) => {
    const manifestExists = existsSync(join(workingDir, pm.manifestFile));
    if (!manifestExists) return false;

    if (pm.lockFile) {
      const lockFiles = Array.isArray(pm.lockFile) ? pm.lockFile : [pm.lockFile];
      return lockFiles.some((lockFile) => existsSync(join(workingDir, lockFile)));
    }

    return false;
  });

  const pmsWithoutLock = PACKAGE_MANAGERS.filter((pm) => {
    const manifestExists = existsSync(join(workingDir, pm.manifestFile));
    if (!manifestExists) return false;

    // Only include if no lock file is required
    return pm.lockFile === null;
  });

  // Prefer package managers with lock files, otherwise use manifest-only ones
  const applicablePMs = pmsWithLock.length > 0 ? pmsWithLock : pmsWithoutLock;

  if (applicablePMs.length === 0) {
    // No package manager files found - nothing to install
    return { success: true };
  }

  // Install dependencies for each detected package manager
  const results: Array<{
    success: boolean;
    packageManager: string;
    error?: string;
  }> = [];

  for (const pm of applicablePMs) {
    if (verbose) {
      console.log(`   Installing ${pm.name} dependencies...`);
    }

    const result = await new Promise<{
      success: boolean;
      packageManager: string;
      error?: string;
    }>((resolve) => {
      const proc = spawn(pm.command, pm.args, {
        cwd: workingDir,
        stdio: verbose ? "inherit" : "pipe",
      });

      let errorOutput = "";

      if (!verbose) {
        // Must consume both stdout and stderr to prevent pipe buffer deadlock
        // When the buffer fills up (typically 64KB), the process blocks
        if (proc.stdout) {
          proc.stdout.on("data", () => {
            // Discard stdout when not verbose, just keep draining the buffer
          });
        }
        if (proc.stderr) {
          proc.stderr.on("data", (data: Buffer) => {
            errorOutput += data.toString();
          });
        }
      }

      proc.on("error", (error: NodeJS.ErrnoException) => {
        resolve({
          success: false,
          packageManager: pm.name,
          error: `Failed to run ${pm.name}: ${error.message}`,
        });
      });

      proc.on("close", (code: number | null) => {
        if (code === 0) {
          if (verbose) {
            console.log(`   ✅ ${pm.name} dependencies installed`);
          }
          resolve({
            success: true,
            packageManager: pm.name,
          });
        } else {
          resolve({
            success: false,
            packageManager: pm.name,
            error: `${pm.name} exited with code ${code}${errorOutput ? `\n${errorOutput}` : ""}`,
          });
        }
      });
    });

    results.push(result);
  }

  // Consider overall success if at least one package manager succeeded
  const anySuccess = results.some((r) => r.success);
  const allErrors = results
    .filter((r) => !r.success)
    .map((r) => r.error)
    .join("; ");

  if (anySuccess) {
    return {
      success: true,
      packageManager: results
        .filter((r) => r.success)
        .map((r) => r.packageManager)
        .join(", "),
    };
  } else {
    return {
      success: false,
      packageManager: results.map((r) => r.packageManager).join(", "),
      error: allErrors,
    };
  }
}

Object.assign(Utils, {
  isolateWorktreeHooks,
  enableWorktreeConfig,
  prepareWorktreeForAgent,
  installDependencies,
});
