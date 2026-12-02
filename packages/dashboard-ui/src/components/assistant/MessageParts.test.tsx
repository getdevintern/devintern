/** Rendering every part type of a fixture conversation. */

import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AssistantMessage } from "@/components/assistant/MessageParts";
import { displayToolName, summarizeToolInput } from "@/components/ai/tool";

import { FIXTURE_MESSAGES } from "./assistant-fixtures.test-helpers";

const [user, assistant] = FIXTURE_MESSAGES;

function render(index: 0 | 1): string {
  const message = index === 0 ? user : assistant;
  return renderToStaticMarkup(createElement(AssistantMessage, { message: message! }));
}

test("a user message shows its text and the page context chip", () => {
  const html = render(0);
  expect(html).toContain('data-role="user"');
  expect(html).toContain("Why did this run fail?");
  expect(html).toContain('data-testid="context-chip"');
  expect(html).toContain("Run #42");
  // The prefix travels in metadata only, never in the visible text.
  expect(html).not.toContain("[Context:");
});

test("assistant text renders as markdown", () => {
  const html = render(1);
  expect(html).toContain('data-streamdown="strong"');
  expect(html).toContain("what I found");
});

test("reasoning is collapsed by default", () => {
  const html = render(1);
  expect(html).toContain("Thought process");
  expect(html).toMatch(/data-state="closed"/);
  // Collapsed: the trigger is rendered, the reasoning text is not.
  expect(html).not.toContain("Check the workspace first.");
});

test("dynamic tools render as generic cards with name, argument summary and state", () => {
  const html = render(1);
  expect(html).toContain('data-tool-name="mcp__devintern__get_run"');
  expect(html).toContain("get_run (devintern)");
  expect(html).toContain("runId: 42, include: &quot;logs&quot;");
  expect(html).toContain("Done");
  expect(html).toContain('data-tool-name="mcp__devintern__list_repos"');
  expect(html).toContain("Failed");
});

test("each proposal tool part renders its card once input is available", () => {
  const html = render(1);
  expect(html).toContain('data-proposal-kind="config"');
  expect(html).toContain('data-proposal-kind="task"');
  expect(html).toContain('data-proposal-kind="runAutomation"');
  // Config: rationale and a line-tinted diff.
  expect(html).toContain("Adds a weekly dependency update for web.");
  expect(html).toContain('data-diff="add"');
  expect(html).toContain('data-diff="remove"');
  expect(html).toContain('data-diff="hunk"');
  // Task: repo read-only, title and body editable.
  expect(html).toContain('data-testid="proposal-repo">backend<');
  expect(html).toContain('value="Fix flaky retry test"');
  expect(html).toContain("It fails once in twenty runs.");
  // Run automation: links to the automation.
  expect(html).toContain('href="#/automations/nightly-flaky-tests"');
  expect(html).toContain(">Run now<");
  expect(html).toContain(">Dismiss<");
});

test("a proposal still streaming its input shows a placeholder, not a card", () => {
  const html = render(1);
  expect(html).not.toContain('data-proposal-id="task-2"');
  expect(html).toContain("Preparing a proposal");
});

test("tool argument summaries stay one short line", () => {
  expect(summarizeToolInput(undefined)).toBe("");
  expect(summarizeToolInput({ path: "a.ts", n: 2 })).toBe('path: "a.ts", n: 2');
  expect(summarizeToolInput({ text: "x".repeat(200) }).length).toBe(80);
  expect(displayToolName("mcp__devintern__get_workspace")).toBe("get_workspace (devintern)");
  expect(displayToolName("Read")).toBe("Read");
});
