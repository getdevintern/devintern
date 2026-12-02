import { describe, expect, test } from "bun:test";

import { detectUsageLimit, resetHintToMs } from "../src/detect-usage-limit.js";

describe("resetHintToMs", () => {
  // Fixed "now": 2026-06-02 18:25 local time.
  const now = new Date(2026, 5, 2, 18, 25, 0, 0).getTime();

  test("parses relative hours and minutes", () => {
    expect(resetHintToMs("2h 15m", now)).toBe(now + (2 * 60 + 15) * 60_000);
  });

  test("parses 'in 30 minutes'", () => {
    expect(resetHintToMs("in 30 minutes", now)).toBe(now + 30 * 60_000);
  });

  test("parses seconds (provider retry-after)", () => {
    expect(resetHintToMs("30s", now)).toBe(now + 30_000);
  });

  test("parses a later-today clock time without a label in host local time", () => {
    // 7:20pm today is ~55m after 6:25pm.
    const expected = new Date(2026, 5, 2, 19, 20, 0, 0).getTime();
    expect(resetHintToMs("7:20pm", now)).toBe(expected);
  });

  test("rolls a past-today clock time without a label to tomorrow", () => {
    const expected = new Date(2026, 5, 3, 9, 0, 0, 0).getTime();
    expect(resetHintToMs("9am", now)).toBe(expected);
  });

  test("falls back to host local time for an unknown zone label", () => {
    const expected = new Date(2026, 5, 2, 19, 20, 0, 0).getTime();
    expect(resetHintToMs("7:20pm (Not/AZone)", now)).toBe(expected);
    expect(resetHintToMs("7:20pm (approx)", now)).toBe(expected);
  });

  test("rolls a labelled clock time already past today in that zone to tomorrow", () => {
    // 23:38 in Ho Chi Minh (UTC+7); "2am" is 02:00 the next local day.
    const incident = Date.parse("2026-11-27T16:38:50Z");
    expect(resetHintToMs("2am (Asia/Ho_Chi_Minh)", incident)).toBe(
      Date.parse("2026-11-27T19:00:00Z"),
    );
    expect(resetHintToMs("2am (Asia/Ho_Chi_Minh) · out of usage credits", incident)).toBe(
      Date.parse("2026-11-27T19:00:00Z"),
    );
  });

  test("reads a later-today labelled clock time in that zone", () => {
    const at = Date.parse("2026-11-27T13:39:00Z");
    expect(resetHintToMs("9pm (Asia/Ho_Chi_Minh)", at)).toBe(Date.parse("2026-11-27T14:00:00Z"));
  });

  test("uses the labelled zone rather than the host zone", () => {
    // Whatever the process TZ, the instants below are fixed by the label.
    const at = Date.parse("2026-11-27T20:00:00Z"); // 15:00 in New York (EST)
    expect(resetHintToMs("7:20pm (America/New_York)", at)).toBe(
      Date.parse("2026-11-28T00:20:00Z"),
    );
    expect(resetHintToMs("7:20pm (UTC)", at)).toBe(Date.parse("2026-11-28T19:20:00Z"));
    expect(resetHintToMs("9pm (Europe/London)", at)).toBe(Date.parse("2026-11-27T21:00:00Z"));
  });

  test("lands on the stated wall time across a DST change in the labelled zone", () => {
    // 2026-03-08 is the US spring-forward day; at 23:00 EST on the 7th,
    // "9am" is 09:00 EDT (UTC-4) on the 8th.
    const at = Date.parse("2026-03-08T04:00:00Z");
    expect(resetHintToMs("9am (America/New_York)", at)).toBe(Date.parse("2026-03-08T13:00:00Z"));
  });

  test("returns null for an unparseable or empty hint", () => {
    expect(resetHintToMs(undefined, now)).toBeNull();
    expect(resetHintToMs("soon", now)).toBeNull();
  });
});

