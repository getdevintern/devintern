import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

const CALLBACK_TIMEOUT_MS = 180_000;
const EMAIL_CALLBACK_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_DELAY_MS = 250;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Page styles using the devintern.com brand tokens. Everything is inline: the
 * page's Content-Security-Policy blocks external requests.
 */
const CALLBACK_CSS = `
    :root {
      color-scheme: light dark;
      --background: #f6f7ff;
      --card: #ffffff;
      --foreground: #1a1f3a;
      --muted: #5b6285;
      --border: #e1e4f0;
      --primary: #494bd6;
      --teal: #04b4a2;
      --error: #ba1a1a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: #0b1326;
        --card: #131b2e;
        --foreground: #dae2fd;
        --muted: #c7c4d7;
        --border: #464554;
        --primary: #c0c1ff;
        --teal: #4fdbc8;
        --error: #ffb4ab;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      background: var(--background);
      color: var(--foreground);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 16px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 0.5rem;
      max-width: 28rem;
      width: 100%;
      padding: 2rem 1.5rem;
      text-align: center;
      overflow-wrap: anywhere;
    }
    .wordmark {
      font-size: 1.25rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin-bottom: 1.5rem;
    }
    .wordmark span { color: var(--teal); }
    .icon {
      display: block;
      width: 3rem;
      height: 3rem;
      margin: 0 auto 1rem;
      color: var(--primary);
    }
    .icon.error { color: var(--error); }
    h1 {
      font-size: 1.25rem;
      font-weight: 600;
      margin-bottom: 0.5rem;
    }
    p { font-size: 0.95rem; line-height: 1.6; }
    .footer {
      color: var(--muted);
      font-size: 0.875rem;
      border-top: 1px solid var(--border);
      margin-top: 1.5rem;
      padding-top: 1rem;
    }`;

const SUCCESS_ICON_PATH = '<path d="m8 12.5 2.5 2.5L16 9.5"/>';
const ERROR_ICON_PATH = '<path d="M12 7.5v5.5M12 16.5h.01"/>';

/** Branded HTML page shown in the browser after the OAuth/magic-link callback. */
function renderCallbackHtml(title: string, body: string, isError: boolean): string {
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>${CALLBACK_CSS}
  </style>
</head>
<body>
  <main class="card">
    <div class="wordmark"><span>dev</span>intern</div>
    <svg class="icon ${isError ? "error" : "success"}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/>${isError ? ERROR_ICON_PATH : SUCCESS_ICON_PATH}</svg>
    <h1>${safeTitle}</h1>
    <p>${safeBody}</p>
    <p class="footer">You can close this tab and return to your terminal.</p>
  </main>
</body>
</html>`;
}

export interface AuthCallbackServer {
  /** Redirect URL to pass to Supabase OAuth / magic-link options. */
  redirectTo: string;
  /** Bound localhost TCP port (useful for SSH LocalForward instructions). */
  port: number;
  /**
   * Wait for the authorization code from the browser callback.
   *
   * @param timeoutMs - Max wait time in milliseconds (defaults to {@link AUTH_CALLBACK_TIMEOUT_MS}).
   * @returns PKCE authorization code from the callback query string.
   * @throws When the callback reports an OAuth error, omits the code, or times out.
   */
  waitForCode: (timeoutMs?: number) => Promise<string>;
  /**
   * Complete the callback from text the user pasted instead of letting the
   * browser reach this server: the address the browser landed on when it
   * could not load `127.0.0.1` (SSH, containers, another machine).
   *
   * @param input - Pasted text; see {@link parsePastedCallback}.
   * @returns `false` when the text holds neither a code nor an OAuth error.
   */
  submitPastedCallback: (input: string) => boolean;
  /**
   * Stop waiting: a pending {@link waitForCode} rejects with `reason` (for
   * example when the user chose to skip sign-in).
   */
  cancel: (reason: Error) => void;
  /**
   * Shut down the local callback HTTP server.
   *
   * Waits a short grace period so the browser can receive the HTML response
   * before force-closing open connections.
   *
   * @param delayMs - Time to wait before stopping the server (defaults to 250ms).
   */
  stop: (delayMs?: number) => Promise<void>;
}

/** Authorization code or OAuth error read from a pasted callback address. */
export type PastedCallback = { code: string } | { error: string };

/**
 * Parse a pasted callback address such as
 * `http://127.0.0.1:17865/auth/callback?code=...`. A bare query string
 * (`code=...`) also works. Any other text returns `null`.
 *
 * @param input - Text the user pasted into the terminal.
 * @returns The code, the OAuth error, or `null` when neither is present.
 */
export function parsePastedCallback(input: string): PastedCallback | null {
  const text = input.trim();
  if (!text) return null;
  const queryStart = text.indexOf("?");
  const query = queryStart >= 0 ? text.slice(queryStart + 1) : text;
  const params = new URLSearchParams(query.split("#")[0]);
  const error = params.get("error_description") || params.get("error");
  if (error) return { error };
  const code = params.get("code")?.trim();
  return code ? { code } : null;
}

/** The callback URL carries the auth code: never cache, leak, or frame the page. */
const CALLBACK_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
};

