import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ErrorMonitorAcquirer, SourceFetchError } from "../src/lib/acquirers/error-monitor";
import type { ErrorMonitorIssue } from "../src/lib/acquirers/error-monitor";
import {
  findSentryInstallation,
  saveSentryInstallation,
  sentryCredentialPath,
} from "../src/lib/observability/sentry-oauth-store";
import { RelayAcquirer } from "../src/lib/relay/acquirer";
import type { RelayEnvelope } from "../src/lib/relay/acquirer";
import { createSentryEventHandler } from "../src/lib/relay/sentry-events";
import type { SentryPollTarget } from "../src/lib/relay/sentry-events";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const DEBOUNCE_MS = 20;

let dir: string;
let queue: WebhookQueue;
let workerState: WorkerState;
const stops: Array<() => unknown> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sentry-relay-"));
  queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
  workerState = new WorkerState(join(dir, "queue.db"));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  workerState.close();
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

function envelope(overrides: Partial<RelayEnvelope> = {}): RelayEnvelope {
  return {
    seq: 1,
    source: "sentry",
    eventType: "issue.created",
    ref: { org: "acme", project: "api", issueId: "1001" },
    deliveryId: crypto.randomUUID(),
    ts: new Date().toISOString(),
    ...overrides,
  };
}

/** A started monitor whose provider reads are counted. */
async function startMonitor(
  fetchIssues: () => Promise<ErrorMonitorIssue[]> = async () => [],
  options: { minGapMs?: number; executeTask?: () => Promise<boolean> } = {},
): Promise<{ monitor: ErrorMonitorAcquirer<ErrorMonitorIssue>; reads: () => number }> {
  let reads = 0;
  const monitor = new ErrorMonitorAcquirer<ErrorMonitorIssue>({
    sourceId: "api",
    intervalSeconds: 3600,
    queue,
    provider: {
      providerName: "sentry",
      fetchIssues: () => {
        reads++;
        return fetchIssues();
      },
      validateIssue: () => ({ valid: true }),
      buildTaskMarkdown: () => "",
    },
    executeTask: options.executeTask ?? (async () => true),
    requestedPollDebounceMs: DEBOUNCE_MS,
    requestedPollMinGapMs: options.minGapMs ?? 0,
  });
  await monitor.start();
  stops.push(() => monitor.stop());
  return { monitor, reads: () => reads };
}

function target(overrides: Partial<SentryPollTarget> = {}): SentryPollTarget & { polls: number } {
  const result = {
    id: "api",
    organization: "acme",
    project: "api",
    polls: 0,
    requestPoll() {
      result.polls++;
    },
    ...overrides,
  };
  return result;
}

