/**
 * Temporary MCP config files for {@link AgentRunOptions.mcpServers}.
 *
 * Harnesses whose CLI reads MCP servers from a file (Claude Code
 * `--mcp-config <file>`) implement `renderMcpConfigFile`; the invocation
 * builder writes the rendered contents to a private (0600) file in a fresh
 * temp directory and removes the directory once the run ends. A file keeps
 * server `env` values (which may hold tokens) out of the process list.
 */

import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentHarness, AgentRunOptions } from "./types.js";

/** A written MCP config file and the function that removes it. */
export interface McpConfigFile {
  path: string;
  cleanup: () => void;
}

/**
 * Write the harness's MCP config file for this run, when it needs one.
 *
 * @returns The file, or `undefined` when the run has no MCP servers or the
 *   harness passes them on the command line.
 */
export function writeMcpConfigFile(
  harness: AgentHarness,
  options: AgentRunOptions,
): McpConfigFile | undefined {
  if (!options.mcpServers || !harness.renderMcpConfigFile) {
    return undefined;
  }
  const contents = harness.renderMcpConfigFile(options.mcpServers);
  const dir = mkdtempSync(join(tmpdir(), "devintern-mcp-"));
  const path = join(dir, "mcp.json");
  try {
    writeFileSync(path, contents, { mode: 0o600 });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  let removed = false;
  return {
    path,
    cleanup: () => {
      if (!removed) {
        removed = true;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
