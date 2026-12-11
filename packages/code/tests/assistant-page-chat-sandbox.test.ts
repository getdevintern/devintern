import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, sep } from "path";

import { NativeSandboxProvider, NonoSandboxProvider } from "@devintern/agent-harness";
import type { ResolvedSandbox, SandboxPolicy } from "@devintern/agent-harness";

import { checkAssistantSandbox } from "../src/lib/assistant/harness-turn";
import { assistantPolicy } from "../src/lib/assistant/turn-policy";
import type { AssistantWorkspaceView } from "../src/lib/assistant/selection";

let home: string;
let workspaceDir: string;
let chatDir: string;
let checkout: string;
let gitDir: string;
let claudeProjects: string;
let savedHome: string | undefined;
let savedClaudeDir: string | undefined;

/** Admin-only data a page chat must never read, and what it must keep. */
let secrets: string[];
let kept: string[];

function touch(path: string, body = "x"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

/** Claude Code's project directory name for a cwd. */
function projectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "page-chat-sandbox-"));
  savedHome = process.env.HOME;
  savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  workspaceDir = join(home, ".devintern");
  chatDir = join(workspaceDir, "assistant", "chats", "page-1");
  mkdirSync(chatDir, { recursive: true });
  // A remote repo: bare repo under repos/, base worktree under worktrees/.
  gitDir = join(workspaceDir, "repos", "web.git");
  checkout = join(workspaceDir, "worktrees", "web", "base");
  touch(join(gitDir, "worktrees", "base", "commondir"), "../..\n");
  touch(join(checkout, ".git"), `gitdir: ${join(gitDir, "worktrees", "base")}\n`);
  touch(join(checkout, "src", "app.ts"));
  claudeProjects = join(home, ".claude", "projects");
  secrets = [
    touch(join(workspaceDir, ".env")),
    touch(join(workspaceDir, "env", "web.env")),
    touch(join(workspaceDir, "credentials", "linear.json")),
    touch(join(workspaceDir, "workspace.toml")),
    touch(join(workspaceDir, "workspace.toml.bak")),
    touch(join(workspaceDir, "state", "code", "relay.json")),
    touch(join(workspaceDir, "state", "queue.db")),
    touch(join(workspaceDir, "assistant", "chats", "workspace-1", "notes.md")),
    touch(join(workspaceDir, "repos", "api.git", "HEAD")),
    touch(join(workspaceDir, "worktrees", "web", "feature-x", "secret.ts")),
    touch(join(workspaceDir, "worktrees", "api", "base", "a.ts")),
    touch(join(workspaceDir, ".devintern-code", ".auth-session.json")),
    touch(
      join(
        claudeProjects,
        projectKey(join(workspaceDir, "assistant", "chats", "workspace-1")),
        "s.jsonl",
      ),
    ),
    touch(join(claudeProjects, projectKey(join(workspaceDir, "worktrees", "web", "x")), "s.jsonl")),
  ];
  kept = [
    touch(join(chatDir, "notes.md")),
    join(checkout, "src", "app.ts"),
    touch(join(gitDir, "HEAD")),
    touch(join(claudeProjects, "-home-elsewhere", "s.jsonl")),
  ];
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
  rmSync(home, { recursive: true, force: true });
});

const VIEW = { checkoutPaths: [] } as unknown as AssistantWorkspaceView;

function pagePolicy(harnessName: string): SandboxPolicy {
  return {
    ...assistantPolicy(workspaceDir, chatDir, VIEW, { kind: "page", checkoutPath: checkout }),
    workingDir: chatDir,
    network: "open",
    harnessName,
  } as SandboxPolicy;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

describe("page chat sandbox policy", () => {
  test("denies the admin-only workspace data and keeps the chat dir, checkout and its git dir", () => {
    const denies = pagePolicy("claude-code").denyReadPaths ?? [];
    for (const secret of secrets) {
      expect([secret, denies.some((deny) => within(secret, deny))]).toEqual([secret, true]);
    }
    for (const path of kept) {
      expect([path, denies.some((deny) => within(path, deny))]).toEqual([path, false]);
    }
    // nono splits the ~/.claude grant around these denies, so the chat's own
    // transcript directory has to exist before the turn.
    expect(existsSync(join(claudeProjects, projectKey(chatDir)))).toBe(true);
  });

  test("native Claude Code receives every deny as Bash denyRead and Read deny rules", async () => {
    const wrapped = new NativeSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const settingsFile = wrapped.args[wrapped.args.indexOf("--settings") + 1] as string;
      const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as {
        permissions: { deny: string[] };
        sandbox: { filesystem: { denyRead: string[] } };
      };
      const denyRead = settings.sandbox.filesystem.denyRead;
      for (const secret of secrets) {
        expect([secret, denyRead.some((deny) => within(secret, deny))]).toEqual([secret, true]);
      }
      for (const path of kept) {
        expect([path, denyRead.some((deny) => within(path, deny))]).toEqual([path, false]);
      }
      expect(settings.permissions.deny).toContain(`Read(/${join(workspaceDir, "state")}/**)`);
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("nono grants nothing that covers a denied path, and still grants the kept ones", async () => {
    const wrapped = new NonoSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const end = wrapped.args.indexOf("--");
      const grants: string[] = [];
      for (let i = 0; i < end; i++) {
        const flag = wrapped.args[i] as string;
        if (["--read", "--allow", "--read-file", "--allow-file"].includes(flag)) {
          grants.push(wrapped.args[i + 1] as string);
        }
      }
      for (const secret of secrets) {
        expect([secret, grants.filter((grant) => within(secret, grant))]).toEqual([secret, []]);
      }
      for (const path of kept) {
        expect([path, grants.some((grant) => within(path, grant))]).toEqual([path, true]);
      }
    } finally {
      await wrapped.cleanup?.();
    }
  });
});

describe("page chat sandbox check", () => {
  function sandbox(name: string): ResolvedSandbox {
    return { provider: { name }, detection: { available: true } } as unknown as ResolvedSandbox;
  }

  test("only Claude Code under nono or native may run page chats", () => {
    expect(
      checkAssistantSandbox(sandbox("nono"), "claude-code", false, true).refusal,
    ).toBeUndefined();
    expect(
      checkAssistantSandbox(sandbox("native"), "claude-code", false, true).refusal,
    ).toBeUndefined();
    // Codex keeps every session's transcript in ~/.codex/sessions, which the
    // deny list does not cover, so page chats are refused under any sandbox.
    for (const name of ["nono", "native"]) {
      expect(checkAssistantSandbox(sandbox(name), "codex", false, true).refusal).toContain(
        "run only on Claude Code",
      );
      // A workspace chat (admin) still runs on Codex.
      expect(checkAssistantSandbox(sandbox(name), "codex", false).refusal).toBeUndefined();
    }
  });

  test("allow_unsandboxed does not extend to page chats", () => {
    for (const resolved of [null, sandbox("container")]) {
      const refusal = checkAssistantSandbox(resolved, "claude-code", true, true).refusal;
      expect(refusal).toContain("`allow_unsandboxed` does not apply to these chats");
      expect(checkAssistantSandbox(resolved, "claude-code", true).refusal).toBeUndefined();
    }
  });
});
