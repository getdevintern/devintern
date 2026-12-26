/**
 * `devintern mcp` over stdio next to a real worker daemon: `wait_for_tasks` on
 * runs that succeed, fail, or are held in flight, waits that cannot finish, and
 * `update_task` before and after the worker claims a task.
 *
 * Tasks pinned to `codex` run a gated stub that blocks until the test creates
 * its gate file; every other task runs the fixture agent at once. MCP results
 * are cross-checked with the CLI.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { throwCleanupFailures } from "../../helpers/cleanup";
import type { CleanupFailure } from "../../helpers/cleanup";
import {
  configureFailover,
  createDelegateStub,
  invocationCount,
} from "../../helpers/harness-stubs";
import { McpStdioClient, nonJsonRpcLines, toolJson, toolText } from "../../helpers/mcp-client";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliQueue, cliRuns, singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Alphanumeric, so Markdown escaping cannot hide it from the agent. */
const FAIL_MARKER = "E2EMCPWAITFAIL";
/** Harness whose stub waits for the gate file. */
const HELD = "codex";

interface WaitedTask {
  taskKey: string;
  status: string;
  result?: { outcome: string; branch?: string };
  error?: string;
}

interface WaitJson {
  tasks: WaitedTask[];
  timedOut: boolean;
  timeoutSeconds?: number;
  errorCode?: string;
  nextSteps?: Array<{ command: string }>;
}

interface TaskJson {
  taskKey: string;
  title: string;
  body: string;
  status: string;
  editCount: number;
  agent?: { harness?: string; model?: string };
}

interface Scenario {
  worker: WorkerFixture;
  client: McpStdioClient;
  /** File holding every prompt (full argv) an agent received. */
  promptFile: string;
  /** Start the daemon and wait until it drains the queue. */
  startWorker(): Promise<void>;
  /** `delegate_task`; returns the task key. */
  delegate(title: string, options?: { body?: string; harness?: string }): Promise<string>;
  /** Wait until the gated stub has been spawned, so its task is held in flight. */
  untilHeld(): Promise<void>;
  /** Open the gate: held agents (and later ones) continue. */
  release(): void;
  wait(taskKeys: string[], options: Record<string, unknown>): Promise<WaitJson>;
}

/** Run `fn` with a prepared workspace and a connected MCP server; always release and clean up. */
async function withMcpWorker(fn: (scenario: Scenario) => Promise<void>): Promise<void> {
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-mcp-worker-",
    maxConcurrency: 2,
    maxConcurrencyPerRepo: 2,
  });
  let proxy: Awaited<ReturnType<typeof startRecordingProxy>> | undefined;
  let client: McpStdioClient | undefined;
  let release = () => {};
  let failed = false;
  try {
    proxy = await startRecordingProxy();
    await worker.prepare();
    const stubs = configureFailover(worker, {
      primaryStub: ({ dir, invocations, agentPath }) =>
        createDelegateStub(dir, "claude-code-delegate.sh", invocations, agentPath),
      fallback: "gated",
      fallbackHarness: HELD,
    });
    release = () => writeFileSync(stubs.fallbackGate, "");
    const promptFile = join(worker.root, "agent-prompts.txt");
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      E2E_AGENT_PROMPT_FILE: promptFile,
      E2E_FAIL_PROMPT_MARKER: FAIL_MARKER,
    });
    const mcp = new McpStdioClient(worker.workspaceDir, worker.env);
    client = mcp;
    await mcp.initialize();
    await fn({
      worker,
      client: mcp,
      promptFile,
      release,
      startWorker: async () => {
        worker.start();
        await worker.waitForReady();
      },
      delegate: async (title, { body = "Change the greeting.", harness } = {}) => {
        const args = { repo: worker.repoName, title, body, ...(harness ? { harness } : {}) };
        return toolJson<{ taskKey: string }>(await mcp.callTool("delegate_task", args)).taskKey;
      },
      untilHeld: async () => {
        await worker.waitFor("the held agent to start", () =>
          invocationCount(stubs.fallbackInvocations) > 0 ? true : undefined,
        );
      },
      wait: async (taskKeys, options) =>
        toolJson<WaitJson>(
          await mcp.startTool("wait_for_tasks", { taskKeys, ...options }, 120_000).result,
        ),
    });
    // The stdout contract: JSON-RPC only, no banners, notices, or log lines.
    expect(nonJsonRpcLines(mcp.stdoutLines)).toEqual([]);
    expect(proxy.requests()).toEqual([]);
  } catch (error) {
    failed = true;
    console.error(`devintern mcp stderr:\n${client?.stderr ?? ""}\nworker log:\n${worker.tail()}`);
    throw error;
  } finally {
    const failures: CleanupFailure[] = [];
    for (const [resource, step] of [
      ["gate file", async () => release()],
      ["mcp server", async () => client?.close()],
      ["worker fixture", async () => worker.dispose()],
      ["recording proxy", async () => proxy?.close()],
    ] as const) {
      await step().catch((error: unknown) => failures.push({ resource, error }));
    }
    // Do not replace the scenario's own error.
    if (failed) for (const failure of failures) console.error("Cleanup failed:", failure);
    else throwCleanupFailures("MCP worker cleanup failed", failures);
  }
}

