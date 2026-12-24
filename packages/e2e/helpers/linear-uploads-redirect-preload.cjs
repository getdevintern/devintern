// Bun `--preload` for a CLI child: sends https://uploads.linear.app/* to the
// loopback upload host named by E2E_LINEAR_UPLOADS_URL, and every other form an
// attachment URL can take in the tests (a *.e2e.invalid host, or plain-http
// uploads.linear.app) to the foreign host named by E2E_FOREIGN_HOST_URL. Only
// the URL changes: headers and `redirect: "manual"` pass through, so the
// product still sees each 3xx and decides what to send on the next hop. Only
// processes started with `--preload` load this file.
const uploads = process.env.E2E_LINEAR_UPLOADS_URL;
const foreign = process.env.E2E_FOREIGN_HOST_URL;
if (uploads && foreign) {
  const fetchOriginal = globalThis.fetch;
  const targetFor = (url) => {
    if (url.protocol === "https:" && url.host === "uploads.linear.app") return uploads;
    if (url.host === "uploads.linear.app" || url.hostname.endsWith(".e2e.invalid")) return foreign;
    return undefined;
  };
  const redirect = (href) => {
    const url = new URL(href);
    const target = targetFor(url);
    return target ? target + url.pathname + url.search : href;
  };
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") return fetchOriginal.call(this, redirect(input), init);
    if (input instanceof URL) return fetchOriginal.call(this, redirect(input.href), init);
    if (input instanceof Request && redirect(input.url) !== input.url) {
      return fetchOriginal.call(this, new Request(redirect(input.url), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
}
