import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { Utils } from "../src/lib/utils";
import { stageWorkTreeChanges } from "../src/lib/utils/git-stage";
import { SANDBOX_PLACEHOLDER_PATHS } from "../src/lib/utils/sandbox-placeholders";
import type { RepoConfig } from "../src/lib/workspace/config";
import { RepoManager } from "../src/lib/workspace/repo-manager";

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, encoding: "utf8" }).trim();
}

/** Recreate what the sandbox leaves behind: an empty, read-only entry per path. */
function placePlaceholders(worktree: string): void {
  for (const path of SANDBOX_PLACEHOLDER_PATHS) {
    const full = join(worktree, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, "");
    chmodSync(full, 0o444);
  }
}

describe("sandbox placeholders in a worker worktree", () => {
  let rootDir: string;
  let originDir: string;
  let manager: RepoManager;
  let repo: RepoConfig;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sandbox-placeholders-"));
    originDir = join(rootDir, "origin");
    mkdirSync(originDir);
    git(originDir, "init -q -b main");
    git(originDir, 'config user.name "Fixture User"');
    git(originDir, 'config user.email "fixture@example.com"');
    writeFileSync(join(originDir, "README.md"), "# Fixture\n");
    git(originDir, "add .");
    git(originDir, 'commit -qm "Initial commit"');

    manager = new RepoManager(join(rootDir, "workspace"));
    repo = { name: "backend", remote: `file://${originDir}` } as RepoConfig;
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("a fresh worker worktree shows no placeholder entries in git status", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-1");
    placePlaceholders(worktree);
    writeFileSync(join(worktree, "real.ts"), "export {};\n");

    expect(git(worktree, "status --porcelain")).toBe("?? real.ts");
  });

  test("keeps honoring the inherited excludes file and leaves the shared exclude alone", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    const userExcludes = join(rootDir, "user-ignore");
    writeFileSync(userExcludes, "*.secret\n");
    git(clonePath, `config core.excludesFile ${userExcludes}`);
    const worktree = await manager.createTaskWorktree(repo, "BACK-2");
    // Re-running setup (review worktrees are reused) must not drop or nest patterns.
    await Utils.isolateWorktreeHooks(worktree);
    placePlaceholders(worktree);
    writeFileSync(join(worktree, "token.secret"), "x\n");

    expect(git(worktree, "status --porcelain")).toBe("");
    expect(git(clonePath, "rev-parse --git-path info/exclude")).not.toContain("worktrees");
    expect(git(originDir, "status --porcelain --ignored")).toBe("");
  });

  test("staging still commits real content at placeholder paths in a worker worktree", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    const userExcludes = join(rootDir, "user-ignore");
    writeFileSync(userExcludes, "*.secret\n");
    git(clonePath, `config core.excludesFile ${userExcludes}`);
    const worktree = await manager.createTaskWorktree(repo, "BACK-3");
    placePlaceholders(worktree);
    // The sandbox placeholders at these paths are replaced by real files.
    for (const path of [".mcp.json", ".vscode", ".claude/skills"]) {
      rmSync(join(worktree, path), { force: true });
    }
    writeFileSync(join(worktree, ".mcp.json"), '{"mcpServers":{}}\n');
    mkdirSync(join(worktree, ".claude/skills/foo"), { recursive: true });
    writeFileSync(join(worktree, ".claude/skills/foo/SKILL.md"), "# Foo\n");
    mkdirSync(join(worktree, ".vscode"));
    writeFileSync(join(worktree, ".vscode/extensions.json"), "{}\n");
    writeFileSync(join(worktree, "token.secret"), "x\n");

    expect(stageWorkTreeChanges(worktree)).toEqual({ success: true });
    expect(git(worktree, "diff --cached --name-only").split("\n").sort()).toEqual([
      ".claude/skills/foo/SKILL.md",
      ".mcp.json",
      ".vscode/extensions.json",
    ]);
  });

  test("staging skips every listed placeholder even without the excludes file", () => {
    const dir = mkdtempSync(join(rootDir, "plain-"));
    git(dir, "init -q");
    placePlaceholders(dir);
    writeFileSync(join(dir, "new.txt"), "real\n");

    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(git(dir, "diff --cached --name-only")).toBe("new.txt");
  });
});
