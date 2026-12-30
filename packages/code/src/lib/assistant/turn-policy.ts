/**
 * Sandbox grants of an assistant turn.
 *
 * Only the chat directory is writable (the merged default policy still adds
 * the harness state, temp and browser caches, and
 * `AGENT_SANDBOX_WRITABLE_PATHS`). workspace.toml stays read-only: the worker
 * hot-reloads it, and its repo `env` can switch later worker runs to
 * AGENT_SANDBOX=none, so a turn must not widen access beyond its own
 * lifetime; config changes go through the `devintern` MCP proposal tools.
 * The workspace DB is not writable either: the MCP server runs in the
 * dashboard process behind a socket.
 *
 * No sandbox provider treats `readablePaths` as an allowlist: nono keeps
 * `$HOME` readable, and the native providers ignore it. A page chat (which an
 * `act` caller may use) is therefore confined with `denyReadPaths`, which nono
 * and native Claude Code enforce (`checkAssistantSandbox` refuses page chats
 * under any other sandbox, and under any harness but Claude Code, whose
 * transcripts are the only ones this list hides).
 *
 * A page chat also gets a network allowlist without this machine in it
 * (page-chat-network.ts), so it cannot call the dashboard API and click Apply
 * on its own proposal: the API trusts any loopback caller, and its Host and
 * Origin checks only stop browsers.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "fs";
import { isAbsolute, join, resolve, sep } from "path";

import { resolveHomeDir } from "@devintern/agent-harness";
import type { SandboxPolicy } from "@devintern/agent-harness";

import { workspaceConfigPath, workspaceStateDir } from "../workspace/paths";
import { pageChatAllowedDomains } from "./page-chat-network";
import type { AssistantWorkspaceView } from "./selection";

/** What a turn's policy depends on about its chat. */
export interface TurnPolicyTarget {
  kind: "page" | "workspace";
  checkoutPath?: string;
  /** Files attached to this chat's messages (read-only). */
  uploadsDir?: string;
}

/**
 * Policy grants of one turn. A workspace chat (admin only) reads the
 * workspace home and every checkout, but not the env files or stored OAuth
 * tokens: the masked MCP tools report credential state instead. A page chat
 * reads, inside the workspace home, only its chat directory, its uploads and
 * its subject repo's checkout;
 * see {@link pageChatDeniedPaths}. It reaches only the hosts of
 * {@link pageChatAllowedDomains}.
 */
export function assistantPolicy(
  workspaceDir: string,
  chatDir: string,
  view: AssistantWorkspaceView,
  target: TurnPolicyTarget,
): Partial<SandboxPolicy> {
  const secretDenies = secretPaths(workspaceDir);
  const writable = { writablePaths: [chatDir], fileToolWritablePaths: [chatDir] };
  if (target.kind === "page") {
    return {
      ...writable,
      network: { allowedDomains: pageChatAllowedDomains() },
      blockLoopback: true,
      readablePaths: [
        chatDir,
        ...(target.checkoutPath ? [target.checkoutPath] : []),
        ...(target.uploadsDir && existsSync(target.uploadsDir) ? [target.uploadsDir] : []),
      ],
      denyReadPaths: pageChatDeniedPaths({
        workspaceDir,
        chatDir,
        ...(target.checkoutPath ? { checkoutPath: target.checkoutPath } : {}),
        ...(target.uploadsDir ? { uploadsDir: target.uploadsDir } : {}),
      }),
    };
  }
  return {
    ...writable,
    readablePaths: [workspaceDir, ...view.checkoutPaths],
    denyReadPaths: secretDenies,
  };
}

/** Workspace home entries holding secrets: env files and stored OAuth tokens. */
export function secretPaths(workspaceDir: string): string[] {
  return [".env", "env", "credentials"].map((name) => join(workspaceDir, name));
}

