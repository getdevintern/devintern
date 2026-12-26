/**
 * A `devintern worker` whose Sentry error monitor authenticates with the
 * integration (`credentials/sentry.json`) instead of `SENTRY_AUTH_TOKEN`, so
 * every poll goes through `getSentryAccessToken` and, near expiry, through the
 * relay's `sentry-oauth-refresh` action. Everything is loopback:
 *
 * - `FakeRelay` scripts the refresh answer (`answer`) and records each refresh
 *   body (`refreshes`); the worker's DevIntern session is the stored one,
 *   checked by `FakeSupabaseAuth`.
 * - `FakeSentryServer` serves the issue list behind `sentry-redirect-preload.cjs`.
 * - A refusing recording proxy catches every other HTTP(S) request.
 *
 * The caller releases everything with {@link SentryRefreshRig.release}.
 */

import { expect } from "bun:test";
import { resolve } from "node:path";
import { FakeSentryServer } from "../providers/fake-sentry";
import { FakeSupabaseAuth, fakeAccessToken } from "../providers/fake-supabase-auth";
import { FakeRelay } from "./fake-relay";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { writeRelayState } from "./relay-state";
import { writeSentryInstallations } from "./sentry-installation";
import type { SeededSentryInstallation } from "./sentry-installation";
import { storeSession } from "./signed-in-worker";
import { WorkerFixture } from "./worker";

const helper = (name: string) => resolve(import.meta.dir, name);

export const INSTALLATION_ID = "inst-e2e-1";
export const ORG = "e2e-org";

/** What the relay answers to `sentry-oauth-refresh`. */
export type RefreshAnswer = { status?: number; body: unknown };

/** Loop only on startup and relayed events: the interval is far longer than a test. */
const MONITOR_CONFIG = [
  "[[error_monitors]]",
  'id = "sentry"',
  'provider = "sentry"',
  'repo = "fixture"',
  `organization = "${ORG}"`,
  'project = "e2e-project"',
  "poll_interval = 3600",
  "min_occurrences = 5",
  "max_per_tick = 2",
].join("\n");

/** A fresh token pair as the relay returns it. */
export function newTokenPair(lifetimeMs = 8 * 60 * 60 * 1000): {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
} {
  return {
    accessToken: `sentry-at-new-${crypto.randomUUID()}`,
    refreshToken: `sentry-rt-new-${crypto.randomUUID()}`,
    expiresAt: Date.now() + lifetimeMs,
    scopes: ["event:read", "event:write", "project:read"],
  };
}

export class SentryRefreshRig {
  readonly sessionToken = fakeAccessToken("e2e-user");
  readonly relayToken = `drt_e2e${crypto.randomUUID().replaceAll("-", "")}`;
  readonly oldAccessToken = `sentry-at-old-${crypto.randomUUID()}`;
  readonly oldRefreshToken = `sentry-rt-old-${crypto.randomUUID()}`;
  /** Every credential the test created; none may reach logs or diagnostics. */
  readonly secrets = [this.sessionToken, this.relayToken];
  readonly auth = new FakeSupabaseAuth(this.sessionToken);
  readonly sentry = new FakeSentryServer({ issue: { count: "1" } });
  /** Bodies of the `sentry-oauth-refresh` requests, in order. */
  readonly refreshes: Array<Record<string, unknown>> = [];
  /** The next refresh answer; a missing one is left to the relay's default rejection. */
  answer: RefreshAnswer | undefined;
  readonly relay: FakeRelay;
  readonly worker = new WorkerFixture({
    workspaceTomlExtra: MONITOR_CONFIG,
    daemonBunArgs: [
      "--preload",
      helper("sentry-redirect-preload.cjs"),
      "--preload",
      helper("supabase-redirect-preload.cjs"),
    ],
    daemonArgs: ["--verbose"],
  });
  private proxy: RecordingProxy | undefined;

  constructor() {
    this.secrets.push(this.oldAccessToken, this.oldRefreshToken);
    this.relay = new FakeRelay({
      token: this.relayToken,
      holdMs: 1_000,
      accessToken: this.sessionToken,
      connectActions: (action, body) => {
        if (action !== "sentry-oauth-refresh") return undefined;
        this.refreshes.push(body);
        return this.answer;
      },
    });
  }

  /** Answer refreshes with `pair` and remember it as a secret. */
  answerWith(pair: { accessToken: string; refreshToken: string }, body: object): void {
    this.secrets.push(pair.accessToken, pair.refreshToken);
    this.answer = { body };
  }

  /** Seed the installation (old tokens), start the worker, and wait for the relay. */
  async startUp(installation: Partial<SeededSentryInstallation>): Promise<void> {
    this.proxy = await startRecordingProxy();
    await this.worker.prepare();
    Object.assign(this.worker.env, proxyEnvironment(this.proxy.url), {
      WORKER_RELAY_URL: this.relay.url,
      E2E_SUPABASE_URL: this.auth.url,
      E2E_SENTRY_API_URL: this.sentry.url,
    });
    storeSession(
      resolve(this.worker.workspaceDir, "state", "code", ".auth-session.json"),
      { accessToken: this.sessionToken, refreshToken: `e2e-refresh-${crypto.randomUUID()}` },
      3_600,
    );
    writeSentryInstallations(this.worker.workspaceDir, [
      {
        installationId: INSTALLATION_ID,
        orgSlug: ORG,
        accessToken: this.oldAccessToken,
        refreshToken: this.oldRefreshToken,
        ...installation,
      },
    ]);
    writeRelayState(this.worker.workspaceDir, this.relay.url, this.relayToken);
    this.worker.start();
    await this.worker.waitForReady();
    await this.worker.waitForOutput(/Relay connected: .* \(Mode 2\)/, 20_000, "the relay acquirer");
  }

  /**
   * Make the monitor poll again (a relayed issue event) and wait until the
   * relay delivered it. The acquirer waits 5s before polling, so the caller
   * waits for its own signal after this.
   */
  async requestPoll(): Promise<void> {
    const sent = this.relay.bufferSentryEvent({
      eventType: "issue.created",
      org: ORG,
      project: "e2e-project",
      issueId: "4501",
    });
    await this.worker.waitFor("the poll request to be consumed", () =>
      this.relay.requests.some((request) => request.cursor === String(sent.seq)) ? true : undefined,
    );
  }

  /** Sentry issue-list reads that carried this bearer token. */
  get diagnostics(): string {
    const text = [
      `relay unexpected: ${JSON.stringify(this.relay.unexpectedRequests)}`,
      `sentry list requests: ${JSON.stringify(this.sentry.issueListRequests)}`,
      `sentry unexpected: ${JSON.stringify(this.sentry.unexpectedRequests)}`,
      `refresh count: ${this.refreshes.length}`,
      this.worker.tail(),
    ].join("\n");
    return this.secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
  }

  /** No credential in the worker output and no request outside the fakes. */
  expectContained(): void {
    const forms = this.secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
    // Booleans only, so a failure cannot print a token.
    expect(forms.map((form) => this.worker.logs.includes(form))).not.toContain(true);
    expect(this.relay.unexpectedRequests, this.diagnostics).toEqual([]);
    expect(this.sentry.unexpectedRequests, this.diagnostics).toEqual([]);
    expect(this.proxy?.requests(), this.diagnostics).toEqual([]);
  }

  async release(): Promise<void> {
    const steps: Array<() => unknown> = [
      () => this.worker.dispose(),
      () => this.proxy?.close(),
      () => this.relay.stop(),
      () => this.sentry.stop(),
      () => this.auth.stop(),
    ];
    const failures: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "Sentry refresh rig cleanup failed");
  }
}
