import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { confidentialPushHold } from "../src/lib/agent/confidential-push-hold";
import { buildGitHookFixPrompt } from "../src/lib/agent/git-hook-fixer";
import { PRManager } from "../src/lib/code-host";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { isConfidentialTask, storedTicketTitle } from "../src/lib/task/confidential";
import { preserveUnfinishedWork } from "../src/lib/task/preserve-work";
import { Utils } from "../src/lib/utils";
import { worktreeKeepReason } from "../src/lib/utils/worktree-keep";
import { deriveInjectedTaskKey, enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import type { Task } from "../src/types/task-tracker";

const SECRET = "Auth bypass in password reset";

function task(overrides: Partial<Task> = {}): Task {
  return {
    key: "SEC-1",
    summary: SECRET,
    issueType: "Bug",
    status: "To Do",
    reporter: "someone",
    created: "",
    updated: "",
    labels: [],
    components: [],
    fixVersions: [],
    raw: {},
    ...overrides,
  };
}

const confidentialTask = () => task({ labels: ["Confidential"] });

describe("confidential signal", () => {
  test("a label or a title tag marks a task, case-insensitively", () => {
    expect(isConfidentialTask(confidentialTask(), {})).toBe(true);
    expect(isConfidentialTask(task({ summary: `[security] ${SECRET}` }), {})).toBe(true);
    expect(isConfidentialTask(task({ summary: `${SECRET} [Confidential]` }), {})).toBe(true);
    expect(isConfidentialTask(task({ labels: ["security"] }), {})).toBe(false);
    expect(isConfidentialTask(task(), {})).toBe(false);
  });

  test("labels and tags are configurable, and an empty value turns one off", () => {
    const env = { CONFIDENTIAL_LABELS: "embargo", CONFIDENTIAL_TITLE_TAGS: "" };
    expect(isConfidentialTask(task({ labels: ["Embargo"] }), env)).toBe(true);
    expect(isConfidentialTask(confidentialTask(), env)).toBe(false);
    expect(isConfidentialTask(task({ summary: "[Security] x" }), env)).toBe(false);
  });

  test("the title stored with a run is neutral when confidential, and left out for markdown", () => {
    expect(storedTicketTitle(task(), false, {})).toBe(SECRET);
    expect(storedTicketTitle(task(), true, {})).toBeUndefined();
    for (const markdown of [false, true]) {
      expect(storedTicketTitle(confidentialTask(), markdown, {})).toBe("Confidential change");
      expect(storedTicketTitle(task({ summary: `[Security] ${SECRET}` }), markdown, {})).toBe(
        "Confidential change",
      );
    }
  });

  test("an ad-hoc task key, which names the branch, drops a confidential title", () => {
    expect(deriveInjectedTaskKey(`[Security] ${SECRET}`, () => false)).toBe("local-task");
    expect(deriveInjectedTaskKey(`[Security] ${SECRET}`, (key) => key === "local-task")).toBe(
      "local-task-2",
    );
    expect(deriveInjectedTaskKey("Fix typo", () => false)).toBe("local-fix-typo");
  });
});

describe("ad-hoc key with tags configured only for the run", () => {
  let dir: string;
  let store: InjectedTaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "confidential-enqueue-"));
    store = new InjectedTaskStore(workspaceDbPath(dir));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function configure(extra: string): void {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]\ntracker = "linear"\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n${extra}`,
    );
  }

  const keyFor = (team?: string) =>
    enqueueInjectedTask(store, dir, {
      repo: "app",
      title: `[Embargo] ${SECRET}`,
      body: "",
      ...(team ? { team } : {}),
    }).task.taskKey;

  const TAGS = "CONFIDENTIAL_TITLE_TAGS=[Embargo]\n";
  const INLINE_TAGS = 'CONFIDENTIAL_TITLE_TAGS = "[Embargo]"\n';

  test("an unconfigured tag leaves the title in the key", () => {
    configure("");
    expect(keyFor()).toStartWith("local-embargo-auth-bypass");
  });

  test("workspace .env", () => {
    configure("");
    writeFileSync(join(dir, ".env"), TAGS);
    expect(keyFor()).toBe("local-task");
  });

  test("repo env_file", () => {
    configure('env_file = "app.env"\n');
    writeFileSync(join(dir, "app.env"), TAGS);
    expect(keyFor()).toBe("local-task");
  });

  test("inline [repos.env]", () => {
    configure(`[repos.env]\n${INLINE_TAGS}`);
    expect(keyFor()).toBe("local-task");
  });

  test("the credential team's env", () => {
    configure(`[[teams]]\nname = "sec"\ntracker = "linear"\n[teams.env]\n${INLINE_TAGS}`);
    expect(keyFor("sec")).toBe("local-task");
  });

  test("settings that cannot be read drop the title", () => {
    writeFileSync(join(dir, "workspace.toml"), "not toml [");
    expect(keyFor()).toBe("local-task");
  });
});

describe("PR text", () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;

  beforeEach(() => {
    process.env.GITHUB_TOKEN = "test-token";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  });

  async function createdPr(source: Task) {
    const requests: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(
        JSON.stringify({ html_url: "https://github.com/owner/repo/pull/7", number: 7 }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const manager = new PRManager();
    manager.detectRepository = async () => ({
      platform: "github",
      provider: "github",
      projectPath: "owner/repo",
      repository: "owner/repo",
      instanceUrl: "https://github.com",
    });
    await manager.createPullRequest(
      source,
      "feature/sec-1",
      "main",
      "## Why\nThe reset token was guessable.",
      { labels: [], openReviewFindings: "- token still guessable", artifactComment: "evidence" },
    );
    return { requests, pr: JSON.parse(requests[0]!.body) as { title: string; body: string } };
  }

  test("a confidential task's PR names only the key", async () => {
    const { requests, pr } = await createdPr(confidentialTask());
    expect(pr.title).toBe("[SEC-1] Confidential change");
    expect(pr.body).toContain("Task SEC-1 is confidential");
    const sent = JSON.stringify(requests);
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain("guessable");
    expect(sent).not.toContain("evidence");
  });

  test("a normal task's PR carries the title and the implementation summary", async () => {
    const { pr } = await createdPr(task());
    expect(pr.title).toBe(`[SEC-1] ${SECRET}`);
    expect(pr.body).toContain(`Task SEC-1: ${SECRET}`);
    expect(pr.body).toContain("The reset token was guessable.");
  });

  test("a try task's PR leaves the key out of the title and Why", async () => {
    const raw = { frontmatter: { sample: "devintern-try" } };
    const { pr } = await createdPr(task({ raw }));
    expect(pr.title).toBe(SECRET);
    expect(pr.body).toStartWith(`## Why\n\n${SECRET}\n`);
    expect(pr.body).toEndWith("from SEC-1");
    const confidential = await createdPr(task({ raw, labels: ["Confidential"] }));
    expect(confidential.pr.title).toBe("[SEC-1] Confidential change");
    expect(JSON.stringify(confidential.requests)).not.toContain(SECRET);
  });

  test("a key that only looks like a try task's keeps the prefix", async () => {
    for (const raw of [{ frontmatter: { sample: "devintern" } }, { frontmatter: {} }, null]) {
      const { pr } = await createdPr(task({ key: "try-1-fix", raw }));
      expect(pr.title).toBe(`[try-1-fix] ${SECRET}`);
      expect(pr.body).toContain(`Task try-1-fix: ${SECRET}`);
    }
  });
});

