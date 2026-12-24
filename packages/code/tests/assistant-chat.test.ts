import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getHarness,
  NativeSandboxProvider,
  spawnAgent,
  UsageLimitError,
} from "@devintern/agent-harness";
import type {
  AgentStreamEvent,
  ResolvedSandbox,
  SpawnAgentOptions,
} from "@devintern/agent-harness";

import { startDashboardServer } from "../src/dashboard-server";
import {
  checkAssistantSandbox,
  createHarnessTurnLauncher,
  launchHarnessTurn,
  resolveAssistantSandbox,
} from "../src/lib/assistant/harness-turn";
import type { AssistantTurnLauncher, AssistantTurnSpec } from "../src/lib/assistant/harness-turn";
import { AssistantService } from "../src/lib/assistant/service";
import type { AssistantServiceOptions } from "../src/lib/assistant/service";
import type { McpBridge } from "../src/lib/mcp/bridge";
import type { ChatRequest, UIMessage } from "../src/lib/assistant/ui-message";
import { workerUsageLimits } from "../src/lib/assistant/usage-limits";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { WebhookQueue } from "../src/lib/state/webhook-queue";

/** One scripted harness run. */
interface Script {
  events: AgentStreamEvent[];
  /** Wait for `release()` after `events`, then emit `after`. */
  hold?: boolean;
  after?: AgentStreamEvent[];
  /** Reject `done` (without a final event), like the runner on a usage limit. */
  reject?: Error;
  /** After a kill, the process takes this long to exit (SIGTERM grace). */
  exitDelayMs?: number;
}

interface FakeHarness {
  launcher: AssistantTurnLauncher;
  calls: AssistantTurnSpec[];
  kills: number;
  release: () => void;
}

function fakeHarness(scripts: Script[]): FakeHarness {
  const releases: Array<() => void> = [];
  const fake: FakeHarness = {
    calls: [],
    kills: 0,
    release: () => releases.shift()?.(),
    launcher: async (spec) => {
      fake.calls.push(spec);
      const script = scripts.shift();
      if (!script) throw new Error("no scripted run left");
      let killed = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (script.hold) releases.push(release);
      const emit = async (events: AgentStreamEvent[] = []): Promise<void> => {
        for (const event of events) {
          await Bun.sleep(1);
          if (killed) return;
          spec.onEvent(event);
        }
      };
      const done = (async () => {
        await emit(script.events);
        if (script.hold) await gate;
        if (killed) return;
        await emit(script.after);
        if (script.reject) throw script.reject;
      })();
      return {
        done,
        kill: () => {
          killed = true;
          fake.kills += 1;
          if (script.exitDelayMs) setTimeout(release, script.exitDelayMs);
          else release();
        },
      };
    },
  };
  return fake;
}

const TEXT_RUN: AgentStreamEvent[] = [
  { type: "session", sessionId: "s1" },
  { type: "text-delta", id: "t1", delta: "Hel" },
  { type: "text-delta", id: "t1", delta: "lo" },
  { type: "text-end", id: "t1" },
  { type: "tool-call", toolCallId: "c1", toolName: "Bash", input: { command: "ls" } },
  { type: "tool-result", toolCallId: "c1", output: "a.txt", isError: false },
  { type: "done", result: "Hello" },
];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "assistant-chat-"));
  dbPath = join(dir, "queue.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function service(
  fake: FakeHarness,
  overrides: Partial<AssistantServiceOptions> = {},
): AssistantService {
  return new AssistantService({
    workspaceDir: dir,
    queueDbPath: dbPath,
    workspace: () => ({
      settings: { enabled: true, maxConcurrentTurns: 2 },
      checkoutPaths: [],
    }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code", "codex"],
    sandboxStatus: async () => ({ name: "nono", confined: "process" }),
    usageLimits: { limitedUntil: () => null, record: () => Date.now() },
    launcher: fake.launcher,
    mcpBridge: fakeMcpBridge,
    ...overrides,
  });
}

/** Bridges handed to turns, so tests can check each was closed. */
const bridges: Array<{ socketPath: string; token: string; closed: boolean }> = [];

/** A stand-in for the per-turn MCP bridge (no socket: some test sandboxes forbid them). */
async function fakeMcpBridge(): Promise<McpBridge> {
  const bridge = {
    socketPath: join(dir, `bridge-${bridges.length}.sock`),
    token: "a".repeat(48),
    closed: false,
  };
  bridges.push(bridge);
  return {
    socketPath: bridge.socketPath,
    token: bridge.token,
    close: async () => {
      bridge.closed = true;
    },
  };
}

function request(chatId: string, text: string, messageId = `m-${text.length}`): ChatRequest {
  return { chatId, message: { id: messageId, role: "user", parts: [{ type: "text", text }] } };
}

/** SSE `data:` payloads of a response body (keepalive comments dropped). */
async function frames(response: Response): Promise<unknown[]> {
  const text = await response.text();
  expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice("data: ".length))
    .map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}

