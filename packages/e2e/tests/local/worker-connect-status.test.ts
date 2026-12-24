/**
 * `devintern worker connect status` with a stored sign-in session, fully
 * offline.
 *
 * The built CLI runs against a temp workspace from `worker scaffold`. Its
 * hardcoded Supabase origin is rewritten onto `FakeSupabaseAuth` by a Bun
 * preload, `WORKER_RELAY_URL` points at `FakeRelay`, and every other
 * HTTP(S) request goes to a proxy that records and refuses it.
 */
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { relayStatePath, writeRelayState } from "../../helpers/relay-state";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const OTHER_WORKER_ID = `wkr_${"0f".repeat(16)}`;
const NOT_AUTHENTICATED = "Not authenticated. Run `devintern worker login` first.";

/** One test's workspace, fake services, and credentials. */
class StatusFixture {
  readonly root = mkdtempSync(join(tmpdir(), "devintern-e2e-connect-status-"));
  readonly accessToken = fakeAccessToken("e2e-user");
  readonly refreshToken = `e2e-refresh-${crypto.randomUUID()}`;
  readonly relayToken = `drt_e2e_${crypto.randomUUID().replaceAll("-", "")}`;
  readonly auth = new FakeSupabaseAuth(this.accessToken);
  readonly relay = new FakeRelay({ token: this.relayToken, accessToken: this.accessToken });
  readonly workspaceDir: string;
  readonly sessionPath: string;
  private readonly env: Record<string, string>;
  private proxy: RecordingProxy | undefined;

  constructor() {
    const env = isolatedEnvironment(this.root);
    this.workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    this.sessionPath = join(this.workspaceDir, "state", "code", ".auth-session.json");
    this.env = {
      ...env,
      TZ: "UTC",
      WORKER_RELAY_URL: this.relay.url,
      E2E_SUPABASE_URL: this.auth.url,
      BUN_OPTIONS: `--preload ${PRELOAD}`,
    };
  }

  /** Start the refusing proxy and create the workspace with the built CLI. */
  async prepare(): Promise<void> {
    this.proxy = await startRecordingProxy();
    Object.assign(this.env, proxyEnvironment(this.proxy.url));
    const scaffold = await this.run(["worker", "scaffold"]);
    expect(scaffold.exitCode, scaffold.stderr).toBe(0);
  }

  /** Write the session file `devintern worker login` would have saved. */
  signIn(accessToken: string = this.accessToken): void {
    mkdirSync(join(this.workspaceDir, "state", "code"), { recursive: true });
    writeFileSync(
      this.sessionPath,
      JSON.stringify({
        accessToken,
        refreshToken: this.refreshToken,
        expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
      }),
      { mode: 0o600 },
    );
    chmodSync(this.sessionPath, 0o600);
  }

  run(args: string[]): Promise<CommandResult> {
    return command([process.execPath, cliPath, ...args], this.root, this.env);
  }

  status(...flags: string[]): Promise<CommandResult> {
    return this.run(["worker", "connect", "status", ...flags]);
  }

  /**
   * No credential reached the output or any file other than the two stores
   * that hold them, and nothing tried to leave the machine.
   */
  expectContained(result: CommandResult, extraSecrets: string[] = []): void {
    const secrets = [this.accessToken, this.refreshToken, this.relayToken, ...extraSecrets].flatMap(
      (secret) => [secret, encodeURIComponent(secret)],
    );
    const stores = new Set([this.sessionPath, relayStatePath(this.workspaceDir)]);
    const files = readdirSync(this.root, { recursive: true, encoding: "utf8" })
      .map((entry) => join(this.root, entry))
      .filter((path) => !stores.has(path) && statSync(path).isFile());
    const texts = [
      ["stdout", result.stdout],
      ["stderr", result.stderr],
      ...files.map((path) => [path, readFileSync(path, "utf8")]),
    ];
    // Report only where a secret showed up, never the text that contains it.
    const leaks = texts
      .filter(([, text]) => secrets.some((secret) => text!.includes(secret)))
      .map(([where]) => where);
    expect(leaks).toEqual([]);
    expect(this.proxy?.requests()).toEqual([]);
  }

