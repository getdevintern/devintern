/**
 * An offline GitHub worker with Slack and signed-webhook notifications whose
 * wall clock the test can move (`shifted-clock-preload.cjs`), for deliveries
 * tied to a weekday, a time of day, or a long retry delay.
 *
 * Only the daemon's clock moves. Task processes keep real time, so real runs
 * finish before the clock is moved forward.
 */

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readQueueRows } from "./dashboard";
import { GitHubOfflineWorker } from "./github-offline-worker";
import type { GitHubOfflineWorkerOptions } from "./github-offline-worker";
import {
  FAST_TICK_BUN_ARGS,
  HOOK_PATH,
  containsSecret,
  describeRequests,
  expectedSignature,
  lastDeliveryTickAt,
  notificationCredentials,
  notificationsToml,
  redactSecrets,
  writeNotificationEnv,
} from "./notification-delivery";
import { NotificationReceiverFixture } from "./notification-receiver";
import type { NotificationRequestRecord } from "./notification-receiver";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { releaseAll } from "./tracker-forge-pr";
import type { WorkerFixture, WorkerInjectedTask } from "./worker";

const CLOCK_PRELOAD = join(import.meta.dir, "shifted-clock-preload.cjs");
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** The workspace's one automation; it runs only when a test makes it due. */
export const AUTOMATION_ID = "e2e-clocked-automation";

/** A Monday 09:00 in a fixed-offset zone. */
export interface MondaySchedule {
  /** IANA zone, for `[notifications] timezone`. */
  timezone: string;
  /** Epoch ms of Monday 09:00 in {@link timezone}. */
  nineAt: number;
  /** `YYYY-MM-DD` of that Monday. */
  localDay: string;
}

/**
 * A Monday 09:00 between 1 hour and 6.5 days ahead, so runs that finish around
 * `now` are still inside the seven days before it. One zone cannot offer that
 * on every weekday and hour; one of these three always can.
 */
export function upcomingMonday(now: number): MondaySchedule {
  for (const offsetHours of [0, -12, 14]) {
    const offsetMs = offsetHours * HOUR_MS;
    const midnight = Math.floor((now + offsetMs) / DAY_MS) * DAY_MS;
    const daysToMonday = (8 - new Date(midnight).getUTCDay()) % 7;
    for (const days of [daysToMonday, daysToMonday + 7]) {
      const monday = midnight + days * DAY_MS;
      const nineAt = monday + 9 * HOUR_MS - offsetMs;
      if (nineAt - now < HOUR_MS || nineAt - now > 6.5 * DAY_MS) continue;
      // The sign is inverted in the IANA names: `Etc/GMT-14` is UTC+14.
      const sign = offsetHours > 0 ? "-" : "+";
      return {
        timezone: offsetHours === 0 ? "Etc/GMT" : `Etc/GMT${sign}${Math.abs(offsetHours)}`,
        nineAt,
        localDay: new Date(monday).toISOString().slice(0, 10),
      };
    }
  }
  throw new Error(`No upcoming Monday for ${new Date(now).toISOString()}`);
}

interface ChannelRow {
  channel: string;
  last_digest_day: string | null;
  last_digest_at: number | null;
  last_recap_day: string | null;
}

export class ClockedNotifyWorker {
  readonly credentials = notificationCredentials();
  private readonly offline: GitHubOfflineWorker;
  private readonly receiver = NotificationReceiverFixture.start();
  private readonly clockPath: string;
  private proxy: RecordingProxy | undefined;
  /** Output of daemons that were stopped; the fixture keeps only the latest. */
  private earlierLogs = "";

  constructor(
    channels: Parameters<typeof notificationsToml>[0],
    options: GitHubOfflineWorkerOptions = {},
  ) {
    this.offline = new GitHubOfflineWorker({
      ...options,
      workspaceTomlTables: notificationsToml(channels),
      daemonBunArgs: [...FAST_TICK_BUN_ARGS, "--preload", CLOCK_PRELOAD],
    });
    this.clockPath = join(this.worker.root, "clock-offset");
  }

  get worker(): WorkerFixture {
    return this.offline.worker;
  }

  /** Prepare the workspace; the clock starts at real time. */
  async setup(): Promise<void> {
    this.proxy = await startRecordingProxy();
    writeFileSync(this.clockPath, "0");
    await this.offline.setup();
    // Also gives the worker configured work, or it would exit on a restart
    // with an empty queue.
    this.worker.appendAutomation({
      id: AUTOMATION_ID,
      // Half a year away, so moving the clock never makes it due.
      cron: `0 0 1 ${((new Date().getUTCMonth() + 6) % 12) + 1} *`,
      prompt: "E2E_NO_CHANGE: inspect the repository and make no changes if nothing needs doing.",
      repo: this.worker.repoName,
      openPr: false,
      allowNoChanges: true,
    });
    Object.assign(this.worker.env, proxyEnvironment(this.proxy.url), {
      TZ: "UTC",
      E2E_CLOCK_OFFSET_FILE: this.clockPath,
    });
    writeNotificationEnv(this.worker.workspaceDir, this.receiver, this.credentials);
  }

  /** Start the worker, run one real task to an open PR, and wait for a delivery tick. */
  async startWithFinishedRun(): Promise<WorkerInjectedTask> {
    const { worker } = this;
    const task = await worker.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    await this.start();
    const { task: settled } = await worker.waitForSettled(task.id, 90_000);
    if (settled.status !== "done") throw new Error(`task ${settled.status}\n${this.detail()}`);
    await this.laterTicks(1);
    return settled;
  }

