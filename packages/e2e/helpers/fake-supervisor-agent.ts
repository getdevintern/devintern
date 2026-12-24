/**
 * Scriptable plan supervisor agent. It stands in for the `claude` CLI: a
 * supervisor turn (recognized by `--mcp-config` and the supervisor prompt) is
 * answered from `E2E_SUPERVISOR_SCRIPT`, calling the turn's real MCP tools and
 * printing the stream-json events the claude-code harness parses. Every other
 * invocation is `fake-agent.ts`. Install it with `installSupervisorAgent`.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { McpStdioClient, toolText } from "./mcp-client";
import type { SupervisorLogEntry, SupervisorScript } from "./supervisor-script";

/** The opening of `supervisor-prompt.ts`; a task brief never contains it. */
const SUPERVISOR_PROMPT = "You are the DevIntern plan supervisor.";

interface McpConfigFile {
  mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
}

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1] ?? "";
const configPath = argv.includes("--mcp-config") ? argv[argv.indexOf("--mcp-config") + 1] : "";
const scriptPath = process.env.E2E_SUPERVISOR_SCRIPT;

if (scriptPath && configPath && prompt.includes(SUPERVISOR_PROMPT)) {
  await supervisorTurn(scriptPath, configPath);
} else {
  if (scriptPath) failOnce(scriptPath);
  await import("./fake-agent");
}

function readScript(path: string): SupervisorScript {
  return JSON.parse(readFileSync(path, "utf8")) as SupervisorScript;
}

/** The first run of the marked task fails for a reason no retry rule calls temporary. */
function failOnce(path: string): void {
  const marker = readScript(path).failOnceMarker;
  const sentinel = `${path}.failed`;
  if (!marker || !prompt.includes(marker) || existsSync(sentinel)) return;
  writeFileSync(sentinel, "failed once\n");
  console.log("E2E deliberate failure: the fixture cannot make this change.");
  process.exit(1);
}

async function supervisorTurn(path: string, config: string): Promise<void> {
  const logPath = `${path}.log`;
  const log = (entry: SupervisorLogEntry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  const previous = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const index = previous.split("\n").filter((line) => line.includes('"kind":"turn"')).length;
  // The prompt is left out of `flags`; the config file (with its token) is never logged.
  log({ kind: "turn", prompt, flags: argv.filter((arg) => arg !== prompt) });
  const turn = readScript(path).turns[index];
  if (!turn) throw new Error(`no scripted supervisor turn #${index + 1}`);

  const servers = (JSON.parse(readFileSync(config, "utf8")) as McpConfigFile).mcpServers;
  const server = Object.values(servers)[0]!;
  const client = new McpStdioClient(
    "",
    { ...(process.env as Record<string, string>), ...server.env },
    process.cwd(),
    [server.command, ...server.args],
  );
  const emit = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
  emit({ type: "system", subtype: "init", session_id: "e2e-supervisor" });
  try {
    await client.initialize();
    log({ kind: "tools", names: await client.toolNames() });
    for (const [number, call] of turn.calls.entries()) {
      const id = `toolu_${number}`;
      const name = `mcp__${Object.keys(servers)[0]}__${call.tool}`;
      const use = { type: "tool_use", id, name, input: call.arguments ?? {} };
      emit({ type: "assistant", message: { id: `msg_${number}`, content: [use] } });
      const result = await client.callTool(call.tool, call.arguments);
      const text = toolText(result);
      const isError = result.isError === true;
      log({ kind: "call", tool: call.tool, isError, text });
      const block = { type: "tool_result", tool_use_id: id, content: text, is_error: isError };
      emit({ type: "user", message: { content: [block] } });
    }
  } finally {
    await client.close();
  }
  const reply = [{ type: "text", text: turn.reply }];
  emit({ type: "assistant", message: { id: "msg_reply", content: reply } });
  emit({ type: "result", subtype: "success", is_error: false, result: turn.reply });
}
