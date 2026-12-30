/**
 * "Connect with Linear" in `devintern worker init`: the wizard's OAuth choice
 * (the connect itself is mocked) and the `--non-interactive` path that leaves
 * a `linear_authorize` step, plus the API key fallback for a relay without
 * Linear sign-in. Nothing here talks to Linear or the hosted relay.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { saveLinearOAuthCredential } from "@devintern/task-trackers";

import { runWorkerInit } from "../src/lib/init/worker-init";
import {
  initExitCode,
  runNonInteractiveWorkerInit,
} from "../src/lib/init/worker-init-noninteractive";
import type { NonInteractiveInitDeps } from "../src/lib/init/worker-init-noninteractive";
import { renderNonInteractiveReport } from "../src/lib/init/worker-init-noninteractive-text";
import type { WorkerInitDeps } from "../src/lib/init/worker-init-run";
import { buildWorkerDoctorReport } from "../src/lib/observability/readiness-json";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import { workspaceConfigPath } from "../src/lib/workspace/paths";
import { registerManualCheckout } from "../src/lib/workspace/register-checkout";
import { startMockRelay, UNAVAILABLE_MODES } from "./helpers/mock-linear-relay";
import type { CapabilityMode } from "./helpers/mock-linear-relay";

const CONNECT_CHOICE = "Enter 1 or 2 [1]: ";
const REAUTHORIZE = "Authorize Linear again? [Y/n]: ";
const BACK = "[b]ack to the tracker step / [k]eep and fix later [b]: ";
const ENV_KEYS = [
  "DEVINTERN_WORKSPACE_DIR",
  "TASK_TRACKER",
  "LINEAR_API_KEY",
  "LINEAR_DEFAULT_TEAM_KEY",
  "GITHUB_TOKEN",
  "LICENSE_KEY",
  "WORKER_RELAY_URL",
];
const NOT_AVAILABLE = "Linear sign-in isn't available on this relay yet";

let root: string;
let workspaceDir: string;
let repoDir: string;
let relay: ReturnType<typeof startMockRelay>;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "worker-init-linear-"));
  workspaceDir = path.join(root, "workspace");
  repoDir = path.join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execSync("git init -q -b main && git remote add origin git@github.com:acme/app.git", {
    cwd: repoDir,
  });
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  useRelay("available");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  relay.stop();
  rmSync(root, { recursive: true, force: true });
});

function useRelay(mode: CapabilityMode): void {
  relay?.stop();
  relay = startMockRelay(mode);
  process.env.WORKER_RELAY_URL = relay.url;
}

/** The flags-mode `processEnv`, pointing at the mock relay. */
const relayEnv = () => ({ WORKER_RELAY_URL: relay.url, GITHUB_TOKEN: "ghp_test" });

/** `devintern init` for this checkout: the key lands in `env/<repo>.env` only. */
async function saveCheckoutKey(): Promise<void> {
  const registered = await registerManualCheckout(
    repoDir,
    "TASK_TRACKER=linear\nLINEAR_API_KEY=lin_api_saved\nLINEAR_DEFAULT_TEAM_KEY=ENG\n",
    () => {},
  );
  expect(registered.ok).toBe(true);
}

function connectStoredCredential(
  options: { team?: string; needsReauth?: boolean } = {},
): Promise<void> {
  return saveLinearOAuthCredential(
    {
      version: 1,
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 24 * 3600_000,
      organizationId: "org-1",
      organizationName: "Acme",
      appUserId: "app-user",
      scopes: ["read", "write"],
      clientId: "client",
      needsReauth: options.needsReauth,
    },
    { workspaceDir, team: options.team },
  );
}

