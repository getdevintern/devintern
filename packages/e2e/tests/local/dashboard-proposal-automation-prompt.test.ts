/**
 * Applying an `automation_prompt` proposal over the dashboard API of a running
 * worker: the automation's prompt file is replaced, and only that file.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `proposals/automation-prompt.ts`, `proposals/apply.ts`, `assistant/routes.ts`
 * and the MCP tools `get_automation_prompt` and
 * `propose_automation_prompt_change`.
 */

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { ProposalWorker } from "../../helpers/dashboard-proposals";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const ORIGINAL = "Change the greeting to Hello, world! E2EPROMPTMARKERORIGINAL\n";
const PROPOSED = "Change the greeting to Hello, world! and run bun test. E2EPROMPTMARKERPROPOSED\n";
const HAND_EDIT = "Edited by hand. E2EPROMPTMARKERHAND\n";
const OUTSIDE_REFUSAL = "does not resolve to a file inside the workspace home's prompts/ directory";

const started: ProposalWorker[] = [];
afterEachCleanup(async () => {
  for (const proposals of started.splice(0)) await proposals.dispose();
});

cliTest(
  "e2e-dashboard-proposal-automation-prompt: Apply replaces the prompt file for the next run; hand edits and files outside prompts/ stay untouched",
  async () => {
    let promptLog = "";
    const automation = (id: string, promptFile: string) => ({
      id,
      cron: "0 0 1 1 *",
      prompt: "",
      promptFile,
      openPr: false,
    });
    const proposals = await ProposalWorker.create({
      automations: [
        automation("nightly", "prompts/nightly.md"),
        automation("outside", "outside.md"),
        automation("linked", "prompts/linked.md"),
      ],
      afterPrepare: ({ workspaceDir, env, root }) => {
        mkdirSync(join(workspaceDir, "prompts"));
        writeFileSync(join(workspaceDir, "prompts/nightly.md"), ORIGINAL);
        writeFileSync(join(workspaceDir, "outside.md"), ORIGINAL);
        symlinkSync("../outside.md", join(workspaceDir, "prompts/linked.md"));
        promptLog = join(root, "agent-prompts.txt");
        env.E2E_AGENT_PROMPT_FILE = promptLog;
      },
    });
    started.push(proposals);
    await proposals.start();
    const { worker } = proposals;
    const read = (path: string) => readFileSync(join(worker.workspaceDir, path), "utf8");
    const propose = async (text: string) => {
      const current = await proposals.tool<{ baseHash: string }>("get_automation_prompt", {
        automationId: "nightly",
      });
      return proposals.propose("propose_automation_prompt_change", {
        automationId: "nightly",
        text,
        baseHash: current.baseHash,
        rationale: "e2e",
      });
    };

    // The hash is right, so only the location can be what refuses these.
    for (const automationId of ["outside", "linked"]) {
      const refused = await proposals.tool<{ ok: boolean; errors?: string[] }>(
        "propose_automation_prompt_change",
        {
          automationId,
          text: PROPOSED,
          baseHash: createHash("sha256").update(ORIGINAL).digest("hex"),
          rationale: "e2e",
        },
      );
      expect(refused.ok).toBe(false);
      expect(refused.errors?.join(" ")).toContain(OUTSIDE_REFUSAL);
    }
    expect(read("outside.md")).toBe(ORIGINAL);

    const id = await propose(PROPOSED);
    expect(read("prompts/nightly.md")).toBe(ORIGINAL);
    const applied = await proposals.decide(id, "apply");
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body).toMatchObject({
      status: "applied",
      detail: { path: "prompts/nightly.md", automationIds: ["nightly"] },
    });
    expect(read("prompts/nightly.md")).toBe(PROPOSED);

    const run = await proposals.propose("propose_run_automation", { automationId: "nightly" });
    expect((await proposals.decide(run, "apply")).status).toBe(200);
    const settled = await worker.waitForAutomationRun("nightly");
    expect(settled.status, worker.tail()).toBe("succeeded");
    const prompt = readFileSync(promptLog, "utf8");
    expect(prompt).toContain(PROPOSED.trim());
    expect(prompt).not.toContain("E2EPROMPTMARKERORIGINAL");

    const stale = await propose(`${PROPOSED}One more line.\n`);
    writeFileSync(join(worker.workspaceDir, "prompts/nightly.md"), HAND_EDIT);
    const conflict = await proposals.decide(stale, "apply");
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(409);
    expect(conflict.body.status).toBe("conflict");
    expect(conflict.body.message).toContain("prompts/nightly.md changed since");
    expect(read("prompts/nightly.md")).toBe(HAND_EDIT);
    expect((await proposals.show(stale)).status).toBe("pending");

    // The file becomes a symlink out of prompts/ after the proposal was stored.
    // The target has the proposed-against text, so the hash check would pass.
    const swapped = await propose(`${HAND_EDIT}One more line.\n`);
    writeFileSync(join(worker.workspaceDir, "outside.md"), HAND_EDIT);
    rmSync(join(worker.workspaceDir, "prompts/nightly.md"));
    symlinkSync("../outside.md", join(worker.workspaceDir, "prompts/nightly.md"));
    const escaped = await proposals.decide(swapped, "apply");
    expect(escaped.status, JSON.stringify(escaped.body)).toBe(422);
    expect(escaped.body.error).toContain(OUTSIDE_REFUSAL);
    expect(read("outside.md")).toBe(HAND_EDIT);
  },
  120_000,
);
