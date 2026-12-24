// Bun `--preload` for a CLI child: sends every request for https://dev.azure.com
// to the loopback fake named by E2E_AZURE_DEVOPS_ORIGIN. `worker connect
// azure-devops` builds its client without a base URL, so the
// AZURE_DEVOPS_BASE_URL fake opt-in does not apply to it. Only processes
// started with `--preload` load this file.
const target = process.env.E2E_AZURE_DEVOPS_ORIGIN;
if (target) {
  const origin = "https://dev.azure.com";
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
