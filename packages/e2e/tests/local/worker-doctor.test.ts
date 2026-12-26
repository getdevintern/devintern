/**
 * `devintern worker doctor`: the side-effect-free readiness check before
 * starting a worker (`packages/code/src/lib/worker/cli.ts`
 * `runWorkerDoctorSubcommand`, checks in
 * `packages/code/src/lib/observability/worker-readiness.ts`).
 *
 * The readiness collectors are unit-tested in `packages/code`; this suite
 * covers the process surface on a real workspace: config loading, the local
 * bare-remote probe (`git ls-remote`), the license probe failing closed with no
 * session, rendered output, and the exit code. Doctor has no `--json` mode.
 */

import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { installSignedOutAgent, parseReport, WorkerInitFixture } from "../../helpers/worker-init";
import type { WorkerAddResult } from "../../helpers/worker";

const builtCli = existsSync(cliPath);
const NEVER_CRON = "0 0 1 1 *";

function expectFails(result: WorkerAddResult, line: string, hint: string): void {
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain(line);
  expect(result.stdout).toContain(`💡 ${hint}`);
  expect(result.stdout).toContain(
    "❌ Not ready — the worker would sit idle or fail. Fix the checks above.",
  );
}

test.skipIf(!builtCli)(
  "worker doctor passes a valid local workspace and names the failing check otherwise",
  async () => {
    let proxy: RecordingProxy | undefined;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-doctor-",
      automations: [{ id: "e2e-doctor", cron: NEVER_CRON, prompt: "noop", repo: "fixture" }],
    });
    // A random, credential-shaped value in the workspace .env: doctor reads the
    // file but must never echo a credential value.
    const fakeToken = `ghp_e2eDoctor${crypto.randomUUID().replaceAll("-", "")}`;
    let blocker: ReturnType<typeof Bun.serve> | undefined;
    try {
      proxy = await startRecordingProxy();
      Object.assign(worker.env, proxyEnvironment(proxy.url));
      await worker.prepare();
      const configPath = join(worker.workspaceDir, "workspace.toml");
      writeFileSync(join(worker.workspaceDir, ".env"), `GITHUB_TOKEN=${fakeToken}\n`, {
        mode: 0o600,
      });
      const doctor = async (args: string[] = [], env?: Record<string, string>) => {
        const result = await worker.runCli(["worker", "doctor", ...args], { env });
        for (const output of [result.stdout, result.stderr]) {
          expect(output).not.toContain(fakeToken);
          expect(output).not.toContain(encodeURIComponent(fakeToken));
        }
        return result;
      };

      // (a) Valid workspace: local bare remote, deterministic agent, licensing
      // skipped the way every offline suite does (DEVINTERN_SKIP_LICENSE_CHECK=1).
      const ready = await doctor();
      expect(ready.exitCode).toBe(0);
      expect(ready.stdout).toContain("🩺 devintern worker readiness:");
      for (const line of [
        `✅ Workspace config — 1 repo, 0 teams, 1 automation (${configPath})`,
        "✅ Work sources — 0 tracker queries, 1 automation, 0 error monitors, 1 repo",
        `✅ Repository access — [[repos]] "fixture" (${worker.remote}): remote reachable`,
        "✅ Automation entitlement — skipped (DEVINTERN_SKIP_LICENSE_CHECK=1; non-release build, no license was checked)",
        "✅ Agent harness — claude-code",
        "✅ Agent sandbox — none (agents run unsandboxed)",
        "✅ Dashboard port — dashboard disabled",
        "✅ Everything looks good — start the worker with `devintern worker`.",
      ]) {
        expect(ready.stdout).toContain(line);
      }
      expect(ready.stdout).not.toContain("❌");
      // "What this worker will do" sits between the checks and the verdict.
      const planAt = ready.stdout.indexOf("📋 What this worker will do:");
      expect(planAt).toBeGreaterThan(ready.stdout.indexOf("✅ Dashboard port"));
      expect(planAt).toBeLessThan(ready.stdout.indexOf("✅ Everything looks good"));
      for (const line of [
        "   Tracker: no tracker query",
        "   Also: 1 automation enabled (0 with open_pr = true), no Sentry monitors, ad-hoc tasks from `devintern worker add`",
        '   Repo "fixture" (unrecognized host):',
        "     – no PRs: unrecognized code host",
        "   Agent: claude-code",
        "     no quiet hours; no daily cap; usage limits are detected and waited out",
      ]) {
        expect(ready.stdout).toContain(line);
      }
      // Doctor changes nothing: no state database, no lock, no worker.
      expect(existsSync(worker.dbPath)).toBe(false);
      expect(existsSync(worker.lockFile)).toBe(false);

      // --offline skips the repository and license probes as warnings.
      const offline = await doctor(["--offline"]);
      expect(offline.exitCode).toBe(0);
      expect(offline.stdout).toContain("🩺 devintern worker readiness (offline):");
      expect(offline.stdout).toContain(
        `⚠️  Repository access — [[repos]] "fixture" (${worker.remote}): skipped (--offline)`,
      );
      expect(offline.stdout).toContain("⚠️  Automation entitlement — skipped (--offline)");
      expect(offline.stdout).toContain(
        "✅ Ready to run (with the warnings above) — start it with `devintern worker`.",
      );

      // Licensing on, no LICENSE_KEY and no session in the isolated HOME:
      // nothing is broken, signing in is the one step left. It is reported as
      // an action (exit 2), without contacting any service.
      const started = performance.now();
      const unlicensed = await doctor([], { DEVINTERN_SKIP_LICENSE_CHECK: "0" });
      const elapsedMs = performance.now() - started;
      expect(unlicensed.exitCode).toBe(2);
      expect(unlicensed.stdout).toContain(
        "👉 Automation entitlement — Not started: sign in to begin your 14-day free Worker Pilot, no card required",
      );
      expect(unlicensed.stdout).toMatch(
        /💡 Sign in to start your free 14-day Worker Pilot: `devintern worker login( --workspace \S+)?` \(no card required\)\./,
      );
      // Text output is for a person: the interactive sign-in, without agent flags.
      expect(unlicensed.stdout).not.toContain("worker login github");
      expect(unlicensed.stdout).not.toContain("--no-wait");
      expect(unlicensed.stdout).not.toContain("--json");
      expect(unlicensed.stdout).toContain(
        "👉 Setup is fine; one step left before the worker can start.",
      );
      expect(unlicensed.stdout).not.toContain("❌");
      expect(unlicensed.stdout).toContain(
        `✅ Repository access — [[repos]] "fixture" (${worker.remote}): remote reachable`,
      );
      expect(elapsedMs).toBeLessThan(15_000);

      // --json: one document on stdout with the same verdict and exit codes.
      const json = await doctor(["--json"], { DEVINTERN_SKIP_LICENSE_CHECK: "0" });
      expect(json.exitCode).toBe(2);
      const document = JSON.parse(json.stdout);
      expect(document).toMatchObject({
        schema: "devintern.worker-doctor",
        version: 1,
        result: "action_required",
        offline: false,
      });
      expect(document.checks).toContainEqual(
        expect.objectContaining({ name: "entitlement", status: "action" }),
      );
      expect(document.checks).toContainEqual(
        expect.objectContaining({ name: "repo", status: "pass" }),
      );
      expect(document.nextSteps).toEqual([
        expect.objectContaining({
          id: "sign-in",
          command: expect.stringMatching(
            /^devintern worker login( --workspace \S+)? github --no-wait --json$/,
          ),
        }),
      ]);
      const readyJson = await doctor(["--json"]);
      expect(readyJson.exitCode).toBe(0);
      const readyDocument = JSON.parse(readyJson.stdout);
      expect(readyDocument).toMatchObject({ result: "success" });
      expect(readyDocument.plan).toMatchObject({
        work: { trackerSources: [], automations: { total: 1, enabled: 1, openPr: 0 } },
        repos: [{ name: "fixture", host: "other", openPrs: { enabled: false } }],
        agent: { harnessChain: ["claude-code"] },
        limits: { maxConcurrency: 1, quietHours: null, usageLimits: "detected-and-waited-out" },
      });

      // No systemd user bus (a container): the foreground step replaces `service`.
      const noBus = await doctor(["--json"], {
        XDG_RUNTIME_DIR: "/nonexistent-devintern-e2e",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-devintern-e2e/bus",
      });
      expect(noBus.exitCode).toBe(0);
      const noBusDocument = JSON.parse(noBus.stdout);
      expect(noBusDocument.setup).toBe("ready");
      expect(noBusDocument.summary).not.toContain("background service)");
      expect(noBusDocument.nextSteps.map((step: { id: string }) => step.id)).toEqual([
        "run-foreground",
        "try-first-task",
      ]);
      expect(noBusDocument.nextSteps[0]).toMatchObject({ command: "devintern worker" });
      expect(noBusDocument.nextSteps[0].message).toContain("not available on this host");
      const noBusText = await doctor([], {
        XDG_RUNTIME_DIR: "/nonexistent-devintern-e2e",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-devintern-e2e/bus",
      });
      expect(noBusText.stdout).toContain("run the worker in the foreground");

      // A busy dashboard port is a warning only.
      blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
      const original = readFileSync(configPath, "utf8");
      writeFileSync(
        configPath,
        original.replace("dashboard = false", `dashboard = true\ndashboard_port = ${blocker.port}`),
      );
      const busy = await doctor();
      expect(busy.exitCode).toBe(0);
      expect(busy.stdout).toContain(
        `⚠️  Dashboard port — 127.0.0.1:${blocker.port} is already in use (another worker or dashboard running?)`,
      );
      writeFileSync(configPath, original);

      // A github.com repo with no GITHUB_TOKEN: the plan says PRs and every
      // follow-up are off, and why. --offline keeps the repo probe local.
      writeFileSync(
        configPath,
        original.replace(
          `remote = "${worker.remote}"`,
          'remote = "https://github.com/acme/fixture.git"',
        ),
      );
      writeFileSync(join(worker.workspaceDir, ".env"), "", { mode: 0o600 });
      const noToken = await doctor(["--offline"], { GITHUB_TOKEN: "" });
      for (const line of [
        '   Repo "fixture" (GitHub acme/fixture):',
        "     – no PRs: no GITHUB_TOKEN or GitHub App credentials",
        "     – no review, @mention, CI, conflict or auto-merge handling: no GITHUB_TOKEN",
      ]) {
        expect(noToken.stdout).toContain(line);
      }
      // A GitHub repository with no PR credential is an action, not ready:
      // branches push, but pull requests cannot be opened.
      const noTokenJson = await doctor(["--offline", "--json"], { GITHUB_TOKEN: "" });
      expect(noTokenJson.exitCode).toBe(2);
      const noTokenDocument = JSON.parse(noTokenJson.stdout) as {
        result: string;
        setup: string;
        checks: Array<{ name: string; status: string; message: string }>;
        nextSteps: Array<{ id: string; command: string }>;
      };
      expect(noTokenDocument.result).toBe("action_required");
      expect(noTokenDocument.setup).toBe("action_required");
      expect(noTokenDocument.checks).toContainEqual(
        expect.objectContaining({
          name: "repo",
          status: "action",
          message: expect.stringContaining("branches push, pull requests cannot be opened"),
        }),
      );
      const fixCredentials = noTokenDocument.nextSteps.find(
        (step) => step.id === "fix-credentials",
      );
      expect(fixCredentials?.command).toContain("--env-file");
      writeFileSync(configPath, original);
      writeFileSync(join(worker.workspaceDir, ".env"), `GITHUB_TOKEN=${fakeToken}\n`, {
        mode: 0o600,
      });

      // Automations-only mode with GITHUB_TOKEN set: the plan shows the mode
      // and every handler it turns off, and the token turns nothing back on.
      writeFileSync(
        configPath,
        original
          .replace("[workspace]\n", '[workspace]\nmode = "automations_only"\n')
          .replace(`remote = "${worker.remote}"`, 'remote = "https://github.com/acme/fixture.git"'),
      );
      const automationsOnly = await doctor(["--offline"]);
      for (const line of [
        '   Mode: automations-only ([workspace].mode = "automations_only")',
        "   Runs: 1 automation enabled (0 with open_pr = true), ad-hoc tasks from `devintern worker add`",
        "     – tracker polling: off (automations-only mode)",
        "     – relay events: off (automations-only mode)",
        "     – PR review feedback: off (automations-only mode)",
        "     – @mentions: off (automations-only mode)",
        "     – CI fixes: off (automations-only mode)",
        "     – conflict resolution: off (automations-only mode)",
        "     – base sync: off (automations-only mode)",
        "     – auto-merge: off (automations-only mode)",
        '   Repo "fixture" (GitHub acme/fixture; GITHUB_TOKEN set): no PRs (automations-only mode)',
        "✅ Relay — off (automations-only mode)",
      ]) {
        expect(automationsOnly.stdout).toContain(line);
      }
      expect(automationsOnly.stdout).not.toContain("--create-pr");
      const automationsOnlyJson = JSON.parse((await doctor(["--offline", "--json"])).stdout);
      expect(automationsOnlyJson.plan).toMatchObject({
        mode: "automations_only",
        repos: [{ name: "fixture", openPrs: { enabled: false, reason: "automations-only mode" } }],
      });
      writeFileSync(configPath, original);

      // (b) Missing workspace.toml, by --workspace path and by the default location.
      const missingPath = join(worker.root, "missing", "workspace.toml");
      expectFails(
        await doctor(["--workspace", missingPath]),
        `❌ Workspace config — no workspace.toml at ${missingPath}`,
        "Pass --workspace the path of an existing, readable workspace.toml",
      );
      const emptyHome = join(worker.root, "empty-workspace");
      mkdirSync(emptyHome);
      expectFails(
        await doctor([], { DEVINTERN_WORKSPACE_DIR: emptyHome }),
        `❌ Workspace config — no workspace.toml at ${join(emptyHome, "workspace.toml")}`,
        "Run `devintern worker init` (or `devintern worker scaffold`) to create the workspace",
      );

      // (c) A repo whose remote path does not exist.
      const goneRemote = join(worker.root, "gone.git");
      writeFileSync(
        configPath,
        original.replace(`remote = "${worker.remote}"`, `remote = "${goneRemote}"`),
      );
      const noRemote = await doctor();
      expectFails(
        noRemote,
        `❌ Repository access — [[repos]] "fixture" (${goneRemote}): git ls-remote exited 128`,
        'Check the remote URL for "fixture" and that GITHUB_TOKEN (or your git credentials) can read it',
      );
      // The detail names git's real cause, not its trailing access-rights advice.
      expect(noRemote.stdout).toContain(
        `git ls-remote exited 128: fatal: '${goneRemote}' does not appear to be a git repository`,
      );
      expect(noRemote.stdout).not.toContain("and the repository exists.");

      // An unparseable workspace.toml names the problem.
      writeFileSync(configPath, "[workspace\n");
      const broken = await doctor();
      expect(broken.exitCode).toBe(1);
      expect(broken.stdout).toMatch(/❌ Workspace config — /);
      expect(broken.stdout).toContain(
        `💡 Edit ${configPath} to fix this entry, then rerun \`devintern worker doctor\``,
      );

      expect(existsSync(worker.dbPath)).toBe(false);
      expect(proxy.requests()).toEqual([]);
    } finally {
      try {
        await blocker?.stop(true);
        await worker.dispose();
      } finally {
        await proxy?.close();
      }
    }
  },
  120_000,
);

