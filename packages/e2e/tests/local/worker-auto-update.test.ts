import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AutoUpdateWorker, NEWER_VERSION } from "../../helpers/auto-update-fixture";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixtureOptions } from "../../helpers/worker";

const installCall = `install -g @getdevintern/code@${NEWER_VERSION}`;
const workerTable = (autoUpdate: boolean) => `\n[worker]\nauto_update = ${autoUpdate}`;

/** A worker with an empty markdown task source, so it stays up idle. */
function idleWorker(
  options: WorkerFixtureOptions & { npmExitCode?: number } = {},
): AutoUpdateWorker {
  const { workspaceTomlExtra, ...rest } = options;
  return new AutoUpdateWorker({
    ...rest,
    workspaceTomlExtra: ['task_query = "status=todo"', workspaceTomlExtra]
      .filter(Boolean)
      .join("\n"),
  });
}

async function boot(worker: AutoUpdateWorker): Promise<void> {
  await worker.prepare();
  const tasksDir = join(worker.root, "markdown-tasks");
  mkdirSync(tasksDir, { recursive: true });
  worker.env.MARKDOWN_TASKS_DIR = tasksDir;
}

test.skipIf(!existsSync(cliPath))(
  "an idle worker installs a newer release, then exits for the service manager",
  async () => {
    const worker = idleWorker();
    try {
      await boot(worker);
      worker.start();
      const deadline = Date.now() + 40_000;
      while (worker.exitStatus === undefined && Date.now() < deadline) await Bun.sleep(100);
      await worker.stop();
      expect(worker.logs).toMatch(/Updated devintern to 99\.0\.0/);
      expect(worker.npmCalls(), worker.tail()).toEqual([installCall]);
      expect(worker.registry.requests).toEqual(["/@getdevintern/code/latest"]);
      expect(worker.exitStatus, worker.tail()).toBe(1);
      expect(worker.logs).toContain("restart-requested status");
    } finally {
      await worker.dispose();
    }
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "a busy worker installs only after its task settles",
  async () => {
    const worker = idleWorker();
    const agentGate = join(worker.root, "agent-gate");
    worker.env.E2E_AGENT_GATE = agentGate;
    try {
      await boot(worker);
      // The 1 s update tick starts before the injected-task poller claims
      // anything, so an update that is already due would install while the
      // queued task is still unclaimed. Hold the check off with a fresh cache
      // entry, and make it due only once the agent is running. A `running` row
      // is too early: the task's CLI process runs its own startup update check
      // against the same cache (and the real registry, as it has no preload),
      // so removing the entry before then lets it write one that is not due.
      const cachePath = join(worker.root, "home", ".devintern", "update-check.json");
      mkdirSync(join(worker.root, "home", ".devintern"), { recursive: true });
      writeFileSync(
        cachePath,
        JSON.stringify({
          "@getdevintern/code": { checkedAt: Date.now(), latestVersion: "0.0.1" },
        }),
      );
      const task = await worker.addTask({ title: "Stay busy", body: "Change the greeting." });
      worker.start();
      await worker.waitFor(
        "the agent to start",
        () => (worker.agentInvocations().length > 0 ? true : undefined),
        40_000,
      );
      expect(worker.npmCalls()).toEqual([]);
      rmSync(cachePath, { force: true });
      await worker.waitForOutput(
        /agent work is in progress; waiting for idle/,
        40_000,
        "busy wait",
      );
      // Two more 1 s ticks with the agent still held: nothing may install.
      await Bun.sleep(2_000);
      expect(worker.injectedTask(task.id)?.status, worker.tail()).toBe("running");
      expect(worker.npmCalls(), worker.tail()).toEqual([]);
      expect(worker.registry.requests).toEqual([]);
      writeFileSync(agentGate, "");
      // Do not poll for the settled row first: the update lands within one
      // 1 s tick of the task finishing and the worker then exits, so a poll
      // can find the daemon gone. The row stays readable after exit.
      await worker.waitForOutput(/Updated devintern to 99\.0\.0/, 40_000, "the update");
      expect(worker.injectedTask(task.id)?.status, worker.tail()).toBe("done");
      expect(worker.npmCalls(), worker.tail()).toEqual([installCall]);
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "[worker] auto_update = false and --no-update install nothing and poll no further",
  async () => {
    const configOff = idleWorker({ workspaceTomlExtra: workerTable(false) });
    const flagOff = idleWorker({ daemonArgs: ["--no-update"] });
    try {
      for (const [worker, pattern] of [
        [configOff, /disabled by \[worker\] auto_update = false/],
        [flagOff, /disabled by DEVINTERN_NO_UPDATE\/--no-update/],
      ] as const) {
        await boot(worker);
        worker.start();
        await worker.waitForOutput(pattern, 40_000, "opt-out notice");
      }
      // Observed: the CLI's startup notice (non-installing) still reads the
      // registry once before the worker starts, even with auto_update = false.
      const startupRequests = configOff.registry.requests.length;
      expect(startupRequests).toBeLessThanOrEqual(1);
      // Several more 1 s ticks must stay quiet.
      await Bun.sleep(3_000);
      expect(configOff.registry.requests).toHaveLength(startupRequests);
      expect(flagOff.registry.requests, flagOff.tail()).toEqual([]);
      for (const worker of [configOff, flagOff]) {
        expect(worker.npmCalls()).toEqual([]);
        expect(worker.running, worker.tail()).toBe(true);
      }
    } finally {
      await Promise.allSettled([configOff.dispose(), flagOff.dispose()]);
    }
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "a failed install is non-fatal and is not retried on the next ticks",
  async () => {
    const worker = idleWorker({ npmExitCode: 1 });
    try {
      await boot(worker);
      worker.start();
      await worker.waitForOutput(/Failed to update devintern/, 40_000, "install failure");
      await Bun.sleep(3_000);
      expect(worker.npmCalls()).toEqual([installCall]);
      expect(worker.running, worker.tail()).toBe(true);
      const task = await worker.addTask({ title: "Still served", body: "Change the greeting." });
      const settled = await worker.waitForSettled(task.id);
      expect(settled.task.status).toBe("done");
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);
