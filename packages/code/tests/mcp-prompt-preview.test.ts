/** `list_automations` and `get_workspace_config` return prompt previews, not prompt text. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { withPromptPreview } from "../src/lib/mcp/prompt-preview";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import type { McpToolProfile } from "../src/lib/mcp/tool-result";
import { handleAutomations } from "../src/lib/observability/dashboard-api";
import { handleWorkspace } from "../src/lib/observability/dashboard-workspace";
import { RunStore } from "../src/lib/state/run-recorder";
import {
  createWorkerDashboardData,
  runWorkerReadCommand,
} from "../src/lib/worker/dashboard-read-cli";
import { workspaceDbPath, workspaceStateDir } from "../src/lib/workspace/paths";

const FILE_COUNT = 32;
const SECRET = "ghp_SENTINEL_inline_repo_token_9f3a";

/** About 6,000 characters over many lines, ending in a marker only the full text has. */
function longPrompt(name: string): string {
  const line = `Check the ${name} area and report what changed.\n`;
  return `# ${name}\n\n${line.repeat(Math.ceil(6000 / line.length))}END-OF-${name}\n`;
}

interface Entry {
  id: string;
  prompt?: string;
  promptPreview?: string;
  promptChars?: number;
  promptFile?: string;
  promptError?: string;
}

function automation(id: string, source: string): string {
  return `\n[[automations]]\nid = "${id}"\nenabled = true\ncron = "0 3 * * *"\nrepo = "web"\n${source}\n`;
}

let root: string;
let workspaceDir: string;
let inlinePrompt: string;
const clients: Client[] = [];

async function connect(profile?: McpToolProfile): Promise<Client> {
  const server = createDevinternMcpServer({ workspaceDir, profile });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  // The client validates results against the output schemas it has listed.
  await client.listTools();
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, name).toBeFalsy();
  const text = (result.content as { text: string }[]).map((part) => part.text).join("");
  expect(JSON.parse(JSON.stringify(result.structuredContent))).toEqual(JSON.parse(text));
  return text;
}

async function callJson<T>(client: Client, name: string, args?: Record<string, unknown>) {
  return JSON.parse(await callText(client, name, args)) as T;
}

function byId(entries: Entry[], id: string): Entry {
  const entry = entries.find((item) => item.id === id);
  if (!entry) throw new Error(`no automation ${id}`);
  return entry;
}

