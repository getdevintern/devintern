/**
 * Daily caps and the clock, fully offline: a held job starts by itself after
 * local midnight, and a job that is still running uses up the minutes cap.
 *
 * The daemon's clock is moved (`helpers/clocked-cap-worker.ts`); task processes
 * keep real time. "Still held" is shown by counting the daemon's own re-checks
 * of its held jobs at the new time.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { holdAgents } from "../../helpers/agent-gate";
import { ClockedCapWorker, HOUR_MS, MINUTE_MS } from "../../helpers/clocked-cap-worker";
import { countOccurrences } from "../../helpers/tracker-forge-pr";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const BODY = "Change the greeting to Hello, world! and run bun test.";
/** A task of its own file, so it has work to deliver whatever ran before it. */
const OTHER = "Add a file. E2ESTACKFILEOTHER";
const PAUSE = "[worker] pausing new jobs: daily cap reached";
const RELEASE = "no jobs are waiting on the daily cap any more";

for (const { key, cap, reason, spent } of [
  { key: "max_runs_per_day", cap: 1, reason: "1/1 runs (max_runs_per_day)", spent: { runs: 1 } },
  {
    key: "max_agent_minutes_per_day",
    cap: 60,
    reason: "60/60 agent minutes (max_agent_minutes_per_day)",
    spent: { agentMinutes: 60 },
  },
]) {
  cliTest(
    `${key} releases a held task after local midnight without a restart`,
    () =>
      ClockedCapWorker.use({ cap: `${key} = ${cap}` }, async (context) => {
        const { worker, nextMidnight } = context;
        const detail = () => context.detail();
        const first = await worker.addTask({ title: "Uses the budget", body: BODY });
        await context.start();
        expect((await worker.waitForSettled(first.id, 90_000)).task.status, detail()).toBe("done");
        if (key === "max_agent_minutes_per_day") {
          // A real run takes seconds; an hour of today's work comes from history.
          await worker.stop();
          const startedAt = nextMidnight - 20 * HOUR_MS;
          worker.insertFinishedRuns([{ startedAt, finishedAt: startedAt + HOUR_MS }]);
        }
        const held = await worker.addTask({ title: "Waits for midnight", body: BODY });
        // With a pending task: a worker without any configured work would exit.
        if (!worker.running) await context.start();
        const pid = worker.daemonPid();

        const full = `daily cap reached: ${reason}; new jobs wait until 00:00 local time`;
        await worker.waitFor(
          "the daily cap pause line",
          () => (worker.logs.includes(`pausing new jobs: ${full}`) ? true : undefined),
          60_000,
        );
        const expectHeld = async () => {
          expect(worker.runRecords(held.task_key), detail()).toEqual([]);
          expect(worker.agentInvocations(), detail()).toHaveLength(1);
          expect(worker.logs, detail()).not.toContain(RELEASE);
          expect(await context.queued(held.task_key), detail()).toMatchObject([
            { waitingOn: "daily-cap", blockReason: expect.stringContaining(full) },
          ]);
          expect(await context.status(), detail()).toMatchObject({ ...spent, reached: full });
        };
        await expectHeld();

        // 23:55 is still the same day.
        const evening = nextMidnight - 5 * MINUTE_MS;
        context.moveClockTo(evening);
        await context.moreRechecks(3, evening);
        await expectHeld();

        context.moveClockTo(nextMidnight + MINUTE_MS);
        const settled = await worker.waitForSettled(held.id, 90_000);
        expect(settled.task.status, detail()).toBe("done");
        expect(countOccurrences(worker.logs, RELEASE), detail()).toBe(1);
        expect(worker.daemonPid(), detail()).toBe(pid);
        expect(await context.queued(held.task_key), detail()).toEqual([]);
        // The runs so far were recorded in real time, which is yesterday here.
        const status = await context.status();
        expect(status, detail()).toMatchObject({ runs: 0, agentMinutes: 0 });
        expect(status.reached, detail()).toBeUndefined();

        // A later task gets its turn, and the released one did not run again.
        const later = await worker.addTask({ title: "New day", body: OTHER });
        await worker.waitForSettled(later.id, 90_000);
        expect(worker.runRecords(held.task_key), detail()).toMatchObject([{ status: "succeeded" }]);
        expect(worker.agentInvocations(), detail()).toHaveLength(3);
        expect(countOccurrences(worker.logs, PAUSE), detail()).toBe(1);
      }),
    300_000,
  );
}

