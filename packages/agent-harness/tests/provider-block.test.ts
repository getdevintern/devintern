import { describe, expect, test } from "bun:test";

import { classifyClaudeProviderBlock } from "../src/provider-block.js";
import { claudeTaskEvents } from "../src/task-events/claude-code.js";
import type { HarnessLimitExit } from "../src/limit-types.js";

const BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this " +
  "request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting " +
  "network · signing in again won't change this · check your VPN or network and retry · " +
  "supported regions: https://anthropic.com/supported-countries";

/** Run stream-json lines through the real decoder, as a task run does. */
function exitFrom(lines: object[], exitCode = 1): HarnessLimitExit {
  if (claudeTaskEvents.source !== "stdout") throw new Error("expected stdout events");
  let stdout = "";
  const decoder = claudeTaskEvents.createDecoder(
    { stdout: (text) => (stdout += text), stderr: () => {} },
    { args: [], cwd: ".", env: {}, now: () => 0 },
  );
  for (const line of lines) decoder.event({ session_id: "s", ...line });
  return {
    exitCode,
    stdout,
    stderr: "",
    events: { events: decoder.limitEvents(), rawStdout: "", rawStderr: "" },
  };
}

const failed = (result: string, status?: number) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  result,
  ...(status === undefined ? {} : { api_error_status: status }),
});

const assistant = (text: string) => ({
  type: "assistant",
  message: { model: "claude", content: [{ type: "text", text }] },
});

describe("classifyClaudeProviderBlock", () => {
  test("recognizes the error that ended the run", () => {
    expect(classifyClaudeProviderBlock(exitFrom([failed(BLOCKED, 403)]))).toBe(BLOCKED);
    expect(classifyClaudeProviderBlock(exitFrom([failed(BLOCKED)]))).toBe(BLOCKED);
  });

  test("recognizes it as the last line of a plain-text run", () => {
    expect(
      classifyClaudeProviderBlock({ exitCode: 1, stdout: `${BLOCKED}\n`, stderr: "" }),
    ).toBe(BLOCKED);
  });

  test.each<[string, HarnessLimitExit]>([
    ["the agent quoting it before another failure", exitFrom([assistant(BLOCKED), failed("boom")])],
    ["a successful answer that is the message", exitFrom([assistant(BLOCKED)], 0)],
    ["a failed result that quotes it", exitFrom([failed(`The test prints: ${BLOCKED}`)])],
    [
      "a turn that succeeded before the process failed",
      exitFrom([{ type: "result", subtype: "success", result: BLOCKED }]),
    ],
    ["a generic 403", exitFrom([failed("API Error: 403 Forbidden", 403)])],
    [
      "quoted plain text",
      { exitCode: 1, stdout: `${BLOCKED}\nThen the tests failed.\n`, stderr: "" },
    ],
    ["a tool's 403", { exitCode: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)\n" }],
  ])("ignores %s", (_name, exit) => {
    expect(classifyClaudeProviderBlock(exit)).toBeUndefined();
  });
});
