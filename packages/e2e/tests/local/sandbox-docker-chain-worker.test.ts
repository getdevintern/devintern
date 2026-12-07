/**
 * An explicit `docker` provider in a worker `AGENT_HARNESS` failover chain.
 *
 * Twin of `sandbox-harness-chain-worker.test.ts` for `AGENT_SANDBOX=docker`
 * with chain `claude-code,goose`. Docker (`sbx`) wraps only claude-code, codex,
 * cursor, gemini, and opencode, so goose is a fallback it cannot wrap. A stub
 * `sbx` answers detection, accepts create/rm, and makes every `sbx exec` print
 * a usage limit (standing in for the in-guest claude). The recording goose
 * stub must never spawn, and the task must not complete. No real sandbox
 * binary, agent, account, or network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { configureFailover, invocationCount, stubDiagnostics } from "../../helpers/harness-stubs";
import { createSandboxHome, outsideTempSkipReason, stubExecutable } from "../../helpers/sandbox";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliMissing = !existsSync(cliPath);
// Docker refuses worktrees under the OS temp dir.
const noOutsideBase = outsideTempSkipReason();
if (noOutsideBase && !cliMissing) {
  console.warn(`Skipping the docker chain worker test: ${noOutsideBase}`);
}

test.skipIf(cliMissing || noOutsideBase !== undefined)(
  `an explicit docker provider skips a goose fallback it cannot wrap in a worker chain${
    noOutsideBase ? ` [skipped: ${noOutsideBase}]` : ""
  }`,
  async () => {
    // Keep the root outside the OS temp dir (see the skip condition above).
    const root = createSandboxHome("devintern-e2e-docker-chain-");
    const temp = join(root, "tmp", "T");
    mkdirSync(temp, { recursive: true });
    const worker = new WorkerFixture({ root, env: { AGENT_SANDBOX: "docker", TMPDIR: temp } });
    try {
      await worker.prepare();
      const stubBin = join(worker.root, "sbx-stub");
      mkdirSync(stubBin, { recursive: true });
      const sbxLog = join(worker.root, "sbx-calls.txt");
      stubExecutable(
        stubBin,
        "sbx",
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> "${sbxLog}"`,
          'if [ "${1:-}" = "exec" ]; then',
          '  case " $* " in *" --version "*) echo "1.0.0"; exit 0 ;; esac',
          "cat >&2 <<'E2E_USAGE_LIMIT'",
          "Claude usage limit reached",
          "resets in 1 hour",
          "E2E_USAGE_LIMIT",
          "  exit 1",
          "fi",
          'echo "stub"',
          "exit 0",
          "",
        ].join("\n"),
      );
      worker.env.PATH = [stubBin, worker.env.PATH].join(delimiter);
      const stubs = configureFailover(worker, { fallbackHarness: "goose" });
      expect(worker.env.AGENT_HARNESS).toBe("claude-code,goose");
      const task = await worker.addTask({
        title: "Docker skips an unwrappable fallback",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      const sbxCalls = () =>
        existsSync(sbxLog) ? readFileSync(sbxLog, "utf8").split("\n").filter(Boolean) : [];
      const diagnostics = stubDiagnostics(worker, stubs, () => [
        `injected row: ${JSON.stringify(worker.injectedTask(task.id))}`,
        `runs: ${JSON.stringify(worker.runRecords(task.task_key))}`,
        `sbx calls: ${JSON.stringify(sbxCalls())}`,
      ]);

      await worker.waitFor(
        "the primary's usage-limit window to be persisted",
        () => ((worker.rateLimits()["claude-code"] ?? 0) > Date.now() ? true : undefined),
        45_000,
      );
      const row = await worker.waitFor(`injected task #${task.id} to be requeued`, () => {
        const current = worker.injectedTask(task.id);
        return current?.status === "pending" && worker.runRecords(task.task_key).length > 0
          ? current
          : undefined;
      });
      expect(row.status, diagnostics()).toBe("pending");
      const runs = worker.runRecords(task.task_key);
      expect(
        runs.map((run) => run.status),
        diagnostics(),
      ).toEqual(["deferred"]);
      expect(runs[0]?.outcome_reason ?? "", diagnostics()).toContain("usage limit");
      expect(worker.rateLimits().goose, diagnostics()).toBeUndefined();

      // The primary ran through sbx exec; the unwrappable fallback never spawned.
      expect(
        sbxCalls().some((call) => call.startsWith("exec ")),
        diagnostics(),
      ).toBe(true);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(0);
      expect(worker.agentInvocations(), diagnostics()).toEqual([]);
      expect(worker.activeHarness(), diagnostics()).not.toBe("goose");
      expect(await worker.remoteBranches(), diagnostics()).toEqual([worker.baseBranch]);
      expect(worker.running, diagnostics()).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);
