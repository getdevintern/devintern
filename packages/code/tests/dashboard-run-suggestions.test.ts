import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { applyProposal, enqueueTaskLikeWorkerAdd } from "../src/lib/proposals/apply";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { proposeTask } from "../src/lib/proposals/propose";
import { DashboardData, handleRunDetail } from "../src/lib/observability/dashboard-api";
import {
  handleRunSuggestions,
  handleSuggestionStatus,
  routeRunSuggestions,
} from "../src/lib/observability/dashboard-run-suggestions";
import { handleCreateTask } from "../src/lib/observability/dashboard-tasks";
import type { DashboardTaskResponse } from "../src/lib/observability/dashboard-tasks";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { ProposalStore } from "../src/lib/state/proposals";
import { RunStore } from "../src/lib/state/run-recorder";
import { readRunSuggestions } from "../src/lib/state/run-suggestions";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

describe("run suggestions API", () => {
  let dir: string;
  let dbPath: string;
  let data: DashboardData;
  let runId: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "run-suggestions-api-"));
    dbPath = join(dir, "queue.db");
    writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
    const runs = new RunStore(dbPath);
    runId = runs.createRun({ origin: "scheduled", automationId: "audit" });
    runs.saveSuggestions(runId, [
      {
        id: `${runId}-0`,
        kind: "task",
        title: "Fix flake",
        body: "Run it 20 times.",
        repo: "backend",
      },
      { id: `${runId}-1`, kind: "config", title: "Tighten policy", body: "Evidence." },
    ]);
    runs.close();
    data = new DashboardData({ dbPath, workingDir: dir, workspaceDir: dir, logDirs: [] });
  });

  afterEach(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const parentOf = (taskKey: string) => {
    const store = new InjectedTaskStore(dbPath);
    try {
      return store.list().find((row) => row.taskKey === taskKey)?.parentRunId;
    } finally {
      store.close();
    }
  };

  test("GET /api/suggestions lists open ones, newest run first, capped with a total", () => {
    const list = (source = data) =>
      routeRunSuggestions(source, "GET", "/api/suggestions", "")!.body as {
        suggestions: { id: string; automationId?: string; startedAt: number }[];
        total: number;
      };
    const runs = new RunStore(dbPath);
    const newer = runs.createRun({ origin: "scheduled", automationId: "deps" });
    runs.saveSuggestions(
      newer,
      Array.from({ length: 50 }, (_, index) => ({
        id: `${newer}-${index}`,
        kind: "note" as const,
        title: `Note ${index}`,
        body: "Body.",
      })),
    );
    runs.close();

    const capped = list();
    expect(capped.total).toBe(52);
    expect(capped.suggestions.map((s) => s.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `${newer}-${index}`),
    );
    expect(capped.suggestions[0]).toMatchObject({ automationId: "deps" });
    expect(capped.suggestions[0]!.startedAt).toBeGreaterThan(0);

    for (let index = 0; index < 49; index++) {
      handleSuggestionStatus(data, String(newer), `${newer}-${index}`, "dismiss", "dashboard:t");
    }
    expect(list().total).toBe(3);
    expect(list().suggestions.map((s) => s.id)).toEqual([
      `${newer}-49`,
      `${runId}-0`,
      `${runId}-1`,
    ]);
  });

  test("GET /api/suggestions is empty without a database or suggestions table", () => {
    const empty = { status: 200, body: { suggestions: [], total: 0 } };
    const read = (path: string) => {
      const source = new DashboardData({ dbPath: path, workingDir: dir, logDirs: [] });
      try {
        return routeRunSuggestions(source, "GET", "/api/suggestions", "");
      } finally {
        source.close();
      }
    };
    expect(read(join(dir, "missing.db"))).toEqual(empty);
    const db = new Database(dbPath);
    db.run("DROP TABLE run_suggestions");
    db.close();
    expect(read(dbPath)).toEqual(empty);
  });

  test("run detail and the sibling route list the suggestions", () => {
    const detail = handleRunDetail(data, String(runId)).body as { suggestions: { id: string }[] };
    expect(detail.suggestions.map((s) => s.id)).toEqual([`${runId}-0`, `${runId}-1`]);
    const sibling = handleRunSuggestions(data, String(runId)).body as { suggestions: unknown[] };
    expect(sibling.suggestions).toHaveLength(2);
    expect(handleRunSuggestions(data, "999").status).toBe(404);
    expect(handleRunSuggestions(data, "x").status).toBe(400);
  });

  test("delegating enqueues with parent_run_id and marks the suggestion delegated", () => {
    const response = handleCreateTask(
      data,
      {
        repo: "backend",
        title: "Fix flake",
        body: "Run it 20 times.",
        parentRunId: runId,
        suggestionId: `${runId}-0`,
      },
      "dashboard:alice",
    );
    expect(response.status).toBe(201);
    const body = response.body as DashboardTaskResponse;
    expect(parentOf(body.taskKey)).toBe(runId);
    expect(body.suggestion).toMatchObject({
      status: "delegated",
      taskKey: body.taskKey,
      actedBy: "dashboard:alice",
    });
    expect(readRunSuggestions(dbPath, runId)[0]).toMatchObject({
      status: "delegated",
      taskKey: body.taskKey,
    });
  });

  test("a delegated task shows up as spawned work of the run", () => {
    const { taskKey } = handleCreateTask(data, {
      repo: "backend",
      title: "Fix flake",
      body: "b",
      parentRunId: runId,
      suggestionId: `${runId}-0`,
    }).body as DashboardTaskResponse;
    const detail = handleRunDetail(data, String(runId)).body as {
      lineage: { spawned: Array<{ kind: string; taskKey?: string }> };
    };
    expect(detail.lineage.spawned).toContainEqual(
      expect.objectContaining({ kind: "delegated_task", taskKey }),
    );
  });

  test("refuses to delegate twice, a non-task, a dismissed or an unknown suggestion", () => {
    const delegate = (suggestionId: string, title = "Fix flake") =>
      handleCreateTask(data, {
        repo: "backend",
        title,
        body: "b",
        parentRunId: runId,
        suggestionId,
      });
    expect(delegate(`${runId}-0`).status).toBe(201);
    expect(delegate(`${runId}-0`, "Again").status).toBe(409);
    expect(delegate(`${runId}-1`).status).toBe(400);
    expect(delegate(`${runId}-9`).status).toBe(404);
    handleSuggestionStatus(data, String(runId), `${runId}-1`, "dismiss", "dashboard:x");
    expect(
      handleCreateTask(data, { repo: "backend", title: "t", body: "b", parentRunId: 999 }).status,
    ).toBe(404);
  });

  test("a task with only parentRunId links to the run without touching suggestions", () => {
    const { taskKey } = handleCreateTask(data, {
      repo: "backend",
      title: "Chat follow-up",
      body: "b",
      parentRunId: runId,
    }).body as DashboardTaskResponse;
    expect(parentOf(taskKey)).toBe(runId);
    expect(readRunSuggestions(dbPath, runId).every((s) => s.status === "open")).toBe(true);
    expect(
      handleCreateTask(data, { repo: "backend", title: "x", body: "b", suggestionId: "1-0" })
        .status,
    ).toBe(400);
  });

  test("dismiss and reopen set the status and record the actor", () => {
    const id = `${runId}-1`;
    const dismissed = handleSuggestionStatus(data, String(runId), id, "dismiss", "dashboard:bob");
    expect(dismissed.status).toBe(200);
    expect(readRunSuggestions(dbPath, runId)[1]).toMatchObject({
      status: "dismissed",
      actedBy: "dashboard:bob",
    });
    handleSuggestionStatus(data, String(runId), id, "reopen", "dashboard:bob");
    expect(readRunSuggestions(dbPath, runId)[1]?.status).toBe("open");
    expect(handleSuggestionStatus(data, String(runId), "nope", "dismiss", "x").status).toBe(404);
  });

  test("a delegated suggestion cannot be dismissed", () => {
    handleCreateTask(data, {
      repo: "backend",
      title: "Fix flake",
      body: "b",
      parentRunId: runId,
      suggestionId: `${runId}-0`,
    });
    expect(handleSuggestionStatus(data, String(runId), `${runId}-0`, "dismiss", "x").status).toBe(
      409,
    );
  });

  test("applying a chat task proposal links the run and marks its suggestion", async () => {
    const store = new ProposalStore(join(dir, "proposals.db"));
    try {
      const proposed = proposeTask(
        { workspaceDir: dir, store },
        {
          repo: "backend",
          title: "From chat",
          body: "b",
          parentRunId: runId,
          suggestionId: `${runId}-0`,
        },
      );
      if (!proposed.ok) throw new Error(proposed.errors.join());
      const calls: string[][] = [];
      const outcome = await applyProposal(
        {
          workspaceDir: dir,
          store,
          historyDbPath: dbPath,
          enqueueTask: async (_dir, payload) => {
            calls.push([String(payload.parentRunId), String(payload.suggestionId)]);
            return {
              ok: true,
              result: { summary: "queued", detail: { taskKey: "local-from-chat" } },
            };
          },
        },
        proposed.proposal.id,
        { actor: "dashboard:alice" },
      );
      expect(outcome.ok).toBe(true);
      expect(calls).toEqual([[String(runId), `${runId}-0`]]);
      expect(readRunSuggestions(dbPath, runId)[0]).toMatchObject({
        status: "delegated",
        taskKey: "local-from-chat",
        actedBy: "dashboard:alice",
      });
    } finally {
      store.close();
    }
  });
  test("applying a chat task proposal refuses a config-kind or dismissed suggestion", async () => {
    const store = new ProposalStore(join(dir, "proposals.db"));
    try {
      handleSuggestionStatus(data, String(runId), `${runId}-0`, "dismiss", "dashboard:x");
      for (const suggestionId of [`${runId}-0`, `${runId}-1`, `${runId}-9`]) {
        const proposed = proposeTask(
          { workspaceDir: dir, store },
          {
            repo: "backend",
            title: `T ${suggestionId}`,
            body: "b",
            parentRunId: runId,
            suggestionId,
          },
        );
        if (!proposed.ok) throw new Error(proposed.errors.join());
        let enqueued = false;
        const outcome = await applyProposal(
          {
            workspaceDir: dir,
            store,
            historyDbPath: dbPath,
            enqueueTask: async () => {
              enqueued = true;
              return { ok: true, result: { summary: "q", detail: { taskKey: "k" } } };
            },
          },
          proposed.proposal.id,
          { actor: "dashboard:alice" },
        );
        expect(outcome.ok).toBe(false);
        expect(enqueued).toBe(false);
      }
      expect(readRunSuggestions(dbPath, runId).map((s) => s.status)).toEqual(["dismissed", "open"]);
    } finally {
      store.close();
    }
  });

  test("an idempotent retry of a delegate is deduplicated instead of a 409", () => {
    const delegate = () =>
      handleCreateTask(data, {
        repo: "backend",
        title: "Fix flake",
        body: "b",
        parentRunId: runId,
        suggestionId: `${runId}-0`,
        idempotencyKey: `dashboard-suggestion-${runId}-0`,
      });
    const first = delegate();
    expect(first.status).toBe(201);
    const retry = delegate();
    expect(retry.status).toBe(200);
    expect((retry.body as DashboardTaskResponse).deduplicated).toBe(true);
    expect((retry.body as DashboardTaskResponse).taskKey).toBe(
      (first.body as DashboardTaskResponse).taskKey,
    );
    // A different key is still a conflict.
    expect(
      handleCreateTask(data, {
        repo: "backend",
        title: "Fix flake",
        body: "b",
        parentRunId: runId,
        suggestionId: `${runId}-0`,
        idempotencyKey: "other",
      }).status,
    ).toBe(409);
  });

  describe("parent_run_id on every enqueue path", () => {
    const saved = process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    beforeEach(() => {
      process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
      else process.env.DEVINTERN_SKIP_LICENSE_CHECK = saved;
    });

    const parentInWorkspace = (key: string) => {
      const store = new InjectedTaskStore(workspaceDbPath(dir));
      try {
        return store.list().find((row) => row.taskKey === key)?.parentRunId;
      } finally {
        store.close();
      }
    };

    test("enqueueTaskLikeWorkerAdd passes --parent-run through to the stored task", async () => {
      const step = await enqueueTaskLikeWorkerAdd(
        dir,
        { repo: "backend", title: "Via proposal", body: "b", parentRunId: runId },
        "p1",
      );
      expect(step.ok).toBe(true);
      if (!step.ok) return;
      expect(parentInWorkspace(String(step.result.detail?.taskKey))).toBe(runId);
    });

    test("worker add records DEVINTERN_RUN_ID as the parent run", async () => {
      const out: string[] = [];
      const code = await runWorkerAdd(
        [
          "--workspace",
          workspaceConfigPath(dir),
          "--repo",
          "backend",
          "--title",
          "Self delegated",
          "--json",
        ],
        { log: (m) => out.push(m), error: () => {}, env: { DEVINTERN_RUN_ID: String(runId) } },
      );
      expect(code).toBe(0);
      const { taskKey } = JSON.parse(out.at(-1)!) as { taskKey: string };
      expect(parentInWorkspace(taskKey)).toBe(runId);
    });

    test("propose_task in a run page chat defaults parentRunId to that run", async () => {
      const server = createDevinternMcpServer({ workspaceDir: dir, pageRunId: runId });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "1.0.0" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const result = (await client.callTool({
        name: "propose_task",
        arguments: { repo: "backend", title: "From chat", body: "b" },
      })) as { structuredContent?: { ok: boolean; proposalId: string } };
      expect(result.structuredContent?.ok).toBe(true);
      const store = new ProposalStore(workspaceDbPath(dir));
      try {
        const proposal = store.get(result.structuredContent!.proposalId);
        expect(proposal?.kind === "task" && proposal.payload.parentRunId).toBe(runId);
      } finally {
        store.close();
      }
    });
  });
});
