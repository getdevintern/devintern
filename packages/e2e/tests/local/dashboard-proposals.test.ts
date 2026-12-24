/**
 * Applying and discarding assistant proposals over
 * `POST /api/assistant/proposals/:id/apply|discard` on a running worker's
 * embedded dashboard. The proposals come from `devintern mcp`; no chat starts.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `assistant/routes.ts` (`proposalAction`), `assistant/proposal-actions.ts`
 * (response bodies, edits, idempotency), `proposals/apply.ts` and
 * `proposals/apply-config.ts` (conflict check, wait for the worker's reload).
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import {
  PROPOSED_AUTOMATION_ID as AUTOMATION_ID,
  ProposalWorker,
} from "../../helpers/dashboard-proposals";
import { containsSecret } from "../../helpers/notification-delivery";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixtureOptions } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Longer than two drains of the fixture's 1s injected-task interval. */
const QUIET_MS = 2_500;
const ORIGINAL_MARKER = "E2EPROMPTMARKERORIGINAL";
const EDITED_MARKER = "E2EPROMPTMARKEREDITED";
const DISCARDED_MARKER = "E2EPROMPTMARKERDISCARDED";
const FAKE_SECRET = "e2e-fake/secret+not a real token-51c9";

const started: ProposalWorker[] = [];

afterEachCleanup(async () => {
  const results = await Promise.allSettled(started.splice(0).map((item) => item.dispose()));
  for (const result of results) if (result.status === "rejected") throw result.reason;
});

async function startProposals(
  options: WorkerFixtureOptions = {},
  configure: (proposals: ProposalWorker) => void = () => undefined,
): Promise<ProposalWorker> {
  const proposals = await ProposalWorker.create(options);
  started.push(proposals);
  configure(proposals);
  await proposals.start();
  return proposals;
}

cliTest(
  "e2e-dashboard-proposal-task-apply: an edited task proposal is queued and run once; a discarded one never is",
  async () => {
    const proposals = await startProposals();
    const { worker } = proposals;
    const propose = (title: string, marker: string) =>
      proposals.propose("propose_task", {
        repo: worker.repoName,
        title,
        body: `Change the greeting to Hello, world! and run bun test. ${marker}`,
      });
    const kept = await propose("Proposed greeting", ORIGINAL_MARKER);
    const dropped = await propose("Proposed greeting to drop", DISCARDED_MARKER);
    expect(worker.injectedRows()).toEqual([]);

    // Half an edit is refused before the proposal is claimed.
    const partial = await proposals.decide(kept, "apply", { title: "Only a title" });
    expect(partial).toEqual({
      status: 400,
      body: { error: "title and body must both be strings" },
    });
    expect((await proposals.show(kept)).status).toBe("pending");
    expect(worker.injectedRows()).toEqual([]);

    const edited = {
      title: "Edited greeting",
      body: `Change the greeting to Hello, world! and run bun test. ${EDITED_MARKER}`,
    };
    const applied = await proposals.decide(kept, "apply", edited);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.status).toBe("enqueued");
    const taskKey = applied.body.detail?.taskKey as string;
    expect(taskKey).toStartWith("local-");
    expect(applied.body.message).toContain(taskKey);
    const row = worker.findInjectedTask({ taskKey });
    expect(row).toMatchObject({ ...edited, repo: worker.repoName, actor: "dashboard:local" });

    // A repeat, even with other edits, answers with the stored result.
    expect(await proposals.decide(kept, "apply", { title: "Again", body: "Again" })).toEqual(
      applied,
    );

    const discarded = { status: 200, body: { status: "discarded" } };
    expect(await proposals.decide(dropped, "discard")).toEqual(discarded);
    expect(await proposals.decide(dropped, "discard")).toEqual(discarded);
    const refused = await proposals.decide(dropped, "apply");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("is discarded; only a pending proposal can be applied");

    const settled = await worker.waitForSettled(row!.id);
    expect(settled.task.status, worker.tail()).toBe("done");
    expect(await proposals.decide(kept, "apply")).toEqual(applied);

    // Quiet period: neither the repeats nor the discarded proposal start work.
    await Bun.sleep(QUIET_MS);
    expect(worker.injectedRows().map((item) => item.task_key)).toEqual([taskKey]);
    expect(worker.runRecords().map((run) => run.task_key)).toEqual([taskKey]);
    const invocations = worker.agentInvocations();
    expect(invocations.map((item) => item.mode)).toEqual(["implement"]);
    expect([...new Set(invocations[0]!.promptMarkers)]).toEqual([EDITED_MARKER]);

    expect(await proposals.show(kept)).toMatchObject({
      kind: "task",
      status: "applied",
      outcome: { state: "applied", decidedBy: "dashboard:local", taskKey },
      result: { summary: applied.body.message, detail: { taskKey } },
    });
    const droppedView = await proposals.show(dropped);
    expect(droppedView).toMatchObject({ status: "discarded", outcome: { state: "discarded" } });
    expect(droppedView.result).toBeUndefined();
  },
  120_000,
);

