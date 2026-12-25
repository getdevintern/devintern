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
}));

const { runAgentProcess } = await import("../src/lib/agent/agent-process");
const { completedSummaryBeforeLimit } = await import("../src/lib/agent/completed-before-limit");
const { heldUsageLimit, resetHeldUsageLimits } =
  await import("../src/lib/agent/harness-limit-hold");

afterAll(() => {
  mock.module("@devintern/agent-harness", () => ({ ...realHarness }));
});

const LIMIT = "Claude usage limit reached\nresets 5pm";
const SUMMARY = [
  "<!-- devintern:summary:start -->",
  "## Why",
  "Tests can print:",
  "Claude usage limit reached",
  "<!-- devintern:summary:end -->",
].join("\n");
const VERDICT = JSON.stringify({
  approved: true,
  summary: "the fixture prints Claude usage limit reached when the quota is gone",
});

const harness = { name: "fake", displayName: "Fake Agent" };
const call = { step: "other" } as const;
const spawn = { resolvedPath: "/bin/fake", args: [] };

function run(drive: typeof script, timeoutMinutes = 60) {
  script = drive;
  return runAgentProcess(spawn, { harness, call, timeoutMinutes });
}

beforeEach(() => {
  cleanups = 0;
  signals = [];
  resetHeldUsageLimits();
});

