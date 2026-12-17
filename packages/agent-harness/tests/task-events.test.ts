/**
 * Task runs with typed event output through `spawnAgent`: callers and output
 * sinks must see the text the CLI prints without event output. The expected
 * plain text was captured from Claude Code 2.1.351 and Codex 0.178.0 running
 * the same turns in text mode.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { detectMaxTurnsReached } from "../src/detect-max-turns.js";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import { spawnAgent } from "../src/spawn-agent.js";
import type { AgentRunOutcome } from "../src/spawn-agent.js";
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
    return { code, stdout, stderr, argv, sink, events: run?.events(), quota: run?.quota() };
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

  test("prints a later result after a blank line", async () => {
    const run = await runFake({
      harness,
      args,
      stdout: jsonl(result("THE REPORT"), result("LATE REPLY")),
    });
    expect(run.stdout).toBe("THE REPORT\n\nLATE REPLY\n");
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
  const args = ["exec", "--skip-git-repo-check", "say hi"];
  const item = (value: Record<string, unknown>) => ({ type: "item.completed", item: value });
  const started = { type: "thread.started", thread_id: SESSION };
  const stdout = jsonl(
    started,
    { type: "turn.started" },
    item({ id: "item_1", type: "agent_message", text: "Let me look. You've hit your usage limit." }),
    {
      type: "item.started",
      item: { id: "item_2", type: "command_execution", command: "echo hi", status: "in_progress" },
    },
    item({
      id: "item_2",
      type: "command_execution",
      command: "echo hi",
      aggregated_output: "hi\n",
      exit_code: 0,
      status: "completed",
    }),
    item({ id: "item_3", type: "agent_message", text: "All done.\n\nsecond line" }),
    { type: "turn.completed", usage: { input_tokens: 2, cached_input_tokens: 0, output_tokens: 2 } },
  );

  test("prints the last message on stdout and the transcript on stderr", async () => {
    const run = await runFake({ harness, args, stdout, stderr: "a CLI warning\n" });
    expect(run.argv).toEqual(["exec", "--json", "--skip-git-repo-check", "say hi"]);
    expect(run.stdout).toBe("All done.\n\nsecond line\n");
    expect(run.sink.stdout).toBe(run.stdout);
    expect(run.sink.stderr).toBe(run.stderr);
    const transcript = run.stderr.replace("a CLI warning\n", "").replace(/ in \d+ms:/, " in 0ms:");
    expect(transcript.replace(/(workdir:|echo hi in) .*/g, "$1 <cwd>")).toBe(
      [
        "OpenAI Codex",
        "--------",
        "workdir: <cwd>",
        `session id: ${SESSION}`,
        "--------",
        "user",
        "say hi",
        "codex",
        "Let me look. You've hit your usage limit.",
        "exec",
        "echo hi in <cwd>",
        " succeeded in 0ms:",
        "hi",
        "",
        "codex",
        "All done.",
        "",
        "second line",
        "tokens used",
        "4",
        "",
      ].join("\n"),
    );
    expect(run.events?.rawStderr).toBe("a CLI warning\n");
  });

  test("keeps the session id readable for resume", async () => {
    const run = await runFake({ harness, args, stdout });
    expect(harness.sessionResume.readSessionId?.(run)).toBe(SESSION);
  });

  test("a failed turn prints no stdout and the CLI's error lines", async () => {
    const message = "You’ve hit your usage limit. Try again at 10:51 PM.";
    const run = await runFake({
      harness,
      args,
      exitCode: 1,
      stdout: jsonl(
        started,
        { type: "error", message },
        { type: "turn.failed", error: { message } },
      ),
    });
    expect(run.stdout).toBe("");
    expect(run.stderr).toEndWith(`ERROR: ${message}\nERROR: ${message}\n`);
    expect(harness.classifyLimit({ exitCode: 1, ...run }).source).toBe("event");
  });

  test("leaves a --json invocation alone", async () => {
    const own = ["exec", "--json", "hi"];
    const run = await runFake({ harness, args: own, stdout });
    expect(run.argv).toEqual(own);
    expect(run.stdout).toBe(stdout);
  });
});