/** `worker wait <args> --json`, whatever its exit code. */
async function cliWait(
  worker: WorkerFixture,
  args: string[],
): Promise<{ exitCode: number; document: WaitJson }> {
  const result = await worker.runCli(["worker", "wait", ...args, "--json"]);
  return { exitCode: result.exitCode, document: singleJson<WaitJson>(result) };
}

/** `worker task show <key> --json`. */
async function showTask(worker: WorkerFixture, taskKey: string): Promise<TaskJson> {
  const shown = await worker.runCli(["worker", "task", "show", taskKey, "--json"]);
  expect(shown.exitCode, shown.stderr).toBe(0);
  return singleJson<TaskJson>(shown);
}

const statuses = (document: WaitJson) =>
  document.tasks.map(({ taskKey, status }) => [taskKey, status]);

cliTest(
  "MCP-W1: wait_for_tasks reports each outcome (all) and returns on the first settled task (any)",
  () =>
    withMcpWorker(async ({ worker, startWorker, delegate, untilHeld, release, wait }) => {
      const good = await delegate("Succeeds");
      const bad = await delegate("Fails", { body: `Change the greeting. ${FAIL_MARKER}` });
      await startWorker();

      const all = await wait([good, bad], { mode: "all", timeoutSeconds: 100 });
      expect(statuses(all)).toEqual([
        [good, "done"],
        [bad, "failed"],
      ]);
      expect(all).toMatchObject({ timedOut: false, errorCode: "task_failed", timeoutSeconds: 100 });
      expect(all.tasks[0]!.result).toMatchObject({
        outcome: "branch_pushed",
        branch: `feature/${good}`,
      });
      expect(all.tasks[0]!.error).toBeUndefined();
      expect(all.tasks[1]!.result?.outcome).toBe("failed");
      expect(all.tasks[1]!.error).toBeTruthy();
      const cliAll = await cliWait(worker, [good, bad]);
      expect(cliAll.exitCode).toBe(1);
      expect(cliAll.document.tasks).toEqual(all.tasks);

      const held = await delegate("Held in flight", { harness: HELD });
      await untilHeld();
      const quick = await delegate("Settles first");
      const any = await wait([held, quick], { mode: "any", timeoutSeconds: 100 });
      expect(statuses(any)).toEqual([
        [held, "running"],
        [quick, "done"],
      ]);
      expect(any.tasks[0]!.result).toBeUndefined();
      expect(any.timedOut).toBe(false);
      expect(any.errorCode).toBeUndefined();
      const cliAny = await cliWait(worker, [held, quick, "--any"]);
      expect(cliAny.exitCode).toBe(0);
      expect(cliAny.document.tasks).toEqual(any.tasks);

      release();
      expect(statuses(await wait([held], { timeoutSeconds: 100 }))).toEqual([[held, "done"]]);
    }),
  240_000,
);

cliTest(
  "MCP-W2: without a worker, wait_for_tasks on a pending task ends quickly with no_worker",
  () =>
    withMcpWorker(async ({ worker, client, delegate, wait }) => {
      const orphan = await delegate("Nobody runs this");
      const started = Date.now();
      const document = await wait([orphan], { timeoutSeconds: 100 });
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(document).toMatchObject({ timedOut: false, errorCode: "no_worker" });
      expect(document.tasks[0]!.error).toContain("worker stopped before the task finished");
      expect(document.nextSteps?.[0]?.command).toMatch(/worker service (start|install)/);
      expect(document.tasks[0]!.status).not.toBe("done");
      // The task itself is untouched and still queued.
      expect((await cliQueue(worker)).items.map((item) => item.taskKey)).toEqual([orphan]);
      expect((await showTask(worker, orphan)).status).toBe("pending");

      const unknown = await client.callTool("wait_for_tasks", {
        taskKeys: [orphan, "local-does-not-exist"],
        timeoutSeconds: 100,
      });
      expect(unknown.isError).toBe(true);
      expect(unknown.structuredContent?.errorCode).toBe("not_found");
      expect(toolText(unknown)).toContain("local-does-not-exist");
      expect(toolText(unknown)).not.toContain(orphan);
    }),
  120_000,
);

