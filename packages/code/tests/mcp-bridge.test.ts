import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { Duplex } from "stream";

import { acceptBridgeConnection, startMcpBridge } from "../src/lib/mcp/bridge";
import type { McpBridge, McpSessionFactory } from "../src/lib/mcp/bridge";
import { createDevinternMcpServer } from "../src/lib/mcp/server";

setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");

const REQUESTS = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
];

/** Run `devintern mcp --connect`, send the requests, and collect `count` responses. */
async function relay(
  bridge: McpBridge,
  token: string,
  count: number,
): Promise<{ messages: Array<{ id: number; result: Record<string, unknown> }>; code: number }> {
  const proc = Bun.spawn(
    ["bun", CLI_PATH, "mcp", "--connect", bridge.socketPath, "--token", token],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DEVINTERN_NO_UPDATE: "1" },
    },
  );
  proc.stdin.write(`${REQUESTS.map((request) => JSON.stringify(request)).join("\n")}\n`);
  await proc.stdin.flush();
  const messages: Array<{ id: number; result: Record<string, unknown> }> = [];
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of proc.stdout) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) messages.push(JSON.parse(line));
    if (messages.length >= count) break;
  }
  proc.stdin.end();
  return { messages, code: await proc.exited };
}

/** Two cross-wired in-memory streams: what one end writes, the other reads. */
function duplexPair(): [Duplex, Duplex] {
  const ends: Duplex[] = [];
  const end = (other: () => Duplex): Duplex =>
    new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        other().push(chunk);
        callback();
      },
      final(callback) {
        other().push(null);
        callback();
      },
    });
  ends.push(
    end(() => ends[1]!),
    end(() => ends[0]!),
  );
  return [ends[0]!, ends[1]!];
}

/** Lines one end receives, as parsed JSON-RPC messages. */
function collect(stream: Duplex): Array<{ id?: number; result?: Record<string, unknown> }> {
  const messages: Array<{ id?: number; result?: Record<string, unknown> }> = [];
  let buffered = "";
  stream.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) messages.push(JSON.parse(line));
  });
  return messages;
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("MCP bridge connections", () => {
  let workspaceDir: string;
  const session: McpSessionFactory = async (transport) => {
    const server = createDevinternMcpServer({ workspaceDir });
    await server.connect(transport);
    return { close: () => server.close() };
  };

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "mcp-bridge-conn-"));
    writeFileSync(join(workspaceDir, "workspace.toml"), "[workspace]\ndashboard = false\n");
  });

  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  test("after the token line, the connection speaks to the devintern server", async () => {
    const [server, client] = duplexPair();
    const sessions = new Set<{ close: () => Promise<void> }>();
    acceptBridgeConnection(server, "secret-token", session, sessions);
    const messages = collect(client);
    // Token and the first requests in one chunk: bytes past the handshake are kept.
    client.write(`secret-token\n${REQUESTS.map((r) => JSON.stringify(r)).join("\n")}\n`);
    await until(() => messages.length >= 2);
    expect(messages.find((m) => m.id === 1)?.result?.serverInfo).toMatchObject({
      name: "devintern",
    });
    const tools = messages.find((m) => m.id === 2)?.result?.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toContain("propose_workspace_change");
    expect(sessions.size).toBe(1);
    await Promise.all([...sessions].map((s) => s.close()));
  });

  test("a wrong token drops the connection without serving it", async () => {
    const [server, client] = duplexPair();
    const sessions = new Set<{ close: () => Promise<void> }>();
    acceptBridgeConnection(server, "secret-token", session, sessions);
    const messages = collect(client);
    client.write(`wrong-token!\n${JSON.stringify(REQUESTS[0])}\n`);
    await until(() => server.destroyed);
    await Bun.sleep(50);
    expect(messages).toEqual([]);
    expect(sessions.size).toBe(0);
  });

  test("an endless handshake line is dropped", async () => {
    const [server, client] = duplexPair();
    acceptBridgeConnection(server, "secret-token", session, new Set());
    client.write("x".repeat(1024));
    await until(() => server.destroyed);
  });
});

/** Whether this process may create Unix sockets (some agent sandboxes forbid it). */
async function unixSocketsAvailable(): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bridge-probe-"));
  try {
    return await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once("error", () => resolve(false));
      probe.listen(join(dir, "p.sock"), () => probe.close(() => resolve(true)));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const canListen = await unixSocketsAvailable();

describe.skipIf(!canListen)("devintern MCP bridge over a Unix socket", () => {
  let workspaceDir: string;
  let bridge: McpBridge;

  beforeEach(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), "mcp-bridge-"));
    writeFileSync(join(workspaceDir, "workspace.toml"), "[workspace]\ndashboard = false\n");
    bridge = await startMcpBridge(workspaceDir);
  });

  afterEach(async () => {
    await bridge.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("the socket sits in a private directory", () => {
    expect(statSync(dirname(bridge.socketPath)).mode & 0o777).toBe(0o700);
  });

  test("a relay with the token reaches the in-process devintern server", async () => {
    const { messages, code } = await relay(bridge, bridge.token, 2);
    expect(messages.find((m) => m.id === 1)?.result.serverInfo).toMatchObject({
      name: "devintern",
    });
    const tools = messages.find((m) => m.id === 2)?.result.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toContain("propose_workspace_change");
    expect(code).toBe(0);
  });

  test("a connection with the wrong token is dropped without an answer", async () => {
    const { messages, code } = await relay(bridge, "0".repeat(bridge.token.length), 1);
    expect(messages).toEqual([]);
    expect(code).toBe(0);
  });

  test("close removes the socket", async () => {
    await bridge.close();
    expect(existsSync(bridge.socketPath)).toBe(false);
    expect(existsSync(dirname(bridge.socketPath))).toBe(false);
  });
});
