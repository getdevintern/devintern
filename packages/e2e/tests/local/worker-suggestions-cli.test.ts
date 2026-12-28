/**
 * `devintern worker suggestions` and `devintern worker add --suggestion <id>`,
 * as the agents that parse their JSON use them: listing, delegating once,
 * retrying with an idempotency key, and every documented refusal.
 *
 * `dashboard-run-suggestions.test.ts` covers the dashboard's own Delegate.
 * Production behavior under test (`packages/code/src/lib`):
 * `workspace/add-suggestion.ts`, `workspace/add-args.ts` and
 * `worker/dashboard-read-cli.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { holdAgents } from "../../helpers/agent-gate";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { REPORTED_ITEMS, SuggestionWorker } from "../../helpers/run-suggestions";
import type {
  OpenSuggestions,
  Suggestion,
  SuggestionRunDetail,
} from "../../helpers/run-suggestions";
import { cliPath } from "../../helpers/worker";
import { cliQueue, singleJson, waitForRunningRun } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);

interface Added {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  deduplicated: boolean;
}

interface Refusal {
  error: string;
  errorCode: string;
  nextSteps: Array<{ id: string; command?: string }>;
}

interface Scenario {
  context: SuggestionWorker;
  runId: number;
  /** The stored items: task (repo `second`), config, note, task (repo `fixture`). */
  items: [Suggestion, Suggestion, Suggestion, Suggestion];
  /** Let agents started after the automation run finish. */
  releaseAgents: () => void;
  /** Run a command that must succeed and return its stdout. */
  cli: (...args: string[]) => Promise<string>;
}

/** A running worker with one finished automation run; later agents are held. */
async function withOpenSuggestions(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const proxy = await startRecordingProxy();
  try {
    const context = await SuggestionWorker.create();
    const { worker } = context;
    try {
      Object.assign(worker.env, proxyEnvironment(proxy.url));
      const gate = holdAgents(worker);
      gate.release();
      await worker.prepare();
      await context.start();
      const run = await context.runAutomation();
      expect(run.status, worker.tail()).toBe("succeeded");
      context.stopReporting();
      rmSync(worker.env.E2E_AGENT_GATE!);

      const items = await context.suggestions(run.id);
      expect(items.map(({ kind, repo }) => [kind, repo])).toEqual([
        ["task", "second"],
        ["config", "fixture"],
        ["note", "fixture"],
        ["task", "fixture"],
      ]);
      await body({
        context,
        runId: run.id,
        items: items as Scenario["items"],
        releaseAgents: () => gate.release(),
        cli: (...args) =>
          checkedCommand([process.execPath, cliPath, ...args], worker.workspaceDir, worker.env),
      });
      expect(proxy.requests()).toEqual([]);
    } finally {
      await worker.dispose();
    }
  } finally {
    await proxy.close();
  }
}

/** `worker add` arguments that hand over one suggestion as reported. */
function addArgs(item: Suggestion, suggestionId: string = item.id): string[] {
  const task = ["--repo", item.repo!, "--title", item.title, "--body", item.body];
  return ["worker", "add", ...task, "--suggestion", suggestionId];
}

test.skipIf(!builtCli)(
  "worker suggestions lists what is open, and worker add --suggestion hands one over exactly once",
  async () => {
    await withOpenSuggestions(async ({ context, runId, items, releaseAgents, cli }) => {
      const { worker } = context;
      const [task] = items;
      const listed = async () =>
        JSON.parse(await cli("worker", "suggestions", "--json")) as OpenSuggestions;

      const before = await listed();
      expect(before.total).toBe(items.length);
      expect(before.suggestions).toMatchObject(items);
      expect(before).toEqual(await context.get<OpenSuggestions>("/api/suggestions"));
      const text = await cli("worker", "suggestions");
      for (const item of items) {
        const row = text.split("\n").find((line) => line.startsWith(`${item.id} `));
        for (const cell of [item.kind, item.repo!, "e2e-suggestions", item.title]) {
          expect(row, text).toContain(cell);
        }
      }
      expect(text).toContain("Showing 4 of 4 open suggestion(s).");

      const keyed = [...addArgs(task), "--idempotency-key", "handover-1", "--json"];
      const added = JSON.parse(await cli(...keyed)) as Added;
      expect(added).toEqual({
        id: expect.any(Number),
        taskKey: expect.any(String),
        repo: "second",
        status: "pending",
        deduplicated: false,
      });
      const { taskKey } = added;
      expect(worker.injectedRows()).toMatchObject([
        { id: added.id, task_key: taskKey, repo: "second", title: REPORTED_ITEMS[0]!.title },
      ]);

      // Linked and no longer open, for the CLI and the dashboard alike.
      const delegated = { status: "delegated", taskKey, actedBy: "local:add" };
      expect((await context.suggestions(runId))[0]).toMatchObject(delegated);
      expect((await context.cli(runId, true))[0]).toMatchObject(delegated);
      const open = await listed();
      expect(open.suggestions.map(({ id }) => id)).toEqual(items.slice(1).map(({ id }) => id));
      expect(open.total).toBe(items.length - 1);
      expect(await context.get<OpenSuggestions>("/api/suggestions")).toEqual(open);
      expect(await cli("worker", "suggestions")).not.toContain(task.title);

      // The held agent keeps the task active, which is when a retry deduplicates.
      await waitForRunningRun(worker, taskKey);
      expect(JSON.parse(await cli(...keyed)) as Added).toEqual({
        ...added,
        status: "running",
        deduplicated: true,
      });

      const expectConflict = async (args: string[]) => {
        const refused = await worker.runCli([...args, "--json"]);
        expect(refused.exitCode, refused.stderr).toBe(1);
        const body = singleJson<Refusal>(refused);
        expect(body).toMatchObject({
          error: `suggestion ${task.id} was already delegated as ${taskKey}`,
          errorCode: "conflict",
          nextSteps: [{ id: "list-suggestions" }],
        });
        expect(body.nextSteps[0]!.command).toContain("worker suggestions --json");
        expect(refused.stderr).toContain("No task was enqueued.");
        expect(worker.injectedRows().map((row) => row.task_key)).toEqual([taskKey]);
      };
      await expectConflict(addArgs(task));
      await expectConflict([...addArgs(task), "--idempotency-key", "handover-2"]);

      releaseAgents();
      const settled = await worker.waitForSettled(added.id);
      expect(settled.task.status, worker.tail()).toBe("done");
      expect(settled.runs).toHaveLength(1);
      const child = await context.get<SuggestionRunDetail>(`/api/runs/${settled.runs[0]!.id}`);
      expect(child.lineage.parent).toMatchObject({ runId, relation: "delegated" });
      // The work landed in the suggestion's repository, not the run's own.
      const branch = `feature/${taskKey}`;
      expect(await worker.branchFile(branch, "src/greeting.ts", "second")).toContain(
        "Hello, world!",
      );
      expect(await worker.remoteBranches()).not.toContain(branch);

      // A settled task frees its key, but the suggestion is not handed over again.
      await expectConflict([...addArgs(task), "--idempotency-key", "handover-1"]);
    });
  },
  240_000,
);

