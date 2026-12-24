/**
 * `devintern worker doctor` "Relay routes" check
 * (`packages/code/src/lib/observability/relay-routes-readiness.ts`): the built
 * CLI compares the integrations connected in the workspace with the
 * registrations a loopback `FakeRelay` reports on `GET /v1/status`.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import { relayStatePath, writeRelayState } from "../../helpers/relay-state";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const TOKEN = "drt_e2e_relay_routes";
const INSTALLATION_ID = "e2e-installation";

const cleanups: Array<() => unknown> = [];
afterEachCleanup(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-doctor-relay-routes-",
    automations: [{ id: "e2e-doctor", cron: "0 0 1 1 *", prompt: "noop", repo: "fixture" }],
  });
  const relay = new FakeRelay({ token: TOKEN });
  cleanups.push(
    () => worker.dispose(),
    () => relay.stop(),
  );
  await worker.prepare();
  const dir = worker.workspaceDir;
  writeRelayState(dir, relay.url, TOKEN);
  mkdirSync(join(dir, "credentials"), { recursive: true });
  writeFileSync(
    join(dir, "credentials", "sentry.json"),
    JSON.stringify({
      version: 1,
      installations: [
        {
          installationId: INSTALLATION_ID,
          orgSlug: "e2e-org",
          accessToken: "e2e-access",
          refreshToken: "e2e-refresh",
          expiresAt: Date.now() + 3_600_000,
          scopes: [],
        },
      ],
    }),
    { mode: 0o600 },
  );
  return { worker, relay, dir };
}

function sentryRoute(extra: Record<string, unknown> = {}) {
  return { kind: "sentry-app", key: INSTALLATION_ID, createdAt: 0, lastEventAt: null, ...extra };
}

cliTest(
  "worker doctor fails when a connected integration has no relay route and nothing polls it",
  async () => {
    const { worker, relay } = await setup();
    const result = await worker.runCli(["worker", "doctor"]);
    expect(result.stdout).toContain(
      '❌ Relay routes — Sentry integration for "e2e-org": the relay has no route for it, so its events are dropped',
    );
    expect(result.stdout).toContain("devintern worker connect sentry --org");
    expect(result.stdout).toContain("to register it");
    expect(result.exitCode).toBe(1);
    expect(relay.statusRequests).toEqual([{ authorized: true, status: 200 }]);
  },
  60_000,
);

cliTest(
  "worker doctor only warns about a missing route while an error monitor polls",
  async () => {
    const { worker, dir } = await setup();
    appendFileSync(
      join(dir, "workspace.toml"),
      [
        "",
        "[[error_monitors]]",
        'id = "e2e-errors"',
        'provider = "sentry"',
        'organization = "e2e-org"',
        'project = "web"',
        'repo = "fixture"',
        "",
      ].join("\n"),
    );
    const result = await worker.runCli(["worker", "doctor"]);
    expect(result.stdout).toContain(
      '⚠️  Relay routes — Sentry integration for "e2e-org": the relay has no route for it, so its events are dropped (polling still picks up work)',
    );
    expect(result.stdout).not.toContain("❌");
    expect(result.exitCode).toBe(0);
  },
  60_000,
);

cliTest(
  "worker doctor reports held routes, another worker's route, and a missing token source",
  async () => {
    const { worker, relay, dir } = await setup();

    relay.scriptStatus({ registrations: [sentryRoute({ ownerWorkerId: FAKE_RELAY_WORKER_ID })] });
    const held = await worker.runCli(["worker", "doctor"]);
    expect(held.stdout).toContain("✅ Relay routes — registered for 1 connected integration");
    expect(held.exitCode).toBe(0);

    relay.scriptStatus({
      registrations: [
        sentryRoute({ ownerWorkerId: `wkr_${"0f".repeat(16)}`, ownerLabel: "laptop:ws-other" }),
      ],
    });
    const owned = await worker.runCli(["worker", "doctor"]);
    expect(owned.stdout).toContain(
      '⚠️  Relay routes — Sentry integration for "e2e-org": served by worker "laptop:ws-other"',
    );
    expect(owned.stdout).toContain("--takeover");
    expect(owned.exitCode).toBe(0);

    const path = relayStatePath(dir);
    const state = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...state, sources: [{ source: "asana" }] }));
    relay.scriptStatus({ registrations: [sentryRoute()] });
    const json = await worker.runCli(["worker", "doctor", "--json"]);
    expect(json.exitCode).toBe(1);
    const rows = JSON.parse(json.stdout).checks.filter(
      (check: { name: string }) => check.name === "relay-routes",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "fail" });
    expect(JSON.stringify(rows[0])).toContain("devintern worker connect asana");
  },
  120_000,
);

cliTest(
  "worker doctor does not fail on an unreachable relay, and --offline never asks it",
  async () => {
    const { worker, relay } = await setup();

    const offline = await worker.runCli(["worker", "doctor", "--offline"]);
    expect(offline.stdout).not.toContain("Relay routes");
    expect(offline.exitCode).toBe(0);
    expect(relay.statusRequests).toEqual([]);

    relay.failStatus(503, "scripted relay outage");
    const down = await worker.runCli(["worker", "doctor"]);
    expect(down.stdout).not.toContain("Relay routes");
    expect(down.stdout).toContain("Relay —");
    expect(down.exitCode).toBe(0);
  },
  60_000,
);
