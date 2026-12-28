/**
 * `[assistant] auto_apply = true` on a running worker: a chat turn's config
 * proposal applies on its own only when every setting it changes is on the
 * allowlist; everything else waits for a person.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `assistant/service.ts` (`handleEvent`) and `proposals/sensitive-config.ts`
 * (`autoApplyHoldReason`). Documented in `docs/code/dashboard-assistant.md`.
 *
 * `workspace.toml` holds a random fake credential, so whole-file comparisons
 * are booleans: a failure must not print the file.
 */

import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { AssistantChatFixture } from "../../helpers/assistant-chat";
import type { ChatScript } from "../../helpers/assistant-chat";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { containsSecret } from "../../helpers/notification-delivery";
import { unixSocketSkipReason } from "../../helpers/unix-socket";
import { cliPath } from "../../helpers/worker";

const builtCli = existsSync(cliPath);
// Every turn that reaches the harness starts the MCP bridge on a Unix socket.
const skipReason = await unixSocketSkipReason();
if (skipReason) console.warn(`Skipping assistant auto-apply turns: ${skipReason}`);
const turns = test.skipIf(!builtCli || skipReason !== undefined);

const CHAT = "chat-auto";
const ALLOWED_EDIT: [string, string] = ["max_concurrency = 1\n", "max_concurrency = 2\n"];

let fixture: AssistantChatFixture | undefined;
afterEachCleanup(async () => {
  const current = fixture;
  fixture = undefined;
  await current?.dispose();
});

async function start(script: ChatScript): Promise<AssistantChatFixture> {
  fixture = await AssistantChatFixture.start(script, { assistantToml: "auto_apply = true" });
  return fixture;
}

/** Run the next scripted turn to its end and return the card it stored. */
async function propose(chat: AssistantChatFixture) {
  const chunks = await (await chat.send(CHAT, "Please propose it.")).finish();
  expect(chunks.at(-1)?.type).toBe("finish");
  return { ...(await chat.latestCard(CHAT)), chunks };
}

const apply = (chat: AssistantChatFixture, id: string) =>
  chat.post(`/api/assistant/proposals/${id}/apply`);

turns(
  "e2e-dashboard-auto-apply-allowed: an allowlisted change is applied once, without a click",
  async () => {
    const chat = await start([{ text: "Proposing. ", proposeConfig: ALLOWED_EDIT }]);
    const before = chat.workspaceToml;
    const startup = await chat.waitForAppliedConfig();
    expect(startup.maxConcurrency).toBe(1);

    const card = await propose(chat);
    // Only that line changed, and the credential MCP hid is still in place.
    const written = before.replace(...ALLOWED_EDIT);
    expect(written === before).toBe(false);
    expect(chat.workspaceToml === written).toBe(true);
    expect(card.type).toBe("tool-proposeConfigChange");
    // `reload: "applied"` is the running worker's own record for the written file.
    expect(card.output).toMatchObject({
      status: "applied",
      autoApplied: true,
      detail: { reload: "applied" },
    });
    const shown = await chat.proposal(card.id);
    expect(shown).toMatchObject({
      kind: "workspace_config",
      status: "applied",
      outcome: { state: "applied", decidedBy: "dashboard:local (auto-apply)", reload: "applied" },
    });
    const reloaded = await chat.waitForAppliedConfig(startup.appliedAt);
    expect(reloaded.maxConcurrency).toBe(2);

    // With the original text back, a second write would pass the conflict check
    // and show up. Applying by hand answers from the store instead.
    chat.workspaceToml = before;
    expect((await chat.waitForAppliedConfig(reloaded.appliedAt)).maxConcurrency).toBe(1);
    const again = await apply(chat, card.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      status: "applied",
      message: shown.result!.summary,
    });
    expect(chat.workspaceToml === before).toBe(true);
    expect((await chat.proposal(card.id)).outcome).toEqual(shown.outcome);
    await chat.assertContained();
  },
  120_000,
);

