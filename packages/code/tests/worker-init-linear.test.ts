/**
 * "Connect with Linear" in `devintern worker init`: the wizard's OAuth choice
 * (the connect itself is mocked) and the `--non-interactive` path that leaves
 * a `linear_authorize` step. Nothing here talks to Linear or the relay.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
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

const CONNECT_CHOICE = "Enter 1 or 2 [1]: ";
const ENV_KEYS = [
  "DEVINTERN_WORKSPACE_DIR",
  "TASK_TRACKER",
  "LINEAR_API_KEY",
  "LINEAR_DEFAULT_TEAM_KEY",
  "GITHUB_TOKEN",
  "LICENSE_KEY",
];

let root: string;
let workspaceDir: string;
let repoDir: string;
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
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

function connectStoredCredential(): Promise<void> {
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
    },
    { workspaceDir },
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
        writeFileSync(workspaceConfigPath(workspaceDir), '[defaults]\ntracker = "linear"\n');
        return { workspaceDir, created: true };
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
        processEnv: {},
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

  test("saves the setup and returns action_required with linear_authorize", async () => {
    const report = await init();

    expect(report.result).toBe("action_required");
    expect(initExitCode(report.result)).toBe(2);
    expect(report.persisted).toBe(true);
    expect(report.repo?.name).toBe("app");
    expect(report.checks.find((check) => check.name === "credentials")?.status).toBe("action");
    expect(report.checks.find((check) => check.name === "query")?.status).toBe("warn");
    const step = report.nextSteps.find((s) => s.id === "linear_authorize");
    expect(step?.command).toStartWith("devintern worker connect linear --no-wait --json");
    expect(step?.command).toContain("--workspace");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("try-first-task");
    expect(renderNonInteractiveReport(report).at(-1)).toContain("connect Linear");

    const doctor = buildWorkerDoctorReport(
      await collectWorkerDoctorChecks(
        { workspacePath: workspaceConfigPath(workspaceDir) },
        { processEnv: {}, ...doctorStubs() },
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

  test("an OAuth connection satisfies setup without an API key", async () => {
    await connectStoredCredential();
    const probed: string[] = [];
    const report = await init({
      doctor: { ...doctorStubs(), probeCredentials: async (tracker) => void probed.push(tracker) },
    });
    expect(report.result).toBe("success");
    expect(probed).toEqual(["linear"]);
    expect(report.nextSteps.map((s) => s.id)).not.toContain("linear_authorize");
  });
});
