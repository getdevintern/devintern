import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createSupervisorMcpServer } from "../src/lib/mcp/supervisor-tools";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { readPlanView } from "../src/lib/plans/plan-view";
import { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";

const BRIEF =
  "## Goal\nDo the thing.\n\nChange only the files named here and keep the public API stable. " +
  "Write small commits and follow the surrounding style. Do not touch unrelated modules, " +
  "configuration, or generated files in this change.\n\n## Acceptance\n- covered by a test\n";

let dir: string;
let planId: string;
let client: Client;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "supervisor-mcp-"));
  writeFileSync(
    join(dir, "workspace.toml"),
    `[workspace]\ndashboard = false\n\n[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
  );
  const proposed = proposePlan(
    dir,
    {
      title: "T",
      goal: "g",
      contract: "c",
      tasks: [{ localId: "a", title: "A", brief: BRIEF, repo: "backend" }],
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  const server = createSupervisorMcpServer(
    { workspaceDir: dir },
    new SupervisorToolbox({ workspaceDir: dir, planId }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

type Result = { isError?: boolean; content: { type: string; text?: string }[] };

describe("supervisor-scoped MCP server", () => {
  test("exposes the plan tools and the refused ones, not the full devintern tool set", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "accept_verdict",
      "add_plan_dependency",
      "add_plan_task",
      "amend_contract",
      "ask_question",
      "cancel_task",
      "change_config",
      "close_pr",
      "get_plan",
      "merge_pr",
      "retry_task",
      "update_task",
    ]);
  });

  test("ask_question records a question; cancel_task is refused into one", async () => {
    const asked = (await client.callTool({
      name: "ask_question",
      arguments: { planId, question: "Ship it?", options: ["Yes", "No"] },
    })) as Result;
    expect(asked.isError).toBeFalsy();
    const refused = (await client.callTool({
      name: "cancel_task",
      arguments: { task: "a", reason: "stuck" },
    })) as Result;
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("refused");
    const questions = readPlanView(dir, planId)!.questions;
    expect(questions.map((q) => q.question)).toEqual([
      "Ship it?",
      expect.stringContaining("cancel_task"),
    ]);
  });

  test.each([
    [
      "a valid one is stored",
      { recommendedOption: "No", recommendationReason: "It is\n safer." },
      { option: "No", reason: "It is safer." },
      undefined,
    ],
    ["the reason is optional", { recommendedOption: "No" }, { option: "No" }, undefined],
    [
      "it may also be the accept option",
      { recommendedOption: "No", acceptOption: "No" },
      { option: "No" },
      undefined,
    ],
    [
      "one that is not an option is dropped",
      { recommendedOption: "No (recommended)", recommendationReason: "It is safer." },
      undefined,
      "must be one of the options",
    ],
    ["an empty one is dropped", { recommendedOption: "" }, undefined, "must be one of the options"],
    [
      "one without options is dropped",
      { options: undefined, recommendedOption: "No" },
      undefined,
      "must be one of the options",
    ],
    [
      "a reason alone is dropped",
      { recommendationReason: "It is safer." },
      undefined,
      "needs a recommendedOption",
    ],
    [
      "one of the wrong type is dropped",
      { recommendedOption: 2, recommendationReason: null },
      undefined,
      undefined,
    ],
    [
      "a long reason is cut",
      { recommendedOption: "No", recommendationReason: "x".repeat(5000) },
      { option: "No", reason: `${"x".repeat(299)}…` },
      undefined,
    ],
  ])(
    "ask_question keeps the question whatever is recommended: %s",
    async (_name, extra, recommendation, problem) => {
      const asked = (await client.callTool({
        name: "ask_question",
        arguments: { planId, question: "Ship it?", options: ["Yes", "No"], ...extra },
      })) as Result;
      expect(asked.isError).toBeFalsy();
      if (problem) expect(asked.content[0]!.text).toContain(problem);
      else expect(asked.content[0]!.text).not.toContain("without your recommendation");
      const [question] = readPlanView(dir, planId)!.questions;
      expect(question).toMatchObject({ question: "Ship it?", status: "open" });
      expect(question!.recommendation).toEqual(recommendation);
    },
  );

  test("ask_question offers the recommendation as optional text fields", async () => {
    const { tools } = await client.listTools();
    const { inputSchema } = tools.find((tool) => tool.name === "ask_question")!;
    expect(inputSchema.properties).toMatchObject({
      recommendedOption: { type: "string" },
      recommendationReason: { type: "string" },
    });
    expect(inputSchema.required).toEqual(["planId", "question"]);
  });

  test("malformed arguments are rejected before the toolbox runs", async () => {
    const bad = (await client.callTool({
      name: "retry_task",
      arguments: { task: "a" },
    })) as Result;
    expect(bad.isError).toBe(true);
  });
});
