/**
 * `devintern worker connect sentry` with a saved Sentry installation: the
 * registration it sends the relay (`register-sentry-app`), and `--disconnect`
 * (`disconnect-sentry-app`), fully offline.
 *
 * A seeded `credentials/sentry.json` stands in for the browser OAuth hand-off,
 * so the run reuses it. The relay is the loopback `FakeRelay` (its
 * `connectActions` hook scripts each answer and records the request body), the
 * session is checked against `FakeSupabaseAuth`, the Sentry API is
 * `FakeSentryServer` behind `helpers/sentry-redirect-preload.cjs`, and every
 * other HTTP(S) request goes to a proxy that records and refuses it.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeRelay } from "../../helpers/fake-relay";
import { command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { sentryCredentialFile, writeSentryInstallations } from "../../helpers/sentry-installation";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeSentryServer } from "../../providers/fake-sentry";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const helper = (name: string) => `--preload ${resolve(import.meta.dir, "../../helpers", name)}`;

type RegisterAnswer = { status?: number; body: unknown };

const REGISTERED: RegisterAnswer = {
  body: {
    installationId: "inst-e2e-1",
    registrations: [{ kind: "source", key: "sentry", createdAt: 0, lastEventAt: null }],
  },
};
const NOT_VERIFIED: RegisterAnswer = {
  status: 403,
  body: { error: "sentry_installation_not_verified" },
};
const OWNED_BY_OTHER: RegisterAnswer = {
  status: 409,
  body: { error: "conflict", code: "sentry_installation_owned_by_other_account" },
};

/** One connect scenario: a workspace with a seeded installation and the fakes around it. */
class RegisterFixture {
  readonly accessToken = fakeAccessToken("e2e-user");
  readonly sentryAccessToken = `sentry-at-${crypto.randomUUID()}`;
  readonly sentryRefreshToken = `sentry-rt-${crypto.randomUUID()}`;
  readonly relayToken = `drt_e2e_${crypto.randomUUID().replaceAll("-", "")}`;
  readonly auth = new FakeSupabaseAuth(this.accessToken);
  readonly sentry = new FakeSentryServer();
  readonly relay: FakeRelay;
  readonly worker = new WorkerFixture();
  /** Bodies of the `register-sentry-app` requests, in order. */
  readonly registrations: Array<Record<string, unknown>> = [];
  /** Bodies of the `sentry-oauth-start` requests, in order. */
  readonly oauthStarts: Array<Record<string, unknown>> = [];
  /** The answer to `sentry-oauth-start`; without one the action is rejected. */
  oauthStart: RegisterAnswer | undefined;
  /** Bodies of the `disconnect-sentry-app` requests, in order. */
  readonly disconnects: Array<Record<string, unknown>> = [];
  /** The answer to `disconnect-sentry-app`. */
  disconnectAnswer: RegisterAnswer = { body: { removed: true } };
  /** What the relay answers next; the last entry repeats. */
  answers: RegisterAnswer[] = [REGISTERED];
  private proxy: RecordingProxy | undefined;

  constructor() {
    this.relay = new FakeRelay({
      token: this.relayToken,
      accessToken: this.accessToken,
      capabilities: { sentryIntegration: true },
      connectActions: (action, body) => {
        if (action === "sentry-oauth-start") {
          this.oauthStarts.push(body);
          return this.oauthStart;
        }
        if (action === "disconnect-sentry-app") {
          this.disconnects.push(body);
          return this.disconnectAnswer;
        }
        if (action !== "register-sentry-app") return undefined;
        const index = this.registrations.push(body) - 1;
        return this.answers[Math.min(index, this.answers.length - 1)];
      },
    });
  }

