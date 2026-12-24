/**
 * T3 Code thread result reports from a real worker, fully offline.
 *
 * `worker add` captures `T3CODE_THREAD_ID`, `T3CODE_CLI_PATH`, and
 * `T3CODE_HOME` from the environment of the enqueuing agent. When the task
 * settles, the worker's reporter calls `t3 thread show <id> --json` and, only
 * if the thread is not archived and has no pending question, `t3 thread send
 * <id> -`. Here `T3CODE_CLI_PATH` points at `providers/fake-t3-cli.ts`, which
 * records each call and answers `show` from a state file the test controls.
 * No real `t3` is on `PATH`.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerInjectedTask } from "../../helpers/worker";
import { FakeT3Cli } from "../../providers/fake-t3-cli";

const cliTest = test.skipIf(!existsSync(cliPath));

const DECOY_TOKEN = "t3-decoy-token-VALUE-0123456789";
const SEND_LOG = /\[thread-report\] reported .* to T3 Code thread/;

const cleanups: Array<{ label: string; run: () => Promise<void> | void; path?: string }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
      if (cleanup.path && existsSync(cleanup.path)) residue.push(`${cleanup.label}: still exists`);
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

/** A worker (not started) and a fake `t3` that live under its temporary root. */
async function setup() {
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-t3-report-",
    // A decoy the reporter must strip before it runs the CLI.
    env: { T3CODE_TOKEN: DECOY_TOKEN },
  });
  cleanups.push({ label: "worker fixture", run: () => worker.dispose(), path: worker.root });
  await worker.prepare();
  const t3 = new FakeT3Cli(join(worker.root, "fake-t3"));
  cleanups.push({ label: "fake t3 cli", run: () => t3.dispose(), path: t3.dir });
  const t3Home = join(worker.root, "t3-home");
  const diagnostics = () =>
    `${worker.tail()}\nt3 calls: ${JSON.stringify(t3.invocations()).replaceAll(DECOY_TOKEN, "<decoy>")}`;
  /** Enqueue as an agent running inside T3 Code thread `threadId` would. */
  const addFromThread = async (threadId: string, title: string, extra: string[] = []) => {
    const result = await worker.runAdd(["--title", title, "--body", "Do it.", "--json", ...extra], {
      env: { T3CODE_THREAD_ID: threadId, T3CODE_CLI_PATH: t3.path, T3CODE_HOME: t3Home },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const id = (JSON.parse(result.stdout.trim()) as { id: number }).id;
    return worker.injectedTask(id)!;
  };
  return { worker, t3, t3Home, diagnostics, addFromThread };
}

function unchanged(task: WorkerInjectedTask, worker: WorkerFixture): void {
  const now = worker.injectedTask(task.id)!;
  expect({ status: now.status, message: now.message, finishedAt: now.finished_at }).toEqual({
    status: task.status,
    message: task.message,
    finishedAt: task.finished_at,
  });
}

cliTest(
  "reports a settled task to its thread once: show before send, redacted message, stripped env",
  async () => {
    const { worker, t3, t3Home, diagnostics, addFromThread } = await setup();
    t3.setThread("thread-ok", { pendingRequestCount: 0, archived: false });
    const task = await addFromThread("thread-ok", "Report to the thread");
    worker.start();
    await worker.waitForReady();
    const { task: settled } = await worker.waitForSettled(task.id);
    expect(settled.status, diagnostics()).toBe("done");
    await worker.waitForOutput(SEND_LOG, 30_000, "the thread report");

    const calls = t3.invocations();
    expect(
      calls.map((call) => call.argv.slice(0, 3).join(" ")),
      diagnostics(),
    ).toEqual(["thread show thread-ok", "thread send thread-ok"]);
    expect(calls[0]!.argv).toEqual(["thread", "show", "thread-ok", "--json"]);
    expect(calls[1]!.argv).toEqual(["thread", "send", "thread-ok", "-"]);

    const message = calls[1]!.stdin;
    expect(message).toContain(`[DevIntern automated result] ${task.task_key}`);
    expect(message).toContain("Report to the thread");
    expect(message).toMatch(/^Outcome: /m);
    expect(message).not.toContain(DECOY_TOKEN);
    expect(message).not.toMatch(/ghp_|glpat-|xox[bp]-|Bearer |sk-[A-Za-z0-9]{10}/);

    // Only the captured home survives; the decoy and the thread vars do not.
    for (const call of calls) expect(call.t3Env).toEqual({ T3CODE_HOME: t3Home });

    // Later ticks (every 2 s) do not send it again.
    await Bun.sleep(6_000);
    expect(t3.calls("send"), diagnostics()).toHaveLength(1);
    expect(worker.running).toBe(true);
  },
  120_000,
);

cliTest(
  "holds the report while the thread has a pending question, then sends once",
  async () => {
    const { worker, t3, diagnostics, addFromThread } = await setup();
    t3.setThread("thread-asking", { pendingRequestCount: 1, archived: false });
    const task = await addFromThread("thread-asking", "Report after the answer");
    worker.start();
    await worker.waitForReady();
    const { task: settled } = await worker.waitForSettled(task.id);
    expect(settled.status, diagnostics()).toBe("done");

    // The reporter has looked at the thread, but must not send into the question.
    await worker.waitFor("a thread show", () => (t3.calls("show").length > 0 ? true : undefined));
    await Bun.sleep(4_000);
    expect(t3.calls("send"), diagnostics()).toHaveLength(0);

    // The first retry is due after a 30 s backoff.
    t3.setThread("thread-asking", { pendingRequestCount: 0, archived: false });
    await worker.waitForOutput(SEND_LOG, 60_000, "the held thread report");
    expect(t3.calls("send"), diagnostics()).toHaveLength(1);
    expect(t3.calls("send")[0]!.stdin).toContain(task.task_key);
    await Bun.sleep(5_000);
    expect(t3.calls("send"), diagnostics()).toHaveLength(1);
  },
  180_000,
);

for (const scenario of [
  {
    name: "an archived thread",
    state: { pendingRequestCount: 0, archived: true } as const,
    log: /gave up reporting .* to T3 Code thread thread-gone: thread is archived/,
  },
  {
    name: "a thread T3 Code does not know",
    state: "not-found" as const,
    log: /gave up reporting .* to T3 Code thread thread-gone: T3 Code thread thread-gone was not found/,
  },
]) {
  cliTest(
    `drops the report for ${scenario.name}: no send, task untouched, give-up logged`,
    async () => {
      const { worker, t3, diagnostics, addFromThread } = await setup();
      t3.setThread("thread-gone", scenario.state);
      const task = await addFromThread("thread-gone", "Report to a gone thread");
      worker.start();
      await worker.waitForReady();
      const { task: settled } = await worker.waitForSettled(task.id);
      expect(settled.status, diagnostics()).toBe("done");
      await worker.waitForOutput(scenario.log, 30_000, "the give-up log line");

      await Bun.sleep(5_000);
      expect(t3.calls("send"), diagnostics()).toHaveLength(0);
      expect(t3.calls("show"), diagnostics()).toHaveLength(1);
      expect(worker.running).toBe(true);
      unchanged(settled, worker);
    },
    120_000,
  );
}

cliTest(
  "--no-notify-thread settles with no t3 call while a captured task still reports",
  async () => {
    const { worker, t3, diagnostics, addFromThread } = await setup();
    t3.setThread("thread-quiet", { pendingRequestCount: 0, archived: false });
    t3.setThread("thread-loud", { pendingRequestCount: 0, archived: false });
    const quiet = await addFromThread("thread-quiet", "Do not report", ["--no-notify-thread"]);
    const loud = await addFromThread("thread-loud", "Report this one");
    worker.start();
    await worker.waitForReady();
    const quietDone = await worker.waitForSettled(quiet.id, 60_000);
    const loudDone = await worker.waitForSettled(loud.id, 60_000);
    expect(quietDone.task.status, diagnostics()).toBe("done");
    expect(loudDone.task.status, diagnostics()).toBe("done");
    await worker.waitForOutput(SEND_LOG, 30_000, "the captured task's report");
    await Bun.sleep(5_000);

    // The reporter demonstrably ran, yet nothing mentions the opted-out thread.
    const calls = t3.invocations();
    expect(calls.length, diagnostics()).toBeGreaterThan(0);
    for (const call of calls) expect(call.argv[2], diagnostics()).toBe("thread-loud");
    expect(JSON.stringify(calls)).not.toContain(quiet.task_key);
  },
  180_000,
);
