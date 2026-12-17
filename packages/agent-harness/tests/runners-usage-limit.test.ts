import { describe, expect, test } from "bun:test";

import { UsageLimitError } from "../src/detect-usage-limit.js";
import { OpencodeHarness } from "../src/harnesses/opencode.js";
import { listHarnesses } from "../src/registry.js";
import { runAgentBun } from "../src/runners/bun.js";
import { runAgentNode } from "../src/runners/node.js";
import type { AgentHarness } from "../src/types.js";
import {
  classifyUsageLimitAtExit,
  createUsageLimitIdleWatch,
  USAGE_LIMIT_IDLE_MS,
} from "../src/usage-limit-at-exit.js";
import type { UsageLimitTimers } from "../src/usage-limit-at-exit.js";

const LIMIT = "Claude usage limit reached";
const OPENCODE_LIMIT_LOG =
  'timestamp=2026-08-26T14:10:30.957Z level=ERROR message="stream error" error.error="AI_APICallError: 5-hour usage limit reached. Resets in 4hr 9min."';

/** More work than the classifier looks back over. */
const LATER_WORK = Array.from({ length: 12 }, (_, i) => `checked file ${i}`);

function shellHarness(script: string): AgentHarness {
  return {
    name: "test-limit",
    displayName: "Limit test",
    defaultPath: "/bin/sh",
    buildArgs: () => ["-c", script],
  };
}

const runners = {
  node: (harness: AgentHarness) =>
    runAgentNode(harness, "/bin/sh", "ignored", { silent: true, timeoutMinutes: 1 }),
  bun: (harness: AgentHarness) => runAgentBun(harness, "/bin/sh", "ignored", { silent: true }),
};

function printing(stream: 1 | 2, lines: readonly string[]): string {
  return `cat >&${stream} <<'AGENT_OUTPUT'\n${lines.join("\n")}\nAGENT_OUTPUT`;
}

describe.each(["node", "bun"] as const)("%s runner usage-limit classification", (runner) => {
  test.each([1, 2] as const)(
    "a quoted message on fd %i does not stop an agent that keeps working",
    async (stream) => {
      const script = [
        printing(stream, [LIMIT]),
        "sleep 0.3",
        printing(stream, LATER_WORK),
        "echo finished",
      ].join("\n");
      const result = await runners[runner](shellHarness(script));
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("finished");
    },
  );

  test("a verdict quoting a message is returned on a clean exit", async () => {
    const verdict = ["{", '  "approved": true,', '  "summary": "fixtures print', LIMIT, '"', "}"];
    const script = printing(1, [
      "```json",
      JSON.stringify({ approved: true, summary: "ok" }),
      "```",
    ]);
    expect((await runners[runner](shellHarness(script))).exitCode).toBe(0);
    const summary = [
      "<!-- devintern:summary:start -->",
      "The test prints:",
      LIMIT,
      "<!-- devintern:summary:end -->",
    ];
    const result = await runners[runner](shellHarness(printing(1, summary)));
    expect(result.stdout).toContain(LIMIT);
    // The same text without a result, or with a failed exit, is a limit.
    await expect(runners[runner](shellHarness(printing(1, verdict)))).rejects.toBeInstanceOf(
      UsageLimitError,
    );
    await expect(
      runners[runner](shellHarness(`${printing(1, summary)}\nexit 1`)),
    ).rejects.toBeInstanceOf(UsageLimitError);
  });

  test.each([0, 1])("a limit message as the last output is detected (exit %i)", async (code) => {
    const script = [printing(2, [...LATER_WORK, LIMIT]), `exit ${code}`].join("\n");
    await expect(runners[runner](shellHarness(script))).rejects.toBeInstanceOf(UsageLimitError);
  });

  test("a failure long after a quoted message is not a limit", async () => {
    const script = [printing(2, [LIMIT, ...LATER_WORK]), "exit 1"].join("\n");
    expect((await runners[runner](shellHarness(script))).exitCode).toBe(1);
  });
});

