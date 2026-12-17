import { describe, expect, test } from "bun:test";

import { classifyUsageLimitAtExit, withoutSandboxReport } from "../src/usage-limit-at-exit";

const LIMIT = "You've hit your 5-hour limit · resets 6pm (Asia/Ho_Chi_Minh)";

/** What nono 0.69 prints on stderr after a failed command; it ends with the prompt. */
function nonoReport(header: string, prompt = "Fix the bug"): string {
  return [
    "",
    header,
    "",
    "No path denials were observed during this session.",
    "The failure may be unrelated to sandbox restrictions.",
    "",
    "To grant additional access, re-run with:",
    "  --allow <path>     read+write access to directory",
    "  --read <path>      read-only access to directory",
    "  --write <path>     write-only access to directory",
    "",
    "Next steps:",
    `  Add permissions: nono run --allow <path> -- opencode run '${prompt}'`,
    "  Query policy: nono why --path <path> --op <read|write|readwrite>",
    "",
  ].join("\n");
}

const EXITED = "Command exited with code 1.";
const KILLED = "[nono] Session stopped.\n\nCommand killed by signal 2 / SIGINT (exit code 130).";

describe("classifyUsageLimitAtExit", () => {
  describe("with nono's closing report on stderr", () => {
    test.each([EXITED, KILLED])("finds the limit printed before it: %j", (header) => {
      const usage = classifyUsageLimitAtExit({
        exitCode: 130,
        stdout: "working\n",
        stderr: `${LIMIT}\n${nonoReport(header)}`,
      });
      expect(usage).toMatchObject({ limited: true, resetsAt: "6pm (Asia/Ho_Chi_Minh)" });
    });

    test("ignores a limit message quoted in the prompt it repeats", () => {
      const stderr = `boom\n${nonoReport(EXITED, `Handle this error:\n${LIMIT}\nthanks`)}`;
      expect(classifyUsageLimitAtExit({ exitCode: 1, stdout: "", stderr }).limited).toBe(false);
    });

    test("leaves other output alone", () => {
      const text = `Command exited with code 1.\n${LIMIT}\n`;
      expect(withoutSandboxReport(text)).toBe(text);
    });
  });

  test.each([
    ["a failed exit", 1],
    ["a kill", null],
  ])("a message as the last output of %s is a limit", (_name, exitCode) => {
    expect(classifyUsageLimitAtExit({ exitCode, stdout: `${LIMIT}\n`, stderr: "" }).limited).toBe(
      true,
    );
  });

  test("a message in the middle of a failed transcript is not", () => {
    const stdout = `${LIMIT}\n${"editing files\n".repeat(30)}`;
    expect(classifyUsageLimitAtExit({ exitCode: 1, stdout, stderr: "" }).limited).toBe(false);
  });

  test("a clean exit is limited only when the message is the last output", () => {
    const at = (stdout: string) =>
      classifyUsageLimitAtExit({ exitCode: 0, stdout, stderr: "" }).limited;
    expect(at(`working\n${LIMIT}\n`)).toBe(true);
    expect(at("Claude usage limit reached\nresets 5pm\n")).toBe(true);
    expect(at(`${LIMIT}\nThat line is only a fixture.\n`)).toBe(false);
  });

  test("a verdict that quotes limit messages is not a limit", () => {
    const verdict = {
      items: [{ issue: "Last error: Too Many Requests, resets at 1pm" }, { issue: LIMIT }],
      approved: false,
    };
    for (const stdout of [JSON.stringify(verdict), JSON.stringify(verdict, null, 2)]) {
      expect(classifyUsageLimitAtExit({ exitCode: 0, stdout, stderr: "" }).limited).toBe(false);
    }
  });
});
