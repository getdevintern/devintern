/**
 * The drawer's gating (disabled, paused, unreachable) and a full chat turn
 * against the scripted demo backend, through the real `useChat`.
 */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { AssistantPanelBody } from "@/components/assistant/AssistantPanel";
import { STARTER_PROMPTS } from "@/components/assistant/ChatEmptyState";
import { demoAssistantFetch, demoTiming } from "@/lib/assistant-demo";
import { pausedMessage } from "@/lib/assistant-api";

import { AssistantHarness, FIXTURE_MESSAGES } from "./assistant-fixtures.test-helpers";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

const ENABLED = { enabled: true, harness: "claude", supportedHarnesses: ["claude", "codex"] };

/** A backend answering status with `status`, history empty, and the rest from the demo. */
function backend(status: object) {
  return (url: string, init: RequestInit | undefined): Promise<Response> | Response => {
    if (url === "/api/assistant/status") return Response.json(status);
    if (url.startsWith("/api/assistant/chats/")) return Response.json([]);
    return demoAssistantFetch(url, init);
  };
}

async function open(
  status: object,
  context: Parameters<typeof AssistantPanelBody>[0]["context"] = null,
) {
  page = new AssistantHarness(backend(status));
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "chat-1",
      context,
      onClearContext: () => {},
    }),
  );
  await page.settle();
  return page;
}

test("a disabled assistant explains why, names supported harnesses, and links the docs", async () => {
  const harness = await open({
    enabled: false,
    reason: "opencode cannot run the assistant.",
    supportedHarnesses: ["claude", "codex"],
  });
  const panel = harness.body.querySelector("[data-testid=assistant-disabled]");
  expect(panel?.textContent).toContain("opencode cannot run the assistant.");
  const harnesses = [...harness.body.querySelectorAll("[aria-label='Supported harnesses'] li")];
  expect(harnesses.map((li) => li.textContent)).toEqual(["claude", "codex"]);
  expect(harness.body.querySelector("a[href$='/agent-harness']")).not.toBeNull();
  // No chat: no input, no history request.
  expect(harness.body.querySelector("textarea")).toBeNull();
  expect(harness.calls.some((call) => call.url.startsWith("/api/assistant/chats"))).toBe(false);
});

test("a paused assistant disables the input and says when the limit resets", async () => {
  const limitedUntil = Date.now() + 2 * 60 * 60 * 1000;
  const harness = await open({ ...ENABLED, limitedUntil });
  const textarea = harness.body.querySelector("textarea") as HTMLTextAreaElement | null;
  expect(textarea?.disabled).toBe(true);
  expect(harness.body.textContent).toContain(pausedMessage(limitedUntil));
  expect(pausedMessage(limitedUntil)).toStartWith("Paused: your agent usage limit resets at ");
  // Starter prompts are disabled too.
  expect(harness.button(STARTER_PROMPTS[0])?.disabled).toBe(true);
});

test("the drawer shows the sandbox the assistant runs in", async () => {
  const harness = await open({ ...ENABLED, sandbox: "native", confined: "shell+file-rules" });
  expect(harness.body.querySelector("[data-testid=assistant-sandbox]")?.textContent).toBe(
    "Sandboxed: native (shell + file rules)",
  );
});

test("a limit that already reset does not pause the input", async () => {
  const harness = await open({ ...ENABLED, limitedUntil: Date.now() - 1000 });
  expect((harness.body.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(false);
  expect(harness.body.textContent).not.toContain("Paused:");
});

test("an unreachable status endpoint shows an error with a retry", async () => {
  page = new AssistantHarness(() => Response.json({ error: "nope" }, { status: 404 }));
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "c",
      context: null,
      onClearContext: () => {},
    }),
  );
  await page.settle();
  expect(page.body.querySelector("[role=alert]")?.textContent).toContain("HTTP 404");
  expect(page.button("Try again")).not.toBeNull();
});

