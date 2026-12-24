/**
 * `devintern mcp` over stdio against the built CLI and a throwaway workspace
 * (no worker daemon): the handshake, delegation and task-control tools, the
 * `[mcp] allow_direct_delegation` policy, task and workspace.toml proposals,
 * and `devintern worker proposals list/show/apply/discard`.
 *
 * Every MCP result is cross-checked with what the CLI reports, and every
 * stdout line of the server must be a JSON-RPC message.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpStdioClient, nonJsonRpcLines, toolJson, toolText } from "../../helpers/mcp-client";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerFixtureOptions } from "../../helpers/worker";
import { cliQueue, singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

interface DelegateJson {
  taskKey: string;
  repo: string;
  status: string;
  deduplicated: boolean;
}

interface ProposalView {
  id: string;
  kind: string;
  status: string;
  details: Record<string, unknown>;
  result?: { summary: string; detail?: Record<string, unknown> };
}

interface ProposeJson {
  ok: boolean;
  errors?: string[];
  proposalId?: string;
  diff?: string;
}

/** Run `fn` with a prepared workspace and a connected MCP server; always clean up. */
async function withMcp(
  options: WorkerFixtureOptions,
  fn: (worker: WorkerFixture, client: McpStdioClient) => Promise<void>,
): Promise<void> {
  const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-mcp-", ...options });
  let client: McpStdioClient | undefined;
  try {
    await worker.prepare();
    client = new McpStdioClient(worker.workspaceDir, worker.env);
    await client.initialize();
    await fn(worker, client);
    // The stdout contract: JSON-RPC only, no banners, notices, or log lines.
    expect(nonJsonRpcLines(client.stdoutLines)).toEqual([]);
  } catch (error) {
    if (client) console.error(`devintern mcp stderr:\n${client.stderr}`);
    throw error;
  } finally {
    const failures: string[] = [];
    await client?.close().catch((error: Error) => failures.push(`mcp close: ${error.message}`));
    await worker.dispose().catch((error: Error) => failures.push(`dispose: ${error.message}`));
    if (failures.length > 0) console.error(`Cleanup problems:\n${failures.join("\n")}`);
  }
}

function workspaceToml(worker: WorkerFixture): string {
  return readFileSync(join(worker.workspaceDir, "workspace.toml"), "utf8");
}

function setWorkspaceToml(worker: WorkerFixture, text: string): void {
  writeFileSync(join(worker.workspaceDir, "workspace.toml"), text);
}

async function proposalsCli(worker: WorkerFixture, args: string[]) {
  return worker.runCli(["worker", "proposals", ...args, "--json"]);
}

async function pendingProposalIds(worker: WorkerFixture): Promise<string[]> {
  const listed = await proposalsCli(worker, ["list"]);
  expect(listed.exitCode, listed.stderr).toBe(0);
  return singleJson<{ proposals: ProposalView[] }>(listed).proposals.map((p) => p.id);
}