describe("unfinished confidential delivery", () => {
  const blocked = '<!-- devintern:outcome status=blocked reason="tests fail" -->';

  test("a blocked run is not pushed unless the repository is private", async () => {
    const hold = (visibility: "public" | "private" | undefined, output = blocked) =>
      confidentialPushHold(confidentialTask(), output, async () => visibility);
    expect(await hold("public")).toContain("public repository: the branch was not pushed");
    expect(await hold(undefined)).toContain("could not be confirmed private");
    expect(await hold("private")).toBeUndefined();
    expect(await hold("public", "All done.")).toBeUndefined();
    expect(await confidentialPushHold(task(), blocked, async () => "public")).toBeUndefined();
  });

  test("the push-hook fixer is told not to push", () => {
    const prompt = buildGitHookFixPrompt("push", { hookError: "lint" }, undefined, "confidential");
    expect(prompt).toContain("git push origin HEAD --dry-run");
    expect(prompt).toContain("Do not push");
    expect(buildGitHookFixPrompt("push", { hookError: "lint" })).not.toContain("--dry-run");
  });
});

describe("commits and branches", () => {
  let root: string;
  let origin: string;
  let base: string;

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    }
    return result.stdout.toString().trim();
  }

  const subjects = (cwd: string, ref = "HEAD") => git(cwd, "log", "--format=%s", ref).split("\n");

  /** A fleet-style task worktree on its feature branch. */
  function taskWorktree(name = "run1", branch = "feature/sec-1"): string {
    const path = join(root, "worktrees", name);
    git(base, "worktree", "add", "-q", "-b", branch, path, "main");
    return path;
  }

  function change(cwd: string, file: string, commitMessage?: string): void {
    writeFileSync(join(cwd, file), `${file}\n`);
    if (!commitMessage) return;
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", commitMessage);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "confidential-"));
    origin = join(root, "origin.git");
    base = join(root, "base");
    mkdirSync(join(root, "worktrees"));
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, base);
    git(base, "config", "user.name", "Test");
    git(base, "config", "user.email", "test@example.com");
    git(base, "config", "commit.gpgsign", "false");
    change(base, "README.md", "seed");
    git(base, "push", "-q", "origin", "HEAD:main");
    // A local commit on the base that origin lacks must never be rewritten.
    change(base, "local.txt", "local base commit");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Run the pipeline's commit step in `tree`. It works in the process cwd,
   * which tests may not change, so it runs in a child started there.
   */
  function runCommitStep(tree: string, source: Task): void {
    const finalize = join(import.meta.dir, "../src/lib/agent/run-harness-finalize.ts");
    const context = {
      enableGit: true,
      taskKey: source.key,
      taskSummary: source.summary,
      task: source,
      prTargetBranch: "main",
      hookRetries: 0,
    };
    const script = `
      const { commitImplementation } = await import(${JSON.stringify(finalize)});
      const { runContext } = await import(${JSON.stringify(join(import.meta.dir, "../src/lib/cli/context.ts"))});
      runContext.options = { verbose: false };
      const ok = await commitImplementation({ context: ${JSON.stringify(context)}, output: "" });
      process.exit(ok ? 0 : 1);
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: tree,
      env: process.env,
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  }

  /** The agent commits once itself and leaves one change for DevIntern. */
  function deliver(source: Task): string {
    const tree = taskWorktree();
    change(tree, "agent.txt", `fix: ${SECRET}`);
    change(tree, "fix.txt");
    runCommitStep(tree, source);
    return tree;
  }

  test("a confidential task's commits, including the agent's own, name only the key", () => {
    const tree = deliver(confidentialTask());
    expect(subjects(tree)).toEqual([
      "feat: implement SEC-1",
      "feat: implement SEC-1",
      "local base commit",
      "seed",
    ]);
    expect(git(tree, "log", "--format=%B")).not.toContain(SECRET);
    expect(git(tree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(tree, "agent.txt"))).toBe(true);

    // A later fix round (verify or review) is rewritten too.
    change(tree, "round2.txt", `fix(review): ${SECRET}`);
    change(tree, "round3.txt");
    runCommitStep(tree, confidentialTask());
    expect(git(tree, "log", "--format=%B")).not.toContain(SECRET);
    expect(subjects(tree)).toHaveLength(6);
  });

  test("a normal task's commits are unchanged", () => {
    const tree = deliver(task());
    expect(subjects(tree).slice(0, 2)).toEqual([
      `feat: implement SEC-1 - ${SECRET}`,
      `fix: ${SECRET}`,
    ]);
  });

  const preserve = (cwd: string, visibility: "public" | "private" | undefined) =>
    preserveUnfinishedWork({
      taskKey: "SEC-1",
      runId: 4,
      resumable: true,
      cwd,
      confidential: { baseBranch: "main", visibility: async () => visibility },
    });

  const onOrigin = () => git(base, "ls-remote", "--heads", "origin", "refs/heads/feature/sec-1");

  test("an unfinished run on a public repository stays local and can be resumed", async () => {
    const tree = taskWorktree();
    change(tree, "agent.txt", `fix: ${SECRET}`);
    change(tree, "unfinished.txt");

    const preserved = await preserve(tree, "public");

    expect(preserved.kind).toBe("kept");
    expect(preserved.note).toContain("branch 'feature/sec-1' was not pushed");
    expect(preserved.note).toContain("devintern worker add --resume SEC-1");
    expect(onOrigin()).toBe("");
    expect(await worktreeKeepReason(tree)).toContain("public repository");
    expect(subjects(tree).slice(0, 2)).toEqual([
      "wip(SEC-1): preserve unfinished work from run #4",
      "feat: implement SEC-1",
    ]);

    // The re-run gets a fresh worktree and takes the branch over.
    const next = join(root, "worktrees", "run2");
    git(base, "worktree", "add", "-q", "--detach", next, "main");
    const resumed = await Utils.continueFeatureBranch("feature/sec-1", {
      cwd: next,
      ownedWorktreeRoot: join(root, "worktrees"),
    });
    expect(resumed.success).toBe(true);
    expect(readFileSync(join(next, "unfinished.txt"), "utf8")).toBe("unfinished.txt\n");
  });

  test("unknown visibility is treated as public", async () => {
    const tree = taskWorktree();
    change(tree, "unfinished.txt");
    const preserved = await preserve(tree, undefined);
    expect(preserved.note).toContain("could not be confirmed private");
    expect(onOrigin()).toBe("");
  });

  test("a private repository is pushed, with neutral messages", async () => {
    const tree = taskWorktree();
    change(tree, "agent.txt", `fix: ${SECRET}`);
    const preserved = await preserve(tree, "private");
    expect(preserved.kind).toBe("pushed");
    expect(onOrigin()).not.toBe("");
    expect(git(origin, "log", "--format=%B", "feature/sec-1")).not.toContain(SECRET);
  });

  test("a normal task's unfinished work is pushed as before", async () => {
    const tree = taskWorktree();
    change(tree, "agent.txt", `fix: ${SECRET}`);
    const preserved = await preserveUnfinishedWork({ taskKey: "SEC-1", cwd: tree });
    expect(preserved.kind).toBe("pushed");
    expect(subjects(origin, "feature/sec-1")[0]).toBe(`fix: ${SECRET}`);
  });
});
