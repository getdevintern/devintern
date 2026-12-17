import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { Readable } from "stream";

import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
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
    const run = followTaskEvents(child, new ClaudeCodeHarness().taskEvents!, {
      args: [],
      cwd: "/repo",
      env: {},
      now: () => 0,
    });
    const stop = run.onQuota((quota) => updates.push(quota));
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.2, 1_797_487_200)));
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.92, 1_797_487_200)));
    rawOut.emit("data", Buffer.from(rateLimitEvent(0.92, 1_797_487_200)));
    rawOut.emit("end");
    rawErr.emit("end");
    emitter.emit("close");
    stop();
    expect(updates.map((quota) => quota.windows.five_hour?.utilization)).toEqual([0.2, 0.92]);
    expect(run.quota()?.windows.five_hour?.resetsAtMs).toBe(1_797_487_200_000);
  });
});
