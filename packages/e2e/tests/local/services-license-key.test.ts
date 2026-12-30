/**
 * Proves what the built CLI's automation license gate does with a `LICENSE_KEY`
 * when the license services answer: granted, revoked, unknown, wrong product,
 * the devintern.com fallback, and the 72-hour offline grace cache, also when a
 * service accepts a request and never finishes answering it. The denial
 * paths with every service unreachable are in `services-license-gate.test.ts`.
 *
 * `DEVINTERN_SKIP_LICENSE_CHECK` is removed, `CI=1` makes each task run count
 * as automated, and a preload sends `api.polar.sh` and `devintern.com` to
 * `providers/fake-license.ts`. Every other HTTP(S) request goes to a refusing
 * recording proxy, which must see none. The key is a fake value that must not
 * appear in output or in any file the run leaves behind.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FixtureWorkspace, cliPath } from "../../helpers/fixture-workspace";
import type { CommandResult } from "../../helpers/process";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { releaseAll } from "../../helpers/tracker-forge-pr";
import { filesWithSecrets } from "../../helpers/secret-scan";
import type { FakeLicenseServer, LicenseAnswer } from "../../providers/fake-license";
import {
  SOLO_BENEFIT_ID,
  TEAM_BENEFIT_ID,
  startFakeLicenseServer,
} from "../../providers/fake-license";

const skip = !existsSync(cliPath);

/** `AUTOMATION_ACCESS_EXIT_CODE` (packages/code/src/lib/worker/usage-limit-protocol.ts). */
const AUTOMATION_ACCESS_EXIT_CODE = 77;
const HOUR_MS = 60 * 60 * 1000;

/** `+`, `/`, and `=` make the URL-encoded form differ from the raw one. */
const LICENSE_KEY = "E2E+FAKE/LICENSE=KEY-not-a-real-key-0000";

const PRELOAD = join(import.meta.dir, "../../helpers/license-api-redirect-preload.cjs");

const GRANTED: LicenseAnswer = { kind: "granted", benefitId: SOLO_BENEFIT_ID };
const OUTAGE: LicenseAnswer = { kind: "error", status: 500 };

interface CachedEntitlement {
  productKey: string;
  automation: boolean;
  source: string;
  entitlementSource?: string;
  checkedAt: string;
}

interface LicensedRun {
  run: FixtureWorkspace;
  license: FakeLicenseServer;
  /** `license-cache.json`, next to the workspace's sign-in session file. */
  cachePath: string;
}

/**
 * One task run with the redirect loaded into the CLI process only. Passing it
 * through `BUN_OPTIONS` would also load it into the agent's own `bun test`,
 * adding seconds to every successful run. A child that asked a license host
 * anyway would hit the refusing proxy and fail the egress assertion.
 */
function runCli(run: FixtureWorkspace, taskRef?: string): Promise<CommandResult> {
  return run.runTask({ bunArgs: ["--preload", PRELOAD], taskRef });
}

/** The key, raw or URL-encoded, is in no output and in no file of the fixture. */
function expectKeyNotLeaked(run: FixtureWorkspace, result: CommandResult): void {
  const forms = [LICENSE_KEY, encodeURIComponent(LICENSE_KEY)];
  const leaks = (text: string) => forms.some((form) => text.includes(form));
  // Booleans and paths only, so a failure cannot print the key.
  expect(leaks(`${result.stdout}\n${result.stderr}`)).toBe(false);
  expect(filesWithSecrets(run.root, [LICENSE_KEY])).toEqual([]);
}

/** Markdown task run against a local bare remote, gate enabled, services faked. */
async function withLicensedRun(body: (context: LicensedRun) => Promise<void>): Promise<void> {
  let proxy: RecordingProxy | undefined;
  let license: FakeLicenseServer | undefined;
  let run: FixtureWorkspace | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    license = await startFakeLicenseServer(LICENSE_KEY);
    run = new FixtureWorkspace();
    const remote = join(run.root, "remote.git");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "test-token", {});
    delete run.env.DEVINTERN_SKIP_LICENSE_CHECK;
    Object.assign(run.env, proxyEnvironment(proxy.url), {
      LICENSE_KEY,
      E2E_POLAR_API_URL: license.polarUrl,
      E2E_DEVINTERN_URL: license.websiteUrl,
    });
    const cachePath = join(run.env.DEVINTERN_WORKSPACE_DIR, "state", "code", "license-cache.json");
    await body({ run, license, cachePath });
    // Both license hosts are redirected, so nothing else may be contacted.
    expect(proxy.requests()).toEqual([]);
    expect(license.requests().filter((request) => !request.wellFormed)).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["fixture workspace", () => run?.dispose()],
      ["fake license server", async () => await license?.close()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    [LICENSE_KEY],
  );
  if (failure) throw failure;
}

