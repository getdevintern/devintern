// Bun `--preload` for a CLI child: sends every request for the hosted DevIntern
// Supabase project (`DEFAULT_SUPABASE_URL` in packages/auth) to the loopback
// fake named by E2E_SUPABASE_URL, so a stored sign-in session can be checked
// fully offline. If the product's project URL changes, the requests are no
// longer rewritten and the test's refusing proxy records them. Only processes
// started with `--preload` load this file.
const target = process.env.E2E_SUPABASE_URL;
if (target) {
  const origin = "https://robbzuhuqcgpfevaorux.supabase.co";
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
