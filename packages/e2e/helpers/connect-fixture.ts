/**
 * Offline fixture for `devintern worker connect <target>`: the built CLI in a
 * temp workspace from `worker scaffold` with a stored sign-in session, the
 * loopback relay and Supabase auth, and a proxy that records and refuses every
 * other HTTP(S) request. The test supplies the provider it connects to.
 */
import { expect } from "bun:test";
import {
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
import { FakeSupabaseAuth, fakeAccessToken } from "../providers/fake-supabase-auth";
import { isolatedEnvironment } from "./environment";
import { FakeRelay } from "./fake-relay";
import type { FakeRelayOptions } from "./fake-relay";
import { cliPath } from "./fixture-workspace";
import { command } from "./process";
import type { CommandResult } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { relayStatePath } from "./relay-state";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "supabase-redirect-preload.cjs");
const AZURE_PRELOAD = resolve(import.meta.dir, "azure-devops-redirect-preload.cjs");

/** The tracker or code host a {@link ConnectFixture} connects to. */
export interface ConnectProvider {
  env: Record<string, string>;
  /** Credential values that must never be printed or written. */
  secrets: string[];
  unexpectedRequests: string[];
  /** Relay answers to connect actions other than `issue-token` and `register-source`. */
  connectActions?: FakeRelayOptions["connectActions"];
  /** See {@link FakeRelayOptions.persistentSources}. */
  persistentSources?: boolean;
  stop(): void;
}

/** One test's workspace, fake services, and credentials. */
export class ConnectFixture<T extends ConnectProvider> {
  readonly root = mkdtempSync(join(tmpdir(), "devintern-e2e-connect-tracker-"));
  private readonly accessToken = fakeAccessToken("e2e-user");
  private readonly refreshToken = `e2e-refresh-${crypto.randomUUID()}`;
  private readonly relayToken = `drt_e2e_${crypto.randomUUID().replaceAll("-", "")}`;
  private readonly auth = new FakeSupabaseAuth(this.accessToken);
  readonly relay: FakeRelay;
  /** Files the test itself wrote tracker credentials to, such as a team `env_file`. */
  readonly credentialFiles = new Set<string>();
  readonly workspaceDir: string;
  private readonly sessionPath: string;
  readonly env: Record<string, string>;
  private proxy: RecordingProxy | undefined;

  constructor(readonly tracker: T) {
    this.relay = new FakeRelay({
      token: this.relayToken,
      accessToken: this.accessToken,
      sources: true,
      persistentSources: tracker.persistentSources,
      connectActions: (action, body) => this.tracker.connectActions?.(action, body),
    });
    const env = isolatedEnvironment(this.root);
    this.workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    this.sessionPath = join(this.workspaceDir, "state", "code", ".auth-session.json");
    this.env = {
      ...env,
      ...tracker.env,
      WORKER_RELAY_URL: this.relay.url,
      E2E_SUPABASE_URL: this.auth.url,
      BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD} --preload ${AZURE_PRELOAD}`,
    };
  }

  /** Start the refusing proxy, create the workspace, and sign in. */
  async prepare(): Promise<void> {
    this.proxy = await startRecordingProxy();
    Object.assign(this.env, proxyEnvironment(this.proxy.url));
    const scaffold = await this.run(["worker", "scaffold"]);
    expect(scaffold.exitCode, scaffold.stderr).toBe(0);
    mkdirSync(join(this.workspaceDir, "state", "code"), { recursive: true });
    writeFileSync(
      this.sessionPath,
      JSON.stringify({
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
      }),
      { mode: 0o600 },
    );
  }

  /** Run the built CLI in the fixture's environment. */
  run(args: string[]): Promise<CommandResult> {
    return command([process.execPath, cliPath, ...args], this.root, this.env);
  }

  connect(target: string, ...flags: string[]): Promise<CommandResult> {
    return this.run(["worker", "connect", target, ...flags]);
  }

  /** The pairing state the workspace remembers (`relay.json`). */
  relayState(): Record<string, unknown> {
    return JSON.parse(readFileSync(relayStatePath(this.workspaceDir), "utf8"));
  }

  /** Tracker sources the workspace relay state remembers for the worker to claim. */
  storedSources(): unknown {
    return this.relayState().sources;
  }

  /** The signed-in CLI sent exactly these connect actions, all with a valid bearer. */
  expectConnectActions(...actions: string[]): void {
    expect(this.relay.connectRequests).toEqual(
      actions.map((action) => ({ authorized: true, status: 200, action })),
    );
  }

  /** Nothing unrouted, nothing left the machine, and no credential leaked. */
  expectContained(result: CommandResult): void {
    expect(this.relay.unexpectedRequests).toEqual([]);
    expect(this.tracker.unexpectedRequests).toEqual([]);
    expect(this.proxy?.requests()).toEqual([]);
    const encoded = (secrets: string[]) =>
      secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
    const trackerSecrets = encoded(this.tracker.secrets);
    const allSecrets = [
      ...trackerSecrets,
      ...encoded([this.accessToken, this.refreshToken, this.relayToken]),
    ];
    // The session and relay pairing files hold their own tokens, never a tracker's.
    const stores = new Set([this.sessionPath, relayStatePath(this.workspaceDir)]);
    const texts: Array<[string, string, string[]]> = [
      ["stdout", result.stdout, allSecrets],
      ["stderr", result.stderr, allSecrets],
    ];
    for (const entry of readdirSync(this.root, { recursive: true, encoding: "utf8" })) {
      const path = join(this.root, entry);
      if (!statSync(path).isFile()) continue;
      let secrets = stores.has(path) ? trackerSecrets : allSecrets;
      // A file the test put tracker credentials in still must not hold session tokens.
      if (this.credentialFiles.has(path)) {
        secrets = secrets.filter((secret) => !trackerSecrets.includes(secret));
      }
      texts.push([path, readFileSync(path, "utf8"), secrets]);
    }
    // Report only where a secret showed up, never the text that contains it.
    const leaks = texts
      .filter(([, text, secrets]) => secrets.some((secret) => text.includes(secret)))
      .map(([where]) => where);
    expect(leaks).toEqual([]);
  }

  /** Release every resource, attempting all steps even if one fails. */
  async release(): Promise<void> {
    const steps: Array<[string, () => unknown]> = [
      ["recording proxy", () => this.proxy?.close()],
      ["fake tracker", () => this.tracker.stop()],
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
    if (failures.length > 0) throw new AggregateError(failures, "connect cleanup failed");
  }
}

export async function withConnectFixture<T extends ConnectProvider>(
  tracker: T,
  body: (fixture: ConnectFixture<T>) => Promise<void>,
): Promise<void> {
  const fixture = new ConnectFixture(tracker);
  try {
    await fixture.prepare();
    await body(fixture);
  } finally {
    await fixture.release();
  }
}
