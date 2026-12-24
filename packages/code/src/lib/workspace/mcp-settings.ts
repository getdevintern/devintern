/**
 * `[mcp]` settings in `workspace.toml`: policy for the `devintern mcp` server.
 *
 * ```toml
 * [mcp]
 * allow_direct_delegation = false
 * ```
 *
 * `allow_direct_delegation` (default true) lets a connected coding agent
 * enqueue ad-hoc tasks with `delegate_task`, the way `devintern worker add`
 * does. When false the agent must use `propose_task`, which waits for a person
 * to apply it. The MCP server reads the file on every call, so an edit applies
 * to the next tool call without restarting the server or the worker.
 */

import { existsSync, readFileSync } from "fs";

import { asTable, readOptionalBoolean } from "./config-readers";
import { workspaceConfigPath } from "./paths";
import { parseToml } from "./toml";

/** Parsed `[mcp]` table. */
export interface McpSettings {
  /** `delegate_task` may enqueue directly (`allow_direct_delegation`, default true). */
  allowDirectDelegation: boolean;
}

const MCP_KEYS = new Set(["allow_direct_delegation"]);

/** Longest single wait of `wait_for_tasks` and `wait_for_plan`; longer requests are cut to this. */
export const MAX_MCP_WAIT_SECONDS = 600;

const DIRECT_DELEGATION_OFF =
  "Direct delegation is turned off for this workspace ([mcp] allow_direct_delegation = false " +
  "in workspace.toml). Use propose_task instead: it stores the task as a proposal that a " +
  "person applies with `devintern worker proposals apply <id>`.";

/**
 * Parse the `[mcp]` table of a `workspace.toml` document.
 *
 * @param value - The raw `mcp` value from the parsed TOML document
 * @param errors - Collects every validation problem
 */
export function parseMcpSettings(value: unknown, errors: string[]): McpSettings {
  const table = asTable(value, "[mcp]", errors);
  for (const key of Object.keys(table)) {
    if (!MCP_KEYS.has(key)) {
      errors.push(`[mcp].${key} is not supported; known keys: ${[...MCP_KEYS].join(", ")}.`);
    }
  }
  return {
    allowDirectDelegation:
      readOptionalBoolean(table, "allow_direct_delegation", "[mcp]", errors) ?? true,
  };
}

/** {@link loadWorkspaceMcpSettings} result: the settings, or why they could not be read. */
export type McpSettingsResult = { ok: true; settings: McpSettings } | { ok: false; error: string };

/**
 * Read `[mcp]` from the workspace's `workspace.toml`. A missing file yields
 * the defaults (the caller reports the missing workspace itself); an
 * unparsable file or an invalid `[mcp]` table is an error, so a policy the
 * operator wrote but mistyped is never silently replaced by the permissive
 * default.
 *
 * @param workspaceDir - Workspace home
 */
export function loadWorkspaceMcpSettings(workspaceDir: string): McpSettingsResult {
  const configPath = workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) return { ok: true, settings: parseMcpSettings(undefined, []) };
  let document: Record<string, unknown>;
  try {
    document = parseToml(readFileSync(configPath, "utf8"));
  } catch (error) {
    return { ok: false, error: `Could not read ${configPath}: ${(error as Error).message}` };
  }
  const errors: string[] = [];
  const settings = parseMcpSettings(document.mcp, errors);
  if (errors.length > 0) return { ok: false, error: `Invalid ${configPath}: ${errors.join(" ")}` };
  return { ok: true, settings };
}

/** Why direct enqueueing is refused, with its error code. */
export interface DelegationRefusal {
  code: "workspace_invalid" | "delegation_disabled";
  message: string;
}

/** Why delegation is refused in this workspace, or undefined when it may enqueue directly. */
export function directDelegationRefusal(workspaceDir: string): DelegationRefusal | undefined {
  const policy = loadWorkspaceMcpSettings(workspaceDir);
  if (!policy.ok) {
    return {
      code: "workspace_invalid",
      message: `${policy.error}\nFix the [mcp] table, or use propose_task meanwhile.`,
    };
  }
  return policy.settings.allowDirectDelegation
    ? undefined
    : { code: "delegation_disabled", message: DIRECT_DELEGATION_OFF };
}
