/**
 * Minimal stdio MCP client for the built CLI's `devintern mcp`.
 *
 * Frames newline-delimited JSON-RPC by hand (the e2e package does not depend
 * on `@modelcontextprotocol/sdk`) and keeps every raw stdout line, so tests can
 * assert the server never writes anything but JSON-RPC to stdout. stderr is
 * kept for diagnostics only.
 */

import { cliPath } from "./fixture-workspace";

/** One `tools/call` result as the server returns it. */
export interface McpToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}

/** A `tools/call` in flight, for tests that watch its progress or cancel it. */
interface McpToolCall {
  /** JSON-RPC request id, also sent as the progress token. */
  id: number;
  result: Promise<McpToolResult>;
  /** Send `notifications/cancelled`; `result` then never settles. */
  cancel: () => void;
}

/** One `notifications/progress` payload. */
interface McpProgress {
  progressToken: number;
  progress: number;
  total?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A `devintern mcp --workspace <dir>` subprocess speaking JSON-RPC on stdio. */
export class McpStdioClient {
  /** Every non-empty stdout line, in order. */
  readonly stdoutLines: string[] = [];
  private stderrText = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  private readonly pumps: Promise<void>[];

  constructor(
    workspaceDir: string,
    env: Record<string, string>,
    cwd: string = workspaceDir,
    /** Another server command, such as the one an agent's `--mcp-config` names. */
    command: string[] = [process.execPath, cliPath, "mcp", "--workspace", workspaceDir],
  ) {
    this.child = Bun.spawn(command, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.pumps = [
      this.readLines(this.child.stdout, (line) => this.onStdoutLine(line)),
      this.readLines(this.child.stderr, (line) => {
        this.stderrText += `${line}\n`;
      }),
    ];
    void this.child.exited.then((code) => {
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`devintern mcp exited ${code} before answering #${id}\n${this.stderr}`),
        );
      }
      this.pending.clear();
    });
  }

  /** Everything the server wrote to stderr so far. */
  get stderr(): string {
    return this.stderrText;
  }

  /** Whether the server process is still running. */
  get running(): boolean {
    return this.child.exitCode === null;
  }

  /** `initialize` plus the `notifications/initialized` notification. */
  async initialize(): Promise<{ serverInfo: { name: string; version: string } }> {
    const result = await this.request<{ serverInfo: { name: string; version: string } }>(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "devintern-e2e", version: "0.0.0" },
      },
    );
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result;
  }

  /** Names of every tool `tools/list` reports. */
  async toolNames(): Promise<string[]> {
    const result = await this.request<{ tools: Array<{ name: string }> }>("tools/list", {});
    return result.tools.map((tool) => tool.name);
  }

  /** `tools/call`; a tool-level failure comes back with `isError: true`. */
  callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    return this.request<McpToolResult>("tools/call", { name, arguments: args });
  }

  /** Start a `tools/call` that asks for progress, without waiting for its result. */
  startTool(name: string, args: Record<string, unknown>, timeoutMs: number): McpToolCall {
    const id = this.nextId;
    const params = { name, arguments: args, _meta: { progressToken: id } };
    const result = this.request<McpToolResult>("tools/call", params, timeoutMs);
    // A test that fails first closes the server; that is not a second failure.
    result.catch(() => {});
    const cancel = () => {
      clearTimeout(this.pending.get(id)?.timer);
      this.pending.delete(id);
      this.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: id, reason: "e2e" },
      });
    };
    return { id, result, cancel };
  }

  /** Progress notifications received so far for one call. */
  progressOf(call: McpToolCall): McpProgress[] {
    return this.messages()
      .filter((message) => message.method === "notifications/progress")
      .map((message) => message.params as McpProgress)
      .filter((params) => params.progressToken === call.id);
  }

  /** Whether the server sent a response (result or error) for a call. */
  answered(call: McpToolCall): boolean {
    return this.messages().some((message) => message.id === call.id);
  }

  private messages(): Array<{ id?: unknown; method?: string; params?: unknown }> {
    return this.stdoutLines
      .filter((line) => nonJsonRpcLines([line]).length === 0)
      .map((line) => JSON.parse(line));
  }

  /** One JSON-RPC request; rejects on a JSON-RPC error or timeout. */
  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} #${id}\n${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Close stdin (the documented way to end a session) and wait for exit. */
  async close(): Promise<void> {
    if (this.running) {
      try {
        await this.child.stdin.end();
      } catch {
        // Already closed.
      }
      const exited = await Promise.race([
        this.child.exited.then(() => true),
        Bun.sleep(5_000).then(() => false),
      ]);
      if (!exited) this.child.kill("SIGKILL");
    }
    await this.child.exited;
    await Promise.all(this.pumps);
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    void this.child.stdin.flush();
  }

  private onStdoutLine(line: string): void {
    this.stdoutLines.push(line);
    let message: { id?: unknown; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      // Not JSON; the stdout contract assertion reports it.
      return;
    }
    if (typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(`JSON-RPC error: ${JSON.stringify(message.error)}`));
    else waiter.resolve(message.result);
  }

  private async readLines(
    stream: ReadableStream<Uint8Array>,
    onLine: (line: string) => void,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.trim()) onLine(line);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) onLine(buffer);
  }
}

/** Lines of stdout that are not a JSON-RPC 2.0 message (should be empty). */
export function nonJsonRpcLines(lines: string[]): string[] {
  return lines.filter((line) => {
    try {
      const parsed = JSON.parse(line) as { jsonrpc?: unknown };
      return parsed.jsonrpc !== "2.0";
    } catch {
      return true;
    }
  });
}

/** Parse a successful tool result's JSON document. */
export function toolJson<T = Record<string, unknown>>(result: McpToolResult): T {
  if (result.isError) throw new Error(`Tool failed: ${toolText(result)}`);
  return (result.structuredContent ?? JSON.parse(toolText(result))) as T;
}

/** Concatenated text content of a tool result. */
export function toolText(result: McpToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}
