/**
 * Relayed Sentry events (`source: "sentry"`), fully offline.
 *
 * A real `devintern worker` reads envelopes from the loopback `FakeRelay`. The
 * monitor keeps the default sentry.io `base_url` (relayed events only match
 * sentry.io monitors); `helpers/sentry-redirect-preload.cjs` sends those
 * requests to `FakeSentryServer`.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { FakeRelay } from "../../helpers/fake-relay";
import { writeRelayState } from "../../helpers/relay-state";
import {
  readSentryInstallationState,
  writeSentryInstallations,
} from "../../helpers/sentry-installation";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeSentryServer } from "../../providers/fake-sentry";

const PRELOAD = resolve(import.meta.dir, "../../helpers/sentry-redirect-preload.cjs");

/** Far longer than the test, so only the startup tick and relayed events poll. */
const POLL_INTERVAL_SECONDS = 3600;
/** The acquirer waits 5s before a requested poll; the bound adds slack for a slow host. */
const INSTANT_POLL_BOUND_MS = 20_000;

function monitorConfig(): string {
  return [
    "[[error_monitors]]",
    'id = "sentry"',
    'provider = "sentry"',
    'repo = "fixture"',
    'organization = "e2e-org"',
    'project = "e2e-project"',
    `poll_interval = ${POLL_INTERVAL_SECONDS}`,
    "min_occurrences = 5",
    "max_per_tick = 2",
  ].join("\n");
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A worker on a fake relay with the sentry.io redirect; the caller releases everything. */
class RelayWorker {
  readonly relayToken = `drt_e2e${crypto.randomUUID().replaceAll("-", "")}`;
  readonly relay = new FakeRelay({ token: this.relayToken, holdMs: 1_000 });
  readonly worker: WorkerFixture;

  constructor(
    readonly sentry: FakeSentryServer,
    toml: string | undefined,
    readonly secrets: string[],
  ) {
    this.worker = new WorkerFixture({
      workspaceTomlExtra: toml,
      daemonBunArgs: ["--preload", PRELOAD],
      daemonArgs: ["--verbose"],
      env: { WORKER_RELAY_URL: this.relay.url, E2E_SENTRY_API_URL: sentry.url },
    });
    this.secrets.push(this.relayToken);
  }

  async startUp(beforeStart?: () => void): Promise<void> {
    await this.worker.prepare();
    beforeStart?.();
    writeRelayState(this.worker.workspaceDir, this.relay.url, this.relayToken);
    this.worker.start();
    await this.worker.waitForReady();
    await this.worker.waitForOutput(/Relay connected: .* \(Mode 2\)/, 20_000, "the relay acquirer");
  }

  diagnostics(): string {
    return redact(
      [
        `relay unexpected: ${JSON.stringify(this.relay.unexpectedRequests)}`,
        `sentry list requests: ${JSON.stringify(this.sentry.issueListRequests)}`,
        `sentry unexpected: ${JSON.stringify(this.sentry.unexpectedRequests)}`,
        `runs: ${JSON.stringify(this.worker.runRecords())}`,
        this.worker.tail(),
      ].join("\n"),
      this.secrets,
    );
  }

  async release(): Promise<void> {
    try {
      this.relay.stop();
      this.sentry.stop();
    } finally {
      await this.worker.dispose();
    }
  }
}

test.skipIf(!existsSync(cliPath))(
  "a relayed Sentry issue event polls the matching monitor at once, ignores unwatched projects, and honors min_occurrences",
  async () => {
    const authToken = `sentry-e2e-${crypto.randomUUID()}`;
    const sentry = new FakeSentryServer({
      issues: [
        { id: "4501", shortId: "E2E-4501", count: "1" },
        { id: "4502", shortId: "E2E-4502", count: "1" },
      ],
    });
    const harness = new RelayWorker(sentry, monitorConfig(), [authToken]);
    harness.worker.env.SENTRY_AUTH_TOKEN = authToken;
    const { relay, worker } = harness;
    try {
      await harness.startUp();
      // The startup tick reads both issues, both below min_occurrences.
      await worker.waitFor("the startup poll", () =>
        sentry.issueReadCount >= 1 ? true : undefined,
      );
      expect(worker.runRecords(), harness.diagnostics()).toEqual([]);
      const readsBefore = sentry.issueReadCount;

      // One issue crosses the threshold, then a burst arrives: an unwatched
      // project first, then three events for the watched one.
      sentry.setIssueCount("4501", 9);
      const sentAt = Date.now();
      relay.bufferSentryEvent({ eventType: "issue.created", org: "e2e-org", project: "other" });
      for (const eventType of ["issue.created", "issue.assigned", "issue.resolved"]) {
        relay.bufferSentryEvent({
          eventType,
          org: "e2e-org",
          project: "e2e-project",
          issueId: "4501",
        });
      }

      const run = await worker.waitFor(
        "the remediation run for the relayed issue",
        () => worker.runRecords().find((record) => record.origin === "error_monitor"),
        INSTANT_POLL_BOUND_MS + 30_000,
      );
      expect(run.task_key, harness.diagnostics()).toContain("4501");
      const extra = sentry.listRequests.slice(readsBefore);
      expect(extra[0]?.receivedAt, harness.diagnostics()).toBeGreaterThanOrEqual(sentAt);
      expect((extra[0]?.receivedAt ?? Infinity) - sentAt, harness.diagnostics()).toBeLessThan(
        INSTANT_POLL_BOUND_MS,
      );
      // Four envelopes, one poll. The interval (an hour) cannot have caused it.
      await Bun.sleep(1_500);
      expect(sentry.issueReadCount - readsBefore, harness.diagnostics()).toBe(1);
      // The issue below the threshold was read in the same poll but not run.
      expect(
        worker.runRecords().filter((record) => record.origin === "error_monitor"),
        harness.diagnostics(),
      ).toHaveLength(1);
      expect(worker.logs).toContain("ignoring Sentry event for unwatched project e2e-org/other");
      expect(worker.logs).not.toContain("unwatched project e2e-org/e2e-project");
      expect(sentry.unexpectedRequests, harness.diagnostics()).toEqual([]);
      expect(relay.unexpectedRequests, harness.diagnostics()).toEqual([]);
      expect(worker.running).toBe(true);
    } finally {
      await harness.release();
    }
  },
  150_000,
);

test.skipIf(!existsSync(cliPath))(
  "a relayed installation.deleted flags the stored Sentry integration for re-authorization and nothing else",
  async () => {
    const accessToken = `sentry-at-${crypto.randomUUID()}`;
    const refreshToken = `sentry-rt-${crypto.randomUUID()}`;
    // The worker needs a task source to start; an idle monitor (its issue is below
    // min_occurrences) is one, and its own token keeps it off the installation.
    const harness = new RelayWorker(
      new FakeSentryServer({ issue: { count: "1" } }),
      monitorConfig(),
      [accessToken, refreshToken],
    );
    harness.worker.env.SENTRY_AUTH_TOKEN = `sentry-e2e-${crypto.randomUUID()}`;
    const { relay, worker } = harness;
    const seed = () =>
      writeSentryInstallations(worker.workspaceDir, [
        { installationId: "inst-e2e-1", orgSlug: "e2e-org", accessToken, refreshToken },
      ]);
    const warning =
      '🔒 [relay] The DevIntern integration was uninstalled from Sentry organization "e2e-org". ' +
      "Run `devintern worker connect sentry --org e2e-org`";
    try {
      await harness.startUp(seed);
      const untouched = [{ installationId: "inst-e2e-1", orgSlug: "e2e-org", needsReauth: false }];

      // An unknown installation id, and a deletion naming neither id nor org,
      // change nothing. The relay delivers in order, so once the cursor has
      // moved past both they have been handled.
      relay.bufferSentryEvent({ eventType: "installation.deleted", installation: "inst-other" });
      const last = relay.bufferSentryEvent({ eventType: "installation.deleted" });
      await worker.waitFor("both envelopes to be consumed", () =>
        relay.requests.some((request) => request.cursor === String(last.seq)) ? true : undefined,
      );
      expect(readSentryInstallationState(worker.workspaceDir)).toEqual(untouched);
      expect(worker.logs).not.toContain("was uninstalled from Sentry");

      // The installation id matches, with no organization in the envelope.
      relay.bufferSentryEvent({ eventType: "installation.deleted", installation: "inst-e2e-1" });
      await worker.waitForOutput(
        new RegExp(escapeRegExp(warning)),
        20_000,
        "the uninstall warning",
      );
      expect(readSentryInstallationState(worker.workspaceDir)).toEqual([
        { installationId: "inst-e2e-1", orgSlug: "e2e-org", needsReauth: true },
      ]);

      // Connected again; this time the envelope names only the organization.
      seed();
      expect(readSentryInstallationState(worker.workspaceDir)).toEqual(untouched);
      relay.bufferSentryEvent({ eventType: "installation.deleted", org: "E2E-Org" });
      await worker.waitFor(
        "the organization-only uninstall to be stored",
        () => (readSentryInstallationState(worker.workspaceDir)[0]?.needsReauth ? true : undefined),
        20_000,
      );
      await worker.waitFor("the second uninstall warning", () =>
        worker.logs.split(warning).length - 1 === 2 ? true : undefined,
      );
      expect(worker.logs).not.toContain(accessToken);
      expect(worker.logs).not.toContain(refreshToken);
      expect(worker.running, harness.diagnostics()).toBe(true);
    } finally {
      await harness.release();
    }
  },
  90_000,
);
