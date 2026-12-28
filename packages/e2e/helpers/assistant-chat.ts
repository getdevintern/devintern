/**
 * Dashboard assistant chats over HTTP: a running worker with its embedded
 * dashboard, `fake-chat-agent.ts` as `claude`, and a recording proxy that
 * refuses all egress. A random fake repo credential is checked against every
 * response and the worker's output.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { dashboardBaseUrl, dashboardWriteHeaders, waitForDashboardHealth } from "./dashboard";
import type { ConfigSyncView, ProposalView } from "./dashboard-proposals";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { UNSANDBOXED_ASSISTANT_TOML } from "./supervisor-script";
import { freePort } from "./webhook-server";
import { WorkerFixture } from "./worker";

/** One scripted chat turn. */
export interface ScriptedChatTurn {
  /** Streamed first. */
  text: string;
  /** Wait for {@link AssistantChatFixture.release} after `text`. */
  hold?: boolean;
  /** Streamed last, after any tool calls. */
  rest?: string;
  /** Propose this one replacement in workspace.toml through MCP. */
  proposeConfig?: [string, string];
  /** Propose this task through MCP (`propose_task`); a person has to apply it. */
  proposeTask?: { repo: string; title: string; body: string };
  /** Delegate a task for this repo that names the attached file. */
  delegate?: string;
  /** Print this on stderr and exit 1, without an answer. */
  limit?: string;
  /** Replay this recorded event output and exit with its code, without an answer. */
  recorded?: { stdout: string; exitCode: number };
}

export type ChatScript = ScriptedChatTurn[];

export type ChatAgentEntry =
  | {
      kind: "turn";
      pid: number;
      session: string;
      prompt: string;
      flags: string[];
      /** The attached file as the turn read it from the path in its prompt. */
      uploadContent?: string;
    }
  /** A task run read this attachment copy. */
  | { kind: "run-file"; path: string; content: string };

/** A chunk of the AI SDK UI message stream (the fields the suite asserts on). */
export interface StreamChunk {
  type: string;
  delta?: string;
  errorText?: string;
}

/** A stored message as `GET /api/assistant/chats/:id` returns it. */
export interface StoredMessage {
  role: string;
  parts: StoredPart[];
}

interface StoredPart {
  type: string;
  text?: string;
  url?: string;
  input?: { proposalId?: string };
  /** A tool part's result; on a proposal card, the outcome it shows. */
  output?: unknown;
}

export interface AssistantChatOptions {
  /** Extra lines for the `[assistant]` table, such as `auto_apply = true`. */
  assistantToml?: string;
}

/** An open SSE response, read on demand. */
export class ChatStream {
  private raw = "";
  private readonly decoder = new TextDecoder();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(
    response: Response,
    private readonly seen: string[],
  ) {
    if (response.status !== 200 || !response.body) {
      throw new Error(`expected a stream, got ${response.status}`);
    }
    this.reader = response.body.getReader();
  }

  get chunks(): StreamChunk[] {
    return this.raw
      .split("\n\n")
      .slice(0, -1)
      .filter((frame) => frame.startsWith("data: {"))
      .map((frame) => JSON.parse(frame.slice(6)) as StreamChunk);
  }

  get text(): string {
    return this.chunks.map((chunk) => (chunk.type === "text-delta" ? chunk.delta : "")).join("");
  }

  private async read(): Promise<boolean> {
    const { done, value } = await this.reader.read();
    if (value) this.raw += this.decoder.decode(value, { stream: true });
    return !done;
  }

  /** Read until the streamed text contains `part`; the test's timeout bounds it. */
  async waitForText(part: string): Promise<void> {
    while (!this.text.includes(part)) {
      if (!(await this.read())) throw new Error(`stream ended without ${part}:\n${this.raw}`);
    }
  }

  /** Read to the end and require the terminating `[DONE]`. */
  async finish(): Promise<StreamChunk[]> {
    while (await this.read());
    this.seen.push(this.raw);
    if (!this.raw.endsWith("data: [DONE]\n\n")) throw new Error(`no [DONE]:\n${this.raw}`);
    return this.chunks;
  }