  async prepare(): Promise<void> {
    this.proxy = await startRecordingProxy();
    await this.worker.prepare();
    const stateDir = join(this.worker.workspaceDir, "state", "code");
    mkdirSync(stateDir, { recursive: true });
    const session = join(stateDir, ".auth-session.json");
    writeFileSync(
      session,
      JSON.stringify({
        accessToken: this.accessToken,
        refreshToken: `e2e-refresh-${crypto.randomUUID()}`,
        expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
      }),
      { mode: 0o600 },
    );
    chmodSync(session, 0o600);
    writeSentryInstallations(this.worker.workspaceDir, [
      {
        installationId: "inst-e2e-1",
        orgSlug: "e2e-org",
        accessToken: this.sentryAccessToken,
        refreshToken: this.sentryRefreshToken,
      },
    ]);
    Object.assign(this.worker.env, proxyEnvironment(this.proxy.url), {
      WORKER_RELAY_URL: this.relay.url,
      E2E_SUPABASE_URL: this.auth.url,
      E2E_SENTRY_API_URL: this.sentry.url,
      BUN_OPTIONS: `${helper("supabase-redirect-preload.cjs")} ${helper("sentry-redirect-preload.cjs")}`,
    });
  }

  connect(...flags: string[]): Promise<CommandResult> {
    return command(
      [
        process.execPath,
        cliPath,
        "worker",
        "connect",
        "sentry",
        "--org",
        "e2e-org",
        "--project",
        "e2e-project",
        ...flags,
      ],
      this.worker.workspaceDir,
      this.worker.env,
    );
  }

  disconnect(...flags: string[]): Promise<CommandResult> {
    return command(
      [process.execPath, cliPath, "worker", "connect", "sentry", "--disconnect", ...flags],
      this.worker.workspaceDir,
      this.worker.env,
    );
  }

  /** No credential reached the output, the relay request bodies, or the network. */
  expectContained(...results: CommandResult[]): void {
    const secrets = [this.sentryAccessToken, this.sentryRefreshToken];
    const texts = [
      ...results.flatMap((result) => [result.stdout, result.stderr]),
      JSON.stringify([this.registrations, this.disconnects]),
    ];
    expect(texts.filter((text) => secrets.some((secret) => text.includes(secret)))).toEqual([]);
    expect(this.proxy?.requests()).toEqual([]);
    expect(this.relay.unexpectedRequests).toEqual([]);
    expect(this.sentry.unexpectedRequests).toEqual([]);
  }

  async release(): Promise<void> {
    const steps: Array<() => unknown> = [
      () => this.proxy?.close(),
      () => this.relay.stop(),
      () => this.auth.stop(),
      () => this.sentry.stop(),
      () => this.worker.dispose(),
    ];
    const failures: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "register cleanup failed");
  }
}

async function withFixture(body: (fixture: RegisterFixture) => Promise<void>): Promise<void> {
  const fixture = new RegisterFixture();
  try {
    await fixture.prepare();
    await body(fixture);
  } finally {
    await fixture.release();
  }
}

