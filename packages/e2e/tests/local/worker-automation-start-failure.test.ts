/**
 * A scheduled automation that cannot start, fully offline.
 *
 * A real `devintern worker` meets a real `git fetch` failure (the bare remote is
 * moved aside) and a missing `prompt_file`. Each occurrence must leave a failed
 * run with the reason and queue exactly one catch-up; the catch-up runs the job
 * once the cause is fixed, and a catch-up that fails again queues nothing more.
 * The 5 minute retry delay is skipped by moving the durable cursor between a
 * worker stop and start.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type {
  WorkerAutomation,
  WorkerAutomationSchedule,
  WorkerRunRecord,
} from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Never fires on its own (January 1st); occurrences come from moved cursors. */
const NEVER_CRON = "0 0 1 1 *";
const RETRY_DELAY_MS = 5 * 60_000;
/** Upper bound of the per-job jitter added to the retry delay. */
const MAX_JITTER_MS = 5 * 60_000;
/** Long enough to see a second attempt if a failure were retried straight away. */
const QUIET_MS = 3_000;
const PROMPT = "Change the greeting to Hello, world! and run bun test.";

cliTest(
  "a failed fetch records a failed run, queues one catch-up, and the catch-up runs once the remote is back",
  async () => {
    const id = "nightly";
    const worker = fixture([{ id, cron: NEVER_CRON, prompt: PROMPT, openPr: false }]);
    try {
      const regularDue = (await startRegistered(worker, [id])).get(id)!;

      // Positive control, and it leaves a bare clone behind so that the next
      // failure is a fetch rather than a first clone.
      await runDue(worker, [id]);
      expect((await waitForRuns(worker, id, 1))[0]?.status).toBe("succeeded");
      const invocations = worker.agentInvocations().length;
      expect(invocations).toBe(1);

      await worker.stop();
      renameSync(worker.remote, `${worker.remote}.aside`);
      const failedAfter = Date.now();
      await runDue(worker, [id]);

      const failed = (await waitForRuns(worker, id, 2))[1]!;
      expectStartFailure(failed, id);
      expect(failed.outcome_reason).toContain("remote.git");
      const queued = await expectCatchUpQueued(worker, id, failedAfter, regularDue);
      await expectNothingMore(worker, id, 2, queued);
      expect(worker.agentInvocations()).toHaveLength(invocations);
      await expectRunsCli(worker, id, ["failed", "succeeded"]);

      await worker.stop();
      renameSync(`${worker.remote}.aside`, worker.remote);
      await runDue(worker, [id]);
      const recovered = (await waitForRuns(worker, id, 3))[2]!;
      expect(recovered.status, worker.tail()).toBe("succeeded");
      expect(recovered.origin).toBe("scheduled");
      expect(worker.agentInvocations()).toHaveLength(invocations + 1);
      await worker.waitFor("the lease to be released", () =>
        schedule(worker, id).lease_owner === null ? true : undefined,
      );
      expect(schedule(worker, id)).toMatchObject({
        catch_up_pending: 0,
        next_due_at: regularDue,
      });
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a catch-up that fails again queues nothing more, for a fetch failure and a missing prompt_file",
  async () => {
    const ids = ["unreachable", "no-prompt"];
    const worker = fixture([
      { id: "unreachable", cron: NEVER_CRON, prompt: PROMPT, openPr: false },
      {
        id: "no-prompt",
        cron: NEVER_CRON,
        prompt: PROMPT,
        promptFile: "prompts/missing.md",
        openPr: false,
      },
    ]);
    try {
      const regular = await startRegistered(worker, ids);
      await worker.stop();
      renameSync(worker.remote, `${worker.remote}.aside`);

      // One at a time: each occurrence must meet only its own cause.
      const causes = {
        unreachable: "remote.git",
        "no-prompt": "prompts/missing.md does not exist",
      };
      for (const [id, cause] of Object.entries(causes)) {
        if (id === "no-prompt") {
          await worker.stop();
          renameSync(`${worker.remote}.aside`, worker.remote);
        }
        const failedAfter = Date.now();
        await runDue(worker, [id]);
        const first = (await waitForRuns(worker, id, 1))[0]!;
        expectStartFailure(first, id);
        expect(first.outcome_reason).toContain(cause);
        await expectCatchUpQueued(worker, id, failedAfter, regular.get(id)!);

        await worker.stop();
        if (id === "unreachable") expect(existsSync(worker.remote)).toBe(false);
        await runDue(worker, [id]);
        const second = (await waitForRuns(worker, id, 2))[1]!;
        expectStartFailure(second, id);
        expect(second.outcome_reason).toContain(cause);
        await worker.waitForOutput(
          new RegExp(
            `\\[automation:${id}\\] [\\s\\S]*?; not retried until the next scheduled occurrence`,
          ),
          20_000,
          "the no-retry log line",
        );
        const settled = schedule(worker, id);
        expect(settled).toMatchObject({
          catch_up_pending: 0,
          lease_owner: null,
          next_due_at: regular.get(id)!,
        });
        await expectNothingMore(worker, id, 2, settled);
        await expectRunsCli(worker, id, ["failed", "failed"]);
      }
      expect(worker.agentInvocations()).toHaveLength(0);

      // Positive control: the same worker runs a job whose cause is now fixed.
      await worker.stop();
      const promptFile = join(worker.workspaceDir, "prompts/missing.md");
      mkdirSync(dirname(promptFile), { recursive: true });
      writeFileSync(promptFile, PROMPT);
      await runDue(worker, ["no-prompt"]);
      expect((await waitForRuns(worker, "no-prompt", 3))[2]?.status).toBe("succeeded");
      expect(worker.agentInvocations().map((invocation) => invocation.automation)).toEqual([
        "no-prompt",
      ]);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

function fixture(automations: WorkerAutomation[]): WorkerFixture {
  return new WorkerFixture({
    rootPrefix: "devintern-e2e-automation-start-",
    automations,
  });
}

/** Start the worker and return each schedule's regular next occurrence. */
async function startRegistered(worker: WorkerFixture, ids: string[]): Promise<Map<string, number>> {
  await worker.prepare();
  worker.start();
  await worker.waitForReady();
  return await worker.waitFor("every automation to have a schedule row", () => {
    const rows = worker.automationSchedules();
    return rows.length === ids.length
      ? new Map(rows.map((row) => [row.automation_id, row.next_due_at]))
      : undefined;
  });
}

/** (Re)start the worker with these cursors already due; other columns are untouched. */
async function runDue(worker: WorkerFixture, ids: string[]): Promise<void> {
  await worker.stop();
  const due = Date.now() - 1_000;
  for (const id of ids) worker.setScheduleNextDue(id, due);
  worker.start();
  await worker.waitForReady();
}

async function waitForRuns(
  worker: WorkerFixture,
  id: string,
  count: number,
): Promise<WorkerRunRecord[]> {
  return await worker.waitFor(
    `run ${count} of "${id}" to settle`,
    () => {
      const runs = worker.automationRuns(id).filter((run) => run.status !== "in_progress");
      return runs.length >= count ? runs : undefined;
    },
    45_000,
  );
}

function schedule(worker: WorkerFixture, id: string): WorkerAutomationSchedule {
  return worker.automationSchedules().find((row) => row.automation_id === id)!;
}

function expectStartFailure(run: WorkerRunRecord, id: string): void {
  expect(run.status).toBe("failed");
  expect(run.origin).toBe("scheduled");
  expect(run.automation_id).toBe(id);
  expect(run.outcome_reason).toStartWith("could not start: ");
}

async function expectCatchUpQueued(
  worker: WorkerFixture,
  id: string,
  failedAfter: number,
  regularDue: number,
): Promise<WorkerAutomationSchedule> {
  // The run row is written after the cursor, but the log line comes last.
  await worker.waitForOutput(
    new RegExp(`\\[automation:${id}\\] [\\s\\S]*?; retrying at \\d{4}-\\d\\d-\\d\\dT`),
    20_000,
    "the retry log line",
  );
  const row = schedule(worker, id);
  expect(row.catch_up_pending).toBe(1);
  expect(row.lease_owner).toBeNull();
  expect(row.next_due_at).toBeGreaterThanOrEqual(failedAfter + RETRY_DELAY_MS);
  expect(row.next_due_at).toBeLessThanOrEqual(Date.now() + RETRY_DELAY_MS + MAX_JITTER_MS);
  expect(row.next_due_at).toBeLessThan(regularDue);
  expect(worker.logs).toContain(`retrying at ${new Date(row.next_due_at).toISOString()}`);
  return row;
}

/** No further attempt and no moved cursor over a quiet period; the worker stays up. */
async function expectNothingMore(
  worker: WorkerFixture,
  id: string,
  runs: number,
  row: WorkerAutomationSchedule,
): Promise<void> {
  await Bun.sleep(QUIET_MS);
  expect(worker.running, worker.tail()).toBe(true);
  expect(worker.automationRuns(id)).toHaveLength(runs);
  expect(schedule(worker, id)).toEqual(row);
}

/** `worker runs --automation <id> --json` lists the runs, newest first. */
async function expectRunsCli(worker: WorkerFixture, id: string, statuses: string[]): Promise<void> {
  const result = await worker.runCli(["worker", "runs", "--automation", id, "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  const { runs } = JSON.parse(result.stdout) as {
    runs: Array<{ automationId: string; origin: string; status: string; outcomeReason?: string }>;
  };
  expect(runs.map((run) => run.status)).toEqual(statuses);
  for (const run of runs) {
    expect(run).toMatchObject({ automationId: id, origin: "scheduled" });
    if (run.status === "failed") expect(run.outcomeReason).toStartWith("could not start: ");
  }
}