/** Inputs of {@link pageChatDeniedPaths}; `home` and `claudeDir` default to the real ones. */
export interface PageChatPaths {
  workspaceDir: string;
  chatDir: string;
  checkoutPath?: string;
  uploadsDir?: string;
  home?: string;
  claudeDir?: string;
}

/**
 * Paths a page chat must not read. Everything in the workspace home is denied
 * except the chat directory, the chat's uploads, the subject checkout and that
 * checkout's git directory: the env files, stored OAuth tokens, workspace.toml
 * (inline env secrets) and its
 * backups, the relay token, auth session and queue DB under `state/`, other
 * chats' directories, other repos and worktrees, and the legacy
 * `.devintern-code/`. Outside it, Claude Code's transcripts of every session
 * that ran in the workspace home (workspace chats, other page chats, worker
 * runs) are denied, except this chat's own.
 *
 * The list is computed when the turn starts: an entry created later in the
 * workspace home is not covered until the next turn.
 */
export function pageChatDeniedPaths(paths: PageChatPaths): string[] {
  const { workspaceDir, chatDir } = paths;
  const keep = [chatDir, ...(paths.uploadsDir ? [paths.uploadsDir] : [])];
  if (paths.checkoutPath) {
    keep.push(paths.checkoutPath);
    const gitDir = checkoutGitDir(paths.checkoutPath);
    if (gitDir) keep.push(gitDir);
  }
  const fixed = [
    ...secretPaths(workspaceDir),
    workspaceConfigPath(workspaceDir),
    workspaceStateDir(workspaceDir),
  ];
  const claudeDir =
    paths.claudeDir ??
    process.env.CLAUDE_CONFIG_DIR ??
    join(paths.home ?? resolveHomeDir(), ".claude");
  const denies = [
    ...fixed,
    ...denyAllBut(
      resolve(workspaceDir),
      keep.map((path) => resolve(path)),
    ),
    ...otherClaudeTranscripts(join(claudeDir, "projects"), workspaceDir, chatDir),
  ];
  return [...new Set(denies)];
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Every entry under `root` except the `keep` paths and their ancestors. */
function denyAllBut(root: string, keep: readonly string[]): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const path = join(root, name);
    if (keep.some((k) => isWithin(path, k))) continue;
    if (keep.some((k) => isWithin(k, path))) {
      out.push(...denyAllBut(path, keep));
      continue;
    }
    out.push(path);
  }
  return out;
}

/**
 * The git common directory of a linked worktree (`.git` is a `gitdir:` file),
 * so git commands work in a checkout whose repository lives under `repos/`.
 */
function checkoutGitDir(checkout: string): string | null {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(checkout, ".git"), "utf8"));
    if (!match?.[1]) return null;
    const worktreeGitDir = resolve(checkout, match[1].trim());
    const commonFile = join(worktreeGitDir, "commondir");
    if (!existsSync(commonFile)) return worktreeGitDir;
    const common = readFileSync(commonFile, "utf8").trim();
    return isAbsolute(common) ? common : resolve(worktreeGitDir, common);
  } catch {
    return null;
  }
}

/** Claude Code's project directory name for a working directory. */
function claudeProjectKey(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * Claude Code transcript directories of sessions under the workspace home,
 * except the chat's own. The chat's own directory is created first: when nono
 * splits the harness state grant around these denies, the `projects`
 * directory itself is no longer writable.
 */
function otherClaudeTranscripts(
  projectsDir: string,
  workspaceDir: string,
  chatDir: string,
): string[] {
  let names: string[];
  try {
    names = readdirSync(projectsDir);
  } catch {
    return [];
  }
  const prefix = claudeProjectKey(workspaceDir);
  const own = claudeProjectKey(chatDir);
  const denies = names
    .filter((name) => name.startsWith(prefix) && name !== own)
    .map((name) => join(projectsDir, name));
  if (denies.length > 0) {
    try {
      mkdirSync(join(projectsDir, own), { recursive: true });
    } catch {
      // Claude Code creates it itself when the sandbox allows.
    }
  }
  return denies;
}
