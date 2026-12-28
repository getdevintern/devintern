/**
 * Scriptable plan supervisor agent. It stands in for the `claude` CLI: a
 * supervisor turn (recognized by `--mcp-config` and the supervisor prompt) is
 * answered from `E2E_SUPERVISOR_SCRIPT`, calling the turn's real MCP tools and
 * printing the stream-json events the claude-code harness parses. A conformance
 * review is answered the same way from the script's `reviews`, after reading the
 * diff file its prompt names. Every other invocation is `fake-agent.ts`. Install
 * it with `installSupervisorAgent`.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { McpStdioClient, toolText } from "./mcp-client";
import { turnLogPath } from "./supervisor-script";
import type { ScriptedKind, SupervisorLogEntry, SupervisorScript } from "./supervisor-script";

/** The opening of `supervisor-prompt.ts`; a task brief never contains it. */
const SUPERVISOR_PROMPT = "You are the DevIntern plan supervisor.";
/** The opening of the reviewer's prompt (`conformance.ts`). */
const REVIEWER_PROMPT = "You are the DevIntern conformance reviewer.";

interface McpConfigFile {
  mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
}

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1] ?? "";
const configPath = argv.includes("--mcp-config") ? argv[argv.indexOf("--mcp-config") + 1] : "";
const scriptPath = process.env.E2E_SUPERVISOR_SCRIPT;

if (scriptPath && configPath && prompt.includes(SUPERVISOR_PROMPT)) {
  await scriptedTurn(scriptPath, configPath, "turns");
} else if (scriptPath && configPath && prompt.includes(REVIEWER_PROMPT)) {
  await scriptedTurn(scriptPath, configPath, "reviews");
} else {
  if (scriptPath) await failOnce(scriptPath);
  await import("./fake-agent");
}

function readScript(path: string): SupervisorScript {
  return JSON.parse(readFileSync(path, "utf8")) as SupervisorScript;
}

/**
 * The first run of the marked task (or the first `failures` runs) fails, by
 * default for a reason no retry rule calls temporary.
 */
async function failOnce(path: string): Promise<void> {
  const script = readScript(path);
  const { failOnceMarker: marker, failures = 1, failureGate } = script;
  const sentinel = `${path}.failed`;
  if (!marker || !prompt.includes(marker)) return;
  const failed = existsSync(sentinel) ? readFileSync(sentinel, "utf8").split("\n").length - 1 : 0;
  if (failed >= failures) return;
  appendFileSync(sentinel, "failed\n");
  // Under the fixture's 3-minute agent timeout, so this error is the one shown.
  const deadline = Date.now() + 170_000;
  while (failed > 0 && failureGate && !existsSync(failureGate)) {
    if (Date.now() >= deadline)
      throw new Error(`the failure gate was never opened: ${failureGate}`);
    await Bun.sleep(50);
  }
  console.log(
    script.failureMessage ?? "E2E deliberate failure: the fixture cannot make this change.",
  );
  process.exit(1);
}

async function scriptedTurn(path: string, config: string, kind: ScriptedKind): Promise<void> {
  const logPath = turnLogPath(path, kind);
  const log = (entry: SupervisorLogEntry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  const previous = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const index = previous.split("\n").filter((line) => line.includes('"kind":"turn"')).length;
  // The prompt is left out of `flags`; the config file (with its token) is never logged.
  log({ kind: "turn", prompt, flags: argv.filter((arg) => arg !== prompt) });
  const turn = readScript(path)[kind]?.[index];
  if (!turn) throw new Error(`no scripted entry #${index + 1} in ${kind}`);
  if (turn.usageLimit) {
    console.error(turn.usageLimit);
    process.exit(1);
  }
  if (kind === "reviews") {
    const diff = /^The whole diff \(\d+ lines\) is in this file:\n(.+)$/m.exec(prompt)?.[1];
    if (!diff) throw new Error("the reviewer's prompt names no diff file");
    log({ kind: "diff", path: diff, content: readFileSync(diff, "utf8") });
  }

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
