/**
 * Worker restart while every harness of the failover chain is still inside
 * its persisted usage-limit window (start paused).
 *
 * Drives the real built `devintern worker` daemon with a two-entry
 * `AGENT_HARNESS=claude-code,codex` chain of local shell stubs
 * (`helpers/harness-stubs.ts`). No real agent CLI, account, model call, or
 * network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  configureFailover,
  invocationCount,
  rescheduleWhileStopped,
  settleInjectedTask as settle,
  stubDiagnostics,
} from "../../helpers/harness-stubs";
import { LOADED_WAIT_MS } from "../../helpers/wait-limits";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Window of the first limit: must not expire before the worker is restarted. */
const PAUSE_RESET = "resets in 30 minutes";

/**
 * Window the restarted worker finds, set just before it starts and then waited
 * out in real time. Only the startup has to fit in it, so it is several times
 * the first startup, which was measured under the same load.
 */
const restartWindowMs = (firstStartupMs: number) =>
  Math.min(Math.max(20_000, 4 * firstStartupMs), 120_000);

cliTest(
  "a worker restarted while every harness is still usage-limited starts paused and resumes on the primary",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      // Both entries limit on their first spawn; the primary's window is short
      // and its stub delegates afterwards, the fallback's window is an hour.
      const stubs = configureFailover(worker, {
        primary: "limit-once",
        primaryResetHint: PAUSE_RESET,
        fallback: "limit",
      });
      const diagnostics = stubDiagnostics(worker, stubs);
      const first = await worker.addTask({
        title: "Exhaust the chain before the restart",
        body: "Change the greeting to Hello, world! and run bun test.",
      });

      const startedAt = Date.now();
      worker.start();
      await worker.waitForReady(LOADED_WAIT_MS);
      const firstStartupMs = Date.now() - startedAt;
      await worker.waitForOutput(
        /All harnesses in the chain are usage-limited/,
        LOADED_WAIT_MS,
        "the exhausted chain",
      );
      const recorded = await worker.waitFor(
        "both windows and the deferred row",
        () => {
          const limits = worker.rateLimits();
          return (limits["claude-code"] ?? 0) > Date.now() &&
            (limits.codex ?? 0) > Date.now() &&
            worker.injectedTask(first.id)?.status === "pending"
            ? limits
            : undefined;
        },
        LOADED_WAIT_MS,
      );
      const recordedUntil = recorded["claude-code"]!;
      expect(recorded.codex, diagnostics()).toBeGreaterThan(recordedUntil);
      const firstRuns = worker.runRecords(first.task_key).map((run) => run.status);
      expect(firstRuns, diagnostics()).toEqual(["deferred", "deferred"]);
      expect(worker.injectedDeferral(first.id)?.defer_count, diagnostics()).toBe(1);
      await worker.stop();

      // Enqueue while the worker is down: `worker add --json` reports the
      // pause from the persisted windows (the earliest one ends it).
      const added = await worker.runAdd([
        "--repo",
        worker.repoName,
        "--title",
        "Run once the paused chain resumes",
        "--body",
        "Change the greeting to Hello, world! and run bun test.",
        "--json",
      ]);
      expect(added.exitCode, added.stderr).toBe(0);
      const parsed = JSON.parse(added.stdout.trim()) as { id: number; harnessPausedUntil?: string };
      const reportedUntil = new Date(recordedUntil).toISOString();
      expect(parsed.harnessPausedUntil, added.stdout).toBe(reportedUntil);
      expect(added.stderr).toContain(`is usage-limited until ${reportedUntil}`);
      const second = worker.injectedTask(parsed.id);
      expect(second?.status).toBe("pending");

      // Bring the primary's window close enough to wait out, and hold the first
      // task's backoff well past it so only the second task runs at the resume.
      const primaryUntil = Date.now() + restartWindowMs(firstStartupMs);
      rescheduleWhileStopped(worker, {
        harness: "claude-code",
        limitedUntil: primaryUntil,
        taskId: first.id,
        notBefore: Date.now() + 30 * 60_000,
      });
      const windows = worker.rateLimits();
      const firstDeferral = worker.injectedDeferral(first.id);
      const pausedUntil = new Date(primaryUntil).toISOString();

      worker.start();
      // Limited to the window itself: a restart that misses it never pauses.
      await worker.waitForOutput(
        /no fallback harness is available\. Deferring new agent work until /,
        primaryUntil - Date.now(),
        "the start-paused log line inside the primary's window",
      );
      await worker.waitForReady(LOADED_WAIT_MS);
      expect(worker.logs, diagnostics()).toContain(`Deferring new agent work until ${pausedUntil}`);
      expect(Date.now(), "the restart must finish inside the primary's window").toBeLessThan(
        primaryUntil,
      );

      // While paused nothing is spawned, claimed, recorded, or charged to the
      // deferral budget. Poll until just before the window ends.
      while (Date.now() < primaryUntil - 500) {
        const seen = {
          running: worker.running,
          primary: invocationCount(stubs.primaryInvocations),
          fallback: invocationCount(stubs.fallbackInvocations),
          first: worker.injectedTask(first.id)?.status,
          second: worker.injectedTask(parsed.id)?.status,
          firstDeferral: worker.injectedDeferral(first.id),
          secondDeferrals: worker.injectedDeferral(parsed.id)?.defer_count,
          runs: worker.runRecords().length,
        };
        // A stalled test process can read past the window, after the resume.
        if (Date.now() >= primaryUntil) break;
        expect(seen, diagnostics()).toEqual({
          running: true,
          primary: 1,
          fallback: 1,
          first: "pending",
          second: "pending",
          firstDeferral,
          secondDeferrals: 0,
          runs: 2,
        });
        await Bun.sleep(250);
      }
      // The restart recorded no fresh limit: it paused on the restored windows.
      expect(worker.logs, diagnostics()).not.toContain(
        "All harnesses in the chain are usage-limited",
      );
      expect(worker.logs, diagnostics()).not.toContain("Agent usage limit reached");
      expect(worker.rateLimits(), diagnostics()).toEqual(windows);

      // The worker's own timer ends the pause; the new task runs once on the
      // highest-priority harness.
      await worker.waitForOutput(
        /Usage-limit windows elapsed — resuming agent work/,
        LOADED_WAIT_MS,
        "the resume log line",
      );
      expect(await settle(worker, second!, diagnostics, LOADED_WAIT_MS), diagnostics()).toEqual([
        "succeeded",
      ]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(2);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);
      expect(worker.agentInvocations(), diagnostics()).toEqual([{ mode: "implement" }]);
      expect(worker.rateLimits(), diagnostics()).toEqual({ codex: windows.codex });

      // The task deferred before the restart keeps its own backoff and budget.
      expect(Date.now(), "first task's backoff must still be open").toBeLessThan(
        firstDeferral?.not_before ?? 0,
      );
      expect(worker.injectedTask(first.id)?.status, diagnostics()).toBe("pending");
      expect(worker.injectedDeferral(first.id), diagnostics()).toEqual(firstDeferral);
      expect(
        worker.runRecords(first.task_key).map((run) => run.status),
        diagnostics(),
      ).toEqual(firstRuns);
      expect(worker.running, diagnostics()).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  // prepare, then readiness, the restart window, resume and settle under load.
  420_000,
);
