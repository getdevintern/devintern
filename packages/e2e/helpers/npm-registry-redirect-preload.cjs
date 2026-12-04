// Bun `--preload` for a worker daemon: sends every request for
// https://registry.npmjs.org to the loopback fake named by E2E_NPM_REGISTRY_URL
// and shortens the 60 s idle auto-update tick (`WORKER_AUTO_UPDATE_TICK_MS`) to
// 1 s. Only processes started with `--preload` load this file.
const target = process.env.E2E_NPM_REGISTRY_URL;
if (target) {
  const fetchOriginal = globalThis.fetch;
  const redirect = (url) => url.replace(/^https:\/\/registry\.npmjs\.org/, target);
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") return fetchOriginal.call(this, redirect(input), init);
    if (input instanceof URL) return fetchOriginal.call(this, redirect(input.href), init);
    if (input instanceof Request && input.url.startsWith("https://registry.npmjs.org")) {
      return fetchOriginal.call(this, new Request(redirect(input.url), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
  const setIntervalOriginal = globalThis.setInterval;
  globalThis.setInterval = function (callback, delay, ...args) {
    return setIntervalOriginal.call(this, callback, delay === 60_000 ? 1_000 : delay, ...args);
  };
}
