/**
 * How each short agent session (clarity, estimation, webhook review, git hook
 * fix) maps the end of its agent process to its own result or error.
 *
 * `spawnAgent` is faked at the harness seam, so each caller's real process
 * handling runs unchanged.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgentHarness } from "@devintern/agent-harness";
import type { TaskTrackerClient } from "../src/lib/trackers/client";

const realHarness = { ...(await import("@devintern/agent-harness")) };
const realSandbox = { ...(await import("../src/lib/agent/sandbox")) };
const realRuntime = { ...(await import("../src/lib/webhook/runtime")) };

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
}

const LIMIT = "Claude usage limit reached\nresets 5pm";

let signals: string[] = [];
let spawnFailure: Error | undefined;
let prompts: string[] = [];
/** Drives the fake child once the caller has attached its handlers. */
let script: (child: FakeChild) => void | Promise<void>;

const harness = {
  name: "fake",
  displayName: "Fake",
  supportsMaxTurns: true,
} as unknown as AgentHarness;

mock.module("@devintern/agent-harness", () => ({
  ...realHarness,
  resolveExecutablePathWithRetry: async (path: string) => path,
  buildHarnessInvocation: async () => ({ args: [], env: {} }),
  buildPromptArgs: (_harness: unknown, prompt: string) => {
    prompts.push(prompt);
    return [];
  },
  detectMaxTurnsReached: (stdout: string) => stdout.includes("max turns"),
  findMaxTurnsReachedLine: () => undefined,
  reapTree: (_child: unknown, signal: string) => {
    signals.push(signal);
  },
  spawnAgent: async () => {
    if (spawnFailure) throw spawnFailure;
    const child = new FakeChild();
    setImmediate(() => void script(child));
    return { child, cleanup: async () => {} };
  },
}));
mock.module("../src/lib/agent/sandbox", () => ({ ...realSandbox, getSandbox: async () => null }));
mock.module("../src/lib/webhook/runtime", () => ({
  ...realRuntime,
  resolveActiveHarness: () => ({ harness, path: "/fake/agent" }),
}));

const { runClarityCheck } = await import("../src/lib/agent/clarity");
const { runEstimation } = await import("../src/lib/automation/estimation");
const { runAgentHarnessForReview } = await import("../src/lib/webhook/agent-review");
const { runAgentHarnessToFixGitHook } = await import("../src/lib/agent/git-hook-fixer");
const { HarnessUnavailableError } = await import("../src/lib/agent/harness-startup");
const { holdLimitedHarness, resetHeldUsageLimits } =
  await import("../src/lib/agent/harness-limit-hold");

afterAll(() => {
  mock.module("@devintern/agent-harness", () => ({ ...realHarness }));
  mock.module("../src/lib/agent/sandbox", () => ({ ...realSandbox }));
  mock.module("../src/lib/webhook/runtime", () => ({ ...realRuntime }));
});

let dir: string;
let promptFile: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  signals = [];
  spawnFailure = undefined;
  prompts = [];
  dir = mkdtempSync(join(tmpdir(), "agent-spawn-sites-"));
  execSync("git init -q", { cwd: dir });
  promptFile = join(dir, "..", `${dir.split("/").pop()}.prompt.md`);
  writeFileSync(promptFile, "prompt");
  process.env.DEVINTERN_OUTPUT_DIR = join(dir, "..", `${dir.split("/").pop()}.out`);
  delete process.env.AGENT_HARNESS_TIMEOUT_MINUTES;
});

