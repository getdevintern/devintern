import { spawnSync } from "child_process";
import { homedir } from "os";
import { join, resolve } from "path";

/**
 * Worktree-root paths the agent sandbox mounts over (bwrap / nono bind
 * `/dev/null` onto them to keep the agent from reading or writing the user's
 * shell, editor, git, and agent config). Inside the sandbox they are
 * character devices; once the sandbox exits, a mount point it had to create
 * can remain as an empty regular file. Neither is project content.
 *
 * The single source for both consumers: staging skips them
 * (`git-stage.ts`), and worktree setup hides them from `git status` through a
 * per-worktree excludes file (`worktree-setup.ts`).
 */
export const SANDBOX_PLACEHOLDER_PATHS: readonly string[] = [
  ".bash_profile",
  ".bashrc",
  ".profile",
  ".zprofile",
  ".zshrc",
  ".gitconfig",
  ".gitmodules",
  ".mcp.json",
  ".ripgreprc",
  ".idea",
  ".vscode",
  ".claude/agents",
  ".claude/commands",
  ".claude/hooks",
  ".claude/launch.json",
  ".claude/loop.md",
  ".claude/output-styles",
  ".claude/routines",
  ".claude/scheduled_tasks.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills",
  ".claude/workflows",
];

const PLACEHOLDER_SET = new Set(SANDBOX_PLACEHOLDER_PATHS);

/**
 * Whether a worktree-root-relative path is one the sandbox may leave a
 * placeholder at. Any `.claude/` entry counts: sandbox versions differ in
 * which agent config paths they protect there.
 */
export function isSandboxPlaceholderPath(path: string): boolean {
  return PLACEHOLDER_SET.has(path) || path.startsWith(".claude/");
}

/** Arguments for listing `core.excludesFile` with the scope of each value. */
export const EXCLUDES_FILE_CONFIG_ARGS = [
  "config",
  "--show-scope",
  "--get-all",
  "--path",
  "core.excludesFile",
];

/**
 * The excludes file git would use for a worktree without DevIntern's
 * per-worktree override: the last `core.excludesFile` from the shared,
 * global, or system config, or git's XDG default.
 *
 * @param configOutput - Output of `git` with {@link EXCLUDES_FILE_CONFIG_ARGS}, or `undefined` when unset
 * @param cwd - Worktree path that relative values resolve against
 */
export function inheritedExcludesFileFrom(configOutput: string | undefined, cwd: string): string {
  const last = (configOutput ?? "")
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([scope, value]) => scope !== "worktree" && value)
    .at(-1);
  if (last) return resolve(cwd, last[1]);
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "git", "ignore");
}

/** Synchronous {@link inheritedExcludesFileFrom} that reads the config itself. */
export function inheritedExcludesFile(cwd: string): string {
  const configured = spawnSync("git", EXCLUDES_FILE_CONFIG_ARGS, { cwd, encoding: "utf8" });
  return inheritedExcludesFileFrom(configured.status === 0 ? configured.stdout : undefined, cwd);
}
