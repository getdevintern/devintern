/**
 * Follow-up suggestions of an automation run, from the agent's report to a
 * delegated task, through the built CLI and the worker-embedded dashboard,
 * and their counts in the runs list.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `agent/run-suggestions.ts` (parse), `task/implementation-stage.ts` and
 * `agent/implementation-report.ts` (record from the trimmed report),
 * `state/run-suggestions.ts` (store and transitions) and
 * `observability/dashboard-run-suggestions.ts` with `dashboard-tasks.ts`
 * (dismiss, reopen, delegate).
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  REPORTED_ITEMS,
  REPORT_TAIL_SENTINEL,
  SUGGESTIONS_START,
  SuggestionWorker,
} from "../../helpers/run-suggestions";
import type {
  OpenSuggestions,
  Suggestion,
  SuggestionRunDetail,
} from "../../helpers/run-suggestions";
import { cliPath } from "../../helpers/worker";
import { cliRunList } from "../../helpers/worker-cli-state";
import type { CliRun } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);

/** The valid reported items as they should be stored for `runId`. */
function expectedItems(runId: number): Suggestion[] {
  // The id keeps the index in the block, so the dropped item leaves a gap.
  return [0, 2, 3, 4].map((index) => {
    const { repo, ...item } = REPORTED_ITEMS[index]!;
    return {
      ...item,
      runId,
      id: `${runId}-${index}`,
      // No repo, or an unregistered one, means the run's repo.
      repo: repo === "second" ? "second" : "fixture",
      status: "open",
    };
  });
}

/** The run's `delivered` counts in `GET /api/runs`, which `worker runs --json` must repeat. */
async function delivered(context: SuggestionWorker, runId: number) {
  const { runs } = await context.get<{ runs: CliRun[] }>("/api/runs");
  const run = runs.find(({ id }) => id === runId);
  expect(run).toBeDefined();
  const cliRun = (await cliRunList(context.worker)).runs.find(({ id }) => id === runId);
  expect(cliRun?.delivered).toEqual(run?.delivered);
  return run?.delivered;
}

/** Run a test body against a started worker with one finished suggestion run. */
async function withSuggestionRun(
  body: (context: SuggestionWorker, runId: number, items: Suggestion[]) => Promise<void>,
): Promise<void> {
  const context = await SuggestionWorker.create();
  try {
    await context.worker.prepare();
    await context.start();
    const run = await context.runAutomation();
    expect(run.status, context.worker.tail()).toBe("succeeded");
    context.stopReporting();
    await body(context, run.id, await context.suggestions(run.id));
  } finally {
    await context.worker.dispose();
  }
}