cliTest(
  "MCP-1: handshake, tools/list, delegate_task, get_task, list_my_tasks, and cancel_task",
  () =>
    withMcp({}, async (worker, client) => {
      const tools = await client.toolNames();
      for (const name of [
        "delegate_task",
        "wait_for_tasks",
        "list_my_tasks",
        "get_task",
        "update_task",
        "cancel_task",
        "propose_task",
        "propose_workspace_change",
        "get_automation_prompt",
        "propose_automation_prompt_change",
        "propose_plan",
        "enqueue_plan",
        "get_plan",
        "wait_for_plan",
        "list_plan_questions",
        "answer_plan_question",
        "dismiss_plan_question",
        "instruct_plan_supervisor",
        "get_queue",
        "list_runs",
      ]) {
        expect(tools).toContain(name);
      }

      const body = "Add a CONTRIBUTING.md.\n\nAcceptance: the file exists.";
      const delegate = {
        repo: worker.repoName,
        title: "MCP delegated task",
        body,
        idempotencyKey: "e2e-mcp-1/first",
      };
      const first = toolJson<DelegateJson>(await client.callTool("delegate_task", delegate));
      expect(first).toMatchObject({ repo: worker.repoName, deduplicated: false });
      expect(first.taskKey).toStartWith("local-");

      const queued = (await cliQueue(worker)).items.find((item) => item.taskKey === first.taskKey);
      expect(queued?.body).toBe(body);
      const shown = await worker.runCli(["worker", "task", "show", first.taskKey, "--json"]);
      expect(shown.exitCode, shown.stderr).toBe(0);
      expect(singleJson(shown)).toMatchObject({
        taskKey: first.taskKey,
        title: "MCP delegated task",
        body,
        status: "pending",
      });

      const again = toolJson<DelegateJson>(await client.callTool("delegate_task", delegate));
      expect(again).toMatchObject({ taskKey: first.taskKey, deduplicated: true });
      expect((await cliQueue(worker)).items).toHaveLength(1);

      expect(toolJson(await client.callTool("get_task", { taskKey: first.taskKey }))).toMatchObject(
        { taskKey: first.taskKey, body, status: "pending" },
      );
      const mine = toolJson<{ tasks: Array<{ taskKey: string }> }>(
        await client.callTool("list_my_tasks", { idempotencyKeyPrefix: "e2e-mcp-1/" }),
      );
      expect(mine.tasks.map((task) => task.taskKey)).toEqual([first.taskKey]);

      const cancelled = toolJson(
        await client.callTool("cancel_task", { taskKey: first.taskKey, reason: "e2e" }),
      );
      expect(cancelled).toMatchObject({ taskKey: first.taskKey, outcome: "cancelled" });
      const afterCancel = await worker.runCli(["worker", "task", "show", first.taskKey, "--json"]);
      expect(singleJson(afterCancel)).toMatchObject({ status: "cancelled" });
      expect((await cliQueue(worker)).items).toHaveLength(0);

      // Invalid calls are tool errors with a readable message; the server keeps answering.
      const unknownRepo = await client.callTool("delegate_task", {
        ...delegate,
        repo: "no-such-repo",
        idempotencyKey: "e2e-mcp-1/unknown-repo",
      });
      expect(unknownRepo.isError).toBe(true);
      expect(toolText(unknownRepo)).toContain("no-such-repo");
      const tooLong = await client.callTool("delegate_task", {
        ...delegate,
        body: "x".repeat(20_001),
        idempotencyKey: "e2e-mcp-1/too-long",
      });
      expect(tooLong.isError).toBe(true);
      expect(toolText(tooLong)).toContain("20000");
      expect(client.running).toBe(true);
      expect(await client.toolNames()).toContain("delegate_task");
      expect((await cliQueue(worker)).items).toHaveLength(0);
    }),
  120_000,
);

cliTest(
  "MCP-2: allow_direct_delegation = false routes to propose_task; worker proposals list/show/apply/discard",
  () =>
    withMcp(
      { workspaceTomlExtra: "[mcp]\nallow_direct_delegation = false" },
      async (worker, client) => {
        const delegate = (key: string) =>
          client.callTool("delegate_task", {
            repo: worker.repoName,
            title: `Direct ${key}`,
            body: "Direct delegation attempt.",
            idempotencyKey: `e2e-mcp-2/${key}`,
          });

        const refused = await delegate("refused");
        expect(refused.isError).toBe(true);
        expect(toolText(refused)).toContain("propose_task");
        // Nothing enqueued (the queue database does not even exist yet).
        expect(worker.injectedRows()).toEqual([]);

        // Read on every call: flipping the setting takes effect without a restart.
        const original = workspaceToml(worker);
        setWorkspaceToml(worker, original.replace("allow_direct_delegation = false", ""));
        const allowed = toolJson<DelegateJson>(await delegate("allowed"));
        expect((await cliQueue(worker)).items.map((item) => item.taskKey)).toEqual([
          allowed.taskKey,
        ]);
        setWorkspaceToml(worker, original);
        expect((await delegate("refused-again")).isError).toBe(true);
        expect((await cliQueue(worker)).items).toHaveLength(1);

        const propose = async (title: string) => {
          const result = toolJson<ProposeJson>(
            await client.callTool("propose_task", {
              repo: worker.repoName,
              title,
              body: `Proposed brief for ${title}.`,
              rationale: "e2e",
            }),
          );
          expect(result.ok).toBe(true);
          return result.proposalId!;
        };
        const kept = await propose("Proposed task to apply");
        const dropped = await propose("Proposed task to discard");
        expect((await pendingProposalIds(worker)).sort()).toEqual([kept, dropped].sort());

        const show = await proposalsCli(worker, ["show", kept]);
        expect(show.exitCode, show.stderr).toBe(0);
        expect(singleJson<ProposalView>(show)).toMatchObject({
          id: kept,
          kind: "task",
          status: "pending",
          details: {
            repo: worker.repoName,
            title: "Proposed task to apply",
            body: "Proposed brief for Proposed task to apply.",
          },
        });

        const applied = await proposalsCli(worker, ["apply", kept]);
        expect(applied.exitCode, applied.stderr).toBe(0);
        const appliedView = singleJson<{ ok: boolean; proposal: ProposalView }>(applied);
        expect(appliedView.proposal.status).toBe("applied");
        const appliedKey = appliedView.proposal.result?.detail?.taskKey as string;
        const queue = await cliQueue(worker);
        expect(queue.items.map((item) => item.taskKey).sort()).toEqual(
          [allowed.taskKey, appliedKey].sort(),
        );

        const reapplied = await proposalsCli(worker, ["apply", kept]);
        expect(reapplied.exitCode).toBe(1);
        expect(singleJson(reapplied)).toMatchObject({ ok: false, code: "not_pending" });
        expect((await cliQueue(worker)).items).toHaveLength(2);

        const discarded = await proposalsCli(worker, ["discard", dropped]);
        expect(discarded.exitCode, discarded.stderr).toBe(0);
        expect(await pendingProposalIds(worker)).toEqual([]);
        expect((await cliQueue(worker)).items).toHaveLength(2);
      },
    ),
  120_000,
);

