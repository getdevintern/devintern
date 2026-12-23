/**
 * Serve the DevIntern MCP server from a trusted process over a Unix socket.
 *
 * A dashboard assistant turn runs its harness inside an agent sandbox, and a
 * wrapper sandbox (nono, docker) confines the MCP servers the harness starts
 * too. Running `devintern mcp` there would need write access to the
 * workspace DB, which the agent's own shell would then share: it could edit a
 * stored proposal after its diff card was shown, or queue tasks directly. So
 * the real server runs in the dashboard process, behind a socket, and the
 * sandbox only runs `devintern mcp --connect <socket>`, which relays stdio.
 * Anything the agent sends through the socket is an ordinary MCP tool call.
 *
 * Each socket lives in a private (0700) temp directory, and a connection must
 * first send the bridge's random token on its own line, so another process
 * that finds the socket cannot use it without that token.
 */

import { randomBytes, timingSafeEqual } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { createConnection, createServer } from "net";
import type { Server, Socket } from "net";
import type { Duplex } from "stream";
import { tmpdir } from "os";
import { join } from "path";

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import type { McpToolProfile } from "./tool-result";

/** Longest handshake line accepted before the connection is dropped. */
const MAX_HANDSHAKE_BYTES = 256;

/** A listening bridge. */
export interface McpBridge {
  socketPath: string;
  /** Sent by a client as its first line. */
  token: string;
  /** Stop listening, drop open connections, and remove the socket. */
  close: () => Promise<void>;
}

/** A started MCP session on one connection. */
interface McpSession {
  close: () => Promise<void>;
}

/** Connects an MCP server to a transport (the real server by default; tests stub it). */
export type McpSessionFactory = (transport: Transport) => Promise<McpSession>;

/** The DevIntern MCP server for `workspaceDir` (with `profile`'s tools) on `transport`. */
export function devinternSession(
  workspaceDir: string,
  profile: McpToolProfile = "workspace",
  pageRunId?: number,
): McpSessionFactory {
  return async (transport) => {
    const { createDevinternMcpServer } = await import("./server");
    const server = createDevinternMcpServer({
      workspaceDir,
      profile,
      ...(pageRunId === undefined ? {} : { pageRunId }),
    });
    await server.connect(transport);
    return { close: () => server.close() };
  };
}

/**
 * MCP transport over a connected socket: newline-delimited JSON-RPC, the
 * same framing as stdio. `initial` holds bytes read past the handshake.
 */
async function socketTransport(socket: Duplex, initial: Buffer): Promise<Transport> {
  const { ReadBuffer, serializeMessage } =
    await import("@modelcontextprotocol/sdk/shared/stdio.js");
  const buffer = new ReadBuffer();
  let closed = false;
  const transport: Transport = {
    start: async () => {
      const drain = (): void => {
        for (;;) {
          let message: JSONRPCMessage | null;
          try {
            message = buffer.readMessage();
          } catch (error) {
            transport.onerror?.(error as Error);
            continue;
          }
          if (!message) return;
          transport.onmessage?.(message);
        }
      };
      socket.on("data", (chunk: Buffer) => {
        buffer.append(chunk);
        drain();
      });
      if (initial.length > 0) {
        buffer.append(initial);
        drain();
      }
    },
    send: (message) =>
      new Promise<void>((resolve, reject) => {
        if (closed) {
          reject(new Error("MCP bridge connection is closed"));
          return;
        }
        socket.write(serializeMessage(message), (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    close: async () => {
      if (closed) return;
      closed = true;
      buffer.clear();
      socket.destroy();
      transport.onclose?.();
    },
  };
  socket.on("error", (error) => transport.onerror?.(error));
  socket.on("close", () => {
    if (closed) return;
    closed = true;
    transport.onclose?.();
  });
  return transport;
}

function tokenMatches(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Read the handshake line, then serve MCP on the rest of the connection
 * (a socket; any duplex stream in tests).
 */
export function acceptBridgeConnection(
  socket: Duplex,
  token: string,
  createSession: McpSessionFactory,
  sessions: Set<McpSession>,
): void {
  let pending = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    pending = Buffer.concat([pending, chunk]);
    const newline = pending.indexOf(0x0a);
    if (newline < 0) {
      if (pending.length > MAX_HANDSHAKE_BYTES) socket.destroy();
      return;
    }
    socket.off("data", onData);
    socket.pause();
    const line = pending.subarray(0, newline).toString("utf8").trim();
    if (!tokenMatches(token, line)) {
      socket.destroy();
      return;
    }
    const rest = pending.subarray(newline + 1);
    void socketTransport(socket, rest)
      .then(createSession)
      .then((session) => {
        sessions.add(session);
        socket.on("close", () => sessions.delete(session));
        socket.resume();
      })
      .catch((error: unknown) => {
        console.warn(`⚠️  MCP bridge session failed: ${(error as Error).message}`);
        socket.destroy();
      });
  };
  socket.on("data", onData);
  socket.on("error", () => socket.destroy());
}

/**
 * Listen on a fresh socket and serve the DevIntern MCP server for
 * `workspaceDir` on every authenticated connection.
 */
export async function startMcpBridge(
  workspaceDir: string,
  createSession: McpSessionFactory = devinternSession(workspaceDir),
): Promise<McpBridge> {
  // Short path: Unix socket paths are limited to ~104 bytes on macOS.
  const dir = mkdtempSync(join(tmpdir(), "dvi-mcp-"));
  const socketPath = join(dir, "mcp.sock");
  const token = randomBytes(24).toString("hex");
  const sessions = new Set<McpSession>();
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    acceptBridgeConnection(socket, token, createSession, sessions);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    socketPath,
    token,
    close: () => {
      closing ??= (async () => {
        await Promise.allSettled([...sessions].map((session) => session.close()));
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      })();
      return closing;
    },
  };
}

/**
 * Relay stdio to a bridge socket (`devintern mcp --connect`): send the
 * token, then copy bytes both ways until either side closes.
 */
export function relayStdioToBridge(socketPath: string, token: string): Promise<never> {
  return new Promise<never>(() => {
    const socket = createConnection(socketPath);
    let connected = false;
    socket.on("connect", () => {
      connected = true;
      socket.write(`${token}\n`);
      process.stdin.pipe(socket);
    });
    socket.pipe(process.stdout);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // The bridge dropping a connection that still has unread requests (a bad
      // token) surfaces here instead of as a clean close; "close" follows.
      if (connected && (error.code === "ECONNRESET" || error.code === "EPIPE")) return;
      process.stderr.write(`❌ Cannot reach the DevIntern MCP bridge: ${error.message}\n`);
      process.exit(1);
    });
    socket.on("close", () => process.exit(0));
    process.stdin.on("end", () => socket.end());
  });
}
