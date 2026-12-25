/**
 * Task runs with typed event output through `spawnAgent`: callers and output
 * sinks must see the text the CLI prints without event output. The expected
 * plain text was captured from Claude Code 2.1.351 running the same turns in
 * text mode. Codex keeps its plain output; its fixtures hold output captured
 * from Codex 0.178.0 with the session log of the same run.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { detectMaxTurnsReached } from "../src/detect-max-turns.js";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import { GrokHarness } from "../src/harnesses/grok.js";
import { OpencodeHarness } from "../src/harnesses/opencode.js";
import { Readable } from "stream";
import { holdOutput, spawnAgent } from "../src/spawn-agent.js";
import type { AgentRunOutcome } from "../src/spawn-agent.js";
import { readCodexRunUsage } from "../src/task-events/codex-usage.js";
import { parseGrokUsage } from "../src/task-events/grok.js";
import { opencodeDatabase, readOpencodeRunUsage } from "../src/task-events/opencode.js";
import { PLAIN_OUTPUT_ENV } from "../src/task-events/decode-child.js";
import type { AgentHarness } from "../src/types.js";

// The package ships no types for `node:sqlite`; the reader loads it the same way.
const SQLITE: string = "node:sqlite";
const { DatabaseSync } = await import(SQLITE);

const SESSION = "00000000-0000-4000-8000-000000000000";

function jsonl(...values: unknown[]): string {
  return values.map((value) => `${JSON.stringify(value)}\n`).join("");
}

interface FakeRun {
  harness: AgentHarness;
  args: string[];
  stdout: string;
  stderr?: string;
  exitCode?: number;
  env?: Record<string, string>;
}

/**
 * Run the fake CLI in `dir` the way a task run spawns a real one, and collect
 * what the caller, the output sink and the typed events see. The script
 * records its arguments in `argv`, runs `before` and then prints `out` and
 * `err` and exits with `exitCode`.
 */