function cliAutomations(): Entry[] {
  let stdout = "";
  const code = runWorkerReadCommand("automations", ["--json", "--workspace", workspaceDir], {
    stdout: (text) => (stdout += text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  return (JSON.parse(stdout) as { automations: Entry[] }).automations;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-preview-"));
  workspaceDir = join(root, "workspace");
  mkdirSync(join(workspaceDir, "prompts"), { recursive: true });
  mkdirSync(workspaceStateDir(workspaceDir), { recursive: true });
  new RunStore(workspaceDbPath(workspaceDir)).close();
  inlinePrompt = longPrompt("inline");
  writeFileSync(join(root, "outside.md"), longPrompt("outside"));
  let toml = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[repos.env]
GITHUB_TOKEN = "${SECRET}"
`;
  for (let i = 0; i < FILE_COUNT; i++) {
    writeFileSync(join(workspaceDir, "prompts", `file-${i}.md`), longPrompt(`file-${i}`));
    toml += automation(`file-${i}`, `prompt_file = "prompts/file-${i}.md"`);
  }
  toml += automation("inline", `prompt = ${JSON.stringify(inlinePrompt)}`);
  toml += automation("missing", 'prompt_file = "prompts/missing.md"');
  toml += automation("outside", `prompt_file = ${JSON.stringify(join(root, "outside.md"))}`);
  writeFileSync(join(workspaceDir, "workspace.toml"), toml);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  rmSync(root, { recursive: true, force: true });
});

describe("withPromptPreview", () => {
  test("keeps other fields, collapses whitespace, and counts the original text", () => {
    expect(withPromptPreview({ id: "a", prompt: "# Title\n\n  Do it.\n" })).toEqual({
      id: "a",
      promptPreview: "# Title Do it.",
      promptChars: 18,
    });
  });

  test("cuts long prompts without splitting an emoji", () => {
    const { promptPreview } = withPromptPreview({ prompt: "🔄".repeat(200) });
    expect(promptPreview).toBe(`${"🔄".repeat(120)}…`);
  });
});

describe("prompt previews over MCP", () => {
  test("both results stay small and hold no full prompt", async () => {
    const client = await connect();
    const list = await callText(client, "list_automations");
    const config = await callText(client, "get_workspace_config");
    expect(list.length).toBeLessThan(60_000);
    expect(config.length).toBeLessThan(60_000);
    expect(list).not.toContain("END-OF-");
    const { text, summary } = JSON.parse(config) as {
      text: string;
      summary: { config: { automations: Entry[] } };
    };
    expect(JSON.stringify(summary)).not.toContain("END-OF-");
    // The raw file is unchanged, so the inline prompt is still in it.
    expect(text).toContain("END-OF-inline");

    const listed = (JSON.parse(list) as { automations: Entry[] }).automations;
    for (const entries of [listed, summary.config.automations]) {
      expect(entries).toHaveLength(FILE_COUNT + 3);
      for (const entry of entries) {
        expect(entry).not.toHaveProperty("prompt");
        expect(entry.promptPreview).not.toContain("\n");
      }
      const file = byId(entries, "file-0");
      expect(file.promptFile).toBe("prompts/file-0.md");
      expect(file.promptPreview).toStartWith("# file-0 Check the file-0 area");
      expect(file.promptChars).toBe(longPrompt("file-0").length);
      const inline = byId(entries, "inline");
      expect(inline.promptFile).toBeUndefined();
      expect(inline.promptChars).toBe(inlinePrompt.length);
      expect(byId(entries, "missing")).toMatchObject({
        promptPreview: "",
        promptChars: 0,
        promptFile: "prompts/missing.md",
        promptError: expect.stringContaining("does not exist"),
      });
    }
  });

  test("list_automations otherwise matches the CLI, which keeps the full prompt", async () => {
    const { automations } = await callJson<{ automations: Entry[] }>(
      await connect(),
      "list_automations",
    );
    const cli = cliAutomations();
    expect(byId(cli, "file-0").prompt).toBe(longPrompt("file-0"));
    expect(byId(cli, "inline").prompt).toBe(inlinePrompt);
    const without = (entry: Entry) => ({
      ...entry,
      prompt: undefined,
      promptPreview: undefined,
      promptChars: undefined,
    });
    expect(automations.map(without)).toEqual(cli.map(without));
  });

  test("the dashboard routes keep the full prompt", () => {
    const data = createWorkerDashboardData(workspaceDir);
    try {
      const { automations } = handleAutomations(data).body as { automations: Entry[] };
      const { config } = handleWorkspace(data).body as { config: { automations: Entry[] } };
      for (const entries of [automations, config.automations]) {
        expect(byId(entries, "file-0").prompt).toBe(longPrompt("file-0"));
        expect(byId(entries, "inline").prompt).toBe(inlinePrompt);
        expect(byId(entries, "file-0")).not.toHaveProperty("promptPreview");
      }
    } finally {
      data.close();
    }
  });

  test.each(["workspace", "page"] as const)(
    "the %s profile can read every full prompt",
    async (profile) => {
      const client = await connect(profile);
      const read = (automationId: string) =>
        callJson<{ ok: boolean; text?: string; baseHash?: string; note?: string }>(
          client,
          "get_automation_prompt",
          { automationId },
        );
      const file = await read("file-0");
      expect(file.text).toBe(longPrompt("file-0"));
      expect(file.baseHash).toMatch(/^[0-9a-f]{64}$/);
      const inline = await read("inline");
      expect(inline).toMatchObject({ ok: true, text: inlinePrompt });
      expect(inline.note).toContain("inline prompt");
      const outside = await read("outside");
      expect(outside).toMatchObject({ ok: true, text: longPrompt("outside") });
      for (const readOnly of [inline, outside]) expect(readOnly).not.toHaveProperty("baseHash");
      expect((await read("missing")).ok).toBe(false);
      expect((await read("nope")).ok).toBe(false);
    },
  );

  test("get_automation_prompt hides a workspace secret repeated in an inline prompt", async () => {
    const path = join(workspaceDir, "workspace.toml");
    const toml = await Bun.file(path).text();
    writeFileSync(path, toml + automation("leaky", `prompt = "Use ${SECRET} to push."`));
    const text = await callText(await connect("page"), "get_automation_prompt", {
      automationId: "leaky",
    });
    expect(text).not.toContain(SECRET);
    expect(text).toContain("to push.");
  });

  test("both propose tools accept what the read tools return", async () => {
    const client = await connect();
    const config = await callJson<{ text: string; baseHash: string }>(
      client,
      "get_workspace_config",
    );
    const change = await callJson<{ ok: boolean; diff: string }>(
      client,
      "propose_workspace_change",
      {
        toml: config.text.replace("END-OF-inline", "NEW-END"),
        baseHash: config.baseHash,
        rationale: "x",
      },
    );
    expect(change.ok).toBe(true);
    expect(change.diff).toContain("NEW-END");

    const { automations } = await callJson<{ automations: Entry[] }>(client, "list_automations");
    const automationId = byId(automations, "file-1").id;
    const prompt = await callJson<{ text: string; baseHash: string }>(
      client,
      "get_automation_prompt",
      { automationId },
    );
    const edit = await callJson<{ ok: boolean; diff: string }>(
      client,
      "propose_automation_prompt_change",
      {
        automationId,
        text: `${prompt.text}One more step.\n`,
        baseHash: prompt.baseHash,
        rationale: "x",
      },
    );
    expect(edit.ok).toBe(true);
    expect(edit.diff).toContain("+One more step.");
  });
});
