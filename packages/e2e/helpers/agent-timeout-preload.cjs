// Bun `--preload` for one CLI child: fires the agent time limit
// (`AGENT_HARNESS_TIMEOUT_MINUTES`, whole minutes, read by
// packages/code/src/lib/agent/agent-process.ts) as soon as the file named by
// `E2E_AGENT_TIMEOUT_WHEN` exists, instead of after the real minutes. The test's
// agent creates that file once it hangs, so a slow machine cannot reach the
// limit too early. Only a `setTimeout` of exactly the configured limit changes;
// use an unusual value (7 minutes) so no other timer matches. The agent itself
// does not load this file.
const { existsSync } = require("node:fs");

const limitMs = Number(process.env.AGENT_HARNESS_TIMEOUT_MINUTES) * 60_000;
const readyFile = process.env.E2E_AGENT_TIMEOUT_WHEN;
const setTimeoutOriginal = globalThis.setTimeout;
globalThis.setTimeout = function (callback, delay, ...args) {
  if (!readyFile || delay !== limitMs) {
    return setTimeoutOriginal.call(this, callback, delay, ...args);
  }
  // `clearTimeout` also clears an interval, so the caller can still cancel it.
  const poll = setInterval(() => {
    if (!existsSync(readyFile)) return;
    clearInterval(poll);
    callback(...args);
  }, 50);
  return poll;
};
