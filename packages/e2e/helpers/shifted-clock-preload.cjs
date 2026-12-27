// Bun `--preload` that shifts wall-clock time (`Date.now()` and `new Date()`)
// by the offset in the file named by E2E_CLOCK_OFFSET_FILE, in milliseconds. The
// file is re-read on every call, so a test can move the clock of a running
// worker. Timers and `performance.now()` keep real time. Only a process started
// with this preload is shifted: the task and agent processes the worker spawns
// inherit the variable but not the preload.
const { readFileSync } = require("node:fs");

const offsetPath = process.env.E2E_CLOCK_OFFSET_FILE;
if (offsetPath === undefined) {
  throw new Error("shifted-clock-preload needs E2E_CLOCK_OFFSET_FILE");
}

const RealDate = globalThis.Date;
const realNow = RealDate.now;
RealDate.now = () => {
  const offset = Number(readFileSync(offsetPath, "utf8"));
  if (!Number.isFinite(offset)) throw new Error(`Invalid clock offset in ${offsetPath}`);
  return realNow() + offset;
};
globalThis.Date = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    const shifted = args.length === 0 ? [target.now()] : args;
    return Reflect.construct(target, shifted, newTarget === globalThis.Date ? target : newTarget);
  },
});
