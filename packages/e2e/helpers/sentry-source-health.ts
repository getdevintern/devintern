/**
 * Shared setup for the Sentry source-health worker tests: a real worker with
 * the embedded dashboard, one `[[error_monitors]]` source pointing at
 * `providers/fake-sentry.ts`, a signed webhook notification channel
 * (`notify_resolved = true`) on a loopback receiver, and a refusing recording
 * proxy for every non-loopback request.
 *
 * The Sentry token is a random fake string passed through the worker's
 * process env. Diagnostics redact it and every leak check asserts a boolean,
 * so a failing assertion can never print it.
 */

import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dashboardBaseUrl, readQueueRows, waitForDashboardHealth } from "./dashboard";
import { NotificationReceiverFixture } from "./notification-receiver";
import type { NotificationRequestRecord } from "./notification-receiver";
import {
  FAST_TICK_BUN_ARGS,
  HOOK_PATH,
  HOOK_SECRET_ENV,
  HOOK_URL_ENV,
  NOTIFY_DASHBOARD_URL,
  containsSecret,
  deliveryRows,
  describeRequests,
  expectedSignature,
  lastDeliveryTickAt,
  notificationCredentials,
  notificationRows,
  redactSecrets,
  writeNotificationEnv,
} from "./notification-delivery";
import type { NotificationCredentials, WebhookPayload } from "./notification-delivery";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { freePort } from "./webhook-server";
import { WorkerFixture } from "./worker";
import type { WorkerRunRecord } from "./worker";
import { FakeSentryServer } from "../providers/fake-sentry";

/** `[[error_monitors]]` id; also the `sourceId` in `/api/sources` and the group key. */
export const SOURCE_ID = "sentry";
export const PROVIDER = "sentry";
export const SOURCE_GROUP_KEY = `source_unhealthy:${PROVIDER}:${SOURCE_ID}`;
/** Below this the seeded issue is read but not actioned. */
export const MIN_OCCURRENCES = 5;

/** `GET /api/sources` row (`DashboardSourceView`). */
export interface SourceView {
  provider: string;
  sourceId: string;
  status: string;
  checkedAt: number;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  message: string | null;
  retryAfterAt: number | null;
}

/** `GET /api/notifications` row, as far as these tests read it. */
export interface NotificationView {
  id: number;
  kind: string;
  severity: string;
  groupKey: string;
  count: number;
  subject?: string;
  title: string;
  body?: string;
  resolvedAt?: number;
}

/** Persisted `source_status` row, including the streak the API does not serve. */
export interface SourceStatusRow {
  status: string;
  consecutive_failures: number;
  unreadable_streak: number;
  retry_after_at: number | null;
  checked_at: number;
}

export interface SourceHealthHarness {
  worker: WorkerFixture;
  sentry: FakeSentryServer;
  receiver: NotificationReceiverFixture;
  proxy: RecordingProxy;
  credentials: NotificationCredentials;
  token: string;
  baseUrl: string;
  diagnostics: () => string;
}

function monitorToml(sentryUrl: string): string {
  return [
    "[[error_monitors]]",
    `id = "${SOURCE_ID}"`,
    `provider = "${PROVIDER}"`,
    'repo = "fixture"',
    'organization = "e2e-org"',
    'project = "e2e-project"',
    `base_url = "${sentryUrl}"`,
    "poll_interval = 1",
    `min_occurrences = ${MIN_OCCURRENCES}`,
    "max_per_tick = 1",
    "comment_on_action = false",
  ].join("\n");
}

/** Only the signed webhook channel, with resolve messages on. */
function webhookToml(): string {
  return [
    "[notifications]",
    `dashboard_url = "${NOTIFY_DASHBOARD_URL}"`,
    "",
    "[notifications.webhook]",
    `url_env = "${HOOK_URL_ENV}"`,
    `secret_env = "${HOOK_SECRET_ENV}"`,
    "notify_resolved = true",
  ].join("\n");
}

/** Both raw and URL-encoded forms of the Sentry token. */
function tokenForms(token: string): string[] {
  return [...new Set([token, encodeURIComponent(token)])];
}

function redactToken(text: string, token: string): string {
  return tokenForms(token).reduce((out, form) => out.split(form).join("[REDACTED]"), text);
}

/** Assert `text` holds no form of the token; the boolean keeps a failure from echoing it. */
export function expectNoToken(label: string, text: string, token: string): void {
  for (const form of tokenForms(token)) {
    expect(text.includes(form), `${label} contains the Sentry token`).toBe(false);
  }
}

/** Raw bytes of the worker's state database (and WAL). */
export function stateDatabaseText(worker: WorkerFixture): string {
  return [worker.dbPath, `${worker.dbPath}-wal`]
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path).toString("latin1"))
    .join("\n");
}

