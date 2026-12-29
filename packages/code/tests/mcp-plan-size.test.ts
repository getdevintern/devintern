/**
 * Both `get_plan` MCP tools fit in one tool result for a plan with many
 * reviewed tasks, keep what a decision needs, and return one task in full.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { createSupervisorMcpServer } from "../src/lib/mcp/supervisor-tools";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";
import { PlanStore } from "../src/lib/state/plans";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const MAX_RESULT_CHARS = 60_000;
const TASKS = 12;
const EVENTS = 50;

const text = (label: string, chars: number) => `${label} `.padEnd(chars, "lorem ipsum ");
const met = (label: string) => ({
  requirement: text(`${label} requirement`, 200),
  status: "met",
  evidence: text(`${label} evidence`, 400),
});
const DEVIATES = {
  requirement: "The endpoint is called /v1/retry",
  status: "deviates",
  evidence: "src/routes.ts:12 registers /v2/retry",
};
const MISMATCH = {
  producer: "t0",
  consumer: "t1",
  detail: "t0 sends retry_after, t1 reads retryAfter",
  evidence: "t0: src/a.ts:1; t1: src/b.ts:2",
};
const LONG_REASON = text("caveat", 5_000);

interface Doc {
  shortened?: string;
  tasks: Array<Record<string, unknown> & { localId: string }>;
  events: Array<{ id: number; kind: string; detail: Record<string, unknown> }>;
  [key: string]: unknown;
}
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Doc };

let dir: string;
let planId: string;
let clients: Client[];

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return client;
}

/** 12 tasks and 50 recent events: 14 verdicts of about 8,000 characters among them. */
function seedPlan(): void {
  const proposed = proposePlan(
    dir,
    {
      title: "Big plan",
      goal: "Ship it",
      contract: text("contract", 6_800),
      tasks: Array.from({ length: TASKS }, (_, index) => ({
        localId: `t${index}`,
        title: `Task ${index}`,
        brief: `Do part ${index}.\n\n## Acceptance\n- tested\n`,
        repo: "backend",
      })),
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);

  const plans = new PlanStore(workspaceDbPath(dir));
  const append = (kind: string, detail: Record<string, unknown>) =>
    plans.appendEvent(planId, kind, "test", detail);
  const subject = (index: number) => ({
    taskKey: enqueued.tasks[index]!.taskKey,
    localId: `t${index}`,
  });
  for (let index = 0; index < EVENTS - 16; index++) {
    append("supervisor_retry", { ...subject(index % TASKS), reason: text("reason", 400) });
  }
  append("needs_judgment", { ...subject(2), trigger: "partial", reason: LONG_REASON });
  append("interface_verdict", { pair: ["t0", "t1"], verdict: "mismatch", items: [MISMATCH] });
  // t0 and t1 are reviewed twice, so 14 verdicts for 12 tasks.
  for (let review = 0; review < 14; review++) {
    const index = review % TASKS;
    const passed = Array.from({ length: 12 }, (_, item) => met(`r${review}i${item}`));
    append("conformance_verdict", {
      ...subject(index),
      prUrl: `https://github.com/acme/backend/pull/${index}`,
      verdict: index === 0 ? "violates_contract" : "conforms",
      items: index === 0 ? [...passed, DEVIATES] : passed,
    });
  }
  plans.supervision().addQuestion({ planId, question: "Ship t0 as is?", askedBy: "supervisor" });
  plans.close();
}

beforeEach(() => {
  clients = [];
  dir = mkdtempSync(join(tmpdir(), "mcp-plan-size-"));
  writeFileSync(
    join(dir, "workspace.toml"),
    `[workspace]\ndashboard = false\n\n[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
  );
  seedPlan();
});

afterEach(async () => {
  for (const client of clients) await client.close();
  rmSync(dir, { recursive: true, force: true });
});

const SURFACES = [
  ["public", () => createDevinternMcpServer({ workspaceDir: dir }), () => ({ planId })],
  [
    "supervisor",
    () =>
      createSupervisorMcpServer(
        { workspaceDir: dir },
        new SupervisorToolbox({ workspaceDir: dir, planId }),
      ),
    () => ({}),
  ],
] as const;

describe.each(SURFACES)("%s get_plan", (_name, createServer, planArgs) => {
  const getPlan = async (args: Record<string, unknown> = {}) => {
    const client = await connect(createServer());
    return (await client.callTool({
      name: "get_plan",
      arguments: { ...planArgs(), ...args },
    })) as unknown as Result;
  };
  const parse = (result: Result) => JSON.parse(result.content[0]!.text) as Doc;

  test("a plan with 14 long verdicts fits in one result and keeps what a decision needs", async () => {
    const full = readPlanView(dir, planId)!;
    expect(JSON.stringify(full).length).toBeGreaterThan(180_000);
    expect(full.events).toHaveLength(EVENTS);

    const result = await getPlan();
    expect(result.content[0]!.text.length).toBeLessThan(MAX_RESULT_CHARS);
    const { shortened, tasks, events, ...rest } = parse(result);
    expect(shortened).toContain("`task`");

    // Outside tasks and events, nothing differs.
    const { tasks: fullTasks, events: fullEvents, ...fullRest } = structuredClone(full);
    expect(rest).toEqual(JSON.parse(JSON.stringify(fullRest)));
    for (const [index, task] of tasks.entries()) {
      const { conformance, interfaces: _short, ...facts } = task;
      const { conformance: fullVerdict, interfaces: _full, ...fullFacts } = fullTasks[index]!;
      expect(facts).toEqual(fullFacts);
      expect(conformance).toEqual({
        ...fullVerdict!,
        met: 12,
        items: index === 0 ? [DEVIATES] : [],
      });
    }
    expect(tasks[0]!.interfaces).toMatchObject([{ with: "t1", items: [MISMATCH] }]);
    expect(tasks[1]!.interfaces).toMatchObject([{ with: "t0", itemsUnder: "t0" }]);

    expect(events.map((event) => event.id)).toEqual(fullEvents.map((event) => event.id));
    const verdicts = events.filter((event) => event.kind === "conformance_verdict");
    expect(verdicts).toHaveLength(14);
    expect(verdicts[0]!.detail).toEqual({
      taskKey: fullTasks[0]!.taskKey,
      localId: "t0",
      prUrl: "https://github.com/acme/backend/pull/0",
      verdict: "violates_contract",
      met: 12,
      missing: 0,
      deviates: 1,
    });
    const caveat = events.find((event) => event.kind === "needs_judgment")!.detail.reason;
    expect(String(caveat).length).toBeLessThan(2_100);
    expect(caveat).toEndWith("…");
  });

  test("`task` returns one task's verdicts and events in full", async () => {
    const full = JSON.parse(JSON.stringify(readPlanView(dir, planId)!)) as Doc;
    const [t0, , t2] = full.tasks;
    const one = parse(await getPlan({ task: "t0" }));
    expect(one).not.toHaveProperty("shortened");
    expect(one.tasks).toEqual([t0!]);
    expect((one.tasks[0]!.conformance as { items: unknown[] }).items).toHaveLength(13);
    // Both reviews of it with every item, and the paired review it took part in.
    expect(one.events).toEqual(
      full.events.filter(
        ({ detail }) => detail.localId === "t0" || (detail.pair as string[])?.includes("t0"),
      ),
    );
    expect(one.events.filter((event) => event.kind === "conformance_verdict")).toHaveLength(2);

    const byKey = parse(await getPlan({ task: String(t2!.taskKey) }));
    expect(byKey.tasks).toEqual([t2!]);
    expect(byKey.events.find((event) => event.kind === "needs_judgment")!.detail.reason).toBe(
      LONG_REASON,
    );
  });

  test("a draft leaves its briefs out of the whole plan and returns one with `task`", async () => {
    const brief = (index: number) => `Do part ${index}.\n\n${text("detail", 8_000)}`;
    const draft = proposePlan(
      dir,
      {
        title: "Big draft",
        goal: "Ship it",
        contract: "Keep it small.",
        tasks: Array.from({ length: TASKS }, (_, index) => ({
          localId: `t${index}`,
          title: `Task ${index}`,
          brief: brief(index),
          repo: "backend",
        })),
      },
      "cli",
    );
    if (!draft.ok) throw new Error(draft.errors.join("; "));
    planId = draft.plan.id;
    expect(JSON.stringify(readPlanView(dir, planId)!).length).toBeGreaterThan(MAX_RESULT_CHARS);

    const result = await getPlan();
    expect(result.content[0]!.text.length).toBeLessThan(MAX_RESULT_CHARS / 4);
    const whole = parse(result);
    expect(whole.shortened).toContain("`brief`");
    expect(whole.tasks).toHaveLength(TASKS);
    for (const task of whole.tasks) expect(task).not.toHaveProperty("brief");

    const one = parse(await getPlan({ task: "t3" }));
    expect(one.tasks.map((task) => task.brief)).toEqual([brief(3)]);
  });

  test("an unknown task is an error that names the plan's tasks", async () => {
    const result = await getPlan({ task: "nope" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('no task "nope"; its tasks are: t0, t1');
  });

  test("the description says how to read a task in full", async () => {
    const { tools } = await (await connect(createServer())).listTools();
    const tool = tools.find((entry) => entry.name === "get_plan")!;
    expect(tool.description).toContain("Pass `task`");
    expect(tool.inputSchema.properties).toHaveProperty("task");
  });
});