const FAKE_SECRET = "e2e-fake-secret-not-a-real-token-7f3a";

cliTest(
  "MCP-3: propose_workspace_change then worker proposals apply; stale and secret-moving proposals refused",
  async () => {
    const outputs: string[] = [];
    await withMcp(
      {
        repoTomlExtra: { fixture: `[repos.env]\nE2E_FAKE_TOKEN = ${JSON.stringify(FAKE_SECRET)}` },
      },
      async (worker, client) => {
        const read = async () => {
          const result = await client.callTool("get_workspace_config");
          outputs.push(JSON.stringify(result));
          return toolJson<{ text: string; baseHash: string; redactedSecrets: number }>(result);
        };
        const propose = async (toml: string, baseHash: string) => {
          const result = await client.callTool("propose_workspace_change", {
            toml,
            baseHash,
            rationale: "e2e",
          });
          outputs.push(JSON.stringify(result));
          return toolJson<ProposeJson>(result);
        };
        const cli = async (args: string[]) => {
          const result = await proposalsCli(worker, args);
          outputs.push(result.stdout, result.stderr);
          return result;
        };

        const config = await read();
        expect(config.redactedSecrets).toBe(1);
        expect(config.text).toContain('E2E_FAKE_TOKEN = "__DEVINTERN_SECRET_1__"');

        // Moving the secret to another env key is refused at propose time.
        const moved = await propose(
          config.text.replace("E2E_FAKE_TOKEN =", "E2E_OTHER_TOKEN ="),
          config.baseHash,
        );
        expect(moved.ok).toBe(false);
        expect(moved.errors?.join("\n")).toContain("used somewhere new");
        expect(await pendingProposalIds(worker)).toEqual([]);

        // A harmless edit is stored with a diff and applied with no worker running.
        const before = workspaceToml(worker);
        expect(before).toContain("max_concurrency = 1\n");
        const edit = await propose(
          config.text.replace("max_concurrency = 1\n", "max_concurrency = 2\n"),
          config.baseHash,
        );
        expect(edit.ok).toBe(true);
        expect(edit.diff).toContain("+max_concurrency = 2");
        const applied = await cli(["apply", edit.proposalId!]);
        expect(applied.exitCode, applied.stderr).toBe(0);
        expect(
          singleJson<{ proposal: ProposalView }>(applied).proposal.result?.detail,
        ).toMatchObject({ reload: "no_worker" });
        expect(workspaceToml(worker)).toBe(
          before.replace("max_concurrency = 1\n", "max_concurrency = 2\n"),
        );

        // A proposal against an old read is refused at propose time.
        const staleRead = await propose(
          config.text.replace("max_concurrency = 1\n", "max_concurrency = 3\n"),
          config.baseHash,
        );
        expect(staleRead.ok).toBe(false);
        expect(staleRead.errors?.join("\n")).toContain("changed since it was read");

        // A proposal whose file the user edits before apply is refused on apply.
        const current = await read();
        const pending = await propose(
          current.text.replace("max_concurrency = 2\n", "max_concurrency = 3\n"),
          current.baseHash,
        );
        expect(pending.ok).toBe(true);
        const userEdited = `${workspaceToml(worker)}\n# edited by hand\n`;
        setWorkspaceToml(worker, userEdited);
        const conflict = await cli(["apply", pending.proposalId!]);
        expect(conflict.exitCode).toBe(1);
        expect(singleJson(conflict)).toMatchObject({ ok: false, code: "conflict" });
        expect(workspaceToml(worker)).toBe(userEdited);

        outputs.push(client.stderr, client.stdoutLines.join("\n"));
      },
    );
    for (const output of outputs) expect(output).not.toContain(FAKE_SECRET);
  },
  120_000,
);
