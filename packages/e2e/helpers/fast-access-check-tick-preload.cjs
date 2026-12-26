// Bun `--preload` for the worker daemon: shortens the hourly automation access
// recheck (`DEFAULT_ACCESS_CHECK_INTERVAL_MS` in packages/code/src/worker.ts)
// to 2 s, so a test can watch a running daemon lose and regain access. Every
// `setInterval` of exactly one hour in the daemon is shortened, which also
// speeds up other hourly timers such as retention sweeps; other delays are
// untouched. CLI and agent children the daemon spawns do not load this file.
const setIntervalOriginal = globalThis.setInterval;
globalThis.setInterval = function (callback, delay, ...args) {
  const shortened = delay === 3_600_000 ? 2_000 : delay;
  return setIntervalOriginal.call(this, callback, shortened, ...args);
};
