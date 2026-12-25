/**
 * `[[model_routing.rules]]` in a real `devintern worker` run of the built CLI.
 *
 * The fixture agent answers the feasibility check with size "small" and trait
 * "ux". Claude Code is a stub that records its argv, reports a usage limit on
 * its first implementation, and otherwise delegates to the fixture agent.
 */

import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  configureFailover,
  recordedSpawnArgv,
  settleInjectedTask,
  stubDiagnostics,
} from "../../helpers/harness-stubs";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_BODY = "Change the greeting to Hello, world! and run bun test.";
const RULES = `usage_limit_resume = "wait"

[[model_routing.rules]]
id = "too-large"
size = ["large"]
model = "never"

[[model_routing.rules]]
id = "e2e-trial"
size = ["small"]
split = { opus = 50, sonnet = 50 }
`;

interface RoutedRun {
  rule: string;
  model: string;
  harness: string;
  split: boolean;
  weights: Record<string, number>;
}

/** Records argv; the first spawn that is not a feasibility check hits a limit. */
function writeStub(dir: string, argvLog: string, agentPath: string): string {
  const path = join(dir, "claude-code-model-routing.sh");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      'case "$*" in *isImplementable*) ;; *)',
      `  printf '%s\\n' '--- spawn' "$@" >> "${argvLog}"`,
      `  if [ ! -e "${argvLog}.limited" ]; then`,
      `    : > "${argvLog}.limited"`,
      `    echo "You've hit your usage limit. Resets in 1 hour."`,
      "    exit 1",
      "  fi",
      "esac",
      `exec "${process.execPath}" "${agentPath}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o700);
  return path;
}

cliTest(
  "a split rule chooses the implementation model, a resume keeps it, and an explicit model wins",
  async () => {
    const worker = new WorkerFixture({
      workerTaskArgs: "--create-pr --skip-comments",
      workspaceTomlExtra: RULES,
    });
    try {
      await worker.prepare();
      let argvLog = "";
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, agentPath }) => {
          argvLog = join(dir, "claude-code-argv.txt");
          return writeStub(dir, argvLog, agentPath);
        },
      });
      const diagnostics = stubDiagnostics(worker, stubs, () => [
        `argv: ${JSON.stringify(recordedSpawnArgv(argvLog))}`,
      ]);
      const models = () =>
        recordedSpawnArgv(argvLog).map((argv) => argv[argv.indexOf("--model") + 1]);
      const show = async (id: number) => {
        const json = await worker.runCli(["worker", "runs", "show", String(id), "--json"]);
        const text = await worker.runCli(["worker", "runs", "show", String(id)]);
        const { run } = JSON.parse(json.stdout) as { run: { modelRouting?: RoutedRun } };
        return { routing: run.modelRouting, text: text.stdout };
      };

      const task = await worker.addTask({ title: "Route the model", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/waits for claude-code's usage limit to reset/);
      const [model] = models();
      expect(["opus", "sonnet"], diagnostics()).toContain(model!);
      expect(worker.logs).toContain(`Model: ${model} (rule e2e-trial, split)`);

      // New weights must not move a task that already has its model.
      const other = model === "opus" ? "sonnet" : "opus";
      const configPath = join(worker.workspaceDir, "workspace.toml");
      const config = readFileSync(configPath, "utf8");
      writeFileSync(
        configPath,
        config.replace("{ opus = 50, sonnet = 50 }", `{ ${model} = 1, ${other} = 1000000 }`),
      );
      await worker.waitForOutput(/\[config\] Reloaded/);
      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(models(), diagnostics()).toEqual([model, model]);

      for (const run of worker.runRecords(task.task_key)) {
        const { routing, text } = await show(run.id);
        expect(routing).toEqual({
          rule: "e2e-trial",
          model: model!,
          harness: "claude-code",
          split: true,
          weights: { opus: 50, sonnet: 50 },
        });
        expect(text).toContain(`${model} (rule e2e-trial, split)`);
      }

      const described = await worker.addTask({
        title: "Name the model",
        body: `${TASK_BODY}\n\n## Execution preferences\n\nModel: haiku\n`,
      });
      await settleInjectedTask(worker, described, diagnostics);

      // Only a pending task can be updated, so queue it while the worker is stopped.
      await worker.stop();
      const pinned = await worker.addTask({ title: "Pin the model", body: TASK_BODY });
      const agent = ["--harness", "claude-code", "--model", "fable"];
      const updated = await worker.runCli(["worker", "task", "update", pinned.task_key, ...agent]);
      expect(updated.exitCode, updated.stderr).toBe(0);
      worker.start();
      await settleInjectedTask(worker, pinned, diagnostics);
      expect(models().slice(2), diagnostics()).toEqual(["haiku", "fable"]);
      for (const { task_key } of [described, pinned]) {
        const { routing, text } = await show(worker.runRecords(task_key)[0]!.id);
        expect(routing).toBeUndefined();
        expect(text).not.toContain("(rule ");
      }
    } finally {
      await worker.dispose();
    }
  },
  240_000,
);
