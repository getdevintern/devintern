#!/usr/bin/env bun
/**
 * Manual smoke test (not run in CI): send a one-word prompt through each
 * installed harness CLI that supports stream events and print the
 * normalized events. Uses the caller's own CLI login and subscription.
 *
 *   bun run scripts/smoke-stream-events.ts [harness...]
 *
 * Defaults to claude-code and codex. Runs in readonly mode.
 */

import { getHarness, isHarnessCliAvailable, runAgentBun } from "../src/index.js";

const names = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["claude-code", "codex"];

for (const name of names) {
  const harness = getHarness(name);
  if (!harness?.supportsStreamEvents) {
    console.log(`\n## ${name}: no stream event support, skipped`);
    continue;
  }
  if (!isHarnessCliAvailable(harness.defaultPath)) {
    console.log(`\n## ${name}: CLI not installed, skipped`);
    continue;
  }
  console.log(`\n## ${name}`);
  try {
    const result = await runAgentBun(
      harness,
      harness.defaultPath,
      "Reply with the single word: ok",
      {
        silent: true,
        mode: "readonly",
        streamEvents: true,
        onEvent: (event) => console.log(JSON.stringify(event)),
      },
    );
    console.log(`exit ${result.exitCode}`);
  } catch (error) {
    console.log(`failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