test.skipIf(!builtCli)(
  "worker doctor --json offers try-first-task on a ready workspace, and its command enqueues the task headless",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-doctor-first-task-" });
    try {
      await worker.prepare();
      const doctor = await worker.runCli(["worker", "doctor", "--json"]);
      expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(0);
      const document = JSON.parse(doctor.stdout) as {
        setup: string;
        summary: string;
        nextSteps: Array<{ id: string; command: string }>;
      };
      expect(document.setup).toBe("ready");
      // The fixture has no tracker query, so setting one leads. The next step depends
      // on the host: `service` with a systemd user bus, `run-foreground` without one
      // (containers, sandboxes).
      const ids = document.nextSteps.map((step) => step.id);
      expect(ids).toHaveLength(3);
      expect(ids[0]).toBe("fix-query");
      expect(["service", "run-foreground"]).toContain(ids[1]);
      expect(ids[2]).toBe("try-first-task");
      expect(document.summary).toContain("The ready-tasks query is missing");
      const command = document.nextSteps.find((step) => step.id === "try-first-task")!.command;
      expect(command).toContain("devintern worker add --title ");

      // Run the command as written: `devintern` is a shim for the built CLI.
      const shimDir = join(worker.root, "shim");
      mkdirSync(shimDir);
      const shim = join(shimDir, "devintern");
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${cliPath}" "$@"\n`);
      chmodSync(shim, 0o755);
      const child = Bun.spawn(["sh", "-c", command], {
        cwd: worker.workspaceDir,
        env: { ...worker.env, PATH: `${shimDir}:${process.env.PATH ?? ""}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, stdout + stderr).toBe(0);
      expect(worker.injectedRows()).toHaveLength(1);
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);

test.skipIf(!builtCli)(
  "worker doctor offers try-first-task only while no markdown task matches the query",
  async () => {
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-doctor-waiting-task-",
      // A bare key right after the fixture's `[defaults]` lines joins that table.
      workspaceTomlExtra: 'task_query = "status=todo"',
    });
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "tasks");
      mkdirSync(tasksDir);
      writeFileSync(join(worker.workspaceDir, ".env"), `MARKDOWN_TASKS_DIR=${tasksDir}\n`, {
        mode: 0o600,
      });
      const doctor = async () => {
        const json = await worker.runCli(["worker", "doctor", "--json"]);
        expect(json.exitCode, json.stdout + json.stderr).toBe(0);
        const document = JSON.parse(json.stdout) as { nextSteps: Array<{ id: string }> };
        const text = await worker.runCli(["worker", "doctor"]);
        return { ids: document.nextSteps.map((step) => step.id), text: text.stdout };
      };

      const empty = await doctor();
      expect(empty.ids).toContain("try-first-task");
      expect(empty.text).toContain("Optional first task: ");

      writeFileSync(join(tasksDir, "waiting.md"), "---\nstatus: todo\n---\n\n# Waiting task\n");
      const waiting = await doctor();
      expect(waiting.ids).not.toContain("try-first-task");
      expect(waiting.text).toContain(
        "1 task matches your query; the worker starts on it once it runs.",
      );
      expect(waiting.text).not.toContain("Optional first task");
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);

test.skipIf(!builtCli)(
  "worker doctor reports a signed-out agent as a step, and service install refuses with exit 2",
  async () => {
    const fixture = new WorkerInitFixture();
    try {
      await fixture.seedRepository();
      const init = await fixture.init(["--json"]);
      expect(init.exitCode, init.stderr).toBe(0);
      const agent = installSignedOutAgent(fixture);

      for (const args of [[], ["--offline"]]) {
        const result = await fixture.run(["worker", "doctor", "--json", ...args]);
        expect(result.exitCode, result.stdout + result.stderr).toBe(2);
        const report = parseReport(result.stdout);
        expect(report).toMatchObject({ result: "action_required", setup: "action_required" });
        expect(report.checks.find((check) => check.name === "harness")?.status).toBe("action");
        expect(report.nextSteps.map((step) => step.id)).toContain("sign-in-agent");
        expect(report.nextSteps.map((step) => step.id)).not.toContain("service");
      }

      const text = await fixture.run(["worker", "doctor"]);
      expect(text.stdout).toContain("Agent harness — claude-code: installed but not signed in");
      expect(text.stdout).toContain("run `claude`, then `/login`");
      expect(text.stdout).toContain("Setup is fine; one step left");

      // Service install follows the same verdict (only where a service manager exists).
      const install = await fixture.run(["worker", "service", "install", "--json"]);
      const service = JSON.parse(install.stdout) as { result: string };
      if (service.result !== "unavailable") {
        expect(install.exitCode, install.stdout).toBe(2);
        expect(service.result).toBe("action_required");
      }

      agent.signIn();
      const signedIn = await fixture.run(["worker", "doctor", "--json"]);
      expect(signedIn.exitCode, signedIn.stdout).toBe(0);
      expect(parseReport(signedIn.stdout)).toMatchObject({ setup: "ready" });
    } finally {
      fixture.release();
    }
  },
  180_000,
);