  /** Disconnect the client. */
  async disconnect(): Promise<void> {
    await this.reader.cancel();
  }
}

export class AssistantChatFixture {
  private readonly responses: string[] = [];
  private readonly secret = `e2e/${crypto.randomUUID()}+secret`;
  private proxy: RecordingProxy | undefined;

  private constructor(
    readonly worker: WorkerFixture,
    readonly baseUrl: string,
  ) {}

  /** Start the worker; on failure everything already created is removed. */
  static async start(
    script: ChatScript,
    options: AssistantChatOptions = {},
  ): Promise<AssistantChatFixture> {
    const port = await freePort();
    const secretToml = "[repos.env]\nE2E_API_TOKEN = ";
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-chat-",
      dashboard: { port },
      workspaceTomlExtra: [UNSANDBOXED_ASSISTANT_TOML, options.assistantToml ?? ""]
        .filter(Boolean)
        .join("\n"),
      // A worker with no configured work refuses to start; this one is never due.
      automations: [{ id: "e2e-never", cron: "0 0 1 1 *", prompt: "Never due.", openPr: false }],
    });
    const fixture = new AssistantChatFixture(worker, dashboardBaseUrl("127.0.0.1", port));
    try {
      await worker.prepare();
      const toml = `${fixture.workspaceToml}`.replace(
        /(default_branch = .*\n)/,
        `$1${secretToml}${JSON.stringify(fixture.secret)}\n`,
      );
      writeFileSync(join(worker.workspaceDir, "workspace.toml"), toml);
      fixture.proxy = await startRecordingProxy();
      Object.assign(worker.env, proxyEnvironment(fixture.proxy.url));
      fixture.installAgent(script);
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(fixture.baseUrl, { describe: () => worker.tail() });
      return fixture;
    } catch (error) {
      await fixture.dispose();
      throw error;
    }
  }

  /** As `installSupervisorAgent`: an installed Claude Code must never be reached. */
  private installAgent(script: ChatScript): void {
    const bin = join(this.worker.root, "bin");
    mkdirSync(bin);
    const agent = join(bin, "claude");
    const source = resolve(import.meta.dir, "fake-chat-agent.ts");
    writeFileSync(agent, `#!/usr/bin/env bun\nimport ${JSON.stringify(source)};\n`);
    chmodSync(agent, 0o700);
    writeFileSync(this.scriptPath, JSON.stringify(script));
    const { env } = this.worker;
    env.PATH = [bin, env.PATH].join(delimiter);
    env.AGENT_CLI_PATH = agent;
    env.CLAUDE_CLI_PATH = agent;
    env.E2E_CHAT_SCRIPT = this.scriptPath;
  }

  private get scriptPath(): string {
    return join(this.worker.root, "chat-script.json");
  }

  get workspaceToml(): string {
    return readFileSync(join(this.worker.workspaceDir, "workspace.toml"), "utf8");
  }

  set workspaceToml(text: string) {
    writeFileSync(join(this.worker.workspaceDir, "workspace.toml"), text);
  }

  entries<K extends ChatAgentEntry["kind"]>(kind: K) {
    const path = `${this.scriptPath}.log`;
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ChatAgentEntry)
      .filter((entry): entry is Extract<ChatAgentEntry, { kind: K }> => entry.kind === kind);
  }

  release(turn: number): void {
    writeFileSync(`${this.scriptPath}.gate-${turn}`, "");
  }

  post(path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: dashboardWriteHeaders(this.baseUrl),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** `POST /api/assistant/chat`, as the drawer sends one user message. */
  sendRaw(chatId: string, text: string, files: Record<string, string> = {}): Promise<Response> {
    const parts = Object.entries(files).map(([filename, content]) => ({
      type: "file",
      filename,
      mediaType: "text/plain",
      url: `data:text/plain;base64,${Buffer.from(content).toString("base64")}`,
    }));
    const message = { id: `m-${crypto.randomUUID()}`, role: "user" };
    return this.post("/api/assistant/chat", {
      id: chatId,
      messages: [{ ...message, parts: [{ type: "text", text }, ...parts] }],
    });
  }

  async send(chatId: string, text: string, files?: Record<string, string>): Promise<ChatStream> {
    return new ChatStream(await this.sendRaw(chatId, text, files), this.responses);
  }

  /** `GET /api/assistant/chat/:id/stream`. */
  async reconnect(chatId: string): Promise<Response> {
    return fetch(`${this.baseUrl}/api/assistant/chat/${chatId}/stream`);
  }

  openStream(response: Response): ChatStream {
    return new ChatStream(response, this.responses);
  }

  async json<T>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`);
    const text = await response.text();
    this.responses.push(text);
    if (response.status !== 200) throw new Error(`${path} returned ${response.status}: ${text}`);
    return JSON.parse(text) as T;
  }

  async messages(chatId: string): Promise<StoredMessage[]> {
    const chat = await this.json<{ messages: StoredMessage[] }>(`/api/assistant/chats/${chatId}`);
    return chat.messages;
  }

  /** The proposal card in the chat's latest reply, as stored. */
  async latestCard(chatId: string): Promise<{ id: string; type: string; output: unknown }> {
    const card = (await this.messages(chatId)).at(-1)?.parts.find((part) => part.input?.proposalId);
    if (!card) throw new Error(`the latest reply in ${chatId} has no proposal card`);
    return { id: card.input!.proposalId!, type: card.type, output: card.output };
  }

  /** `devintern worker proposals show <id> --json`. */
  async proposal(id: string): Promise<ProposalView> {
    return JSON.parse(await this.cli(["worker", "proposals", "show", id, "--json"]));
  }

  /** Poll `GET /api/workspace` until the worker confirms a config applied after `after`. */
  async waitForAppliedConfig(after = 0): Promise<{ appliedAt: number; maxConcurrency?: number }> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const view = await this.json<ConfigSyncView>("/api/workspace");
      const appliedAt = view.appliedConfig?.appliedAt ?? 0;
      if (view.configSync === "applied" && appliedAt > after) {
        return { appliedAt, maxConcurrency: view.config?.workspace.execution.maxConcurrency };
      }
      if (Date.now() > deadline) {
        throw new Error(`no applied config; last configSync=${view.configSync}`);
      }
      await Bun.sleep(100);
    }
  }

  async cli(args: string[]): Promise<string> {
    const result = await this.worker.runCli(args);
    this.responses.push(result.stdout, result.stderr);
    if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed:\n${result.stderr}`);
    return result.stdout;
  }

  /** No response or output so far holds the credential; the error never prints it. */
  assertNoLeak(): void {
    const output = [...this.responses, this.worker.logs, JSON.stringify(this.entries("turn"))];
    for (const form of [this.secret, encodeURIComponent(this.secret)]) {
      if (output.some((text) => text.includes(form))) throw new Error("the credential leaked");
    }
  }

  /** No response or output holds the credential, and nothing tried to leave the machine. */
  async assertContained(): Promise<void> {
    this.assertNoLeak();
    // Positive control: the proxy does record what reaches it.
    await fetch("http://control.e2e.invalid/", { proxy: this.proxy!.url });
    const hosts = this.proxy!.requests().map((request) => request.host);
    if (hosts.join() !== "control.e2e.invalid") throw new Error(`egress: ${hosts.join()}`);
  }

  /** Kill leftover chat agents, stop the worker, close the proxy; each is attempted. */
  async dispose(): Promise<void> {
    for (const { pid } of this.entries("turn")) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    const results = await Promise.allSettled([this.worker.dispose(), this.proxy?.close()]);
    const failures = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
    if (failures.length > 0) {
      throw new Error(`Could not clean up ${this.worker.root}:\n${failures.join("\n")}`);
    }
  }
}
