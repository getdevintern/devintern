import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { runAgentBun } from "../src/runners/bun.js";
import { runAgentNode } from "../src/runners/node.js";
import type { AgentStreamEvent } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "harness-stream-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fixture = join(import.meta.dir, "fixtures", "stream-events", "claude-text.jsonl");

/**
 * Fake `claude`: prints the recorded stream-json fixture, and a final result
 * line saying whether the --mcp-config file existed while it ran.
 */
const fakeClaude = join(dir, "claude");
writeFileSync(
  fakeClaude,
  `#!/bin/sh
cfg=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--mcp-config" ]; then cfg="$2"; fi
  shift
done
if [ -n "$cfg" ] && [ -f "$cfg" ]; then echo "$cfg" > "${dir}/seen-config"; fi
cat "${fixture}"
`,
);
chmodSync(fakeClaude, 0o755);

const harness = new ClaudeCodeHarness();
const runners = { bun: runAgentBun, node: runAgentNode } as const;

describe.each(Object.keys(runners) as (keyof typeof runners)[])("%s runner", (name) => {
  test("streams events and removes the MCP config file after the run", async () => {
    rmSync(join(dir, "seen-config"), { force: true });
    const events: AgentStreamEvent[] = [];
    const result = await runners[name](harness, fakeClaude, "hi", {
      silent: true,
      mode: "readonly",
      allowedTools: ["mcp__devintern__*"],
      streamEvents: true,
      onEvent: (event) => events.push(event),
      mcpServers: { devintern: { command: "devintern", args: ["mcp"] } },
    });
    expect(result.exitCode).toBe(0);
    expect(events.map((event) => event.type)).toEqual([
      "session",
      "text-delta",
      "text-end",
      "usage",
      "done",
    ]);
    const seen = Bun.file(join(dir, "seen-config"));
    expect(await seen.exists()).toBe(true);
    const configPath = (await seen.text()).trim();
    expect(existsSync(configPath)).toBe(false);
  });
});
