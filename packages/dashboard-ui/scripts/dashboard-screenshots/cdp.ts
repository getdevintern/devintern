/** A minimal Chrome DevTools Protocol client over Bun's WebSocket. */

import { withTimeout } from "./resources";

export type CdpParams = Record<string, unknown>;

interface CdpMessage {
  id?: number;
  method?: string;
  params?: CdpParams;
  result?: CdpParams;
  error?: { message?: string };
}

interface PendingCommand {
  resolve(result: CdpParams): void;
  reject(error: Error): void;
}

const CONNECT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 10_000;

export class CdpConnection {
  private nextId = 0;
  private closed = false;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, (params: CdpParams) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => this.receive(String(event.data)));
    socket.addEventListener("close", () => {
      this.closed = true;
      for (const command of this.pending.values()) {
        command.reject(new Error("the browser closed the DevTools connection"));
      }
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<CdpConnection> {
    const socket = new WebSocket(url);
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("DevTools socket failed to open")));
    });
    try {
      await withTimeout(opened, CONNECT_TIMEOUT_MS, "connecting to DevTools");
    } catch (error) {
      socket.close();
      throw error;
    }
    return new CdpConnection(socket);
  }

  /** Handle one event type; a second handler for the same event replaces the first. */
  on(method: string, listener: (params: CdpParams) => void): void {
    this.listeners.set(method, listener);
  }

  async send(
    method: string,
    params: CdpParams = {},
    sessionId?: string,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<CdpParams> {
    if (this.closed) throw new Error(`DevTools ${method}: the connection is closed`);
    const id = ++this.nextId;
    const reply = new Promise<CdpParams>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    try {
      return await withTimeout(reply, timeoutMs, `DevTools ${method}`);
    } finally {
      this.pending.delete(id);
    }
  }

  close(): void {
    this.socket.close();
  }

  private receive(data: string): void {
    const message = JSON.parse(data) as CdpMessage;
    if (message.id === undefined) {
      if (message.method) this.listeners.get(message.method)?.(message.params ?? {});
      return;
    }
    const command = this.pending.get(message.id);
    if (message.error) command?.reject(new Error(`DevTools: ${message.error.message}`));
    else command?.resolve(message.result ?? {});
  }
}
