import { expect, test } from "bun:test";
import type { UIMessage } from "ai";

import {
  chatHistoryUrl,
  chatStopUrl,
  isPaused,
  parseAssistantStatus,
  parseChatHistory,
  sandboxLabel,
  parseProposalOutcome,
  proposalUrl,
} from "@/lib/assistant-api";
import {
  contextFromRoute,
  contextLabel,
  contextMetadata,
  messageContext,
} from "@/lib/assistant-context";
import { parseProposalPart } from "@/lib/assistant-proposals";
import { isAssistantShortcut } from "@/components/assistant/AssistantLauncher";

test("status parses the contract shape and drops junk", () => {
  expect(
    parseAssistantStatus({ enabled: true, harness: "claude", supportedHarnesses: ["claude", 3] }),
  ).toEqual({
    enabled: true,
    harness: "claude",
    supportedHarnesses: ["claude"],
  });
  expect(parseAssistantStatus({ enabled: false, reason: "no harness", limitedUntil: 5 })).toEqual({
    enabled: false,
    reason: "no harness",
    supportedHarnesses: [],
    limitedUntil: 5,
  });
  expect(
    parseAssistantStatus({
      enabled: true,
      supportedHarnesses: [],
      sandbox: "native",
      confined: "shell+file-rules",
    }),
  ).toEqual({
    enabled: true,
    supportedHarnesses: [],
    sandbox: { name: "native", confined: "shell+file-rules" },
  });
  expect(
    parseAssistantStatus({ enabled: true, sandbox: "nono", confined: true })?.sandbox,
  ).toBeUndefined();
  expect(parseAssistantStatus({ enabled: "yes" })).toBeNull();
  expect(parseAssistantStatus(null)).toBeNull();
});

test("sandbox labels say what confines the assistant", () => {
  expect(sandboxLabel({ name: "nono", confined: "process" })).toBe("Sandboxed: nono");
  expect(sandboxLabel({ name: "native", confined: "shell+file-rules" })).toBe(
    "Sandboxed: native (shell + file rules)",
  );
  expect(sandboxLabel({ name: "none", confined: "none" })).toBe("Unsandboxed");
});

test("paused only while the limit lies in the future", () => {
  const status = { enabled: true, supportedHarnesses: [], limitedUntil: 1000 };
  expect(isPaused(status, 999)).toBe(true);
  expect(isPaused(status, 1000)).toBe(false);
  expect(isPaused({ enabled: true, supportedHarnesses: [] }, 0)).toBe(false);
});

test("history accepts an array or { messages } and drops non-messages", () => {
  const message: UIMessage = { id: "m", role: "user", parts: [{ type: "text", text: "hi" }] };
  expect(parseChatHistory([message, { id: 1 }, { id: "x", role: "bot", parts: [] }])).toEqual([
    message,
  ]);
  expect(parseChatHistory({ messages: [message] })).toEqual([message]);
  expect(parseChatHistory("nope")).toEqual([]);
});

test("proposal outcomes parse every contract status", () => {
  for (const status of ["applied", "rejected", "conflict", "enqueued", "started"]) {
    expect(parseProposalOutcome({ status, message: "m" })).toEqual({
      status,
      message: "m",
    } as never);
  }
  expect(parseProposalOutcome({ status: "discarded" })).toEqual({ status: "discarded" });
  expect(parseProposalOutcome({ status: "applied", message: "m", detail: { a: 1 } })).toEqual({
    status: "applied",
    message: "m",
    detail: { a: 1 },
  });
  expect(parseProposalOutcome({ status: "weird" })).toBeNull();
  // An error body is a refused apply; the card stays usable.
  expect(parseProposalOutcome({ error: "x" })).toEqual({ status: "failed", message: "x" });
  expect(parseProposalOutcome({ error: "x", autoApplied: true })).toEqual({
    status: "failed",
    message: "x",
    autoApplied: true,
  });
  expect(parseProposalOutcome({ nothing: true })).toBeNull();
});

test("URLs encode ids", () => {
  expect(chatHistoryUrl("a/b")).toBe("/api/assistant/chats/a%2Fb");
  expect(chatStopUrl("c1")).toBe("/api/assistant/chat/c1/stop");
  expect(proposalUrl("p 1", "apply")).toBe("/api/assistant/proposals/p%201/apply");
});

test("proposal parts need complete input of the right shape", () => {
  const input = { proposalId: "r", rationale: "why", automationId: "a" };
  expect(
    parseProposalPart({
      type: "tool-proposeRunAutomation",
      toolCallId: "t",
      state: "input-available",
      input,
    }),
  ).toEqual({ kind: "runAutomation", toolCallId: "t", ...input });
  expect(
    parseProposalPart({ type: "tool-proposeRunAutomation", state: "input-streaming", input }),
  ).toBeNull();
  expect(
    parseProposalPart({ type: "tool-proposeTask", state: "input-available", input }),
  ).toBeNull();
  expect(parseProposalPart({ type: "tool-other", state: "input-available", input })).toBeNull();
});

test("context comes from run, automation and workspace pages only", () => {
  expect(contextFromRoute({ view: "run", id: 7 })).toEqual({ kind: "run", runId: 7 });
  expect(contextFromRoute({ view: "automation", id: "nightly" })).toEqual({
    kind: "automation",
    automationId: "nightly",
  });
  expect(contextFromRoute({ view: "workspace" })).toEqual({ kind: "workspace" });
  expect(contextFromRoute({ view: "overview" })).toBeNull();
  expect(contextLabel({ kind: "automation", automationId: "nightly" })).toBe("Automation nightly");
  const metadata = contextMetadata({ kind: "workspace" });
  expect(metadata).toEqual({
    context: { kind: "workspace" },
    contextPrefix: "[Context: workspace]",
  });
  expect(messageContext(metadata)).toEqual({ kind: "workspace" });
  expect(messageContext({ context: { kind: "run" } })).toBeNull();
});

test("Ctrl+I and Cmd+I toggle the assistant; other chords do not", () => {
  const key = (init: Partial<KeyboardEvent>) => ({
    key: "i",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...init,
  });
  expect(isAssistantShortcut(key({ ctrlKey: true }))).toBe(true);
  expect(isAssistantShortcut(key({ metaKey: true, key: "I" }))).toBe(true);
  expect(isAssistantShortcut(key({}))).toBe(false);
  expect(isAssistantShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(false);
  expect(isAssistantShortcut(key({ ctrlKey: true, key: "k" }))).toBe(false);
});
