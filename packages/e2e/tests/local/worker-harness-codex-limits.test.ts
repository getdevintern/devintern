/**
 * Usage limits and quota that the worker reads from Codex's session log.
 *
 * Drives the real built `devintern worker` daemon with a `codex,claude-code`
 * chain. Codex is the session-record stub (`helpers/session-record-agent.ts`),
 * which writes a rollout log under a fixture `CODEX_HOME`; Claude Code is a
 * shell stub that delegates to the fixture agent. No real agent CLI, account,
 * model call, or network access is involved, so drift in Codex's real log
 * format is not detected here.
 */

import { expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { classifyCodexLimit } from "../../../agent-harness/src/classify-limit";
import { createDelegateStub, invocationCount } from "../../helpers/harness-stubs";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import {
  cliPathKey,
  REPO_HARNESS_BODY,
  useWorkerChain as setWorkerChain,
} from "../../helpers/repo-harness";
import type { CodexScript } from "../../helpers/session-record-agent";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliStatus } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));
const stubSource = resolve(import.meta.dir, "../../helpers/session-record-agent.ts");

/** Epoch seconds well after the test ends, so no window closes during it. */
const inHours = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600;

interface HarnessStatus {
  name: string;
  limited: boolean;
  limitedUntil?: string;
  quota?: { reserveReached?: boolean; blockedUntil?: string; windows: object[] };
}

/** `worker status --json` usage entry of one harness. */
async function harnessStatus(worker: WorkerFixture, name: string) {
  const status = (await cliStatus(worker)) as unknown as {
    usage: { harnesses: HarnessStatus[] };
  };
  return status.usage.harnesses.find((harness) => harness.name === name);
}

/** Run `body` against a `codex,claude-code` worker, then assert that nothing left the machine. */
async function withCodexWorker(
  script: CodexScript,
  workspaceTomlExtra: string,
  body: (context: {
    worker: WorkerFixture;
    spawns: () => { codex: number; claude: number };
  }) => Promise<void>,
): Promise<void> {
  const egress = await startRecordingProxy();
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-codex-limits-",
    env: proxyEnvironment(egress.url),
    workspaceTomlExtra,
  });
  try {
    await worker.prepare();
    setWorkerChain(worker, "codex,claude-code");
    const codex = join(worker.root, "codex.ts");
    cpSync(stubSource, codex);
    chmodSync(codex, 0o700);
    writeFileSync(join(worker.root, "codex-script.json"), JSON.stringify(script));
    const claudeLog = join(worker.root, "claude-code-invocations.txt");
    Object.assign(worker.env, {
      CODEX_HOME: join(worker.root, "stores", "codex"),
      [cliPathKey("codex")]: codex,
      [cliPathKey("claude-code")]: createDelegateStub(
        worker.root,
        "claude-code.sh",
        claudeLog,
        join(worker.root, "agent.ts"),
      ),
    });
    const spawns = () => ({
      codex: invocationCount(join(worker.root, "codex-spawns.jsonl")),
      claude: invocationCount(claudeLog),
    });

    await body({ worker, spawns });

    // Every Codex run wrote its log to the fixture store, not a real one.
    const records = readFileSync(join(worker.root, "codex-spawns.jsonl"), "utf8").trim();
    for (const line of records.split("\n")) {
      expect(JSON.parse(line)).toMatchObject({ CODEX_HOME: worker.env.CODEX_HOME });
    }
    expect(egress.requests()).toEqual([]);
  } finally {
    try {
      await worker.dispose();
    } finally {
      await egress.close();
    }
  }
}

const addTask = (worker: WorkerFixture, title: string) =>
  worker.addTask({ title, body: REPO_HARNESS_BODY });

/** Wait for a task to finish and return the statuses of its runs. */
async function settle(worker: WorkerFixture, id: number): Promise<string[]> {
  const { task, runs } = await worker.waitForSettled(id);
  expect(task.status, worker.tail()).toBe("done");
  return runs.map((run) => run.status);
}