test("a demo turn streams text, reasoning, a tool and all three proposal cards", async () => {
  demoTiming.chunkDelayMs = 0;
  const cleared: string[] = [];
  page = new AssistantHarness(backend(ENABLED));
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "chat-demo",
      context: { kind: "run", runId: 42 },
      onClearContext: () => cleared.push("cleared"),
    }),
  );
  await page.settle();
  // Empty chat: starter prompts and the pre-filled context chip.
  expect(page.body.querySelector("[data-testid=context-chip]")?.textContent).toContain("Run #42");
  await page.click(page.button(STARTER_PROMPTS[0]));
  for (let i = 0; i < 20 && !page.body.querySelector("[data-proposal-kind=runAutomation]"); i++) {
    await page.settle(20);
  }
  const post = page.calls.find((call) => call.method === "POST");
  expect(post?.url).toBe("/api/assistant/chat");
  const body = post?.body as { id: string; messages: Array<{ metadata?: unknown }> };
  expect(body.id).toBe("chat-demo");
  // The chip rides on the first message's metadata. Opened with the global
  // button (not Ask), a run chip is only the page being looked at, so the
  // chat stays a workspace chat.
  expect(body.messages[0]?.metadata).toEqual({
    pageContext: { kind: "run", runId: 42 },
    contextPrefix: "[Context: run 42]",
  });
  expect(cleared).toEqual(["cleared"]);
  expect(page.body.textContent).toContain("Thought process");
  expect(
    page.body.querySelector("[data-tool-name='mcp__devintern__get_workspace']"),
  ).not.toBeNull();
  for (const kind of ["config", "task", "runAutomation"]) {
    expect(page.body.querySelector(`[data-proposal-kind=${kind}]`)).not.toBeNull();
  }
  expect(page.body.textContent).toContain("Or run the nightly flaky-test sweep right away");

  // Applying sends the outcome back as a short user message.
  await page.click(page.button("Apply"));
  for (let i = 0; i < 20 && !page.body.textContent?.includes("Anything else"); i++) {
    await page.settle(20);
  }
  const posts = page.calls.filter((call) => call.url === "/api/assistant/chat");
  expect(posts).toHaveLength(2);
  const second = posts[1]?.body as { messages: Array<{ role: string; parts: unknown }> };
  const followUp = second.messages.at(-1);
  expect(followUp?.role).toBe("user");
  expect(JSON.stringify(followUp?.parts)).toContain("Applied proposal demo-config-");
  expect(page.body.textContent).toContain("Anything else");
});

test("Stop calls the stop endpoint, then ends the reply locally", async () => {
  const encoder = new TextEncoder();
  page = new AssistantHarness((url, init) => {
    if (url === "/api/assistant/chat") {
      // A reply that starts and never finishes on its own.
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"start"}\n\n'));
          controller.enqueue(encoder.encode('data: {"type":"text-start","id":"t"}\n\n'));
          controller.enqueue(
            encoder.encode('data: {"type":"text-delta","id":"t","delta":"Working"}\n\n'),
          );
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" },
      });
    }
    return backend(ENABLED)(url, init);
  });
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "chat-s",
      context: null,
      onClearContext: () => {},
    }),
  );
  await page.settle();
  await page.type(page.body.querySelector("textarea"), "Hello");
  await page.click(page.button("Send"));
  await page.settle(20);
  expect(page.body.textContent).toContain("Working");
  await page.click(page.button("Stop"));
  await page.settle(20);
  expect(page.writes().map((call) => call.url)).toContain("/api/assistant/chat/chat-s/stop");
  expect(page.button("Stop")).toBeNull();
  expect(page.button("Send")).not.toBeNull();
});

test("a stored chat's acted-on proposals stay settled after a reload", async () => {
  const history = [
    ...FIXTURE_MESSAGES.slice(0, 1),
    {
      ...FIXTURE_MESSAGES[1],
      parts: (FIXTURE_MESSAGES[1]?.parts ?? []).map((part) =>
        // The server recorded the run proposal's discard as its tool output.
        "toolCallId" in part && part.toolCallId === "call-5"
          ? { ...part, state: "output-available", output: { status: "discarded" } }
          : part,
      ),
    },
    // The follow-ups the drawer sent after applying the config and task cards.
    { id: "u2", role: "user", parts: [{ type: "text", text: "Applied proposal cfg-1: applied" }] },
    {
      id: "u3",
      role: "user",
      parts: [{ type: "text", text: "Applied proposal task-1: enqueued" }],
    },
  ];
  page = new AssistantHarness((url, init) => {
    if (url.startsWith("/api/assistant/chats/")) return Response.json({ messages: history });
    return backend(ENABLED)(url, init);
  });
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "chat-h",
      context: null,
      onClearContext: () => {},
    }),
  );
  await page.settle();
  const card = (id: string) => page?.body.querySelector(`[data-proposal-id='${id}']`) ?? null;
  expect(card("cfg-1")?.querySelector("[data-outcome]")?.textContent).toBe("Applied");
  expect(card("task-1")?.querySelector("[data-outcome]")?.textContent).toBe("Enqueued");
  expect(card("run-1")?.querySelector("[data-outcome]")?.textContent).toBe("Discarded");
  for (const label of ["Apply", "Delegate", "Run now", "Discard", "Dismiss"]) {
    expect(page.button(label)).toBeNull();
  }
  expect(page.writes().filter((call) => call.url.includes("/proposals/"))).toEqual([]);
});

test("a draft from a Discuss button fills the composer", async () => {
  page = new AssistantHarness(backend(ENABLED));
  await page.render(
    createElement(AssistantPanelBody, {
      open: true,
      chatId: "chat-2",
      context: { kind: "run", runId: 42 },
      asSubject: true,
      onClearContext: () => {},
      draft: { seq: 1, text: "About this suggestion:\n\n> Fix the flaky test\n\n" },
    }),
  );
  await page.settle();
  const textarea = page.body.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea.value).toBe("About this suggestion:\n\n> Fix the flaky test\n\n");
});
