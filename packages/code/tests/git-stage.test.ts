import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  hasStagedChanges,
  hasUncommittedWork,
  stageWorkTreeChanges,
  switchBackKeepingWork,
} from "../src/lib/utils/git-stage";

function git(cwd: string, cmd: string): string {
  return execSync(`git ${cmd}`, { cwd, encoding: "utf8" });
}

describe("stageWorkTreeChanges", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-git-stage-"));
    git(dir, "init -q");
    writeFileSync(join(dir, "kept.txt"), "v1\n");
    writeFileSync(join(dir, "gone.txt"), "bye\n");
    writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
    git(dir, "add .");
    git(dir, "-c user.email=t@t.co -c user.name=T commit -qm init");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function staged(): string[] {
    return git(dir, "diff --cached --name-only").trim().split("\n").filter(Boolean);
  }

  test("stages tracked edits, deletions, and new files", () => {
    writeFileSync(join(dir, "kept.txt"), "v2\n");
    rmSync(join(dir, "gone.txt"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "new module.ts"), "export {};\n");
    writeFileSync(join(dir, "ignored.log"), "noise\n");

    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(staged().sort()).toEqual(["gone.txt", "kept.txt", "src/new module.ts"]);
  });

  test("skips sandbox placeholders: special files and empty known mount points", () => {
    execSync("mkfifo .bashrc", { cwd: dir });
    writeFileSync(join(dir, ".profile"), "");
    writeFileSync(join(dir, ".vscode"), "");
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.json"), "");
    writeFileSync(join(dir, "new.txt"), "real\n");

    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(staged()).toEqual(["new.txt"]);
  });

  test("keeps real content at placeholder paths and other empty files", () => {
    writeFileSync(join(dir, ".mcp.json"), "{}\n");
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.json"), "{}\n");
    writeFileSync(join(dir, "empty.txt"), "");

    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(staged().sort()).toEqual([".claude/settings.json", ".mcp.json", "empty.txt"]);
  });

  test("stages untracked files literally, even names that look like pathspec magic", () => {
    writeFileSync(join(dir, ":!src"), "x\n");
    writeFileSync(join(dir, ":(exclude)a"), "x\n");
    writeFileSync(join(dir, "foo[1].ts"), "x\n");
    writeFileSync(join(dir, "foo1.ts"), "x\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "real.ts"), "export {};\n");

    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(staged().sort()).toEqual(
      [":!src", ":(exclude)a", "foo1.ts", "foo[1].ts", "src/real.ts"].sort(),
    );
  });

  test("reports a failure when git cannot stage a tracked path", () => {
    rmSync(join(dir, "kept.txt"));
    execSync("mkfifo kept.txt", { cwd: dir });

    const result = stageWorkTreeChanges(dir);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  test("stages the whole tree when called from a subdirectory", () => {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "keep.txt"), "x\n");
    git(dir, "add sub");
    git(dir, "-c user.email=t@t.co -c user.name=T commit -qm sub");
    writeFileSync(join(dir, "root-new.txt"), "x\n");
    writeFileSync(join(dir, "sub", "new.txt"), "x\n");
    writeFileSync(join(dir, "sub", ".bashrc"), ""); // not a root mount point: real content
    writeFileSync(join(dir, ".bashrc"), ""); // root placeholder: skipped

    expect(stageWorkTreeChanges(join(dir, "sub"))).toEqual({ success: true });
    expect(staged().sort()).toEqual(["root-new.txt", "sub/.bashrc", "sub/new.txt"]);
  });

  test("reports a failure outside a git repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "devintern-not-git-"));
    try {
      expect(stageWorkTreeChanges(outside).success).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("is a no-op on a clean tree", () => {
    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(staged()).toEqual([]);
  });
});

describe("hasStagedChanges", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-git-staged-"));
    git(dir, "init -q");
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, "add .");
    git(dir, "-c user.email=t@t.co -c user.name=T commit -qm init");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("ignores untracked placeholders and reports staged edits", () => {
    writeFileSync(join(dir, ".bashrc"), "");
    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(hasStagedChanges(dir)).toEqual({ success: true, staged: false });

    writeFileSync(join(dir, "a.txt"), "v2\n");
    expect(stageWorkTreeChanges(dir)).toEqual({ success: true });
    expect(hasStagedChanges(dir)).toEqual({ success: true, staged: true });
  });

  test("reports a failure outside a git repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "devintern-not-git-"));
    try {
      const result = hasStagedChanges(outside);
      expect(result.success).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("hasUncommittedWork", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-git-work-"));
    git(dir, "init -q");
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, "add .");
    git(dir, "-c user.email=t@t.co -c user.name=T commit -qm init");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("ignores untracked sandbox placeholders", () => {
    execSync("mkfifo .gitconfig", { cwd: dir });
    writeFileSync(join(dir, ".bashrc"), "");
    expect(hasUncommittedWork(dir)).toEqual({ success: true, dirty: false });
  });

  test("counts tracked edits, staged edits, and real new files, from any subdirectory", () => {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "new.txt"), "x\n");
    expect(hasUncommittedWork(join(dir, "sub"))).toEqual({ success: true, dirty: true });
    rmSync(join(dir, "new.txt"));

    writeFileSync(join(dir, "a.txt"), "v2\n");
    expect(hasUncommittedWork(dir)).toEqual({ success: true, dirty: true });
    git(dir, "add a.txt");
    expect(hasUncommittedWork(dir)).toEqual({ success: true, dirty: true });
  });

  test("reports a failure outside a git repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "devintern-not-git-"));
    try {
      expect(hasUncommittedWork(outside).success).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("switchBackKeepingWork", () => {
  let dir: string;
  const commit = (msg: string) => git(dir, `-c user.email=t@t.co -c user.name=T commit -qm ${msg}`);
  const skill = () => join(dir, ".claude", "skills", "foo", "SKILL.md");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-switch-back-"));
    git(dir, "init -q -b pr");
    writeFileSync(join(dir, "a.txt"), "base\n");
    writeFileSync(join(dir, "b.txt"), "1\n2\n3\n4\n5\n");
    git(dir, "add .");
    commit("init");
    // `other` tracks a file at a path the sandbox excludes file hides.
    git(dir, "checkout -q -b other");
    mkdirSync(join(dir, ".claude", "skills", "foo"), { recursive: true });
    writeFileSync(skill(), "tracked\n");
    writeFileSync(join(dir, "a.txt"), "other\n");
    git(dir, "add .");
    commit("other");
    git(dir, "checkout -q pr");
    // What worktree setup does: a per-worktree excludes file hiding the path.
    writeFileSync(join(dir, ".git", "sandbox-exclude"), "/.claude/skills\n");
    git(dir, "config extensions.worktreeConfig true");
    git(dir, `config --worktree core.excludesFile ${join(dir, ".git", "sandbox-exclude")}`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("never overwrites a real file the sandbox excludes file hides", () => {
    // The agent drifted to `pr` (wrong branch) and wrote a real skill there;
    // switching "back" to `other`, which tracks that path, must not clobber it.
    mkdirSync(join(dir, ".claude", "skills", "foo"), { recursive: true });
    writeFileSync(skill(), "REAL\n");

    const result = switchBackKeepingWork(dir, "other");

    expect(result.success).toBe(true);
    expect(result.stashed).toBe(true);
    // The pop cannot land over the tracked file, so the work stays stashed.
    expect(result.restored).toBe(false);
    expect(git(dir, "branch --show-current").trim()).toBe("other");
    expect(git(dir, "show stash@{0}^3:.claude/skills/foo/SKILL.md")).toBe("REAL\n");
  });

  test("stashes and re-applies real work when the plain checkout is refused", () => {
    git(dir, "checkout -q other");
    rmSync(join(dir, ".claude"), { recursive: true });
    git(dir, "checkout -q -b drift");
    git(dir, "rm -q -r --cached .claude");
    writeFileSync(join(dir, "b.txt"), "one\n2\n3\n4\n5\n");
    git(dir, "add b.txt");
    commit("drift");
    // A real hidden file plus a tracked edit that blocks the checkout (b.txt
    // differs between the branches) but re-applies cleanly on `pr`.
    mkdirSync(join(dir, ".claude", "skills", "bar"), { recursive: true });
    writeFileSync(join(dir, ".claude", "skills", "bar", "SKILL.md"), "NEW\n");
    writeFileSync(join(dir, "b.txt"), "one\n2\n3\n4\nfive\n");

    const result = switchBackKeepingWork(dir, "pr");

    expect(result).toEqual({ success: true, stashed: true, restored: true, error: undefined });
    expect(git(dir, "branch --show-current").trim()).toBe("pr");
    expect(readFileSync(join(dir, ".claude", "skills", "bar", "SKILL.md"), "utf8")).toBe("NEW\n");
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("1\n2\n3\n4\nfive\n");
    expect(git(dir, "stash list")).toBe("");
  });

  test("reports work left in the stash when the retry fails and the pop back fails", () => {
    // A git shim whose `stash pop` fails: the only way to reach this path,
    // since nothing changes between the push and the pop.
    const shimDir = mkdtempSync(join(tmpdir(), "devintern-git-shim-"));
    const realGit = execSync("command -v git", { encoding: "utf8", shell: "/bin/sh" }).trim();
    writeFileSync(
      join(shimDir, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = pop ] && { echo "pop refused" >&2; exit 1; }; done\nexec ${realGit} "$@"\n`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    writeFileSync(join(dir, "a.txt"), "work\n");
    try {
      process.env.PATH = `${shimDir}:${savedPath}`;
      const result = switchBackKeepingWork(dir, "missing-branch");
      expect(result.success).toBe(false);
      expect(result.stashed).toBe(true);
      expect(result.restored).toBe(false);
      expect(result.error).toContain("pop refused");
    } finally {
      process.env.PATH = savedPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
    expect(git(dir, "stash list")).toContain("devintern: switch back to missing-branch");
  });

  test("restores work when the retry fails and the pop back succeeds", () => {
    writeFileSync(join(dir, "a.txt"), "work\n");

    const result = switchBackKeepingWork(dir, "missing-branch");

    expect(result.success).toBe(false);
    expect(result.stashed).toBe(true);
    expect(result.restored).toBe(true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("work\n");
    expect(git(dir, "stash list")).toBe("");
  });

  test("leaves an older unrelated stash alone when there is nothing to stash", () => {
    writeFileSync(join(dir, "a.txt"), "old work\n");
    git(dir, "stash -q");

    const result = switchBackKeepingWork(dir, "missing-branch");

    expect(result.success).toBe(false);
    expect(result.stashed).toBe(false);
    expect(git(dir, "stash list").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("base\n");
  });
});