function errorTexts(chunks: unknown[]): string[] {
  return chunks.flatMap((chunk) =>
    typeof chunk === "object" && chunk !== null && (chunk as { type?: string }).type === "error"
      ? [(chunk as { errorText: string }).errorText]
      : [],
  );
}

describe("assistant chat over HTTP", () => {
  test("streams the expected SSE lines, saves the reply, and resumes the session", async () => {
    const fake = fakeHarness([
      { events: TEXT_RUN },
      { events: [{ type: "text-delta", id: "t9", delta: "Again" }, { type: "done" }] },
    ]);
    const server = startDashboardServer({
      port: 0,
      dbPath,
      workingDir: dir,
      workspaceDir: dir,
      logDirs: [],
      tailscaleAutodetect: false,
      assistant: {
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2 },
          checkoutPaths: [],
        }),
        harnessChain: () => ["claude-code"],
        sandboxStatus: async () => ({ name: "nono", confined: "process" }),
        usageLimits: { limitedUntil: () => null, record: () => Date.now() },
        launcher: fake.launcher,
        mcpBridge: fakeMcpBridge,
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const post = (path: string, body: unknown) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify(body),
        });
      const response = await post("/api/assistant/chat", {
        id: "chat1",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Hi there" }] }],
        context: "Runs page",
      });
      expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const text = await response.text();
      const messageId = /"messageId":"([^"]+)"/.exec(text)?.[1];
      const dynamic = '"dynamic":true,"providerExecuted":true';
      expect(text).toBe(
        [
          `data: {"type":"start","messageId":"${messageId}"}`,
          'data: {"type":"start-step"}',
          'data: {"type":"text-start","id":"t1"}',
          'data: {"type":"text-delta","id":"t1","delta":"Hel"}',
          'data: {"type":"text-delta","id":"t1","delta":"lo"}',
          'data: {"type":"text-end","id":"t1"}',
          `data: {"type":"tool-input-available","toolCallId":"c1","toolName":"Bash","input":{"command":"ls"},${dynamic}}`,
          `data: {"type":"tool-output-available","toolCallId":"c1","output":"a.txt",${dynamic}}`,
          'data: {"type":"finish-step"}',
          'data: {"type":"finish"}',
          "data: [DONE]",
          "",
        ].join("\n\n"),
      );

      const first = fake.calls[0];
      expect(first.resumeSessionId).toBeUndefined();
      expect(first.cwd).toBe(join(dir, "assistant", "chats", "chat1"));
      expect(first.prompt).toContain("You are the DevIntern dashboard assistant");
      expect(first.prompt).toContain("Runs page");
      expect(first.prompt).toContain("Hi there");
      expect(first.policy.writablePaths).toEqual([first.cwd]);
      expect(first.policy.readablePaths).toEqual([dir]);
      expect(first.policy.denyReadPaths).toEqual([
        join(dir, ".env"),
        join(dir, "env"),
        join(dir, "credentials"),
      ]);
      expect(first.allowUnsandboxed).toBe(false);

      const detail = await fetch(`${base}/api/assistant/chats/chat1`);
      const body = (await detail.json()) as { chat: { title: string }; messages: UIMessage[] };
      expect(body.chat.title).toBe("Hi there");
      expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(body.messages[1]).toEqual({
        id: messageId!,
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "Hello", state: "done" },
          {
            type: "dynamic-tool",
            toolName: "Bash",
            toolCallId: "c1",
            state: "output-available",
            input: { command: "ls" },
            output: "a.txt",
            providerExecuted: true,
          },
        ],
      });

      const again = await post("/api/assistant/chat", {
        id: "chat1",
        messages: [{ id: "u2", role: "user", parts: [{ type: "text", text: "More" }] }],
      });
      await again.text();
      expect(fake.calls[1].resumeSessionId).toBe("s1");
      expect(fake.calls[1].prompt).toBe("More");

      const list = await fetch(`${base}/api/assistant/chats`);
      expect(((await list.json()) as { chats: Array<{ id: string }> }).chats[0].id).toBe("chat1");
      expect((await fetch(`${base}/api/assistant/chat/chat1/stream`)).status).toBe(204);
      const status = await fetch(`${base}/api/assistant/status`);
      expect(await status.json()).toEqual({
        enabled: true,
        harness: "claude-code",
        supportedHarnesses: ["claude-code", "codex"],
        sandbox: "nono",
        confined: "process",
      });
      expect((await post("/api/assistant/chat", { id: "../x", messages: [] })).status).toBe(400);
    } finally {
      server.stop(true);
    }
  });
});

