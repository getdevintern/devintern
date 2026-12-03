// Bun `--preload` for a worker daemon: sends every request for
// https://api.github.com to the loopback fake named by E2E_GITHUB_API_URL, so
// a GitHub-issues worker can run fully offline. Only processes started with
// `--preload` load this file.
const target = process.env.E2E_GITHUB_API_URL;
if (target) {
  const fetchOriginal = globalThis.fetch;
  const redirect = (url) => url.replace(/^https:\/\/api\.github\.com/, target);
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") return fetchOriginal.call(this, redirect(input), init);
    if (input instanceof URL) return fetchOriginal.call(this, redirect(input.href), init);
    if (input instanceof Request && input.url.startsWith("https://api.github.com")) {
      return fetchOriginal.call(this, new Request(redirect(input.url), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
}