/** Deliver envelopes through the relay long-poll and wait until all are settled. */
async function relay(envelopes: RelayEnvelope[], targets: SentryPollTarget[]): Promise<void> {
  let served = false;
  const acquirer = new RelayAcquirer({
    relayUrl: "http://relay.test",
    relayToken: "drt_test_token",
    workerState,
    queue,
    isAgentPr: () => false,
    fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
      if (!served) {
        served = true;
        return Response.json({ events: envelopes, cursor: envelopes.length });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as typeof fetch,
    handlers: {
      addressPr: async () => true,
      handlePrComment: async () => true,
      evaluateTask: async () => {},
      handleSentryEvent: createSentryEventHandler({ workspaceDir: dir, targets }),
    },
  });
  acquirer.start();
  const last = String(envelopes.at(-1)?.seq);
  await waitFor(() => workerState.getCursor("relay:http://relay.test")?.cursorValue === last);
  await acquirer.stop();
}

describe("Sentry issue events", () => {
  test("a matching envelope polls the monitor now", async () => {
    const { monitor, reads } = await startMonitor();
    await waitFor(() => reads() === 1);

    await relay(
      [envelope({ ref: { org: "Acme", project: "API", issueId: "1001" } })],
      [target({ requestPoll: () => monitor.requestPoll() })],
    );

    await waitFor(() => reads() === 2);
  });

  test("created and unresolved events both poll", async () => {
    const api = target();
    await relay([envelope({ seq: 1 }), envelope({ seq: 2, eventType: "issue.unresolved" })], [api]);
    expect(api.polls).toBe(2);
  });

  test("ignores other organizations, other projects, self-hosted monitors, and bad refs", async () => {
    const api = target();
    const selfHosted = target({ id: "own", baseUrl: "https://sentry.example.com" });
    await relay(
      [
        envelope({ seq: 1, ref: { org: "other", project: "api" } }),
        envelope({ seq: 2, ref: { org: "acme", project: "web" } }),
        envelope({ seq: 3, ref: { org: "acme" } }),
        envelope({ seq: 4, ref: {} }),
        envelope({ seq: 5, eventType: "installation.created" as RelayEnvelope["eventType"] }),
      ],
      [api],
    );
    await relay([envelope({ seq: 6 })], [selfHosted]);

    expect(api.polls).toBe(0);
    expect(selfHosted.polls).toBe(0);
  });
});

describe("requested polls", () => {
  test("a burst of requests becomes one read", async () => {
    const { monitor, reads } = await startMonitor();
    await waitFor(() => reads() === 1);

    for (let i = 0; i < 20; i++) monitor.requestPoll();
    await Bun.sleep(DEBOUNCE_MS * 5);

    expect(reads()).toBe(2);
  });

  test("keeps the minimum gap between requested polls", async () => {
    const { monitor, reads } = await startMonitor(undefined, { minGapMs: 60_000 });
    await waitFor(() => reads() === 1);
    monitor.requestPoll();
    await waitFor(() => reads() === 2);

    monitor.requestPoll();
    await Bun.sleep(DEBOUNCE_MS * 5);

    expect(reads()).toBe(2);
  });

  test("an event during a running tick is read after it ends", async () => {
    const run = Promise.withResolvers<boolean>();
    const { monitor, reads } = await startMonitor(
      async () => [
        { externalId: "issue:1", displayId: "API-1", title: "boom", occurrenceCount: 10 },
      ],
      { executeTask: () => run.promise },
    );
    await waitFor(() => reads() === 1);

    monitor.requestPoll();
    await Bun.sleep(DEBOUNCE_MS * 3);
    expect(reads()).toBe(1);

    run.resolve(true);
    await waitFor(() => reads() === 2);
  });

  test("does not read inside the provider's Retry-After window", async () => {
    const { monitor, reads } = await startMonitor(async () => {
      throw new SourceFetchError("rate-limited", "HTTP 429", { retryAfterMs: 60_000 });
    });
    await waitFor(() => reads() === 1);

    monitor.requestPoll();
    await Bun.sleep(DEBOUNCE_MS * 5);

    expect(reads()).toBe(1);
  });

  test("stop cancels a pending poll", async () => {
    const { monitor, reads } = await startMonitor();
    await waitFor(() => reads() === 1);

    monitor.requestPoll();
    monitor.stop();
    await Bun.sleep(DEBOUNCE_MS * 5);

    expect(reads()).toBe(1);
  });
});

describe("installation.deleted", () => {
  const uninstalled = (overrides: Partial<RelayEnvelope> = {}) =>
    envelope({
      eventType: "installation.deleted",
      ref: { installation: "inst-1", org: "acme" },
      ...overrides,
    });

  beforeEach(async () => {
    await saveSentryInstallation(dir, {
      installationId: "inst-1",
      orgSlug: "acme",
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 3_600_000,
      scopes: [],
    });
  });

  test("marks the credential needsReauth and logs the fix command", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      await relay([uninstalled({ ts: new Date(Date.now() + 1000).toISOString() })], []);
    } finally {
      console.warn = original;
    }

    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBe(true);
    expect(warnings.join("\n")).toContain("devintern worker connect sentry --org acme");
  });

  test("leaves other organizations alone", async () => {
    await relay([uninstalled({ ref: { installation: "inst-9", org: "other" } })], []);
    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBeUndefined();
  });

  test("matches by installation id when the relay sends no org", async () => {
    await relay([uninstalled({ ref: { installation: "inst-1" } })], []);
    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBe(true);
  });

  test("ignores the removal of an older installation id", async () => {
    await relay([uninstalled({ ref: { installation: "inst-0", org: "acme" } })], []);
    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBeUndefined();
  });

  test("ignores an older installation id for a record without connectedAt", async () => {
    const path = sentryCredentialPath(dir);
    const data = JSON.parse(readFileSync(path, "utf8"));
    delete data.installations[0].connectedAt;
    writeFileSync(path, JSON.stringify(data));

    await relay([uninstalled({ ref: { installation: "inst-0" } })], []);
    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBeUndefined();
  });

  test("ignores a removal reported before the saved tokens were connected", async () => {
    await relay([uninstalled({ ts: new Date(Date.now() - 3_600_000).toISOString() })], []);
    expect(findSentryInstallation(dir, "acme")?.needsReauth).toBeUndefined();
  });
});
