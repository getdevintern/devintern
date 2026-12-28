// Bun `--preload` for the worker daemon: makes the supervisor's re-check of held
// jobs (`DEFAULT_BACKPRESSURE_RETRY_MS` in packages/code/src/lib/worker/supervisor.ts)
// observable and faster. Every `setTimeout` of exactly 15 s fires after 1 s
// instead, and once its callback has run, the daemon's `Date.now()` is appended
// to the file named by E2E_ADMISSION_RECHECKS, one line per pass. The daemon's
// forced-exit timer on shutdown has the same delay, so a stop is cut short after
// 1 s too; stop only an idle worker. Load it after `shifted-clock-preload.cjs`
// to record shifted times. Children of the daemon do not load this file.
const { appendFileSync } = require("node:fs");

const passes = process.env.E2E_ADMISSION_RECHECKS;
if (passes === undefined) throw new Error("admission-recheck-preload needs E2E_ADMISSION_RECHECKS");

const setTimeoutOriginal = globalThis.setTimeout;
globalThis.setTimeout = function (callback, delay, ...args) {
  if (delay !== 15_000) return setTimeoutOriginal.call(this, callback, delay, ...args);
  const observed = (...values) => {
    callback(...values);
    appendFileSync(passes, `${Date.now()}\n`);
  };
  return setTimeoutOriginal.call(this, observed, 1_000, ...args);
};
