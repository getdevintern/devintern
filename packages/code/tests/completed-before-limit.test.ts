import { describe, expect, test } from "bun:test";
import {
  completedJsonBeforeLimit,
  completedSummaryBeforeLimit,
} from "../src/lib/agent/completed-before-limit";
import { parseClarityResponse } from "../src/lib/agent/clarity";
import { parseReviewFeedback } from "../src/lib/review/auto-review-loop";

const LIMIT = "You've hit your 5-hour limit · resets 1pm";
const START = "<!-- devintern:summary:start -->";
const END = "<!-- devintern:summary:end -->";
const SUMMARY = `${START}\n## Why\nFixed the bug.\n## Verification\nTests green.\n${END}`;

describe("completedSummaryBeforeLimit", () => {
  test("keeps the summary and its outcome marker, drops the message", () => {
    const marker = '<!-- devintern:outcome status=partial reason="docs left" -->';
    const output = completedSummaryBeforeLimit(`${SUMMARY}\n${marker}\n${LIMIT}\n`, "");
    expect(output).toContain(SUMMARY);
    expect(output).toContain(marker);
    expect(output).not.toContain("5-hour limit");
  });

  test("accepts a message printed on stderr", () => {
    expect(completedSummaryBeforeLimit(SUMMARY, LIMIT)).toBe(SUMMARY);
  });

  test.each([
    ["no summary", `All done.\n${LIMIT}`],
    ["an unclosed summary", `${START}\n## Why\nFixed\n${LIMIT}`],
    ["a later summary left open", `${SUMMARY}\n${START}\n## Why\n${LIMIT}`],
    ["an empty summary", `${START}\n${END}\n${LIMIT}`],
    ["markers inside a code fence", `\`\`\`\n${SUMMARY}\n\`\`\`\n${LIMIT}`],
    [
      "the echoed prompt template",
      `${START}\n## Why\nExplain the problem and the resulting behavior.\n${END}\n${LIMIT}`,
    ],
    ["work that continued after the summary", `${SUMMARY}\n${"editing\n".repeat(30)}${LIMIT}`],
    ["a limit phrase only inside the summary", `${START}\n## Why\n${LIMIT}\n${END}\n`],
  ])("rejects %s", (_name, stdout) => {
    expect(completedSummaryBeforeLimit(stdout, "")).toBeUndefined();
  });
});

describe("completedJsonBeforeLimit", () => {
  const verdict = completedJsonBeforeLimit((output) =>
    parseReviewFeedback(output, { enforceApproval: false }),
  );
  const json = JSON.stringify({ summary: "looks right", items: [], approved: true });

  test("accepts a verify verdict followed by the message", () => {
    expect(verdict(`${json}\n${LIMIT}\n`)).toBe(json);
    expect(verdict(`\`\`\`json\n${json}\n\`\`\`\n${LIMIT}`)).toBe(`\`\`\`json\n${json}\n\`\`\``);
  });

  test.each([
    ["no verdict", LIMIT],
    ["a truncated verdict", `{"summary":"looks right","items":[\n${LIMIT}`],
    ["a verdict followed by more work", `${json}\nLet me check one more file.\n${LIMIT}`],
    ["JSON of another shape", `{"ok":true}\n${LIMIT}`],
  ])("rejects %s", (_name, stdout) => {
    expect(verdict(stdout)).toBeUndefined();
  });

  test("accepts a finished feasibility assessment", () => {
    const assessment = JSON.stringify({
      isImplementable: true,
      clarityScore: 8,
      issues: [],
      recommendations: [],
      summary: "clear",
    });
    expect(completedJsonBeforeLimit(parseClarityResponse)(`${assessment}\n${LIMIT}`)).toBe(
      assessment,
    );
  });
});
