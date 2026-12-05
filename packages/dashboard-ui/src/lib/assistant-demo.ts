/**
 * Scripted fake assistant backend for demo mode (see `isAssistantDemo` in
 * `demo.ts`). It answers every `/api/assistant/*` request the drawer makes:
 * the status is enabled, each chat turn streams the same scripted reply as an
 * AI SDK UI message stream over SSE, and proposals apply with canned results.
 *
 * The reply exercises every part the drawer renders: reasoning, streamed text,
 * a provider-executed `dynamic-tool` call, and all three proposal cards. A
 * reply after a proposal was applied is a short acknowledgement instead.
 *
 * Loaded only on demand, so a normal build never fetches this module.
 */

import type { UIMessageChunk } from "ai";

/** Delay between streamed chunks; tests set it to 0. */
export const demoTiming = { chunkDelayMs: 35 };

const DEMO_DIFF = `--- a/workspace.toml
+++ b/workspace.toml
@@ -18,3 +18,10 @@
 [[repos]]
 name = "web"
 path = "~/code/web"
+
+[[automations]]
+id = "weekly-deps"
+repo = "web"
+schedule = "0 9 * * MON"
+prompt = "Update dependencies with available patch and minor releases."
+title = "Weekly dependency update"`;

type Chunk = UIMessageChunk;

/** Split prose into word-sized deltas so it streams visibly. */
function textChunks(id: string, text: string): Chunk[] {
  const words = text.match(/\S+\s*|\s+/g) ?? [];
  return [
    { type: "text-start", id },
    ...words.map((delta): Chunk => ({ type: "text-delta", id, delta })),
    { type: "text-end", id },
  ];
}

function reasoningChunks(id: string, text: string): Chunk[] {
  const words = text.match(/\S+\s*|\s+/g) ?? [];
  return [
    { type: "reasoning-start", id },
    ...words.map((delta): Chunk => ({ type: "reasoning-delta", id, delta })),
    { type: "reasoning-end", id },
  ];
}

function proposalChunks(toolName: string, toolCallId: string, input: object): Chunk[] {
  return [
    { type: "tool-input-start", toolCallId, toolName },
    { type: "tool-input-available", toolCallId, toolName, input },
  ];
}

/** The full scripted reply to a question. */
export function demoReplyChunks(turn: number): Chunk[] {
  const suffix = `-${turn}`;
  return [
    { type: "start" },
    { type: "start-step" },
    ...reasoningChunks(
      `r${suffix}`,
      "The user wants a recurring dependency update. I should read the workspace first to see which repositories and automations exist, then propose a config change.",
    ),
    ...textChunks(`t1${suffix}`, "Let me look at your workspace first."),
    {
      type: "tool-input-start",
      toolCallId: `read${suffix}`,
      toolName: "mcp__devintern__get_workspace",
      dynamic: true,
      providerExecuted: true,
    },
    {
      type: "tool-input-available",
      toolCallId: `read${suffix}`,
      toolName: "mcp__devintern__get_workspace",
      input: { include: ["repos", "automations"] },
      dynamic: true,
      providerExecuted: true,
    },
    {
      type: "tool-output-available",
      toolCallId: `read${suffix}`,
      output: { repos: ["web", "backend"], automations: ["nightly-flaky-tests"] },
      dynamic: true,
      providerExecuted: true,
    },
    { type: "finish-step" },
    { type: "start-step" },
    ...textChunks(
      `t2${suffix}`,
      "You have two repositories, **web** and **backend**, and one automation. Here is a weekly dependency update for `web`, every Monday at 09:00:",
    ),
    ...proposalChunks("proposeConfigChange", `config${suffix}`, {
      proposalId: `demo-config${suffix}`,
      rationale: "Adds a weekly automation that updates patch and minor dependencies in web.",
      diff: DEMO_DIFF,
      baseHash: "sha256:3f1c9a",
    }),
    ...textChunks(
      `t3${suffix}`,
      "Your last task wasn't picked up because the ticket had no repository label. I can delegate it directly:",
    ),
    ...proposalChunks("proposeTask", `task${suffix}`, {
      proposalId: `demo-task${suffix}`,
      rationale: "The ticket was skipped by routing; delegating it runs it in backend.",
      repo: "backend",
      title: "Fix flaky retry test in the webhook queue",
      body: "`webhook-queue.test.ts` fails about once in twenty runs. Make the retry timing deterministic.",
    }),
    ...textChunks(`t4${suffix}`, "Or run the nightly flaky-test sweep right away:"),
    ...proposalChunks("proposeRunAutomation", `run${suffix}`, {
      proposalId: `demo-run${suffix}`,
      rationale: "Runs the sweep now instead of waiting for tonight.",
      automationId: "nightly-flaky-tests",
    }),
    { type: "finish-step" },
    { type: "finish" },
  ];
}

