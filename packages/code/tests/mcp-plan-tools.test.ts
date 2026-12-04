import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

const BRIEF = (what: string) =>
  `## Goal\n${what}\n\nKeep the change inside the files this task owns, follow the existing style ` +
  "of the module, and do not touch generated code or configuration. Add tests next to the code " +
  "you change and keep every commit small and reviewable for the person who reads the PR.\n\n" +
  "## Acceptance\n- covered by a test\n- `bun run test` passes\n";

const PLAN = {
  title: "Checkout retries",
  goal: "Retry failed checkout calls",
  contract: "Use `RetryPolicy` from `src/retry.ts`.",
  tasks: [
    { localId: "api", title: "API retry", brief: BRIEF("Add retry to the API"), repo: "backend" },
    {
      localId: "ui",
      title: "UI banner",
      brief: BRIEF("Show a banner"),
      repo: "web",
      dependsOn: ["api"],
    },
  ],
};

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text?: string }[];
};

let dir: string;
let client: Client;

async function connect(): Promise<Client> {
  const server = createDevinternMcpServer({ workspaceDir: dir, env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const next = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), next.connect(clientTransport)]);
  return next;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-plan-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  client = await connect();
});

afterEach(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("plan MCP tools", () => {
  test("propose_plan, enqueue_plan, get_plan, list_plans", async () => {
    const proposed = await call("propose_plan", PLAN);
    expect(proposed.isError).toBeFalsy();
    const { planId, warnings } = proposed.structuredContent as {
      planId: string;
      warnings: string[];
    };
    expect(planId).toMatch(/^plan_/);
    expect(warnings).toEqual([]);

    const draft = (await call("get_plan", { planId })).structuredContent!;
    expect(draft).toMatchObject({ status: "draft", title: "Checkout retries" });

    const enqueued = await call("enqueue_plan", { planId });
    expect(enqueued.isError).toBeFalsy();
    expect(enqueued.structuredContent).toMatchObject({ status: "active", alreadyEnqueued: false });
    const tasks = enqueued.structuredContent!.tasks as { localId: string; taskKey: string }[];
    expect(tasks.map((task) => task.localId)).toEqual(["api", "ui"]);

    const again = await call("enqueue_plan", { planId });
    expect(again.structuredContent).toMatchObject({ alreadyEnqueued: true, tasks });

    const shown = (await call("get_plan", { planId })).structuredContent as {
      status: string;
      tasks: { localId: string; status: string; dependsOn: string[]; waitingReason?: string }[];
      progress: { total: number };
    };
    expect(shown.status).toBe("active");
    expect(shown.progress.total).toBe(2);
    expect(shown.tasks.map((task) => task.status)).toEqual(["pending", "pending"]);
    expect(shown.tasks[1]!.waitingReason).toBeTruthy();

    const listed = (await call("list_plans", { status: "active" })).structuredContent as {
      plans: { id: string }[];
    };
    expect(listed.plans.map((plan) => plan.id)).toEqual([planId]);
    expect(
      ((await call("list_plans", { status: "draft" })).structuredContent as { plans: unknown[] })
        .plans,
    ).toEqual([]);
  });

  test("propose_plan returns validation errors and stores nothing", async () => {
    const bad = {
      ...PLAN,
      tasks: [{ ...PLAN.tasks[0]!, repo: "mobile" }, PLAN.tasks[1]!],
    };
    const result = await call("propose_plan", bad);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('repo "mobile" is not registered');
    expect(((await call("list_plans")).structuredContent as { plans: unknown[] }).plans).toEqual(
      [],
    );
  });

  test("propose_plan surfaces warnings", async () => {
    const thin = { ...PLAN, tasks: [{ ...PLAN.tasks[0]!, brief: "Add retries." }] };
    const result = await call("propose_plan", thin);
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent!.warnings as string[]).length).toBe(2);
  });

  test("cancel_plan withdraws pending tasks", async () => {
    const { planId } = (await call("propose_plan", PLAN)).structuredContent as { planId: string };
    await call("enqueue_plan", { planId });
    const result = await call("cancel_plan", { planId, reason: "scope changed" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "cancelled", running: [] });
    expect((result.structuredContent!.cancelled as string[]).length).toBe(2);
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.list().map((task) => task.status)).toEqual(["cancelled", "cancelled"]);
    } finally {
      store.close();
    }
  });

  test("unknown plan ids are not_found", async () => {
    for (const name of ["get_plan", "enqueue_plan", "cancel_plan"]) {
      const result = await call(name, { planId: "plan_nope" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ errorCode: "not_found" });
    }
  });

  test("enqueue_plan is refused when direct delegation is off", async () => {
    await client.close();
    writeFileSync(
      join(dir, "workspace.toml"),
      `${WORKSPACE_TOML}\n[mcp]\nallow_direct_delegation = false\n`,
    );
    client = await connect();
    const { planId } = (await call("propose_plan", PLAN)).structuredContent as { planId: string };
    const result = await call("enqueue_plan", { planId });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ errorCode: "delegation_disabled" });
    expect((await call("get_plan", { planId })).structuredContent).toMatchObject({
      status: "draft",
    });
  });
});

describe("plan MCP tools over stdio", () => {
  test("propose_plan, then enqueue_plan, then get_plan", async () => {
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.DEVINTERN_RUN_ID;
    const proc = Bun.spawn(["bun", CLI_PATH, "mcp", "--workspace", dir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    const responses = new Map<number, { result?: Record<string, unknown>; error?: unknown }>();
    const request = async (id: number, method: string, params: unknown) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      await proc.stdin.flush();
      while (!responses.has(id)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stdout closed before response ${id}`);
        buffered += decoder.decode(value, { stream: true });
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const message = JSON.parse(buffered.slice(0, newline).trim()) as {
            id?: number;
            result?: Record<string, unknown>;
          };
          buffered = buffered.slice(newline + 1);
          if (typeof message.id === "number") responses.set(message.id, message);
          newline = buffered.indexOf("\n");
        }
      }
      return responses.get(id)!;
    };
    try {
      await request(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      });
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      const names = ((await request(2, "tools/list", {})).result!.tools as { name: string }[]).map(
        (tool) => tool.name,
      );
      for (const name of [
        "propose_plan",
        "enqueue_plan",
        "get_plan",
        "list_plans",
        "cancel_plan",
      ]) {
        expect(names).toContain(name);
      }

      const proposed = await request(3, "tools/call", { name: "propose_plan", arguments: PLAN });
      expect(proposed.result?.isError).toBeFalsy();
      const planId = (proposed.result!.structuredContent as { planId: string }).planId;

      const enqueued = await request(4, "tools/call", {
        name: "enqueue_plan",
        arguments: { planId },
      });
      expect(enqueued.result?.isError).toBeFalsy();
      expect(enqueued.result!.structuredContent).toMatchObject({ status: "active" });

      const shown = await request(5, "tools/call", { name: "get_plan", arguments: { planId } });
      expect(shown.result?.isError).toBeFalsy();
      expect(shown.result!.structuredContent).toMatchObject({
        id: planId,
        status: "active",
        progress: { total: 2, done: 0, settled: 0 },
      });
    } finally {
      await proc.stdin.end();
      expect(await proc.exited).toBe(0);
    }
  });
});
