/**
 * `devintern mcp`: serve the DevIntern MCP server over stdio.
 *
 * stdout is the JSON-RPC channel, so anything else a library prints with
 * `console.log` is redirected to stderr before the server starts.
 */

import { parseArgs } from "util";

import { resolveSelectedWorkspace } from "../worker/dashboard-read-cli";

export function mcpUsage(): string {
  return [
    "Usage: devintern mcp [--workspace <path>]",
    "",
    "Run a Model Context Protocol server over stdio so a coding agent (Claude Code,",
    "Codex, ...) can inspect this worker workspace and propose changes: runs, stats,",
    "queue, logs, workspace.toml, env and usage status. Config changes, task proposals and",
    "automation runs wait for `devintern worker proposals apply <id>`. Delegating a task",
    "(like `devintern worker add`, unless [mcp] allow_direct_delegation = false), waiting",
    "for it, editing or cancelling an ad-hoc task, and clearing a harness usage limit act",
    "directly, like `worker add`, `wait`, `task update`, `cancel` and `harness clear-limit`.",
    "",
    "Example:",
    "  claude mcp add devintern -- devintern mcp",
    "",
    "Options:",
    "  --workspace <path>  Use this workspace.toml or workspace directory (default:",
    "                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)",
    "  -h, --help          Display this help message",
    "",
  ].join("\n");
}

/** Keep stdout for JSON-RPC: route console output to stderr. */
function redirectConsoleToStderr(): void {
  const toStderr = (...args: unknown[]): void => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

/**
 * Parse arguments, then serve until stdin closes. Exits with 1 on a bad
 * argument or workspace path.
 */
export async function runMcpCommand(args: string[]): Promise<never> {
  let values: { workspace?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: { workspace: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    process.stderr.write(
      `❌ ${error instanceof Error ? error.message : String(error)}\n   Run \`devintern mcp --help\` for usage.\n`,
    );
    process.exit(1);
  }
  if (values.help) {
    process.stdout.write(mcpUsage());
    process.exit(0);
  }
  const workspace = resolveSelectedWorkspace(values.workspace);
  if (!workspace.ok) {
    process.stderr.write(`❌ ${workspace.error}\n`);
    process.exit(1);
  }

  redirectConsoleToStderr();
  const [{ StdioServerTransport }, { createDevinternMcpServer }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("./server"),
  ]);
  const server = createDevinternMcpServer({ workspaceDir: workspace.dir });
  const transport = new StdioServerTransport();
  // The client ends the session by closing stdin.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  await server.connect(transport);
  return new Promise<never>(() => {
    // Served until stdin closes.
  });
}
