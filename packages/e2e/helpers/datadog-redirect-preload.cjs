// Bun `--preload` for a worker daemon or CLI child: sends every request for a
// Datadog API host (`https://api.<site>`) to the loopback fake named by
// E2E_DATADOG_API_URL. `site` only accepts real Datadog sites, so a monitor
// cannot be pointed at a fake through the workspace config. The target must be
// a loopback address; anything else installs nothing. Only processes started
// with `--preload` load this file. The original host is passed on as
// `x-e2e-original-host`, so a test can check which site was called.
const target = process.env.E2E_DATADOG_API_URL;
if (target && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(target)) {
  const fetchOriginal = globalThis.fetch;
  const base = target.replace(/\/+$/, "");
  const pattern =
    /^https:\/\/(api\.(?:[a-z0-9]+\.)?(?:datadoghq\.com|datadoghq\.eu|ddog-gov\.com))(?=[/?#]|$)/;
  globalThis.fetch = function (input, init) {
    const request = input instanceof Request ? input : undefined;
    const url = request ? request.url : String(input);
    const host = pattern.exec(url)?.[1];
    if (!host) return fetchOriginal.call(this, input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set("x-e2e-original-host", host);
    const redirected = url.replace(pattern, base);
    return fetchOriginal.call(this, request ? new Request(redirected, request) : redirected, {
      ...init,
      headers,
    });
  };
}
