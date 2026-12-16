import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  HAND_OFF_CALLBACK_URL,
  createHandOff,
  handOffIdFrom,
  hashConfirmationCode,
  pollHandOff,
} from "../src/hand-off";

describe("createHandOff / handOffIdFrom", () => {
  test("a fresh 43-character id in the devintern.com callback", () => {
    const first = createHandOff();
    const second = createHandOff();
    expect(first.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.id).not.toBe(second.id);
    expect(first.redirectTo).toBe(
      `${HAND_OFF_CALLBACK_URL}?id=${first.id}&confirm=${hashConfirmationCode(first.id, first.confirmationCode)}`,
    );
    expect(handOffIdFrom(first.redirectTo)).toBe(first.id);
  });

  test("a fresh confirmation code that the redirect does not contain", () => {
    const first = createHandOff();
    expect(first.confirmationCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(createHandOff().confirmationCode).not.toBe(first.confirmationCode);
    const redirect = first.redirectTo.toUpperCase();
    expect(redirect).not.toContain(first.confirmationCode);
    expect(redirect).not.toContain(first.confirmationCode.replace("-", ""));
  });

  test("other redirects carry no hand-off id", () => {
    expect(handOffIdFrom("http://127.0.0.1:17865/auth/callback")).toBeNull();
    expect(handOffIdFrom(`https://evil.example/auth/cli-callback?id=${"a".repeat(43)}`)).toBeNull();
    expect(handOffIdFrom(`${HAND_OFF_CALLBACK_URL}?id=short`)).toBeNull();
    expect(handOffIdFrom("not a url")).toBeNull();
  });
});

describe("hashConfirmationCode", () => {
  const id = "a".repeat(43);

  test("matches the documented format", () => {
    expect(hashConfirmationCode(id, "BCDF-GHJK")).toBe(
      createHash("sha256")
        .update(`devintern-cli-confirm:v1:${id}:BCDFGHJK`)
        .digest("base64url"),
    );
  });

  test("ignores case, spaces, and dashes", () => {
    const expected = hashConfirmationCode(id, "BCDF-GHJK");
    for (const typed of ["bcdfghjk", " BCDF GHJK ", "bcdf-ghjk"]) {
      expect(hashConfirmationCode(id, typed)).toBe(expected);
    }
  });

  test("differs for another code or another sign-in", () => {
    const expected = hashConfirmationCode(id, "BCDF-GHJK");
    expect(hashConfirmationCode(id, "BCDF-GHJL")).not.toBe(expected);
    expect(hashConfirmationCode("b".repeat(43), "BCDF-GHJK")).not.toBe(expected);
  });
});

describe("pollHandOff", () => {
  let server: ReturnType<typeof Bun.serve>;
  let replies: Response[] = [];
  let calls: { method: string; path: string; contentType: string | null }[] = [];

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        calls.push({
          method: request.method,
          path: url.pathname,
          contentType: request.headers.get("content-type"),
        });
        return replies.shift() ?? Response.json({ status: "pending" }, { status: 202 });
      },
    });
  });
  afterAll(() => server.stop(true));

  const options = () => ({
    pickupUrl: `http://127.0.0.1:${server.port}/api/cli-auth`,
    intervalMs: 5,
  });

  test("keeps asking through pending and errors until the code arrives", async () => {
    calls = [];
    replies = [
      Response.json({ status: "pending" }, { status: 202 }),
      Response.json({ status: "unavailable" }, { status: 503 }),
      new Response("not json", { status: 200 }),
      Response.json({ status: "complete", code: "the-code" }),
    ];
    expect(await pollHandOff("id-1", options())).toEqual({ code: "the-code" });
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.method === "POST" && c.path === "/api/cli-auth/id-1")).toBe(true);
    // Astro rejects a POST without a JSON content type as a cross-site form.
    expect(calls.every((c) => c.contentType === "application/json")).toBe(true);
  });

  test("returns the provider's error", async () => {
    replies = [Response.json({ status: "error", error: "User denied" })];
    expect(await pollHandOff("id-2", options())).toEqual({ error: "User denied" });
  });

  test("an unreachable site is retried; abort stops it", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const failing = (async () => {
      attempts++;
      if (attempts === 3) controller.abort(new Error("stopped"));
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const error = await pollHandOff("id-3", {
      ...options(),
      fetchImpl: failing,
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect((error as Error).message).toBe("stopped");
    expect(attempts).toBe(3);
  });
});
