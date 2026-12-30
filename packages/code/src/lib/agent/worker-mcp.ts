/**
 * Extra MCP servers for worker task runs (`[mcp_servers.<name>]` in
 * `workspace.toml`, parsed by `workspace/mcp-servers.ts`).
 *
 * {@link planWorkerMcp} decides, per run, which declared servers the active
 * harness can really take: it must inject MCP servers, enforce the server's
 * tool allow-list, and keep the server's env off the command line, and the
 * sandbox must let the server start. A server that cannot be taken is left
 * out with a reason, never run with every tool. {@link buildWorkerInvocation}
 * applies the plan to the options of an implementation or analysis run.
 *
 * Env is passed by reference: the declaration names variables, and the values
 * come from the run's own environment (workspace `.env`, repo env). They go to
 * the harness only through `AgentRunOptions.mcpServers`, which keeps them out
 * of argv (a 0600 temp file for Claude Code, the agent's process environment
 * for Codex), and never into a log line.
 */

import { buildHarnessInvocation, isConstrainedMode } from "@devintern/agent-harness";
import type {
  AgentHarness,
  AgentRunOptions,
  HarnessInvocation,
  McpServerConfig,
} from "@devintern/agent-harness";

import { mcpServerAppliesToRepo, loadWorkerMcpServers } from "../workspace/mcp-servers";
import type { WorkerMcpServer } from "../workspace/mcp-servers";
import { resolveWorkspaceDir } from "../workspace/paths";
import { getSandbox } from "./sandbox";

/** The harness traits that decide whether a server can be injected. */
type McpCapableHarness = Pick<
  AgentHarness,
  | "displayName"
  | "supportsMcpConfig"
  | "supportsMcpToolAllowList"
  | "mcpEnvViaProcessEnv"
  | "renderMcpConfigFile"
  | "readonlyModeAllowsInjectedMcpTools"
>;

/** A declared server a run leaves out, and why. */
export interface SkippedMcpServer {
  server: string;
  reason: string;
}

/** The servers one run gets and the ones it leaves out. */
export interface WorkerMcpPlan {
  servers: Record<string, McpServerConfig>;
  skipped: SkippedMcpServer[];
}

export interface WorkerMcpPlanInput {
  harness: McpCapableHarness;
  /** Declared servers (all repos). */
  declared: readonly WorkerMcpServer[];
  /** The run's `[[repos]]` name; without one no server applies. */
  repo: string | undefined;
  /** The run's environment, where `env` references are looked up. */
  env: Readonly<Record<string, string | undefined>>;
  /** Mode of the run: a read-only run cannot keep its built-in tools next to injected servers. */
  mode?: AgentRunOptions["mode"];
  /** Provider wrapping the agent (`nono`, `docker`, ...), if any. */
  sandbox?: string;
}

/** Why the harness (and sandbox) cannot take this server, or undefined when it can. */
function unsupportedReason(server: WorkerMcpServer, input: WorkerMcpPlanInput): string | undefined {
  const { harness, sandbox } = input;
  if (harness.supportsMcpConfig !== true) {
    return `${harness.displayName} cannot take injected MCP servers`;
  }
  if (server.tools !== "all" && harness.supportsMcpToolAllowList !== true) {
    return `${harness.displayName} cannot enforce a tool allow-list, so the server's tools cannot be limited`;
  }
  if (server.env.length > 0 && !harness.renderMcpConfigFile && !harness.mcpEnvViaProcessEnv) {
    return `${harness.displayName} would pass the server's env on the command line`;
  }
  if (isConstrainedMode(input.mode) && harness.readonlyModeAllowsInjectedMcpTools) {
    return `a read-only ${harness.displayName} run would lose its built-in tools next to injected servers`;
  }
  if (sandbox === "docker") {
    return "Docker Sandboxes runs the agent in a microVM that sees neither the host's temp files nor the agent's environment, so the server cannot be configured there";
  }
  return undefined;
}

