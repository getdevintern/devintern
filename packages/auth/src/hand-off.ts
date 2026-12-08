import { randomBytes } from "node:crypto";

/**
 * Sign-in hand-off through devintern.com.
 *
 * Sign-ins redirect to `https://devintern.com/auth/cli-callback?id=<id>`
 * instead of the CLI's own `127.0.0.1` callback, which only loads on the
 * machine running a waiting CLI. That page keeps the PKCE auth code for a few
 * minutes, and the CLI collects it with `POST /api/cli-auth/<id>`, so a
 * sign-in finishes wherever the browser runs: over SSH, in a container, on a
 * phone, or after `--no-wait`. The code is useless without the PKCE verifier,
 * which never leaves this machine, and the site hands each code out once.
 */

/** Page sign-ins land on. */
export const HAND_OFF_CALLBACK_URL = "https://devintern.com/auth/cli-callback";

/** Endpoint the CLI collects the code from (`POST <base>/<id>`). */
export const HAND_OFF_PICKUP_URL = "https://devintern.com/api/cli-auth";

/** Time between pickups while the browser has not finished. */
export const HAND_OFF_POLL_INTERVAL_MS = 2_000;

const REQUEST_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** What the browser brought back. */
export type HandOffResult = { code: string } | { error: string };

/** A sign-in hand-off: its id and the redirect that carries it. */
export interface HandOff {
  id: string;
  redirectTo: string;
}

/**
 * Start a hand-off with a fresh random id.
 *
 * @param callbackUrl - Page sign-ins land on (tests).
 * @returns The id and the redirect address to give Supabase.
 */
export function createHandOff(callbackUrl: string = HAND_OFF_CALLBACK_URL): HandOff {
  const id = randomBytes(32).toString("base64url");
  const url = new URL(callbackUrl);
  url.searchParams.set("id", id);
  return { id, redirectTo: url.toString() };
}

/**
 * The hand-off id in a redirect address, when it is a hand-off redirect.
 *
 * @param redirectTo - Redirect address of a sign-in.
 * @param callbackUrl - Page sign-ins land on (tests).
 * @returns The id, or `null` for any other address (an older `127.0.0.1` callback).
 */
export function handOffIdFrom(
  redirectTo: string,
  callbackUrl: string = HAND_OFF_CALLBACK_URL,
): string | null {
  try {
    const url = new URL(redirectTo);
    const expected = new URL(callbackUrl);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) return null;
    const id = url.searchParams.get("id");
    return id && ID_PATTERN.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Options for {@link pollHandOff}. */
export interface PollHandOffOptions {
  /** Stops polling; the promise then rejects with the signal's reason. */
  signal?: AbortSignal;
  intervalMs?: number;
  /** Pickup endpoint base (tests). */
  pickupUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * One pickup attempt.
 *
 * @returns The result, or `null` while the browser has not finished or the
 *   site cannot be reached (both are retried).
 */
async function takeHandOff(
  id: string,
  pickupUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<HandOffResult | null> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${pickupUrl}/${id}`, {
      method: "POST",
      // Astro's origin check rejects a POST without a JSON content type as a
      // cross-site form submission, so send an explicit empty JSON body.
      headers: { accept: "application/json", "content-type": "application/json" },
      body: "{}",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  const body = (await response.json().catch(() => null)) as {
    status?: string;
    code?: unknown;
    error?: unknown;
  } | null;
  if (body?.status === "complete" && typeof body.code === "string" && body.code) {
    return { code: body.code };
  }
  if (body?.status === "error") {
    return { error: typeof body.error === "string" && body.error ? body.error : "unknown error" };
  }
  return null;
}

/**
 * Collect the browser's result for a hand-off, checking every couple of
 * seconds until it arrives or `signal` aborts. Network errors and a busy site
 * are retried.
 *
 * @param id - Hand-off id.
 * @param options - Abort signal, interval, and test overrides.
 * @returns The code or the provider's error.
 */
export async function pollHandOff(
  id: string,
  options: PollHandOffOptions = {},
): Promise<HandOffResult> {
  const { signal } = options;
  const pickupUrl = options.pickupUrl ?? HAND_OFF_PICKUP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const intervalMs = options.intervalMs ?? HAND_OFF_POLL_INTERVAL_MS;
  while (true) {
    signal?.throwIfAborted();
    const result = await takeHandOff(id, pickupUrl, fetchImpl, signal);
    if (result) return result;
    signal?.throwIfAborted();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, intervalMs);
      signal?.addEventListener("abort", done, { once: true });
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      }
    });
  }
}
