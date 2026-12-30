import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cliPath, isProcessRunning, WorkerFixture } from "../../helpers/worker";

interface RestartDoc {
  schema: string;
  result: string;
  code?: string;
  previousPid?: number;
  pid?: number;
}

test.skipIf(!existsSync(cliPath))(
  "worker restart --when-idle releases the hold when running jobs outlast --timeout",
  async () => {
    const worker = new WorkerFixture({
      env: { E2E_AGENT_DELAY_MS: "8000" },
      workspaceTomlExtra: 'task_query = "status=todo"',
    });
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      await worker.addTask({
        title: "Keep the worker busy",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      const previousPid = worker.daemonPid();
      await worker.waitFor(
        "the agent run to start",
        () => (worker.agentInvocations().length > 0 ? true : undefined),
        30_000,
      );

      const result = await worker.runCli([
        "worker",
        "restart",
        "--when-idle",
        "--timeout",
        "1",
        "--json",
      ]);
      const doc = JSON.parse(result.stdout.trim()) as RestartDoc;
      expect(result.exitCode, `${result.stderr}\n${worker.tail()}`).toBe(1);
      expect(doc.result).toBe("released");
      // The timeout releases admissions instead of leaving the worker paused.
      expect(worker.running, worker.tail()).toBe(true);
      expect(worker.daemonPid()).toBe(previousPid);
    } finally {
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "a restart-only config change schedules a when-idle restart on its own",
  async () => {
    const worker = new WorkerFixture({
      workspaceTomlExtra: 'task_query = "status=todo"',
    });
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      const task = await worker.addTask({
        title: "Settle before editing",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      const previousPid = worker.daemonPid();
      expect(previousPid).toBeDefined();
      await worker.waitForSettled(task.id);

      const configPath = join(worker.workspaceDir, "workspace.toml");
      const before = readFileSync(configPath, "utf8").trimEnd();
      writeFileSync(configPath, `${before}\n\n[dashboard]\ntailscale_autodetect = false\n`);
      const deadline = Date.now() + 60_000;
      let currentPid = previousPid;
      while (Date.now() < deadline) {
        currentPid = worker.daemonPid() ?? previousPid;
        if (currentPid !== previousPid) break;
        await Bun.sleep(100);
      }
      expect(currentPid, worker.tail()).not.toBe(previousPid);
      expect(worker.logs).toContain("Restart-only settings changed ([dashboard])");
      expect(worker.logs).toContain("restart scheduled once running jobs finish");
      // Handover spawns a detached successor and the fixture's original child
      // exits, so liveness belongs to the new lock holder, not `worker.running`.
      expect(currentPid, worker.tail()).toBeDefined();
      expect(isProcessRunning(currentPid!), worker.tail()).toBe(true);
      expect(worker.daemonPid()).toBe(currentPid);
    } finally {
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker restart --when-idle refuses to start a worker and restarts a running one",
  async () => {
    const worker = new WorkerFixture({
      workspaceTomlExtra: 'task_query = "status=todo"',
    });
    try {
      await worker.prepare();
      // The markdown tracker needs a directory even when the test never seeds a
      // ready task; the query keeps the worker alive across the restart.
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;

      const absent = await worker.runCli(["worker", "restart", "--when-idle", "--json"]);
      const absentDoc = JSON.parse(absent.stdout.trim()) as RestartDoc;
      expect(absent.exitCode, absent.stderr).toBe(1);
      expect(absentDoc.result).toBe("error");
      expect(absentDoc.code).toBe("no_worker");
      expect(worker.daemonPid()).toBeUndefined();

      // The fixture only stays up with work configured; an injected task is
      // the documented way to give it one without tracker credentials.
      await worker.addTask({
        title: "Seed the worker",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      const previousPid = worker.daemonPid();
      expect(previousPid).toBeDefined();

      const restarted = await worker.runCli([
        "worker",
        "restart",
        "--when-idle",
        "--timeout",
        "30",
        "--json",
      ]);
      const doc = JSON.parse(restarted.stdout.trim()) as RestartDoc;
      expect(
        restarted.exitCode,
        `${restarted.stdout}\n${restarted.stderr}\n--- worker log ---\n${worker.tail()}`,
      ).toBe(0);
      expect(doc.schema).toBe("devintern.worker-restart");
      expect(doc.result).toBe("restarted");
      expect(doc.previousPid).toBe(previousPid);
      expect(doc.pid).toBeDefined();
      expect(doc.pid).not.toBe(previousPid);

      // The replacement holds the workspace lock and answers status.
      const status = await worker.runCli(["worker", "status", "--json"]);
      const statusDoc = JSON.parse(status.stdout.trim()) as {
        worker?: { status?: string; pid?: number };
      };
      expect(statusDoc.worker?.status, status.stderr).toBe("running");
      expect(statusDoc.worker?.pid).toBe(doc.pid);
    } finally {
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  // Readiness + one restart handover (successor startup included).
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "a task added during the restart hold stays untouched and runs promptly after the restart",
  async () => {
    const worker = new WorkerFixture({
      // Room for both tasks, so only the hold keeps the second one from starting.
      maxConcurrency: 2,
      maxConcurrencyPerRepo: 2,
      env: { E2E_AGENT_DELAY_MS: "10000" },
      workspaceTomlExtra: 'task_query = "status=todo"',
    });
    let restart: ReturnType<WorkerFixture["spawnCli"]> | undefined;
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      await worker.addTask({
        title: "Keep the worker busy",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      await worker.waitFor(
        "the agent run to start",
        () => (worker.agentInvocations().length > 0 ? true : undefined),
        30_000,
      );

      restart = worker.spawnCli(["worker", "restart", "--when-idle", "--timeout", "60", "--json"]);
      await worker.waitForOutput(/holding new admissions/, 20_000, "the admission hold");
      const held = await worker.addTask({
        title: "Queued during the hold",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      // Several drain ticks (1s each) while the first task is still running.
      await Bun.sleep(3500);
      expect(worker.injectedTask(held.id), worker.tail()).toMatchObject({
        status: "pending",
        started_at: null,
      });
      expect(worker.injectedDeferral(held.id)).toEqual({ defer_count: 0, not_before: null });
      expect(worker.logs).not.toContain(`running ${held.task_key}`);

      const result = await restart.result;
      expect(result.exitCode, `${result.stdout}\n${result.stderr}\n${worker.tail()}`).toBe(0);
      expect((JSON.parse(result.stdout.trim()) as RestartDoc).result).toBe("restarted");

      // Well under the first deferral backoff (1m). The original daemon is
      // gone, so poll the queue directly instead of through `waitFor`.
      const deadline = Date.now() + 30_000;
      while (worker.injectedTask(held.id)?.started_at === null && Date.now() < deadline) {
        await Bun.sleep(200);
      }
      expect(worker.injectedTask(held.id)?.started_at).toBeNumber();
      expect(worker.injectedDeferral(held.id)).toEqual({ defer_count: 0, not_before: null });
    } finally {
      restart?.kill();
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  150_000,
);

test.skipIf(!existsSync(cliPath))(
  "an automation due during the restart hold runs once after the restart",
  async () => {
    // Never fires on its own; the test moves the durable cursor into the past.
    const cron = "0 0 1 1 *";
    const id = "due-during-hold";
    const prompt = "E2E_NO_CHANGE: inspect the repository and make no changes.";
    const worker = new WorkerFixture({
      maxConcurrency: 2,
      env: { E2E_AGENT_DELAY_MS: "10000" },
      workspaceTomlExtra: 'task_query = "status=todo"',
      automations: [{ id, cron, prompt, openPr: true, allowNoChanges: true }],
    });
    let restart: ReturnType<WorkerFixture["spawnCli"]> | undefined;
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      await worker.addTask({
        title: "Keep the worker busy",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      await worker.waitFor(
        "the agent run to start",
        () => (worker.agentInvocations().length > 0 ? true : undefined),
        30_000,
      );
      await worker.waitFor("the automation to register its schedule", () =>
        worker.automationSchedules().find((row) => row.automation_id === id),
      );

      restart = worker.spawnCli(["worker", "restart", "--when-idle", "--timeout", "60", "--json"]);
      await worker.waitForOutput(/holding new admissions/, 20_000, "the admission hold");
      const due = Date.now() - 1_000;
      worker.setScheduleNextDue(id, due, { whileRunning: true });
      // A reload re-arms the live timer from the moved cursor.
      worker.appendAutomation({ id: "reload-nudge", enabled: false, cron, prompt });
      await worker.waitForOutput(
        /\[automation:due-during-hold\] occurrence held/,
        20_000,
        "the due occurrence to be held",
      );
      expect(worker.automationSchedules().find((row) => row.automation_id === id)).toMatchObject({
        next_due_at: due,
        last_scheduled_at: null,
      });
      expect(worker.automationRuns(id)).toEqual([]);
      expect(worker.logs).not.toContain("occurrence skipped");

      const result = await restart.result;
      expect(result.exitCode, `${result.stdout}\n${result.stderr}\n${worker.tail()}`).toBe(0);
      expect((JSON.parse(result.stdout.trim()) as RestartDoc).result).toBe("restarted");

      // The original daemon is gone, so poll the queue directly.
      const settled = () => worker.automationRuns(id).find((run) => run.status !== "in_progress");
      const deadline = Date.now() + 60_000;
      while (!settled() && Date.now() < deadline) await Bun.sleep(200);
      expect(settled()).toMatchObject({ origin: "scheduled", status: "succeeded" });

      // Several more ticks' worth of time: the occurrence is consumed once.
      await Bun.sleep(3000);
      expect(worker.automationRuns(id)).toHaveLength(1);
      const row = worker.automationSchedules().find((entry) => entry.automation_id === id);
      expect(row?.last_scheduled_at).toBe(due);
      expect(row?.next_due_at).toBeGreaterThan(Date.now());
    } finally {
      restart?.kill();
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "a tracker ticket that becomes ready during the restart hold is not claimed until the restart",
  async () => {
    const worker = new WorkerFixture({
      maxConcurrency: 2,
      maxConcurrencyPerRepo: 2,
      env: { E2E_AGENT_DELAY_MS: "10000" },
      workspaceTomlExtra: 'poll_interval = 1\ntask_query = "status=todo"',
    });
    let restart: ReturnType<WorkerFixture["spawnCli"]> | undefined;
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      await worker.addTask({
        title: "Keep the worker busy",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      await worker.waitFor(
        "the agent run to start",
        () => (worker.agentInvocations().length > 0 ? true : undefined),
        30_000,
      );

      restart = worker.spawnCli(["worker", "restart", "--when-idle", "--timeout", "60", "--json"]);
      await worker.waitForOutput(/holding new admissions/, 20_000, "the admission hold");
      writeFileSync(
        join(tasksDir, "ready-during-hold.md"),
        "---\nstatus: todo\n---\n# Change the greeting\n\nChange the greeting to Hello, world! and run bun test.\n",
      );
      await worker.waitForOutput(/pickup paused: the worker is not starting/, 20_000, "the notice");
      // Several poll ticks while the first task is still running.
      await Bun.sleep(3000);
      const ticketRuns = () =>
        worker.runRecords().filter((run) => run.task_key?.includes("ready-during-hold"));
      expect(worker.logs.match(/pickup paused/g), worker.tail()).toHaveLength(1);
      expect(worker.logs).not.toContain("picking up");
      expect(ticketRuns()).toEqual([]);

      const result = await restart.result;
      expect(result.exitCode, `${result.stdout}\n${result.stderr}\n${worker.tail()}`).toBe(0);
      expect((JSON.parse(result.stdout.trim()) as RestartDoc).result).toBe("restarted");

      // The original daemon is gone, so poll the run records directly.
      const deadline = Date.now() + 30_000;
      while (ticketRuns().length === 0 && Date.now() < deadline) await Bun.sleep(200);
      expect(ticketRuns(), JSON.stringify(worker.runRecords())).toHaveLength(1);
    } finally {
      restart?.kill();
      await worker.stopLockHolder();
      await worker.dispose();
    }
  },
  150_000,
);
