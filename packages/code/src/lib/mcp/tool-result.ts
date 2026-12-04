/** Shared MCP tool result helpers and the server context. */

import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/**
 * Which tools the server exposes: `workspace` (every tool; `devintern mcp`
 * and the workspace assistant) or `page` (a dashboard chat about one run, PR
 * or automation: read tools, `get_task`, `propose_task` and
 * `propose_pr_feedback`; nothing that changes the config or acts directly).
 */
export type McpToolProfile = "workspace" | "page";

/** What every tool works against. */
export interface McpContext {
  /** Workspace home (`--workspace`, `DEVINTERN_WORKSPACE_DIR`, or `~/.devintern`). */
  workspaceDir: string;
  /** Tool set to register (default `workspace`). */
  profile?: McpToolProfile;
  /**
   * Run a run-page chat is about. `propose_task` records it as the proposed
   * task's parent run when the agent names none, so follow-ups proposed in
   * the chat link back to the run.
   */
  pageRunId?: number;
  /** Environment read for `DEVINTERN_RUN_ID` (default: `process.env`); injectable for tests. */
  env?: NodeJS.ProcessEnv;
  /** How often `wait_for_tasks` re-reads task rows (default 1 s); injectable for tests. */
  waitPollIntervalMs?: number;
}

/** Tools that only read state. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Tools that store a proposal (pending until a person applies it). */
export const PROPOSES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/**
 * A JSON object result: the same document as text (for clients without
 * structured output) and as `structuredContent`.
 */
export function jsonResult(document: unknown): CallToolResult {
  const structured =
    document !== null && typeof document === "object" && !Array.isArray(document)
      ? { ...document }
      : { value: document };
  return {
    content: [{ type: "text", text: JSON.stringify(document) }],
    structuredContent: structured,
  };
}

/** A tool-level failure the assistant should read and react to. */
export function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
