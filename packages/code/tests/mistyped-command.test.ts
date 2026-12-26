import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { isSubcommandCommand } from "../src/lib/cli/program";
import { mistypedCommandMessage, WORKER_ONLY_SUBCOMMANDS } from "../src/lib/cli/mistyped-command";

describe("mistypedCommandMessage", () => {
  test("suggests the worker command with the remaining arguments", () => {
    expect(mistypedCommandMessage(["connect", "sentry"], "jira")?.join("\n")).toContain(
      "Did you mean `devintern worker connect sentry`?",
    );
    expect(mistypedCommandMessage(["connect", "datadog"], "jira")?.join("\n")).toContain(
      "Did you mean `devintern worker connect datadog`?",
    );
    expect(mistypedCommandMessage(["status"], "linear")?.join("\n")).toContain(
      "`devintern worker status`",
    );
  });

  test("rejects a bare word on trackers with numbered keys", () => {
    expect(mistypedCommandMessage(["conect", "sentry"], "jira")?.join("\n")).toContain(
      '"conect" is not a command or a jira task key',
    );
  });

  test.each([
    ["jira", "PROJ-123"],
    ["jira", "proj-123"],
    ["linear", "ENG-42"],
    ["linear", "https://linear.app/acme/issue/ENG-42/slug"],
    ["linear", "0b9c7a52-1f0e-4b7e-9a2a-3b8b0b7f2c11"],
    ["github", "123"],
    ["github", "#123"],
    ["github", "https://github.com/acme/webapp/issues/123"],
    ["gitlab", "123"],
    ["azure-devops", "4211"],
    ["asana", "1200000000000001"],
    ["trello", "4uWKPOTv"],
    ["trello", "overview"],
    ["trello", "abcdefgh"],
    ["markdown", "status"],
    ["jira", "./task.md"],
    ["jira", "status.md"],
    ["jira", "/tmp/tasks/connect"],
  ])("%s accepts %s", (tracker, key) => {
    expect(mistypedCommandMessage([key], tracker)).toBeNull();
  });

  test("covers every worker subcommand that is not a top-level command", () => {
    const source = readFileSync(join(import.meta.dir, "../src/lib/worker/cli.ts"), "utf8");
    const dispatched = [...source.matchAll(/if \(subcommand === "([a-z-]+)"\)/g)].map((m) => m[1]!);
    const readSet = source.match(/WORKER_READ_SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\)/)![1]!;
    const names = [...dispatched, ...[...readSet.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!)];
    const expected = [...new Set(names)].filter((name) => !isSubcommandCommand(name)).sort();
    expect([...WORKER_ONLY_SUBCOMMANDS].sort()).toEqual(expected);
  });
});