describe("assistant service", () => {
  test("reconnect replays the buffered parts and then follows live ones", async () => {
    const fake = fakeHarness([
      {
        events: [{ type: "text-delta", id: "t1", delta: "one " }],
        hold: true,
        after: [{ type: "text-delta", id: "t1", delta: "two" }, { type: "done" }],
      },
    ]);
    const assistant = service(fake);
    const original = assistant.startTurn(request("c1", "go"));
    await Bun.sleep(20);
    const reconnected = assistant.reconnect("c1");
    expect(reconnected).not.toBeNull();
    fake.release();
    const [live, replayed] = await Promise.all([frames(original), frames(reconnected!)]);
    expect(replayed).toEqual(live);
    expect(replayed).toContainEqual({ type: "text-delta", id: "t1", delta: "one " });
    expect(replayed).toContainEqual({ type: "text-delta", id: "t1", delta: "two" });
    expect(assistant.reconnect("c1")).toBeNull();
  });

  test("stop kills the process and saves the partial reply", async () => {
    const fake = fakeHarness([
      {
        events: [{ type: "text-delta", id: "t1", delta: "partial" }],
        hold: true,
        after: [{ type: "text-delta", id: "t1", delta: " never" }, { type: "done" }],
      },
    ]);
    const assistant = service(fake);
    const response = assistant.startTurn(request("c1", "go"));
    await Bun.sleep(20);
    expect(assistant.stop("c1")).toBe(true);
    expect(fake.kills).toBe(1);
    const chunks = await frames(response);
    expect(chunks.slice(-3)).toEqual([{ type: "finish-step" }, { type: "abort" }, "[DONE]"]);
    const messages = assistant.store.listMessages("c1");
    expect(messages.at(-1)?.parts).toContainEqual({ type: "text", text: "partial", state: "done" });
    expect(assistant.store.getChat("c1")?.activeTurnId).toBeNull();
    await Bun.sleep(10);
    expect(assistant.stop("c1")).toBe(false);
  });

  test("a turn may write only its chat directory and cannot read the env files", async () => {
    const fake = fakeHarness([{ events: [{ type: "done" }] }]);
    const assistant = service(fake);
    await frames(assistant.startTurn(request("c1", "hi")));
    const spec = fake.calls[0];
    const chatDir = join(dir, "assistant", "chats", "c1");
    expect(spec.policy.writablePaths).toEqual([chatDir]);
    expect(spec.policy.fileToolWritablePaths).toEqual([chatDir]);
    expect(spec.policy.denyReadPaths).toEqual([
      join(dir, ".env"),
      join(dir, "env"),
      join(dir, "credentials"),
    ]);
    // workspace.toml is never writable, by the agent or through the MCP grants.
    const configPath = join(dir, "workspace.toml");
    expect(spec.policy.writablePaths).not.toContain(configPath);
    expect(spec.policy.fileToolWritablePaths).not.toContain(configPath);
    // Nor is the workspace DB: the MCP server runs outside the sandbox, so a
    // stored proposal cannot be edited after its card is shown.
    const db = join(dir, "state", "queue.db");
    for (const path of [db, `${db}-wal`, `${db}-shm`]) {
      expect(spec.policy.writablePaths).not.toContain(path);
    }
    expect(spec.prompt).toContain("`validate_workspace_config`");
    expect(spec.prompt).toContain("`propose_workspace_change`");
    expect(spec.prompt).toContain("`propose_task`");
    expect(spec.prompt).toContain("`propose_run_automation`");
    expect(spec.prompt).toContain("`propose_automation_prompt_change`");
    expect(spec.prompt).toContain("`get_env_status`");
    expect(spec.prompt).toContain("devintern worker connect");
    expect(spec.prompt).toContain("If the `devintern` MCP tools are missing");
  });

  test("every turn gets a devintern MCP relay to a bridge it may connect to", async () => {
    const fake = fakeHarness([{ events: [{ type: "done" }] }]);
    bridges.length = 0;
    const assistant = service(fake);
    await frames(assistant.startTurn(request("c1", "hi")));
    const spec = fake.calls[0]!;
    const bridge = bridges[0]!;
    expect(spec.policy.unixSockets).toEqual([bridge.socketPath]);
    expect(spec.mcpServers).toEqual({
      devintern: {
        command: process.execPath,
        args: [process.argv[1]!, "mcp", "--connect", bridge.socketPath, "--token", bridge.token],
      },
    });
    // The bridge only lives for the turn.
    expect(bridge.closed).toBe(true);
  });

  test("the first turn copies the DevIntern skills into the chat and lists them", async () => {
    const fake = fakeHarness([{ events: [{ type: "done" }] }]);
    const assistant = service(fake, { skillsDir: undefined });
    await frames(assistant.startTurn(request("c1", "hi")));
    const chatDir = join(dir, "assistant", "chats", "c1");
    for (const name of ["devintern-workspace", "devintern-delegate", "devintern-report"]) {
      const skill = join(chatDir, ".claude", "skills", name, "SKILL.md");
      expect(readFileSync(skill, "utf8")).toContain(`name: ${name}`);
      expect(fake.calls[0]?.prompt).toContain(skill);
    }
    expect(
      readFileSync(
        join(chatDir, ".claude", "skills", "devintern-workspace", "references", "automations.md"),
        "utf8",
      ).length,
    ).toBeGreaterThan(0);
  });

  test("status disables the assistant when the sandbox does not confine the agent", async () => {
    const fake = fakeHarness([]);
    const seen: boolean[] = [];
    const sandboxStatus = async (_harness: string, allow: boolean) => {
      seen.push(allow);
      return checkAssistantSandbox(null, "claude-code", allow);
    };
    const refused = await service(fake, { sandboxStatus }).status();
    expect(refused).toMatchObject({
      enabled: false,
      harness: "claude-code",
      sandbox: "none",
      confined: "none",
    });
    expect(refused.reason).toContain("allow_unsandboxed");
    expect(refused.reason).toContain("Install nono");
    expect(refused.reason).toContain("sandboxing#native-sandbox-on-ubuntu-2310-and-later");
    const optedIn = await service(fake, {
      sandboxStatus,
      workspace: () => ({
        settings: { enabled: true, maxConcurrentTurns: 2, allowUnsandboxed: true },
        checkoutPaths: [],
      }),
    }).status();
    expect(optedIn).toMatchObject({ enabled: true, sandbox: "none", confined: "none" });
    expect(seen).toEqual([false, true]);
  });

  test("a stopped turn holds its chat and global slots until the process exits", async () => {
    const fake = fakeHarness([
      { events: [{ type: "text-delta", id: "t1", delta: "x" }], hold: true, exitDelayMs: 80 },
      { events: [{ type: "done" }] },
      { events: [{ type: "done" }] },
    ]);
    const assistant = service(fake, {
      workspace: () => ({ settings: { enabled: true, maxConcurrentTurns: 1 }, checkoutPaths: [] }),
    });
    const first = assistant.startTurn(request("c1", "go"));
    await Bun.sleep(20);
    expect(assistant.stop("c1")).toBe(true);
    // The client gets the abort and [DONE] right away.
    expect((await frames(first)).slice(-2)).toEqual([{ type: "abort" }, "[DONE]"]);
    expect(assistant.reconnect("c1")).toBeNull();
    const sameChat = await frames(assistant.startTurn(request("c1", "again", "m2")));
    expect(JSON.stringify(sameChat)).toContain("still stopping");
    const otherChat = await frames(assistant.startTurn(request("c2", "hi", "m3")));
    expect(JSON.stringify(otherChat)).toContain("busy");
    expect(fake.calls).toHaveLength(1);
    await Bun.sleep(120);
    expect(assistant.isActive("c1")).toBe(false);
    await frames(assistant.startTurn(request("c1", "again", "m4")));
    expect(fake.calls).toHaveLength(2);
  });

  test("shutdown stops every running turn", async () => {
    const fake = fakeHarness([
      { events: [], hold: true },
      { events: [], hold: true },
    ]);
    const assistant = service(fake);
    const a = assistant.startTurn(request("a", "go"));
    const b = assistant.startTurn(request("b", "go"));
    await Bun.sleep(10);
    assistant.shutdown();
    await Promise.all([a.text(), b.text()]);
    expect(fake.kills).toBe(2);
    await Bun.sleep(10);
    expect(assistant.isActive("a") || assistant.isActive("b")).toBe(false);
  });

  test("a missing session falls back to a fresh session seeded with the transcript", async () => {
    const fake = fakeHarness([
      { events: TEXT_RUN },
      {
        events: [
          { type: "session", sessionId: "s1" },
          { type: "error", message: "No conversation found with session ID: s1" },
        ],
      },
      {
        events: [
          { type: "session", sessionId: "s2" },
          { type: "text-delta", id: "t2", delta: "fresh" },
          { type: "done" },
        ],
      },
    ]);
    const assistant = service(fake);
    await assistant.startTurn(request("c1", "first question", "u1")).text();
    const chunks = await frames(assistant.startTurn(request("c1", "second question", "u2")));
    expect(errorTexts(chunks)).toEqual([]);
    expect(chunks).toContainEqual({ type: "text-delta", id: "t2", delta: "fresh" });
    expect(fake.calls[1].resumeSessionId).toBe("s1");
    const fresh = fake.calls[2];
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.prompt).toContain("You are the DevIntern dashboard assistant");
    expect(fresh.prompt).toContain("User: first question");
    expect(fresh.prompt).toContain("Assistant: [used tools: Bash] Hello");
    expect(fresh.prompt).not.toContain("User: second question");
    expect(assistant.store.getChat("c1")?.sessionId).toBe("s2");
  });

  test("a replacement session gets the chat's plan context again", async () => {
    const fake = fakeHarness([
      { events: TEXT_RUN },
      { events: [{ type: "error", message: "No conversation found with session ID: s1" }] },
      { events: [{ type: "done" }] },
    ]);
    const assistant = service(fake);
    const first = request("c1", "why is it blocked?", "u1");
    await assistant.startTurn({ ...first, context: { kind: "plan", planId: "plan_1" } }).text();
    // Follow-ups carry no context: the UI sends it with the first message only.
    await assistant.startTurn(request("c1", "retry it", "u2")).text();
    expect(fake.calls[1].prompt).toBe("retry it");
    expect(fake.calls[2].prompt).toContain("asking about plan plan_1");
  });

  test("the paused gate refuses without starting a harness", async () => {
    const until = Date.now() + 3_600_000;
    const fake = fakeHarness([]);
    const assistant = service(fake, {
      usageLimits: { limitedUntil: () => until, record: () => until },
    });
    const chunks = await frames(assistant.startTurn(request("c1", "hi")));
    expect(errorTexts(chunks)).toEqual([
      `The assistant is paused until ${new Date(until).toISOString()} because Claude Code reached its usage limit.`,
    ]);
    expect(fake.calls).toHaveLength(0);
    expect((await assistant.status()).limitedUntil).toBe(until);
  });

  test("a usage limit mid-turn ends the turn and is recorded for the worker", async () => {
    const fake = fakeHarness([
      {
        events: [{ type: "text-delta", id: "t1", delta: "Working" }],
        reject: new UsageLimitError(),
      },
    ]);
    const assistant = service(fake, { usageLimits: workerUsageLimits(dir, dbPath) });
    const chunks = await frames(assistant.startTurn(request("c1", "hi")));
    const [error] = errorTexts(chunks);
    expect(error).toContain("Claude Code hit its usage limit. The assistant is paused until ");
    const queue = new WebhookQueue({ dbPath, readonly: true });
    try {
      expect(queue.getRateLimit("claude-code")).toBeGreaterThan(Date.now());
    } finally {
      queue.close();
    }
    const status = await assistant.status();
    expect(status.limitedUntil).toBeGreaterThan(Date.now());
    expect(assistant.store.listMessages("c1").at(-1)?.parts).toContainEqual({
      type: "text",
      text: "Working",
      state: "done",
    });
  });

  test("a chain of unsupported harnesses reports disabled with a reason", async () => {
    const assistant = service(fakeHarness([]), { harnessChain: () => ["opencode", "grok"] });
    const status = await assistant.status();
    expect(status.enabled).toBe(false);
    expect(status.reason).toContain("opencode → grok");
    expect(status.reason).toContain("Supported harnesses: claude-code, codex");
    const chunks = await frames(assistant.startTurn(request("c1", "hi")));
    expect(errorTexts(chunks)[0]).toBe(status.reason!);
  });

  test("[assistant] harness wins over the chain when it supports the assistant", async () => {
    const assistant = service(fakeHarness([]), {
      workspace: () => ({
        settings: { enabled: true, harness: "codex", maxConcurrentTurns: 2 },
        checkoutPaths: [],
      }),
    });
    expect((await assistant.status()).harness).toBe("codex");
  });

  test("enforces one turn per chat and the global limit", async () => {
    const fake = fakeHarness([
      { events: [], hold: true },
      { events: [], hold: true },
    ]);
    const assistant = service(fake);
    const a = assistant.startTurn(request("a", "go"));
    const b = assistant.startTurn(request("b", "go"));
    await Bun.sleep(10);
    const sameChat = errorTexts(await frames(assistant.startTurn(request("a", "again", "x1"))));
    expect(sameChat[0]).toContain("already running in this chat");
    const third = errorTexts(await frames(assistant.startTurn(request("c", "go"))));
    expect(third[0]).toContain("busy");
    expect(fake.calls).toHaveLength(2);
    fake.release();
    fake.release();
    await Promise.all([a.text(), b.text()]);
  });
});

