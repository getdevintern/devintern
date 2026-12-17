import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import type { AgentQuotaSnapshot } from "../src/limit-types.js";
import { followTaskEvents } from "../src/task-events/decode-child.js";

const SESSION = "00000000-0000-4000-8000-000000000000";

function fakeChild() {
  const emitter = new EventEmitter();
  const rawOut = new Readable({ read() {} });
  const rawErr = new Readable({ read() {} });
  const child = Object.assign(emitter, { stdout: rawOut, stderr: rawErr });
  return { child: child as unknown as ChildProcess, rawOut, rawErr, emitter };
}

function rateLimitEvent(utilization: number, resetsAt: number): string {
  return `${JSON.stringify({
    type: "rate_limit_event",
    session_id: SESSION,
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization, resetsAt, status: "allowed" },
      },
    },
  })}\n`;
}

describe("live quota updates", () => {
  test("reports each new Claude Code quota snapshot as it arrives", () => {
    const { child, rawOut, rawErr, emitter } = fakeChild();
    const updates: AgentQuotaSnapshot[] = [];
    let clock = 1_000;
    const run = followTaskEvents(child, new ClaudeCodeHarness().taskEvents!, {
      args: [],
      cwd: "/repo",
      env: {},
      now: () => clock,
    });
    const stop = run.onQuota((quota) => updates.push(quota));
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.2, 1_797_487_200)));
    clock = 2_000;
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.92, 1_797_487_200)));
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.92, 1_797_487_200)));
    rawOut.emit("end");
    rawErr.emit("end");
    emitter.emit("close");
    stop();
    expect(updates.map((quota) => quota.windows.five_hour?.utilization)).toEqual([0.2, 0.92]);
    expect(updates.map((quota) => quota.observedAtMs)).toEqual([1_000, 2_000]);
    expect(run.quota()?.windows.five_hour?.resetsAtMs).toBe(1_797_487_200_000);
    expect(run.quota()?.observedAtMs).toBe(2_000);
  });

  test("reports the Codex session-log quota to listeners before close when the child closes", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    try {
      const startedAt = Date.now();
      const timestamp = new Date(startedAt).toISOString();
      const log = [
        { timestamp, type: "event_msg", payload: { type: "task_started" } },
        {
          timestamp,
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              primary: { used_percent: 92, window_minutes: 300, resets_at: 1_797_487_200 },
            },
          },
        },
        {
          timestamp,
          type: "event_msg",
          payload: { type: "task_complete", last_agent_message: "All done." },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n");
      const dir = join(home, "sessions", "2026", "12", "18");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `rollout-2026-12-18T10-00-00-${SESSION}.jsonl`), log);

      const { child, rawErr, emitter } = fakeChild();
      const updates: AgentQuotaSnapshot[] = [];
      const run = followTaskEvents(child, new CodexHarness().taskEvents!, {
        args: [],
        cwd: "/repo",
        env: { CODEX_HOME: home },
        now: () => startedAt,
      });
      run.onQuota((quota) => updates.push(quota));
      rawErr.emit("data", Buffer.from(`session id: ${SESSION}\n`));
      expect(updates).toEqual([]);
      emitter.emit("close");
      expect(updates).toEqual([
        {
          observedAtMs: startedAt,
          windows: {
            five_hour: { utilization: 0.92, resetsAtMs: 1_797_487_200_000 },
          },
        },
      ]);
      expect(run.quota()).toEqual(updates[0]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