function readCache(cachePath: string): CachedEntitlement {
  return JSON.parse(readFileSync(cachePath, "utf8")) as CachedEntitlement;
}

/** Write a cache entry in the product's format, as an earlier success would. */
function seedCache(cachePath: string): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(
    cachePath,
    JSON.stringify({
      productKey: "devintern/code",
      automation: true,
      source: "license-key",
      entitlementSource: "solo-automation",
      checkedAt: new Date().toISOString(),
    } satisfies CachedEntitlement),
  );
}

/** Move the recorded check into the past; the clock is left alone. */
function ageCache(cachePath: string, hours: number): CachedEntitlement {
  const aged = {
    ...readCache(cachePath),
    checkedAt: new Date(Date.now() - hours * HOUR_MS).toISOString(),
  };
  writeFileSync(cachePath, JSON.stringify(aged));
  return aged;
}

function askedServices(license: FakeLicenseServer): string[] {
  return license.requests().map((request) => `${request.service} ${request.status}`);
}

/** The gate opened: the agent ran once and its branch reached the bare remote. */
async function expectTaskRan(
  run: FixtureWorkspace,
  result: CommandResult,
  head = run.head,
): Promise<void> {
  if (result.exitCode !== 0) {
    throw new Error(`CLI exited ${result.exitCode}:\n${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).not.toContain("License check failed");
  expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
  expect(await run.remoteSha(head)).toBeDefined();
  expectKeyNotLeaked(run, result);
}

/** Exit 77 with `message`: no agent run, no feature branch locally or remotely. */
async function expectDenied(
  run: FixtureWorkspace,
  result: CommandResult,
  message: string,
): Promise<void> {
  expect(result.exitCode).toBe(AUTOMATION_ACCESS_EXIT_CODE);
  expect(result.stderr).toContain("❌ License check failed");
  expect(result.stderr).toContain(message);
  expect(run.agentInvocations()).toEqual([]);
  expect(await run.remoteSha(run.head)).toBeUndefined();
  expect(await run.git("branch", "--list", run.head)).toBe("");
  expectKeyNotLeaked(run, result);
}

test.skipIf(skip).each([
  ["Solo", SOLO_BENEFIT_ID, "solo-automation"],
  ["Team/Business", TEAM_BENEFIT_ID, "team-automation"],
])(
  "a granted %s key opens the gate and caches the entitlement",
  async (_plan, benefitId, entitlementSource) => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", { kind: "granted", benefitId });
      const startedAt = Date.now();
      const result = await runCli(run);
      await expectTaskRan(run, result);
      expect(result.stdout).toContain("✅ License key is valid.");
      // Polar gave a verdict, so devintern.com is not asked.
      expect(askedServices(license)).toEqual(["polar 200"]);
      const cached = readCache(cachePath);
      expect(cached).toMatchObject({
        productKey: "devintern/code",
        automation: true,
        source: "license-key",
        entitlementSource,
      });
      expect(Date.parse(cached.checkedAt)).toBeGreaterThanOrEqual(startedAt);
      expect(Date.parse(cached.checkedAt)).toBeLessThanOrEqual(Date.now());
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip).each([
  ["revoked", { kind: "revoked" } satisfies LicenseAnswer, 200],
  ["nonexistent (404)", { kind: "not-found" } satisfies LicenseAnswer, 404],
])(
  "a %s key is denied with exit 77 and removes the cached entitlement",
  async (_label, answer, status) => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", answer);
      // A fresh entitlement must not outrank a definitive "no".
      seedCache(cachePath);
      const result = await runCli(run);
      await expectDenied(run, result, "LICENSE_KEY is invalid or revoked.");
      expect(askedServices(license)).toEqual([`polar ${status}`]);
      expect(existsSync(cachePath)).toBe(false);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "a key for another product is denied with exit 77 and removes the cached entitlement",
  async () => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", {
        kind: "granted",
        benefitId: "00000000-0000-4000-8000-000000000000",
      });
      seedCache(cachePath);
      const result = await runCli(run);
      await expectDenied(run, result, "License key is valid but does not match this product.");
      expect(existsSync(cachePath)).toBe(false);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip).each([
  ["answers 503", { kind: "error", status: 503 } satisfies LicenseAnswer, ["polar 503"]],
  [
    "blocks the host with 403",
    { kind: "error", status: 403 } satisfies LicenseAnswer,
    ["polar 403"],
  ],
  ["refuses the connection", { kind: "refused" } satisfies LicenseAnswer, []],
])(
  "when Polar %s, a grant from devintern.com opens the gate",
  async (_label, polarAnswer, polarLog) => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", polarAnswer);
      await license.answer("website", GRANTED);
      const result = await runCli(run);
      await expectTaskRan(run, result);
      expect(result.stdout).toContain("✅ License key is valid.");
      expect(askedServices(license)).toEqual([...polarLog, "website 200"]);
      expect(readCache(cachePath).entitlementSource).toBe("solo-automation");
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "when Polar fails, a denial from devintern.com is final despite a cached entitlement",
  async () => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", OUTAGE);
      await license.answer("website", { kind: "revoked" });
      seedCache(cachePath);
      const result = await runCli(run);
      await expectDenied(run, result, "LICENSE_KEY is invalid or revoked.");
      expect(askedServices(license)).toEqual(["polar 500", "website 200"]);
      expect(existsSync(cachePath)).toBe(false);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip).each([
  ["answer 500", OUTAGE, ["polar 500", "website 500"], "devintern.com license validation failed"],
  ["refuse connections", { kind: "refused" } satisfies LicenseAnswer, [], "Unable to connect"],
])(
  "when both services %s, a cached entitlement runs the task for 72 hours and no longer",
  async (_label, outage, outageLog, cause) => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      // The product writes the cache itself, from a real granted run.
      await license.answer("polar", GRANTED);
      await expectTaskRan(run, await runCli(run));
      await license.answer("polar", outage);
      await license.answer("website", outage);

      // Each later run starts from the base branch with a task of its own.
      const nextTask = async (suffix: string) => {
        await run.git("checkout", run.base);
        writeFileSync(run.env.E2E_AGENT_INVOCATIONS, "");
        license.reset();
        const key = `${run.id}-${suffix}`;
        const taskRef = join(run.root, `${key}.md`);
        writeFileSync(
          taskRef,
          `---\nkey: ${key}\n---\n# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.\n`,
        );
        return { taskRef, head: `feature/${key}` };
      };

      // Just inside the window.
      const inside = ageCache(cachePath, 71);
      const graced = await nextTask("grace");
      const result = await runCli(run, graced.taskRef);
      await expectTaskRan(run, result, graced.head);
      expect(result.stderr).toContain("License server unreachable (");
      expect(result.stderr).toContain(cause);
      expect(result.stderr).toContain(
        `Using cached entitlement from ${inside.checkedAt.slice(0, 10)}; ` +
          "valid for up to 72 hours after the last successful check.",
      );
      expect(askedServices(license)).toEqual(outageLog);
      // A grace run is not a successful check, so it does not extend the window.
      expect(readCache(cachePath)).toEqual(inside);

      // Just outside it.
      ageCache(cachePath, 73);
      const expired = await nextTask("expired");
      const denied = await runCli(run, expired.taskRef);
      expect(denied.exitCode).toBe(AUTOMATION_ACCESS_EXIT_CODE);
      expect(denied.stderr).toContain("License validation failed:");
      expect(denied.stderr).toContain(cause);
      expect(denied.stderr).not.toContain("Using cached entitlement");
      expect(askedServices(license)).toEqual(outageLog);
      expect(run.agentInvocations()).toEqual([]);
      expect(await run.remoteSha(expired.head)).toBeUndefined();
      expect(await run.git("branch", "--list", expired.head)).toBe("");
      expectKeyNotLeaked(run, denied);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

// The two stall tests wait out the product's real 15 s limit on each request.

test.skipIf(skip)(
  "when Polar stalls halfway through its answer, a grant from devintern.com opens the gate",
  async () => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", { kind: "stall", afterHeaders: true });
      await license.answer("website", GRANTED);
      const result = await runCli(run);
      await expectTaskRan(run, result);
      expect(result.stdout).toContain("✅ License key is valid.");
      expect(askedServices(license)).toEqual(["polar 0", "website 200"]);
      expect(readCache(cachePath).entitlementSource).toBe("solo-automation");
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "when both services never answer, a cached entitlement runs the task",
  async () => {
    await withLicensedRun(async ({ run, license, cachePath }) => {
      await license.answer("polar", { kind: "stall" });
      await license.answer("website", { kind: "stall" });
      seedCache(cachePath);
      const cached = ageCache(cachePath, 71);
      const result = await runCli(run);
      await expectTaskRan(run, result);
      expect(result.stderr).toContain(
        "License server unreachable (Polar license validation timed out after 15 seconds; " +
          "Request to https://devintern.com timed out after 15 seconds",
      );
      expect(result.stderr).toContain(
        `Using cached entitlement from ${cached.checkedAt.slice(0, 10)}; `,
      );
      expect(askedServices(license)).toEqual(["polar 0", "website 0"]);
      expect(readCache(cachePath)).toEqual(cached);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
