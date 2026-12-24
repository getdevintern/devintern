import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { MCP_PROFILES } from "../src/lib/mcp/profiles";
import type { McpProfile } from "../src/lib/mcp/profiles";
import { runMcpCommand } from "../src/lib/mcp/cli";

const DELEGATE = [
  "answer_plan_question",
  "cancel_plan",
  "cancel_task",
  "delegate_task",
  "dismiss_plan_question",
  "enqueue_plan",
  "get_overview",
  "get_plan",
  "get_proposal",
  "get_task",
  "instruct_plan_supervisor",
  "list_my_tasks",
  "list_plan_questions",
  "list_plans",
  "list_proposals",
  "pause_plan",
  "propose_plan",
  "propose_task",
  "resume_plan",
  "update_task",
  "wait_for_plan",
  "wait_for_tasks",
];

const testClients: Client[] = [];
const testDirs: string[] = [];

afterEach(async () => {
  for (const client of testClients.splice(0)) {
    try {
      await client.close();
    } catch {
      // The transport may already be closed by the test.
    }
  }
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function connect(profile?: McpProfile): Promise<Client> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-profile-"));
  testDirs.push(dir);
  const server = createDevinternMcpServer({ workspaceDir: dir }, profile);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  testClients.push(client);
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((tool) => tool.name).sort();
}

describe("MCP profiles", () => {
  test("the default is full and equals an explicit full", async () => {
    const [implicit, explicit] = await Promise.all([connect(), connect("full")]);
    const names = await toolNames(implicit);
    expect(names).toEqual(await toolNames(explicit));
    expect(names.length).toBeGreaterThan(DELEGATE.length);
    for (const name of DELEGATE) expect(names).toContain(name);
  });

  test("delegate registers exactly its tool set", async () => {
    const client = await connect("delegate");
    expect(await toolNames(client)).toEqual(DELEGATE);
  });

  test("delegate instructions only name registered tools", async () => {
    const full = await toolNames(await connect("full"));
    const client = await connect("delegate");
    const instructions = client.getInstructions() ?? "";
    for (const name of full.filter((tool) => !DELEGATE.includes(tool))) {
      expect(instructions).not.toContain(name);
    }
    expect(instructions).toContain("delegate_task");
  });

  test("delegate tool and input descriptions only name registered tools", async () => {
    const full = await toolNames(await connect("full"));
    const fullOnly = full.filter((tool) => !DELEGATE.includes(tool));
    const { tools } = await (await connect("delegate")).listTools();
    const offenders = tools.flatMap((tool) => {
      const text = JSON.stringify([tool.description, tool.inputSchema]);
      // Whole names only: `get_run` must not match inside a longer identifier.
      return fullOnly
        .filter((name) => new RegExp(`(?<![a-z_])${name}(?![a-z_])`).test(text))
        .map((name) => `${tool.name}: ${name}`);
    });
    expect(offenders).toEqual([]);
  });

  test("an unknown profile exits with errorCode and the valid profiles", async () => {
    const writes: string[] = [];
    const realWrite = process.stderr.write;
    const realExit = process.exit;
    process.stderr.write = ((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    process.exit = ((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit;
    try {
      await expect(runMcpCommand(["--profile", "bogus"])).rejects.toThrow("exit 1");
    } finally {
      process.stderr.write = realWrite;
      process.exit = realExit;
    }
    const body = JSON.parse(writes.join(""));
    expect(body.errorCode).toBe("invalid_arguments");
    expect(body.nextSteps.map((step: { command: string }) => step.command)).toEqual(
      MCP_PROFILES.map((name) => `devintern mcp --profile ${name}`),
    );
  });
});