  /** Stop the daemon, run `whileStopped`, and start it with the same clock. */
  async restart(whileStopped: () => Promise<void> | void = () => {}): Promise<void> {
    await this.worker.stop();
    this.earlierLogs += this.worker.logs;
    await whileStopped();
    await this.start();
    await this.laterTicks(1);
  }

  private async start(): Promise<void> {
    this.worker.start();
    await this.worker.waitForReady(60_000);
  }

  /** Move the daemon's clock to `target` and wait for one whole delivery tick at that time. */
  async moveClockTo(target: number): Promise<void> {
    writeFileSync(`${this.clockPath}.next`, String(target - Date.now()));
    renameSync(`${this.clockPath}.next`, this.clockPath);
    const { worker } = this;
    await worker.waitFor(
      "a delivery tick at the new time",
      () => ((lastDeliveryTickAt(worker.dbPath) ?? 0) >= target ? true : undefined),
      60_000,
    );
    await this.nextTick();
  }

  /** Wait until `count` more ticks have run to the end. */
  async laterTicks(count: number): Promise<void> {
    // The tick in progress, then `count` whole ones; ticks never overlap, so
    // the start of a tick proves the one before it finished.
    for (let tick = 0; tick <= count; tick++) await this.nextTick();
  }

  private async nextTick(): Promise<void> {
    const { dbPath } = this.worker;
    const before = lastDeliveryTickAt(dbPath);
    await this.worker.waitFor(
      "the next delivery tick",
      () => {
        const at = lastDeliveryTickAt(dbPath);
        return at !== undefined && at !== before ? true : undefined;
      },
      60_000,
    );
  }

  /** Run a built-CLI command at the daemon's shifted time instead of real time. */
  runCliAtWorkerTime(args: string[]) {
    return this.worker.runCli(args, { env: { BUN_OPTIONS: `--preload ${CLOCK_PRELOAD}` } });
  }

  respondToHook(status: number): void {
    this.receiver.respond(HOOK_PATH, status);
  }

  /** Webhook requests; throws when one has a wrong signature. */
  hooks(): NotificationRequestRecord[] {
    const hooks = this.receiver.requestsTo(HOOK_PATH);
    for (const { headers, body } of hooks) {
      const expected = expectedSignature(this.credentials.signingSecret, body);
      if (headers["x-devintern-signature"] !== expected) throw new Error("bad webhook signature");
    }
    return hooks;
  }

  /** Text of every Slack message. */
  slackTexts(): string[] {
    return this.receiver
      .requestsTo(this.credentials.slackPath)
      .map(({ body }) => (JSON.parse(body) as { text: string }).text);
  }

  channel(name: "slack" | "webhook"): ChannelRow | undefined {
    return readQueueRows<ChannelRow>(
      this.worker.dbPath,
      "notification_delivery_channels",
      "SELECT channel, last_digest_day, last_digest_at, last_recap_day FROM notification_delivery_channels",
    ).find((row) => row.channel === name);
  }

  /** Leaked credentials, unknown routes, and egress; empty when all is well. */
  violations(): string[] {
    const secrets = [...this.credentials.secrets, this.offline.github.token];
    const logs = this.earlierLogs + this.worker.logs;
    const found: string[] = [];
    if (containsSecret(logs, secrets)) found.push("credential in worker output");
    if (logs.includes(this.receiver.url)) found.push("receiver URL in worker output");
    for (const { path, body } of this.receiver.requests) {
      if (containsSecret(body, secrets)) found.push("credential in a message");
      if (path !== HOOK_PATH && path !== this.credentials.slackPath) found.push("unknown path");
    }
    for (const entry of this.offline.github.unexpectedRequests) {
      found.push(`unexpected GitHub request ${JSON.stringify(entry)}`);
    }
    for (const { method, host } of this.proxy?.requests() ?? []) {
      found.push(`egress ${method} ${host}`);
    }
    return found;
  }

  /** Redacted state for failure messages. */
  detail(): string {
    const lines = [
      `channels: ${JSON.stringify([this.channel("slack"), this.channel("webhook")])}`,
      `runs: ${JSON.stringify(this.worker.runRecords())}`,
      `receiver: ${describeRequests(this.receiver.requests)}`,
      this.offline.detail(),
    ];
    return redactSecrets(lines.join("\n"), this.credentials);
  }

  /** Release everything, each step independently; throws when something is left. */
  async dispose(): Promise<void> {
    const failure = await releaseAll(
      [
        ["GitHub offline worker", () => this.offline.dispose()],
        ["notification receiver", () => this.receiver.dispose()],
        ["recording proxy", () => this.proxy?.close()],
      ],
      undefined,
      this.credentials.secrets,
    );
    if (failure) throw failure;
  }
}

let active: ClockedNotifyWorker | undefined;

/** Create and set up the test's worker, released by {@link disposeClockedNotifyWorker}. */
export async function clockedNotifyWorker(
  ...args: ConstructorParameters<typeof ClockedNotifyWorker>
): Promise<ClockedNotifyWorker> {
  active = new ClockedNotifyWorker(...args);
  await active.setup();
  return active;
}

/** Register with `afterEachCleanup`. */
export async function disposeClockedNotifyWorker(): Promise<void> {
  const fixture = active;
  active = undefined;
  await fixture?.dispose();
}
