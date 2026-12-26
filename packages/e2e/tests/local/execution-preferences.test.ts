/**
 * `Execution preferences` in a task description, run by the built CLI.
 *
 * Both harnesses are recorders that log their argv and hand it to the
 * deterministic fixture agent. No real agent CLI, account, model call, or
 * network access is involved.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordedArgv, writeArgvRecorder } from "../../helpers/argv-recorder";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";
import {
  installRecorder,
  modelOf,
  REPO_HARNESS_BODY,
  useWorkerChain,
} from "../../helpers/repo-harness";
import { WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** A one-shot workspace whose claude-code and codex CLIs record their argv. */
async function prepareOneShot(run: FixtureWorkspace) {
  const remote = join(run.root, "remote.git");
  await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
  const token = `e2e-token-${crypto.randomUUID()}`;
  await run.prepare(remote, token, {});
  // `runTask` passes bin/agent.ts as claude-code's `--agent-path`.
  const delegate = join(run.root, "bin/delegate.ts");
  cpSync(join(run.root, "bin/agent.ts"), delegate);
  const claude = join(run.root, "claude-argv.jsonl");
  writeArgvRecorder(join(run.root, "bin/agent.ts"), delegate, claude);
  const codex = join(run.root, "codex-argv.jsonl");
  writeArgvRecorder(join(run.root, "bin/codex.ts"), delegate, codex);
  Object.assign(run.env, {
    AGENT_MODEL: "default-model",
    CODEX_CLI_PATH: join(run.root, "bin/codex.ts"),
    CODEX_HOME: run.root,
  });
  const spawns = () => ({ claude: recordedArgv(claude), codex: recordedArgv(codex) });

  /** Run one Markdown task and return the argv each harness received for it. */
  async function runTask(key: string, block: string) {
    const taskRef = join(run.root, `${key}.md`);
    writeFileSync(
      taskRef,
      `---\nkey: ${key}\n---\n# Expand the greeting\n\n${REPO_HARNESS_BODY}\n\n${block}\n`,
    );
    await run.git("checkout", "--force", run.base);
    const before = spawns();
    const result = await run.runTask({ taskRef });
    const after = spawns();
    // Compared as a boolean, so a failure does not print the token.
    expect((result.stdout + result.stderr).includes(token)).toBe(false);
    return {
      exitCode: result.exitCode,
      output: result.stdout + result.stderr,
      claude: after.claude.slice(before.claude.length),
      codex: after.codex.slice(before.codex.length),
    };
  }

  /** Harness, model and effort recorded on each agent process of one task. */
  function usage(key: string) {
    const db = new Database(run.env.WEBHOOK_QUEUE_DB, { readonly: true });
    try {
      return db
        .query(
          "SELECT u.harness, u.model, u.effort FROM run_agent_usage u " +
            "JOIN runs r ON r.id = u.run_id WHERE r.task_key = ? ORDER BY u.id",
        )
        .values(key);
    } finally {
      db.close();
    }
  }

  return { runTask, usage };
}