afterEach(() => {
  rmSync(process.env.DEVINTERN_OUTPUT_DIR!, { recursive: true, force: true });
  rmSync(promptFile, { force: true });
  rmSync(dir, { recursive: true, force: true });
  for (const key of ["DEVINTERN_OUTPUT_DIR", "AGENT_HARNESS_TIMEOUT_MINUTES"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function exits(code: number | null, stdout = "", stderr = ""): void {
  script = (child) => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", code);
  };
}

/** The agent outlives a zero-minute timeout, then closes with a usage limit in its output. */
function timesOut(): void {
  process.env.AGENT_HARNESS_TIMEOUT_MINUTES = "0";
  script = async (child) => {
    await Bun.sleep(20);
    child.stdout.emit("data", Buffer.from(LIMIT));
    child.emit("close", null);
  };
}

function failsToSpawn(code: string): void {
  script = (child) => {
    child.emit("error", Object.assign(new Error(`spawn ${code}`), { code }));
    child.emit("close", -2);
  };
}

const runOptions = { maxTurns: 1, skipPermissions: true, workingDir: process.cwd() };

const clarity = () =>
  runClarityCheck(
    promptFile,
    harness,
    "/fake/agent",
    { key: "TEST-1", tracker: undefined, skipComments: true },
    runOptions,
  );

const estimation = () =>
  runEstimation({
    estimationFile: promptFile,
    harness,
    executablePath: "/fake/agent",
    taskKey: "TEST-1",
    tracker: {} as TaskTrackerClient,
    settings: null,
    skipComments: true,
    existingCommentId: undefined,
    runOptions,
  });

describe("clarity check", () => {
  test("rejects on timeout, even with a usage limit in the output", async () => {
    timesOut();
    await expect(clarity()).rejects.toThrow("Fake clarity check timed out after 0 minutes");
    expect(signals).toContain("SIGTERM");
  });

  test("rejects with UsageLimitError without killing the exited process", async () => {
    exits(0, "", LIMIT);
    await expect(clarity()).rejects.toBeInstanceOf(realHarness.UsageLimitError);
    expect(signals).toEqual([]);
  });

  test("reports a missing CLI as an unavailable harness", async () => {
    failsToSpawn("ENOENT");
    await expect(clarity()).rejects.toBeInstanceOf(HarnessUnavailableError);
  });

  test("reports other spawn errors", async () => {
    failsToSpawn("EACCES");
    await expect(clarity()).rejects.toThrow("Failed to run Fake clarity check: spawn EACCES");
  });

  test("propagates a spawn rejection", async () => {
    spawnFailure = new Error("sandbox unavailable");
    await expect(clarity()).rejects.toThrow("sandbox unavailable");
  });

  test("returns null when a successful run has no parsable assessment", async () => {
    exits(0, "not json");
    expect(await clarity()).toBeNull();
  });

  test("returns the parsed assessment", async () => {
    exits(
      0,
      JSON.stringify({
        isImplementable: true,
        clarityScore: 8,
        issues: [],
        recommendations: [],
        summary: "clear",
      }),
    );
    expect((await clarity())?.clarityScore).toBe(8);
  });
});

describe("estimation", () => {
  test("rejects on timeout, even with a usage limit in the output", async () => {
    timesOut();
    await expect(estimation()).rejects.toThrow("Agent estimation timed out after 0 minutes");
  });

  test("rejects with UsageLimitError", async () => {
    exits(1, LIMIT);
    await expect(estimation()).rejects.toBeInstanceOf(realHarness.UsageLimitError);
  });

  test("rejects a non-zero exit", async () => {
    exits(2);
    await expect(estimation()).rejects.toThrow("Agent estimation exited with code 2");
  });

  test("names a missing CLI", async () => {
    failsToSpawn("ENOENT");
    await expect(estimation()).rejects.toThrow("Fake CLI not found at: /fake/agent");
  });

  test("propagates a spawn rejection", async () => {
    spawnFailure = new Error("sandbox unavailable");
    await expect(estimation()).rejects.toThrow("sandbox unavailable");
  });

  test("returns null for unparsable output", async () => {
    exits(0, "not json");
    expect(await estimation()).toBeNull();
  });
});

describe("webhook review", () => {
  const review = () => runAgentHarnessForReview(promptFile, dir);

  test("reports success with the combined output", async () => {
    exits(0, "out", "err");
    expect(await review()).toEqual({
      success: true,
      message: "Agent completed successfully",
      output: "outerr",
      stdout: "out",
    });
  });

  test("reports a timeout with its output, even with a usage limit in it", async () => {
    timesOut();
    expect(await review()).toEqual({
      success: false,
      message: "Agent timed out after 0 minutes",
      output: LIMIT,
      maxTurnsReached: false,
    });
  });

  test("reports a usage limit with the reset hint", async () => {
    exits(0, LIMIT);
    expect(await review()).toEqual({
      success: false,
      message: "Agent hit a usage limit (resets 5pm)",
      output: LIMIT,
      usageLimited: true,
      usageResetHint: "5pm",
      usageSource: "text",
    });
  });

  test("reports max turns ahead of a zero exit code", async () => {
    exits(0, "max turns");
    expect(await review()).toMatchObject({
      success: false,
      message: "Agent reached max turns limit",
      maxTurnsReached: true,
    });
  });

  test("reports a non-zero exit", async () => {
    exits(3, "out");
    expect(await review()).toEqual({
      success: false,
      message: "Agent exited with code 3",
      output: "out",
      maxTurnsReached: false,
    });
  });

  test("reports spawn errors and rejections without throwing", async () => {
    failsToSpawn("ENOENT");
    expect(await review()).toEqual({
      success: false,
      message: "Failed to run Agent: spawn ENOENT",
    });

    spawnFailure = new Error("sandbox unavailable");
    expect(await review()).toEqual({
      success: false,
      message: "Failed to run Agent: sandbox unavailable",
    });
  });
});

describe("git hook fix", () => {
  const fix = () =>
    runAgentHarnessToFixGitHook("commit", harness, "/fake/agent", 1, {
      cwd: dir,
      hookError: "lint",
    });

  test("succeeds when the agent exits cleanly and nothing is left uncommitted", async () => {
    exits(0);
    expect(await fix()).toBe(true);
  });

  test("returns false on a non-zero exit", async () => {
    exits(1);
    expect(await fix()).toBe(false);
  });

  test("returns false on timeout, even with a usage limit in the output", async () => {
    timesOut();
    expect(await fix()).toBe(false);
  });

  test("rejects with UsageLimitError", async () => {
    exits(0, LIMIT);
    await expect(fix()).rejects.toBeInstanceOf(realHarness.UsageLimitError);
  });

  test("keeps the reset time of a harness held after it finished on its last quota", async () => {
    holdLimitedHarness(harness, { limited: true, resetsAt: "5pm" });
    script = () => {
      throw new Error("must not spawn");
    };
    try {
      await expect(fix()).rejects.toMatchObject({ resetHint: "5pm" });
    } finally {
      resetHeldUsageLimits();
    }
  });

  test("names a saved hook output file that exists while the agent runs", async () => {
    const savedPath = () => /saved in `([^`]+)`/.exec(prompts[0] ?? "")?.[1];
    let readDuringRun = "";
    script = (child) => {
      readDuringRun = readFileSync(savedPath()!, "utf8");
      child.emit("close", 0);
    };

    expect(await fix()).toBe(true);
    expect(readDuringRun).toBe("lint");
    expect(existsSync(savedPath()!)).toBe(false);
  });

  test("names no file under the docker sandbox, which cannot read it", async () => {
    realSandbox.setSandboxOverride("docker");
    try {
      exits(0);
      expect(await fix()).toBe(true);
      expect(prompts[0]).toContain("lint");
      expect(prompts[0]).not.toContain("full hook output is saved");
    } finally {
      realSandbox.setSandboxOverride(undefined);
    }
  });

  test("returns false for spawn errors and rejections", async () => {
    failsToSpawn("ENOENT");
    expect(await fix()).toBe(false);

    spawnFailure = new Error("sandbox unavailable");
    expect(await fix()).toBe(false);
  });
});