describe("[assistant] settings", () => {
  const base = '[defaults]\ntracker = "jira"\n';

  test("defaults when the table is absent", () => {
    expect(parseWorkspaceConfig(base).assistant).toEqual({
      enabled: true,
      maxConcurrentTurns: 2,
      allowUnsandboxed: false,
      autoApply: false,
    });
  });

  test("parses every key and canonicalizes the harness", () => {
    const config = parseWorkspaceConfig(
      `${base}[assistant]\nharness = "claude"\nenabled = false\nmodel = "opus"\neffort = "high"\nmax_concurrent_turns = 3\nallow_unsandboxed = true\nauto_apply = true\n`,
    );
    expect(config.assistant).toEqual({
      enabled: false,
      harness: "claude-code",
      model: "opus",
      effort: "high",
      maxConcurrentTurns: 3,
      allowUnsandboxed: true,
      autoApply: true,
    });
  });

  test("rejects unknown keys and bad values", () => {
    expect(() =>
      parseWorkspaceConfig(`${base}[assistant]\nharness = "nope"\neffort = "max"\nfoo = 1\n`),
    ).toThrow(/\[assistant\]\.foo[\s\S]*harness "nope"[\s\S]*effort must be/);
  });
});

describe("harness launcher", () => {
  const fixture = join(
    import.meta.dir,
    "..",
    "..",
    "agent-harness",
    "tests",
    "fixtures",
    "stream-events",
    "claude-text.jsonl",
  );
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {
      CLAUDE_CODE_CLI_PATH: process.env.CLAUDE_CODE_CLI_PATH,
      CODEX_CLI_PATH: process.env.CODEX_CLI_PATH,
      AGENT_SANDBOX: process.env.AGENT_SANDBOX,
    };
    process.env.AGENT_SANDBOX = "none";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function stubCli(body: string): string {
    const path = join(dir, "claude-stub.sh");
    writeFileSync(
      path,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.200 (Claude Code)"; exit 0; fi\n${body}\n`,
    );
    chmodSync(path, 0o755);
    process.env.CLAUDE_CODE_CLI_PATH = path;
    return path;
  }

  test("spawns the CLI in the chat directory and streams its events", async () => {
    stubCli(`pwd > "${join(dir, "cwd.txt")}"\ncat "${fixture}"`);
    const chatDir = join(dir, "chat");
    mkdirSync(chatDir);
    const events: AgentStreamEvent[] = [];
    const running = await launchHarnessTurn({
      harness: getHarness("claude-code")!,
      prompt: "hi",
      workspaceDir: dir,
      cwd: chatDir,
      policy: {},
      allowUnsandboxed: true,
      onEvent: (event) => events.push(event),
    });
    await running.done;
    expect(readFileSync(join(dir, "cwd.txt"), "utf8").trim()).toBe(realpathSync(chatDir));
    expect(events[0]).toEqual({
      type: "session",
      sessionId: "ecab366b-313e-4d13-b413-57e6358f08ce",
    });
    expect(events.some((event) => event.type === "text-delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("kill stops a running CLI without a final event", async () => {
    stubCli("sleep 30");
    const events: AgentStreamEvent[] = [];
    const running = await launchHarnessTurn({
      harness: getHarness("claude-code")!,
      prompt: "hi",
      workspaceDir: dir,
      cwd: dir,
      policy: {},
      allowUnsandboxed: true,
      onEvent: (event) => events.push(event),
    });
    const started = Date.now();
    running.kill();
    await running.done;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events).toEqual([]);
  });

  describe("launcher failures end the turn and free the slot", () => {
    function failingService(launcher: AssistantTurnLauncher): AssistantService {
      return service(fakeHarness([]), {
        launcher,
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 1, allowUnsandboxed: true },
          checkoutPaths: [],
        }),
      });
    }

    async function expectFailedTurn(
      assistant: AssistantService,
      chatId: string,
    ): Promise<string[]> {
      const chunks = await frames(assistant.startTurn(request(chatId, "hi")));
      await Bun.sleep(10);
      expect(assistant.isActive(chatId)).toBe(false);
      expect(assistant.store.getChat(chatId)?.activeTurnId).toBeNull();
      return errorTexts(chunks);
    }

    test("a timeout kills the CLI and ends the stream with an error part", async () => {
      stubCli("sleep 30");
      const assistant = failingService(
        createHarnessTurnLauncher({
          getSandbox: async () => null,
          configuredSandbox: () => "none",
          spawnAgent,
          timeoutMs: () => 300,
        }),
      );
      expect(await expectFailedTurn(assistant, "c1")).toEqual([
        "Claude Code timed out after 1 second",
      ]);
    });

    test("a spawn that throws ends the stream with an error part", async () => {
      stubCli("exit 0");
      const assistant = failingService(
        createHarnessTurnLauncher({
          getSandbox: async () => null,
          configuredSandbox: () => "none",
          spawnAgent: async () => {
            throw new Error("sandbox wrap failed");
          },
        }),
      );
      expect(await expectFailedTurn(assistant, "c1")).toEqual(["sandbox wrap failed"]);
      // The single global slot is free again.
      expect(await expectFailedTurn(assistant, "c2")).toEqual(["sandbox wrap failed"]);
    });

    test("a process that fails to start ends the stream with an error part", async () => {
      stubCli("exit 0");
      const assistant = failingService(
        createHarnessTurnLauncher({
          getSandbox: async () => null,
          configuredSandbox: () => "none",
          spawnAgent: (options) =>
            spawnAgent({ ...options, resolvedPath: join(dir, "missing-cli") }),
        }),
      );
      const [error] = await expectFailedTurn(assistant, "c1");
      expect(error).toStartWith("Failed to run Claude Code:");
      expect(error).toContain("ENOENT");
    });
  });

  describe("sandbox gate", () => {
    const MCP_SERVERS = {
      devintern: { command: "/usr/bin/devintern", args: ["mcp", "--workspace", "/ws"] },
    };

    /** The `--mcp-config` file contents, read while the stub spawn still holds it. */
    function mcpConfigOf(args: readonly string[]): unknown {
      const index = args.indexOf("--mcp-config");
      return index >= 0 ? JSON.parse(readFileSync(args[index + 1]!, "utf8")) : undefined;
    }

    function fakeSandbox(name: string): ResolvedSandbox {
      return {
        provider: { name } as ResolvedSandbox["provider"],
        detection: { available: true },
      } as ResolvedSandbox;
    }

    /** Launch with stubbed sandbox resolution; the spawn stub records its input and fails. */
    async function launch(
      sandbox: ResolvedSandbox | null,
      allowUnsandboxed: boolean,
      harnessName = "claude-code",
      pageChat = false,
    ): Promise<{ spawned?: SpawnAgentOptions; error: Error; mcpConfig?: unknown }> {
      stubCli("exit 0");
      process.env.CODEX_CLI_PATH = join(dir, "claude-stub.sh");
      let spawned: SpawnAgentOptions | undefined;
      let mcpConfig: unknown;
      const launcher = createHarnessTurnLauncher({
        getSandbox: async () => sandbox,
        configuredSandbox: () => sandbox?.provider.name ?? "none",
        spawnAgent: async (options) => {
          spawned = options;
          mcpConfig = mcpConfigOf(options.args);
          throw new Error("spawn stub");
        },
      });
      const error = await launcher({
        harness: getHarness(harnessName)!,
        prompt: "hi",
        workspaceDir: dir,
        cwd: dir,
        policy: { writablePaths: [join(dir, "chat")], readablePaths: [dir] },
        mcpServers: MCP_SERVERS,
        allowUnsandboxed,
        pageChat,
        onEvent: () => {},
      }).then(
        () => new Error("launch did not fail"),
        (e: Error) => e,
      );
      return { spawned, error, mcpConfig };
    }

    test("a page chat's agent does not inherit workspace secrets from process.env", async () => {
      // The worker merges the workspace .env into process.env (applyWorkspaceProcessEnv).
      const merged = {
        JIRA_API_TOKEN: "secret-from-env-file",
        SLACK_BOT_TOKEN: "xoxb-secret",
        DEVINTERN_LICENSE_KEY: "license-secret",
        ANTHROPIC_API_KEY: "agent-auth",
        GITHUB_TOKEN: "gh-token",
      };
      const saved = Object.fromEntries(Object.keys(merged).map((k) => [k, process.env[k]]));
      Object.assign(process.env, merged);
      try {
        const page = await launch(fakeSandbox("nono"), false, "claude-code", true);
        expect(page.error.message).toBe("spawn stub");
        const env = page.spawned!.spawnOptions!.env!;
        for (const name of ["JIRA_API_TOKEN", "SLACK_BOT_TOKEN", "DEVINTERN_LICENSE_KEY"]) {
          expect(env[name]).toBeUndefined();
        }
        // What the agent and `gh` need stays.
        expect(env.ANTHROPIC_API_KEY).toBe("agent-auth");
        expect(env.GITHUB_TOKEN).toBe("gh-token");
        expect(env.PATH).toBe(process.env.PATH);
        expect(env.HOME).toBe(process.env.HOME);
        expect(env.CLAUDE_CODE_CLI_PATH).toBe(process.env.CLAUDE_CODE_CLI_PATH);
        // A workspace chat (admin only) keeps inheriting the full environment.
        const workspace = await launch(fakeSandbox("nono"), false);
        const inherited = workspace.spawned!.spawnOptions!.env ?? process.env;
        expect(inherited.JIRA_API_TOKEN).toBe("secret-from-env-file");
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    test("nono runs the turn without prompts under the chat-dir policy", async () => {
      const sandbox = fakeSandbox("nono");
      const { spawned, error } = await launch(sandbox, false);
      expect(error.message).toBe("spawn stub");
      expect(spawned?.sandbox).toBe(sandbox);
      // Only the chat dir: the MCP server runs in the dashboard, not the wrapper.
      expect(spawned?.policy).toEqual({
        writablePaths: [join(dir, "chat")],
        readablePaths: [dir],
        workingDir: dir,
      });
      expect(spawned?.args).toContain("--dangerously-skip-permissions");
    });

    for (const allowUnsandboxed of [false, true]) {
      test(`docker is refused (allow_unsandboxed=${allowUnsandboxed}): its VM cannot reach the MCP bridge`, async () => {
        const sandbox = fakeSandbox("docker");
        const { spawned, error } = await launch(sandbox, allowUnsandboxed);
        expect(spawned).toBeUndefined();
        expect(error.message).toContain("cannot run in the docker sandbox");
        expect(error.message).toContain("Install nono");
        expect(checkAssistantSandbox(sandbox, "claude-code", allowUnsandboxed).refusal).toBe(
          error.message,
        );
      });
    }

    test("the turn's argument list injects only the devintern MCP server", async () => {
      const { spawned, mcpConfig } = await launch(fakeSandbox("nono"), false);
      const args = spawned!.args;
      expect(args).toContain("--strict-mcp-config");
      expect(mcpConfig).toEqual({
        mcpServers: {
          devintern: {
            type: "stdio",
            command: "/usr/bin/devintern",
            args: ["mcp", "--workspace", "/ws"],
          },
        },
      });
      // Not readonly: the sandbox, not the mode, is the boundary.
      expect(args).not.toContain("plan");
      expect(args).not.toContain("--tools");
    });

    test("native Codex runs without prompts (workspace-write confines the process)", async () => {
      const sandbox = fakeSandbox("native");
      const { spawned, error } = await launch(sandbox, false, "codex");
      expect(error.message).toBe("spawn stub");
      expect(spawned?.sandbox).toBe(sandbox);
      expect(spawned?.policy?.writablePaths).toEqual([join(dir, "chat")]);
      expect(checkAssistantSandbox(sandbox, "codex", false)).toEqual({
        name: "native",
        confined: "process",
      });
    });

    test("native Claude Code denies unlisted tools instead of skipping permissions", async () => {
      const sandbox = fakeSandbox("native");
      const { spawned, error } = await launch(sandbox, false);
      expect(error.message).toBe("spawn stub");
      expect(spawned?.sandbox).toBe(sandbox);
      expect(spawned?.args).not.toContain("--dangerously-skip-permissions");
      const mode = spawned!.args.indexOf("--permission-mode");
      expect(spawned!.args[mode + 1]).toBe("dontAsk");
      // dontAsk would deny the MCP tools without this allow rule.
      const allowed = spawned!.args.indexOf("--allowedTools");
      expect(spawned!.args[allowed + 1]).toBe("mcp__devintern");
      expect(spawned!.args).toContain("--strict-mcp-config");
      // The MCP server runs outside the shell sandbox: the agent gets no DB grant.
      expect(spawned?.policy?.writablePaths).toEqual([join(dir, "chat")]);
      expect(checkAssistantSandbox(sandbox, "claude-code", false)).toEqual({
        name: "native",
        confined: "shell+file-rules",
      });
    });

    for (const sandbox of [null, fakeSandbox("container")]) {
      const name = sandbox?.provider.name ?? "none";
      test(`${name} is refused without allow_unsandboxed and never spawns`, async () => {
        const { spawned, error } = await launch(sandbox, false);
        expect(spawned).toBeUndefined();
        expect(error.message).toContain("allow_unsandboxed");
        expect(error.message).toContain("Install nono");
      });

      test(`${name} runs with allow_unsandboxed`, async () => {
        const { spawned, error } = await launch(sandbox, true);
        expect(error.message).toBe("spawn stub");
        expect(spawned?.sandbox).toBe(sandbox);
      });
    }

    test("auto prefers nono when it is available", async () => {
      const nono = fakeSandbox("nono");
      const native = fakeSandbox("native");
      const requested: Array<string | undefined> = [];
      const resolver = async (_harness: string, name?: string) => {
        requested.push(name);
        return name === "nono" ? nono : native;
      };
      expect(await resolveAssistantSandbox("claude-code", resolver, "auto")).toBe(nono);
      expect(requested).toEqual(["nono"]);
    });

    test("auto falls back to its own pick when nono is unavailable", async () => {
      const native = fakeSandbox("native");
      const resolver = async (_harness: string, name?: string) => {
        if (name === "nono") throw new Error("nono is not installed");
        return native;
      };
      expect(await resolveAssistantSandbox("claude-code", resolver, "auto")).toBe(native);
    });

    test("an explicit provider is used as configured", async () => {
      const requested: Array<string | undefined> = [];
      const resolver = async (_harness: string, name?: string) => {
        requested.push(name);
        return fakeSandbox("native");
      };
      await resolveAssistantSandbox("claude-code", resolver, "native");
      expect(requested).toEqual([undefined]);
    });

    test("a native Claude turn's settings deny Edit/Write outside the chat directory", async () => {
      // Real spawn and native provider; the stub CLI keeps a copy of its
      // generated settings file (removed once the turn exits).
      const chatDir = join(dir, "assistant", "chats", "c1");
      mkdirSync(chatDir, { recursive: true });
      const copy = join(dir, "settings-copy.json");
      const argvFile = join(dir, "argv.txt");
      stubCli(
        `printf '%s\\n' "$@" > "${argvFile}"\n` +
          `while [ $# -gt 0 ]; do [ "$1" = "--settings" ] && cp "$2" "${copy}"; shift; done`,
      );
      const launcher = createHarnessTurnLauncher({
        getSandbox: async () => ({
          provider: new NativeSandboxProvider(),
          detection: { available: true },
          harnessName: "claude-code",
        }),
        configuredSandbox: () => "native",
        spawnAgent,
      });
      const running = await launcher({
        harness: getHarness("claude-code")!,
        prompt: "hi",
        workspaceDir: dir,
        cwd: chatDir,
        policy: {
          writablePaths: [chatDir],
          fileToolWritablePaths: [chatDir],
          readablePaths: [dir],
          denyReadPaths: [join(dir, ".env"), join(dir, "env"), join(dir, "credentials")],
        },
        allowUnsandboxed: false,
        onEvent: () => {},
      });
      await running.done;
      const argv = readFileSync(argvFile, "utf8").split("\n");
      expect(argv).not.toContain("--dangerously-skip-permissions");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      const settings = JSON.parse(readFileSync(copy, "utf8"));
      expect(settings.permissions.defaultMode).toBe("dontAsk");
      const fileRules = (settings.permissions.allow as string[]).filter((rule) =>
        /^(Edit|Write|NotebookEdit|MultiEdit)\b/.test(rule),
      );
      expect(fileRules).toEqual([`Edit(/${chatDir}/**)`, `Write(/${chatDir}/**)`]);
      expect(settings.permissions.deny).toContain(`Read(/${join(dir, ".env")})`);
      expect(settings.permissions.deny).toContain(`Read(/${join(dir, "env")}/**)`);
    });
  });
});
