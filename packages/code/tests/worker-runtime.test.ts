import { describe, expect, test } from "bun:test";

import { createWorkerShutdownHandler } from "../src/worker";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";

const CONFIG_TOML = `
[defaults]
tracker = "markdown"
poll_interval = 60

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

function config() {
  return parseWorkspaceConfig(CONFIG_TOML);
}

function withPollInterval(seconds: number) {
  const next = config();
  next.defaults.pollIntervalSeconds = seconds;
  return next;
}

describe("createWorkerRuntime reload listeners", () => {
  test("notifies poll-interval listeners only when the interval changes", () => {
    const runtime = createWorkerRuntime(config());
    const seen: number[] = [];
    runtime.onPollIntervalChange((seconds) => seen.push(seconds));

    runtime.applyConfig(withPollInterval(60));
    expect(seen).toEqual([]);
    runtime.applyConfig(withPollInterval(30));
    expect(seen).toEqual([30]);
    expect(runtime.pollIntervalSeconds()).toBe(30);
  });

  test("an unsubscribed poll-interval listener is not called again", () => {
    const runtime = createWorkerRuntime(config());
    const seen: number[] = [];
    const unsubscribe = runtime.onPollIntervalChange((seconds) => seen.push(seconds));
    runtime.applyConfig(withPollInterval(30));
    unsubscribe();
    runtime.applyConfig(withPollInterval(15));
    expect(seen).toEqual([30]);
  });

  test("runs config listeners on every reload, after the interval listeners", () => {
    const runtime = createWorkerRuntime(config());
    const order: string[] = [];
    runtime.onConfigApplied(() => order.push("config:a"));
    runtime.onPollIntervalChange(() => order.push("interval"));
    runtime.onConfigApplied(() => order.push("config:b"));

    runtime.applyConfig(withPollInterval(30));
    runtime.applyConfig(withPollInterval(30));
    expect(order).toEqual(["interval", "config:a", "config:b", "config:a", "config:b"]);
  });
});

describe("createWorkerRuntime stop hooks", () => {
  test("run in reverse registration order", async () => {
    const runtime = createWorkerRuntime(config());
    const order: string[] = [];
    for (const name of ["retry queue", "injected tasks", "reloader", "dashboard"]) {
      runtime.onStop(name, () => {
        order.push(name);
      });
    }
    await runtime.stop();
    expect(order).toEqual(["dashboard", "reloader", "injected tasks", "retry queue"]);
  });

  test("each hook runs exactly once, even when stop is called again", async () => {
    const runtime = createWorkerRuntime(config());
    let calls = 0;
    runtime.onStop("store", () => {
      calls++;
    });
    await Promise.all([runtime.stop(), runtime.stop()]);
    await runtime.stop();
    expect(calls).toBe(1);
  });

  test("a throwing hook does not stop the remaining hooks", async () => {
    const runtime = createWorkerRuntime(config());
    const order: string[] = [];
    runtime.onStop("first", () => {
      order.push("first");
    });
    runtime.onStop("broken", () => {
      throw new Error("boom");
    });
    runtime.onStop("last", async () => {
      order.push("last");
    });
    await runtime.stop();
    expect(order).toEqual(["last", "first"]);
  });
});

describe("worker shutdown through the runtime", () => {
  /** Run one SIGTERM through the worker's shutdown handler; return the event log and exit code. */
  async function shutDown(runtime: ReturnType<typeof createWorkerRuntime>, log: string[]) {
    let exitCode: number | undefined;
    const handler = createWorkerShutdownHandler({
      acquirers: [{ name: "poll:tasks", stop: () => void log.push("acquirer stopped") }],
      lock: { release: () => void log.push("lock released") },
      onShutdown: () => runtime.stop(),
      finalExitCode: () => {
        log.push("final exit code");
        return 75;
      },
      flush: async () => {},
      exit: (code) => {
        exitCode = code;
      },
    });
    await handler("SIGTERM");
    return exitCode;
  }

  test("releases the dashboard socket before the final exit code is set", async () => {
    const runtime = createWorkerRuntime(config());
    const log: string[] = [];
    runtime.onStop("retry queue", () => void log.push("retry queue closed"));
    runtime.onStop("config reloader", () => void log.push("reloader stopped"));
    runtime.onStop("dashboard server", () => void log.push("dashboard released"));
    runtime.onStop("restart watcher", () => void log.push("restart watcher stopped"));

    const code = await shutDown(runtime, log);
    expect(log).toEqual([
      "acquirer stopped",
      "restart watcher stopped",
      "dashboard released",
      "reloader stopped",
      "retry queue closed",
      "lock released",
      "final exit code",
    ]);
    expect(code).toBe(75);
  });

  test("a throwing stop hook keeps the other hooks and the exit code", async () => {
    const runtime = createWorkerRuntime(config());
    const log: string[] = [];
    runtime.onStop("retry queue", () => void log.push("retry queue closed"));
    runtime.onStop("broken", () => {
      throw new Error("boom");
    });
    runtime.onStop("dashboard server", () => void log.push("dashboard released"));

    const code = await shutDown(runtime, log);
    expect(log).toContain("dashboard released");
    expect(log).toContain("retry queue closed");
    expect(code).toBe(75);
  });
});
