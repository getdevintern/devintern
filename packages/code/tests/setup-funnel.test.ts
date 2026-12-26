/**
 * The onboarding funnel: which events a setup run sends, in order, with one
 * random `setup_id`, and nothing personal. See "Onboarding funnel events" in
 * packages/code/AGENTS.md; renaming a step here breaks the PostHog funnels.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ANALYTICS_CONFIG_DIR_ENV,
  SETUP_ID_ENV,
  scrubProps,
  setAnalyticsCaptureForTests,
  trackInteractiveTaskRun,
  trackSetupAbandoned,
} from "../src/lib/observability/analytics";
import {
  beginSetupFunnel,
  endSetupFunnel,
  markPullRequestOpened,
} from "../src/lib/observability/setup-funnel";
import { promptInterruptedError } from "../src/lib/cli/prompt-abort";
import { runInit } from "../src/lib/init/cli";
import { runWorkerInit } from "../src/lib/init/worker-init";
import { runTrackerSetup } from "../src/lib/init/wizard";
import { tryStep } from "../src/lib/init/worker-init-try";
import { emptyOutcome } from "../src/lib/init/worker-init-run";
import type { HostChecks, PromptRun } from "../src/lib/init/worker-init-run";

interface Recorded {
  distinctId?: string;
  event?: string;
  properties?: Record<string, unknown>;
}

const GOOD_HOST: HostChecks = {
  harness: { id: "harness", label: "Agent CLI", status: "ok", detail: "claude" },
  git: "/usr/bin/git",
  serviceManager: { available: true },
  harnessId: "claude-code",
};

describe("onboarding funnel events", () => {
  let tempDir: string;
  let workspaceDir: string;
  let recorded: Recorded[];
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "TASK_TRACKER",
    "DEVINTERN_WORKSPACE_DIR",
    "DEVINTERN_TELEMETRY_DISABLED",
    "POSTHOG_API_KEY",
    "LICENSE_KEY",
    ANALYTICS_CONFIG_DIR_ENV,
    SETUP_ID_ENV,
  ];

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempDir = mkdtempSync(join(tmpdir(), "devintern-funnel-"));
    workspaceDir = join(tempDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "secret-repo-name"\nremote = "git@github.com:acme/secret-repo-name.git"\n',
    );
    process.env.TASK_TRACKER = "markdown";
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    process.env[ANALYTICS_CONFIG_DIR_ENV] = tempDir;
    process.env.POSTHOG_API_KEY = "phc_test";
    delete process.env.DEVINTERN_TELEMETRY_DISABLED;
    delete process.env.LICENSE_KEY;
    delete process.env[SETUP_ID_ENV];
    recorded = [];
    setAnalyticsCaptureForTests({ capture: (payload) => recorded.push(payload) });
  });

  afterEach(() => {
    setAnalyticsCaptureForTests(undefined);
    endSetupFunnel();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** `event` or `event:funnel_step` per capture, in send order. */
  function sequence(): string[] {
    return recorded.map((e) => {
      const step = e.properties?.funnel_step;
      return step ? `${e.event}:${step}` : String(e.event);
    });
  }

  function workerDeps(overrides: Partial<Parameters<typeof runWorkerInit>[0]> = {}) {
    return {
      cwd: tempDir,
      log: () => {},
      prompt: async (question: string) => {
        if (question.startsWith("Ready-tasks query")) return "status=todo";
        return question.startsWith("Sign in to") ? "s" : "";
      },
      ensureTracker: async () => "markdown",
      bootstrapWorkspace: async () => ({ workspaceDir, repoName: "secret-repo-name" }),
      githubCliToken: () => null,
      detectGithubRepo: async () => null,
      noService: true,
      getUser: async () => null,
      signIn: async () => null,
      checkHost: async () => GOOD_HOST,
      dryRunQuery: async () => 2,
      ...overrides,
    };
  }

  function expectNothingPersonal(): void {
    const text = JSON.stringify(recorded);
    for (const secret of ["secret-repo-name", "acme", tempDir, "status=todo", "@", "user-1"]) {
      expect(text).not.toContain(secret);
    }
  }

  test("happy path: one setup_id and the steps in funnel order", async () => {
    const result = await runWorkerInit(
      workerDeps({ signIn: async () => ({ id: "user-1", email: "me@example.com" }) }),
    );
    expect(result.ok).toBe(true);

    expect(sequence()).toEqual([
      "worker_init_started:init_started",
      "setup_step:host_checked",
      "setup_step:tracker_chosen",
      "setup_step:query_checked",
      "setup_step:sign_in",
      "setup_step:sign_in",
      "setup_step:service_install",
      "worker_init_completed:completed",
    ]);
    const ids = new Set(recorded.map((e) => e.properties?.setup_id));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/);

    const byStep = (step: string) => recorded.find((e) => e.properties?.funnel_step === step);
    expect(byStep("host_checked")?.properties).toMatchObject({
      outcome: "passed",
      harness: "claude-code",
      check_agent: "ok",
      check_git: "ok",
      check_service: "ok",
    });
    expect(byStep("tracker_chosen")?.properties).toMatchObject({
      tracker: "markdown",
      try_mode: false,
      reused_config: true,
    });
    expect(byStep("query_checked")?.properties).toMatchObject({ outcome: "passed" });
    expect(
      recorded
        .filter((e) => e.properties?.funnel_step === "sign_in")
        .map((e) => e.properties?.outcome),
    ).toEqual(["started", "passed"]);
    expect(byStep("service_install")?.properties).toMatchObject({
      outcome: "skipped",
      service_install: "skipped",
    });
    expect(typeof byStep("completed")?.properties?.duration_ms).toBe("number");
    expectNothingPersonal();
  });

  test("host checks name the first problem as a code", async () => {
    await runWorkerInit(
      workerDeps({
        checkHost: async () => ({
          harness: { id: "harness", label: "Agent CLI", status: "fail", detail: "not found" },
          git: null,
          harnessId: "claude-code",
        }),
      }),
    );
    const host = recorded.find((e) => e.properties?.funnel_step === "host_checked");
    expect(host?.properties).toMatchObject({
      outcome: "failed",
      reason: "agent_missing",
      check_agent: "fail",
      check_git: "fail",
    });
  });

  test("a signed-out agent and a missing service manager have their own codes", async () => {
    await runWorkerInit(
      workerDeps({
        checkHost: async () => ({
          ...GOOD_HOST,
          harness: { ...GOOD_HOST.harness, status: "action" },
        }),
      }),
    );
    expect(
      recorded.find((e) => e.properties?.funnel_step === "host_checked")?.properties,
    ).toMatchObject({ outcome: "failed", reason: "agent_not_signed_in", check_agent: "warn" });

    recorded.length = 0;
    await runWorkerInit(
      workerDeps({
        checkHost: async () => ({
          ...GOOD_HOST,
          serviceManager: { available: false, reason: "no systemd" },
        }),
      }),
    );
    expect(
      recorded.find((e) => e.properties?.funnel_step === "host_checked")?.properties,
    ).toMatchObject({ outcome: "passed", reason: "service_manager_unavailable" });
  });

  test("a failed query check is reported before the wizard moves on", async () => {
    let attempts = 0;
    await runWorkerInit(
      workerDeps({
        dryRunQuery: async () => {
          attempts++;
          if (attempts === 1) throw new Error("400 bad query for acme/secret-repo-name");
          return 0;
        },
      }),
    );
    const checks = recorded
      .filter((e) => e.properties?.funnel_step === "query_checked")
      .map((e) => e.properties?.outcome);
    expect(checks).toEqual(["failed", "passed"]);
    expectNothingPersonal();
  });

  test("try mode: the picker choice, credential-free tracker, and first run are recorded", async () => {
    beginSetupFunnel({ fresh: true });
    const answers = ["1"]; // The picker lists "Try it on this repo first" first.
    const result = await runTrackerSetup(
      async () => answers.shift() ?? "",
      () => {},
      async () => {},
      tempDir,
      { writeEnv: async () => join(tempDir, "env"), tryMode: { folder: join(tempDir, "tasks") } },
    );
    expect(result?.trial).toBe(true);

    const run = {
      input: "prompt",
      deps: {
        tryMode: {
          scan: async () => {
            throw new Error("no agent");
          },
          runForeground: async () => 0,
          isAutomated: () => false,
          isTty: () => true,
        },
      },
      cwd: tempDir,
      projectRoot: tempDir,
      log: () => {},
      prompt: async () => "n",
      promptSecret: async () => "",
      guard: <T>(promise: Promise<T>) => promise,
      trackerType: "markdown",
      trackerName: "Markdown files",
      workspaceDir,
      outcome: emptyOutcome(),
      trial: { tasksDir: join(tempDir, "tasks") },
    } as unknown as PromptRun;
    await tryStep(run);

    expect(sequence()).toEqual(["setup_step:tracker_chosen", "setup_step:first_task_started"]);
    expect(recorded[0]!.properties).toMatchObject({
      tracker: "markdown",
      try_mode: true,
      default_choice: true,
    });
    expect(recorded[1]!.properties).toMatchObject({ task_kind: "try", outcome: "started" });
    expectNothingPersonal();
  });

  test("credential checks report only pass or fail for the tracker", async () => {
    beginSetupFunnel({ fresh: true });
    const probes: Array<"fail" | "ok"> = ["fail", "ok"];
    const answers = [
      "github",
      "tok-SECRET-123",
      "acme/secret-repo-name",
      "tok-SECRET-123",
      "n",
      "n",
    ];
    try {
      await runTrackerSetup(
        async () => answers.shift() ?? "",
        () => {},
        async () => {
          if (probes.shift() === "fail") throw new Error("401 for tok-SECRET-123");
        },
        tempDir,
        { writeEnv: async () => join(tempDir, "env"), githubCliToken: () => null },
      );
    } catch {
      // The scripted answers may run out; only the recorded events matter here.
    }
    const creds = recorded.filter((e) => e.properties?.funnel_step === "credentials_checked");
    expect(creds.length).toBeGreaterThan(0);
    expect(creds[0]!.properties).toMatchObject({ outcome: "failed", tracker: "github" });
    expect(JSON.stringify(recorded)).not.toContain("SECRET");
  });

  test("early abort sends the last step reached, once", async () => {
    let prompts = 0;
    await expect(
      runWorkerInit(
        workerDeps({
          prompt: async (question: string) => {
            prompts++;
            if (question.startsWith("Ready-tasks query")) throw promptInterruptedError();
            return "";
          },
        }),
      ),
    ).rejects.toThrow();
    expect(prompts).toBeGreaterThan(0);

    expect(sequence()).toEqual([
      "worker_init_started:init_started",
      "setup_step:host_checked",
      "setup_step:tracker_chosen",
      "setup_abandoned:abandoned",
    ]);
    expect(recorded.at(-1)!.properties).toMatchObject({
      last_step: "tracker_chosen",
      reason: "prompt_interrupted",
    });
    expectNothingPersonal();
  });

  test("closed input and `init` choosing the worker share one setup_id and one abandonment", async () => {
    const result = await runInit({
      cwd: tempDir,
      log: () => {},
      interactive: true,
      prompt: async () => "1",
      runWorkerSetup: async () => {
        await runWorkerInit(
          workerDeps({
            prompt: async () => {
              throw Object.assign(new Error("closed"), { name: "AbortError", code: "ABORT_ERR" });
            },
          }),
        ).catch((error) => {
          throw error;
        });
        return 0;
      },
    });
    expect(result).toBe(1);
    const abandoned = recorded.filter((e) => e.event === "setup_abandoned");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.properties).toMatchObject({ reason: "input_closed" });
    expect(new Set(recorded.map((e) => e.properties?.setup_id)).size).toBe(1);
  });

  test("a declined host check reports the failure with its last step", async () => {
    await runWorkerInit(
      workerDeps({
        checkHost: async () => ({
          ...GOOD_HOST,
          harness: { id: "harness", label: "Agent CLI", status: "fail", detail: "not found" },
        }),
        prompt: async (question: string) => (question.startsWith("Continue setup") ? "n" : ""),
      }),
    );
    expect(sequence()).toEqual([
      "worker_init_started:init_started",
      "setup_step:host_checked",
      "worker_init_failed:declined",
    ]);
    expect(recorded.at(-1)!.properties).toMatchObject({
      reason: "host_check_declined",
      last_step: "host_checked",
    });
  });

  test("telemetry disabled: nothing is sent, even on abort", async () => {
    process.env.DEVINTERN_TELEMETRY_DISABLED = "1";
    await runWorkerInit(workerDeps());
    await expect(
      runWorkerInit(
        workerDeps({
          prompt: async () => {
            throw promptInterruptedError();
          },
        }),
      ),
    ).rejects.toThrow();
    expect(recorded).toEqual([]);
  });

  test("no event is sent outside a setup run", async () => {
    await trackSetupAbandoned("input_closed");
    expect(recorded).toEqual([]);
  });

  test("a try-run subprocess joins the setup through its environment", async () => {
    process.env[SETUP_ID_ENV] = "123e4567-e89b-12d3-a456-426614174000";
    markPullRequestOpened();
    await trackInteractiveTaskRun({
      tracker: "markdown",
      outcome: "succeeded",
      taskCount: 1,
      runMode: "tasks",
    });
    expect(recorded[0]!.properties).toMatchObject({
      setup_id: "123e4567-e89b-12d3-a456-426614174000",
      funnel_step: "first_pr_opened",
      pr_opened: true,
    });

    recorded.length = 0;
    process.env[SETUP_ID_ENV] = "not a uuid; /home/me/secret";
    await trackInteractiveTaskRun({
      tracker: "markdown",
      outcome: "succeeded",
      taskCount: 1,
      runMode: "tasks",
    });
    expect(recorded[0]!.properties?.setup_id).toBeUndefined();
  });
});

describe("funnel property allowlist", () => {
  test("keeps funnel keys and drops anything else", () => {
    expect(
      scrubProps({
        setup_id: "id",
        funnel_step: "host_checked",
        last_step: "tracker_chosen",
        harness: "claude-code",
        duration_ms: 12,
        default_choice: true,
        try_mode: false,
        reused_config: false,
        pr_opened: true,
        task_kind: "try",
        check_service: "ok",
        error_code: "query_rejected",
        pack_id: "docs-drift",
        pack_ids: "docs-drift",
        pack_count: 1,
        repo: "acme/app",
        url: "https://example.com",
        email: "a@b.c",
      } as never),
    ).toEqual({
      setup_id: "id",
      funnel_step: "host_checked",
      last_step: "tracker_chosen",
      harness: "claude-code",
      duration_ms: 12,
      default_choice: true,
      try_mode: false,
      reused_config: false,
      pr_opened: true,
      task_kind: "try",
      check_service: "ok",
      error_code: "query_rejected",
      pack_id: "docs-drift",
      pack_ids: "docs-drift",
      pack_count: 1,
    });
  });
});