/** Send an HTML callback page to the browser. */
function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, CALLBACK_PAGE_HEADERS);
  res.end(html);
}

/** Options for {@link createAuthCallbackServer}. */
export interface CreateAuthCallbackServerOptions {
  /**
   * Local TCP port to bind. Defaults to an ephemeral port (`0`).
   * Use a fixed port for SSH LocalForward when signing in over SSH/mosh.
   */
  port?: number;
}

/**
 * Local HTTP server that receives the Supabase PKCE callback (`?code=...`).
 *
 * Resolves once the server is listening on localhost (ephemeral or fixed port).
 *
 * @returns Callback server with redirect URL, code waiter, and shutdown hook.
 */
export async function createAuthCallbackServer(
  options: CreateAuthCallbackServerOptions = {},
): Promise<AuthCallbackServer> {
  let codePromiseResolve: ((code: string) => void) | null = null;
  let codePromiseReject: ((reason?: unknown) => void) | null = null;
  let stopPromise: Promise<void> | null = null;

  const authCodePromise = new Promise<string>((resolve, reject) => {
    codePromiseResolve = resolve;
    codePromiseReject = reject;
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname !== "/auth/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const errorDescription = url.searchParams.get("error_description");
    const oauthError = url.searchParams.get("error");
    if (oauthError || errorDescription) {
      const reason = errorDescription || oauthError || "Authentication failed";
      codePromiseReject?.(new Error(reason));
      sendHtml(res, 200, renderCallbackHtml("Authentication failed", `Error: ${reason}`, true));
      return;
    }

    const code = url.searchParams.get("code");
    if (!code) {
      codePromiseReject?.(new Error("Missing authorization code in callback URL."));
      sendHtml(
        res,
        200,
        renderCallbackHtml("Authentication failed", "Missing authorization code.", true),
      );
      return;
    }

    codePromiseResolve?.(code);
    sendHtml(res, 200, renderCallbackHtml("Authentication successful", "Login completed.", false));
  });

  const listenPort = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Auth callback server did not bind to a TCP port.");
  }
  const redirectTo = `http://127.0.0.1:${address.port}/auth/callback`;

  return {
    redirectTo,
    port: address.port,
    waitForCode(timeoutMs = CALLBACK_TIMEOUT_MS) {
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        authCodePromise,
        new Promise<string>((_, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new Error("Timed out waiting for sign-in callback.")),
            timeoutMs,
          );
        }),
      ]).finally(() => clearTimeout(timeoutTimer));
    },
    submitPastedCallback(input) {
      const parsed = parsePastedCallback(input);
      if (!parsed) return false;
      if ("error" in parsed) codePromiseReject?.(new Error(parsed.error));
      else codePromiseResolve?.(parsed.code);
      return true;
    },
    cancel(reason) {
      codePromiseReject?.(reason);
    },
    stop(delayMs = DEFAULT_SHUTDOWN_DELAY_MS) {
      if (stopPromise) return stopPromise;
      stopPromise = new Promise<void>((resolve) => {
        setTimeout(() => {
          try {
            server.close();
            server.closeAllConnections();
          } catch {
            // ignore
          }
          resolve();
        }, delayMs);
      });
      return stopPromise;
    },
  };
}

/** Default OAuth callback wait time (3 minutes). */
export const AUTH_CALLBACK_TIMEOUT_MS = CALLBACK_TIMEOUT_MS;
/** Magic-link callback wait time (10 minutes). */
export const EMAIL_AUTH_CALLBACK_TIMEOUT_MS = EMAIL_CALLBACK_TIMEOUT_MS;
/**
 * Stable localhost port used for CLI auth when signing in over SSH/mosh
 * (so a laptop can LocalForward before opening the browser).
 * Override with `DEVINTERN_AUTH_CALLBACK_PORT`.
 */
export const DEFAULT_REMOTE_AUTH_CALLBACK_PORT = 17865;