/** The persisted `source_status` row for the Sentry source, if written yet. */
export function sourceStatusRow(worker: WorkerFixture): SourceStatusRow | undefined {
  return readQueueRows<SourceStatusRow>(
    worker.dbPath,
    "source_status",
    `SELECT status, consecutive_failures, unreadable_streak, retry_after_at, checked_at
     FROM source_status WHERE provider = '${PROVIDER}' AND source_id = '${SOURCE_ID}'`,
  )[0];
}

export function errorMonitorRuns(worker: WorkerFixture): WorkerRunRecord[] {
  return worker.runRecords().filter((record) => record.origin === "error_monitor");
}

export function hookRequests(harness: SourceHealthHarness): NotificationRequestRecord[] {
  return harness.receiver.requestsTo(HOOK_PATH);
}

export async function getJson<T>(harness: SourceHealthHarness, path: string): Promise<T> {
  const response = await fetch(`${harness.baseUrl}${path}`);
  const text = await response.text();
  expect(response.status, `${path} -> ${response.status}\n${harness.diagnostics()}`).toBe(200);
  expectNoToken(`dashboard ${path}`, text, harness.token);
  return JSON.parse(text) as T;
}

/** The Sentry source as `GET /api/sources` serves it. */
export async function sourceView(harness: SourceHealthHarness): Promise<SourceView | undefined> {
  const body = await getJson<{ sources: SourceView[] }>(harness, "/api/sources");
  return body.sources.find(
    (source) => source.provider === PROVIDER && source.sourceId === SOURCE_ID,
  );
}

/** Every `source_unhealthy` notification, resolved or not, muted or not. */
export async function sourceNotifications(
  harness: SourceHealthHarness,
): Promise<NotificationView[]> {
  const body = await getJson<{ notifications: NotificationView[] }>(
    harness,
    "/api/notifications?kind=source_unhealthy&includeMuted=true",
  );
  return body.notifications;
}

/** Poll an async probe until it returns a value; fails fast if the worker exits. */
export async function waitForAsync<T>(
  harness: SourceHealthHarness,
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!harness.worker.running) {
      throw new Error(`worker exited while waiting for ${label}\n${harness.diagnostics()}`);
    }
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${label}\n${harness.diagnostics()}`,
      );
    }
    await Bun.sleep(intervalMs);
  }
}

/** Wait for a delivery tick that started after `after` (epoch ms). */
export async function waitForDeliveryTickAfter(
  harness: SourceHealthHarness,
  after: number,
): Promise<void> {
  await waitForAsync(
    harness,
    "a notification delivery tick",
    () => ((lastDeliveryTickAt(harness.worker.dbPath) ?? 0) > after ? true : undefined),
    20_000,
  );
}

/** Assert one hook request is a signed webhook message for `notification` with `event`. */
export function expectSignedHookMessage(
  harness: SourceHealthHarness,
  request: NotificationRequestRecord,
  event: string,
  notification: NotificationView,
): WebhookPayload {
  expect(request.method).toBe("POST");
  expect(
    request.headers["x-devintern-signature"] ===
      expectedSignature(harness.credentials.signingSecret, request.body),
    "webhook signature matches the HMAC of the raw body",
  ).toBe(true);
  const payload = JSON.parse(request.body) as WebhookPayload;
  expect(payload, harness.diagnostics()).toMatchObject({
    source: "devintern",
    version: 1,
    type: "notification",
    event,
    notification: {
      id: notification.id,
      kind: "source_unhealthy",
      severity: "high",
      groupKey: SOURCE_GROUP_KEY,
      title: notification.title,
    },
    dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/inbox`,
  });
  return payload;
}

/** Wait until the source has had a successful read and the delivery loop has ticked once. */
async function waitForBaseline(harness: SourceHealthHarness): Promise<void> {
  await waitForAsync(harness, "a first ok read of the Sentry source", async () => {
    const view = await sourceView(harness);
    return view?.status === "ok" && harness.sentry.issueReadCount > 0 ? view : undefined;
  });
  // A channel delivers only notifications newer than its first tick.
  await waitForAsync(
    harness,
    "the first notification delivery tick",
    () => lastDeliveryTickAt(harness.worker.dbPath),
    30_000,
  );
}

/** Start the worker (again) and wait for its dashboard. */
export async function startWorker(harness: SourceHealthHarness): Promise<void> {
  harness.worker.start();
  await harness.worker.waitForReady();
  await waitForDashboardHealth(harness.baseUrl, {
    assertAlive: () => {
      if (!harness.worker.running) throw new Error(`worker exited\n${harness.diagnostics()}`);
    },
    describe: harness.diagnostics,
  });
}

