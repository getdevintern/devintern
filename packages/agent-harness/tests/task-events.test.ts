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
import { Readable } from "stream";
import { holdOutput, spawnAgent } from "../src/spawn-agent.js";
import type { AgentRunOutcome } from "../src/spawn-agent.js";
import { readCodexRunUsage } from "../src/task-events/codex-usage.js";
import { PLAIN_OUTPUT_ENV } from "../src/task-events/decode-child.js";
import type { AgentHarness } from "../src/types.js";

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

/** Run a fake CLI that prints the given output, the way a task run spawns a real one. */
async function runFake(fake: FakeRun) {
  const dir = mkdtempSync(join(tmpdir(), "task-events-"));
  try {
    writeFileSync(join(dir, "out"), fake.stdout);
    writeFileSync(join(dir, "err"), fake.stderr ?? "");
    const cli = join(dir, "cli");
    writeFileSync(
      cli,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat "${dir}/err" >&2\ncat "${dir}/out"\nexit ${fake.exitCode ?? 0}\n`,
    );
    chmodSync(cli, 0o755);
    const sink = { stdout: "", stderr: "", outcome: undefined as AgentRunOutcome | undefined };
    const { child, run } = await spawnAgent({
      resolvedPath: cli,
      args: fake.args,
      spawnOptions: {
        cwd: dir,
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
    const argv = readFileSync(join(dir, "argv"), "utf8").trimEnd().split("\n");
    return { code, stdout, stderr, argv, sink, events: run?.events(), quota: run?.quota(), usage: run?.usage() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Claude Code task events", () => {
  const harness = new ClaudeCodeHarness();
  const args = ["--dangerously-skip-permissions", "-p", "do it"];
  const report = "All done.\n\n<!-- devintern:summary:start -->\nsummary here\n<!-- devintern:summary:end -->";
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
          message: { content: [{ type: "text", text: "Let me check. You've hit your session limit" }] },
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
      stdout: jsonl(init, reply("a"), reply("a"), reply("b"), reply("s", { parent_tool_use_id: "t" })),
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
    const stdout = 'plain text from a CLI without event output\n{"approved":true}\nno newline at end';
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
      readFileSync(join(import.meta.dir, "fixtures", "usage-limits", "codex", `${name}.json`), "utf8"),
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
