/**
 * Model and token usage that the worker reads from the session files Codex,
 * OpenCode, and Grok Build keep for themselves.
 *
 * Drives the real built CLI and `devintern worker` daemon. Each harness is a
 * local stub (`helpers/session-record-agent.ts`) that writes such a record into
 * a store under the fixture root, so no agent CLI, account, model call, or
 * network access is involved, and no real session store is touched.
 */

import { expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { cliPathKey, REPO_HARNESS_BODY, useWorkerChain } from "../../helpers/repo-harness";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliRunDetail, cliStats, waitForSettledRun } from "../../helpers/worker-cli-state";
import type { CliAgentUsage } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));
const stubSource = resolve(import.meta.dir, "../../helpers/session-record-agent.ts");

/** What the stub's own record adds up to, by each CLI's rules. */
const HARNESSES = [
  {
    // The log's last running total. Input includes the cached input.
    gap: "e2e-harnesses-usage-codex-session-log",
    harness: "codex",
    model: "gpt-e2e-codex",
    usage: {
      inputTokens: 48_210,
      outputTokens: 1_337,
      cachedInputTokens: 40_960,
      cacheWriteTokens: 300,
      reasoningTokens: 512,
    },
  },
  {
    // The sum of the session's two messages. Input leaves out the cached input.
    gap: "e2e-harnesses-usage-opencode-store",
    harness: "opencode",
    model: "e2e-provider/glm-e2e",
    usage: {
      inputTokens: 278,
      outputTokens: 68,
      cachedInputTokens: 14_336,
      cacheWriteTokens: 11_008,
      reasoningTokens: 151,
    },
  },
  {
    // The usage file as it is. Input includes the cached input.
    gap: "e2e-harnesses-usage-grok-session",
    harness: "grok",
    model: "grok-e2e-build",
    usage: {
      inputTokens: 22_616,
      outputTokens: 340,
      cachedInputTokens: 7_040,
      cacheWriteTokens: 64,
      reasoningTokens: 33,
    },
  },
];

/** Groups without their duration, which is only known to be positive. */
function groupsOf(usage: CliAgentUsage | undefined) {
  return usage?.groups.map(({ durationMs, ...group }) => {
    expect(durationMs).toBeGreaterThan(0);
    return group;
  });
}

for (const { gap, harness, model, usage } of HARNESSES) {
  cliTest(
    `${gap}: a run reports its own session's model and tokens, and none for an unusable record`,
    async () => {
      const egress = await startRecordingProxy();
      const worker = new WorkerFixture({
        rootPrefix: `devintern-e2e-usage-${harness}-`,
        env: proxyEnvironment(egress.url),
      });
      try {
        await worker.prepare();
        useWorkerChain(worker, harness);
        const stub = join(worker.root, `${harness}.ts`);
        cpSync(stubSource, stub);
        chmodSync(stub, 0o700);
        const stores = {
          CODEX_HOME: join(worker.root, "stores", "codex"),
          GROK_HOME: join(worker.root, "stores", "grok"),
          XDG_DATA_HOME: join(worker.root, "stores", "xdg-data"),
        };
        Object.assign(worker.env, stores, { [cliPathKey(harness)]: stub });

        const good = await worker.addTask({ title: "Recorded task", body: REPO_HARNESS_BODY });
        const bad = await worker.addTask({
          title: "Unrecorded task",
          body: `${REPO_HARNESS_BODY} E2EBROKENRECORD`,
        });
        worker.start();
        await worker.waitForReady();
        for (const task of [good, bad]) {
          const settled = await worker.waitForSettled(task.id);
          expect(settled.task.status, worker.tail()).toBe("done");
        }

        const usageOf = async (taskKey: string) => {
          const runs = await waitForSettledRun(worker, taskKey);
          expect(runs.map((run) => run.status)).toEqual(["succeeded"]);
          return (await cliRunDetail(worker, runs[0]!.id)).agentUsage;
        };
        const recorded = { step: "implement", harness, model, calls: 1, callsWithTokens: 1, usage };
        // No model, no counts, and no zeros in their place.
        const unrecorded = { step: "implement", harness, calls: 1, callsWithTokens: 0 };

        const goodUsage = await usageOf(good.task_key);
        expect(groupsOf(goodUsage), worker.tail()).toEqual([recorded]);
        expect(goodUsage).toMatchObject({ calls: 1, callsWithTokens: 1 });
        const badUsage = await usageOf(bad.task_key);
        expect(groupsOf(badUsage), worker.tail()).toEqual([unrecorded]);
        expect(badUsage).toMatchObject({ calls: 1, callsWithTokens: 0 });

        const total = (await cliStats(worker, "all")).stats?.agentUsage;
        expect(total).toMatchObject({ calls: 2, callsWithTokens: 1 });
        const groups = groupsOf(total);
        expect(groups).toHaveLength(2);
        expect(groups).toContainEqual(recorded);
        expect(groups).toContainEqual(unrecorded);

        // Both runs used the fixture's stores, and nothing left the machine.
        const spawns = readFileSync(join(worker.root, `${harness}-spawns.jsonl`), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown);
        const home = { HOME: join(worker.root, "home"), ...stores };
        expect(spawns).toEqual([
          { broken: false, ...home },
          { broken: true, ...home },
        ]);
        expect(egress.requests()).toEqual([]);
      } finally {
        try {
          await worker.dispose();
        } finally {
          await egress.close();
        }
      }
    },
    180_000,
  );
}
