import { detectUsageLimit } from "@devintern/agent-harness";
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
    "AI_RetryError: Failed after 4 attempts. Last error: Too Many Requests",
    "Error: rate limit exceeded, retry after 30s",
    '{"type":"error","error":{"type":"rate_limit_error","message":"Request failed"}}',
  ])("accepts the provider message %s", (message) => {
    expect(completedSummaryBeforeLimit(`${SUMMARY}\n${message}`, "")).toBeDefined();
  });

  test("rejects a summary followed by tool activity on stderr", () => {
    const activity = "\u001b[0m| Edit src/index.ts\n".repeat(6);
    expect(
      completedSummaryBeforeLimit(SUMMARY, `${activity}${LIMIT}`, () => `${activity}${LIMIT}`),
    ).toBeUndefined();
  });

  test("ignores stderr printed before the summary", () => {
    const stderr = `${"| Edit src/index.ts\n".repeat(30)}${LIMIT}`;
    expect(completedSummaryBeforeLimit(SUMMARY, stderr, () => LIMIT)).toBe(SUMMARY);
  });

  test("keeps a closed suggestions block and a reset line after the summary", () => {
    const suggestions =
      "<!-- devintern:suggestions:start -->\n[]\n<!-- devintern:suggestions:end -->";
    const output = completedSummaryBeforeLimit(
      `${SUMMARY}\n${suggestions}\nClaude usage limit reached\nresets 1pm`,
      "",
    );
    expect(output).toContain(suggestions);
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
    [
      "one line of continued work",
      `${SUMMARY}\nWait, the auth test is failing. Let me fix that before I finish.\n${LIMIT}`,
    ],
    [
      "an unclosed suggestions block",
      `${SUMMARY}\n<!-- devintern:suggestions:start -->\nWait, let me fix a test.\n${LIMIT}`,
    ],
    [
      "prose about a failed request",
      `${SUMMARY}\nWait, the e2e request failed with too many requests.\n${LIMIT}`,
    ],
    [
      "prose that starts like an error",
      `${SUMMARY}\nError: rate limit exceeded in the retry test, so I need to fix it.`,
    ],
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
    expect(verdict(`${json}\n${LIMIT}\n`, "")).toBe(json);
    expect(verdict(`\`\`\`json\n${json}\n\`\`\`\n${LIMIT}`, "")).toBe(
      `\`\`\`json\n${json}\n\`\`\``,
    );
  });

  test("accepts a message printed on stderr", () => {
    expect(verdict(json, LIMIT)).toBe(json);
  });

  test("rejects a verdict followed by tool activity on stderr", () => {
    expect(verdict(json, LIMIT, () => `${"| Read file.ts\n".repeat(6)}${LIMIT}`)).toBeUndefined();
  });

  describe.each(["\n", "\r\n"])("with a JSON limit envelope (%j line endings)", (eol) => {
    const envelope =
      '{"type":"error","error":{"type":"rate_limit_error","message":"Claude usage limit reached"}}';
    const answer = `\`\`\`json${eol}${json}${eol}\`\`\``;
    const stdout = `Reviewing.${eol}${answer}${eol}${envelope}${eol}`;
    const answerEnd = stdout.indexOf(envelope) - eol.length;
    const activity = "| Read file.ts\n".repeat(8);

    test("rejects a verdict followed by tool activity on stderr", () => {
      const offsets: number[] = [];
      const output = verdict(stdout, "", (offset) => {
        offsets.push(offset);
        return offset <= answerEnd ? activity : "";
      });
      expect(offsets).toEqual([answerEnd]);
      expect(output).toBeUndefined();
    });

    test("accepts the verdict when nothing followed it", () => {
      expect(verdict(stdout, "", () => "")).toBeDefined();
    });
  });

  describe("a limit phrase inside the answer", () => {
    // One item per line; the phrase makes the detector match that line.
    const phrase = "Request failed: too many requests is swallowed";
    const items = [
      `{"priority":"low","category":"bug","issue":"rename the helper","suggestion":"fix it"}`,
      `{"priority":"high","category":"bug","issue":"${phrase}","suggestion":"fix it"}`,
      `{"priority":"medium","category":"bug","issue":"add a test","suggestion":"fix it"}`,
    ];
    const multiline = [
      "{",
      `  "summary": "three findings",`,
      `  "approved": false,`,
      `  "items": [`,
      ...items.map((item, i) => `    ${item}${i < items.length - 1 ? "," : ""}`),
      "  ]",
      "}",
    ].join("\n");
    const fenced = `\`\`\`json\n${multiline}\n\`\`\``;

    test("the fixture line is one the detector matches", () => {
      expect(detectUsageLimit(`    ${items[1]},`, "").limited).toBe(true);
    });

    test.each([
      ["bare", multiline],
      ["fenced", fenced],
    ])("keeps every item of a %s verdict before a trailing message", (_name, answer) => {
      const output = verdict(`${answer}\n${LIMIT}\n`, "");
      expect(output).toBe(answer);
      expect(parseReviewFeedback(output!, { enforceApproval: false }).items).toEqual(
        items.map((item) => JSON.parse(item)),
      );
    });

    test("keeps every item when the message is on stderr", () => {
      expect(verdict(multiline, LIMIT)).toBe(multiline);
    });

    test.each([
      ["bare", multiline],
      ["fenced", fenced],
      ["single-line", JSON.stringify(JSON.parse(multiline))],
    ])("does not take this path for a %s verdict without a real message", (_name, answer) => {
      expect(verdict(answer, "")).toBeUndefined();
    });

    test("does not fall back to a draft when the final answer is cut off", () => {
      const cut = `{"approved":false,"items":[{"issue":"${phrase}"`;
      expect(verdict(`${json}\n${cut}\n${LIMIT}`, "")).toBeUndefined();
    });

    test("does not accept the last item of a cut-off verdict as the answer", () => {
      const cut = multiline.split("\n").slice(0, 7).join("\n");
      expect(verdict(`\`\`\`json\n${json}\n\`\`\`\n${cut}\n${LIMIT}`, "")).toBeUndefined();
    });
  });

  test.each([
    ["no verdict", LIMIT],
    ["a truncated verdict", `{"summary":"looks right","items":[\n${LIMIT}`],
    ["a verdict followed by more work", `${json}\nLet me check one more file.\n${LIMIT}`],
    ["JSON of another shape", `{"ok":true}\n${LIMIT}`],
    [
      "a verdict followed by prose about a failed request",
      `${json}\nWait, the e2e request failed with too many requests.\n${LIMIT}`,
    ],
  ])("rejects %s", (_name, stdout) => {
    expect(verdict(stdout, "")).toBeUndefined();
  });

  test("accepts a finished feasibility assessment", () => {
    const assessment = JSON.stringify({
      isImplementable: true,
      clarityScore: 8,
      issues: [],
      recommendations: [],
      summary: "clear",
    });
    expect(completedJsonBeforeLimit(parseClarityResponse)(`${assessment}\n${LIMIT}`, "")).toBe(
      assessment,
    );
  });
});