function acknowledgementChunks(turn: number): Chunk[] {
  return [
    { type: "start" },
    { type: "start-step" },
    ...textChunks(`ack-${turn}`, "Done. Anything else you'd like to change?"),
    { type: "finish-step" },
    { type: "finish" },
  ];
}

function sseStream(chunks: Chunk[], signal: AbortSignal | null | undefined): ReadableStream {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.close();
        return;
      }
      if (demoTiming.chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, demoTiming.chunkDelayMs));
      }
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
    },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The last user message's text in a `useChat` request body. */
function lastUserText(body: unknown): string {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return "";
  const last = [...messages].reverse().find((m) => (m as { role?: unknown }).role === "user");
  const parts = (last as { parts?: unknown } | undefined)?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) =>
      (part as { type?: unknown }).type === "text" ? (part as { text: string }).text : "",
    )
    .join("");
}

const APPLY_RESULTS: Record<string, object> = {
  config: { status: "applied", message: "workspace.toml updated (demo; nothing was written)." },
  task: {
    status: "enqueued",
    message: "Task queued (demo).",
    detail: { taskKey: "local-fix-flaky-retry-test" },
  },
  run: { status: "started", message: "nightly-flaky-tests started (demo)." },
};

let turns = 0;

function chatResponse(init: RequestInit | undefined): Response {
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
  turns += 1;
  const chunks = lastUserText(body).startsWith("Applied proposal ")
    ? acknowledgementChunks(turns)
    : demoReplyChunks(turns);
  return new Response(sseStream(chunks, init?.signal), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "x-vercel-ai-ui-message-stream": "v1",
    },
  });
}

function requestUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  return new URL(raw, "http://demo.invalid");
}

/** `fetch` for `/api/assistant/*` in demo mode. */
export async function demoAssistantFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const path = requestUrl(input).pathname;
  const method = (init?.method ?? "GET").toUpperCase();
  if (path === "/api/assistant/status") {
    return json(200, {
      enabled: true,
      harness: "claude",
      supportedHarnesses: ["claude", "codex"],
      sandbox: "nono",
      confined: "process",
    });
  }
  if (path === "/api/assistant/chat" && method === "POST") return chatResponse(init);
  if (/^\/api\/assistant\/chat\/[^/]+\/stream$/.test(path))
    return new Response(null, { status: 204 });
  if (/^\/api\/assistant\/chat\/[^/]+\/stop$/.test(path)) return json(200, { ok: true });
  // The demo records no chats: the list is empty and every chat starts fresh.
  if (path === "/api/assistant/chats") return json(200, { chats: [] });
  if (path.startsWith("/api/assistant/chats")) return json(404, { error: "not recorded" });
  const proposal = path.match(/^\/api\/assistant\/proposals\/demo-(\w+)-\d+\/(apply|discard)$/);
  if (proposal && method === "POST") {
    if (proposal[2] === "discard") return json(200, { status: "discarded" });
    return json(
      200,
      APPLY_RESULTS[proposal[1] ?? ""] ?? { status: "rejected", message: "Unknown" },
    );
  }
  return json(404, { error: "not part of this demo" });
}