cliTest(
  "max_agent_minutes_per_day counts a job that is still running and never interrupts it",
  () =>
    ClockedCapWorker.use(
      { cap: "max_agent_minutes_per_day = 30", concurrency: 2 },
      async (context) => {
        const { worker } = context;
        const detail = () => context.detail();
        const marker = "E2EPROMPTMARKERGATED";
        const gate = holdAgents(worker);
        worker.env.E2E_AGENT_GATE_MARKER = marker;
        const long = await worker.addTask({ title: "Long job", body: `${BODY} ${marker}` });
        await context.start();
        await worker.waitFor("the long job's agent", () => worker.agentInvocations()[0], 60_000);
        const startedBy = Date.now();
        const child = worker.injectedTask(long.id)?.child_pid;
        expect(child, detail()).toBeNumber();

        // Below the cap the second slot is usable, so the slot cannot be what
        // holds the next job.
        context.moveClockTo(startedBy + 20 * MINUTE_MS);
        const beside = await worker.addTask({ title: "Below the cap", body: OTHER });
        const { task } = await worker.waitForSettled(beside.id, 90_000);
        expect(task.status, detail()).toBe("done");
        expect(worker.logs, detail()).not.toContain(PAUSE);

        const past = startedBy + 31 * MINUTE_MS;
        context.moveClockTo(past);
        const held = await worker.addTask({ title: "Over the cap", body: OTHER });
        const reason = /daily cap reached: 3\d\/30 agent minutes \(max_agent_minutes_per_day\)/;
        await worker.waitForOutput(
          new RegExp(`pausing new jobs: ${reason.source}.*running jobs continue`),
          60_000,
          "the agent-minutes pause line",
        );
        await context.moreRechecks(3, past);
        expect(worker.runRecords(held.task_key), detail()).toEqual([]);
        expect(worker.agentInvocations(), detail()).toHaveLength(2);
        expect(await context.queued(held.task_key), detail()).toMatchObject([
          { waitingOn: "daily-cap", blockReason: expect.stringMatching(reason) },
        ]);
        // `worker status` takes a run without activity for twice the agent
        // timeout as dead; the fixture's 3 minutes are shorter than the jump.
        const status = await context.status({ AGENT_HARNESS_TIMEOUT_MINUTES: "60" });
        expect(status.reached, detail()).toMatch(reason);

        // The same process and the same agent are still at work over the cap.
        expect(worker.runRecords(long.task_key), detail()).toMatchObject([
          { status: "in_progress" },
        ]);
        expect(worker.injectedTask(long.id), detail()).toMatchObject({
          status: "running",
          child_pid: child,
        });
        gate.release();
        const finished = await worker.waitForSettled(long.id, 90_000);
        expect(finished.task.status, detail()).toBe("done");
        expect(finished.runs, detail()).toMatchObject([{ status: "succeeded" }]);
        const longAgents = worker
          .agentInvocations()
          .filter(({ promptMarkers }) => promptMarkers?.includes(marker));
        expect(longAgents, detail()).toHaveLength(1);

        // The finished job's record has its real length of a minute or so, not
        // the 31 the daemon saw, so the cap has room again and the held job
        // runs. It must not have started before that.
        const released = await worker.waitForSettled(held.id, 90_000);
        expect(released.runs, detail()).toMatchObject([{ status: "succeeded" }]);
        expect(released.runs[0]!.started_at, detail()).toBeGreaterThanOrEqual(
          finished.runs[0]!.finished_at!,
        );
      },
    ),
  300_000,
);
