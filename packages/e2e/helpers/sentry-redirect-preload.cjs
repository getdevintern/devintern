// Bun `--preload` for a worker daemon or CLI child: sends every request for
// https://sentry.io and its regional https://<region>.sentry.io hosts to the
// loopback fake named by E2E_SENTRY_API_URL. A monitor must keep the default
// sentry.io `base_url` for relayed Sentry events to match it, so the redirect
// happens here instead of in the workspace config. The target must be a
// loopback address; anything else installs nothing. Only processes started
// with `--preload` load this file.
const target = process.env.E2E_SENTRY_API_URL;
if (target && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(target)) {
  const fetchOriginal = globalThis.fetch;
  const base = target.replace(/\/+$/, "");
  const pattern = /^https:\/\/([a-z0-9-]+\.)?sentry\.io(?=[/?#]|$)/;
  const redirect = (url) => url.replace(pattern, base);
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") return fetchOriginal.call(this, redirect(input), init);
    if (input instanceof URL) return fetchOriginal.call(this, redirect(input.href), init);
    if (input instanceof Request && pattern.test(input.url)) {
      return fetchOriginal.call(this, new Request(redirect(input.url), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
}
