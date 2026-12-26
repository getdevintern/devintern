/** The common cause `recurring-failure` names. */

import { expect, test } from "bun:test";

import type { AdvisorRun } from "../src/lib/advisor/data";
import { commonCause } from "../src/lib/advisor/failure-cause";
import { describeAgentFailure } from "../src/lib/review/agent-failure";

const runs = (...reasons: (string | undefined)[]): AdvisorRun[] =>
  reasons.map((reason, index) => ({
    id: index + 1,
    origin: "task",
    status: "failed",
    startedAt: 0,
    hasPr: false,
    failureStage: "address_review",
    cleanStop: false,
    ...(reason === undefined ? {} : { reason }),
  }));

test("a system error is one cause whatever its path, call, and prefixes", () => {
  const cause = commonCause(
    runs(
      "address_review: ENOSPC: no space left on device, mkdir '/tmp/tasks/2026-12-19t23-00-06-044z'",
      "ENOSPC: no space left on device, mkdtemp '/tmp/usage-limit-jAYbnW'",
      "Failed to prepare worktree: ENOSPC: no space left on device, link '/tmp/a.json.1.tmp' -> '/tmp/b",
      "Agent timed out",
    ),
  );
  expect(cause).toBe("3 of 4: no space left on device");
});

test("paths, URLs, ids and numbers are masked, and kept when every run has the same", () => {
  expect(
    commonCause(
      runs(
        "address_review: fetch https://api.test/a?x=1 for WEB-12 failed after 3 s: '/tmp/my dir/a' is gone",
        "fetch https://api.test/b for WEB-7 failed after 45 s: '/tmp/b' is gone",
      ),
    ),
  ).toBe("2 of 2: fetch … for … failed after … s: … is gone");
  expect(commonCause(runs("exited with code 1", "exited with code 1"))).toBe(
    "2 of 2: exited with code 1",
  );
});

test("apostrophes inside words do not quote the text between them", () => {
  expect(
    commonCause(
      runs(
        "couldn't lock /tmp/a so the build didn't start",
        "couldn't clone acme/web so the build didn't start",
        "couldn't read /tmp/c so the build didn't start",
      ),
    ),
  ).toBeUndefined();
  expect(
    commonCause(
      runs(
        "Agent's worktree /tmp/a1 can't be created",
        "Agent's worktree /tmp/b2 can't be created",
      ),
    ),
  ).toBe("2 of 2: Agent's worktree … can't be created");
  expect(
    commonCause(
      runs("couldn't open '/tmp/my dir/a', didn't retry", "couldn't open '/tmp/b', didn't retry"),
    ),
  ).toBe("2 of 2: couldn't open …, didn't retry");
});

test("no cause without half of the runs, counting those that recorded none", () => {
  expect(commonCause(runs("push rejected", "agent timed out", "tests failed"))).toBeUndefined();
  expect(commonCause(runs("push rejected", undefined, undefined))).toBeUndefined();
  expect(commonCause(runs("push rejected", undefined))).toBe("1 of 2: push rejected");
  expect(commonCause(runs(undefined, " ", "address_review: ", "/tmp/a 42"))).toBeUndefined();
});

test("an agent failure is named by the agent's last words", () => {
  const failure = (output: string) =>
    describeAgentFailure({ success: false, output, failureReason: "exited with code 1" });
  expect(
    commonCause(runs(failure("API Error: overloaded"), failure("API Error: overloaded"))),
  ).toBe("2 of 2: API Error: overloaded");
  expect(
    commonCause(runs(failure("one thing"), failure("another"), failure("a third"))),
  ).toBeUndefined();
});

test("a long cause is one short line, and credentials are masked", () => {
  const long = commonCause(runs(`first\u001b[31m line ${"word ".repeat(100)}\nsecond line`)) ?? "";
  expect(long.length).toBeLessThanOrEqual(130);
  expect(long).toStartWith("1 of 1: first line word");
  expect(long).toEndWith("…");
  expect(long).not.toContain("\n");
  const token = `ghp_${"a1B2".repeat(9)}`;
  const secret = commonCause(runs(`push with ${token} was refused`)) ?? "";
  expect(secret).toContain("was refused");
  expect(secret).not.toContain(token);
});