/**
 * Run `body` against a started harness whose Sentry source has read ok once
 * (the seeded issue below `min_occurrences`) and whose delivery loop has
 * ticked. Every resource is released in `finally`, even after a failure.
 */
export async function withSourceHealthHarness(
  rootPrefix: string,
  body: (harness: SourceHealthHarness) => Promise<void>,
): Promise<void> {
  const credentials = notificationCredentials();
  const token = `sentry-e2e-${crypto.randomUUID()}`;
  const cleanupErrors: string[] = [];
  let proxy: RecordingProxy | undefined;
  let receiver: NotificationReceiverFixture | undefined;
  let sentry: FakeSentryServer | undefined;
  let worker: WorkerFixture | undefined;
  try {
    proxy = await startRecordingProxy();
    receiver = NotificationReceiverFixture.start();
    sentry = new FakeSentryServer({
      expectedToken: token,
      issue: { count: String(MIN_OCCURRENCES - 4) },
    });
    const port = await freePort();
    worker = new WorkerFixture({
      rootPrefix,
      daemonBunArgs: FAST_TICK_BUN_ARGS,
      workspaceTomlExtra: [monitorToml(sentry.url), "", webhookToml()].join("\n"),
      dashboard: { port, tailscaleAutodetect: false },
    });
    Object.assign(worker.env, proxyEnvironment(proxy.url));
    worker.env.SENTRY_AUTH_TOKEN = token;
    const w = worker;
    const s = sentry;
    const r = receiver;
    const diagnostics = () =>
      redactToken(
        redactSecrets(
          [
            `source_status: ${JSON.stringify(sourceStatusRow(w))}`,
            `notifications: ${JSON.stringify(notificationRows(w.dbPath))}`,
            `deliveries: ${JSON.stringify(deliveryRows(w.dbPath))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `Sentry list requests: ${JSON.stringify(s.issueListRequests)}`,
            `unexpected Sentry requests: ${JSON.stringify(s.unexpectedRequests)}`,
            `receiver: ${describeRequests(r.requests)}`,
            w.tail(),
          ].join("\n"),
          credentials,
        ),
        token,
      );
    const harness: SourceHealthHarness = {
      worker: w,
      sentry: s,
      receiver: r,
      proxy,
      credentials,
      token,
      baseUrl: dashboardBaseUrl("127.0.0.1", port),
      diagnostics,
    };
    await w.prepare();
    writeNotificationEnv(w.workspaceDir, r, credentials);
    await startWorker(harness);
    await waitForBaseline(harness);
    await body(harness);
  } finally {
    if (worker) {
      try {
        await worker.dispose();
      } catch (error) {
        cleanupErrors.push(`worker: ${(error as Error).message}`);
      }
    }
    try {
      await sentry?.cleanup();
    } catch (error) {
      cleanupErrors.push(`fake Sentry: ${(error as Error).message}`);
    }
    try {
      receiver?.dispose();
    } catch (error) {
      cleanupErrors.push(`receiver: ${(error as Error).message}`);
    }
    try {
      await proxy?.close();
    } catch (error) {
      cleanupErrors.push(`proxy: ${(error as Error).message}`);
    }
    if (cleanupErrors.length > 0) console.warn(`cleanup incomplete: ${cleanupErrors.join("; ")}`);
  }
}

/**
 * End-of-test checks shared by every scenario: no egress beyond loopback, no
 * unrouted Sentry request, and no token in the worker log (`extraLogs` holds
 * logs of earlier worker processes), the state database, the dashboard
 * source and notification views, or any channel payload.
 */
export async function expectCleanTrail(
  harness: SourceHealthHarness,
  extraLogs: string[] = [],
): Promise<void> {
  const { worker, token, sentry, receiver, proxy } = harness;
  expect(proxy.requests(), "no request may reach the proxy").toEqual([]);
  expect(sentry.unexpectedRequests, harness.diagnostics()).toEqual([]);
  expect(sentry.receivedBearer(token), "reads carried the configured token").toBe(true);
  for (const [index, logs] of [...extraLogs, worker.logs].entries()) {
    expectNoToken(`worker log #${index + 1}`, logs, token);
    expect(containsSecret(logs, harness.credentials.secrets)).toBe(false);
  }
  expectNoToken("worker state database", stateDatabaseText(worker), token);
  // `getJson` asserts the token is absent from each body.
  await getJson(harness, "/api/sources");
  await getJson(harness, "/api/worker");
  await getJson(harness, "/api/notifications?includeMuted=true");
  await getJson(harness, "/api/logs?level=all&limit=1000");
  for (const request of receiver.requests) {
    expectNoToken("channel payload", request.body, token);
    expect(containsSecret(request.body, harness.credentials.secrets)).toBe(false);
  }
}
