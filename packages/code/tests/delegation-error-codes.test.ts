/**
 * Machine-readable failures of the delegation and queue commands: every
 * `--json` failure prints one object on stdout with `errorCode` and
 * `nextSteps`, existing fields stay unchanged, and the registry, the commands,
 * and the docs table agree.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  byClosestMatch,
  commandWithFlag,
  ERROR_CODES,
  harnessPausedSteps,
} from "../src/lib/cli/error-codes";
import type { StepContext } from "../src/lib/cli/error-codes";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { runWorkerCancel } from "../src/lib/workspace/cancel-command";
import { runWorkerHarnessCommand } from "../src/lib/workspace/harness-command";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { runWorkerTaskCommand } from "../src/lib/workspace/task-command";
import { waitEndDetails } from "../src/lib/workspace/task-wait";
import { runWorkerWait, WAIT_USAGE_EXIT_CODE } from "../src/lib/workspace/wait-command";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

type NextStepJson = { id: string; message: string; command: string };
type FailureJson = Record<string, unknown> & { errorCode: string; nextSteps: NextStepJson[] };

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    options: { log: (message: string) => out.push(message), error: (m: string) => err.push(m) },
    /** The single stdout line, parsed. */
    json(): FailureJson {
      expect(out).toHaveLength(1);
      return JSON.parse(out[0]!) as FailureJson;
    },
  };
}

const savedSkipLicense = process.env.DEVINTERN_SKIP_LICENSE_CHECK;

