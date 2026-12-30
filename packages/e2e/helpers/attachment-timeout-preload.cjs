// Bun `--preload` for one CLI child: fires the 5-minute per-attachment limit
// (`ATTACHMENT_TIMEOUT_MS`, packages/task-trackers/src/clients/attachment-download.ts)
// as soon as the test creates the file named by `E2E_ATTACHMENT_STALLED_FILE`,
// instead of after five minutes. Only a `setTimeout` of exactly 300000 ms
// changes. The file is deleted when a timer fires, so it fires one timer only
// and later downloads keep their real limit. Every such timer is logged to
// `E2E_ATTACHMENT_TIMER_LOG`, so the test can tell that no other one exists.
const { appendFileSync, existsSync, unlinkSync } = require("node:fs");

const LIMIT_MS = 300_000;
const stalledFile = process.env.E2E_ATTACHMENT_STALLED_FILE;
const log = process.env.E2E_ATTACHMENT_TIMER_LOG;
const setTimeoutOriginal = globalThis.setTimeout;
globalThis.setTimeout = function (callback, delay, ...args) {
  if (!stalledFile || delay !== LIMIT_MS) {
    return setTimeoutOriginal.call(this, callback, delay, ...args);
  }
  appendFileSync(log, "armed\n");
  // `clearTimeout` also clears an interval, so the caller can still cancel it.
  const poll = setInterval(() => {
    if (!existsSync(stalledFile)) return;
    clearInterval(poll);
    unlinkSync(stalledFile);
    appendFileSync(log, "fired\n");
    callback(...args);
  }, 50);
  return poll;
};
