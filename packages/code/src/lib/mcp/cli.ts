/**
 * `devintern mcp`: serve the DevIntern MCP server over stdio.
 *
 * stdout is the JSON-RPC channel, so anything else a library prints with
 * `console.log` is redirected to stderr before the server starts.
 */

import { parseArgs } from "util";

import { errorDetails } from "../cli/error-codes";
import { resolveSelectedWorkspace } from "../worker/dashboard-read-cli";
import { MCP_PROFILES, MCP_PROFILE_ENV, DEFAULT_MCP_PROFILE, isMcpProfile } from "./profiles";

export function mcpUsage(): string {
  return [
    "Usage: devintern mcp [--workspace <path>] [--profile full|delegate]",
    "",
    "Run a Model Context Protocol server over stdio so a coding agent (Claude Code,",
    "Codex, ...) can inspect this worker workspace and propose changes: runs, stats,",
    "queue, logs, workspace.toml, env and usage status. Config changes, task proposals and",
    "automation runs wait for `devintern worker proposals apply <id>`. Delegating a task",
    "(like `devintern worker add`, unless [mcp] allow_direct_delegation = false), waiting",
    "for it, editing or cancelling an ad-hoc task, and clearing a harness usage limit act",
    "directly, like `worker add`, `wait`, `task update`, `cancel` and `harness clear-limit`.",
    "",
    "Coding agents that only hand work to the worker should use --profile delegate",
    "(delegate_task, wait_for_tasks, get_task, list_my_tasks, update_task, cancel_task,",
    "get_overview, propose_task and the plan tools). The default, full, registers every tool.",
    "",
    "Example:",
    "  claude mcp add devintern -- devintern mcp --profile delegate",
    "",
    "Options:",
    "  --workspace <path>  Use this workspace.toml or workspace directory (default:",
    "                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)",
    "  --profile <name>    Tool set to register: full (default) or delegate. Also set with",
    "                      DEVINTERN_MCP_PROFILE",
    "  --connect <socket>  Relay stdio to an MCP bridge socket the dashboard opened",
    "                      for an assistant turn (internal; needs --token)",
    "  --token <token>     Bridge token sent before relaying (with --connect)",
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
  let values: {
    workspace?: string;
    profile?: string;
    connect?: string;
    token?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        workspace: { type: "string" },
        profile: { type: "string" },
        connect: { type: "string" },
        token: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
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
  if (values.connect !== undefined) {
    if (!values.token) {
      process.stderr.write("❌ --connect needs --token.\n");
      process.exit(1);
    }
    const { relayStdioToBridge } = await import("./bridge");
    return relayStdioToBridge(values.connect, values.token);
  }
  const requested = values.profile ?? process.env[MCP_PROFILE_ENV]?.trim() ?? "";
  const profile = requested === "" ? DEFAULT_MCP_PROFILE : requested;
  if (!isMcpProfile(profile)) {
    const source = values.profile === undefined ? MCP_PROFILE_ENV : "--profile";
    const message = `Unknown MCP profile "${profile}" (${source}). Valid profiles: ${MCP_PROFILES.join(", ")}.`;
    const details = errorDetails(
      "invalid_arguments",
      { workspaceDir: "", configPath: "" },
      {
        nextSteps: MCP_PROFILES.map((name) => ({
          id: `profile-${name}`,
          message: `Use the ${name} profile.`,
          command: `devintern mcp --profile ${name}`,
        })),
      },
    );
    // stdout is reserved for JSON-RPC, so the machine-readable failure goes to stderr.
    process.stderr.write(`${JSON.stringify({ ok: false, error: message, ...details })}\n`);
    process.exit(1);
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
  const server = createDevinternMcpServer({ workspaceDir: workspace.dir }, profile);
  const transport = new StdioServerTransport();
  // The client ends the session by closing stdin.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  await server.connect(transport);
  return new Promise<never>(() => {
    // Served until stdin closes.
  });
}