describe("delegation command failures under --json", () => {
  let dir: string;
  let configPath: string;
  let store: InjectedTaskStore;

  beforeEach(() => {
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
    dir = mkdtempSync(join(tmpdir(), "delegation-errors-"));
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, WORKSPACE_TOML);
    store = new InjectedTaskStore(workspaceDbPath(dir));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (savedSkipLicense === undefined) delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    else process.env.DEVINTERN_SKIP_LICENSE_CHECK = savedSkipLicense;
  });

  function enqueue(taskKey: string) {
    return store.enqueue({
      taskKey,
      repo: "backend",
      title: taskKey,
      body: "",
      taskFile: join(dir, `${taskKey}.md`),
    }).task;
  }

  test("worker add: an unknown repo names the closest match in a runnable retry", async () => {
    const cap = capture();
    const args = ["--workspace", configPath, "--repo", "bakend", "--title", "Fix it", "--json"];
    expect(await runWorkerAdd(args, cap.options)).toBe(1);
    const document = cap.json();
    expect(document.error).toBe('Unknown repo "bakend".');
    expect(document.errorCode).toBe("unknown_repo");
    expect(document.nextSteps[0]).toEqual({
      id: "retry-repo",
      message: expect.stringContaining('"backend"'),
      command: `devintern worker add --workspace ${configPath} --repo backend --title 'Fix it' --json`,
    });
    expect(document.nextSteps.map((step) => step.command)).toContainEqual(
      expect.stringContaining("--repo web"),
    );
    // Human text keeps going to stderr.
    expect(cap.err.join("\n")).toContain("Valid repos: backend, web");
  });

  test("worker add: no retry command repeats a brief read from stdin", async () => {
    for (const repoArgs of [["--repo", "bakend"], []]) {
      const cap = capture();
      let stdinReads = 0;
      const args = [
        "--workspace",
        configPath,
        ...repoArgs,
        "--title",
        "Fix it",
        "--body-file",
        "-",
        "--json",
      ];
      const options = {
        ...cap.options,
        readStdin: () => {
          stdinReads += 1;
          return "brief";
        },
      };
      expect(await runWorkerAdd(args, options)).toBe(1);
      const document = cap.json();
      expect(document.errorCode).toBe(repoArgs.length > 0 ? "unknown_repo" : "invalid_arguments");
      // Run as written, `--body-file -` would hang on stdin or enqueue an empty brief.
      expect(document.nextSteps.filter((step) => step.command.includes("--body-file -"))).toEqual(
        [],
      );
      expect(document.nextSteps).toEqual([]);
      expect(cap.err.join("\n")).toContain("Valid repos: backend, web");
      expect(stdinReads).toBe(0);
    }
  });

  test("worker add: a retry keeps a brief read from a file", async () => {
    const cap = capture();
    const briefPath = join(dir, "brief.md");
    writeFileSync(briefPath, "brief");
    const args = ["--workspace", configPath, "--repo", "bakend", "--title", "Fix it"];
    expect(await runWorkerAdd([...args, "--body-file", briefPath, "--json"], cap.options)).toBe(1);
    expect(cap.json().nextSteps[0]?.command).toBe(
      `devintern worker add --workspace ${configPath} --repo backend --title 'Fix it' --body-file ${briefPath} --json`,
    );
  });

  test("worker add: invalid flags, an oversized body, and --wait without a worker", async () => {
    const badFlag = capture();
    expect(await runWorkerAdd(["--bogus", "--json"], badFlag.options)).toBe(1);
    expect(badFlag.json()).toMatchObject({
      errorCode: "invalid_arguments",
      nextSteps: [{ id: "help", command: "devintern worker add --help" }],
    });

    const tooLarge = capture();
    const big = ["--workspace", configPath, "--repo", "web", "--title", "Big"];
    expect(
      await runWorkerAdd([...big, "--body", "x".repeat(20_001), "--json"], tooLarge.options),
    ).toBe(1);
    expect(tooLarge.json()).toMatchObject({ errorCode: "body_too_large", nextSteps: [] });

    const noWorker = capture();
    expect(await runWorkerAdd([...big, "--wait", "--json"], noWorker.options)).toBe(1);
    const document = noWorker.json();
    expect(document.errorCode).toBe("no_worker");
    expect(document.nextSteps[0]?.command).toMatch(/devintern worker service (start|install)/);
  });

  test("worker add --resume of an unknown key is not_found", async () => {
    const cap = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--resume", "local-nope", "--json"],
        cap.options,
      ),
    ).toBe(1);
    expect(cap.json()).toMatchObject({
      error: 'No ad-hoc task "local-nope" in this workspace.',
      errorCode: "not_found",
      nextSteps: [
        { id: "list-tasks", command: `devintern worker queue --json --workspace ${configPath}` },
      ],
    });
  });

  test("worker add: a missing workspace is no_workspace", async () => {
    const cap = capture();
    const missing = join(dir, "nope", "workspace.toml");
    expect(
      await runWorkerAdd(["--workspace", missing, "--title", "x", "--json"], cap.options),
    ).toBe(1);
    expect(cap.json()).toMatchObject({ errorCode: "no_workspace" });
  });

  test("worker wait: unknown keys keep the existing fields and add the code", async () => {
    const cap = capture();
    expect(
      await runWorkerWait(["local-nope", "--workspace", configPath, "--json"], cap.options),
    ).toBe(WAIT_USAGE_EXIT_CODE);
    expect(cap.json()).toEqual({
      tasks: [],
      timedOut: false,
      unknown: ["local-nope"],
      error: "Unknown ad-hoc task key: local-nope",
      errorCode: "not_found",
      nextSteps: [
        expect.objectContaining({ command: expect.stringContaining("worker queue --json") }),
      ],
    });
  });

  test("worker task show: an unknown key prints a failure object and exits 1", async () => {
    const cap = capture();
    expect(
      await runWorkerTaskCommand(
        ["show", "local-nope", "--workspace", configPath, "--json"],
        cap.options,
      ),
    ).toBe(1);
    expect(cap.json()).toEqual({
      error: 'No ad-hoc task "local-nope" in this workspace.',
      errorCode: "not_found",
      nextSteps: [
        {
          id: "list-tasks",
          message: expect.any(String),
          command: `devintern worker queue --json --workspace ${configPath}`,
        },
      ],
    });
  });

  test("worker task update: a running task is not_pending and points to cancel", async () => {
    enqueue("local-busy");
    store.claimNext();
    const cap = capture();
    const args = ["update", "local-busy", "--title", "New", "--workspace", configPath, "--json"];
    expect(await runWorkerTaskCommand(args, cap.options)).toBe(1);
    const document = cap.json();
    // Existing fields are unchanged.
    expect(document).toMatchObject({ taskKey: "local-busy", outcome: "claimed_elsewhere" });
    expect(typeof document.message).toBe("string");
    expect(document.errorCode).toBe("not_pending");
    expect(document.nextSteps[0]).toMatchObject({
      id: "cancel-task",
      command: `devintern worker cancel local-busy --json --workspace ${configPath}`,
    });
  });

  test("worker task update: a settled task points to --resume", async () => {
    const task = enqueue("local-old");
    store.claimNext();
    store.finish(task.id, "failed", "boom");
    const cap = capture();
    const args = ["update", "local-old", "--title", "New", "--workspace", configPath, "--json"];
    expect(await runWorkerTaskCommand(args, cap.options)).toBe(1);
    const document = cap.json();
    expect(document).toMatchObject({ outcome: "already_finished", errorCode: "not_pending" });
    expect(document.nextSteps[0]?.command).toBe(
      `devintern worker add --resume local-old --json --workspace ${configPath}`,
    );
  });

  test("worker task update: a dependency cycle has its own code", async () => {
    enqueue("local-a");
    const dependent = capture();
    expect(
      await runWorkerTaskCommand(
        ["update", "local-a", "--after", "local-a", "--workspace", configPath, "--json"],
        dependent.options,
      ),
    ).toBe(1);
    expect(dependent.json()).toMatchObject({ errorCode: "invalid_arguments" });

    const cap = capture();
    expect(
      await runWorkerTaskCommand(
        ["update", "local-a", "--after", "local-nope", "--workspace", configPath, "--json"],
        cap.options,
      ),
    ).toBe(1);
    expect(cap.json()).toMatchObject({
      error: expect.stringContaining("unknown dependency local-nope"),
      errorCode: "unknown_dependency",
    });
  });

  test("worker cancel: an unknown key keeps {taskKey, outcome, message} and adds the code", async () => {
    const cap = capture();
    expect(
      await runWorkerCancel(["local-nope", "--workspace", configPath, "--json"], cap.options),
    ).toBe(1);
    const document = cap.json();
    expect(document).toMatchObject({ taskKey: "local-nope", outcome: "not_found" });
    expect(document.message).toContain("local-nope not found");
    expect(document.errorCode).toBe("not_found");
    expect(document.nextSteps[0]?.command).toBe(
      `devintern worker queue --json --workspace ${configPath}`,
    );
  });

  test("worker harness clear-limit: an unknown harness suggests the closest one", async () => {
    const cap = capture();
    expect(
      await runWorkerHarnessCommand(
        ["clear-limit", "codx", "--workspace", configPath, "--json"],
        cap.options,
      ),
    ).toBe(1);
    const document = cap.json();
    expect(document).toMatchObject({ harness: "codx", cleared: false });
    expect(document.error).toContain('unknown harness "codx"');
    expect(document.errorCode).toBe("unknown_harness");
    expect(document.nextSteps[0]?.command).toBe(
      `devintern worker harness clear-limit codex --json --workspace ${configPath}`,
    );
  });
});

