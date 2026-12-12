// Bun `--preload` for a CLI child: sends https://github.com/user-attachments/*
// and https://user-images.githubusercontent.com/* to the loopback upload host
// named by E2E_GITHUB_UPLOADS_URL. Every other github.com URL, plain http on
// either host, and any *.e2e.invalid host (lookalikes and the signed storage
// URL) go to the foreign host named by E2E_FOREIGN_HOST_URL, so nothing reaches
// the real GitHub. Only the URL changes: headers and `redirect: "manual"` pass
// through, so the product still sees each 3xx and decides what to send on the
// next hop. api.github.com is left to `github-api-redirect-preload.cjs`. Only
// processes started with `--preload` load this file.
const uploads = process.env.E2E_GITHUB_UPLOADS_URL;
const foreign = process.env.E2E_FOREIGN_HOST_URL;
if (uploads && foreign) {
  const fetchOriginal = globalThis.fetch;
  const targetFor = (url) => {
    const { protocol, host, hostname, pathname } = url;
    const secure = protocol === "https:";
    if (secure && host === "user-images.githubusercontent.com") return uploads;
    if (secure && host === "github.com" && pathname.startsWith("/user-attachments/")) {
      return uploads;
    }
    const isGitHub = host === "github.com" || host === "user-images.githubusercontent.com";
    return isGitHub || hostname.endsWith(".e2e.invalid") ? foreign : undefined;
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
