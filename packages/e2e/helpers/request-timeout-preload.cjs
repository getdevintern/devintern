// Bun `--preload` for a CLI or worker child: shortens the 15 s limit on one
// license or sign-in request (`LICENSE_REQUEST_TIMEOUT_MS`,
// `AUTH_REQUEST_TIMEOUT_MS`) to `E2E_REQUEST_TIMEOUT_MS`, so a stalled check
// that is retried does not take minutes. Only an `AbortSignal.timeout` of
// exactly 15 000 ms changes. Only processes started with `--preload` load this
// file.
const shortenedMs = Number(process.env.E2E_REQUEST_TIMEOUT_MS);
if (shortenedMs > 0) {
  const timeoutOriginal = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => timeoutOriginal.call(AbortSignal, ms === 15_000 ? shortenedMs : ms);
}
