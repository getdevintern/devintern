/**
 * The plan operations stay the same on both surfaces: every MCP plan tool has a
 * `devintern worker plans` subcommand (or a stated reason not to), and the same
 * call returns the same document through either.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { PlanStore } from "../src/lib/state/plans";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { PLAN_ACTION_BY_OPERATION, runWorkerPlanAction } from "../src/lib/worker/plans-command";
import type { PlanActionName } from "../src/lib/worker/plans-command";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

/**
 * Plan tools without a `worker plans` subcommand that runs their operation, and
 * why. An entry fails the test once its tool is gone or such a command exists.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  get_plan: "covered by the read command `plans show`",
  list_plans: "covered by the read command `plans`",
};

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

// The thin second brief draws warnings, so those are compared too.
const PLAN = {
  title: "Retries",
  goal: "Retry checkout",
  contract: "Use RetryPolicy.",
  tasks: [
    { localId: "a", title: "First", brief: "Add retries.\n\n## Acceptance\n- tested\n" },
    { localId: "b", title: "Second", brief: "Document them.", dependsOn: ["a"] },
  ],
};

const UNKNOWN_PLAN = "plan_0000000000";

let dir: string;
let client: Client;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "plan-surface-parity-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  const server = createDevinternMcpServer({ workspaceDir: dir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

async function mcp(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return {
    failed: result.isError === true,
    body: result.structuredContent as Record<string, unknown>,
  };
}

/** `devintern worker plans <action> --json`. */
async function cliAction(action: PlanActionName, args: string[], stdin = "") {
  const stdout: string[] = [];
  const exitCode = await runWorkerPlanAction(action, [...args, "--json", "--workspace", dir], {
    log: (message) => stdout.push(message),
    error: () => {},
    readStdin: () => stdin,
  });
  return { failed: exitCode !== 0, body: JSON.parse(stdout.join("")) };
}

/** `devintern worker plans [show <planId>] --json`. */
function cliRead(args: string[]) {
  let stdout = "";
  const exitCode = runWorkerReadCommand("plans", [...args, "--json", "--workspace", dir], {
    stdout: (text) => (stdout += text),
    stderr: () => {},
  });
  return { failed: exitCode !== 0, body: JSON.parse(stdout) };
}

function cliShow(planId: string) {
  return cliRead(["show", planId]);
}

/** A document with its plan ids and timestamps blanked. */
function comparable(document: unknown): unknown {
  return JSON.parse(JSON.stringify(document), (key, value) => {
    if (key === "at" || key.endsWith("At")) return "<time>";
    if (key === "id" && typeof value === "number") return "<id>";
    return typeof value === "string" ? value.replace(/plan_[0-9a-f]+/g, "plan_<id>") : value;
  });
}

describe("plan operations on MCP and the CLI", () => {
  test("every MCP plan tool has a `worker plans` subcommand or an exemption", async () => {
    const tools = (await client.listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => /(^|_)plans?(_|$)/.test(name));
    expect(tools).toContain("propose_plan");
    expect(tools).toContain("list_plans");

    const missing = tools.filter(
      (tool) => !PLAN_ACTION_BY_OPERATION.has(tool) && !Object.hasOwn(EXEMPT, tool),
    );
    const stale = Object.keys(EXEMPT).filter(
      (tool) => !tools.includes(tool) || PLAN_ACTION_BY_OPERATION.has(tool),
    );
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  test("propose, get and list return the same documents", async () => {
    const viaMcp = await mcp("propose_plan", PLAN);
    const viaCli = await cliAction("propose", ["--file", "-"], JSON.stringify(PLAN));
    expect([viaMcp.failed, viaCli.failed]).toEqual([false, false]);
    expect(viaMcp.body.warnings).not.toEqual([]);
    expect(comparable(viaCli.body)).toEqual(comparable(viaMcp.body));

    const mcpPlanId = String(viaMcp.body.planId);
    const cliPlanId = String(viaCli.body.planId);
    // One plan read through both surfaces: identical, ids and timestamps included,
    // but for the draft's briefs, which `get_plan` leaves out and says so.
    for (const planId of [mcpPlanId, cliPlanId]) {
      const got = await mcp("get_plan", { planId });
      const shown = cliShow(planId);
      expect([got.failed, shown.failed]).toEqual([false, false]);
      const { shortened, ...document } = got.body;
      expect(shortened).toContain("`brief`");
      const expected = structuredClone(shown.body);
      for (const task of expected.tasks) {
        expect(task.brief).toBeString();
        delete task.brief;
      }
      expect(document).toEqual(expected);
    }
    const listed = await mcp("list_plans", {});
    const cliListed = cliRead([]);
    expect([listed.failed, cliListed.failed]).toEqual([false, false]);
    expect(listed.body.plans).toHaveLength(2);
    expect(cliListed.body).toEqual(listed.body);
    // And what each surface stored is the same plan.
    expect(comparable(cliShow(cliPlanId).body)).toEqual(comparable(cliShow(mcpPlanId).body));
  });

  test("get_plan shortens review text that `plans show --json` keeps in full", async () => {
    const planId = String((await mcp("propose_plan", PLAN)).body.planId);
    const tasks = (await mcp("enqueue_plan", { planId })).body.tasks as { taskKey: string }[];
    const met = { requirement: "Retries", status: "met", evidence: "src/retry.ts" };
    const missing = { requirement: "Tested", status: "missing", evidence: "no test file" };
    const detail = { taskKey: tasks[0]!.taskKey, localId: "a", verdict: "gaps" };
    const plans = new PlanStore(workspaceDbPath(dir));
    plans.appendEvent(planId, "conformance_verdict", "conformance", {
      ...detail,
      items: [met, missing],
    });
    plans.close();

    const shown = cliShow(planId).body;
    const { shortened, ...got } = (await mcp("get_plan", { planId })).body;
    expect(shortened).toContain("get_plan");
    expect(shown.tasks[0].conformance.items).toEqual([met, missing]);
    expect(shown.events.at(-1).detail.items).toEqual([met, missing]);

    // Everything but the verdict's met items and the event's copy of them is the same.
    const expected = structuredClone(shown);
    Object.assign(expected.tasks[0].conformance, { met: 1, items: [missing] });
    expected.events.at(-1).detail = { ...detail, met: 1, missing: 1, deviates: 0 };
    expect(got).toEqual(expected);

    // One task through MCP is the CLI's, unshortened.
    const single = (await mcp("get_plan", { planId, task: "a" })).body;
    expect(single.tasks).toEqual([shown.tasks[0]]);
    expect(single.events).toEqual([shown.events.at(-1)]);
  });

  test("an unknown plan id fails with the same errorCode and nextSteps", async () => {
    const pairs = [
      [await mcp("get_plan", { planId: UNKNOWN_PLAN }), cliShow(UNKNOWN_PLAN)],
      [
        await mcp("enqueue_plan", { planId: UNKNOWN_PLAN }),
        await cliAction("enqueue", [UNKNOWN_PLAN]),
      ],
    ] as const;
    for (const [viaMcp, viaCli] of pairs) {
      expect([viaMcp.failed, viaCli.failed]).toEqual([true, true]);
      expect(viaMcp.body.errorCode).toBe("not_found");
      expect(viaCli.body.errorCode).toBe(viaMcp.body.errorCode);
      expect(viaCli.body.nextSteps).toEqual(viaMcp.body.nextSteps);
    }
  });
});