test.skipIf(!existsSync(cliPath))(
  "worker connect sentry registers the saved installation with the relay, without Sentry tokens",
  () =>
    withFixture(async (fixture) => {
      const result = await fixture.connect();

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("Sentry events are registered with the relay");
      expect(result.stdout).toContain('monitor "');
      expect(result.stdout).not.toContain("Sentry instant events are off");
      expect(fixture.registrations).toHaveLength(1);
      const body = fixture.registrations[0]!;
      expect(body).toMatchObject({
        action: "register-sentry-app",
        installationId: "inst-e2e-1",
        orgSlug: "e2e-org",
      });
      expect(body.takeover).toBeUndefined();
      expect(Object.keys(body).filter((key) => /token|secret/i.test(key))).toEqual([]);
      fixture.expectContained(result);
    }),
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker connect sentry warns on sentry_installation_not_verified and still connects by polling",
  () =>
    withFixture(async (fixture) => {
      fixture.answers = [NOT_VERIFIED];
      const result = await fixture.connect();

      expect(result.exitCode, result.stderr).toBe(0);
      expect(fixture.registrations).toHaveLength(1);
      expect(result.stdout).toContain("Sentry instant events are off");
      expect(result.stdout).toContain("did not install this Sentry integration");
      expect(result.stdout).toContain("The connection still works by polling");
      expect(result.stdout).not.toContain("registered with the relay");
      // The monitor was still written.
      expect(result.stdout).toContain('monitor "');
      fixture.expectContained(result);
    }),
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker connect sentry names --takeover for an installation owned by another account; --takeover starts a new authorization with the flag",
  () =>
    withFixture(async (fixture) => {
      fixture.answers = [OWNED_BY_OTHER];
      const first = await fixture.connect();

      expect(first.exitCode, first.stderr).toBe(0);
      expect(first.stdout).toContain("already connected to another DevIntern account");
      expect(first.stdout).toContain("devintern worker connect sentry --takeover");
      expect(fixture.registrations).toHaveLength(1);
      expect(fixture.registrations[0]!.takeover).toBeUndefined();

      // Observed (unconfirmed intent): `--takeover` skips the saved installation,
      // so the hint's command does not re-register it. It asks the relay to start
      // a new authorization, with the takeover flag, and waits for a person.
      fixture.oauthStart = {
        body: {
          authorizeUrl: "https://sentry.io/sentry-apps/e2e/external-install/",
          expiresAt: Date.now() + 600_000,
        },
      };
      const second = await fixture.connect("--takeover", "--json");

      expect(second.exitCode, second.stderr).toBe(2);
      const document = JSON.parse(second.stdout) as {
        result: string;
        authorization: { state: string; authorizeUrl: string };
      };
      expect(document.result).toBe("action_required");
      expect(document.authorization.state).toBe("pending");
      expect(document.authorization.authorizeUrl).toStartWith("https://sentry.io/");
      expect(fixture.registrations).toHaveLength(1);
      expect(fixture.oauthStarts).toHaveLength(1);
      expect(fixture.oauthStarts[0]).toMatchObject({
        action: "sentry-oauth-start",
        takeover: true,
      });
      fixture.expectContained(first, second);
    }),
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker connect sentry --disconnect keeps the connection when the relay fails, then removes it",
  () =>
    withFixture(async (fixture) => {
      const connected = await fixture.connect();
      expect(connected.exitCode, connected.stderr).toBe(0);
      const credentials = sentryCredentialFile(fixture.worker.workspaceDir);
      const configPath = join(fixture.worker.workspaceDir, "workspace.toml");
      const relayPath = join(fixture.worker.workspaceDir, "state", "code", "relay.json");
      const sources = () =>
        (JSON.parse(readFileSync(relayPath, "utf8")) as { sources?: Array<{ source: string }> })
          .sources;
      const saved = readFileSync(credentials, "utf8");
      const config = readFileSync(configPath, "utf8");
      expect(sources()).toEqual([{ source: "sentry" }]);

      fixture.disconnectAnswer = { status: 500, body: { error: "relay storage is down" } };
      const failed = await fixture.disconnect("--json");

      expect(failed.exitCode, failed.stderr).toBe(1);
      expect(JSON.parse(failed.stdout)).toMatchObject({
        target: "sentry",
        result: "failure",
        code: "sentry_disconnect_failed",
        error: expect.stringContaining("relay storage is down"),
      });
      expect(readFileSync(credentials, "utf8")).toBe(saved);
      expect(sources()).toEqual([{ source: "sentry" }]);

      fixture.disconnectAnswer = { body: { removed: true } };
      const result = await fixture.disconnect("--json");

      expect(result.exitCode, result.stderr).toBe(0);
      const document = JSON.parse(result.stdout) as { result: string; warnings: string[] };
      expect(document).toMatchObject({ target: "sentry", result: "disconnected" });
      expect(document.warnings).toHaveLength(1);
      expect(document.warnings[0]).toContain("e2e-org/e2e-project");
      expect(result.stderr).toContain("still installed in Sentry");
      expect(result.stderr).toContain("devintern worker connect sentry --org e2e-org");
      expect(fixture.disconnects).toEqual([
        { action: "disconnect-sentry-app", installationId: "inst-e2e-1" },
        { action: "disconnect-sentry-app", installationId: "inst-e2e-1" },
      ]);
      expect(existsSync(credentials)).toBe(false);
      expect(sources()).toEqual([]);
      expect(readFileSync(configPath, "utf8")).toBe(config);

      const again = await fixture.disconnect();
      expect(again.exitCode, again.stderr).toBe(0);
      expect(again.stdout).toContain("No Sentry integration connection to remove");
      expect(fixture.disconnects).toHaveLength(2);
      fixture.expectContained(connected, failed, result, again);
    }),
  120_000,
);