describe("worker init wizard with Linear", () => {
  const logs: string[] = [];
  let questions: string[];
  let connects: Array<{ linearApiKey?: boolean }>;

  beforeEach(() => {
    logs.length = 0;
    questions = [];
    connects = [];
  });

  /** Picks Linear in the tracker menu and answers `choices` at the connect question. */
  function wizard(choices: string[], overrides: Partial<WorkerInitDeps> = {}): WorkerInitDeps {
    const answer = async (question: string) => {
      questions.push(question);
      if (question.startsWith("Enter a number")) return "linear";
      if (question === CONNECT_CHOICE) return choices.shift() ?? "";
      if (question.startsWith("Linear personal API key")) return "lin_api_pasted";
      if (question.startsWith("Default Linear team key")) return "OPS";
      return "";
    };
    return {
      cwd: repoDir,
      prompt: answer,
      promptSecret: answer,
      log: (message) => logs.push(message),
      githubCliToken: () => null,
      trackerProbe: async () => {},
      bootstrapWorkspace: async () => {
        mkdirSync(workspaceDir, { recursive: true });
        const configPath = workspaceConfigPath(workspaceDir);
        const created = !existsSync(configPath);
        if (created) writeFileSync(configPath, '[defaults]\ntracker = "linear"\n');
        return { workspaceDir, created };
      },
      getUser: async () => ({ id: "u1", email: "me@acme.test" }),
      checkAutomationLicense: async () => null,
      detectGithubRepo: async () => null,
      noService: true,
      runRelayConnect: async (target, deps) => {
        if (target !== "linear") return 0;
        connects.push({ linearApiKey: deps.linearApiKey });
        if (!deps.linearApiKey) await connectStoredCredential();
        return 0;
      },
      linearTeams: async () => [{ id: "t1", key: "ENG", name: "Engineering" }],
      ...overrides,
    };
  }

  const workspaceEnv = () => readFileSync(path.join(workspaceDir, ".env"), "utf8");

  test("Connect with Linear is the first option and asks for no API key", async () => {
    const result = await runWorkerInit(wizard([""]));

    expect(result.ok).toBe(true);
    const output = logs.join("\n");
    expect(output).toContain("1. Connect with Linear (recommended, a workspace admin approves)");
    expect(output).toContain("2. Paste an API key");
    // One OAuth connect; the relay step registers no API-key webhook after it.
    expect(connects).toEqual([{ linearApiKey: undefined }]);
    expect(questions.some((q) => q.startsWith("Linear personal API key"))).toBe(false);
    // The only team of the organization becomes the default.
    expect(workspaceEnv()).toContain("LINEAR_DEFAULT_TEAM_KEY=ENG");
    expect(workspaceEnv()).not.toMatch(/^LINEAR_API_KEY=/m);
  });

  test("asks for the team key when the organization has several teams", async () => {
    await runWorkerInit(
      wizard(["1"], {
        linearTeams: async () => [
          { id: "t1", key: "ENG", name: "Engineering" },
          { id: "t2", key: "OPS", name: "Operations" },
        ],
      }),
    );
    expect(logs.join("\n")).toContain("Teams: ENG (Engineering), OPS (Operations)");
    expect(workspaceEnv()).toContain("LINEAR_DEFAULT_TEAM_KEY=OPS");
  });

  test("Paste an API key saves the key and starts no OAuth connect", async () => {
    // The wizard's own connection check calls Linear: answer it locally.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ data: { teams: { nodes: [] } } })) as unknown as typeof fetch;
    try {
      await runWorkerInit(wizard(["2"]));
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_pasted");
    expect(connects).toEqual([{ linearApiKey: true }]);
  });

  test("a connect that does not finish asks again", async () => {
    let attempts = 0;
    await runWorkerInit(
      wizard(["1", "1"], {
        runRelayConnect: async (target) => {
          if (target !== "linear") return 0;
          if (++attempts === 1) return 1;
          await connectStoredCredential();
          return 0;
        },
      }),
    );
    expect(attempts).toBe(2);
    expect(questions.filter((q) => q === CONNECT_CHOICE)).toHaveLength(2);
    expect(logs.join("\n")).toContain("Linear is not connected yet.");
  });

  /** A signed-out wizard whose sign-in ends as `signIn` does. */
  function signedOut(signIn: () => Promise<null>): Partial<WorkerInitDeps> & { waits: number[] } {
    const waits: number[] = [];
    return {
      waits,
      getUser: async () => null,
      signIn: () => {
        waits.push(1);
        return signIn();
      },
      githubSignIn: {},
      checkAutomationLicense: async () => "not signed in",
      dryRunQuery: async () => {
        throw new Error("the query must not run");
      },
    };
  }

  test("skipping the sign-in saves the setup, asks once and runs no query", async () => {
    const deps = signedOut(async () => null);
    const result = await runWorkerInit(wizard([], deps));

    expect(result.ok).toBe(true);
    // The other menu is the pull request step's; neither it nor the Pilot step signs in again.
    expect(logs.filter((line) => line.includes("connect to Linear?"))).toHaveLength(1);
    expect(deps.waits).toHaveLength(1);
    expect(connects).toEqual([]);
    const output = logs.join("\n");
    expect(output).toContain("Linear is not connected yet; connect it after setup.");
    expect(output).toContain("checks the query once Linear is connected");
    expect(questions).not.toContain(BACK);
    const config = readFileSync(workspaceConfigPath(workspaceDir), "utf8");
    expect(config).toContain('tracker = "linear"');
    expect(config).toContain("task_query = ");
    expect(workspaceEnv()).toContain("TASK_TRACKER=linear");

    // Running it again offers the connection again.
    logs.length = 0;
    await runWorkerInit(
      wizard(
        [],
        signedOut(async () => null),
      ),
    );
    expect(logs.filter((line) => line.includes("connect to Linear?"))).toHaveLength(1);
  });

  test("declining the sign-in question is a skip too", async () => {
    const deps = signedOut(async () => null);
    const base = wizard([], deps);
    const prompt = base.prompt!;
    const result = await runWorkerInit({
      ...base,
      prompt: async (question) =>
        question.startsWith("Sign in with GitHub now?") ? "n" : prompt(question),
    });
    expect(result.ok).toBe(true);
    expect(deps.waits).toEqual([]);
    expect(logs.filter((line) => line.includes("connect to Linear?"))).toHaveLength(1);
  });

  test("a sign-in that fails asks again, up to the retry limit", async () => {
    const deps = signedOut(async () => {
      throw new Error("callback timed out");
    });
    const run = runWorkerInit(wizard([], deps));
    await expect(run).rejects.toThrow("Linear did not connect");
    expect(deps.waits).toHaveLength(3);
  });

  /** A workspace an earlier run saved, optionally with Linear `[[teams]]`. */
  function savedSetup(teams: string[] = []): void {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=linear\n");
    writeFileSync(
      workspaceConfigPath(workspaceDir),
      '[defaults]\ntracker = "linear"\n' +
        teams
          .map((name) => `\n[[teams]]\nname = "${name}"\ntracker = "linear"\ntask_query = "q"\n`)
          .join(""),
    );
  }

  const askedForCredential = () =>
    questions.filter((q) => q === CONNECT_CHOICE || q.startsWith("Linear personal API key"));

  test.each([
    ["every team connected", ["a", "b"]],
    ["one team still unconnected", ["a"]],
  ])("a re-run with Linear teams asks nothing: %s", async (_name, connected) => {
    savedSetup(["a", "b"]);
    for (const team of connected) await connectStoredCredential({ team });
    await runWorkerInit(wizard([]));
    expect(askedForCredential()).toEqual([]);
    expect(connects.filter((c) => !c.linearApiKey)).toEqual([]);
    expect(workspaceEnv()).not.toMatch(/^LINEAR_API_KEY=/m);
  });

  test.each(UNAVAILABLE_MODES)(
    "a %s relay asks for the API key without offering OAuth",
    async (mode) => {
      useRelay(mode);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((input, init) =>
        String(input).startsWith(relay.url)
          ? originalFetch(input, init)
          : Promise.resolve(Response.json({ data: { teams: { nodes: [] } } }))) as typeof fetch;
      try {
        await runWorkerInit(wizard([]));
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(questions).not.toContain(CONNECT_CHOICE);
      expect(logs.filter((line) => line.includes(NOT_AVAILABLE))).toHaveLength(1);
      expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_pasted");
      expect(connects.filter((call) => !call.linearApiKey)).toEqual([]);
    },
    15_000,
  );

  test.each(UNAVAILABLE_MODES)(
    "a revoked connection on a %s relay is not offered for re-authorization",
    async (mode) => {
      useRelay(mode);
      await connectStoredCredential({ needsReauth: true });
      await runWorkerInit(wizard([]));
      expect(questions).not.toContain(REAUTHORIZE);
      expect(logs.join("\n")).toContain(NOT_AVAILABLE);
      expect(logs.join("\n")).not.toContain("Authorize it again with");
    },
    15_000,
  );

  test("--no-relay asks for the API key without offering OAuth", async () => {
    savedSetup();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ data: { teams: { nodes: [] } } })) as unknown as typeof fetch;
    try {
      await runWorkerInit(wizard([], { noRelay: true }));
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(questions).not.toContain(CONNECT_CHOICE);
    expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_pasted");
    expect(connects).toEqual([]);
  });

  test("a revoked connection is authorized again, never replaced by a key", async () => {
    savedSetup();
    await connectStoredCredential({ needsReauth: true });
    await runWorkerInit(wizard([]));
    expect(askedForCredential()).toEqual([]);
    expect(questions).toContain(REAUTHORIZE);
    expect(connects).toEqual([{ linearApiKey: undefined }]);
  });

  test("a revoked connection with --no-relay says what to do", async () => {
    savedSetup();
    await connectStoredCredential({ needsReauth: true });
    await runWorkerInit(wizard([], { noRelay: true }));
    expect(askedForCredential()).toEqual([]);
    expect(questions).not.toContain(REAUTHORIZE);
    const output = logs.join("\n");
    expect(output).toContain("devintern worker connect linear");
    expect(output).toContain(path.join(workspaceDir, "credentials", "linear.json"));
  });

  /** The first ready-tasks dry run is refused by Linear, the next one works. */
  function rejectedOnce(): Partial<WorkerInitDeps> {
    let runs = 0;
    return {
      dryRunQuery: async () => {
        if (++runs === 1) throw new Error("Linear API error (401): unauthorized");
        return 1;
      },
    };
  }

  test("going back from a rejected OAuth connection authorizes again", async () => {
    savedSetup();
    await connectStoredCredential();
    await runWorkerInit(wizard([], rejectedOnce()));
    expect(questions).toContain(BACK);
    expect(questions).toContain(REAUTHORIZE);
    expect(connects).toEqual([{ linearApiKey: undefined }]);
  });

  test("going back with a rejected team connection names that team's command", async () => {
    savedSetup(["a"]);
    await connectStoredCredential({ team: "a" });
    await runWorkerInit(wizard([], rejectedOnce()));
    expect(questions).not.toContain(REAUTHORIZE);
    expect(logs.join("\n")).toContain("devintern worker connect linear --team a");
    expect(connects).toEqual([]);
  });

  test("going back with a rejected API key asks for a new one", async () => {
    savedSetup();
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=linear\nLINEAR_API_KEY=old\n");
    await runWorkerInit(wizard([], { ...rejectedOnce(), noRelay: true }));
    expect(questions.some((q) => q.startsWith("Linear personal API key"))).toBe(true);
    expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_pasted");
  });

  test("going back with no credential offers both ways to connect", async () => {
    savedSetup();
    // The first connect stores nothing, so the tracker step is left without a credential.
    let attempts = 0;
    await runWorkerInit(
      wizard(["1"], {
        ...rejectedOnce(),
        runRelayConnect: async (target) => {
          if (target !== "linear") return 0;
          if (++attempts > 1) await connectStoredCredential();
          return 0;
        },
      }),
    );
    expect(questions.filter((q) => q === CONNECT_CHOICE)).toHaveLength(2);
    expect(attempts).toBe(2);
  });

  test("a key saved by devintern init is reused without a credential question", async () => {
    await saveCheckoutKey();
    expect(readFileSync(workspaceConfigPath(workspaceDir), "utf8")).toContain('"linear"');

    const result = await runWorkerInit(wizard([]));

    expect(result.ok).toBe(true);
    expect(askedForCredential()).toEqual([]);
    expect(connects.filter((c) => !c.linearApiKey)).toEqual([]);
    expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_saved");
    expect(workspaceEnv()).toContain("LINEAR_DEFAULT_TEAM_KEY=ENG");
  });

  test("a saved key is reused when the workspace .env only names Linear", async () => {
    await saveCheckoutKey();
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=linear\n");
    await runWorkerInit(wizard([]));
    expect(askedForCredential()).toEqual([]);
    expect(workspaceEnv()).toContain("LINEAR_API_KEY=lin_api_saved");
    expect(workspaceEnv()).toContain("LINEAR_DEFAULT_TEAM_KEY=ENG");
  });

  test.each([
    ["working", false],
    ["revoked", true],
  ])("a %s OAuth connection wins over the saved key", async (_name, needsReauth) => {
    await saveCheckoutKey();
    await connectStoredCredential({ needsReauth });
    await runWorkerInit(wizard([]));
    expect(askedForCredential()).toEqual([]);
    expect(questions.includes(REAUTHORIZE)).toBe(needsReauth);
    expect(connects.filter((c) => c.linearApiKey)).toEqual([]);
  });

  test("Linear teams do not take the checkout's key", async () => {
    await saveCheckoutKey();
    const configPath = workspaceConfigPath(workspaceDir);
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[[teams]]\nname = "a"\ntracker = "linear"\ntask_query = "q"\n`,
    );
    await runWorkerInit(wizard([]));
    expect(askedForCredential()).toEqual([]);
    expect(workspaceEnv()).not.toMatch(/^LINEAR_API_KEY=/m);
  });

  test("a saved Linear setup without a credential offers to connect", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=linear\n");
    await runWorkerInit(wizard([""]));
    expect(questions).toContain(CONNECT_CHOICE);
    expect(connects).toEqual([{ linearApiKey: undefined }]);
  });
});

describe("worker init --non-interactive with Linear and no API key", () => {
  function doctorStubs(): WorkerDoctorDeps {
    return {
      dryRunQuery: async () => 2,
      checkRepoAccess: async () => ({ ok: true }),
      checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
      checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
      checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
      checkGitIdentity: async () => ({ id: "git-identity", label: "Git", status: "ok" }),
      isPortInUse: async () => false,
      workerStatus: () => ({ status: "stopped" }),
    };
  }

  function init(deps: Partial<NonInteractiveInitDeps> = {}) {
    return runNonInteractiveWorkerInit(
      { tracker: "linear", repoFromCwd: true, json: true, yes: true },
      {
        cwd: repoDir,
        workspaceDir,
        processEnv: relayEnv(),
        probe: async () => {
          throw new Error("no API key to probe");
        },
        githubCliToken: () => null,
        checkServiceManager: async () => ({ available: true }),
        doctor: doctorStubs(),
        ...deps,
      },
    );
  }

  const noRelay = () =>
    runNonInteractiveWorkerInit(
      { tracker: "linear", repoFromCwd: true, json: true, yes: true, noRelay: true },
      {
        cwd: repoDir,
        workspaceDir,
        processEnv: { GITHUB_TOKEN: "ghp_test" },
        githubCliToken: () => null,
        checkServiceManager: async () => ({ available: true }),
        doctor: { ...doctorStubs(), probeCredentials: async () => {} },
      },
    );

  test("--no-relay requires LINEAR_API_KEY and saves nothing", async () => {
    const report = await noRelay();
    expect(report.result).toBe("failure");
    expect(report.persisted).toBe(false);
    expect(JSON.stringify(report)).toContain("missing: LINEAR_API_KEY");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
  });

  test("--no-relay accepts a stored OAuth connection", async () => {
    await connectStoredCredential();
    expect((await noRelay()).result).toBe("success");
  });

  test("saves the setup and returns action_required with linear_authorize", async () => {
    const report = await init();

    expect(report.result).toBe("action_required");
    expect(initExitCode(report.result)).toBe(2);
    expect(report.persisted).toBe(true);
    expect(report.repo?.name).toBe("app");
    expect(report.checks.find((check) => check.name === "credentials")?.status).toBe("action");
    const query = report.checks.find((check) => check.name === "query");
    expect(query?.status).toBe("warn");
    expect(query?.message).toBe("linear ([defaults]): not run (Linear is not connected yet)");
    expect(query?.hint).toContain("after connecting Linear (`devintern worker connect linear");
    const step = report.nextSteps.find((s) => s.id === "linear_authorize");
    expect(step?.command).toStartWith("devintern worker connect linear --no-wait --json");
    expect(step?.command).toContain("--workspace");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("try-first-task");
    expect(renderNonInteractiveReport(report).at(-1)).toContain("connect Linear");

    const doctor = buildWorkerDoctorReport(
      await collectWorkerDoctorChecks(
        { workspacePath: workspaceConfigPath(workspaceDir) },
        { processEnv: relayEnv(), ...doctorStubs() },
      ),
      { workspaceDir, offline: false, env: {} },
    );
    expect(doctor).toMatchObject({
      result: "action_required",
      setup: "action_required",
      summary: "only connecting Linear is left; nothing is broken.",
    });
    expect(doctor.nextSteps.map((s) => s.id)).toEqual(["linear_authorize"]);
  });

  test.each(UNAVAILABLE_MODES)(
    "a %s relay reports LINEAR_API_KEY as missing and saves nothing",
    async (mode) => {
      useRelay(mode);
      const report = await init();

      expect(report.result).toBe("failure");
      expect(initExitCode(report.result)).toBe(1);
      expect(report.persisted).toBe(false);
      expect(JSON.stringify(report)).toContain("missing: LINEAR_API_KEY");
      expect(report.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
    },
    15_000,
  );

  /** `worker doctor` for a saved Linear workspace, on the current relay. */
  async function doctorReport() {
    const checks = await collectWorkerDoctorChecks(
      { workspacePath: workspaceConfigPath(workspaceDir) },
      { processEnv: relayEnv(), ...doctorStubs(), probeCredentials: async () => {} },
    );
    return {
      row: checks.find((check) => check.id === "credentials"),
      report: buildWorkerDoctorReport(checks, { workspaceDir, offline: false, env: {} }),
    };
  }

  test.each(UNAVAILABLE_MODES)(
    "doctor on a %s relay never suggests linear_authorize",
    async (mode) => {
      await init();
      useRelay(mode);

      const unconnected = await doctorReport();
      expect(unconnected.row).toMatchObject({
        status: "fail",
        detail: "linear ([defaults]): missing LINEAR_API_KEY",
      });
      expect(unconnected.report.nextSteps.map((s) => s.id)).toEqual([
        "fix-credentials",
        "fix-query",
      ]);

      await connectStoredCredential({ needsReauth: true });
      const revoked = await doctorReport();
      expect(revoked.row?.hint).toContain(NOT_AVAILABLE);
      const steps = revoked.report.nextSteps.map((s) => s.id);
      expect(steps).toContain("fix-credentials");
      expect(steps).not.toContain("linear_authorize");
    },
    15_000,
  );

  test.each([...UNAVAILABLE_MODES, "available" as const])(
    "an API key setup reads as complete on a %s relay",
    async (mode) => {
      useRelay(mode);
      await saveCheckoutKey();
      const report = await init({
        probe: async () => {},
        doctor: { ...doctorStubs(), probeCredentials: async () => {} },
      });
      expect(report.result).toBe("success");

      const { row, report: doctor } = await doctorReport();
      expect(row).toMatchObject({ status: "ok", detail: "linear ([defaults]): API key" });
      expect(doctor.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
      // Nothing asked the relay about OAuth.
      expect(relay.requests).toEqual([]);
    },
  );

  test("signing in comes before connecting Linear", async () => {
    const report = await init({
      doctor: {
        ...doctorStubs(),
        checkEntitlement: async () => ({
          valid: false,
          source: "none",
          message: "not signed in",
          signInRequired: true,
        }),
      },
    });
    const ids = report.nextSteps.map((s) => s.id);
    expect(ids.indexOf("sign-in")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("linear_authorize")).toBeGreaterThan(ids.indexOf("sign-in"));
  });

  test.each([
    ["with the relay", {}],
    ["with --no-relay", { noRelay: true }],
    ["without --tracker", { tracker: undefined }],
  ])("reuses a key saved by devintern init %s", async (_name, args) => {
    await saveCheckoutKey();
    const report = await runNonInteractiveWorkerInit(
      { tracker: "linear", repoFromCwd: true, json: true, yes: true, ...args },
      {
        cwd: repoDir,
        workspaceDir,
        processEnv: { GITHUB_TOKEN: "ghp_test" },
        probe: async () => {},
        githubCliToken: () => null,
        checkServiceManager: async () => ({ available: true }),
        doctor: { ...doctorStubs(), probeCredentials: async () => {} },
      },
    );
    expect(report.result).toBe("success");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
    const env = readFileSync(path.join(workspaceDir, ".env"), "utf8");
    expect(env).toContain("LINEAR_API_KEY=lin_api_saved");
    expect(env).toContain("LINEAR_DEFAULT_TEAM_KEY=ENG");
  });

  test("an OAuth connection satisfies setup without an API key", async () => {
    await connectStoredCredential();
    const probed: string[] = [];
    const report = await init({
      processEnv: { ...relayEnv(), GITHUB_TOKEN: "ghp_test" },
      doctor: { ...doctorStubs(), probeCredentials: async (tracker) => void probed.push(tracker) },
    });
    expect(report.result).toBe("success");
    expect(probed).toEqual(["linear"]);
    expect(report.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
  });
});
