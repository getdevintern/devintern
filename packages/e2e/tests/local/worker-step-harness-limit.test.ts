/**
 * A usage limit hit only by a pipeline step's own harness, fully offline.
 *
 * The workspace pipeline's `verify` step names `harness: "codex"`, whose stub
 * always reports a usage limit, while tasks run on the deterministic
 * claude-code agent. The worker must finish the pass on the run's own agent,
 * remember codex's limit without leaving claude-code, and not start codex for
 * the next task.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createLimitStub, invocationCount } from "../../helpers/harness-stubs";
import { writePipelineFile } from "../../helpers/pipeline-file";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

cliTest(
  "a verify harness's usage limit is recorded once and the next task does not start it",
  async () => {
    const worker = new WorkerFixture({
      repoTomlExtra: { fixture: 'pipeline_file = "pipelines/step-harness.json"' },
    });
    try {
      await worker.prepare();
      writePipelineFile(join(worker.workspaceDir, "pipelines"), "step-harness.json", {
        steps: [
          { use: "implement" },
          { use: "commit" },
          { use: "verify", prompt: "E2EVERIFYVERDICT: approve the change.", harness: "codex" },
          { use: "finalize" },
        ],
      });
      const codexInvocations = join(worker.root, "codex-invocations.txt");
      worker.env.CODEX_CLI_PATH = createLimitStub(worker.root, "codex.sh", codexInvocations);

      const addTask = (title: string) =>
        worker.addTask({ title, body: "Change the greeting to Hello, world! and run bun test." });
      const modes = () => worker.agentInvocations().map((entry) => entry.mode);
      const detail = () =>
        [
          `codex invocations: ${invocationCount(codexInvocations)}`,
          `agent: ${JSON.stringify(modes())}`,
          `rate limits: ${JSON.stringify(worker.rateLimits())}`,
          `active harness: ${worker.activeHarness() ?? "unset"}`,
          worker.tail(),
        ].join("\n");
      const settle = async (id: number, key: string) => {
        const { task, runs } = await worker.waitForSettled(id, 60_000);
        expect(task.status, detail()).toBe("done");
        expect(
          runs.map(({ status, harness }) => ({ status, harness })),
          detail(),
        ).toEqual([{ status: "succeeded", harness: "claude-code" }]);
        expect(await worker.branchFile(`feature/${key}`, "src/greeting.ts")).toBe(
          'export const greeting = "Hello, world!";',
        );
      };

      const first = await addTask("First task with a limited verifier");
      worker.start();
      await worker.waitForReady();
      await settle(first.id, first.task_key);
      // Codex was tried once, then the run's own agent gave the verdict.
      expect(invocationCount(codexInvocations), detail()).toBe(1);
      expect(modes(), detail()).toEqual(["implement", "verify"]);
      const limit = await worker.waitFor("a persisted codex usage-limit window", () =>
        (worker.rateLimits().codex ?? 0) > Date.now() ? worker.rateLimits().codex : undefined,
      );
      expect(Object.keys(worker.rateLimits()), detail()).toEqual(["codex"]);
      const status = await worker.runCli(["worker", "status", "--json"]);
      expect(status.exitCode, detail()).toBe(0);
      const { usage } = JSON.parse(status.stdout) as {
        usage: { harnesses: Array<{ name: string; limited: boolean }> };
      };
      expect(
        usage.harnesses.map(({ name, limited }) => [name, limited]),
        detail(),
      ).toEqual([
        ["claude-code", false],
        ["codex", true],
      ]);

      const second = await addTask("Second task with a known limit");
      await settle(second.id, second.task_key);
      expect(invocationCount(codexInvocations), detail()).toBe(1);
      expect(modes(), detail()).toEqual(["implement", "verify", "implement", "verify"]);
      expect(worker.logs, detail()).toContain("is usage-limited. Running this pass on");
      expect(worker.rateLimits(), detail()).toEqual({ codex: limit });
      // The key is only written by a switch, and the worker never made one.
      expect(worker.activeHarness() ?? "claude-code", detail()).toBe("claude-code");
      expect(worker.running, detail()).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