describe("classifyUsageLimitAtExit", () => {
  const messages = [
    "You've hit your session limit · resets 7:20pm (Asia/Ho_Chi_Minh)",
    "You've hit your monthly spend limit.",
    "You're out of usage credits",
    "ERROR: You've hit your usage limit. Try again later.",
    "Your workspace is out of credits. Add credits to continue.",
    "Error: OpenCode Go usage limit reached (monthly, resets in 6d 23h).",
    "Free usage exceeded, subscribe to Go",
    "You’ve hit the rate limit for your plan. Upgrade your account or try again later.",
    "Error: Credits exhausted: Insufficient credits to complete this request",
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.\nResets in 143h57m55s.",
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Contact your administrator to enable overages.",
    "Error: Insufficient balance. Please add credits to continue.",
    "AI_RetryError: Failed after 4 attempts. Last error: Too Many Requests",
    "[API Error: 429 status code (no body)]",
    OPENCODE_LIMIT_LOG,
    '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    'Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}',
  ];

  describe.each(messages)("%s", (message) => {
    const transcript = LATER_WORK.join("\n");

    test("is a limit as the last output of a failed run, on either stream", () => {
      const output = `${transcript}\n${message}\n`;
      expect(classifyUsageLimitAtExit({ exitCode: 1, stdout: output, stderr: "" }).limited).toBe(
        true,
      );
      expect(classifyUsageLimitAtExit({ exitCode: 1, stdout: "", stderr: output }).limited).toBe(
        true,
      );
      expect(classifyUsageLimitAtExit({ exitCode: null, stdout: "", stderr: output }).limited).toBe(
        true,
      );
    });

    test("is a limit on a zero exit without a complete result", () => {
      expect(classifyUsageLimitAtExit({ exitCode: 0, stdout: "", stderr: message }).limited).toBe(
        true,
      );
    });

    test("is not a limit earlier in the transcript", () => {
      expect(
        classifyUsageLimitAtExit({ exitCode: 1, stdout: "", stderr: `${message}\n${transcript}` })
          .limited,
      ).toBe(false);
    });
  });

  test("a zero exit with a complete result is not limited", () => {
    expect(
      classifyUsageLimitAtExit({
        exitCode: 0,
        stdout: '{ "approved": true, "summary": "ok" }',
        stderr: LIMIT,
      }).limited,
    ).toBe(false);
  });

  test("a provider error object is not a complete result", () => {
    const error = JSON.stringify({ error: { message: "Insufficient balance. Add credits." } });
    expect(classifyUsageLimitAtExit({ exitCode: 0, stdout: error, stderr: "" }).limited).toBe(true);
  });
});

describe("usage-limit idle watch", () => {
  function fakeTimers() {
    let now = 0;
    let next = 1;
    const pending = new Map<number, { at: number; callback: () => void }>();
    const timers: UsageLimitTimers = {
      set(callback, ms) {
        const id = next++;
        pending.set(id, { at: now + ms, callback });
        return id;
      },
      clear(handle) {
        pending.delete(handle as number);
      },
    };
    const advance = (ms: number): void => {
      now += ms;
      for (const [id, timer] of pending) {
        if (timer.at > now) continue;
        pending.delete(id);
        timer.callback();
      }
    };
    return { timers, advance };
  }

  function watch(harness: Pick<AgentHarness, "hangsAfterUsageLimit">) {
    const clock = fakeTimers();
    let stops = 0;
    const idle = createUsageLimitIdleWatch(harness, () => stops++, clock.timers);
    return { idle, advance: clock.advance, stops: () => stops };
  }

  const opencode = new OpencodeHarness();

  test("fires after 60 s of silence following the limit message", () => {
    const { idle, advance, stops } = watch(opencode);
    idle.onOutput("stderr", `${OPENCODE_LIMIT_LOG}\n`);
    advance(USAGE_LIMIT_IDLE_MS - 1);
    expect(stops()).toBe(0);
    advance(1);
    expect(stops()).toBe(1);
  });

  test("does not fire while output continues", () => {
    const { idle, advance, stops } = watch(opencode);
    let stderr = `${OPENCODE_LIMIT_LOG}\n`;
    idle.onOutput("stderr", stderr);
    advance(USAGE_LIMIT_IDLE_MS - 1);
    stderr += "retrying\nread src/a.ts\nread src/b.ts\nread src/c.ts\n";
    idle.onOutput("stderr", stderr);
    advance(USAGE_LIMIT_IDLE_MS * 5);
    expect(stops()).toBe(0);
  });

  test("output on the other stream also disarms it", () => {
    const { idle, advance, stops } = watch(opencode);
    idle.onOutput("stderr", `${OPENCODE_LIMIT_LOG}\n`);
    idle.onOutput("stdout", "Continuing with the next file.\n");
    advance(USAGE_LIMIT_IDLE_MS * 5);
    expect(stops()).toBe(0);
  });

  test("does nothing once disposed", () => {
    const { idle, advance, stops } = watch(opencode);
    idle.onOutput("stderr", OPENCODE_LIMIT_LOG);
    idle.dispose();
    advance(USAGE_LIMIT_IDLE_MS);
    expect(stops()).toBe(0);
  });

  test("does not watch harnesses without the trait", () => {
    for (const harness of listHarnesses().filter((entry) => entry.name !== "opencode")) {
      expect(harness.hangsAfterUsageLimit ?? false).toBe(false);
      const { idle, advance, stops } = watch(harness);
      idle.onOutput("stderr", OPENCODE_LIMIT_LOG);
      advance(USAGE_LIMIT_IDLE_MS * 5);
      expect(stops()).toBe(0);
    }
  });
});