cliTest(
  "e2e-harnesses-codex-session-log-limit: a limit only the session log records fails over until resets_at",
  async () => {
    const resetsAt = inHours(3);
    const printed = "ERROR: the fixture ended this turn early";
    // The premise: the printed output alone is not a usage limit.
    expect(classifyCodexLimit({ exitCode: 1, stdout: "", stderr: printed }).limited).toBe(false);

    const script: CodexScript = {
      rateLimits: {
        primary: { used_percent: 100, window_minutes: 300, resets_at: resetsAt },
        // Resets later but is not used up, so it must not set the window.
        secondary: { used_percent: 41.5, window_minutes: 10_080, resets_at: inHours(100) },
      },
      failure: {
        printed,
        message: "the fixture ended this turn early",
        codex_error_info: "usage_limit_exceeded",
      },
    };
    // No reserve: only the recorded limit can keep the second task off Codex.
    await withCodexWorker(
      script,
      "harness_quota_reserve_percent = 0",
      async ({ worker, spawns }) => {
        const first = await addTask(worker, "Limited on Codex");
        worker.start();
        await worker.waitForReady();

        expect(await settle(worker, first.id)).toEqual(["deferred", "succeeded"]);
        expect(spawns(), worker.tail()).toEqual({ codex: 1, claude: 1 });
        expect(worker.logs).toContain("codex hit a usage limit");
        expect(worker.logs).toContain("failing over to claude-code");
        expect(worker.rateLimits().codex).toBe(resetsAt * 1000);
        expect(await harnessStatus(worker, "codex")).toMatchObject({
          limited: true,
          limitedUntil: new Date(resetsAt * 1000).toISOString(),
        });

        const second = await addTask(worker, "After the limit");
        expect(await settle(worker, second.id)).toEqual(["succeeded"]);
        expect(spawns(), worker.tail()).toEqual({ codex: 1, claude: 2 });
      },
    );
  },
  180_000,
);

/** A successful run that leaves 5% of the five-hour window, inside the default 10% reserve. */
function nearlyUsedUp(resetsAt: number): CodexScript {
  return {
    rateLimits: {
      primary: { used_percent: 95, window_minutes: 300, resets_at: resetsAt },
      secondary: { used_percent: 20, window_minutes: 10_080, resets_at: inHours(100) },
    },
  };
}

for (const { name, toml, second } of [
  { name: "the default reserve starts the next task on the fallback", toml: "", second: "claude" },
  {
    name: "a reserve of 0 keeps Codex",
    toml: "harness_quota_reserve_percent = 0",
    second: "codex",
  },
]) {
  cliTest(
    `e2e-harnesses-codex-quota-reserve: ${name}`,
    async () => {
      const resetsAt = inHours(3);
      await withCodexWorker(nearlyUsedUp(resetsAt), toml, async ({ worker, spawns }) => {
        const one = await addTask(worker, "Near the quota");
        const two = await addTask(worker, "Next task");
        worker.start();
        await worker.waitForReady();

        expect(await settle(worker, one.id)).toEqual(["succeeded"]);
        expect(await settle(worker, two.id)).toEqual(["succeeded"]);
        expect(spawns(), worker.tail()).toEqual(
          second === "codex" ? { codex: 2, claude: 0 } : { codex: 1, claude: 1 },
        );

        const codex = await harnessStatus(worker, "codex");
        const resets = new Date(resetsAt * 1000).toISOString();
        expect(codex?.quota?.windows).toMatchObject([
          { window: "five_hour", usedPercent: 95, resetsAt: resets },
          { window: "seven_day", usedPercent: 20 },
        ]);
        if (second === "codex") {
          expect(codex).toMatchObject({ limited: false });
          expect(codex?.quota?.reserveReached).toBeUndefined();
        } else {
          expect(codex).toMatchObject({
            limited: true,
            limitedUntil: resets,
            quota: { reserveReached: true, blockedUntil: resets },
          });
        }
      });
    },
    180_000,
  );
}

cliTest(
  'e2e-harnesses-codex-quota-reserve: with usage_limit_resume = "wait" the next task waits for Codex',
  async () => {
    await withCodexWorker(
      nearlyUsedUp(inHours(3)),
      'usage_limit_resume = "wait"',
      async ({ worker, spawns }) => {
        const one = await addTask(worker, "Near the quota");
        const two = await addTask(worker, "Waits for Codex");
        worker.start();
        await worker.waitForReady();

        expect(await settle(worker, one.id)).toEqual(["succeeded"]);
        await worker.waitForOutput(
          new RegExp(`${two.task_key} waits for codex's usage limit to reset`),
        );
        expect(worker.injectedTask(two.id)?.status).toBe("pending");
        expect(spawns(), worker.tail()).toEqual({ codex: 1, claude: 0 });
        const queue = await worker.runCli(["worker", "queue"]);
        expect(queue.stdout).toContain(
          `${two.task_key}  waiting for codex usage limit to reset at `,
        );

        // Clearing the window releases the task, on the harness it waited for.
        const cleared = await worker.runCli(["worker", "harness", "clear-limit", "codex"]);
        expect(cleared.exitCode, cleared.stderr).toBe(0);
        expect(await settle(worker, two.id)).toEqual(["succeeded"]);
        expect(spawns(), worker.tail()).toEqual({ codex: 2, claude: 0 });
      },
    );
  },
  180_000,
);
