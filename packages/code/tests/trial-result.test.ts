import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AUTOMATION_TRIAL_ENV } from "../src/lib/automation/trial-env";
import { PRManager } from "../src/lib/code-host";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { preserveUnfinishedWork } from "../src/lib/task/preserve-work";
import { describeTrialDiff, readTrialDiff, redactAndCut } from "../src/lib/task/trial-result";
import type { TrialDiff } from "../src/lib/task/trial-result";
import { executeGitCommand } from "../src/lib/utils/git-exec";
import { enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let dir: string;
let repo: string;
let base: string;

function git(...args: string[]): string {
  const run = Bun.spawnSync(
    ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

const write = (name: string, content: string) => writeFileSync(join(repo, name), content);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trial-result-"));
  repo = join(dir, "repo");
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  write("kept.txt", "one\n");
  write("edited.txt", "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function ok(diff: TrialDiff): Extract<TrialDiff, { ok: true }> {
  if (!diff.ok) throw new Error(diff.error);
  return diff;
}

describe("readTrialDiff", () => {
  test("covers commits, uncommitted edits and new files, and leaves the worktree as it was", () => {
    write("committed.txt", "from a commit\n");
    git("add", ".");
    git("commit", "-qm", "work");
    write("edited.txt", "after\n");
    write("new.txt", "never added\n");
    const status = git("status", "--porcelain");

    const diff = ok(readTrialDiff(repo, base));
    expect(diff).toMatchObject({ cut: false, files: 3 });
    expect(diff.text).toContain("+from a commit");
    expect(diff.text).toContain("-before\n+after");
    expect(diff.text).toContain("+never added");
    expect(git("status", "--porcelain")).toBe(status);
    expect(describeTrialDiff(diff).title).toBe("Trial diff (3 files)");
  });

  test("includes a same-size edit made in the second the index was written", () => {
    const second = new Date("2020-01-01T00:00:00Z");
    git("config", "core.trustctime", "false");
    utimesSync(join(repo, "edited.txt"), second, second);
    git("update-index", "--refresh");
    utimesSync(join(repo, ".git/index"), second, second);
    write("edited.txt", "BEFORE\n");
    utimesSync(join(repo, "edited.txt"), second, second);

    expect(ok(readTrialDiff(repo, base)).text).toContain("-before\n+BEFORE");
  });

  test("names credential files without their content and redacts known secrets", () => {
    write(".env", "API_KEY=do-not-show\n");
    write("config.txt", `token=${TOKEN}\n`);
    const diff = ok(readTrialDiff(repo, base));
    expect(diff.files).toBe(2);
    expect(diff.text).toContain("  .env\n");
    expect(diff.text).not.toContain("do-not-show");
    expect(diff.text).toContain("config.txt");
    expect(diff.text).not.toContain(TOKEN);
  });

  test("a committed credential file is withheld too", () => {
    write(".env", "API_KEY=do-not-show\n");
    git("add", "-f", ".env");
    git("commit", "-qm", "oops");
    const diff = ok(readTrialDiff(repo, base));
    expect(diff.text).toContain("  .env\n");
    expect(diff.text).not.toContain("do-not-show");
  });

  test("says when a diff was cut", () => {
    write("big.txt", "a line of text\n".repeat(2000));
    const diff = ok(readTrialDiff(repo, base, 1000));
    expect(diff.cut).toBe(true);
    expect(Buffer.byteLength(diff.text)).toBeLessThanOrEqual(1000);
    const described = describeTrialDiff(diff);
    expect(described.title).toBe("Trial diff (1 file, cut)");
    expect(described.content).toStartWith("[This diff was cut");
  });

  test("a diff past git's output buffer is kept as far as it was read", () => {
    write("huge.txt", "a line of text for the buffer\n".repeat(400_000));
    const diff = ok(readTrialDiff(repo, base));
    expect(diff.cut).toBe(true);
    expect(diff.text).toContain("+a line of text");
  });

  test("tells no changes from a diff that could not be read", () => {
    expect(describeTrialDiff(readTrialDiff(repo, base)).title).toBe("Trial diff (no changes)");
    const missing = readTrialDiff(repo, "0".repeat(40));
    expect(missing.ok).toBe(false);
    expect(describeTrialDiff(missing).title).toBe("Trial diff (not available)");
  });
});

describe("redactAndCut", () => {
  test("cuts at a line, or inside one too long to keep, never inside a character", () => {
    expect(redactAndCut("one\ntwo\nthree\n", 9)).toEqual({ text: "one\ntwo\n", cut: true });
    expect(redactAndCut("ééé", 3)).toEqual({ text: "é", cut: true });
    expect(redactAndCut("short", 9)).toEqual({ text: "short", cut: false });
  });

  test("a secret at the cut does not survive in part", () => {
    const { text } = redactAndCut(`x ${TOKEN}`, 12);
    expect(text).not.toContain("ghp_a1");
  });
});

describe("recording a trial's result", () => {
  // Paths, env and the active run are per process, so each case gets its own.
  function record(env: Record<string, string>): string[] {
    const lib = join(import.meta.dir, "..", "src", "lib");
    const script = join(dir, "record.ts");
    writeFileSync(
      script,
      `import { beginRun, getActiveRunContext } from "${lib}/state/run-recorder";
import { RunArtifactRegistry } from "${lib}/artifacts/registry";
import { beginTrialCapture, recordTrialResult } from "${lib}/task/trial-result";
import { writeFileSync } from "fs";
beginRun({ origin: "manual", automationId: "a", taskKey: "try", trial: true });
if (!getActiveRunContext()) throw new Error("no active run");
await beginTrialCapture("main");
writeFileSync("new.txt", "new\\n");
await recordTrialResult();
const kept = new RunArtifactRegistry(process.cwd(), process.cwd()).list();
console.log("KEPT " + JSON.stringify(kept.map((item) => item.key)));
`,
    );
    const { DEVINTERN_WORKSPACE_REPO: _repo, ...inherited } = process.env;
    const run = Bun.spawnSync([process.execPath, script], {
      cwd: repo,
      env: {
        ...inherited,
        DEVINTERN_OUTPUT_DIR: join(dir, "output"),
        DEVINTERN_WORKSPACE_DIR: join(dir, "workspace"),
        WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
        ...env,
      },
    });
    const line = /^KEPT (.*)$/m.exec(run.stdout.toString());
    if (!line) throw new Error(run.stdout.toString() + run.stderr.toString());
    return JSON.parse(line[1]!);
  }

  test("keeps the diff of a repository run", () => {
    expect(record({ DEVINTERN_WORKSPACE_REPO: "web" })).toEqual(["trial-diff"]);
  });

  test("does not diff a versioned workspace home for an automation without a repo", () => {
    expect(record({})).toEqual([]);
  });
});

describe("inside a trial", () => {
  const saved = process.env[AUTOMATION_TRIAL_ENV];
  beforeEach(() => {
    process.env[AUTOMATION_TRIAL_ENV] = "1";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[AUTOMATION_TRIAL_ENV];
    else process.env[AUTOMATION_TRIAL_ENV] = saved;
  });

  function addOrigin(): string {
    const origin = join(dir, "origin.git");
    Bun.spawnSync(["git", "init", "-q", "--bare", origin]);
    git("remote", "add", "origin", origin);
    return origin;
  }
  const remoteHeads = () => git("ls-remote", "--heads", "origin");

  test("git pushes are refused, a dry run is not", async () => {
    addOrigin();
    const pushed = await executeGitCommand(["push", "origin", "main"], { cwd: repo });
    expect(pushed).toMatchObject({ success: false, error: "A trial run does not push." });
    expect(remoteHeads()).toBe("");
    const dry = await executeGitCommand(["push", "--dry-run", "origin", "main"], { cwd: repo });
    expect(dry.success).toBe(true);
  });

  test("unfinished work is not pushed", async () => {
    addOrigin();
    git("checkout", "-qb", "feature/try");
    write("half.txt", "half\n");
    const preserved = await preserveUnfinishedWork({ taskKey: "try", cwd: repo });
    expect(preserved.kind).not.toBe("pushed");
    expect(remoteHeads()).toBe("");
  });

  test("no pull request is created", async () => {
    const result = await new PRManager().createPullRequest(
      { key: "T-1", summary: "t" } as never,
      "feature/try",
      "main",
      "",
    );
    expect(result).toMatchObject({ success: false, permanent: true });
  });

  test("no task is delegated or re-queued", () => {
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      const request = { repo: "web", title: "More work", body: "b" };
      expect(() => enqueueInjectedTask(store, dir, request)).toThrow("trial run cannot delegate");
      expect(existsSync(join(dir, "injected"))).toBe(false);
      expect(() => store.requeueSettled("local-x")).toThrow("trial run cannot delegate");
    } finally {
      store.close();
    }
  });
});