turns(
  "e2e-dashboard-auto-apply-held: a change outside the allowlist waits for a person, also when mixed",
  async () => {
    const newSecret = `e2e/${crypto.randomUUID()}+replacement`;
    const held: Array<{ setting: string; edit: [string, string] }> = [
      {
        setting: "repos[fixture].env.E2E_API_TOKEN",
        edit: ["__DEVINTERN_SECRET_1__", newSecret],
      },
      { setting: "repos[fixture].remote", edit: ['remote = "', 'remote = "/e2e-moved'] },
      {
        setting: "workspace.auto_merge",
        edit: ["[workspace]\n", "[workspace]\nauto_merge = true\n"],
      },
      // Mixed: `max_concurrency` alone would be applied.
      {
        setting: "workspace.execution.max_concurrency_per_repo",
        edit: [
          "max_concurrency = 1\nmax_concurrency_per_repo = 1\n",
          "max_concurrency = 2\nmax_concurrency_per_repo = 2\n",
        ],
      },
      {
        setting: "assistant.max_concurrent_turns",
        edit: ["auto_apply = true\n", "auto_apply = true\nmax_concurrent_turns = 3\n"],
      },
    ];
    const chat = await start(
      held.map(({ edit }) => ({ text: "Proposing. ", proposeConfig: edit })),
    );
    const before = chat.workspaceToml;
    const writtenAt = () => statSync(join(chat.worker.workspaceDir, "workspace.toml")).mtimeMs;
    const untouched = writtenAt();
    const startup = await chat.waitForAppliedConfig();

    const ids: string[] = [];
    for (const { setting } of held) {
      const card = await propose(chat);
      expect(chat.workspaceToml === before, `${setting} was written`).toBe(true);
      const reply = JSON.stringify([card.output, card.chunks, await chat.messages(CHAT)]);
      expect(containsSecret(reply, [newSecret]), "the proposed credential leaked").toBe(false);
      chat.assertNoLeak();
      // The whole text: it names the held setting and carries no value.
      expect(card.output).toEqual({
        error:
          `it changes settings auto-apply may not change (${setting}), so it waits for a person. ` +
          "Review the diff and click Apply if you want it.",
        autoApplied: true,
      });
      const shown = await chat.proposal(card.id);
      expect(shown).toMatchObject({ status: "pending", outcome: { state: "pending" } });
      expect(containsSecret(JSON.stringify(shown), [newSecret])).toBe(false);
      ids.push(card.id);
    }
    // Not even rewritten with the same bytes.
    expect(writtenAt()).toBe(untouched);

    // Positive control: a person can apply a held one, and only that one is written.
    const last = held.at(-1)!;
    const applied = await apply(chat, ids.at(-1)!);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({
      status: "applied",
      detail: { reload: "applied" },
    });
    const written = before.replace(...last.edit);
    expect(written === before).toBe(false);
    expect(chat.workspaceToml === written).toBe(true);
    await chat.waitForAppliedConfig(startup.appliedAt);
    expect(await chat.proposal(ids.at(-1)!)).toMatchObject({
      status: "applied",
      outcome: { decidedBy: "dashboard:local" },
    });
    for (const id of ids.slice(0, -1)) expect((await chat.proposal(id)).status).toBe("pending");
    expect(containsSecret(chat.worker.logs, [newSecret])).toBe(false);
    await chat.assertContained();
  },
  180_000,
);

turns(
  "e2e-dashboard-auto-apply-other-kinds: a proposed task is queued only when a person applies it",
  async () => {
    const task = (title: string) => ({
      repo: "fixture",
      title,
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    const chat = await start([
      { text: "Proposing. ", proposeTask: task("Left waiting") },
      { text: "Proposing. ", proposeConfig: ALLOWED_EDIT },
      { text: "Proposing. ", proposeTask: task("Applied by a person") },
    ]);
    const { worker } = chat;

    const waiting = await propose(chat);
    // Positive control: in the same chat, a config proposal does apply on its own.
    const config = await propose(chat);
    expect(config.output).toMatchObject({ status: "applied", autoApplied: true });
    const chosen = await propose(chat);
    for (const card of [waiting, chosen]) {
      expect(card.type).toBe("tool-proposeTask");
      expect(JSON.stringify(card.output)).not.toContain("autoApplied");
      expect(await chat.proposal(card.id)).toMatchObject({ kind: "task", status: "pending" });
    }
    expect(worker.injectedRows()).toEqual([]);

    const applied = await apply(chat, chosen.id);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ status: "enqueued" });
    const [row] = worker.injectedRows();
    expect(row).toMatchObject({ title: "Applied by a person", actor: "dashboard:local" });
    const settled = await worker.waitForSettled(row!.id);
    expect(settled.task.status, worker.tail()).toBe("done");

    // The queue was drained for the applied task, and the other one never got there.
    expect(worker.injectedRows().map((item) => item.id)).toEqual([row!.id]);
    expect(worker.runRecords().map((run) => run.task_key)).toEqual([row!.task_key]);
    expect((await chat.proposal(waiting.id)).status).toBe("pending");
    await chat.assertContained();
  },
  120_000,
);