  /** Release every resource, attempting all steps even if one fails. */
  async release(): Promise<void> {
    const steps: Array<[string, () => unknown]> = [
      ["recording proxy", () => this.proxy?.close()],
      ["fake relay", () => this.relay.stop()],
      ["fake Supabase auth", () => this.auth.stop()],
      [this.root, () => rmSync(this.root, { recursive: true, force: true })],
    ];
    const failures: Error[] = [];
    for (const [resource, release] of steps) {
      try {
        await release();
      } catch (error) {
        failures.push(new Error(`could not release ${resource}`, { cause: error }));
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "connect-status cleanup failed");
  }
}

async function withFixture(body: (fixture: StatusFixture) => Promise<void>): Promise<void> {
  const fixture = new StatusFixture();
  try {
    await fixture.prepare();
    await body(fixture);
  } finally {
    await fixture.release();
  }
}

/** The session was checked with Supabase, and only with the stored token. */
function expectSessionChecked(fixture: StatusFixture): void {
  expect(fixture.auth.requests.length).toBeGreaterThan(0);
  for (const request of fixture.auth.requests) {
    expect(request).toEqual({ method: "GET", path: "/auth/v1/user", authorized: true });
  }
}

cliTest(
  "worker connect status mints a relay token and lists registrations with their owners",
  () =>
    withFixture(async (fixture) => {
      fixture.signIn();
      fixture.relay.scriptStatus({
        customerId: "cus_e2e_status",
        licenseSource: "worker-pilot",
        worker: { workerId: FAKE_RELAY_WORKER_ID, label: "build-box:ws-e2e", lastSeenAt: 0 },
        workers: [
          { workerId: FAKE_RELAY_WORKER_ID, label: "build-box:ws-e2e", lastSeenAt: 0 },
          { workerId: OTHER_WORKER_ID, label: "laptop:ws-other", lastSeenAt: 0 },
        ],
        upgrade: { code: "e2e_upgrade", message: "E2E upgrade notice: update this worker." },
        buffered: 7,
        registrations: [
          {
            kind: "source",
            key: "linear",
            team: "growth",
            createdAt: 0,
            lastEventAt: Date.UTC(2026, 5, 15, 12),
            buffered: 3,
            ownerWorkerId: FAKE_RELAY_WORKER_ID,
            ownerLabel: "build-box:ws-e2e",
          },
          {
            kind: "repo",
            key: "acme/webapp",
            createdAt: 0,
            lastEventAt: null,
            ownerWorkerId: OTHER_WORKER_ID,
            ownerLabel: "laptop:ws-other",
          },
        ],
      });

      const result = await fixture.status();

      expect(result.exitCode, result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      expect(lines).toContain(`📡 Relay: ${fixture.relay.url}`);
      expect(lines).toContain("   Customer: cus_e2e_status (worker-pilot)");
      expect(lines).toContain(`   This worker: build-box:ws-e2e (${FAKE_RELAY_WORKER_ID})`);
      expect(lines).toContain("   Workers on this account: 2");
      expect(lines).toContain("   ⚠️  E2E upgrade notice: update this worker.");
      expect(lines).toContain("   Buffered envelopes: 7");
      const registrations = lines.filter((line) => line.startsWith("   - "));
      expect(registrations).toHaveLength(2);
      // The timestamp is locale-formatted, so only its year is pinned.
      expect(registrations[0]).toMatch(
        /^ {3}- source:linear \(team: growth\) \(last event: .*2026.*, buffered: 3, served by this worker\)$/,
      );
      expect(registrations[1]).toBe(
        "   - repo:acme/webapp (last event: never, served by laptop:ws-other)",
      );
      expect(result.stdout).not.toContain("No registrations yet");

      expectSessionChecked(fixture);
      // No stored relay token: exactly one is minted with the session, then reused.
      expect(fixture.relay.connectRequests).toEqual([
        { authorized: true, status: 200, action: "issue-token" },
      ]);
      expect(fixture.relay.statusRequests.every((request) => request.authorized)).toBe(true);
      expect(fixture.relay.unexpectedRequests).toEqual([]);
      expect(statSync(relayStatePath(fixture.workspaceDir)).mode & 0o777).toBe(0o600);
      fixture.expectContained(result);
    }),
  60_000,
);

cliTest(
  "worker connect status with no registrations reuses the stored token and says how to connect",
  () =>
    withFixture(async (fixture) => {
      fixture.signIn();
      writeRelayState(fixture.workspaceDir, fixture.relay.url, fixture.relayToken);

      const result = await fixture.status();

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("No registrations yet. Run: devintern worker connect");
      expect(result.stdout).toContain("Buffered envelopes: 0");
      expect(result.stdout).not.toContain("Workers on this account");
      expectSessionChecked(fixture);
      expect(fixture.relay.connectRequests).toEqual([]);
      expect(fixture.relay.statusRequests.length).toBeGreaterThan(0);
      expect(fixture.relay.statusRequests.every((request) => request.authorized)).toBe(true);
      expect(fixture.relay.unexpectedRequests).toEqual([]);
      fixture.expectContained(result);
    }),
  60_000,
);

cliTest(
  "worker connect status exits 1 when the relay rejects the stored token",
  () =>
    withFixture(async (fixture) => {
      fixture.signIn();
      const revoked = `drt_e2e_revoked_${crypto.randomUUID().replaceAll("-", "")}`;
      writeRelayState(fixture.workspaceDir, fixture.relay.url, revoked);

      const result = await fixture.status();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Relay status failed: unauthorized");
      expect(result.stdout).not.toContain("Customer:");
      expect(fixture.relay.statusRequests.at(-1)).toEqual({ authorized: false, status: 401 });
      fixture.expectContained(result, [revoked]);
    }),
  60_000,
);

cliTest(
  "worker connect status exits 1 when the relay status endpoint fails",
  () =>
    withFixture(async (fixture) => {
      fixture.signIn();
      fixture.relay.failStatus(503, "scripted relay outage");

      const result = await fixture.status();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Relay status failed: scripted relay outage");
      expect(result.stdout).not.toContain("Customer:");
      expect(fixture.relay.statusRequests.at(-1)).toEqual({ authorized: true, status: 503 });
      fixture.expectContained(result);
    }),
  60_000,
);

cliTest(
  "worker connect status without a session asks for worker login and never calls the relay",
  () =>
    withFixture(async (fixture) => {
      const result = await fixture.status();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(NOT_AUTHENTICATED);
      expect(fixture.relay.received).toEqual([]);
      expect(fixture.auth.requests).toEqual([]);
      fixture.expectContained(result);

      const json = await fixture.status("--json");
      expect(json.exitCode, json.stderr).toBe(2);
      expect(JSON.parse(json.stdout)).toMatchObject({
        schema: "devintern.worker-connect",
        target: "status",
        result: "action_required",
        code: "not_signed_in",
      });
      expect(fixture.relay.received).toEqual([]);
      fixture.expectContained(json);
    }),
  60_000,
);

cliTest(
  "worker connect status treats a session Supabase rejects as signed out",
  () =>
    withFixture(async (fixture) => {
      const rejected = fakeAccessToken("someone-else");
      fixture.signIn(rejected);

      const result = await fixture.status();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(NOT_AUTHENTICATED);
      expect(fixture.auth.requests.length).toBeGreaterThan(0);
      expect(fixture.auth.requests.every((request) => !request.authorized)).toBe(true);
      expect(fixture.relay.received).toEqual([]);
      fixture.expectContained(result, [rejected]);
    }),
  60_000,
);
