import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { leftoverToCommit } from "../src/lib/review/address";
import { Utils } from "../src/lib/utils";
import { realWorkHiddenFromGit, stageWorkTreeChanges } from "../src/lib/utils/git-stage";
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

  test("dirty checks see a real file at a hidden path and ignore placeholders", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-4");
    writeFileSync(join(worktree, ".bashrc"), "");
    expect(await Utils.hasUncommittedChanges(worktree)).toBe(false);

    mkdirSync(join(worktree, ".claude/skills/foo"), { recursive: true });
    writeFileSync(join(worktree, ".claude/skills/foo/SKILL.md"), "# Foo\n");
    // Hidden from plain `git status`, but still real work.
    expect(git(worktree, "status --porcelain")).toBe("");
    expect(await Utils.hasUncommittedChanges(worktree)).toBe(true);
    // From a subdirectory, too (listing runs from the worktree top level).
    mkdirSync(join(worktree, "sub"));
    expect(await Utils.hasUncommittedChanges(join(worktree, "sub"))).toBe(true);
  });

  test("the async dirty check runs git through Utils.executeGitCommand", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-4b");
    writeFileSync(join(worktree, ".mcp.json"), "");
    const spy = spyOn(Utils, "executeGitCommand");
    try {
      expect(await Utils.hasUncommittedChanges(worktree)).toBe(false);
      const subcommands = spy.mock.calls.map(([args]) => (args[0] === "-c" ? args[2] : args[0]));
      expect(subcommands).toEqual(["rev-parse", "status", "config", "ls-files"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("realWorkHiddenFromGit lists real files the agent's own git cannot see", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-4c");
    placePlaceholders(worktree);
    rmSync(join(worktree, ".claude/skills"), { force: true });
    mkdirSync(join(worktree, ".claude/skills/foo"), { recursive: true });
    writeFileSync(join(worktree, ".claude/skills/foo/SKILL.md"), "# Foo\n");
    writeFileSync(join(worktree, "visible.txt"), "x\n");

    // What an agent's `git add -A` would do: the skill is ignored, so skipped.
    git(worktree, "add -A");
    expect(git(worktree, "diff --cached --name-only").trim()).toBe("visible.txt");
    git(worktree, "-c user.email=t@t.co -c user.name=T commit -qm agent");

    expect(realWorkHiddenFromGit(join(worktree, ".claude"))).toEqual({
      success: true,
      paths: [".claude/skills/foo/SKILL.md"],
    });
    // The review flow commits it although the agent already committed.
    expect(leftoverToCommit(worktree, true, true)).toEqual({
      kind: "hidden",
      paths: [".claude/skills/foo/SKILL.md"],
    });
    const committed = await Utils.commitChanges("PR-1", "leftovers", {
      cwd: worktree,
      author: { name: "T", email: "t@t.co" },
    });
    expect(committed.success).toBe(true);
    expect(git(worktree, "show --name-only --format= HEAD").trim()).toBe(
      ".claude/skills/foo/SKILL.md",
    );
    expect(leftoverToCommit(worktree, true, false)).toEqual({ kind: "none" });
    expect(realWorkHiddenFromGit(worktree)).toEqual({ success: true, paths: [] });
  });

  test("leftoverToCommit leaves visible leftovers alone once the agent committed", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-4d");
    placePlaceholders(worktree);
    writeFileSync(join(worktree, "scratch.txt"), "x\n");
    expect(leftoverToCommit(worktree, true, true)).toEqual({ kind: "none" });
    expect(leftoverToCommit(worktree, false, true)).toEqual({ kind: "uncommitted" });
  });

  test("the pre-branch backup stash captures real files at hidden paths", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-5");
    writeFileSync(join(worktree, ".bashrc"), "");
    mkdirSync(join(worktree, ".vscode"));
    writeFileSync(join(worktree, ".vscode/settings.json"), "{}\n");
    writeFileSync(join(worktree, "README.md"), "# Changed\n");

    expect(await Utils.stashWorkingDirectory("BACK-5", { cwd: worktree })).toBe(true);
    const ref = git(worktree, "for-each-ref --format='%(refname)' refs/devintern/backups/");
    expect(git(worktree, `show --name-only --format= ${ref}^3`)).toBe(".vscode/settings.json");
    expect(git(worktree, `diff --name-only ${ref}^1 ${ref}`)).toBe("README.md");
    expect(existsSync(join(worktree, ".vscode/settings.json"))).toBe(false);
    expect(existsSync(join(worktree, ".bashrc"))).toBe(true);
  });

  test("freeing a held worktree keeps a real file at a hidden path", async () => {
    await manager.ensureBareClone(repo);
    const held = await manager.createTaskWorktree(repo, "BACK-6");
    const other = await manager.createTaskWorktree(repo, "BACK-7");
    expect(dirname(held)).toBe(dirname(other));
    git(held, "checkout -q -b feature/back-6");
    // The only uncommitted work is a new skill (hidden from `git status`),
    // next to an empty sandbox placeholder.
    writeFileSync(join(held, ".bashrc"), "");
    mkdirSync(join(held, ".claude/skills/foo"), { recursive: true });
    writeFileSync(join(held, ".claude/skills/foo/SKILL.md"), "# Foo\n");

    const result = await Utils.continueFeatureBranch("feature/back-6", {
      cwd: other,
      ownedWorktreeRoot: dirname(held),
    });

    expect(result.success).toBe(true);
    expect(existsSync(held)).toBe(false);
    expect(readFileSync(join(other, ".claude/skills/foo/SKILL.md"), "utf8")).toBe("# Foo\n");
    expect(existsSync(join(other, ".bashrc"))).toBe(false);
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
