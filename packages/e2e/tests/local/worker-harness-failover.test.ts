/**
 * Worker harness failover on a usage limit.
 *
 * Drives the real built `devintern worker` daemon with a two-entry
 * `AGENT_HARNESS` chain (`claude-code,codex`) whose harness CLIs are local
 * stubs under the fixture root. The primary stub prints a recognized
 * usage-limit line and exits non-zero; the fallback either delegates to the
 * deterministic fixture agent or also reports a limit. No real agent CLI,
 * account, model call, or network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  configureFailover,
  createArgvLimitOnceStub,
  invocationCount,
  recordedSpawnArgv,
} from "../../helpers/harness-stubs";
import { checkedCommand } from "../../helpers/process";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Branch refs currently present on the local bare remote. */
async function remoteBranches(worker: WorkerFixture): Promise<string[]> {
  const output = await checkedCommand(
    ["git", "--git-dir", worker.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/"],
    worker.root,
    worker.env,
  );
  return output.split("\n").filter(Boolean);
}

cliTest(
  "worker fails over from a usage-limited primary harness and completes on the fallback",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker);
      const task = await worker.addTask({
        title: "Expand the greeting across harnesses",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      // Enqueue before startup so the injection-only workspace stays valid.
      worker.start();
      await worker.waitForReady();
      const { task: settled, runs } = await worker.waitForSettled(task.id);

      const diagnostics = () =>
        [
          `injected task #${task.id} (${task.task_key}) settled as "${settled.status}": ${
            settled.message ?? "no message"
          }`,
          `runs: ${JSON.stringify(runs)}`,
          `primary invocations: ${invocationCount(stubs.primaryInvocations)}`,
          `fallback invocations: ${invocationCount(stubs.fallbackInvocations)}`,
          worker.tail(),
        ].join("\n");

      expect(settled.status, diagnostics()).toBe("done");
      const succeeded = runs.filter((run) => run.status === "succeeded");
      expect(succeeded, diagnostics()).toHaveLength(1);
      // The limited attempt is recorded as deferred (never failed), then the
      // retried attempt succeeds on the fallback.
      expect(
        runs.map((run) => run.status),
        diagnostics(),
      ).toEqual(["deferred", "succeeded"]);

      // Only the fallback reached the deterministic agent, and the primary was
      // spawned exactly once: no retry after its limit.
      expect(worker.agentInvocations(), diagnostics()).toEqual([{ mode: "implement" }]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);

      // The primary hit its limit after `prepare-branch` had already created
      // the feature branch, so the failover retry resumes that branch instead
      // of cutting an `-attempt-2` next to it. Assert against the branch the successful run recorded, which is the
      // ref the daemon actually pushed.
      const expectedBranch = `feature/${task.task_key}`;
      const branch = succeeded[0]?.branch ?? "";
      expect(branch, diagnostics()).toBe(expectedBranch);
      expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
      const changed = await checkedCommand(
        ["git", "--git-dir", worker.remote, "diff", "--name-only", worker.baseBranch, branch],
        worker.root,
        worker.env,
      );
      expect(changed.split("\n").filter(Boolean)).toEqual(["src/greeting.ts"]);

      // The worker names the failover instead of reporting a generic failure.
      expect(worker.logs).toContain("claude-code hit a usage limit");
      expect(worker.logs).toContain("failing over to codex");
      expect(worker.logs).not.toContain("task pipeline did not complete cleanly");
      expect(worker.logs).not.toContain("keeping worktree for debugging");

      // The queue persists the primary's future window and the fallback as the
      // active harness, so a restart does not retry the limited entry.
      const limits = await worker.waitFor("the primary's usage-limit window to be persisted", () =>
        (worker.rateLimits()["claude-code"] ?? 0) > Date.now() ? worker.rateLimits() : undefined,
      );
      expect(limits["claude-code"]).toBeGreaterThan(Date.now());
      // The message names a reset an hour away, but a first limit read from
      // text is only trusted for about 10 minutes.
      expect(limits["claude-code"]).toBeLessThan(Date.now() + 11 * 60_000);
      expect(worker.logs).toContain("claude-code may be usage-limited (unconfirmed");
      expect(worker.activeHarness()).toBe("codex");
      expect(worker.running, diagnostics()).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  // Must exceed the helper's worst case: 20s readiness + 45s settle + 30s wait
  // + 25s SIGTERM + 5s SIGKILL, plus prepare() and daemon work.
  180_000,
);

cliTest(
  "worker fails over on a usage limit reported as typed events and trusts its reset time",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, { primary: "event-limit" });
      const task = await worker.addTask({
        title: "Fail over on a typed limit",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      const { task: settled, runs } = await worker.waitForSettled(task.id);

      expect(settled.status, worker.tail()).toBe("done");
      expect(
        runs.map((run) => run.status),
        worker.tail(),
      ).toEqual(["deferred", "succeeded"]);
      expect(worker.agentInvocations(), worker.tail()).toEqual([{ mode: "implement" }]);
      expect(invocationCount(stubs.primaryInvocations), worker.tail()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), worker.tail()).toBe(1);

      // Unlike a first text limit, the window runs to the reported reset at once.
      const limits = await worker.waitFor("the primary's usage-limit window to be persisted", () =>
        (worker.rateLimits()["claude-code"] ?? 0) > Date.now() ? worker.rateLimits() : undefined,
      );
      expect(limits["claude-code"]).toBeGreaterThan(Date.now() + 45 * 60_000);
      expect(limits["claude-code"]).toBeLessThan(Date.now() + 75 * 60_000);
      expect(worker.logs).not.toContain("claude-code may be usage-limited (unconfirmed");
      expect(worker.logs).toContain("failing over to codex");
      expect(worker.activeHarness()).toBe("codex");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

for (const plain of [undefined, "claude-code"]) {
  cliTest(
    `e2e-harnesses-plain-output-limit: AGENT_HARNESS_PLAIN_OUTPUT=${plain ?? "(unset)"} ${
      plain ? "drops" : "keeps"
    } the structured flags, and a printed limit fails over`,
    async () => {
      const worker = new WorkerFixture();
      try {
        await worker.prepare();
        let argvLog = "";
        const stubs = configureFailover(worker, {
          primaryStub: ({ dir, invocations, agentPath }) => {
            argvLog = `${dir}/claude-code-argv.txt`;
            return createArgvLimitOnceStub(
              dir,
              "claude-code-argv.sh",
              invocations,
              argvLog,
              agentPath,
            );
          },
        });
        if (plain) worker.env.AGENT_HARNESS_PLAIN_OUTPUT = plain;
        const task = await worker.addTask({
          title: "Fail over on a printed limit",
          body: "Change the greeting to Hello, world! and run bun test.",
        });

        worker.start();
        await worker.waitForReady();
        const { task: settled, runs } = await worker.waitForSettled(task.id);

        expect(settled.status, worker.tail()).toBe("done");
        expect(
          runs.map((run) => run.status),
          worker.tail(),
        ).toEqual(["deferred", "succeeded"]);
        expect(invocationCount(stubs.primaryInvocations), worker.tail()).toBe(1);
        expect(invocationCount(stubs.fallbackInvocations), worker.tail()).toBe(1);
        expect(worker.logs).toContain("claude-code hit a usage limit");
        expect(worker.logs).toContain("failing over to codex");

        const [argv = []] = recordedSpawnArgv(argvLog);
        expect(argv).toContain("-p");
        for (const flag of ["--output-format", "stream-json", "--verbose"]) {
          if (plain) expect(argv).not.toContain(flag);
          else expect(argv).toContain(flag);
        }
      } finally {
        await worker.dispose();
      }
    },
    180_000,
  );
}

cliTest(
  "worker routes new runs to the fallback when the primary reports a nearly-full quota",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, { primary: "quota" });
      const first = await worker.addTask({
        title: "First task near its quota",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      const second = await worker.addTask({
        title: "Second task after quota reserve",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      const [one, two] = await Promise.all([
        worker.waitForSettled(first.id),
        worker.waitForSettled(second.id),
      ]);
      expect(one.task.status, worker.tail()).toBe("done");
      expect(two.task.status, worker.tail()).toBe("done");

      // The first task ran on the primary, reported 92% of the 5h window, and
      // the second was routed to the fallback without hitting a limit.
      expect(invocationCount(stubs.primaryInvocations), worker.tail()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), worker.tail()).toBe(1);
      expect(worker.activeHarness()).toBe("codex");
      expect(worker.logs).toContain("is close to its usage limit");
      expect(worker.logs).toContain("92% of 5h window");

      const status = await worker.runCli(["worker", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("claude-code: 92% of 5h window, resets ");

      const statusJson = await worker.runCli(["worker", "status", "--json"]);
      expect(statusJson.exitCode).toBe(0);
      const body = JSON.parse(statusJson.stdout) as {
        usage: {
          harnesses: Array<{
            name: string;
            limited: boolean;
            limitedUntil?: string;
            quota?: {
              summary: string;
              reserveReached?: boolean;
              blockedUntil?: string;
              windows: Array<{
                window: string;
                label: string;
                utilization?: number;
                usedPercent?: number;
                resetsAt?: string;
              }>;
            };
          }>;
        };
      };
      const primary = body.usage.harnesses.find((harness) => harness.name === "claude-code");
      expect(primary?.limited).toBe(true);
      expect(primary?.quota?.reserveReached).toBe(true);
      expect(primary?.quota?.summary).toMatch(/^92% of 5h window, resets /);
      expect(primary?.quota?.windows[0]).toMatchObject({
        window: "five_hour",
        label: "5h",
        utilization: 0.92,
        usedPercent: 92,
      });
      expect(typeof primary?.quota?.blockedUntil).toBe("string");
      expect(primary?.limitedUntil).toBe(primary?.quota?.blockedUntil);
      expect(primary?.limitedUntil).toBe(primary?.quota?.windows[0]?.resetsAt);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "worker defers the task and stays alive when every harness is usage-limited",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, { fallback: "limit" });
      const task = await worker.addTask({
        title: "Every harness is limited",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/All harnesses in the chain are usage-limited/);
      await worker.waitForOutput(/deferred \(1\/\d+\); next attempt after /);

      const limits = await worker.waitFor("both harnesses to be persisted as usage-limited", () => {
        const windows = worker.rateLimits();
        return (windows["claude-code"] ?? 0) > Date.now() && (windows.codex ?? 0) > Date.now()
          ? windows
          : undefined;
      });
      expect(limits["claude-code"]).toBeGreaterThan(Date.now());
      expect(limits.codex).toBeGreaterThan(Date.now());
      expect(worker.activeHarness()).toBe("codex");

      // The exhausted chain defers the row instead of settling it.
      const row = await worker.waitFor(`injected task #${task.id} to be requeued`, () => {
        const current = worker.injectedTask(task.id);
        return current?.status === "pending" ? current : undefined;
      });
      expect(row.status).toBe("pending");
      const runs = worker.runRecords(task.task_key);
      expect(runs.map((run) => run.status)).toEqual(["deferred", "deferred"]);
      expect(invocationCount(stubs.primaryInvocations)).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations)).toBe(1);

      // No branch was pushed and the daemon survived the exhausted chain.
      expect(await remoteBranches(worker)).toEqual([worker.baseBranch]);
      expect(worker.running).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);

cliTest(
  'with usage_limit_resume = "wait" the task waits for the limited harness and resumes on it',
  async () => {
    // Inserted directly after the fixture's [defaults] keys.
    const worker = new WorkerFixture({ workspaceTomlExtra: 'usage_limit_resume = "wait"' });
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, { primary: "limit-once" });
      const task = await worker.addTask({
        title: "Wait for the primary harness",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/waits for claude-code's usage limit to reset/);

      const row = worker.injectedTask(task.id);
      expect(row?.status).toBe("pending");
      expect(invocationCount(stubs.primaryInvocations)).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations)).toBe(0);

      const waiting = `${task.task_key}  waiting for claude-code usage limit to reset at `;
      for (const command of ["queue", "status"]) {
        const output = await worker.runCli(["worker", command]);
        expect(output.exitCode).toBe(0);
        expect(output.stdout).toContain("Waiting for a usage limit to reset:");
        expect(output.stdout).toContain(waiting);
      }

      // Ending the window releases the task, on the harness it started on.
      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
      expect(cleared.exitCode).toBe(0);
      const { task: settled, runs } = await worker.waitForSettled(task.id);
      expect(settled.status, worker.tail()).toBe("done");
      expect(runs.map((run) => run.status)).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(stubs.primaryInvocations)).toBe(2);
      expect(invocationCount(stubs.fallbackInvocations)).toBe(0);

      const after = await worker.runCli(["worker", "status"]);
      expect(after.stdout).not.toContain("Waiting for a usage limit to reset");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