cliTest(
  "a heading or comment block selects harness, model and effort for that task only",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const { runTask, usage } = await prepareOneShot(run);
      const blocks = {
        heading: "## Execution preferences\nHarness: codex\nModel: heading-model\nEffort: high",
        comment: "<!-- devintern\nHarness: codex\nModel: comment-model\nEffort: low\n-->",
      };
      const expected = { heading: ["heading-model", "high"], comment: ["comment-model", "low"] };
      for (const form of ["heading", "comment"] as const) {
        const [model, effort] = expected[form];
        const task = await runTask(`e2e-prefs-${form}`, blocks[form]);
        expect(task.exitCode, task.output).toBe(0);
        expect(task.claude, task.output).toEqual([]);
        expect(task.codex, task.output).toHaveLength(1);
        const argv = task.codex[0]!;
        expect(argv[0]).toBe("exec");
        expect(modelOf(argv)).toBe(model!);
        expect(argv).toContain(`model_reasoning_effort="${effort}"`);
        expect(usage(`e2e-prefs-${form}`)).toEqual([["codex", model!, effort!]]);
      }

      const plain = await runTask("e2e-prefs-plain", "");
      expect(plain.exitCode, plain.output).toBe(0);
      expect(plain.codex, plain.output).toEqual([]);
      expect(plain.claude, plain.output).toHaveLength(1);
      expect(modelOf(plain.claude[0]!)).toBe("default-model");
      expect(plain.claude[0]).not.toContain("--effort");
      expect(usage("e2e-prefs-plain")).toEqual([["claude-code", "default-model", null]]);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "an unknown harness or a conflicting model fails the task before any agent starts",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const { runTask } = await prepareOneShot(run);
      const refusals = [
        {
          key: "e2e-prefs-unknown",
          block: "## Execution preferences\nHarness: nope-agent",
          messages: ['Unknown agent harness "nope-agent"', "Available harnesses:", '"codex"'],
        },
        {
          key: "e2e-prefs-conflict",
          block: "## Execution preferences\nModel: first-model\nModel: second-model",
          messages: [
            "model (first-model, second-model)",
            "Specify exactly one value per preference.",
          ],
        },
      ];
      for (const { key, block, messages } of refusals) {
        const task = await runTask(key, block);
        expect(task.exitCode, task.output).not.toBe(0);
        for (const message of messages) expect(task.output).toContain(message);
        expect([...task.claude, ...task.codex], task.output).toEqual([]);
      }
      expect(run.runRecords({ allTasks: true }).map((r) => [r.task_key, r.status])).toEqual(
        refusals.map(({ key }) => [key, "failed"]),
      );
      // Positive control: the same recorder does see a task that is accepted.
      const accepted = await runTask("e2e-prefs-accepted", "");
      expect(accepted.claude, accepted.output).toHaveLength(1);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "a worker ignores another harness and its model, and applies effort and a harness-less model",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-worker-prefs-" });
    try {
      await worker.prepare();
      useWorkerChain(worker, "claude-code,codex");
      worker.env.AGENT_MODEL = "worker-model";
      const claude = installRecorder(worker, "claude-code");
      const codex = installRecorder(worker, "codex");
      const add = (title: string, block: string) =>
        worker.addTask({
          title,
          body: `${REPO_HARNESS_BODY}\n\n## Execution preferences\n${block}`,
        });
      const other = await add("Other harness", "Harness: codex\nModel: codex-model\nEffort: high");
      const model = await add("Model only", "Model: task-model\nEffort: low");

      worker.start();
      await worker.waitForReady();
      const diagnostics = () =>
        `claude: ${JSON.stringify(recordedArgv(claude))}\n` +
        `codex: ${JSON.stringify(recordedArgv(codex))}\n${worker.tail()}`;
      for (const task of [other, model]) {
        const settled = await worker.waitForSettled(task.id);
        expect(settled.task.status, diagnostics()).toBe("done");
        expect(settled.runs.map((r) => r.harness)).toEqual(["claude-code"]);
      }

      const argvFor = (title: string) => {
        const matches = recordedArgv(claude).filter((argv) => argv.join(" ").includes(title));
        expect(matches, diagnostics()).toHaveLength(1);
        return matches[0]!;
      };
      const effortOf = (argv: string[]) => argv[argv.indexOf("--effort") + 1];
      expect(modelOf(argvFor("Other harness")), diagnostics()).toBe("worker-model");
      expect(effortOf(argvFor("Other harness"))).toBe("high");
      expect(modelOf(argvFor("Model only"))).toBe("task-model");
      expect(effortOf(argvFor("Model only"))).toBe("low");
      expect(recordedArgv(codex), diagnostics()).toEqual([]);
      expect(worker.logs).toContain('Harness "codex" ignored');
      expect(worker.logs).toContain('Model "codex-model" ignored');
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
