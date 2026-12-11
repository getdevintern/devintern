import { createHash, randomBytes } from "node:crypto";

/**
 * devintern.com page that sends CLI email sign-in links. Supabase requires a
 * captcha token on every email link request, which a terminal cannot produce,
 * so the person enters their address on this page (behind Cloudflare
 * Turnstile) and the site asks Supabase for the link.
 */
export const EMAIL_SIGN_IN_PAGE_URL = "https://devintern.com/auth/cli-email";

/** An email sign-in started from the CLI. */
export interface EmailSignInLink {
  /** Page to open in a browser. */
  url: string;
  /** PKCE verifier the CLI keeps; only it can redeem the emailed link. */
  codeVerifier: string;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Create the PKCE pair for an email sign-in and the page address that carries
 * its challenge. The verifier never leaves this process (or the owner-only
 * pending file); the page and Supabase see only the S256 challenge.
 *
 * @param redirectTo - The CLI's loopback callback, e.g. `http://127.0.0.1:17865/auth/callback`.
 * @param email - Address to prefill on the page, when the person passed one.
 * @param pageUrl - Sign-in page (tests).
 * @returns The page address and the verifier to exchange the code with.
 */
export function createEmailSignInLink(
  redirectTo: string,
  email?: string,
  pageUrl: string = EMAIL_SIGN_IN_PAGE_URL,
): EmailSignInLink {
  const codeVerifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const url = new URL(pageUrl);
  url.searchParams.set("challenge", challenge);
  url.searchParams.set("redirect_to", redirectTo);
  const address = email?.trim();
  if (address) url.searchParams.set("email", address);
  return { url: url.toString(), codeVerifier };
}
