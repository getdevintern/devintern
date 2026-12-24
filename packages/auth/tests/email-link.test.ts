import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { EMAIL_SIGN_IN_PAGE_URL, createEmailSignInLink } from "../src/email-link";

const CALLBACK = "http://127.0.0.1:17865/auth/callback";

describe("createEmailSignInLink", () => {
  test("carries the S256 challenge of a fresh verifier and the callback", () => {
    const link = createEmailSignInLink(CALLBACK, " me@acme.test ");
    const url = new URL(link.url);
    expect(`${url.origin}${url.pathname}`).toBe(EMAIL_SIGN_IN_PAGE_URL);
    expect(url.searchParams.get("redirect_to")).toBe(CALLBACK);
    expect(url.searchParams.get("email")).toBe("me@acme.test");
    // RFC 7636: 43-128 unreserved characters; the challenge is base64url(SHA-256).
    expect(link.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    const challenge = url.searchParams.get("challenge")!;
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(link.codeVerifier).digest("base64url"));
    expect(link.url).not.toContain(link.codeVerifier);
  });

  test("omits the address when none is given and never reuses a verifier", () => {
    const first = createEmailSignInLink(CALLBACK);
    const second = createEmailSignInLink(CALLBACK);
    expect(new URL(first.url).searchParams.has("email")).toBe(false);
    expect(first.codeVerifier).not.toBe(second.codeVerifier);
  });
});
