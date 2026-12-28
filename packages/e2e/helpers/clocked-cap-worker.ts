/**
 * An offline worker with a daily cap whose wall clock the test can move
 * (`shifted-clock-preload.cjs`), and whose re-checks of held jobs it can count
 * (`admission-recheck-preload.cjs`).
 *
 * Only the daemon's clock moves. Task processes keep real time and write their
 * own run records with it, so a record never lands on the daemon's later day.
 * The worker's `TZ` is a fixed-offset zone where it is about noon, which keeps
 * the real time of day away from the local midnight under test.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardBaseUrl, waitForDashboardHealth } from "./dashboard";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { releaseAll } from "./tracker-forge-pr";
import { freePort } from "./webhook-server";
import { WorkerFixture } from "./worker";

const CLOCK_PRELOAD = join(import.meta.dir, "shifted-clock-preload.cjs");
const RECHECK_PRELOAD = join(import.meta.dir, "admission-recheck-preload.cjs");
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

/** `dailyCap` of `worker status --json`. */
export interface DailyCapReport {
  runs: number;
  agentMinutes: number;
  reached?: string;
}

/** The fields of a `GET /api/queue` item these tests read. */
export interface QueueEntry {
  taskKey?: string;
  waitingOn?: string;
  blockReason?: string;
}

/** A zone in which it is about noon at `now`, and the next local midnight there. */
function noonZone(now: number): { timeZone: string; nextMidnight: number } {
  const offsetHours = 12 - new Date(now).getUTCHours();
  // `Etc/GMT` names invert the sign: `Etc/GMT-3` is UTC+3.
  const timeZone = offsetHours > 0 ? `Etc/GMT-${offsetHours}` : `Etc/GMT+${-offsetHours}`;
  const shifted = now + offsetHours * HOUR_MS;
  const day = 24 * HOUR_MS;
  return {
    timeZone,
    nextMidnight: (Math.floor(shifted / day) + 1) * day - offsetHours * HOUR_MS,
  };
}

export class ClockedCapWorker {
  /** The local midnight that ends the worker's current day (epoch ms). */
  readonly nextMidnight: number;

  private constructor(
    readonly worker: WorkerFixture,
    private readonly baseUrl: string,
    private readonly proxy: RecordingProxy,
  ) {
    const { timeZone, nextMidnight } = noonZone(Date.now());
    this.nextMidnight = nextMidnight;
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      TZ: timeZone,
      E2E_CLOCK_OFFSET_FILE: join(worker.root, "clock-offset"),
      E2E_ADMISSION_RECHECKS: join(worker.root, "admission-rechecks"),
    });
    writeFileSync(worker.env.E2E_CLOCK_OFFSET_FILE!, "0");
  }

  /** Run `body` with a prepared, not yet started worker, then check egress and release it. */
  static async use(
    options: { cap: string; concurrency?: number },
    body: (context: ClockedCapWorker) => Promise<void>,
  ): Promise<void> {
    const proxy = await startRecordingProxy();
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      const port = await freePort();
      worker = new WorkerFixture({
        rootPrefix: "devintern-e2e-clocked-cap-",
        dashboard: { port, tailscaleAutodetect: false },
        maxConcurrency: options.concurrency,
        maxConcurrencyPerRepo: options.concurrency,
        daemonBunArgs: ["--preload", CLOCK_PRELOAD, "--preload", RECHECK_PRELOAD],
      });
      await worker.prepare();
      const tomlPath = join(worker.workspaceDir, "workspace.toml");
      const toml = readFileSync(tomlPath, "utf8");
      const table = "[workspace.execution]\n";
      if (!toml.includes(table)) throw new Error(`no ${table.trim()} in the generated config`);
      writeFileSync(tomlPath, toml.replace(table, `${table}${options.cap}\n`));
      const context = new ClockedCapWorker(worker, dashboardBaseUrl("127.0.0.1", port), proxy);
      await body(context);
      const egress = proxy.requests();
      if (egress.length > 0) throw new Error(`unexpected egress: ${JSON.stringify(egress)}`);
    } catch (error) {
      failure = error;
    }
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["recording proxy", () => proxy.close()],
      ],
      failure,
      [],
    );
    if (failure) throw failure;
  }

  async start(): Promise<void> {
    const { worker } = this;
    worker.start();
    await worker.waitForReady(60_000);
    await waitForDashboardHealth(this.baseUrl, {
      assertAlive: () => {
        if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
      },
      describe: () => worker.tail(),
    });
  }

  /** Set the daemon's clock to `target`; it keeps running from there. */
  moveClockTo(target: number): void {
    const path = this.worker.env.E2E_CLOCK_OFFSET_FILE!;
    // Renamed into place: the daemon reads the file on every `Date.now()`.
    writeFileSync(`${path}.next`, String(target - Date.now()));
    renameSync(`${path}.next`, path);
  }

  /** Wait until the daemon re-checked its held jobs `count` more times at or after `since`. */
  async moreRechecks(count: number, since = 0): Promise<void> {
    const path = this.worker.env.E2E_ADMISSION_RECHECKS!;
    const passes = () =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .split("\n")
            .filter((line) => line !== "" && Number(line) >= since).length
        : 0;
    const target = passes() + count;
    await this.worker.waitFor(
      `${count} more re-checks of the held jobs`,
      () => (passes() >= target ? true : undefined),
      60_000,
    );
  }

  /** `worker status --json` as run at the daemon's time instead of real time. */
  async status(env: Record<string, string> = {}): Promise<DailyCapReport> {
    const result = await this.worker.runCli(["worker", "status", "--json"], {
      env: { BUN_OPTIONS: `--preload ${CLOCK_PRELOAD}`, ...env },
    });
    if (result.exitCode !== 0) throw new Error(`worker status failed: ${result.stderr}`);
    const { dailyCap } = JSON.parse(result.stdout) as { dailyCap?: DailyCapReport };
    if (!dailyCap) throw new Error(`worker status has no dailyCap: ${result.stdout}`);
    return dailyCap;
  }

  /** `GET /api/queue` entries of one task. */
  async queued(taskKey: string): Promise<QueueEntry[]> {
    const response = await fetch(`${this.baseUrl}/api/queue`);
    const { items } = (await response.json()) as { items: QueueEntry[] };
    return items.filter((item) => item.taskKey === taskKey);
  }

  /** State for failure messages. */
  detail(): string {
    const { worker } = this;
    return [
      `runs: ${JSON.stringify(worker.runRecords())}`,
      `agent: ${JSON.stringify(worker.agentTimeline())}`,
      `tasks: ${JSON.stringify(worker.injectedRows())}`,
      worker.tail(),
    ].join("\n");
  }
}
