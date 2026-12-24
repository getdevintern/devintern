// Bun `--preload`: sends every request for https://api.bitbucket.org to the
// loopback fake named by E2E_BITBUCKET_API_URL, so Bitbucket delivery can run
// fully offline. Only processes started with `--preload` load this file.
const target = process.env.E2E_BITBUCKET_API_URL;
if (target) {
  const origin = /^https:\/\/api\.bitbucket\.org(?=[/?#]|$)/;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") {
      return fetchOriginal.call(this, input.replace(origin, target), init);
    }
    if (input instanceof URL) {
      return fetchOriginal.call(this, input.href.replace(origin, target), init);
    }
    if (input instanceof Request && origin.test(input.url)) {
      return fetchOriginal.call(this, new Request(input.url.replace(origin, target), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
}
