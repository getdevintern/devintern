/**
 * Host memory and disk admission hold new jobs, fully offline.
 *
 * A real `devintern worker` runs with `helpers/fake-host-pressure-preload.cjs`,
 * which answers `/proc/meminfo`, `/proc/pressure/memory`, and `statfsSync` of
 * the worker's temp and workspace directories from a JSON control file the test rewrites while
 * the worker runs. Each gate must hold an injected task (no run record, the
 * agent never starts), say why in the worker log, leave an already running job
 * alone, and start the task by itself once the signal clears. While held, the
 * task is listed once with its reason by `GET /api/queue` (embedded
 * dashboard); `worker queue` does not list held tasks (documented). With
 * `DEVINTERN_MEMORY_ADMISSION=0` / `DEVINTERN_DISK_ADMISSION=0` the same
 * pressure holds nothing.
 */
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dashboardBaseUrl, waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerInjectedTask } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const PRELOAD = resolve(import.meta.dir, "../../helpers/fake-host-pressure-preload.cjs");
/** Long enough that a held task would have started if the gate did not hold it. */
const QUIET_MS = 4_000;
const BODY = "Change the greeting to Hello, world! and run bun test.";

/** Control-file state the preload serves; every field is optional (healthy by default). */
interface HostState {
  memAvailableKb?: number;
  psiSomeAvg10?: number;
  /** The filesystem of the temp directory. */
  disk?: { bavail?: number; ffree?: number };
  /** The filesystem of the workspace directory. */
  workspaceDisk?: { bavail?: number; ffree?: number };
}

const LOW_MEMORY: HostState = { memAvailableKb: 500 * 1024 };
const HIGH_PSI: HostState = { psiSomeAvg10: 60 };
const FULL_DISK: HostState = { disk: { bavail: 100_000 } };
const NO_INODES: HostState = { disk: { ffree: 5_000 } };
const FULL_WORKSPACE_DISK: HostState = { workspaceDisk: { bavail: 100_000 } };
const NO_WORKSPACE_INODES: HostState = { workspaceDisk: { ffree: 5_000 } };
const HEALTHY: HostState = {};

interface QueueEntry {
  taskKey?: string;
  waitingOn?: string;
  message?: string;
  blockReason?: string;
}

/** What the queue says about a task held by each gate. */
const WAITING_MESSAGE = {
  memory: "Waiting for the host to have enough free memory",
  disk: "Waiting for free disk space",
};

const PAUSE = "⏸️  \\[worker\\] pausing new jobs: ";
const MEMORY_RELEASE = "no jobs are waiting on memory any more";
const DISK_RELEASE = "no jobs are waiting on free disk space any more";

function entriesFor(task: WorkerInjectedTask, body: unknown): QueueEntry[] {
  return (body as { items: QueueEntry[] }).items.filter((item) => item.taskKey === task.task_key);
}

class PressuredWorker {
  readonly worker: WorkerFixture;
  readonly controlFile: string;
  readonly gateFile: string;
  private readonly baseUrl: string | undefined;