afterEach(() => {
  resetHeldUsageLimits();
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

  test("does not stop a process that quotes a limit message and keeps working", async () => {
    const later = Array.from({ length: 12 }, (_, i) => `checked file ${i}`).join("\n");
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(`${LIMIT}\n`));
      expect(signals).toEqual([]);
      c.stderr.emit("data", Buffer.from(`${later}\n`));
      expect(signals).toEqual([]);
      c.stdout.emit("data", Buffer.from(`${later}\nfinished\n`));
      c.emit("close", 0);
    });
    expect(signals).toEqual([]);
    expect(exit.kind).toBe("exited");
    if (exit.kind === "exited") expect(exit.stdout).toContain("finished");
  });

  test("classifies a limit in the final lines after the process exits", async () => {
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(`${LIMIT}\n`));
      expect(signals).toEqual([]);
      c.emit("close", 1);
    });
    expect(signals).toEqual([]);
    expect(exit.kind).toBe("usage_limited");
    if (exit.kind === "usage_limited") expect(exit.usage.resetsAt).toBe("5pm");
  });

  test("a zero exit with a complete summary quoting a limit is not limited", async () => {
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(SUMMARY));
      c.emit("close", 0);
    });
    expect(exit).toMatchObject({ kind: "exited", code: 0, stdout: SUMMARY });
    expect(heldUsageLimit(harness)).toBeUndefined();
  });

  test("a zero exit with a parsable verdict quoting a limit is not limited", async () => {
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(VERDICT));
      c.emit("close", 0);
    });
    expect(exit).toMatchObject({ kind: "exited", code: 0, stdout: VERDICT });
  });

  test("a zero exit with a limit as the last output and no result is limited", async () => {
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(LIMIT));
      c.emit("close", 0);
    });
    expect(exit.kind).toBe("usage_limited");
  });

  test("a failure long after a quoted limit is not limited", async () => {
    const later = Array.from({ length: 12 }, (_, i) => `checked file ${i}`).join("\n");
    const exit = await run((c) => {
      c.stdout.emit("data", Buffer.from(`${LIMIT}\n${later}\n`));
      c.emit("close", 1);
    });
    expect(exit.kind).toBe("exited");
  });

  describe("output completed before a usage limit", () => {
    test("is returned as a clean exit, and the harness starts nothing else", async () => {
      script = (c) => {
        c.stdout.emit("data", Buffer.from(`result\n${LIMIT}`));
        c.emit("close", 143);
      };
      const exit = await runAgentProcess(spawn, {
        harness,
        call,
        timeoutMinutes: 60,
        completedOutput: () => "result",
      });
      expect(exit).toEqual({ kind: "exited", code: 0, stdout: "result", stderr: "" });
      expect(heldUsageLimit(harness)).toBeDefined();

      script = () => {
        throw new Error("must not spawn");
      };
      const held = await runAgentProcess(spawn, { harness, call, timeoutMinutes: 60 });
      expect(held.kind).toBe("usage_limited");
      if (held.kind === "usage_limited") expect(held.usage.resetsAt).toBe("5pm");
      expect(cleanups).toBe(1);
    });

    test("the stage can read what arrived on stderr after a point in stdout", async () => {
      script = (c) => {
        c.stderr.emit("data", Buffer.from("before\n"));
        c.stdout.emit("data", Buffer.from("summary\n"));
        c.stderr.emit("data", Buffer.from("tool call\n"));
        c.stdout.emit("data", Buffer.from(LIMIT));
        c.emit("close", 143);
      };
      let after = "";
      await runAgentProcess(spawn, {
        harness,
        call,
        timeoutMinutes: 60,
        completedOutput: (_stdout, _stderr, stderrAfter) => {
          after = stderrAfter("summary".length);
          return undefined;
        },
      });
      expect(after).toBe("tool call\n");
    });

    test("a finished summary is kept when nono reports the failed exit after the limit", async () => {
      const summary =
        "<!-- devintern:summary:start -->\n## Why\nFixed it.\n<!-- devintern:summary:end -->\n";
      const report = [
        "Command exited with code 1.",
        "No path denials were observed during this session.",
        "To grant additional access, re-run with:",
        "  --allow <path>     read+write access to directory",
        "  Add permissions: nono run --allow <path> -- fake 'the prompt'",
        "  Query policy: nono why --path <path> --op <read|write|readwrite>",
      ].join("\n");
      script = (c) => {
        c.stdout.emit("data", Buffer.from(summary));
        c.stderr.emit("data", Buffer.from(`Claude usage limit reached\n\n${report}\n`));
        c.emit("close", 1);
      };
      const exit = await runAgentProcess(spawn, {
        harness,
        call,
        timeoutMinutes: 60,
        completedOutput: completedSummaryBeforeLimit,
      });
      expect(exit).toMatchObject({ kind: "exited", code: 0 });
    });

    test("incomplete output stays a usage limit", async () => {
      script = (c) => {
        c.stdout.emit("data", Buffer.from(LIMIT));
        c.emit("close", 143);
      };
      const exit = await runAgentProcess(spawn, {
        harness,
        call,
        timeoutMinutes: 60,
        completedOutput: () => undefined,
      });
      expect(exit.kind).toBe("usage_limited");
    });
  });

  describe("hanging harnesses", () => {
    function fakeTimers() {
      let now = 0;
      let next = 1;
      const pending = new Map<number, { at: number; callback: () => void }>();
      const timers = {
        set(callback: () => void, ms: number) {
          const id = next++;
          pending.set(id, { at: now + ms, callback });
          return id;
        },
        clear(handle: unknown) {
          pending.delete(handle as number);
        },
      };
      const advance = (ms: number): void => {
        now += ms;
        for (const [id, timer] of pending) {
          if (timer.at > now) continue;
          pending.delete(id);
          timer.callback();
        }
      };
      return { timers, advance };
    }

    const hangingHarness = { ...harness, name: "fake-hanging", hangsAfterUsageLimit: true };

    /**
     * Start a run and wait until `drive` has fed the fake child, so the fake
     * clock never advances before the watch has seen the output.
     */
    async function startDriven(
      watched: Parameters<typeof runAgentProcess>[1]["harness"],
      idleTimers: ReturnType<typeof fakeTimers>["timers"],
      drive: (child: FakeChild) => void,
    ) {
      const driven = Promise.withResolvers<void>();
      script = (c) => {
        drive(c);
        driven.resolve();
      };
      const pending = runAgentProcess(spawn, {
        harness: watched,
        call,
        timeoutMinutes: 60,
        idleTimers,
      });
      await driven.promise;
      return { pending };
    }

    test("stops a flagged process after 60 s of silence after the limit", async () => {
      const clock = fakeTimers();
      const { pending } = await startDriven(hangingHarness, clock.timers, (c) => {
        c.stdout.emit("data", Buffer.from(`${LIMIT}\n`));
      });
      expect(signals).toEqual([]);
      clock.advance(59_999);
      expect(signals).toEqual([]);
      clock.advance(1);
      expect(signals).toEqual(["SIGTERM"]);
      child.emit("close", null);
      const exit = await pending;
      expect(exit.kind).toBe("usage_limited");
    });

    test("does not stop a flagged process while output continues", async () => {
      const clock = fakeTimers();
      const { pending } = await startDriven(hangingHarness, clock.timers, (c) => {
        c.stdout.emit("data", Buffer.from(`${LIMIT}\n`));
        clock.advance(59_000);
        c.stdout.emit("data", Buffer.from("continuing work\n"));
      });
      clock.advance(120_000);
      expect(signals).toEqual([]);
      child.emit("close", 0);
      expect((await pending).kind).toBe("exited");
    });

    test("never stops a harness that does not declare the trait", async () => {
      const clock = fakeTimers();
      const { pending } = await startDriven(harness, clock.timers, (c) => {
        c.stdout.emit("data", Buffer.from(`${LIMIT}\n`));
      });
      clock.advance(120_000);
      expect(signals).toEqual([]);
      child.emit("close", 1);
      await pending;
    });
  });

  test("a timeout wins over a usage limit in the output", async () => {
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
    expect(cleanups).toBeGreaterThan(0);
  });

  test("releases the sandbox and temp directory when a spawn error has no close", async () => {
    await run((c) => void c.emit("error", new Error("spawn ENOENT")));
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
        call,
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
