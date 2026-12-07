/** Shared MCP tool result helpers and the server context. */

import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { errorDetails } from "../cli/error-codes";
import type { ErrorCode, ErrorDetails, StepContext, StepSubject } from "../cli/error-codes";
import { workspaceConfigPath } from "../workspace/paths";

/**
 * Which tools the server exposes: `workspace` (every tool; `devintern mcp`
 * and the workspace assistant) or `page` (a dashboard chat about one run, PR
 * or automation: read tools, `get_task`, `propose_task` and
 * `propose_pr_feedback`; nothing that changes the config or acts directly) or
 * `plan` (an Orchestrator chat below `admin`: read tools, `get_task`,
 * `propose_task`, `propose_plan`, `get_plan`, `list_plans` and
 * `instruct_plan_supervisor`).
 */
export type McpToolProfile = "workspace" | "page" | "plan";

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

/** `structuredContent` of a failed tool call. */
const ToolErrorSchema = z.looseObject({
  errorCode: z.string(),
  message: z.string(),
  nextSteps: z.array(
    z.looseObject({
      id: z.string(),
      message: z.string(),
      command: z.string(),
      url: z.string().optional(),
    }),
  ),
});

/**
 * A tool's output schema that also admits its error document. MCP clients
 * validate `structuredContent` against the output schema even on `isError`
 * results, so a success-only schema would turn every coded failure into a
 * client-side validation error. Published as the success fields (optional)
 * plus `errorCode`/`message`/`nextSteps`; a success document is still checked
 * against the full success schema.
 *
 * @param success - The tool's success schema
 */
export function withToolError(success: z.ZodObject) {
  return success
    .partial()
    .extend({
      errorCode: z.string().optional().describe("Set on failure: stable error code"),
      message: z.string().optional(),
      nextSteps: ToolErrorSchema.shape.nextSteps
        .optional()
        .describe("Set on failure: steps to run next (`command` runs on the worker host)"),
    })
    .superRefine((value, ctx) => {
      const result = success.safeParse(value);
      if (result.success || ToolErrorSchema.safeParse(value).success) return;
      ctx.addIssue({ code: "custom", message: result.error.message });
    });
}

/** The workspace an MCP tool's next steps name. */
export function mcpSteps(ctx: McpContext): StepContext {
  return { workspaceDir: ctx.workspaceDir, configPath: workspaceConfigPath(ctx.workspaceDir) };
}

/**
 * A tool-level failure the assistant should read and react to: the message as
 * text, and `{ errorCode, message, nextSteps }` as `structuredContent`, built
 * from the same registry as the CLI's `--json` failures.
 */
export function errorResult(message: string, details: ErrorDetails): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { errorCode: details.errorCode, message, nextSteps: details.nextSteps },
  };
}

/** {@link errorResult} with the code's default next steps. */
export function codedError(
  ctx: McpContext,
  code: ErrorCode,
  message: string,
  subject: StepSubject = {},
): CallToolResult {
  return errorResult(message, errorDetails(code, mcpSteps(ctx), subject));
}