  constructor(env: Record<string, string> = {}, maxConcurrency = 2, dashboardPort?: number) {
    this.baseUrl =
      dashboardPort === undefined ? undefined : dashboardBaseUrl("127.0.0.1", dashboardPort);
    this.worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-host-admission-",
      maxConcurrency,
      maxConcurrencyPerRepo: maxConcurrency,
      daemonBunArgs: ["--preload", PRELOAD],
      env,
      ...(dashboardPort === undefined
        ? {}
        : { dashboard: { port: dashboardPort, tailscaleAutodetect: false } }),
    });
    this.controlFile = join(this.worker.root, "host-pressure.json");
    this.gateFile = join(this.worker.root, "agent-gate");
    // The worker's `os.tmpdir()` is the fixture root (TMPDIR), the path the
    // disk gate reads first; the workspace directory is the one it reads next.
    this.worker.env.E2E_HOST_PRESSURE_FILE = this.controlFile;
    this.worker.env.E2E_FAKE_DISK_PATH = this.worker.root;
    this.worker.env.E2E_FAKE_WORKSPACE_DISK_PATH = this.worker.workspaceDir;
    this.setState(HEALTHY);
  }

  setState(state: HostState): void {
    writeFileSync(this.controlFile, JSON.stringify(state));
  }

  /** Start the worker with one task already queued (an injection-only worker needs pending work). */
  async startUp(firstTitle: string): Promise<WorkerInjectedTask> {
    await this.worker.prepare();
    const first = await this.add(firstTitle);
    // Positive control for the CLI: it does list a task while it is pending.
    expect(await this.cliQueue(first)).toHaveLength(1);
    this.worker.start();
    await this.worker.waitForReady();
    if (this.baseUrl !== undefined) {
      await waitForDashboardHealth(this.baseUrl, {
        assertAlive: () => {
          if (!this.worker.running) throw new Error(`worker exited\n${this.worker.tail()}`);
        },
        describe: () => this.worker.tail(),
      });
    }
    return first;
  }

  /** The `GET /api/queue` entries for one task. */
  async apiQueue(task: WorkerInjectedTask): Promise<QueueEntry[]> {
    const response = await fetch(`${this.baseUrl}/api/queue`);
    return entriesFor(task, await response.json());
  }

  /** The `worker queue --json` entries for one task. */
  async cliQueue(task: WorkerInjectedTask): Promise<QueueEntry[]> {
    const result = await this.worker.runCli(["worker", "queue", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    return entriesFor(task, JSON.parse(result.stdout));
  }

  /**
   * The API lists the held task exactly once, with the gate that holds it. The
   * CLI reads only the database, so it leaves held tasks out.
   */
  async expectListedAsWaiting(
    task: WorkerInjectedTask,
    waitingOn: keyof typeof WAITING_MESSAGE,
  ): Promise<void> {
    const listed = await this.apiQueue(task);
    expect(listed, this.diagnostics()).toHaveLength(1);
    expect(listed[0]).toMatchObject({ waitingOn, message: WAITING_MESSAGE[waitingOn] });
    expect(await this.cliQueue(task), this.diagnostics()).toEqual([]);
  }

  add(title: string): Promise<WorkerInjectedTask> {
    return this.worker.addTask({ title, body: BODY });
  }

  /** How many lines of the worker log match `pattern`. */
  logCount(pattern: RegExp): number {
    return this.worker.logs.split("\n").filter((line) => pattern.test(line)).length;
  }

  /** Wait for the `occurrence`-th matching log line (1-based); earlier phases stay counted. */
  async waitForLog(pattern: RegExp, occurrence: number, label: string): Promise<void> {
    await this.worker.waitFor(
      label,
      () => (this.logCount(pattern) >= occurrence ? true : undefined),
      30_000,
    );
  }

  /** Assert the task stays claimed-but-not-run for a quiet period. */
  async expectHeld(task: WorkerInjectedTask, invocations: number): Promise<void> {
    const until = Date.now() + QUIET_MS;
    while (Date.now() < until) {
      const row = this.worker.injectedTask(task.id);
      expect(row?.status, this.diagnostics()).not.toBe("done");
      expect(row?.status, this.diagnostics()).not.toBe("failed");
      expect(this.worker.runRecords(task.task_key), this.diagnostics()).toHaveLength(0);
      expect(this.worker.agentInvocations(), this.diagnostics()).toHaveLength(invocations);
      expect(this.worker.running, this.diagnostics()).toBe(true);
      await Bun.sleep(200);
    }
  }

  async expectDone(task: WorkerInjectedTask): Promise<void> {
    const settled = await this.worker.waitForSettled(task.id);
    expect(settled.task.status, this.diagnostics()).toBe("done");
    expect(settled.runs, this.diagnostics()).toHaveLength(1);
    expect(settled.runs[0]?.status).toBe("succeeded");
  }

  diagnostics(): string {
    return [
      `runs: ${JSON.stringify(this.worker.runRecords())}`,
      `agent: ${JSON.stringify(this.worker.agentInvocations())}`,
      `tasks: ${JSON.stringify(this.worker.injectedRows())}`,
      this.worker.tail(),
    ].join("\n");
  }
}

cliTest(
  "low host memory holds new jobs, a running job continues, and the held job starts once memory recovers",
  async () => {
    const host = new PressuredWorker({}, 2, await freePort());
    host.worker.env.E2E_AGENT_GATE = host.gateFile;
    const memoryPause = new RegExp(
      `${PAUSE}only \\d+(\\.\\d)? GB of host memory is available \\(need `,
    );
    const psiPause = new RegExp(
      `${PAUSE}the host is under memory pressure \\(PSI some avg10 60%\\)`,
    );
    try {
      // A job already running when the pressure starts is not interrupted.
      const running = await host.startUp("Memory running job");
      await host.worker.waitFor("the first agent run to start", () =>
        host.worker.agentInvocations().length === 1 ? true : undefined,
      );
      host.setState(LOW_MEMORY);
      const held = await host.add("Memory held job");
      await host.waitForLog(memoryPause, 1, "the low-memory pause line");
      await host.expectHeld(held, 1);
      await host.expectListedAsWaiting(held, "memory");
      expect(host.worker.injectedTask(running.id)?.status).toBe("running");

      // The running job finishes under pressure; the held one still waits.
      writeFileSync(host.gateFile, "open");
      await host.expectDone(running);
      await host.expectHeld(held, 1);

      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(MEMORY_RELEASE), 1, "the memory release line");
      await host.expectDone(held);
      expect(await host.apiQueue(held)).toEqual([]);
      expect(host.worker.agentInvocations(), host.diagnostics()).toHaveLength(2);

      // PSI alone (plenty of MemAvailable) also holds.
      host.setState(HIGH_PSI);
      const psiHeld = await host.add("Memory PSI held job");
      await host.waitForLog(psiPause, 1, "the PSI pause line");
      await host.expectHeld(psiHeld, 2);
      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(MEMORY_RELEASE), 2, "the second memory release line");
      await host.expectDone(psiHeld);
      expect(host.logCount(/pausing new jobs: .*(nearly full|nearly out of inodes)/)).toBe(0);
    } finally {
      await host.worker.dispose();
    }
  },
  240_000,
);

