/**
 * Per-repository `AGENT_HARNESS` pin over the worker's harness chain.
 *
 * Drives the real built `devintern worker` daemon on a two-repo workspace. The
 * worker chain is `claude-code` with a workspace `AGENT_MODEL`; `repo-b` pins a
 * different chain in `[repos.env]`. Every harness is a local stub, so no agent
 * CLI, account, model call, or network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { recordedArgv } from "../../helpers/argv-recorder";
import { invocationCount } from "../../helpers/harness-stubs";
import {
  argvLines,
  installLimiter,
  installRecorder,
  modelOf,
  repoHarnessWorker,
  reposEnvToml,
  REPO_HARNESS_BODY,
  useWorkerChain,
} from "../../helpers/repo-harness";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

cliTest(
  "a repo's [repos.env] AGENT_HARNESS replaces the worker chain, with its own model",
  async () => {
    const worker = repoHarnessWorker({ AGENT_HARNESS: "codex", AGENT_MODEL: "repo-b-model" });
    try {
      await worker.prepare();
      useWorkerChain(worker, "claude-code");
      worker.env.AGENT_MODEL = "worker-model";
      const claude = installRecorder(worker, "claude-code");
      const codex = installRecorder(worker, "codex");

      const a = await worker.addTask({
        title: "Alpha task",
        body: REPO_HARNESS_BODY,
        repo: "repo-a",
      });
      const b = await worker.addTask({
        title: "Beta task",
        body: REPO_HARNESS_BODY,
        repo: "repo-b",
      });
      worker.start();
      await worker.waitForReady();
      const settledA = await worker.waitForSettled(a.id);
      const settledB = await worker.waitForSettled(b.id);
      const diagnostics = () =>
        [
          `claude argv: ${JSON.stringify(recordedArgv(claude))}`,
          `codex argv: ${JSON.stringify(recordedArgv(codex))}`,
          worker.tail(),
        ].join("\n");

      expect(settledA.task.status, diagnostics()).toBe("done");
      expect(settledB.task.status, diagnostics()).toBe("done");

      // Repo A ran the worker harness with the workspace model, once.
      const claudeRuns = recordedArgv(claude);
      expect(claudeRuns, diagnostics()).toHaveLength(1);
      expect(modelOf(claudeRuns[0]!), diagnostics()).toBe("worker-model");
      expect(argvLines(claude)[0], diagnostics()).toContain("Alpha task");

      // Repo B ran only its pinned harness, with its own model.
      const codexRuns = recordedArgv(codex);
      expect(codexRuns, diagnostics()).toHaveLength(1);
      expect(modelOf(codexRuns[0]!), diagnostics()).toBe("repo-b-model");
      expect(argvLines(codex)[0], diagnostics()).toContain("Beta task");
      expect(argvLines(codex)[0], diagnostics()).not.toContain("worker-model");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a limited pinned chain fails over within itself, waits, and never uses the worker chain",
  async () => {
    const worker = repoHarnessWorker({ AGENT_HARNESS: "codex,antigravity" });
    try {
      await worker.prepare();
      useWorkerChain(worker, "claude-code");
      const claude = installRecorder(worker, "claude-code");
      const codex = installLimiter(worker, "codex");
      const antigravity = installLimiter(worker, "antigravity");

      const a = await worker.addTask({
        title: "Alpha task",
        body: REPO_HARNESS_BODY,
        repo: "repo-a",
      });
      const b = await worker.addTask({
        title: "Beta task",
        body: REPO_HARNESS_BODY,
        repo: "repo-b",
      });
      worker.start();
      await worker.waitForReady();
      const diagnostics = () =>
        [
          `claude argv: ${JSON.stringify(recordedArgv(claude))}`,
          `codex invocations: ${invocationCount(codex)}`,
          `antigravity invocations: ${invocationCount(antigravity)}`,
          `B row: ${JSON.stringify(worker.injectedTask(b.id))}`,
          `B runs: ${JSON.stringify(worker.runRecords(b.task_key))}`,
          `rate limits: ${JSON.stringify(worker.rateLimits())}`,
          worker.tail(),
        ].join("\n");

      // Repo A is unaffected by B's limits.
      const settledA = await worker.waitForSettled(a.id);
      expect(settledA.task.status, diagnostics()).toBe("done");

      // B fails over inside its own chain, then is requeued (not failed).
      const row = await worker.waitFor(
        `repo-b task #${b.id} to be requeued`,
        () => {
          const current = worker.injectedTask(b.id);
          return current?.status === "pending" &&
            invocationCount(codex) >= 1 &&
            invocationCount(antigravity) >= 1
            ? current
            : undefined;
        },
        60_000,
      );
      expect(row.status, diagnostics()).toBe("pending");
      expect(
        worker.runRecords(b.task_key).map((run) => run.status),
        diagnostics(),
      ).toEqual(["deferred", "deferred"]);
      expect(invocationCount(codex), diagnostics()).toBe(1);
      expect(invocationCount(antigravity), diagnostics()).toBe(1);

      // The worker chain only ever ran repo A's task.
      const claudeRuns = argvLines(claude);
      expect(claudeRuns, diagnostics()).toHaveLength(1);
      expect(claudeRuns[0], diagnostics()).toContain("Alpha task");
      expect(claudeRuns[0], diagnostics()).not.toContain("Beta task");
      expect(worker.logs).not.toContain("failing over to claude-code");
      expect(worker.running, diagnostics()).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "worker doctor flags a pinned unknown or missing harness and lists a healthy pinned repo",
  async () => {
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-repo-harness-doctor-",
      repos: ["repo-a", "repo-b", "repo-c"],
      repoTomlExtra: {
        "repo-a": reposEnvToml({ AGENT_HARNESS: "codex" }),
        "repo-b": reposEnvToml({ AGENT_HARNESS: "nonesuch" }),
        "repo-c": reposEnvToml({ AGENT_HARNESS: "opencode" }),
      },
    });
    try {
      await worker.prepare();
      installRecorder(worker, "claude-code");
      installRecorder(worker, "codex");
      delete worker.env.AGENT_CLI_PATH;
      worker.env.AGENT_HARNESS = "claude-code";
      // Keep ambient agent CLIs out: only the Bun directory and system bins.
      worker.env.PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
      delete worker.env.OPENCODE_CLI_PATH;

      const result = await worker.runCli(["worker", "doctor", "--offline"]);
      const tomlPath = join(worker.workspaceDir, "workspace.toml");
      const diagnostics = `${result.stdout}\n${result.stderr}`;

      const where = `[repos.env] of "repo-b" in ${tomlPath}`;

      expect(result.exitCode, diagnostics).toBe(1);
      expect(result.stdout, diagnostics).toContain(
        `Unknown agent harness "nonesuch" in AGENT_HARNESS (set in ${where})`,
      );
      expect(result.stdout, diagnostics).toContain(`💡 Fix AGENT_HARNESS in ${where}`);
      expect(result.stdout, diagnostics).toContain('Harness "opencode" is not installed');
      expect(result.stdout, diagnostics).toContain(
        'repo "repo-a" runs codex (worker default: claude-code)',
      );

      // With the typo fixed, the missing CLI is the failure and its hint
      // names where the pin was set.
      writeFileSync(tomlPath, readFileSync(tomlPath, "utf8").replace("nonesuch", "codex"));
      const second = await worker.runCli(["worker", "doctor", "--offline"]);
      const secondOut = `${second.stdout}\n${second.stderr}`;
      expect(second.exitCode, secondOut).toBe(1);
      expect(second.stdout, secondOut).not.toContain("Unknown agent harness");
      expect(second.stdout, secondOut).toContain('Harness "opencode" is not installed');
      expect(second.stdout, secondOut).toContain(
        `💡 Install the agent CLI, or change AGENT_HARNESS in [repos.env] of "repo-c" in ${tomlPath}`,
      );
      expect(second.stdout, secondOut).toContain(
        'repo "repo-b" runs codex (worker default: claude-code)',
      );
      expect(existsSync(worker.dbPath)).toBe(false);
    } finally {
      await worker.dispose();
    }
  },
  60_000,
);
