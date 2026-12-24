/**
 * One supervisor turn: a harness turn on the dashboard assistant's plumbing
 * (`assistant/harness-turn.ts`: the same harness CLI, agent sandbox and
 * usage-limit detection), with an MCP server scoped to the plan's tools
 * instead of the full `devintern` server.
 */

import { mkdirSync } from "fs";
import { join } from "path";

import { UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness, AgentStreamEvent, SandboxPolicy } from "@devintern/agent-harness";

import { launchHarnessTurn } from "../assistant/harness-turn";
import type { AssistantTurnSpec, RunningAssistantTurn } from "../assistant/harness-turn";
import { devinternMcpServer } from "../assistant/service";
import { DEVINTERN_MCP_SERVER } from "../assistant/proposal-parts";
import { startMcpBridge } from "../mcp/bridge";
import type { McpBridge } from "../mcp/bridge";
import { createSupervisorMcpServer } from "../mcp/supervisor-tools";
import type { AssistantSettings } from "../workspace/config-types";
import type { SupervisorToolbox } from "./supervisor-toolbox";
import { secretPaths } from "../assistant/turn-policy";

/** What a launcher receives: the assistant's turn spec plus the toolbox (for fakes). */
export interface SupervisorTurnSpec extends AssistantTurnSpec {
  toolbox: SupervisorToolbox;
}

/** Starts a supervisor turn; tests inject a fake that calls `spec.toolbox`. */
export type SupervisorTurnLauncher = (spec: SupervisorTurnSpec) => Promise<RunningAssistantTurn>;

/** The real launcher: the assistant's harness turn (the toolbox reaches it over MCP). */
export const launchSupervisorHarnessTurn: SupervisorTurnLauncher = (spec) =>
  launchHarnessTurn(spec);

/** Starts the plan-scoped MCP bridge; tests stub it. */
export type SupervisorBridgeStarter = (
  workspaceDir: string,
  toolbox: SupervisorToolbox,
) => Promise<McpBridge>;

/** The real bridge: a socket that serves {@link createSupervisorMcpServer}. */
export const startSupervisorBridge: SupervisorBridgeStarter = (workspaceDir, toolbox) =>
  startMcpBridge(workspaceDir, async (transport) => {
    const server = createSupervisorMcpServer({ workspaceDir }, toolbox);
    await server.connect(transport);
    return { close: () => server.close() };
  });

/** Inputs of {@link runSupervisorTurn}. */
export interface SupervisorTurnRun {
  workspaceDir: string;
  planId: string;
  harness: AgentHarness;
  prompt: string;
  toolbox: SupervisorToolbox;
  /** Model/effort overrides (the assistant's, when its harness is the one in use). */
  model?: string;
  effort?: AssistantTurnSpec["effort"];
  /** Registered checkouts the agent may read. */
  checkoutPaths: readonly string[];
  /** `[assistant] allow_unsandboxed`. */
  allowUnsandboxed: boolean;
  launcher?: SupervisorTurnLauncher;
  startBridge?: SupervisorBridgeStarter;
  /** Kills the turn when aborted (worker shutdown). */
  signal?: AbortSignal;
}

/** How a turn ended. */
export type SupervisorTurnResult =
  | { ok: true; summary: string; /** The agent's whole closing text. */ text: string }
  | { ok: false; usageLimit: UsageLimitError }
  | { ok: false; error: string };

/** Working directory of a plan's supervisor turns (the only writable path). */
export function supervisorTurnDir(workspaceDir: string, planId: string): string {
  return join(workspaceDir, "orchestrator", planId);
}

/**
 * Sandbox grants of a turn: only its own directory is writable, the
 * workspace and checkouts are read-only, the env files and stored OAuth
 * tokens are unreadable. The plan tools run in the worker behind the bridge socket.
 */
function turnPolicy(run: SupervisorTurnRun, dir: string, socket: string): Partial<SandboxPolicy> {
  return {
    writablePaths: [dir],
    fileToolWritablePaths: [dir],
    readablePaths: [run.workspaceDir, ...run.checkoutPaths],
    denyReadPaths: secretPaths(run.workspaceDir),
    unixSockets: [socket],
  };
}

/** The agent's closing text of a turn, trimmed for the timeline. */
function summaryOf(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > 500 ? `${trimmed.slice(0, 499)}…` : trimmed;
}

/**
 * Run one turn to completion. Never throws: a usage limit and any other
 * failure come back as a result so the caller can wait or ask.
 */
export async function runSupervisorTurn(run: SupervisorTurnRun): Promise<SupervisorTurnResult> {
  const dir = supervisorTurnDir(run.workspaceDir, run.planId);
  let bridge: McpBridge | undefined;
  let text = "";
  const onEvent = (event: AgentStreamEvent): void => {
    if (event.type === "text-delta") text += event.delta;
    else if (event.type === "text-end") text += "\n";
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    bridge = await (run.startBridge ?? startSupervisorBridge)(run.workspaceDir, run.toolbox);
    const running = await (run.launcher ?? launchSupervisorHarnessTurn)({
      harness: run.harness,
      prompt: run.prompt,
      workspaceDir: run.workspaceDir,
      cwd: dir,
      ...(run.model ? { model: run.model } : {}),
      ...(run.effort ? { effort: run.effort } : {}),
      policy: turnPolicy(run, dir, bridge.socketPath),
      mcpServers: { [DEVINTERN_MCP_SERVER]: devinternMcpServer(bridge) },
      allowUnsandboxed: run.allowUnsandboxed,
      onEvent,
      toolbox: run.toolbox,
    });
    const kill = () => running.kill();
    if (run.signal?.aborted) kill();
    run.signal?.addEventListener("abort", kill, { once: true });
    try {
      await running.done;
    } finally {
      run.signal?.removeEventListener("abort", kill);
    }
    return { ok: true, summary: summaryOf(text), text };
  } catch (error) {
    if (error instanceof UsageLimitError) return { ok: false, usageLimit: error };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await bridge?.close().catch(() => {});
  }
}

/** Assistant fields a supervisor turn borrows when it follows the assistant's harness. */
export function inheritedAssistantFields(
  settings: AssistantSettings,
  usingOwnHarness: boolean,
): Pick<SupervisorTurnRun, "model" | "effort" | "allowUnsandboxed"> {
  return {
    allowUnsandboxed: settings.allowUnsandboxed === true,
    ...(!usingOwnHarness && settings.model ? { model: settings.model } : {}),
    ...(!usingOwnHarness && settings.effort ? { effort: settings.effort } : {}),
  };
}