cliTest(
  "a nearly full temp filesystem (space or inodes) holds new jobs until it clears",
  async () => {
    const host = new PressuredWorker({}, 1, await freePort());
    try {
      host.setState(FULL_DISK);
      const space = await host.startUp("Disk space held job");
      const path = host.worker.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const spacePause = new RegExp(
        `${PAUSE}${path} is nearly full: \\d+ MB free \\(limit \\d+(\\.\\d)? GB\\)`,
      );
      const inodePause = new RegExp(
        `${PAUSE}${path} is nearly out of inodes: 5,000 free \\(limit 200,000\\)`,
      );

      await host.waitForLog(spacePause, 1, "the disk-space pause line");
      await host.expectHeld(space, 0);
      await host.expectListedAsWaiting(space, "disk");
      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(DISK_RELEASE), 1, "the disk release line");
      await host.expectDone(space);
      expect(await host.apiQueue(space)).toEqual([]);

      host.setState(NO_INODES);
      const inodes = await host.add("Disk inode held job");
      await host.waitForLog(inodePause, 1, "the inode pause line");
      await host.expectHeld(inodes, 1);
      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(DISK_RELEASE), 2, "the second disk release line");
      await host.expectDone(inodes);
      expect(host.logCount(/pausing new jobs: .*memory/)).toBe(0);
    } finally {
      await host.worker.dispose();
    }
  },
  240_000,
);

cliTest(
  "a nearly full workspace filesystem holds new jobs while the temp filesystem is healthy",
  async () => {
    const host = new PressuredWorker({}, 1, await freePort());
    try {
      host.setState(FULL_WORKSPACE_DISK);
      const space = await host.startUp("Workspace space held job");
      const path = host.worker.workspaceDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const spaceReason = `${path} is nearly full: \\d+ MB free \\(limit \\d+(\\.\\d)? GB\\)`;
      const inodeReason = `${path} is nearly out of inodes: 5,000 free \\(limit 200,000\\)`;

      await host.waitForLog(new RegExp(PAUSE + spaceReason), 1, "the workspace-space pause line");
      await host.expectHeld(space, 0);
      await host.expectListedAsWaiting(space, "disk");
      expect((await host.apiQueue(space))[0]?.blockReason).toMatch(new RegExp(`^${spaceReason}$`));
      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(DISK_RELEASE), 1, "the disk release line");
      await host.expectDone(space);
      expect(await host.apiQueue(space)).toEqual([]);
      expect(host.worker.agentInvocations(), host.diagnostics()).toHaveLength(1);

      host.setState(NO_WORKSPACE_INODES);
      const inodes = await host.add("Workspace inode held job");
      await host.waitForLog(new RegExp(PAUSE + inodeReason), 1, "the workspace-inode pause line");
      await host.expectHeld(inodes, 1);
      host.setState(HEALTHY);
      await host.waitForLog(new RegExp(DISK_RELEASE), 2, "the second disk release line");
      await host.expectDone(inodes);
      expect(host.worker.agentInvocations(), host.diagnostics()).toHaveLength(2);
    } finally {
      await host.worker.dispose();
    }
  },
  240_000,
);

cliTest(
  "DEVINTERN_MEMORY_ADMISSION=0 and DEVINTERN_DISK_ADMISSION=0 start a task under fake pressure",
  async () => {
    const host = new PressuredWorker(
      { DEVINTERN_MEMORY_ADMISSION: "0", DEVINTERN_DISK_ADMISSION: "0" },
      1,
    );
    try {
      host.setState({ ...LOW_MEMORY, ...HIGH_PSI, ...FULL_DISK });
      const task = await host.startUp("Gates disabled job");
      await host.expectDone(task);
      expect(host.logCount(/pausing new jobs/), host.diagnostics()).toBe(0);
    } finally {
      await host.worker.dispose();
    }
  },
  180_000,
);
