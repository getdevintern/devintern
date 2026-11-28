// Bun `--preload` for the worker daemon: shortens the 30 s notification
// delivery interval (`DELIVERY_INTERVAL_MS` in
// packages/code/src/lib/notifications/delivery/dispatcher.ts) to 2 s, so
// delivery tests wait seconds, not half minutes, for each real tick. Every
// `setInterval` of exactly 30 s in the daemon is shortened, which also speeds up
// other 30 s timers such as heartbeats; other delays are untouched. CLI and
// agent children the daemon spawns do not load this file.
const setIntervalOriginal = globalThis.setInterval;
globalThis.setInterval = function (callback, delay, ...args) {
  const shortened = delay === 30_000 ? 2_000 : delay;
  return setIntervalOriginal.call(this, callback, shortened, ...args);
};
