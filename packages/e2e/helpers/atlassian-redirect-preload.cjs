// Bun `--preload` for a CLI or worker child: sends every request for
// https://api.atlassian.com (the OAuth gateway: accessible-resources, the
// per-site Jira API and its webhooks) to the loopback fake named by
// E2E_ATLASSIAN_URL, so a Jira Cloud OAuth connection can run fully offline.
// Only processes started with `--preload` load this file.
const target = process.env.E2E_ATLASSIAN_URL;
if (target) {
  const origin = "https://api.atlassian.com";
  const fetchOriginal = globalThis.fetch;
  const redirect = (url) =>
    url.startsWith(`${origin}/`) ? target + url.slice(origin.length) : url;
  globalThis.fetch = function (input, init) {
    if (typeof input === "string") return fetchOriginal.call(this, redirect(input), init);
    if (input instanceof URL) return fetchOriginal.call(this, redirect(input.href), init);
    if (input instanceof Request && input.url.startsWith(`${origin}/`)) {
      return fetchOriginal.call(this, new Request(redirect(input.url), input), init);
    }
    return fetchOriginal.call(this, input, init);
  };
}
