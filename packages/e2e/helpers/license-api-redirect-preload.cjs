// Bun `--preload` for a CLI child: sends requests for https://api.polar.sh to
// E2E_POLAR_API_URL and for https://devintern.com to E2E_DEVINTERN_URL (the
// loopback fakes in providers/fake-license.ts), so `LICENSE_KEY` validation
// runs fully offline. Both hosts are hardcoded in the product. Only processes
// started with `--preload` load this file.
const redirects = [
  ["https://api.polar.sh", process.env.E2E_POLAR_API_URL],
  ["https://devintern.com", process.env.E2E_DEVINTERN_URL],
].filter(([, target]) => target);

if (redirects.length > 0) {
  const fetchOriginal = globalThis.fetch;
  const redirect = (url) => {
    for (const [origin, target] of redirects) {
      if (url === origin || url.startsWith(`${origin}/`)) return target + url.slice(origin.length);
    }
    return url;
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
