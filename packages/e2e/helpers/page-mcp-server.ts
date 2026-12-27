/**
 * Stdio MCP server with the tools of a dashboard page chat, for one workspace:
 * `bun page-mcp-server.ts <workspaceDir>`.
 *
 * `devintern mcp` does not register `propose_pr_feedback`; the dashboard serves
 * it to a page chat over a Unix socket bridge. This feeds stdio straight into
 * that product bridge (from source, not the built CLI), so it needs no chat, no
 * agent and no socket, which some agent sandboxes refuse.
 */

import { join } from "node:path";
import { Duplex } from "node:stream";

/** The two exports of `packages/code/src/lib/mcp/bridge.ts` used here. */
interface McpBridgeModule {
  devinternSession(workspaceDir: string, profile: "page"): unknown;
  acceptBridgeConnection(
    socket: Duplex,
    token: string,
    createSession: unknown,
    sessions: Set<unknown>,
  ): void;
}

// Loaded by path: a static import would type-check the CLI's sources as part of this package.
const bridgeModule = join(import.meta.dir, "../../code/src/lib/mcp/bridge.ts");
const { acceptBridgeConnection, devinternSession } = (await import(
  bridgeModule
)) as McpBridgeModule;

const workspaceDir = process.argv[2];
if (!workspaceDir) throw new Error("usage: page-mcp-server.ts <workspaceDir>");

const stdio = new Duplex({
  read() {},
  write(chunk, _encoding, callback) {
    process.stdout.write(chunk, callback);
  },
});
const token = crypto.randomUUID();
acceptBridgeConnection(stdio, token, devinternSession(workspaceDir, "page"), new Set());
stdio.push(`${token}\n`);
process.stdin.on("data", (chunk) => stdio.push(chunk));
process.stdin.on("end", () => process.exit(0));
