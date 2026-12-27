/**
 * Usage limits of runs that stream events (`streamEvents`): the corpus
 * recordings must classify the same as in a task run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { classifyHarnessLimit } from "../src/classify-limit.js";
import { getHarness } from "../src/registry.js";
import { readCodexSessionLog } from "../src/task-events/codex.js";
import { collectStreamedRunEvents } from "../src/task-events/streamed-run.js";
import type { UsageLimitResult } from "../src/index.js";

const FIXTURES = join(import.meta.dir, "fixtures");
const SESSION = "00000000-0000-4000-8000-000000000000";
const CODEX_LIMIT = readFileSync(
  join(FIXTURES, "stream-events", "codex-usage-limit.jsonl"),
  "utf8",
);

interface Recording {
  exitCode: number;
  stdout: string;
  stderr: string;
  events?: boolean;
  sessionLog?: string;
  expect: UsageLimitResult;
}

function recordings(harness: string): Array<[string, Recording]> {
  const dir = join(FIXTURES, "usage-limits", harness);
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => [file, JSON.parse(readFileSync(join(dir, file), "utf8")) as Recording]);
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "streamed-run-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function classify(name: string, run: { exitCode: number; stdout: string; stderr?: string }) {
  const harness = getHarness(name)!;
  const collector = collectStreamedRunEvents(harness, {
    args: [],
    cwd: home,
    env: { CODEX_HOME: home },
    now: () => 0,
  });
  // Small chunks: lines and multi-byte characters straddle them.
  const bytes = Buffer.from(run.stdout);
  for (let at = 0; at < bytes.length; at += 7) collector.stdout(bytes.subarray(at, at + 7));
  collector.stderr(Buffer.from(run.stderr ?? ""));
  const events = collector.finish();
  const { limited, source, resetsAt, period } = classifyHarnessLimit(harness, {
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr ?? "",
    events,
  });
  if (!limited) return { limited };
  return { limited, source, ...(resetsAt ? { resetsAt } : {}), ...(period ? { period } : {}) };
}

function writeSessionLog(text: string): void {
  const dir = join(home, "sessions", "2026", "12", "17");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-2026-12-17T14-27-15-${SESSION}.jsonl`), text);
}

const jsonl = (...lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
const started = { type: "thread.started", thread_id: SESSION };

describe("Claude Code recordings", () => {
  for (const [file, recording] of recordings("claude-code").filter(([, r]) => r.events)) {
    test(file, () => {
      expect(classify("claude-code", recording)).toEqual(recording.expect as object);
    });
  }
});

describe("Codex session logs, found by the id in thread.started", () => {
  const ended = recordings("codex").filter(
    ([, { sessionLog }]) => sessionLog && readCodexSessionLog(sessionLog, 0)?.events.length,
  );
  test("the corpus has some", () => expect(ended.length).toBeGreaterThan(5));
  for (const [file, { sessionLog, exitCode, expect: expected }] of ended) {
    test(file, () => {
      writeSessionLog(sessionLog!);
      expect(classify("codex", { exitCode, stdout: jsonl(started) })).toEqual(expected as object);
    });
  }
});

describe("Codex without a usable session log", () => {
  test("the recorded turn.failed message is a text limit", () => {
    expect(classify("codex", { exitCode: 1, stdout: CODEX_LIMIT })).toEqual({
      limited: true,
      source: "text",
      resetsAt: "10:51 PM",
    });
  });

  const quote = {
    type: "item.completed",
    item: { id: "i1", type: "agent_message", text: "You’ve hit your usage limit." },
  };

  test("a quoted limit does not count, whatever ends the turn", () => {
    const completed = jsonl(started, quote, { type: "turn.completed", usage: {} });
    expect(classify("codex", { exitCode: 0, stdout: completed })).toEqual({ limited: false });
    const failed = jsonl(started, quote, {
      type: "turn.failed",
      error: { message: "unexpected status 500 Internal Server Error" },
    });
    expect(classify("codex", { exitCode: 1, stdout: failed })).toEqual({ limited: false });
  });

  test("an error notice the turn recovered from does not count", () => {
    const stdout = CODEX_LIMIT.replace(/\{"type":"turn\.failed".*\n/, "");
    const recovered = stdout + jsonl({ type: "turn.completed", usage: {} });
    expect(classify("codex", { exitCode: 0, stdout: recovered })).toEqual({ limited: false });
  });

  test("a limit on stderr before any turn ended still counts", () => {
    const stderr = "ERROR: You’ve hit your usage limit. Try again at 10:51 PM.\n";
    expect(classify("codex", { exitCode: 1, stdout: jsonl(started), stderr })).toMatchObject({
      limited: true,
      source: "text",
    });
  });
});

test("a run without any event has no typed events", () => {
  const collector = collectStreamedRunEvents(getHarness("claude-code")!, {
    args: [],
    cwd: home,
    env: {},
    now: () => 0,
  });
  collector.stdout(Buffer.from("plain text\n"));
  expect(collector.finish()).toBeUndefined();
});
