import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AUTOMATION_TRIAL_ENV } from "../src/lib/automation/trial-env";
import { ArtifactStore } from "../src/lib/artifacts/store";
import { PRManager } from "../src/lib/code-host";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { redactDiff } from "../src/lib/task/diff-redaction";
import { preserveUnfinishedWork } from "../src/lib/task/preserve-work";
import { describeTrialDiff, readTrialDiff, redactAndCut } from "../src/lib/task/trial-result";
import type { TrialDiff } from "../src/lib/task/trial-result";
import { executeGitCommand } from "../src/lib/utils/git-exec";
import { enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { workspaceDbPath } from "../src/lib/workspace/paths";

interface ParsedDiff {
  kind: string;
  files: { path: string; additions: number | null; patch?: string }[];
  totalFiles: number;
  cut: boolean;
}
// Loaded by path: the dashboard's `@/` imports do not resolve in this package's type check.
const PARSER = join(import.meta.dir, "../../dashboard-ui/src/lib/trial-diff.ts");
const { parseTrialDiff } = (await import(PARSER)) as {
  parseTrialDiff: (content: string) => ParsedDiff;
};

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

  test("the format does not follow the person's git configuration", () => {
    write("edited.txt", "after\n");
    write("größe.txt", "x\n");
    const plain = ok(readTrialDiff(repo, base)).text;
    expect(plain).toContain("diff --git a/größe.txt b/größe.txt");
    git("config", "diff.noprefix", "true");
    git("config", "diff.mnemonicPrefix", "true");
    git("config", "core.quotePath", "true");
    expect(ok(readTrialDiff(repo, base)).text).toBe(plain);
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

describe("the stored diff, read by the run page's parser", () => {
  /** What the artifact store keeps of `content`. */
  function store(content: string): string {
    const path = join(dir, "trial.diff");
    writeFileSync(path, content);
    const artifacts = new ArtifactStore(join(dir, "queue.db"), { root: join(dir, "artifacts") });
    try {
      const artifact = artifacts.add(
        { key: "trial-diff", path, title: "Diff", kind: "report", mediaType: "text/x-diff" },
        { scope: "test", runId: null, step: "trial", iteration: 1 },
        [dir],
      );
      return artifacts.read(artifact)!.toString("utf8");
    } finally {
      artifacts.close();
    }
  }

  /** The files of the artifact; fails when a hunk's lines do not add up to its header. */
  function stored() {
    const { title, content: described } = describeTrialDiff(ok(readTrialDiff(repo, base)));
    const content = store(described);
    // Already masked: the store's own pass has nothing left to change.
    expect(content).toBe(described);
    const parsed = parseTrialDiff(content);
    if (parsed.kind !== "files") throw new Error(parsed.kind);
    for (const { path, patch } of parsed.files) {
      let left = { old: 0, new: 0 };
      for (const line of patch?.trimEnd().split("\n") ?? []) {
        const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
        if (hunk) {
          expect(left, path).toEqual({ old: 0, new: 0 });
          left = { old: Number(hunk[1] ?? 1), new: Number(hunk[2] ?? 1) };
        } else if (left.old + left.new > 0 && !line.startsWith("\\")) {
          expect("+- ", `${path}: ${line}`).toContain(line[0]!);
          if (line[0] !== "+") left.old--;
          if (line[0] !== "-") left.new--;
        }
      }
      expect(left, path).toEqual({ old: 0, new: 0 });
    }
    return { title, content, parsed, paths: parsed.files.map((file) => file.path) };
  }

  test("a file ending in a key without a value does not swallow the next file", () => {
    write("config.example", "A=1\nAPI_TOKEN=\n");
    write("deploy.ts", "deploy();\n");
    const { title, parsed, paths } = stored();
    expect(paths).toEqual(["config.example", "deploy.ts"]);
    expect(parsed).toMatchObject({ totalFiles: 2, cut: false });
    expect(parsed.files.map((file) => file.additions)).toEqual([2, 1]);
    expect(title).toBe("Trial diff (2 files)");
  });

  test("the line after a key stays, and a literal there is masked", () => {
    write("edited.txt", "const apiKey =\n  'old-literal';\n");
    git("commit", "-qam", "literal");
    base = git("rev-parse", "HEAD");
    write("edited.txt", "const apiKey =\n  'new literal';\n");
    write("call.ts", "const apiKey =\n    loadKey(env);\n");
    write("plain.yml", "password:\nhunter2\nsecret:\n  password: nested-value\n");
    write("sample.txt", "API_TOKEN=\nDEBUG=true\nAPI_KEY=\nOTHER=\n");
    const { content } = stored();
    expect(content).toContain("+const apiKey =\n+    loadKey(env);\n");
    expect(content).toContain(" const apiKey =\n-  [redacted];\n+  [redacted];\n");
    expect(content).toContain("+password:\n+[redacted]\n+secret:\n+  password: [redacted]\n");
    expect(content).toContain("+API_TOKEN=\n+DEBUG=true\n+API_KEY=\n+OTHER=\n");
  });

  test("a private key is masked line by line, also when only its body changed", () => {
    const pem = (body: string) =>
      `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
    write("edited.txt", `${pem("oldbody1\noldbody2")}end\n`);
    git("commit", "-qam", "key");
    base = git("rev-parse", "HEAD");
    write("edited.txt", `${pem("newbody1")}end\n`);
    write("z.txt", "z\n");
    const { content, paths } = stored();
    expect(paths).toEqual(["edited.txt", "z.txt"]);
    expect(content).not.toMatch(/oldbody|newbody|BEGIN/);
    expect(content).toContain("\n end\n");
  });

  test("a renamed file counts once, and a path that looks like an assignment is kept", () => {
    git("mv", "kept.txt", "moved.txt");
    write("token=a.txt", "x\n");
    const { title, parsed, paths } = stored();
    expect(paths).toEqual(["moved.txt", "token=a.txt"]);
    expect(parsed).toMatchObject({ totalFiles: 2 });
    expect(title).toBe("Trial diff (2 files)");
  });
});

describe("redactDiff", () => {
  test("masks the text around the files, one line at a time", () => {
    const diff = [
      "password=hunter2",
      "API_TOKEN=",
      "diff --git a/token=a.txt b/token=a.txt",
      "--- a/token=a.txt",
      "+++ b/token=a.txt",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "secret: trailing",
      "",
    ];
    const masked = [...diff];
    masked[0] = "password=[redacted]";
    masked[8] = "secret: [redacted]";
    expect(redactDiff(diff.join("\n"))).toBe(masked.join("\n"));
  });

  test("keeps the no-newline marker inside a changed private key", () => {
    const diff = [
      "diff --git a/k b/k",
      "@@ -1,3 +1,3 @@",
      " -----BEGIN PRIVATE KEY-----",
      "-oldbody",
      "------END PRIVATE KEY-----",
      "\\ No newline at end of file",
      "+newbody",
      "+-----END PRIVATE KEY-----",
    ].join("\n");
    const masked = redactDiff(diff);
    expect(masked).not.toMatch(/oldbody|newbody/);
    expect(masked.split("\n").map((line) => line[0])).toEqual([..."d@ --\\++"]);
    expect(redactDiff(masked)).toBe(masked);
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
  function record(env: Record<string, string>): { key: string; content: string }[] {
    const lib = join(import.meta.dir, "..", "src", "lib");
    const script = join(dir, "record.ts");
    writeFileSync(
      script,
      `import { beginRun, getActiveRunContext } from "${lib}/state/run-recorder";
import { listRunArtifacts, readRunArtifact } from "${lib}/observability/task-artifacts";
import { beginTrialCapture, recordTrialResult } from "${lib}/task/trial-result";
import { writeFileSync } from "fs";
beginRun({ origin: "manual", automationId: "a", taskKey: "try", trial: true });
const run = getActiveRunContext();
if (!run) throw new Error("no active run");
await beginTrialCapture("main");
writeFileSync("config.example", "A=1\\nAPI_TOKEN=\\n");
writeFileSync("deploy.ts", "deploy();\\n");
writeFileSync("mid.yml", "password:\\n  other: 1\\nx: 2\\n");
writeFileSync(".npmrc", "hidden\\n");
await recordTrialResult();
const db = process.env.WEBHOOK_QUEUE_DB;
const kept = listRunArtifacts(db, run.id).map(({ id, key }) => ({
  key,
  content: readRunArtifact(db, run.id, id).content,
}));
console.log("KEPT " + JSON.stringify(kept));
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

  test("keeps the diff of a repository run, every file as the run page reads it", () => {
    const kept = record({ DEVINTERN_WORKSPACE_REPO: "web" });
    expect(kept.map((item) => item.key)).toEqual(["trial-diff"]);
    const parsed = parseTrialDiff(kept[0]!.content);
    expect(parsed).toMatchObject({ kind: "files", totalFiles: 4, cut: false });
    expect(parsed.files.map((file) => [file.path, file.additions])).toEqual([
      [".npmrc", null],
      ["config.example", 2],
      ["deploy.ts", 1],
      ["mid.yml", 3],
    ]);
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
