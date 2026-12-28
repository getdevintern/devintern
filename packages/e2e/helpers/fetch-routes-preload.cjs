// Bun `--preload` for a CLI child: sends every request whose URL starts with a
// prefix in E2E_FETCH_ROUTES (a JSON array of `[prefix, target]` pairs, first
// match wins) to the loopback fake named by the target. Only the URL changes:
// headers and `redirect: "manual"` pass through, so the product still sees each
// 3xx and decides what to send on the next hop. Only processes started with
// `--preload` load this file.
const routes = JSON.parse(process.env.E2E_FETCH_ROUTES || "[]");
if (routes.length > 0) {
  const fetchOriginal = globalThis.fetch;
  const redirect = (href) => {
    const route = routes.find(([prefix]) => href.startsWith(prefix));
    return route ? route[1] + href.slice(route[0].length) : href;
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