test.skipIf(!builtCli)(
  "worker add --suggestion refusals name the reason, exit 1, and queue nothing",
  async () => {
    await withOpenSuggestions(async ({ context, runId, items, cli }) => {
      const { worker } = context;
      const [other, config, note, task] = items;
      const dismissed = await context.act(other, "dismiss");
      expect(dismissed.status).toBe(200);
      const stored = await context.suggestions(runId);
      const unchanged = async () => {
        expect(worker.injectedRows()).toEqual([]);
        expect((await cliQueue(worker)).total).toBe(0);
        expect(await context.suggestions(runId)).toEqual(stored);
      };

      const refusals: Array<{ args: string[]; code: string; message: string; checked?: false }> = [
        {
          args: addArgs(task, `${runId}-99`),
          code: "not_found",
          message: `suggestion ${runId}-99 not found on run ${runId}`,
        },
        {
          args: addArgs(task, "999999-0"),
          code: "not_found",
          message: "suggestion 999999-0 not found on run 999999",
        },
        ...[config, note].map((item) => ({
          args: addArgs(item),
          code: "invalid_arguments",
          message: `only task suggestions can be delegated (this one is a ${item.kind})`,
        })),
        {
          args: addArgs(other),
          code: "conflict",
          message: `suggestion ${other.id} is dismissed; reopen it first`,
        },
        // Refused while parsing, before the suggestion is looked up.
        {
          args: addArgs(task, "latest"),
          code: "invalid_arguments",
          message: "--suggestion requires a suggestion id like 3071-0.",
          checked: false,
        },
        {
          args: ["worker", "add", "--resume", "local-some-task", "--suggestion", task.id],
          code: "invalid_arguments",
          message: "--resume re-queues the existing task; drop --suggestion.",
          checked: false,
        },
        {
          args: [...addArgs(task), "--body-file", "brief.md"],
          code: "invalid_arguments",
          message: "--body and --body-file are mutually exclusive.",
          checked: false,
        },
      ];
      for (const { args, code, message, checked } of refusals) {
        const refused = await worker.runCli([...args, "--json"]);
        expect(refused.exitCode, `${message}\n${refused.stderr}`).toBe(1);
        const body = singleJson<Refusal>(refused);
        expect(body).toMatchObject({ error: message, errorCode: code });
        expect(refused.stderr).toContain(`❌ ${message}`);
        if (checked !== false) {
          expect(refused.stderr).toContain("No task was enqueued.");
          expect(body.nextSteps.map(({ id }) => id)).toEqual(["list-suggestions"]);
        }
        await unchanged();
      }
      // Without --json the reason is on stderr, and nothing claims a task was queued.
      const text = await worker.runCli(addArgs(task, `${runId}-99`));
      expect(text.exitCode).toBe(1);
      expect(text.stdout).not.toContain("Enqueued");
      expect(text.stderr).toContain(`❌ suggestion ${runId}-99 not found on run ${runId}`);
      await unchanged();

      expect(await cli("worker", "add", "--help")).toMatch(
        /--suggestion <id>[\s\S]*devintern worker suggestions/,
      );
      expect(await cli("worker", "suggestions", "--help")).toContain(
        "Usage: devintern worker suggestions [--json]",
      );

      // Positive control: the same arguments with the valid id queue a task.
      const added = JSON.parse(await cli(...addArgs(task), "--json")) as Added;
      expect(added).toMatchObject({ repo: "fixture", deduplicated: false });
      expect(worker.injectedRows().map((row) => row.task_key)).toEqual([added.taskKey]);
      expect((await context.suggestions(runId))[3]).toMatchObject({
        status: "delegated",
        taskKey: added.taskKey,
      });
    });
  },
  240_000,
);
