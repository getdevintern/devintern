import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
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
const { resetHeldUsageLimits } = await import("../src/lib/agent/harness-limit-hold");

afterAll(() => {
  mock.module("@devintern/agent-harness", () => ({ ...realHarness }));
});

const harness = { name: "fake", displayName: "Fake Agent" };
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

  describe("output completed before a usage limit", () => {
    afterEach(() => resetHeldUsageLimits());

    test("is returned as a clean exit, and the harness starts nothing else", async () => {
      limitedOn = "rate limit";
      script = (c) => {
        c.stdout.emit("data", Buffer.from("result\nhit a rate limit"));
        c.emit("close", 143);
      };
      const exit = await runAgentProcess(spawn, {
        harness,
        timeoutMinutes: 60,
        completedOutput: () => "result",
      });
      expect(exit).toEqual({ kind: "exited", code: 0, stdout: "result", stderr: "" });

      script = () => {
        throw new Error("must not spawn");
      };
      expect(await runAgentProcess(spawn, { harness, timeoutMinutes: 60 })).toEqual({
        kind: "usage_limited",
        usage: { limited: true, resetsAt: "5pm", matchedLine: "rate limit" },
        stdout: "",
        stderr: "",
      });
      expect(cleanups).toBe(1);
    });

    test("the stage can read what arrived on stderr after a point in stdout", async () => {
      limitedOn = "rate limit";
      script = (c) => {
        c.stderr.emit("data", Buffer.from("before\n"));
        c.stdout.emit("data", Buffer.from("summary"));
        c.stderr.emit("data", Buffer.from("tool call\n"));
        c.stdout.emit("data", Buffer.from("hit a rate limit"));
        c.emit("close", 143);
      };
      let after = "";
      await runAgentProcess(spawn, {
        harness,
        timeoutMinutes: 60,
        completedOutput: (_stdout, _stderr, stderrAfter) => {
          after = stderrAfter("summary".length);
          return undefined;
        },
      });
      expect(after).toBe("tool call\n");
    });

    test("incomplete output stays a usage limit", async () => {
      limitedOn = "rate limit";
      script = (c) => {
        c.stdout.emit("data", Buffer.from("hit a rate limit"));
        c.emit("close", 143);
      };
      const exit = await runAgentProcess(spawn, {
        harness,
        timeoutMinutes: 60,
        completedOutput: () => undefined,
      });
      expect(exit.kind).toBe("usage_limited");
    });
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

  describe("echo", () => {
    const sink = { write() {}, close() {} } as never;
    let outWrites: string[];
    let errWrites: string[];
    let realOut: typeof process.stdout.write;
    let realErr: typeof process.stderr.write;
    let realMarker: string | undefined;

    beforeEach(() => {
      realMarker = process.env.DEVINTERN_FORWARDED_OUTPUT;
      delete process.env.DEVINTERN_FORWARDED_OUTPUT;
      outWrites = [];
      errWrites = [];
      realOut = process.stdout.write;
      realErr = process.stderr.write;
      process.stdout.write = ((t: string) => (outWrites.push(String(t)), true)) as never;
      process.stderr.write = ((t: string) => (errWrites.push(String(t)), true)) as never;
    });
    afterEach(() => {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      if (realMarker === undefined) delete process.env.DEVINTERN_FORWARDED_OUTPUT;
      else process.env.DEVINTERN_FORWARDED_OUTPUT = realMarker;
    });

    async function runEcho(withSink: boolean) {
      script = (c) => {
        c.stdout.emit("data", Buffer.from("out"));
        c.stderr.emit("data", Buffer.from("err"));
        c.emit("close", 0);
      };
      return runAgentProcess(withSink ? { ...spawn, sink } : spawn, {
        harness,
        timeoutMinutes: 60,
        echo: true,
      });
    }

    test("echoes without the forwarded-output marker", async () => {
      await runEcho(true);
      expect(outWrites).toEqual(["out"]);
      expect(errWrites).toEqual(["err"]);
    });

    test("stays quiet with the marker and a log sink, output still returned", async () => {
      process.env.DEVINTERN_FORWARDED_OUTPUT = "1";
      const exit = await runEcho(true);
      expect(outWrites).toEqual([]);
      expect(errWrites).toEqual([]);
      expect(exit).toEqual({ kind: "exited", code: 0, stdout: "out", stderr: "err" });
    });

    test("echoes with the marker when no log sink exists", async () => {
      process.env.DEVINTERN_FORWARDED_OUTPUT = "1";
      await runEcho(false);
      expect(outWrites).toEqual(["out"]);
      expect(errWrites).toEqual(["err"]);
    });
  });
});