cliTest(
  "e2e-dashboard-proposal-config-apply: the running worker confirms an applied config; a hand-edited file is a conflict",
  async () => {
    const proposals = await startProposals({
      repoTomlExtra: { fixture: `[repos.env]\nE2E_FAKE_TOKEN = ${JSON.stringify(FAKE_SECRET)}` },
    });
    const { worker } = proposals;
    const before = proposals.workspaceToml;
    const startup = await proposals.waitForAppliedConfig();

    const edit = await proposals.proposeConfigEdit(
      "max_concurrency = 1\n",
      "max_concurrency = 2\n",
    );
    expect(proposals.workspaceToml).toBe(before);
    const applied = await proposals.decide(edit, "apply");
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    // `reload: "applied"` is the worker's own reload record for the written hash.
    expect(applied.body).toMatchObject({ status: "applied", detail: { reload: "applied" } });
    // The placeholder MCP served is written back as the real value.
    const written = before.replace("max_concurrency = 1\n", "max_concurrency = 2\n");
    expect(proposals.workspaceToml).toBe(written);
    const reloaded = await proposals.waitForAppliedConfig(startup.appliedConfig!.appliedAt);
    expect(reloaded.config?.workspace.execution.maxConcurrency).toBe(2);
    await worker.waitForOutput(/\[config\] Reloaded /, 10_000, "config reload log");

    const stale = await proposals.proposeConfigEdit(
      "max_concurrency = 2\n",
      "max_concurrency = 3\n",
    );
    const handEdited = `${written}\n# edited by hand\n`;
    proposals.workspaceToml = handEdited;
    // Applying again answers from the store and does not write the file.
    expect(await proposals.decide(edit, "apply")).toEqual(applied);
    const conflict = await proposals.decide(stale, "apply");
    expect(conflict.status).toBe(409);
    expect(conflict.body.status).toBe("conflict");
    expect(conflict.body.message).toContain("workspace.toml changed since this proposal was made");
    expect(proposals.workspaceToml).toBe(handEdited);
    expect(await proposals.show(stale)).toMatchObject({
      status: "pending",
      outcome: { state: "failed", error: conflict.body.message },
    });

    // The worker runs on with the hand-edited file and still takes work.
    await proposals.waitForAppliedConfig(reloaded.appliedConfig!.appliedAt);
    const task = await worker.addTask({
      title: "After the conflict",
      body: "Change the greeting.",
    });
    expect((await worker.waitForSettled(task.id)).task.status, worker.tail()).toBe("done");

    // Booleans, so a failure cannot print the value.
    expect(proposals.clientOutput.includes("__DEVINTERN_SECRET_1__")).toBe(true);
    expect(containsSecret(proposals.clientOutput, [FAKE_SECRET])).toBe(false);
  },
  120_000,
);

cliTest(
  "e2e-dashboard-proposal-run-automation: Apply starts one manual run; a busy automation leaves the proposal pending",
  async () => {
    let gate = "";
    const proposals = await startProposals({}, ({ worker }) => {
      gate = join(worker.root, "agent-gate");
      worker.env.E2E_AGENT_GATE = gate;
    });
    const { worker } = proposals;
    const runs = () => worker.automationRuns(AUTOMATION_ID);
    const propose = () =>
      proposals.propose("propose_run_automation", { automationId: AUTOMATION_ID });
    const first = await propose();
    const second = await propose();
    expect(runs()).toEqual([]);

    const startedBody = {
      status: "started",
      message: `Started a manual run of automation "${AUTOMATION_ID}".`,
      detail: { automationId: AUTOMATION_ID },
    };
    const applied = await proposals.decide(first, "apply");
    expect(applied).toEqual({ status: 200, body: startedBody });

    // The gate holds the agent, so the run stays open for the next two calls.
    await worker.waitFor("the gated agent", () => worker.agentInvocations()[0]);
    expect(runs().map((run) => [run.origin, run.status])).toEqual([["manual", "in_progress"]]);
    expect(await proposals.decide(first, "apply")).toEqual(applied);
    const busy = await proposals.decide(second, "apply");
    expect(busy).toEqual({
      status: 422,
      body: {
        error: `automation "${AUTOMATION_ID}" already has a run in progress (run ${runs()[0]!.id}); wait for it to finish`,
      },
    });
    expect(await proposals.show(second)).toMatchObject({
      status: "pending",
      lastError: busy.body.error,
      outcome: { state: "failed" },
    });

    writeFileSync(gate, "");
    const run = await worker.waitForAutomationRun(AUTOMATION_ID);
    expect(run.status, worker.tail()).toBe("succeeded");
    expect(await proposals.decide(first, "apply")).toEqual(applied);
    // Quiet period: neither the repeat nor the refused proposal starts a run.
    await Bun.sleep(QUIET_MS);
    expect(runs().map((item) => item.id)).toEqual([run.id]);
    expect(worker.agentInvocations()).toEqual([{ mode: "implement", automation: AUTOMATION_ID }]);

    // The refused proposal was kept, and can be applied now.
    expect(await proposals.decide(second, "apply")).toEqual(applied);
    const settled = await worker.waitFor("the second manual run", () => {
      const later = runs()[1];
      return later && later.status !== "in_progress" ? later : undefined;
    });
    expect([settled.origin, settled.status], worker.tail()).toEqual(["manual", "succeeded"]);
    expect(runs()).toHaveLength(2);
    expect(await proposals.show(second)).toMatchObject({
      kind: "run_automation",
      status: "applied",
      outcome: { state: "applied", decidedBy: "dashboard:local" },
    });
  },
  120_000,
);
