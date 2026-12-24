import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { registerPlanQuestionTools } from "../src/lib/mcp/plan-question-tools";
import { registerPlanTools } from "../src/lib/mcp/plan-tools";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { PLAN_OPERATIONS } from "../src/lib/plans/plan-operations";

const definedNames = PLAN_OPERATIONS.map((operation) => operation.name).sort();

describe("plan operations", () => {
  test("the plan registrars register each definition exactly once, and nothing else", () => {
    const registered: string[] = [];
    const server = {
      registerTool: (name: string) => registered.push(name),
    } as unknown as McpServer;
    registerPlanTools(server, { workspaceDir: "unused" });
    registerPlanQuestionTools(server, { workspaceDir: "unused" });

    expect(new Set(definedNames).size).toBe(definedNames.length);
    expect(registered.sort()).toEqual(definedNames);
  });

  test("every plan tool the server publishes is its definition", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-plan-operations-"));
    const server = createDevinternMcpServer({ workspaceDir: dir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const planTools = (await client.listTools()).tools.filter((tool) =>
        /_plans?(_|$)/.test(tool.name),
      );

      expect(planTools.map((tool) => tool.name).sort()).toEqual(definedNames);
      for (const operation of PLAN_OPERATIONS) {
        const tool = planTools.find((candidate) => candidate.name === operation.name);
        expect(tool).toMatchObject({
          title: operation.title,
          description: operation.description,
          annotations: {
            readOnlyHint: operation.hints.readOnly,
            destructiveHint: operation.hints.destructive,
            idempotentHint: operation.hints.idempotent,
            openWorldHint: false,
          },
        });
        expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(
          Object.keys(operation.inputShape),
        );
      }
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
