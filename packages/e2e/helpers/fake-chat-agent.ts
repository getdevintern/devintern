/**
 * Stub `claude` for dashboard assistant chat turns. A chat turn (stream-json
 * with partial messages and `--mcp-config`) is answered with the next entry of
 * `E2E_CHAT_SCRIPT`, calling the turn's real MCP tools. Every other invocation
 * is a task run: it reads the attachment copies its prompt names, then hands
 * over to `fake-agent.ts`. Install it with `AssistantChatFixture`.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ChatAgentEntry, ChatScript } from "./assistant-chat";
import { McpStdioClient, toolJson, toolText } from "./mcp-client";

interface McpConfigFile {
  mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
}

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1] ?? "";
const scriptPath = process.env.E2E_CHAT_SCRIPT!;
const logPath = `${scriptPath}.log`;
const log = (entry: ChatAgentEntry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
const emit = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

if (argv.includes("--include-partial-messages") && argv.includes("--mcp-config")) {
  await chatTurn();
} else {
  for (const path of new Set(argv.join("\n").match(/[^\s`]+\/injected\/[^\s`]+\.txt/g))) {
    log({ kind: "run-file", path, content: readFileSync(path, "utf8") });
  }
  await import("./fake-agent");
}

/** One assistant message as Claude Code streams it: partial deltas, then the whole block. */
function say(id: string, text: string): void {
  const wrap = (event: Record<string, unknown>) => emit({ type: "stream_event", event });
  wrap({ type: "message_start", message: { id } });
  wrap({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  wrap({ type: "content_block_stop", index: 0 });
  emit({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
}

async function chatTurn(): Promise<void> {
  const previous = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const index = previous.split("\n").filter((line) => line.includes('"kind":"turn"')).length;
  const resumed = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : undefined;
  const session = resumed ?? `e2e-session-${crypto.randomUUID()}`;
  const upload = /^- (.+\/assistant\/uploads\/.+)$/m.exec(prompt)?.[1];
  log({
    kind: "turn",
    pid: process.pid,
    session,
    prompt,
    // The MCP config (with the bridge token) is never logged, only its path.
    flags: argv.filter((arg) => arg !== prompt),
    ...(upload ? { uploadContent: readFileSync(upload, "utf8") } : {}),
  });
  const turn = (JSON.parse(readFileSync(scriptPath, "utf8")) as ChatScript)[index];
  if (!turn) throw new Error(`no scripted chat turn #${index + 1}`);
  emit({ type: "system", subtype: "init", session_id: session });
  if (turn.recorded) {
    process.stdout.write(turn.recorded.stdout);
    process.exit(turn.recorded.exitCode);
  }
  if (turn.limit) {
    console.error(turn.limit);
    process.exit(1);
  }
  say(`msg_${index}_a`, turn.text);
  if (turn.hold) {
    const deadline = Date.now() + 60_000;
    while (!existsSync(`${scriptPath}.gate-${index}`)) {
      if (Date.now() > deadline) throw new Error("chat turn gate was never released");
      await Bun.sleep(50);
    }
  }
  if (turn.proposeConfig) await proposeConfig(turn.proposeConfig);
  const task = turn.proposeTask;
  if (task) await withMcp((call) => call("propose_task", task));
  if (turn.delegate) {
    const body = `Change the greeting to Hello, world! as ${upload} describes, then run bun test.`;
    await withMcp((call) =>
      call("delegate_task", { repo: turn.delegate, title: "Apply the attached spec", body }),
    );
  }
  if (turn.rest) say(`msg_${index}_b`, turn.rest);
  emit({ type: "result", subtype: "success", is_error: false, result: turn.rest ?? turn.text });
}

type ToolCall = <T>(tool: string, args: Record<string, unknown>) => Promise<T>;

/** Call `run` with a caller for the tools of the turn's own `devintern mcp`. */
async function withMcp(run: (call: ToolCall) => Promise<unknown>): Promise<void> {
  const config = argv[argv.indexOf("--mcp-config") + 1]!;
  const servers = (JSON.parse(readFileSync(config, "utf8")) as McpConfigFile).mcpServers;
  const [name, server] = Object.entries(servers)[0]!;
  const env = { ...(process.env as Record<string, string>), ...server.env };
  const client = new McpStdioClient("", env, process.cwd(), [server.command, ...server.args]);
  let count = 0;
  try {
    await client.initialize();
    await run(async <T>(tool: string, input: Record<string, unknown>) => {
      const id = `toolu_${++count}`;
      const block = { type: "tool_use", id, name: `mcp__${name}__${tool}`, input };
      emit({ type: "assistant", message: { id: `msg_tool_${count}`, content: [block] } });
      const result = await client.callTool(tool, input);
      const output = { type: "tool_result", tool_use_id: id, content: toolText(result) };
      emit({
        type: "user",
        message: { content: [{ ...output, is_error: result.isError === true }] },
      });
      return toolJson<T>(result);
    });
  } finally {
    await client.close();
  }
}

/** Read the config through MCP and propose one replacement in it. */
async function proposeConfig([from, to]: [string, string]): Promise<void> {
  await withMcp(async (call) => {
    const config = await call<{ text: string; baseHash: string }>("get_workspace_config", {});
    await call("propose_workspace_change", {
      toml: config.text.replace(from, to),
      baseHash: config.baseHash,
      rationale: "e2e",
    });
  });
}