describe("error-code next steps", () => {
  const ctx: StepContext = {
    workspaceDir: "/srv/ws",
    configPath: "/srv/ws/workspace.toml",
    home: "/home/someone",
  };

  test("harness_paused gives the reset time, a long enough wait, and clear-limit", () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const pause = { chain: ["claude-code", "codex"], untilMs: now + 3_600_000 };
    const details = waitEndDetails(
      { kind: "timeout", status: "pending", repo: "backend", error: "Timed out", lines: [] },
      ctx,
      ["local-a"],
      pause,
    );
    expect(details.errorCode).toBe("harness_paused");
    const steps = harnessPausedSteps(ctx, pause, ["local-a"], now);
    expect(steps[0]?.message).toContain("2026-12-03T11:00:00.000Z");
    expect(steps[0]?.command).toBe(
      "devintern worker wait local-a --timeout 7200 --json --workspace /srv/ws/workspace.toml",
    );
    expect(steps[1]?.command).toBe(
      "devintern worker harness clear-limit claude-code --json --workspace /srv/ws/workspace.toml",
    );
  });

  test("a stopped worker is no_worker; the service command names the workspace", () => {
    const details = waitEndDetails(
      { kind: "failed", reason: "worker_stopped", error: "stopped", lines: [] },
      { ...ctx, serviceInstalled: true },
      ["local-a"],
      null,
    );
    expect(details).toEqual({
      errorCode: "no_worker",
      nextSteps: [
        expect.objectContaining({
          id: "start-worker",
          command: "DEVINTERN_WORKSPACE_DIR=/srv/ws devintern worker service start",
        }),
      ],
    });
    const notInstalled = waitEndDetails(
      { kind: "failed", reason: "worker_stopped", error: "stopped", lines: [] },
      { ...ctx, serviceInstalled: false },
      ["local-a"],
      null,
    );
    expect(notInstalled.nextSteps[0]?.command).toContain("devintern worker service install");
  });

  test("closest match and flag replacement", () => {
    expect(byClosestMatch("bakend", ["web", "backend", "mobile"])[0]).toBe("backend");
    expect(byClosestMatch("web", ["backend", "website"])[0]).toBe("website");
    expect(
      commandWithFlag("devintern worker add", ["--repo=x", "--title", "A b"], "--repo", "y"),
    ).toBe("devintern worker add --repo y --title 'A b'");
    expect(commandWithFlag("devintern worker add", ["--title", "t"], "--team", "core")).toBe(
      "devintern worker add --title t --team core",
    );
  });
});