cliTest(
  "MCP-W3: wait_for_tasks times out on a held task, reports progress, and can be cancelled",
  () =>
    withMcpWorker(async ({ worker, client, startWorker, delegate, untilHeld, release, wait }) => {
      const held = await delegate("Held in flight", { harness: HELD });
      await startWorker();
      await untilHeld();

      const timedOut = await wait([held], { timeoutSeconds: 2 });
      expect(timedOut).toMatchObject({
        timedOut: true,
        timeoutSeconds: 2,
        errorCode: "wait_timeout",
      });
      expect(statuses(timedOut)).toEqual([[held, "running"]]);

      // The first progress notification (15 s) proves the wait is in flight when it is cancelled.
      const args = { taskKeys: [held], timeoutSeconds: 100 };
      const call = client.startTool("wait_for_tasks", args, 120_000);
      const progress = await worker.waitFor(
        "a progress notification",
        () => client.progressOf(call)[0],
        30_000,
      );
      expect(progress.total).toBe(100);
      expect(progress.progress).toBeGreaterThanOrEqual(14);
      expect(progress.progress).toBeLessThan(100);
      call.cancel();
      expect(await client.toolNames()).toContain("wait_for_tasks");
      expect(toolJson(await client.callTool("get_task", { taskKey: held }))).toMatchObject({
        status: "running",
      });

      release();
      const done = await wait([held], { timeoutSeconds: 100 });
      expect(statuses(done)).toEqual([[held, "done"]]);
      expect((await cliRuns(worker, held)).map((run) => run.status)).toEqual(["succeeded"]);
      // MCP: a cancelled request gets no response, even past the 1 s poll that would see the task done.
      await Bun.sleep(1_500);
      expect(client.answered(call)).toBe(false);
      expect(client.running).toBe(true);
    }),
  240_000,
);

cliTest(
  "MCP-W4: update_task changes a queued task the agent then receives, and is refused once claimed",
  () =>
    withMcpWorker(async (scenario) => {
      const { worker, client, promptFile, startWorker, delegate, untilHeld, release, wait } =
        scenario;
      const taskKey = await delegate("Original title", { body: "E2EPROMPTMARKERORIGINAL" });
      const update = (fields: Record<string, unknown>) =>
        client.callTool("update_task", { taskKey, ...fields });

      const edited = {
        title: "Edited title",
        body: "Change the greeting. E2EPROMPTMARKEREDITED",
      };
      const agent = { harness: HELD, model: "e2e-edited-model" };
      const updated = toolJson(await update({ ...edited, ...agent, expectedEditCount: 0 }));
      expect(updated).toMatchObject({ taskKey, outcome: "updated", editCount: 1, agent });
      const queued = await showTask(worker, taskKey);
      expect(queued).toMatchObject({ ...edited, agent, status: "pending", editCount: 1 });

      const stale = await update({ title: "Stale title", expectedEditCount: 0 });
      expect(stale.isError).toBe(true);
      expect(stale.structuredContent?.errorCode).toBe("conflict");
      expect(await showTask(worker, taskKey)).toEqual(queued);

      await startWorker();
      await untilHeld();
      const claimed = await showTask(worker, taskKey);
      expect(claimed.status).toBe("running");
      const late = await update({ title: "Late title", body: "E2EPROMPTMARKERLATE" });
      expect(late.isError).toBe(true);
      expect(late.structuredContent?.errorCode).toBe("not_pending");
      expect(await showTask(worker, taskKey)).toEqual(claimed);

      release();
      expect(statuses(await wait([taskKey], { timeoutSeconds: 100 }))).toEqual([[taskKey, "done"]]);
      expect(await showTask(worker, taskKey)).toMatchObject({ ...edited, agent, editCount: 1 });
      expect((await cliRuns(worker, taskKey)).map((run) => run.status)).toEqual(["succeeded"]);

      // What the (codex) agent received: the edited brief and model, never the others.
      const received = readFileSync(promptFile, "utf8");
      for (const text of ["Edited title", "E2EPROMPTMARKEREDITED", `--model ${agent.model}`]) {
        expect(received).toContain(text);
      }
      for (const text of [
        "Original title",
        "ORIGINAL",
        "Stale title",
        "Late title",
        "MARKERLATE",
      ]) {
        expect(received).not.toContain(text);
      }
    }),
  240_000,
);