describe("detectUsageLimit", () => {
  test("detects the Claude Code session-limit message and extracts reset hint", () => {
    const out = "You've hit your session limit · resets 7:20pm (Asia/Ho_Chi_Minh)\n";
    const result = detectUsageLimit(out, "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("7:20pm (Asia/Ho_Chi_Minh)");
    expect(result.matchedLine).toContain("session limit");
  });

  test("detects usage limit reached", () => {
    expect(detectUsageLimit("Claude usage limit reached", "").limited).toBe(true);
  });

  test("detects the fast-limit message with a relative reset hint", () => {
    const result = detectUsageLimit("You've hit your fast limit · resets in 2h 15m", "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("2h 15m");
  });

  test("detects monthly spend limit (no timer reset)", () => {
    const result = detectUsageLimit("You've hit your monthly spend limit.", "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBeUndefined();
  });

  test("detects bare 'usage limit reached'", () => {
    expect(detectUsageLimit("usage limit reached", "").limited).toBe(true);
  });

  test("matches curly-apostrophe variant", () => {
    expect(detectUsageLimit("You’ve hit your session limit", "").limited).toBe(true);
  });

  test("detects 'reached your usage limit' with 'try again' hint", () => {
    const result = detectUsageLimit("You have reached your usage limit. Try again at 9am.", "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("9am");
  });

  test("detects Codex's usage-limit upgrade message and extracts its reset", () => {
    const out =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 6:03 PM.";
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("6:03 PM");
  });

  test("detects Codex's ERROR:-prefixed usage-limit line from the CLI", () => {
    const out =
      "ERROR: You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:27 PM.";
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("4:27 PM");
    expect(result.matchedLine).toContain("You've hit your usage limit");
  });

  test("detects Codex named limits, workspace credits, and spend caps", () => {
    const messages = [
      "You've hit your usage limit for GPT-5. Switch to another model now, or try again at 8:10 PM.",
      "Your workspace is out of credits. Add credits to continue.",
      "Your workspace is out of credits. Ask your workspace owner to add credits.",
      "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
      "You hit your spend cap set in your workspace. Ask your workspace owner to increase the spend cap.",
      "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
      "Quota exceeded. Check your plan and billing details.",
      "To use Codex with your ChatGPT plan, upgrade to Plus at https://chatgpt.com/pricing.",
      "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
    ];

    for (const message of messages) {
      expect(detectUsageLimit("", message).limited).toBe(true);
    }
  });

  test("detects current Codex plan copy including try-again-later and admin upsell", () => {
    const messages = [
      "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again later.",
      "You've hit your usage limit. To get more access now, send a request to your admin or try again later.",
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
      "You've hit your usage limit. Try again later.",
      "You've hit your usage limit. To continue using Codex, start a free trial of today, or try again at 6:03 PM.",
      "ERROR: You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
    ];

    for (const message of messages) {
      expect(detectUsageLimit("", message).limited).toBe(true);
    }

    const withReset = detectUsageLimit(
      "",
      "You've hit your usage limit. To get more access now, send a request to your admin or try again at 4:27 PM.",
    );
    expect(withReset.limited).toBe(true);
    expect(withReset.resetsAt).toBe("4:27 PM");
  });

  test("detects current Claude Code credit and allocation exhaustion messages", () => {
    const messages = [
      "You're out of usage credits",
      "Your org is out of usage · add funds to continue",
      "Your org is out of usage · contact your admin",
      "Your seat type doesn't include usage credits",
      "Your usage allocation has been disabled by your admin",
      "Your group's usage limit is set to $0",
      "You're out of extra usage",
      "You've hit your Opus limit · resets in 3h 20m",
      "You've reached your Fable 5 limit · resets at 9pm",
    ];

    for (const message of messages) {
      expect(detectUsageLimit(message, "").limited).toBe(true);
    }
  });

  test("detects on stderr", () => {
    expect(detectUsageLimit("", "Error: 429 Too Many Requests").limited).toBe(true);
  });

  test("detects an API error prefix on stderr", () => {
    expect(detectUsageLimit("", "API Error: 429 Too Many Requests").limited).toBe(true);
  });

  test("detects Qwen's bracketed headless 429 wrapper", () => {
    expect(detectUsageLimit("", "[API Error: 429 status code (no body)]").limited).toBe(true);
  });

  test("detects Grok Build account and team rate-limit messages", () => {
    const messages = [
      "You’ve hit the rate limit for your plan. Upgrade your account or try again later.",
      "You’ve hit your team’s API rate limit. Ask a team admin to purchase more credits for higher limits, or try again later. See https://docs.x.ai/developers/rate-limits#rate-limit-tiers",
      "You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build",
      "resource-exhausted: Too many requests for team abc. See https://console.x.ai/team/default/rate-limits.",
    ];

    for (const message of messages) {
      expect(detectUsageLimit("", message).limited).toBe(true);
    }
  });

  test("detects Grok Build's pretty-printed 402 usage-balance JSON", () => {
    const out = [
      "Internal error: {",
      '  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",',
      '  "http_status": 402',
      "}",
    ].join("\n");
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.matchedLine).toContain("usage balance exhausted");
  });

  test("detects Grok Build's Error-prefixed 402 reprint and compact JSON", () => {
    const reprint = [
      "Error: Internal error: {",
      '  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",',
      '  "http_status": 402',
      "}",
    ].join("\n");
    const compact =
      'Internal error: {"message":"API error (status 402 Payment Required): Grok Build usage balance exhausted","http_status":402}';

    expect(detectUsageLimit("", reprint).limited).toBe(true);
    expect(detectUsageLimit(compact, "").limited).toBe(true);
  });

  test("ignores Grok 402 phrases in source and prose", () => {
    const transcript = [
      'const message = "API error (status 402 Payment Required): Grok Build usage balance exhausted";',
      '"Grok Build usage balance exhausted"',
      "The docs mention Grok Build usage balance exhausted as a billing state.",
    ].join("\n");

    expect(detectUsageLimit("", transcript).limited).toBe(false);
    expect(detectUsageLimit(transcript, "").limited).toBe(false);
  });

  test("ignores numbered source listings with quoted Grok payment errors", () => {
    const transcript = [
      '    75\t  // JSON Internal error (`"message": "API error (status 402 Payment Required): ..."`).',
      '    76\t  /(?:^|:\\s*")api error \\(status 402 payment required\\)/i,',
      '    77\t  // JSON Internal error (`"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted"`).',
    ].join("\n");

    expect(detectUsageLimit("", transcript).limited).toBe(false);
    expect(detectUsageLimit(transcript, "").limited).toBe(false);
  });

  test("ignores a quoted payment error without a balance-exhaustion diagnostic", () => {
    const prose = 'Example: "API error (status 402 Payment Required): ..."';
    expect(detectUsageLimit("", prose).limited).toBe(false);
  });

  test("detects Goose credits exhaustion despite its successful exit", () => {
    const out = "Error: Credits exhausted: Insufficient credits to complete this request";
    expect(detectUsageLimit("", out).limited).toBe(true);
  });

  test("detects an HTTP 429 diagnostic on stdout", () => {
    expect(detectUsageLimit("HTTP 429: Too Many Requests", "").limited).toBe(true);
  });

  test("ignores HTTP-like text in source code and does not borrow its retry hint", () => {
    const source = [
      'const isQuickTunnelRateLimited = stderrOutput.includes("429 Too Many Requests");',
      '"Cloudflare Quick Tunnel creation was rate limited. Try again in a few minutes, or use a named tunnel if you need more reliable access."',
    ].join("\n");
    const result = detectUsageLimit(source, "");
    expect(result.limited).toBe(false);
    expect(result.resetsAt).toBeUndefined();
  });

  test("ignores provider-like prose quoted from a Markdown file", () => {
    const source =
      "> 3. What should a limited request receive? 429 with Retry-After is standard, " +
      "but the mobile client does not handle 429 and will surface a generic error.";

    expect(detectUsageLimit(source, "").limited).toBe(false);
    expect(detectUsageLimit("", source).limited).toBe(false);
  });

  test("ignores provider-like content in file-location search output", () => {
    const source = "docs/troubleshooting.md:43:Claude usage limit reached; retry later.";

    expect(detectUsageLimit(source, "").limited).toBe(false);
    expect(detectUsageLimit("", source).limited).toBe(false);
  });

  test("ignores usage-limit phrases in source emitted by Codex tools", () => {
    const source = [
      '    super(`Agent usage limit reached${resetHint ? ` (resets ${resetHint})` : ""}`);',
      'throw new Error("Claude usage limit reached");',
      '"usage limit reached"',
      "The previous run reported Claude usage limit reached but recovered.",
      "Agent usage limit reached. Stopping; will retry on the next scheduled run.",
    ].join("\n");

    expect(detectUsageLimit(source, "").limited).toBe(false);
    // Codex writes its formatted tool transcript to stderr.
    expect(detectUsageLimit("", source).limited).toBe(false);
  });

  test("ignores Codex and Claude exhaustion phrases embedded in transcript prose", () => {
    const transcript = [
      "The fixture says Your workspace is out of credits. Add credits to continue.",
      "Expected: You're out of usage credits; received: socket closed.",
      'const message = "Your org is out of usage · contact your admin";',
    ].join("\n");

    expect(detectUsageLimit("", transcript).limited).toBe(false);
  });

  test("ignores compact diff additions without whitespace after the marker", () => {
    const diff = '+throw new Error("Claude usage limit reached");';

    expect(detectUsageLimit("", diff).limited).toBe(false);
  });

  test("ignores provider-like prose on stderr", () => {
    const source = "The test expects Too Many Requests but received a socket error.";

    expect(detectUsageLimit("", source).limited).toBe(false);
  });

  test("ignores app-log lines that merely say 'retrying' with a rate-limit phrase", () => {
    // devintern's own relay logs surface while the agent runs the test suite;
    // "retrying" alone must not make them look like a provider diagnostic.
    const transcript = [
      "⚠️  [relay] transient failure for github:retry-review (will retry): GitHub API error (403): API rate limit exceeded",
      "⚠️  [relay] poll failed (retrying in 5s): GitHub API error (403): API rate limit exceeded",
    ].join("\n");

    expect(detectUsageLimit("", transcript).limited).toBe(false);
    expect(detectUsageLimit(transcript, "").limited).toBe(false);
  });

  test("ignores TUI limit phrases embedded in source and prose", () => {
    const transcript = [
      'const message = "[API Error: 429 status code (no body)]";',
      "The fixture expects Credits exhausted: Insufficient credits to complete this request.",
      "A document quotes the Grok rate limit for your plan.",
    ].join("\n");

    expect(detectUsageLimit("", transcript).limited).toBe(false);
  });

  test("ignores a test count containing 429", () => {
    expect(detectUsageLimit("Ran 429 tests across 47 files.", "").limited).toBe(false);
  });

  test("ignores a numbered listing whose line number is 429", () => {
    // `cat -n` / numbered code blocks produce a line that trims to `429`.
    const listing = ["   427\t[Install]", "   428\t", "   429\t", "   430\tEnable and start:"].join(
      "\n",
    );

    expect(detectUsageLimit(listing, "").limited).toBe(false);
    expect(detectUsageLimit("", listing).limited).toBe(false);
  });

  test("ignores prose that starts with an HTTP 429 status", () => {
    // Observed in this package's own readme, streamed to stderr while an
    // agent was editing harness docs: the line starts like an HTTP status but
    // is explanatory prose, not a provider diagnostic.
    const prose = "  HTTP 429 — accepted only on lines that look like real diagnostics, never raw";

    expect(detectUsageLimit(prose, "").limited).toBe(false);
    expect(detectUsageLimit("", prose).limited).toBe(false);
  });

  test("detects rate limit error phrasing", () => {
    expect(detectUsageLimit("rate limit exceeded", "").limited).toBe(true);
  });

  test("returns limited without reset hint when none present", () => {
    const result = detectUsageLimit("You've hit your session limit", "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBeUndefined();
  });

  test("does not match normal output", () => {
    const result = detectUsageLimit("Done! All review comments addressed.", "");
    expect(result.limited).toBe(false);
    expect(result.resetsAt).toBeUndefined();
  });

  test("does not match benign mention of limits in code", () => {
    expect(detectUsageLimit("Added a maxRequests limit to the config.", "").limited).toBe(false);
  });

  // opencode / Vercel AI SDK provider errors
  test("detects opencode AI_RetryError with Too Many Requests", () => {
    const out = "AI_RetryError: Failed after 4 attempts. Last error: Too Many Requests";
    expect(detectUsageLimit(out, "").limited).toBe(true);
  });

  test("detects OpenCode Go's five-hour usage limit and reset hint", () => {
    const out = "AI_APICallError: 5-hour usage limit reached. Resets in 4hr 9min.";
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("4hr 9min");
  });

  test("detects OpenCode GoUsageLimitError and FreeUsageLimitError retry copy", () => {
    const goLimit =
      "5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue using this model now, enable usage from your available balance - https://opencode.ai/workspace/wrk_01K6XGM22R6FM8JVABE9XDQXGH/go";
    const goLimitResult = detectUsageLimit("", goLimit);
    expect(goLimitResult.limited).toBe(true);
    expect(goLimitResult.resetsAt).toBe("5 hours 23 minutes");

    const unnamed = detectUsageLimit(
      "",
      "Usage limit reached. It will reset in 15 minutes. To continue using this model now, enable usage from your available balance",
    );
    expect(unnamed.limited).toBe(true);
    expect(unnamed.resetsAt).toBe("15 minutes");

    expect(
      detectUsageLimit(
        "",
        "Weekly usage limit reached. It will reset in 2 days. To continue using this model now, enable usage from your available balance",
      ).limited,
    ).toBe(true);
    expect(detectUsageLimit("", "Free usage exceeded, subscribe to Go").limited).toBe(true);
    expect(detectUsageLimit("", "Free usage exceeded").limited).toBe(true);
    expect(
      detectUsageLimit("", "Subscription quota exceeded. You can continue using free models.")
        .limited,
    ).toBe(true);
  });

  test("detects OpenCode's short Go usage limit in stderr and structured logs", () => {
    expect(detectUsageLimit("", "Error: Go usage limit exceeded\n").limited).toBe(true);
    expect(detectUsageLimit("", "Error: OpenCode Go usage limit reached\n").limited).toBe(true);
    const log =
      'timestamp=2026-11-09T23:00:05.176Z level=ERROR run=abc message="Failed to drain Session" cause="AI.Error: Go usage limit exceeded\\n    at SessionStep.attempt"';
    expect(detectUsageLimit("", log).limited).toBe(true);
    const currentLog =
      'timestamp=2026-11-11T02:25:06.773Z level=ERROR run=abc message="Failed to drain Session" cause="AI.Error: OpenCode Go usage limit reached\\n    at SessionStep.attempt"';
    expect(detectUsageLimit("", currentLog).limited).toBe(true);
    expect(detectUsageLimit("", 'throw new Error("Go usage limit exceeded");').limited).toBe(false);
  });

  test("reports the quota period a limit names, with or without a reset time", () => {
    expect(detectUsageLimit("", "Error: OpenCode Go usage limit reached (monthly)\n").period).toBe(
      "monthly",
    );
    const weekly = detectUsageLimit("", "Weekly usage limit reached. It will reset in 3 days.");
    expect(weekly.period).toBe("weekly");
    expect(weekly.resetsAt).toBe("3 days");
    expect(detectUsageLimit("", "Claude usage limit reached").period).toBeUndefined();
  });

  test("detects OpenCode's Go usage limit with a window and Extra Usage upsell", () => {
    const upsell =
      "To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/wrk_x/go.";
    const stderr = `Error: OpenCode Go usage limit reached (monthly, resets in 6d 23h). ${upsell}\n`;
    const result = detectUsageLimit("", stderr);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("6d 23h");
    expect(resetHintToMs(result.resetsAt, 0)).toBe((6 * 24 + 23) * 3_600_000);

    // The structured "Failed to drain Session" cause carries the same text.
    const log = `timestamp=2026-11-13T05:06:00.487Z level=ERROR run=a0c283f5 message="Failed to drain Session" cause="AI.Error: OpenCode Go usage limit reached (monthly, resets in 7d). ${upsell}\\n    at MQ (/$bunfs/root/chunk.js:3:3547)"`;
    const structured = detectUsageLimit("", log);
    expect(structured.limited).toBe(true);
    expect(resetHintToMs(structured.resetsAt, 0)).toBe(7 * 86_400_000);

    // Source that merely quotes the message is still not a live diagnostic.
    expect(
      detectUsageLimit("", 'throw new Error("OpenCode Go usage limit reached (monthly)");').limited,
    ).toBe(false);
  });

  test("extracts a usage limit from OpenCode's printed structured log", () => {
    const out =
      'timestamp=2026-08-26T14:10:30.957Z level=ERROR run=be653f66 message="stream error" providerID=opencode-go modelID=glm-5.3 error.error="AI_APICallError: 5-hour usage limit reached. Resets in 4hr 9min."';
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("4hr 9min");
    expect(result.matchedLine).toBe(out);
  });

  test("extracts a usage limit from OpenCode v2's message field", () => {
    const out =
      'timestamp=2026-08-26T14:10:30.957Z level=ERROR run=abc123 message="5-hour usage limit reached. Resets in 4hr 9min."';
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("4hr 9min");
  });

  test("ignores a structured log line quoted inside source the agent printed", () => {
    // Regression: a worker run was killed with a fake 4-hour usage window after
    // the agent ran `sed` over this repository's own usage-limit fixture. The
    // quoted string embeds a log line that used to be parsed as a live one.
    const quotedFixture =
      '  \'timestamp=2026-08-26T14:10:30.957Z level=ERROR message="stream error" ' +
      'error.error="AI_APICallError: 5-hour usage limit reached. Resets in 4hr 9min."\';';
    expect(detectUsageLimit(quotedFixture, "").limited).toBe(false);
    expect(detectUsageLimit("", quotedFixture).limited).toBe(false);
  });

  test("ignores a structured log line embedded in printed source", () => {
    const sourceLine =
      "const OPENCODE_LIMIT_LOG = 'timestamp=2026-08-26T14:10:30.957Z level=ERROR " +
      'message="stream error" error.error="AI_APICallError: 5-hour usage limit reached. ' +
      "Resets in 4hr 9min.\"';";
    expect(detectUsageLimit(sourceLine, "").limited).toBe(false);
  });

  test("still detects a structured log line that follows other logfmt fields", () => {
    // Only the leading fields are anchored; a real logger line whose `level=`
    // is preceded by another field must keep working.
    const out =
      'level=ERROR run=be653f66 message="stream error" error.error="AI_APICallError: 5-hour usage limit reached. Resets in 4hr 9min."';
    const result = detectUsageLimit(out, "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("4hr 9min");
  });

  test("extracts a usage limit from OpenCode v2's --format json error envelope", () => {
    const out = JSON.stringify({
      type: "error",
      timestamp: 1_787_000_000_000,
      sessionID: "ses_abc",
      error: {
        type: "unknown",
        message: "Usage limit reached. It will reset in 15 minutes.",
      },
    });
    const result = detectUsageLimit(out, "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("15 minutes");
  });

  test("ignores a non-error JSON object the agent printed", () => {
    const out = JSON.stringify({ type: "tool", message: "usage limit reached" });
    expect(detectUsageLimit(out, "").limited).toBe(false);
  });

  test("ignores a JSON verdict that quotes limit vocabulary outside an error", () => {
    // A verify run's approved verdict quoted `rate_limit:*` from the code it
    // reviewed; the detector killed it and paused Claude Code for an hour.
    const verdict = JSON.stringify({
      summary:
        "get_usage_status (persisted rate_limit:* windows plus readDailyCapStatus) reports quota and insufficient balance states.",
      issues: [{ priority: "low", issue: "payment required path untested" }],
      approved: true,
    });
    expect(detectUsageLimit(verdict, "").limited).toBe(false);
    expect(detectUsageLimit("", verdict).limited).toBe(false);
    expect(detectUsageLimit(JSON.stringify(["rate_limit", "quota"]), "").limited).toBe(false);
  });

  test("ignores truncated non-error JSON mentioning rate_limit", () => {
    const truncated = '{"summary":"see rate_limit windows", "approved": tru}';
    expect(detectUsageLimit(truncated, "").limited).toBe(false);
  });

  test("detects Anthropic's nested rate_limit_error envelope", () => {
    const out = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Number of requests has exceeded your limit" },
    });
    expect(detectUsageLimit(out, "").limited).toBe(true);
  });

  test("detects provider 'Rate limit reached' JSON error", () => {
    const out =
      'Too Many Requests: {"error":{"code":"1302","message":"Rate limit reached for req"}}';
    expect(detectUsageLimit(out, "").limited).toBe(true);
  });

  test("detects rate_limit_error (Anthropic error type)", () => {
    expect(detectUsageLimit('{"type":"rate_limit_error"}', "").limited).toBe(true);
  });

  test("detects quota exceeded", () => {
    expect(detectUsageLimit("Error: quota exceeded for this API key", "").limited).toBe(true);
  });

  test("detects Antigravity individual quota and its adjacent reset line", () => {
    const out = [
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.",
      "Resets in 143h57m55s.",
    ].join("\n");
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("143h57m55s");
  });

  test("detects Antigravity RESOURCE_EXHAUSTED quota diagnostics", () => {
    const out =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Contact your administrator to enable overages. Resets in 167h39m40s.";
    const result = detectUsageLimit("", out);
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("167h39m40s");
  });

  test("detects Kilo gateway insufficient-balance diagnostics", () => {
    const messages = [
      "Error: Insufficient balance. Please add credits to continue.",
      '{"error":{"message":"Insufficient balance. Please add credits to continue.","code":402}}',
    ];

    for (const message of messages) {
      expect(detectUsageLimit("", message).limited).toBe(true);
    }
  });

  test("does not borrow a non-adjacent reset from transcript content", () => {
    const out = [
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.",
      "The task inspected retry scheduling behavior.",
      "Resets in 143h57m55s.",
    ].join("\n");
    const result = detectUsageLimit(out, "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBeUndefined();
  });

  test("ignores balance language embedded in source and prose", () => {
    const out = [
      'const error = "Insufficient balance. Please add credits to continue.";',
      "The docs explain that insufficient balance may require adding credits.",
    ].join("\n");
    expect(detectUsageLimit("", out).limited).toBe(false);
  });

  test("extracts a retry-after hint", () => {
    const result = detectUsageLimit("Too Many Requests. Retry after 30s", "");
    expect(result.limited).toBe(true);
    expect(result.resetsAt).toBe("30s");
  });
});