describe("error-code registry", () => {
  const root = join(import.meta.dir, "..");
  const registry = new Set(Object.keys(ERROR_CODES));

  test("every registry code appears in the docs table", () => {
    const docs = readFileSync(
      join(root, "..", "..", "docs", "code", "delegation-errors.md"),
      "utf8",
    );
    const documented = new Set(
      [...docs.matchAll(/^\| `([a-z_]+)` +\|/gm)].map((match) => match[1]!),
    );
    expect([...registry].filter((code) => !documented.has(code))).toEqual([]);
    expect([...documented].filter((code) => !registry.has(code))).toEqual([]);
  });

  test("every code the commands and MCP tools emit is in the registry", () => {
    const files = [
      ...["workspace", "mcp", "cli"].flatMap((folder) =>
        readdirSync(join(root, "src", "lib", folder))
          .filter((name) => name.endsWith(".ts"))
          .map((name) => join(root, "src", "lib", folder, name)),
      ),
      join(root, "src", "lib", "worker", "harness-limit.ts"),
      join(root, "src", "lib", "worker", "dashboard-read-cli.ts"),
    ];
    const emitted = new Set<string>();
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      if (!source.includes("cli/error-codes") && !source.includes("./error-codes")) continue;
      const patterns = [
        /errorDetails\(\s*"([a-z_]+)"/g,
        /codedError\(\s*ctx,\s*"([a-z_]+)"/g,
        /\bcode: "([a-z_]+)"/g,
        /return "([a-z_]+)";/g,
      ];
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) emitted.add(match[1]!);
      }
    }
    // A zod issue code in the MCP output schema, not an error code.
    emitted.delete("custom");
    // A PR state in the task result, not an error code.
    emitted.delete("open");
    expect(emitted.size).toBeGreaterThan(15);
    expect([...emitted].filter((code) => !registry.has(code))).toEqual([]);
  });
});
