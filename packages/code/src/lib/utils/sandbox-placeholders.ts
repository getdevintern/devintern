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
