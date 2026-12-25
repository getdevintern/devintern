import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentUsageSection, stepLabel } from "@/components/AgentUsage";
import type { AgentTokenCounts, AgentUsageBreakdown } from "@/lib/api-stats";

function render(usage: AgentUsageBreakdown | undefined): string {
  return renderToStaticMarkup(
    createElement(AgentUsageSection, { usage, empty: "Nothing recorded." }),
  );
}

test("step names read as labels", () => {
  expect(["ci-fix", "verify", "auto-review-fix"].map(stepLabel)).toEqual([
    "CI fix",
    "Verify",
    "Auto review fix",
  ]);
});

test("shows coverage, unknown tokens, and the approved share", () => {
  const html = render({
    calls: 12,
    callsWithTokens: 9,
    groups: [
      {
        step: "verify",
        harness: "claude-code",
        model: "sonnet",
        calls: 10,
        callsWithTokens: 9,
        durationMs: 184_000,
        usage: {
          inputTokens: 1_200,
          cachedInputTokens: 0,
          cacheWriteTokens: 21_000,
          outputTokens: 3_400_000,
        },
        verifyPasses: { total: 8, approved: 6 },
      },
      { step: "implement", harness: "pi", calls: 2, callsWithTokens: 0, durationMs: 1_000 },
    ],
  });
  expect(html).toContain("Tokens reported for 9 of 12 calls.");
  expect(html).toContain("tokens from 9");
  expect(html).toContain('<span title="1,200">1.2K</span>');
  // A reported zero is a number; only an unreported count is unknown.
  expect(html).toContain('<span title="0">0</span>');
  expect(html).toContain('<span title="3,400,000">3.4M</span>');
  expect(html).toContain("Cache write");
  expect(html).toContain('<span title="21,000">21K</span>');
  expect(html).toContain("6 of 8");
  expect(html).toContain("unknown model · pi");
  expect(html).not.toContain("tokens from 0");
});

function renderCodex(usage: AgentTokenCounts): string {
  return render({
    calls: 1,
    callsWithTokens: 1,
    groups: [
      {
        step: "implement",
        harness: "codex",
        model: "gpt",
        calls: 1,
        callsWithTokens: 1,
        durationMs: 1,
        usage,
      },
    ],
  });
}

test("a Codex row shows its cache writes", () => {
  const html = renderCodex({
    inputTokens: 5,
    cachedInputTokens: 4,
    cacheWriteTokens: 21_000,
    outputTokens: 3,
  });
  // Once in the table and once in the list for narrow widths.
  expect(html.match(/<span title="21,000">21K</g)).toHaveLength(2);
  expect(html).not.toContain(">unknown<");
});

test("a row without a cache-write count, such as an older Codex one, shows it as unknown", () => {
  const html = renderCodex({ inputTokens: 5, cachedInputTokens: 4, outputTokens: 3 });
  // Once in the table and once in the list for narrow widths.
  expect(html.match(/>unknown</g)).toHaveLength(2);
});

test("no Approved column without verify rows", () => {
  const html = render({
    calls: 1,
    callsWithTokens: 0,
    groups: [{ step: "implement", harness: "pi", calls: 1, callsWithTokens: 0, durationMs: 1 }],
  });
  expect(html).not.toContain("Approved");
});

test("says when nothing was recorded, and hides for older workers", () => {
  const html = render({ calls: 0, callsWithTokens: 0, groups: [] });
  expect(html).toContain("Nothing recorded.");
  expect(html).not.toContain("<table");
  expect(render(undefined)).toBe("");
});
