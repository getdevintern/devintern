/** Shared MCP tool result helpers and the server context. */

import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** What every tool works against. */
export interface McpContext {
  /** Workspace home (`--workspace`, `DEVINTERN_WORKSPACE_DIR`, or `~/.devintern`). */
  workspaceDir: string;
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
