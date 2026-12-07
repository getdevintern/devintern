import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
const realHarness = { ...(await import("@devintern/agent-harness")) };

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
}

let child: FakeChild;
let cleanups: number;
let signals: string[];
let limitedOn: string | undefined;
/** Drives the fake child once the watcher has attached its handlers. */
let script: (child: FakeChild) => void | Promise<void>;

mock.module("@devintern/agent-harness", () => ({
  ...realHarness,
  spawnAgent: async () => {
    child = new FakeChild();
    const spawned = child;
    setTimeout(() => void script(spawned), 0);
    return {
      child,
      cleanup: async () => {
        cleanups++;
      },
    };
  },
  reapTree: (_child: unknown, signal: string) => {
    signals.push(signal);
  },
  detectUsageLimit: (stdout: string, stderr: string) =>
    limitedOn !== undefined && (stdout + stderr).includes(limitedOn)
      ? { limited: true, resetsAt: "5pm", matchedLine: limitedOn }
      : { limited: false },
}));

const { runAgentProcess } = await import("../src/lib/agent/agent-process");

afterAll(() => {
  mock.module("@devintern/agent-harness", () => ({ ...realHarness }));
});

const harness = { displayName: "Fake Agent" };
const spawn = { resolvedPath: "/bin/fake", args: [] };

function run(drive: typeof script, timeoutMinutes = 60) {
  script = drive;
  return runAgentProcess(spawn, { harness, timeoutMinutes });
}

beforeEach(() => {
  cleanups = 0;
  signals = [];
  limitedOn = undefined;
});

describe("runAgentProcess", () => {
  test("returns the exit code with captured output and releases the sandbox", async () => {
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from("out"));
      c.stderr.emit("data", Buffer.from("err"));
      c.emit("close", 3);
    });
    expect(exit).toEqual({ kind: "exited", code: 3, stdout: "out", stderr: "err" });
    expect(cleanups).toBe(1);
  });

  test("stops the process when its output shows a usage limit", async () => {
    limitedOn = "rate limit";
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from("hit a rate limit"));
      expect(signals).toEqual(["SIGTERM"]);
      c.emit("close", 0);
    });
    expect(exit.kind).toBe("usage_limited");
    if (exit.kind === "usage_limited") expect(exit.usage.resetsAt).toBe("5pm");
  });

  test("a timeout wins over a usage limit in the output", async () => {
    limitedOn = "rate limit";
    const exit = await run(async (c) => {
      await Bun.sleep(30);
      expect(signals).toEqual(["SIGTERM"]);
      c.stdout.emit("data", Buffer.from("rate limit"));
      c.emit("close", null);
    }, 0.0001);
    expect(exit).toEqual({
      kind: "timed_out",
      timeoutMinutes: 0.0001,
      stdout: "rate limit",
      stderr: "",
    });
  });

  test("reports a spawn error once, even when close follows", async () => {
    const error = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const exit = await run((c) => {
      c.emit("error", error);
      c.emit("close", -2);
    });
    expect(exit).toEqual({ kind: "spawn_error", error });
    expect(cleanups).toBe(1);
  });
});