async function runScript(
  dir: string,
  fake: Pick<FakeRun, "harness" | "args" | "env" | "exitCode">,
  before: string,
  cwd = dir,
) {
  writeFileSync(
    join(dir, "cli"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\n${before}\n` +
      `cat "${dir}/err" >&2\ncat "${dir}/out"\nexit ${fake.exitCode ?? 0}\n`,
  );
  chmodSync(join(dir, "cli"), 0o755);
  const sink = { stdout: "", stderr: "", outcome: undefined as AgentRunOutcome | undefined };
  const { child, run, cleanup } = await spawnAgent({
    resolvedPath: join(dir, "cli"),
    args: fake.args,
    spawnOptions: {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, ...fake.env },
    },
    taskEvents: fake.harness,
    sink: {
      stdout: (chunk) => void (sink.stdout += chunk),
      stderr: (chunk) => void (sink.stderr += chunk),
      close: (outcome) => void (sink.outcome = outcome),
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  await cleanup();
  const argv = readFileSync(join(dir, "argv"), "utf8").trimEnd().split("\n");
  return {
    code,
    stdout,
    stderr,
    argv,
    sink,
    events: run?.events(),
    quota: run?.quota(),
    usage: run?.usage(),
  };
}

/** Run a fake CLI that prints the given output, the way a task run spawns a real one. */
async function runFake(fake: FakeRun) {
  const dir = mkdtempSync(join(tmpdir(), "task-events-"));
  try {
    writeFileSync(join(dir, "out"), fake.stdout);
    writeFileSync(join(dir, "err"), fake.stderr ?? "");
    return await runScript(dir, fake, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a fake CLI in a fresh directory that records its session the way the
 * real one does. `record` is a module Bun runs in that directory before any
 * output, with its working directory and then its own arguments; the CLI
 * prints `ok`.
 */
async function runRecordingCli(fake: {
  harness: AgentHarness;
  args: string[];
  record: string;
  env?: Record<string, string>;
  /** A directory inside the run's own; `<work>` in `args` and in the record module's argument names it. */
  workingDir?: string;
}) {
  const dir = mkdtempSync(join(tmpdir(), "session-store-"));
  try {
    const work = fake.workingDir ? join(dir, fake.workingDir) : dir;
    if (fake.workingDir) mkdirSync(work);
    const args = fake.args.map((arg) => (arg === "<work>" ? work : arg));
    writeFileSync(join(dir, "record.ts"), fake.record);
    writeFileSync(join(dir, "out"), "ok\n");
    writeFileSync(join(dir, "err"), "");
    const record = `"${process.execPath}" "${dir}/record.ts" "${work}" "$@"`;
    return await runScript(dir, { ...fake, args }, record);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Claude Code task events", () => {
  const harness = new ClaudeCodeHarness();
  const args = ["--dangerously-skip-permissions", "-p", "do it"];
  const report =
    "All done.\n\n<!-- devintern:summary:start -->\nsummary here\n<!-- devintern:summary:end -->";
  const result = (text: string) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    session_id: SESSION,
  });

  test("prints the result text as plain print mode does, and nothing else", async () => {
    const run = await runFake({
      harness,
      args,
      stdout: jsonl(
        { type: "system", subtype: "init", session_id: SESSION },
        {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Let me check. You've hit your session limit" }],
          },
          session_id: SESSION,
        },
        result(report),
      ),
    });
    expect(run.argv).toEqual(["--output-format", "stream-json", "--verbose", ...args]);
    expect(run.stdout).toBe(`${report}\n`);
    expect(run.sink.stdout).toBe(`${report}\n`);
    expect(run.stderr).toBe("");
    expect(run.sink.outcome?.events?.events).toEqual([{ type: "turn-succeeded" }]);
    expect(harness.classifyLimit({ exitCode: 0, ...run }).limited).toBe(false);
  });

  test("reports the model and adds up the usage of every result", async () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 40,
    };
    const reply = (id: string, extra: object = {}) => ({
      type: "assistant",
      message: { id, model: "claude-x", content: [], usage: { ...usage, output_tokens: 1 } },
      session_id: SESSION,
      ...extra,
    });
    const init = { type: "system", subtype: "init", model: "claude-x", session_id: SESSION };
    const finished = await runFake({
      harness,
      args,
      stdout: jsonl(
        init,
        reply("a"),
        { ...result("one"), usage },
        { ...result("two"), usage: { ...usage, output_tokens_details: { thinking_tokens: 5 } } },
      ),
    });
    expect(finished.usage).toEqual({
      model: "claude-x",
      tokens: {
        inputTokens: 20,
        outputTokens: 40,
        cachedInputTokens: 60,
        cacheWriteTokens: 80,
        reasoningTokens: 5,
      },
    });

    // Stopped before a result: each reply once, without its placeholder output count.
    const stopped = await runFake({
      harness,
      args,
      exitCode: 143,
      stdout: jsonl(
        init,
        reply("a"),
        reply("a"),
        reply("b"),
        reply("s", { parent_tool_use_id: "t" }),
      ),
    });
    expect(stopped.usage).toEqual({
      model: "claude-x",
      tokens: { inputTokens: 20, cachedInputTokens: 60, cacheWriteTokens: 80 },
    });

    // Stopped in a later turn: its known counts join the first turn's result.
    const stoppedLater = await runFake({
      harness,
      args,
      exitCode: 143,
      stdout: jsonl(init, reply("a"), { ...result("one"), usage }, reply("b"), reply("b")),
    });
    expect(stoppedLater.usage?.tokens).toEqual({
      inputTokens: 20,
      outputTokens: 20,
      cachedInputTokens: 60,
      cacheWriteTokens: 80,
    });

    // A reported zero is a count; a missing one stays unknown.
    const zero = { ...usage, cache_creation_input_tokens: 0 };
    const noWrites = await runFake({
      harness,
      args,
      stdout: jsonl({ ...result("one"), usage: zero }),
    });
    expect(noWrites.usage?.tokens?.cacheWriteTokens).toBe(0);
    const unreported = { input_tokens: 10, output_tokens: 20 };
    const older = await runFake({
      harness,
      args,
      stdout: jsonl({ ...result("one"), usage: unreported }),
    });
    expect(older.usage?.tokens).toEqual({ inputTokens: 10, outputTokens: 20 });

    const silent = await runFake({ harness, args, stdout: jsonl(result("no usage")) });
    expect(silent.usage).toBeUndefined();
  });

  test("prints a later result after a blank line", async () => {
    const run = await runFake({
      harness,
      args,
      stdout: jsonl(result("THE REPORT"), result("LATE REPLY")),
    });
    expect(run.stdout).toBe("THE REPORT\n\nLATE REPLY\n");
  });

  test.each([
    [["Ends with newline\n"], "Ends with newline\n"],
    [["First ends with newline\n", "Second"], "First ends with newline\n\nSecond\n"],
    [["First plain", "Second ends with newline\n"], "First plain\n\nSecond ends with newline\n"],
  ])("adds no newline to a result that ends with one: %j", async (texts, expected) => {
    const run = await runFake({ harness, args, stdout: jsonl(...texts.map(result)) });
    expect(run.stdout).toBe(expected);
  });

  test("prints the max-turns diagnostic the detector reads", async () => {
    const run = await runFake({
      harness,
      args,
      exitCode: 1,
      stdout: jsonl({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        errors: ["Reached maximum number of turns (2)"],
        session_id: SESSION,
      }),
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("Error: Reached max turns (2)\n");
    expect(detectMaxTurnsReached(run.stdout, run.stderr)).toBe(true);
  });

  test("keeps a missing session recognizable for resume", async () => {
    const message = `No conversation found with session ID: ${SESSION}`;
    const run = await runFake({
      harness,
      args: ["--resume", SESSION, "-p", "continue"],
      exitCode: 1,
      stderr: `${message}\n`,
      stdout: jsonl({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [message],
        startup_failure_reason: "resume_target_not_found",
        session_id: SESSION,
      }),
    });
    expect(run.stdout).toBe("");
    expect(harness.sessionResume.isSessionMissing(run, SESSION)).toBe(true);
  });

  test("exposes the quota snapshot", async () => {
    const event = (fiveHour: number, windows: Record<string, unknown> = {}) => ({
      type: "rate_limit_event",
      session_id: SESSION,
      rate_limit_info: {
        status: "allowed",
        unifiedWindows: {
          five_hour: { utilization: fiveHour, resetsAt: 1797487200, status: "allowed" },
          ...windows,
        },
      },
    });
    const run = await runFake({
      harness,
      args,
      stdout: jsonl(
        event(0.2, { seven_day: { utilization: 0.23, resetsAt: 1797696000 } }),
        event(0.36),
        result("ok"),
      ),
    });
    expect(run.quota).toEqual({
      observedAtMs: expect.any(Number),
      windows: {
        five_hour: { utilization: 0.36, resetsAtMs: 1797487200000, status: "allowed" },
        seven_day: { utilization: 0.23, resetsAtMs: 1797696000000 },
      },
    });
  });

  test("passes through output that is not events", async () => {
    const stdout =
      'plain text from a CLI without event output\n{"approved":true}\nno newline at end';
    const run = await runFake({ harness, args, stdout });
    expect(run.stdout).toBe(stdout);
    expect(run.events).toBeUndefined();
    expect(run.quota).toBeUndefined();
  });

  test.each(["claude-code", "codex,claude-code", "all"])(
    `${PLAIN_OUTPUT_ENV}=%s keeps the CLI in plain-text mode`,
    async (value) => {
      const run = await runFake({
        harness,
        args,
        env: { [PLAIN_OUTPUT_ENV]: value },
        stdout: "plain\n",
      });
      expect(run.argv).toEqual(args);
      expect(run.stdout).toBe("plain\n");
    },
  );

  test("leaves an invocation that picks its own output format alone", async () => {
    const own = ["--output-format", "json", "-p", "do it"];
    const run = await runFake({ harness, args: own, stdout: '{"result":"x"}\n' });
    expect(run.argv).toEqual(own);
  });
});

describe("Codex task events", () => {
  const harness = new CodexHarness();
  const args = ["exec", "--skip-git-repo-check", "do the thing"];
  const fixture = (name: string) =>
    JSON.parse(
      readFileSync(
        join(import.meta.dir, "fixtures", "usage-limits", "codex", `${name}.json`),
        "utf8",
      ),
    ) as { exitCode: number; stdout: string; stderr: string; sessionLog: string };

  /** A captured session log, as if Codex had written it `offsetMs` from now. */
  function logAt(log: string, offsetMs = 0): string {
    const now = new Date(Date.now() + offsetMs).toISOString();
    return log.replaceAll(/"timestamp":"[^"]+"/g, `"timestamp":"${now}"`);
  }

  /** Run a fake Codex that prints the given output, with `log` as its session log. */
  async function runCodex(
    fake: { stdout: string; stderr: string; exitCode: number; env?: Record<string, string> },
    log: string | undefined,
  ) {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    try {
      if (log !== undefined) {
        const dir = join(home, "sessions", "2026", "12", "17");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `rollout-2026-12-17T10-00-00-${SESSION}.jsonl`), log);
      }
      return await runFake({ ...fake, harness, args, env: { CODEX_HOME: home, ...fake.env } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  const succeeded = logAt(fixture("recovered-error-notice").sessionLog);

  test("a turn with patches and an MCP call keeps the CLI's own output, byte for byte", async () => {
    const stderr = readFileSync(
      join(import.meta.dir, "fixtures", "task-events", "codex-patch-and-mcp.stderr.txt"),
      "utf8",
    );
    for (const expected of [
      "OpenAI Codex v0.178.0",
      "reasoning summaries: none",
      "apply patch\npatch: completed",
      "+changed line",
      "mcp: demo/ping (completed)",
      "tokens used\n9,180",
    ]) {
      expect(stderr).toContain(expected);
    }
    const stdout = "All done.\n\nsecond line\n";
    const run = await runCodex({ stdout, stderr, exitCode: 0 }, succeeded);
    expect(run.argv).toEqual(args);
    expect(run.stdout).toBe(stdout);
    expect(run.stderr).toBe(stderr);
    expect(run.sink.stdout).toBe(stdout);
    expect(run.sink.stderr).toBe(stderr);
    expect(run.sink.outcome?.events?.events).toEqual([{ type: "turn-succeeded" }]);
  });

  test("a failed turn keeps its error lines and token footer, and is limited by its event", async () => {
    const captured = fixture("usage-limit-after-work-session-log");
    const run = await runCodex(captured, logAt(captured.sessionLog));
    expect(run.argv).toEqual(args);
    expect(run.code).toBe(1);
    expect(run.stderr).toBe(captured.stderr);
    expect(run.stderr).toEndWith("tokens used\n1,530\n");
    expect(run.sink.stderr).toBe(captured.stderr);
    expect(run.events?.events.at(-1)).toMatchObject({
      type: "turn-failed",
      code: "usage_limit_exceeded",
    });
    expect(harness.classifyLimit({ exitCode: 1, ...run }).source).toBe("event");
    expect(run.quota).toEqual({
      observedAtMs: expect.any(Number),
      windows: {
        five_hour: { utilization: 1, resetsAtMs: 1797530000000 },
        seven_day: { utilization: 0.415, resetsAtMs: 1797900000000 },
      },
    });
  });

  test("keeps the session id readable for resume", async () => {
    const stderr = `OpenAI Codex\n--------\nsession id: ${SESSION}\n--------\n`;
    const run = await runCodex({ stdout: "ok\n", stderr, exitCode: 0 }, succeeded);
    expect(harness.sessionResume.readSessionId?.(run)).toBe(SESSION);
  });

  test("ignores the turns of earlier runs in a resumed session's log", async () => {
    const earlier = logAt(fixture("usage-limit-session-log").sessionLog, -3_600_000);
    const stderr = `session id: ${SESSION}\n`;
    const resumed = await runCodex({ stdout: "ok\n", stderr, exitCode: 0 }, earlier + succeeded);
    expect(resumed.events?.events).toEqual([{ type: "turn-succeeded" }]);
    const silent = await runCodex({ stdout: "", stderr, exitCode: 1 }, earlier);
    expect(silent.events).toBeUndefined();
  });

  test("reports the usage of a failed turn from the session log", async () => {
    const captured = fixture("usage-limit-after-work-session-log");
    const run = await runCodex(captured, logAt(captured.sessionLog));
    expect(run.usage?.tokens).toEqual({
      inputTokens: 2000,
      outputTokens: 30,
      cachedInputTokens: 500,
      cacheWriteTokens: 0,
      reasoningTokens: 10,
    });
  });

  test("counts only this run's share of a resumed session's running total", () => {
    const at = (seconds: number, type: string, payload: object) =>
      `${JSON.stringify({ timestamp: new Date(1e12 + seconds * 1000).toISOString(), type, payload })}\n`;
    const started = (seconds: number) => at(seconds, "event_msg", { type: "task_started" });
    const total = (seconds: number, input: number, output: number) =>
      at(seconds, "event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: input, output_tokens: output } },
      });
    const context = (seconds: number, model: string) => at(seconds, "turn_context", { model });
    // The earlier run ended a second before this one, inside the clock slack.
    const earlier = started(-60) + context(-60, "old") + total(-30, 500, 50) + total(-1, 1000, 100);
    const own = started(1) + context(1, "new") + total(2, 1000, 100) + total(3, 1700, 130);
    expect(readCodexRunUsage(earlier + own, 1e12)).toEqual({
      model: "new",
      tokens: { inputTokens: 700, outputTokens: 30 },
    });
    // A count that started over is all this run's.
    expect(readCodexRunUsage(earlier + started(1) + total(2, 40, 4), 1e12)?.tokens).toEqual({
      inputTokens: 40,
      outputTokens: 4,
    });
    // Repeating the old total reports nothing about this run.
    expect(readCodexRunUsage(earlier + started(1) + total(2, 1000, 100), 1e12)).toBeUndefined();
  });

  test("cache writes follow the running total; a log without them leaves them unknown", () => {
    const at = (seconds: number, payload: object) =>
      `${JSON.stringify({ timestamp: new Date(1e12 + seconds * 1000).toISOString(), type: "event_msg", payload })}\n`;
    const started = (seconds: number) => at(seconds, { type: "task_started" });
    const total = (seconds: number, input: number, cacheWrite?: number) =>
      at(seconds, {
        type: "token_count",
        info: { total_token_usage: { input_tokens: input, cache_write_input_tokens: cacheWrite } },
      });
    const tokens = (log: string) => readCodexRunUsage(log, 1e12)?.tokens;
    const earlier = started(-60) + total(-30, 1000, 300);

    expect(tokens(earlier + started(1) + total(2, 1700, 450))).toEqual({
      inputTokens: 700,
      cacheWriteTokens: 150,
    });
    // A reported count that did not grow is a real zero.
    expect(tokens(earlier + started(1) + total(2, 1700, 300))).toEqual({
      inputTokens: 700,
      cacheWriteTokens: 0,
    });
    // Only the cache writes fell: the count still started over.
    expect(tokens(earlier + started(1) + total(2, 1200, 80))).toEqual({
      inputTokens: 1200,
      cacheWriteTokens: 80,
    });
    // Older Codex versions do not write the count.
    const old = tokens(started(-60) + total(-30, 1000) + started(1) + total(2, 1700));
    expect(old).toEqual({ inputTokens: 700 });
    expect(old).not.toHaveProperty("cacheWriteTokens");
  });

  test("only trusts the session id the CLI prints first", async () => {
    const other = "11111111-1111-4111-8111-111111111111";
    const stderr = `session id: ${other}\nuser\nsession id: ${SESSION}\n`;
    const run = await runCodex({ stdout: "", stderr, exitCode: 1 }, succeeded);
    expect(run.events).toBeUndefined();
  });

  test.each([
    ["no session log", undefined],
    [
      "a log that records no error for a failed turn",
      logAt(
        `${JSON.stringify({
          timestamp: "",
          type: "event_msg",
          payload: { type: "task_complete", last_agent_message: null },
        })}\n`.replace('"timestamp":""', '"timestamp":"-"'),
      ),
    ],
  ])("%s leaves the run to the text path", async (_name, log) => {
    const stderr = `session id: ${SESSION}\nERROR: You’ve hit your usage limit. Try again later.\n`;
    const run = await runCodex({ stdout: "", stderr, exitCode: 1 }, log);
    expect(run.events).toBeUndefined();
    expect(harness.classifyLimit({ exitCode: 1, ...run }).source).toBe("text");
  });

  test("a session log without a turn end leaves the run to the text path, keeping its quota", async () => {
    const log = logAt(fixture("usage-limit-session-log").sessionLog)
      .split("\n")
      .filter((line) => !line.includes('"task_complete"'))
      .join("\n");
    const line = "ERROR: You’ve hit your usage limit. Try again at 10:51 PM.\n";
    const stderr = `session id: ${SESSION}\n${line}${line}`;
    const run = await runCodex({ stdout: "", stderr, exitCode: 1 }, log);
    expect(run.events).toBeUndefined();
    expect(run.quota?.windows.five_hour?.utilization).toBe(1);
    expect(harness.classifyLimit({ exitCode: 1, ...run })).toMatchObject({
      limited: true,
      source: "text",
      resetsAt: "10:51 PM",
    });
  });

  test(`${PLAIN_OUTPUT_ENV}=codex does not read the session log`, async () => {
    const stderr = `session id: ${SESSION}\n`;
    const run = await runCodex(
      { stdout: "ok\n", stderr, exitCode: 0, env: { [PLAIN_OUTPUT_ENV]: "codex" } },
      succeeded,
    );
    expect(run.events).toBeUndefined();
  });
});

/** Usage of one Grok turn, as `usage.json` holds it (captured from grok 1.0.116). */
const GROK_TURN = {
  inputTokens: 22616,
  outputTokens: 34,
  cachedReadTokens: 7040,
  cacheCreationTokens: 0,
  reasoningTokens: 33,
  totalTokens: 22650,
  modelCalls: 1,
  costUsdTicks: 348760000,
  primaryModelId: "grok-4.7-build",
};
const GROK_TOKENS = {
  inputTokens: 22616,
  outputTokens: 34,
  cachedInputTokens: 7040,
  cacheWriteTokens: 0,
  reasoningTokens: 33,
};

/**
 * The start of a fake Grok's record module: `session(ageMs, counts)` creates
 * a session `ageMs` before now in the directory the CLI was told to work in,
 * with a `usage.json` when the turn ended (`counts`).
 */
const GROK_RECORD = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  "const [, , work, ...args] = process.argv;",
  'const cwd = args.includes("--cwd") ? args[args.indexOf("--cwd") + 1] : work;',
  "const session = (ageMs, counts) => {",
  '  const hex = (Date.now() - ageMs).toString(16).padStart(12, "0");',
  '  const id = hex.slice(0, 8) + "-" + hex.slice(8) + "-7aaa-8aaa-" + "a".repeat(12);',
  "  const dir =",
  '    process.env.GROK_HOME + "/sessions/" + encodeURIComponent(cwd) + "/" + id;',
  "  mkdirSync(dir, { recursive: true });",
  "  if (counts) {",
  '    writeFileSync(dir + "/usage.json", JSON.stringify({ sessionId: hex, session: counts, turns: [] }));',
  "  }",
  "};",
].join("\n");

describe("Grok task events", () => {
  const harness = new GrokHarness();
  const args = ["--no-auto-update", "--always-approve", "-p", "say ok"];

  /** Run a fake Grok that records `record` into a fresh `GROK_HOME`. */
  async function runGrok(
    record: string,
    fake: { args?: string[]; env?: Record<string, string>; workingDir?: string } = {},
  ) {
    const home = mkdtempSync(join(tmpdir(), "grok-home-"));
    try {
      return await runRecordingCli({
        harness,
        args: fake.args ?? args,
        record: GROK_RECORD + record,
        env: { GROK_HOME: home, ...fake.env },
        workingDir: fake.workingDir,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("reports the model and tokens of the session the run wrote, and leaves its output alone", async () => {
    const run = await runGrok(
      "session(0, GROK_TURN);".replace("GROK_TURN", JSON.stringify(GROK_TURN)),
    );
    expect(run.usage).toEqual({ model: "grok-4.7-build", tokens: GROK_TOKENS });
    expect(run.stdout).toBe("ok\n");
    expect(run.sink.stdout).toBe("ok\n");
    // Plain mode: no JSON flag, and no limit events to classify from.
    expect(run.argv).toEqual(args);
    expect(run.events).toBeUndefined();
  });

  test("finds the session under the directory the run was told to work in", async () => {
    const told = ["--no-auto-update", "--cwd", "<work>", "-p", "say ok"];
    const run = await runGrok(`session(0, ${JSON.stringify(GROK_TURN)});`, {
      args: told,
      // A space in the name checks that the URL-encoded folder is recognised.
      workingDir: "work dir",
    });
    expect(run.argv).toEqual(told.map((arg) => (arg === "<work>" ? expect.any(String) : arg)));
    expect(run.usage).toEqual({ model: "grok-4.7-build", tokens: GROK_TOKENS });
  });

  test("is the first session created since the run started, not an earlier one", async () => {
    const earlier = { inputTokens: 1, outputTokens: 2, primaryModelId: "grok-4.7" };
    const both = await runGrok(
      `session(60000, ${JSON.stringify(earlier)}); session(0, ${JSON.stringify(GROK_TURN)});`,
    );
    expect(both.usage).toEqual({ model: "grok-4.7-build", tokens: GROK_TOKENS });
    // A run that wrote no session of its own reports nothing.
    const old = await runGrok(`session(60000, ${JSON.stringify(earlier)});`);
    expect(old.usage).toBeUndefined();
  });

  test("a run stopped before its turn ended reports no tokens", async () => {
    const run = await runGrok("session(0);");
    expect(run.usage).toBeUndefined();
  });

  test("counts the usage file does not list stay unknown", () => {
    expect(parseGrokUsage({ session: { inputTokens: 5, cacheCreationTokens: 0 } })).toEqual({
      tokens: { inputTokens: 5, cacheWriteTokens: 0 },
    });
    expect(parseGrokUsage({ session: { primaryModelId: "grok-4.7" } })).toEqual({
      model: "grok-4.7",
    });
    expect(parseGrokUsage({ sessionId: "none", session: { totalTokens: 9 } })).toBeUndefined();
    expect(parseGrokUsage("usage")).toBeUndefined();
  });

  test(`${PLAIN_OUTPUT_ENV}=grok reads no usage`, async () => {
    const run = await runGrok(`session(0, ${JSON.stringify(GROK_TURN)});`, {
      env: { [PLAIN_OUTPUT_ENV]: "grok" },
    });
    expect(run.usage).toBeUndefined();
  });
});

/** The tables OpenCode 2.x writes, with the columns the reader uses. */
const STORE_V2 = [
  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER);",
  "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);",
].join("\n");
/** The tables OpenCode 1.x wrote. */
const STORE_V1 = [
  "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER);",
  "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);",
].join("\n");

/** Messages of one OpenCode run (captured from opencode 2.1.2). */
const REPLY = {
  tokens: { input: 242, output: 16, reasoning: 17, cache: { read: 1792, write: 10752 } },
  model: { providerID: "opencode-go", id: "kimi-k3.2-flash" },
  finish: "stop",
};
const LAST_REPLY = {
  tokens: { input: 36, output: 52, reasoning: 134, cache: { read: 12544, write: 256 } },
  model: { providerID: "opencode-go", id: "glm-5.4" },
  finish: "error",
};
const SUBAGENT_REPLY = {
  tokens: { input: 900000, output: 900000, cache: { read: 900000, write: 900000 } },
};
const OPENCODE_USAGE = {
  model: "opencode-go/glm-5.4",
  tokens: {
    inputTokens: 278,
    outputTokens: 68,
    reasoningTokens: 151,
    cachedInputTokens: 14336,
    cacheWriteTokens: 11008,
  },
};

/** A store OpenCode 2.x wrote for a run whose subagent used far more tokens. */
const OPENCODE_RECORD = [
  'import { mkdirSync } from "node:fs";',
  'import { DatabaseSync } from "node:sqlite";',
  'mkdirSync(process.env.XDG_DATA_HOME + "/opencode", { recursive: true });',
  'const db = new DatabaseSync(process.env.XDG_DATA_HOME + "/opencode/opencode.db");',
  `db.exec(${JSON.stringify(STORE_V2)});`,
  "const [, , , ...args] = process.argv;",
  'const cwd = args[args.indexOf("--dir") + 1];',
  "const now = Date.now();",
  'db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?)").run("ses_run", cwd, now);',
  'db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("ses_subagent", "ses_run", cwd, now);',
  "let seq = 0;",
  "const message = (session, data) =>",
  '  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(',
  "    session + seq, session, data.role, seq++, now, JSON.stringify(data));",
  'message("ses_run", { role: "user", text: "say ok" });',
  `message("ses_run", ${JSON.stringify({ ...REPLY, role: "assistant" })});`,
  `message("ses_subagent", ${JSON.stringify({ ...SUBAGENT_REPLY, role: "assistant" })});`,
  `message("ses_run", ${JSON.stringify({ ...LAST_REPLY, role: "assistant" })});`,
].join("\n");

describe("OpenCode task events", () => {
  const harness = new OpencodeHarness();

  /** A store with the given tables; `add` inserts a session and its messages. */
  function store(schema: string, messages: string, sessions: string) {
    const dir = mkdtempSync(join(tmpdir(), "opencode-store-"));
    const path = join(dir, "opencode.db");
    const db = new DatabaseSync(path);
    db.exec(schema);
    let seq = 0;
    const add = (
      session: string,
      directory: string,
      createdAt: number,
      data: readonly unknown[],
      parent: string | null = null,
    ) => {
      db.prepare(
        `INSERT INTO ${sessions} (id, parent_id, directory, time_created) VALUES (?, ?, ?, ?)`,
      ).run(session, parent, directory, createdAt);
      for (const value of data) {
        const row = value as { role?: string };
        const id = `${session}-${seq++}`;
        if (messages === "message") {
          db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
            id,
            session,
            createdAt,
            JSON.stringify(value),
          );
        } else {
          db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
            id,
            session,
            row.role ?? "assistant",
            seq,
            createdAt,
            JSON.stringify(value),
          );
        }
      }
    };
    return {
      path,
      add,
      close: () => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("reports what the CLI stored for the run, and leaves its plain output alone", async () => {
    const data = mkdtempSync(join(tmpdir(), "opencode-data-"));
    const args = ["run", "--dir", "<work>", "--", "say ok"];
    try {
      const run = await runRecordingCli({
        harness,
        args,
        record: OPENCODE_RECORD,
        env: { XDG_DATA_HOME: data },
      });
      expect(run.usage).toEqual(OPENCODE_USAGE);
      expect(run.stdout).toBe("ok\n");
      expect(run.sink.stdout).toBe("ok\n");
      expect(run.argv).toHaveLength(args.length);
      expect(run.events).toBeUndefined();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("sums the run's own assistant messages, not its subagent's or an earlier run's", () => {
    const earlier = { ...REPLY, role: "assistant" };
    const now = Date.now();
    const own = store(STORE_V2, "session_message", "session_v2");
    try {
      own.add("ses_old", "/repo", now - 60_000, [earlier]);
      own.add("ses_run", "/repo", now, [{ role: "user" }, REPLY, LAST_REPLY]);
      own.add("ses_subagent", "/repo", now + 1, [SUBAGENT_REPLY], "ses_run");
      own.add("ses_elsewhere", "/other", now, [earlier]);
      expect(readOpencodeRunUsage(own.path, ["/repo"], now)).toEqual(OPENCODE_USAGE);
      // A run that started no session of its own reports nothing.
      expect(readOpencodeRunUsage(own.path, ["/missing"], now)).toBeUndefined();
    } finally {
      own.close();
    }
  });

  test("reads the store OpenCode 1.x wrote", () => {
    const old = store(STORE_V1, "message", "session");
    const now = Date.now();
    try {
      // 1.x messages name the model at the top, with modelID and providerID.
      old.add("ses_v1", "/repo", now, [
        {
          role: "assistant",
          modelID: "kimi-k3.2-flash",
          providerID: "opencode-go",
          tokens: REPLY.tokens,
        },
      ]);
      expect(readOpencodeRunUsage(old.path, ["/repo"], now)).toEqual({
        model: "opencode-go/kimi-k3.2-flash",
        tokens: {
          inputTokens: 242,
          outputTokens: 16,
          reasoningTokens: 17,
          cachedInputTokens: 1792,
          cacheWriteTokens: 10752,
        },
      });
    } finally {
      old.close();
    }
  });

  test("counts a message did not report stay unknown", () => {
    const partial = store(STORE_V2, "session_message", "session_v2");
    const now = Date.now();
    try {
      partial.add("ses_run", "/repo", now, [
        { role: "assistant" },
        { model: REPLY.model, tokens: { input: 3 } },
      ]);
      expect(readOpencodeRunUsage(partial.path, ["/repo"], now)).toEqual({
        model: "opencode-go/kimi-k3.2-flash",
        tokens: { inputTokens: 3 },
      });
    } finally {
      partial.close();
    }
  });

  test("locates the store the way the CLI does", () => {
    const home = { HOME: "/home/agent" };
    const share = join("/home/agent", ".local", "share", "opencode");
    expect(opencodeDatabase({ cwd: "/repo", env: home })).toBe(join(share, "opencode.db"));
    expect(opencodeDatabase({ cwd: "/repo", env: { ...home, XDG_DATA_HOME: "/data" } })).toBe(
      join("/data", "opencode", "opencode.db"),
    );
    // A relative XDG_DATA_HOME is resolved against the working directory.
    expect(opencodeDatabase({ cwd: "/repo", env: { ...home, XDG_DATA_HOME: "data" } })).toBe(
      join("/repo", "data", "opencode", "opencode.db"),
    );
    expect(
      opencodeDatabase({ cwd: "/repo", env: { ...home, OPENCODE_DB: "opencode-dev.db" } }),
    ).toBe(join(share, "opencode-dev.db"));
    expect(
      opencodeDatabase({ cwd: "/repo", env: { ...home, OPENCODE_DB: ":memory:" } }),
    ).toBeUndefined();
  });

  test("a missing or unreadable store reports nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-empty-"));
    try {
      expect(readOpencodeRunUsage(join(dir, "none.db"), ["/repo"], 0)).toBeUndefined();
      const file = join(dir, "not-a-db");
      writeFileSync(file, "not a database");
      expect(readOpencodeRunUsage(file, ["/repo"], 0)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${PLAIN_OUTPUT_ENV}=opencode reads no usage`, async () => {
    const data = mkdtempSync(join(tmpdir(), "opencode-data-"));
    try {
      const run = await runRecordingCli({
        harness,
        args: ["run", "--dir", "<work>", "--", "say ok"],
        record: OPENCODE_RECORD,
        env: { XDG_DATA_HOME: data, [PLAIN_OUTPUT_ENV]: "opencode" },
      });
      expect(run.usage).toBeUndefined();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("holdOutput", () => {
  test("output buffered before the caller's await continues reaches the caller", async () => {
    // From a timer: there the stream's resume tick runs before the continuation.
    const seen = await new Promise<{ internal: string; caller: string }>((resolve) => {
      setTimeout(async () => {
        const stdout = new Readable({ read() {} });
        const stderr = new Readable({ read() {} });
        let internal = "";
        const spawned = async () => {
          const release = holdOutput({ stdout, stderr });
          stderr.push("session id");
          stderr.on("data", (chunk: Buffer) => (internal += chunk.toString()));
          release();
        };
        await spawned();
        let caller = "";
        stderr.on("data", (chunk: Buffer) => (caller += chunk.toString()));
        setTimeout(() => resolve({ internal, caller }), 20);
      });
    });
    expect(seen).toEqual({ internal: "session id", caller: "session id" });
  });
});
