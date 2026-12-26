import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import { createAgentEventStream } from "../src/stream-events.js";
import type { AgentHarness, AgentStreamEvent } from "../src/types.js";

const FIXTURES = join(import.meta.dir, "fixtures", "stream-events");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** Feed `text` in fixed-size chunks (splitting lines mid-way) and collect events. */
function run(
  harness: AgentHarness,
  text: string | Buffer,
  chunkSize = 7,
  exitCode = 0,
): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  const stream = createAgentEventStream(harness, { onEvent: (event) => events.push(event) });
  const bytes = typeof text === "string" ? Buffer.from(text) : text;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    stream.write(bytes.subarray(offset, offset + chunkSize));
  }
  stream.finish(exitCode);
  return events;
}

const claude = new ClaudeCodeHarness();
const codex = new CodexHarness();

describe("Claude Code stream-json parser", () => {
  test("text with partial messages (recorded, split mid-line)", () => {
    const events = run(claude, fixture("claude-text.jsonl"));
    expect(events).toEqual([
      { type: "session", sessionId: "ecab366b-313e-4d13-b413-57e6358f08ce" },
      { type: "text-delta", id: "msg_011ChcdqdyDsCuySp5dyUd7Q:1", delta: "ok" },
      { type: "text-end", id: "msg_011ChcdqdyDsCuySp5dyUd7Q:1" },
      {
        type: "usage",
        inputTokens: 2,
        outputTokens: 94,
        cachedInputTokens: 649,
        cacheWriteTokens: 3995,
        reasoningTokens: 90,
      },
      { type: "done", result: "ok" },
    ]);
  });

  test("same events regardless of chunking", () => {
    const text = fixture("claude-mcp-tool.jsonl");
    expect(run(claude, text, 1)).toEqual(run(claude, text, 4096));
  });

  test("MCP tool call with result, streamed answer (recorded)", () => {
    const events = run(claude, fixture("claude-mcp-tool.jsonl"), 13);
    const types = events.map((event) => event.type);
    expect(types[0]).toBe("session");
    expect(events).toContainEqual({
      type: "tool-call",
      toolCallId: "toolu_01WmZqv7UiCqFZmomCXGfEwX",
      toolName: "mcp__devintern__get_status",
      input: {},
    });
    expect(events).toContainEqual({
      type: "tool-result",
      toolCallId: "toolu_01WmZqv7UiCqFZmomCXGfEwX",
      output: [{ type: "text", text: "worker idle, 0 tasks" }],
      isError: false,
    });
    expect(types.indexOf("tool-call")).toBeLessThan(types.indexOf("tool-result"));
    const text = events
      .filter((event) => event.type === "text-delta")
      .map((event) => (event.type === "text-delta" ? event.delta : ""))
      .join("");
    const done = events.at(-1);
    expect(done?.type).toBe("done");
    expect(done?.type === "done" ? done.result : undefined).toBe(text);
    // One text part, opened by deltas and closed once.
    expect(events.filter((event) => event.type === "text-end")).toEqual([
      { type: "text-end", id: "msg_011ChcdsJvYnm2anqCqbwJnU:1" },
    ]);
    // Redacted thinking (empty deltas) produces no reasoning parts.
    expect(types).not.toContain("reasoning-delta");
    expect(types).not.toContain("reasoning-end");
  });

  test("without partial messages: text from full messages, denied tool result (recorded)", () => {
    const events = run(claude, fixture("claude-denied-tool.jsonl"));
    expect(events).toEqual([
      { type: "session", sessionId: "5202b7aa-4e80-407b-8a77-19ee65b5ed77" },
      {
        type: "tool-call",
        toolCallId: "toolu_019XCYzh5xmDmdQQUp144fm2",
        toolName: "mcp__devintern__get_status",
        input: {},
      },
      {
        type: "tool-result",
        toolCallId: "toolu_019XCYzh5xmDmdQQUp144fm2",
        output: "Cannot call mcp__devintern__get_status while in plan mode.",
        isError: true,
      },
      {
        type: "text-delta",
        id: "msg_011Chcdtag7Ykt5AprHJG1tG:full0",
        delta: "Plan mode blocked the status call.",
      },
      { type: "text-end", id: "msg_011Chcdtag7Ykt5AprHJG1tG:full0" },
      { type: "usage", inputTokens: 4, outputTokens: 85, cachedInputTokens: 7999 },
      { type: "done", result: "Plan mode blocked the status call." },
    ]);
  });

  test("error result (recorded failed resume)", () => {
    const events = run(claude, fixture("claude-resume-error.jsonl"), 5, 1);
    expect(events.map((event) => event.type)).toEqual(["usage", "error"]);
    expect(events[1]).toEqual({
      type: "error",
      message: "No conversation found with session ID: 993576c3-9a9c-4db4-9952-3a592cb8e139",
    });
  });

  test("streamed thinking becomes reasoning deltas closed by the block stop", () => {
    const lines = [
      { type: "stream_event", event: { type: "message_start", message: { id: "m1" } } },
      {
        type: "stream_event",
        api_message_id: "m1",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Hmm" },
        },
      },
      {
        type: "stream_event",
        api_message_id: "m1",
        event: { type: "content_block_stop", index: 0 },
      },
      { type: "result", subtype: "success", is_error: false, result: "" },
    ];
    const events = run(claude, lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(events).toEqual([
      { type: "reasoning-delta", id: "m1:0", delta: "Hmm" },
      { type: "reasoning-end", id: "m1:0" },
      { type: "done", result: "" },
    ]);
  });

  test("unknown events and non-JSON lines are ignored", () => {
    const text = [
      "not json at all",
      JSON.stringify({ type: "brand_new_event", payload: 1 }),
      JSON.stringify(["array"]),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "fine" }),
    ].join("\r\n");
    expect(run(claude, text)).toEqual([{ type: "done", result: "fine" }]);
  });

  test("final line without a trailing newline is still parsed", () => {
    const text = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "x",
    });
    expect(run(claude, text, 3)).toEqual([{ type: "done", result: "x" }]);
  });

  test("multi-byte characters split across chunks are decoded", () => {
    const text = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "héllo — ✓" })}\n`;
    expect(run(claude, Buffer.from(text), 1)).toEqual([{ type: "done", result: "héllo — ✓" }]);
  });
});

describe("Codex --json parser", () => {
  test("reasoning, MCP tool call with result, failed shell, message, usage", () => {
    const events = run(codex, fixture("codex-tool.jsonl"), 11);
    expect(events).toEqual([
      { type: "session", sessionId: "0199a213-81c0-7800-8aa1-bbab2a035a53" },
      { type: "reasoning-delta", id: "item_0", delta: "**Checking worker status**" },
      { type: "reasoning-end", id: "item_0" },
      {
        type: "tool-call",
        toolCallId: "item_1",
        toolName: "mcp__devintern__get_status",
        input: { verbose: true },
      },
      {
        type: "tool-result",
        toolCallId: "item_1",
        output: {
          content: [{ type: "text", text: "worker idle, 0 tasks" }],
          structured_content: null,
        },
        isError: false,
      },
      {
        type: "tool-call",
        toolCallId: "item_2",
        toolName: "shell",
        input: { command: "bash -lc 'touch x.txt'" },
      },
      {
        type: "tool-result",
        toolCallId: "item_2",
        output: { output: "touch: cannot touch 'x.txt': Read-only file system\n", exitCode: 1 },
        isError: true,
      },
      { type: "text-delta", id: "item_4", delta: "The worker is" },
      { type: "text-delta", id: "item_4", delta: " idle with no tasks." },
      { type: "text-end", id: "item_4" },
      {
        type: "usage",
        inputTokens: 24763,
        outputTokens: 122,
        cachedInputTokens: 24448,
        reasoningTokens: 64,
      },
      { type: "done", result: "The worker is idle with no tasks." },
    ]);
  });

  test("same events regardless of chunking", () => {
    const text = fixture("codex-tool.jsonl");
    expect(run(codex, text, 1)).toEqual(run(codex, text, 4096));
  });

  test("error event ends the run once", () => {
    expect(run(codex, fixture("codex-error.jsonl"), 9, 1)).toEqual([
      { type: "session", sessionId: "0199a213-81c0-7800-8aa1-bbab2a035a54" },
      { type: "error", message: "stream disconnected before completion: 401 Unauthorized" },
    ]);
  });

  test("a recoverable error line does not end a turn that completes", () => {
    const lines = [
      { type: "thread.started", thread_id: "t1" },
      { type: "error", message: "Reconnecting... 1/5" },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: "hello" } },
      { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 1 } },
    ];
    expect(run(codex, lines.map((line) => JSON.stringify(line)).join("\n"))).toEqual([
      { type: "session", sessionId: "t1" },
      { type: "text-delta", id: "i1", delta: "hello" },
      { type: "text-end", id: "i1" },
      {
        type: "usage",
        inputTokens: 3,
        outputTokens: 1,
        cachedInputTokens: undefined,
        reasoningTokens: undefined,
      },
      { type: "done", result: "hello" },
    ]);
  });

  test("reports cache writes when the turn's usage has them", () => {
    const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 };
    const usageOf = (extra: object) =>
      run(
        codex,
        JSON.stringify({ type: "turn.completed", usage: { ...usage, ...extra } }),
      ).find((event) => event.type === "usage");
    expect(usageOf({ cache_write_input_tokens: 60 })).toEqual({
      type: "usage",
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 40,
      cacheWriteTokens: 60,
    });
    expect(usageOf({ cache_write_input_tokens: 0 })).toHaveProperty("cacheWriteTokens", 0);
    // Older Codex versions do not write the count.
    expect(usageOf({})).toHaveProperty("cacheWriteTokens", undefined);
  });

  test("an error line is reported when the output ends without a turn result", () => {
    const lines = [
      { type: "thread.started", thread_id: "t1" },
      { type: "error", message: "Reconnecting... 5/5" },
    ];
    expect(run(codex, lines.map((line) => JSON.stringify(line)).join("\n"), 7, 1)).toEqual([
      { type: "session", sessionId: "t1" },
      { type: "error", message: "Reconnecting... 5/5" },
    ]);
  });

  test("failed MCP tool call reports its error", () => {
    const line = {
      type: "item.completed",
      item: {
        id: "item_9",
        type: "mcp_tool_call",
        server: "devintern",
        tool: "propose_task",
        arguments: {},
        result: null,
        error: { message: "tool rejected" },
        status: "failed",
      },
    };
    expect(run(codex, JSON.stringify(line))).toEqual([
      {
        type: "tool-call",
        toolCallId: "item_9",
        toolName: "mcp__devintern__propose_task",
        input: {},
      },
      { type: "tool-result", toolCallId: "item_9", output: "tool rejected", isError: true },
      { type: "error", message: "Codex exited with code 0 before finishing" },
    ]);
  });
});

describe("createAgentEventStream", () => {
  test("a process that exits without a terminal event yields an error", () => {
    const events: AgentStreamEvent[] = [];
    const stream = createAgentEventStream(claude, { onEvent: (event) => events.push(event) });
    stream.write('{"type":"system","subtype":"init","session_id":"s1"}\n');
    stream.finish(137, "warning: something\nKilled\n");
    expect(events).toEqual([
      { type: "session", sessionId: "s1" },
      { type: "error", message: "Claude Code exited with code 137 before finishing: Killed" },
    ]);
  });

  test("a throwing onEvent handler does not break parsing", () => {
    const seen: string[] = [];
    const stream = createAgentEventStream(codex, {
      onEvent: (event) => {
        seen.push(event.type);
        throw new Error("boom");
      },
    });
    const originalWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      stream.write(fixture("codex-error.jsonl"));
      stream.finish(1);
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(seen).toEqual(["session", "error"]);
  });
});
