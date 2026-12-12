import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  ACCESS_RETRY_DELAY_MS,
  createWorkerShutdownHandler,
  startWorkerAccessMonitor,
} from "../src/worker";

describe("startWorkerAccessMonitor", () => {
  test("pauses sources after expiry and resumes after a license is added", async () => {
    let tick: (() => void) | undefined;
    let allowed = false;
    const events: string[] = [];
    const warn = console.warn;
    const log = console.log;
    console.warn = () => undefined;
    console.log = () => undefined;
    try {
      const monitor = startWorkerAccessMonitor({
        acquirers: [
          {
            name: "poll:test",
            start: () => {
              events.push("start");
            },
            stop: () => {
              events.push("stop");
            },
          },
        ],
        check: async () => ({ valid: allowed, message: allowed ? "paid" : "trial expired" }),
        setInterval: ((callback: () => void) => {
          tick = callback;
          return 1 as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
        clearInterval: (() => undefined) as typeof clearInterval,
      });

      tick?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(events).toEqual(["stop"]);

      allowed = true;
      await monitor.checkNow();
      expect(events).toEqual(["stop", "start"]);
      monitor.stop();
    } finally {
      console.warn = warn;
      console.log = log;
    }
  });

  test("uses non-destructive pause and resume when an acquirer provides them", async () => {
    const events: string[] = [];
    let valid = false;
    const warn = console.warn;
    const log = console.log;
    console.warn = () => undefined;
    console.log = () => undefined;
    try {
      const monitor = startWorkerAccessMonitor({
        acquirers: [
          {
            name: "scheduled",
            start: () => {
              events.push("start");
            },
            stop: () => {
              events.push("stop");
            },
            pause: () => {
              events.push("pause");
            },
            resume: () => {
              events.push("resume");
            },
          },
        ],
        check: async () => ({ valid, message: "pilot expired" }),
      });
      await monitor.checkNow();
      valid = true;
      await monitor.checkNow();
      monitor.stop();
      expect(events).toEqual(["pause", "resume"]);
    } finally {
      console.warn = warn;
      console.log = log;
    }
  });
});

describe("startWorkerAccessMonitor early recheck", () => {
  const originalLog = console.log;
  const originalWarn = console.warn;

  beforeEach(() => {
    console.log = () => undefined;
    console.warn = () => undefined;
  });

  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
  });

  function monitorWith(result: { valid: boolean; retryable?: boolean }) {
    const timeouts: Array<{ callback: () => void; delay: number }> = [];
    const cancelled: unknown[] = [];
    const events: string[] = [];
    let current = result;
    const monitor = startWorkerAccessMonitor({
      acquirers: [
        {
          name: "poll:test",
          start: () => {
            events.push("start");
          },
          stop: () => {
            events.push("stop");
          },
        },
      ],
      check: async () => ({ ...current, message: "x" }),
      setTimeout: ((callback: () => void, delay: number) => {
        timeouts.push({ callback, delay });
        return timeouts.length as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((timer: unknown) => {
        cancelled.push(timer);
      }) as typeof clearTimeout,
    });
    return {
      monitor,
      timeouts,
      cancelled,
      events,
      recover: () => {
        current = { valid: true };
      },
    };
  }

  test("rechecks once after 5 minutes when it pauses on a retryable denial", async () => {
    const { monitor, timeouts, events, recover } = monitorWith({ valid: false, retryable: true });

    await monitor.checkNow();
    expect(timeouts.map((timeout) => timeout.delay)).toEqual([ACCESS_RETRY_DELAY_MS]);
    expect(ACCESS_RETRY_DELAY_MS).toBe(5 * 60 * 1000);

    // Still denied: the regular interval takes over.
    await monitor.checkNow();
    expect(timeouts).toHaveLength(1);

    recover();
    timeouts[0]?.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(["stop", "start"]);
    monitor.stop();
  });

  test("waits for the regular interval after a denial that is not retryable", async () => {
    const { monitor, timeouts } = monitorWith({ valid: false });
    await monitor.checkNow();
    expect(timeouts).toEqual([]);
    monitor.stop();
  });

  test("stop cancels the pending recheck", async () => {
    const { monitor, cancelled } = monitorWith({ valid: false, retryable: true });
    await monitor.checkNow();
    monitor.stop();
    expect(cancelled).toEqual([1]);
  });
});

describe("createWorkerShutdownHandler", () => {
  const originalLog = console.log;
  const originalWarn = console.warn;

  beforeEach(() => {
    console.log = () => undefined;
    console.warn = () => undefined;
  });

  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
  });

  test("stops acquirers, awaits mode cleanup, then releases ownership", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [
        {
          name: "first",
          stop: async () => {
            order.push("stop:first");
          },
        },
        {
          name: "second",
          stop: () => {
            order.push("stop:second");
          },
        },
      ],
      onShutdown: async () => {
        order.push("hook");
      },
      lock: { release: () => order.push("lock") },
      capture: { stop: () => order.push("capture") },
      flush: async () => {
        order.push("flush");
      },
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual([
      "stop:first",
      "stop:second",
      "hook",
      "lock",
      "capture",
      "flush",
      "exit:0",
    ]);
  });

  test("starts an admission drain before stopping acquirers and awaits it afterward", async () => {
    const order: string[] = [];
    let finishDrain!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled gate for shutdown ordering.
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
    const handler = createWorkerShutdownHandler({
      acquirers: [
        {
          name: "scheduled",
          stop: () => {
            order.push("stop");
            finishDrain();
          },
        },
      ],
      beginShutdown: () => {
        order.push("begin");
        return drain;
      },
      onShutdown: () => {
        order.push("hook");
      },
      lock: { release: () => order.push("lock") },
      flush: async () => undefined,
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual(["begin", "stop", "hook", "lock", "exit:0"]);
  });

  test("continues cleanup when an acquirer and shutdown hook fail", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [
        {
          name: "broken",
          stop: () => {
            order.push("stop");
            throw new Error("stop failed");
          },
        },
      ],
      onShutdown: () => {
        order.push("hook");
        throw new Error("hook failed");
      },
      lock: { release: () => order.push("lock") },
      flush: async () => {
        order.push("flush");
      },
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual(["stop", "hook", "lock", "flush", "exit:0"]);
  });

  test("bounds a hanging mode-specific shutdown hook", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      // oxlint-disable-next-line promise/avoid-new -- intentionally never settles.
      onShutdown: () => new Promise(() => undefined),
      shutdownTimeoutMs: 5,
      lock: { release: () => order.push("lock") },
      flush: async () => undefined,
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual(["lock", "exit:0"]);
  });

  test("forces a non-zero exit when a second signal arrives", async () => {
    let releaseStop!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled gate for signal ordering.
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const exits: number[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [{ name: "slow", stop: () => stopGate }],
      lock: { release: () => undefined },
      flush: async () => undefined,
      exit: (code) => exits.push(code),
    });

    const firstSignal = handler("SIGTERM");
    await Promise.resolve();
    await handler("SIGINT");

    expect(exits).toEqual([1]);
    releaseStop();
    await firstSignal;
    expect(exits).toEqual([1]);
  });

  test("exits after failures in the final cleanup stages", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: {
        release: () => {
          order.push("lock");
          throw new Error("release failed");
        },
      },
      capture: {
        stop: () => {
          order.push("capture");
          throw new Error("capture failed");
        },
      },
      flush: async () => {
        order.push("flush");
        throw new Error("flush failed");
      },
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual(["lock", "capture", "flush", "exit:0"]);
  });

  test("finalExitCode runs after cleanup and can override the exit status", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: { release: () => order.push("lock") },
      flush: async () => {
        order.push("flush");
      },
      finalExitCode: () => {
        order.push("final");
        return 1;
      },
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    // The hook runs last (after the lock release), so a post-update successor
    // spawn sees the workspace lock already released.
    expect(order).toEqual(["lock", "flush", "final", "exit:1"]);
  });

  test("a listening socket dropped in onShutdown is free before finalExitCode", async () => {
    // Like the dashboard server: bound while the worker runs, and the update
    // handover spawns a successor that rebinds the same port while this
    // process is still alive. The socket must be released during onShutdown,
    // never still bound when finalExitCode runs.
    const daemonSocket = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok"),
    });
    const port = daemonSocket.port;
    let successorBound = false;

    const handler = createWorkerShutdownHandler({
      acquirers: [],
      onShutdown: () => {
        daemonSocket.stop(true);
      },
      lock: { release: () => undefined },
      flush: async () => undefined,
      finalExitCode: () => {
        // What spawnWorkerSuccessor's successor does moments later.
        let probe: ReturnType<typeof Bun.serve> | null = null;
        try {
          probe = Bun.serve({
            port,
            hostname: "127.0.0.1",
            fetch: () => new Response("ok"),
          });
          successorBound = true;
        } catch {
          successorBound = false;
        }
        probe?.stop(true);
        return 0;
      },
      exit: () => undefined,
    });

    await handler("SIGTERM");
    expect(successorBound).toBe(true);
  });

  test("a void finalExitCode keeps the zero exit status", async () => {
    const exits: number[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: { release: () => undefined },
      flush: async () => undefined,
      finalExitCode: () => undefined,
      exit: (code) => exits.push(code),
    });

    await handler("SIGTERM");

    expect(exits).toEqual([0]);
  });

  test("a failing finalExitCode exits zero instead of crashing the handler", async () => {
    const exits: number[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: { release: () => undefined },
      flush: async () => undefined,
      finalExitCode: () => {
        throw new Error("hook failed");
      },
      exit: (code) => exits.push(code),
    });

    await handler("SIGTERM");

    expect(exits).toEqual([0]);
  });

  test("awaits an async finalExitCode before exiting", async () => {
    const exits: number[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: { release: () => undefined },
      flush: async () => undefined,
      finalExitCode: async () => 1,
      exit: (code) => exits.push(code),
    });

    await handler("SIGTERM");

    expect(exits).toEqual([1]);
  });

  test("records a clean stop with the final exit code after releasing the lock", async () => {
    const order: string[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [],
      lock: { release: () => order.push("lock") },
      flush: async () => undefined,
      recordStopped: (code) => order.push(`record:${code}`),
      exit: (code) => order.push(`exit:${code}`),
    });

    await handler("SIGTERM");

    expect(order).toEqual(["lock", "record:0", "exit:0"]);
  });

  test("exits 1 when the whole shutdown outlives its deadline", async () => {
    const exits: number[] = [];
    let release: () => void = () => undefined;
    // oxlint-disable-next-line promise/avoid-new -- a stop that never settles on its own.
    const hanging = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recorded: number[] = [];
    const handler = createWorkerShutdownHandler({
      acquirers: [{ name: "stuck", stop: () => hanging }],
      lock: { release: () => undefined },
      flush: async () => undefined,
      deadlineMs: 20,
      recordStopped: (code) => recorded.push(code),
      exit: (code) => exits.push(code),
    });

    const done = handler("SIGTERM");
    await Bun.sleep(60);
    expect(exits).toEqual([1]);
    release();
    await done;
    // The forced exit is not a clean stop, and nothing exits twice.
    expect(exits).toEqual([1]);
    expect(recorded).toEqual([]);
  });
});