test.skipIf(!builtCli)(
  "an automation run's suggestions are stored from a trimmed report and read by API and CLI",
  async () => {
    const context = await SuggestionWorker.create();
    const { worker } = context;
    const prompts = () => readFileSync(worker.env.E2E_AGENT_PROMPT_FILE!, "utf8");
    try {
      await worker.prepare();
      await context.start();
      const run = await context.runAutomation();
      expect(run.status, worker.tail()).toBe("succeeded");
      expect(prompts()).toContain(SUGGESTIONS_START);

      const expected = expectedItems(run.id);
      expect(await context.suggestions(run.id), worker.tail()).toEqual(expected);
      expect(await context.cli(run.id, true)).toEqual(expected);
      expect(await delivered(context, run.id)).toEqual({ suggestions: expected.length });
      const open = await context.get<OpenSuggestions>("/api/suggestions");
      expect(open).toEqual({
        total: expected.length,
        suggestions: expected.map((item) => ({
          ...item,
          automationId: run.automation_id!,
          startedAt: run.started_at,
        })),
      });

      const detail = await context.get<SuggestionRunDetail>(`/api/runs/${run.id}`);
      expect(detail.suggestions).toEqual(expected);
      // Stage detail is a JSON string in the response.
      const stored = detail.stages
        .map((stage) => JSON.parse(stage.detail ?? "{}") as { report?: string; briefing?: string })
        .find((parsed) => parsed.report);
      // The excerpt really was cut before the end of the report (and the block).
      expect(stored?.report).toHaveLength(10_000);
      expect(stored?.report).not.toContain(REPORT_TAIL_SENTINEL);
      expect(stored?.briefing).toContain(REPORT_TAIL_SENTINEL);
      expect(JSON.stringify(detail.stages)).not.toContain("devintern:suggestions");

      // An ad-hoc task printing the same block: it is not asked for suggestions.
      const promptsBefore = prompts().length;
      const task = await worker.addTask({ title: "Ad-hoc greeting", body: "Change the greeting." });
      const settled = await worker.waitForSettled(task.id);
      expect(settled.task.status, worker.tail()).toBe("done");
      const adHocPrompt = prompts().slice(promptsBefore);
      expect(adHocPrompt).toContain("devintern:summary:start");
      expect(adHocPrompt).not.toContain(SUGGESTIONS_START);
      // Observed (unconfirmed intent): a block it prints anyway is stored too.
      const adHocRun = settled.runs.at(-1)!;
      expect((await context.suggestions(adHocRun.id)).map((item) => item.title)).toEqual(
        expected.map((item) => item.title),
      );
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

test.skipIf(!builtCli)(
  "delegating a task suggestion queues one linked task, once",
  async () => {
    await withSuggestionRun(async (context, runId, items) => {
      const { worker } = context;
      const [, config, note, task] = items as [Suggestion, Suggestion, Suggestion, Suggestion];

      // Refusals first; the accepted delegation below is their positive control.
      expect((await context.delegate(note, "note")).status).toBe(400);
      expect((await context.delegate(config, "config")).status).toBe(400);
      expect((await context.delegate(task, "unknown", `${runId}-99`)).status).toBe(404);
      expect(worker.injectedRows()).toEqual([]);

      const delegated = await context.delegate(task, "first");
      expect(delegated.status, JSON.stringify(delegated.body)).toBe(201);
      const taskKey = delegated.body.taskKey!;
      expect(delegated.body.suggestion).toMatchObject({ status: "delegated", taskKey });

      const again = await context.delegate(task, "second");
      expect(again).toEqual({
        status: 409,
        body: { error: `suggestion ${task.id} was already delegated as ${taskKey}` },
      });
      expect(worker.injectedRows().map((row) => row.task_key)).toEqual([taskKey]);

      const settled = await worker.waitForSettled(worker.injectedRows()[0]!.id);
      expect(settled.task.status, worker.tail()).toBe("done");
      expect(settled.runs).toHaveLength(1);
      expect((await context.suggestions(runId)).find((item) => item.id === task.id)).toMatchObject({
        status: "delegated",
        taskKey,
        actedBy: "dashboard:local",
      });
      const parent = await context.get<SuggestionRunDetail>(`/api/runs/${runId}`);
      expect(parent.lineage.spawned).toContainEqual(
        expect.objectContaining({ kind: "delegated_task", taskKey }),
      );
      expect(await delivered(context, runId)).toEqual({ tasks: 1, suggestions: items.length });
      const child = await context.get<SuggestionRunDetail>(`/api/runs/${settled.runs[0]!.id}`);
      expect(child.lineage.parent).toMatchObject({ runId, relation: "delegated" });
      expect(child.suggestions).toEqual([]);
      expect(await delivered(context, settled.runs[0]!.id)).toBeUndefined();
    });
  },
  180_000,
);

test.skipIf(!builtCli)(
  "dismiss and reopen gate delegation, and the states survive a worker restart",
  async () => {
    await withSuggestionRun(async (context, runId, items) => {
      const { worker } = context;
      const [other, , note, task] = items as [Suggestion, Suggestion, Suggestion, Suggestion];

      const dismissed = await context.act(task, "dismiss");
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.suggestion).toMatchObject({ status: "dismissed" });
      expect(await context.delegate(task, "while-dismissed")).toEqual({
        status: 409,
        body: { error: `suggestion ${task.id} is dismissed; reopen it first` },
      });
      expect(worker.injectedRows()).toEqual([]);

      const reopened = await context.act(task, "reopen");
      expect(reopened.body.suggestion).toEqual(task);
      const delegated = await context.delegate(task, "after-reopen");
      expect(delegated.status, JSON.stringify(delegated.body)).toBe(201);
      const taskKey = delegated.body.taskKey!;
      const settled = await worker.waitForSettled(worker.injectedRows()[0]!.id);
      expect(settled.task.status, worker.tail()).toBe("done");

      for (const action of ["dismiss", "reopen"] as const) {
        expect(await context.act(task, action)).toEqual({
          status: 409,
          body: { error: "this suggestion was already delegated as a task" },
        });
      }
      expect((await context.act(note, "dismiss")).status).toBe(200);

      // Only the open ones are listed across runs.
      const open = await context.get<OpenSuggestions>("/api/suggestions");
      expect(open.total).toBe(2);
      expect(open.suggestions.map((item) => item.id)).not.toContain(task.id);
      expect(open.suggestions.map((item) => item.id)).not.toContain(note.id);

      const before = await context.suggestions(runId);
      expect(before.map((item) => item.status)).toEqual(["open", "open", "dismissed", "delegated"]);
      await worker.stop();
      await context.start();

      expect(await context.suggestions(runId)).toEqual(before);
      expect(await context.cli(runId, true)).toEqual(before);
      const text = await context.cli(runId, false);
      expect(text).toContain(`${other.id}  [task] open repo=second  ${other.title}`);
      expect(text).toContain(`${note.id}  [note] dismissed repo=fixture  ${note.title}`);
      expect(text).toContain(
        `${task.id}  [task] delegated repo=fixture task=${taskKey}  ${task.title}`,
      );
    });
  },
  180_000,
);

test.skipIf(!builtCli)(
  "worker add --suggestion closes the stored suggestion for every surface",
  async () => {
    await withSuggestionRun(async (context, runId, items) => {
      const { worker } = context;
      const task = items[3]!;
      const listed = async () => {
        const result = await worker.runCli(["worker", "suggestions", "--json"]);
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(result.stdout) as OpenSuggestions;
      };
      expect(await listed()).toEqual(await context.get<OpenSuggestions>("/api/suggestions"));

      const args = [
        "worker",
        "add",
        "--repo",
        task.repo!,
        "--title",
        task.title,
        "--body",
        task.body,
      ];
      const added = await worker.runCli([...args, "--suggestion", task.id, "--json"]);
      expect(added.exitCode, added.stderr).toBe(0);
      const { id, taskKey } = JSON.parse(added.stdout) as { id: number; taskKey: string };

      const open = await context.get<OpenSuggestions>("/api/suggestions");
      expect(open.total).toBe(items.length - 1);
      expect(open.suggestions.map((item) => item.id)).not.toContain(task.id);
      expect(await listed()).toEqual(open);
      expect((await context.suggestions(runId)).find((item) => item.id === task.id)).toMatchObject({
        status: "delegated",
        taskKey,
        actedBy: "local:add",
      });

      const again = await worker.runCli([...args, "--suggestion", task.id, "--json"]);
      expect(again.exitCode).toBe(1);
      expect(JSON.parse(again.stdout)).toMatchObject({ errorCode: "conflict" });
      expect(worker.injectedRows().map((row) => row.task_key)).toEqual([taskKey]);

      const settled = await worker.waitForSettled(id);
      expect(settled.task.status, worker.tail()).toBe("done");
      const child = await context.get<SuggestionRunDetail>(`/api/runs/${settled.runs[0]!.id}`);
      expect(child.lineage.parent).toMatchObject({ runId, relation: "delegated" });
    });
  },
  180_000,
);