/**
 * Pick the servers a run gets.
 *
 * @param input - Harness, declared servers, repo, environment and sandbox of the run
 */
export function planWorkerMcp(input: WorkerMcpPlanInput): WorkerMcpPlan {
  const plan: WorkerMcpPlan = { servers: {}, skipped: [] };
  if (!input.repo) return plan;
  const repo = input.repo;
  for (const server of input.declared) {
    if (!mcpServerAppliesToRepo(server, repo)) continue;
    const reason = unsupportedReason(server, input);
    if (reason) {
      plan.skipped.push({ server: server.name, reason });
      continue;
    }
    const unset = server.env.filter((name) => !input.env[name]);
    if (unset.length > 0) {
      plan.skipped.push({
        server: server.name,
        reason: `${unset.join(", ")} ${unset.length === 1 ? "is" : "are"} not set in the environment of repo "${repo}"`,
      });
      continue;
    }
    const env: Record<string, string> = {};
    for (const name of server.env) env[name] = input.env[name]!;
    plan.servers[server.name] = {
      command: server.command,
      args: [...server.args],
      ...(server.env.length > 0 ? { env } : {}),
      allowedTools: server.tools,
    };
  }
  return plan;
}

/** The text of a skip line for a worker log. */
export function describeSkippedMcpServer(skipped: SkippedMcpServer): string {
  return `⚠️  MCP server "${skipped.server}" left out of this run: ${skipped.reason}`;
}

/**
 * Add the workspace's MCP servers for this run's repo to the run options.
 * Servers the harness cannot take are logged and left out; the run proceeds.
 *
 * @param harness - The harness about to run
 * @param options - Run options of the implementation or analysis run
 */
export async function withWorkerMcp(
  harness: AgentHarness,
  options: AgentRunOptions,
): Promise<AgentRunOptions> {
  const repo = process.env.DEVINTERN_WORKSPACE_REPO;
  if (!repo || options.mcpServers) return options;
  const loaded = loadWorkerMcpServers(resolveWorkspaceDir());
  if (!loaded.ok) {
    console.warn(`⚠️  MCP servers not applied to this run: ${loaded.error}`);
    return options;
  }
  if (!loaded.servers.some((server) => mcpServerAppliesToRepo(server, repo))) return options;
  const sandbox = (await getSandbox(harness.name))?.provider.name;
  const plan = planWorkerMcp({
    harness,
    declared: loaded.servers,
    repo,
    env: process.env,
    mode: options.mode,
    sandbox,
  });
  for (const skipped of plan.skipped) console.warn(describeSkippedMcpServer(skipped));
  if (Object.keys(plan.servers).length === 0) return options;
  console.log(`🔌 MCP servers for this run: ${Object.keys(plan.servers).join(", ")}`);
  return { ...options, mcpServers: plan.servers, keepUserMcpServers: true };
}

/**
 * {@link buildHarnessInvocation} for a worker task run: the options gain the
 * workspace's MCP servers first. Call `cleanup` once the agent has exited; it
 * removes the temp config file that holds the servers' env values.
 *
 * @param harness - The harness about to run
 * @param executablePath - Resolved harness executable
 * @param options - Run options of the implementation or analysis run
 */
export async function buildWorkerInvocation(
  harness: AgentHarness,
  executablePath: string,
  options: AgentRunOptions,
): Promise<HarnessInvocation> {
  const invocation = await buildHarnessInvocation(
    harness,
    executablePath,
    await withWorkerMcp(harness, options),
  );
  const release = invocation.cleanup;
  if (!release) return invocation;
  // The file holds env values: remove it even when the run dies before cleanup.
  const onExit = (): void => release();
  process.once("exit", onExit);
  return {
    ...invocation,
    cleanup: () => {
      process.removeListener("exit", onExit);
      release();
    },
  };
}
