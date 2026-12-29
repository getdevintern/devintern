/**
 * Client address of webhook requests: IP validation and the rate-limit key.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "crypto";
import { createServer } from "http";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { isLocalAddress, resolveClientAddress } from "../src/lib/webhook/client-address";
import { rateLimiter } from "../src/lib/webhook/runtime";
import { createWebhookRequestListener, DEFAULT_CONFIG } from "../src/webhook-server";

const GITHUB_IP = "140.82.112.1";
const OUTSIDE_IP = "203.0.113.9";
const PROXY_HINT = "the proxy must set X-Forwarded-For or X-Real-IP";

describe("resolveClientAddress", () => {
  test("prefers the first X-Forwarded-For entry, then X-Real-IP, then the socket", () => {
    const both = new Headers({
      "x-forwarded-for": `${GITHUB_IP}, ${OUTSIDE_IP}`,
      "x-real-ip": OUTSIDE_IP,
    });
    expect(resolveClientAddress(both, "10.0.0.1")).toEqual({ ip: GITHUB_IP, fromHeader: true });
    const realIp = new Headers({ "x-real-ip": OUTSIDE_IP });
    expect(resolveClientAddress(realIp, "10.0.0.1")).toEqual({ ip: OUTSIDE_IP, fromHeader: true });
    expect(resolveClientAddress(new Headers(), "::ffff:10.0.0.1")).toEqual({
      ip: "10.0.0.1",
      fromHeader: false,
    });
    expect(resolveClientAddress(new Headers(), undefined)).toEqual({
      ip: "unknown",
      fromHeader: false,
    });
  });
});

test("isLocalAddress covers loopback and private ranges only", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "::1", "fd00::1"]) {
    expect(isLocalAddress(ip), ip).toBe(true);
  }
  for (const ip of [OUTSIDE_IP, GITHUB_IP, "172.32.0.1", "2001:db8::1", "unknown", ""]) {
    expect(isLocalAddress(ip), ip).toBe(false);
  }
});

describe("webhook listener", () => {
  const config = {
    ...DEFAULT_CONFIG,
    webhookSecret: "github-secret",
    gitlabWebhookSecret: "gitlab-secret",
    gitlabWebhookSigningToken: "",
    debug: false,
  };
  let server: Server | undefined;
  let log: ReturnType<typeof spyOn<Console, "log">>;

  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  const logged = (): string => log.mock.calls.flat().join("\n");

  /** Listen on loopback; `socketAddress` replaces the peer address (null: none). */
  async function listen(validateIp: boolean, socketAddress?: string | null): Promise<string> {
    const listener = createWebhookRequestListener({ ...config, validateIp });
    server = createServer((req, res) => {
      if (socketAddress !== undefined) {
        Object.defineProperty(req, "socket", {
          value: { remoteAddress: socketAddress ?? undefined },
        });
      }
      void listener(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function ping(baseUrl: string, headers: Record<string, string> = {}): Promise<Response> {
    const body = JSON.stringify({ zen: "Hi", hook_id: 1, hook: { events: [] } });
    const signature = createHmac("sha256", config.webhookSecret).update(body).digest("hex");
    return fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": `sha256=${signature}`,
        ...headers,
      },
      body,
    });
  }

  async function expectRefused(response: Response): Promise<void> {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Request not from GitHub" });
  }

  test("validation on: no header and a loopback socket is refused with a proxy hint", async () => {
    await expectRefused(await ping(await listen(true)));
    expect(logged()).toContain("Request from non-GitHub IP: 127.0.0.1");
    expect(logged()).toContain(PROXY_HINT);
  });

  for (const socketAddress of [OUTSIDE_IP, null]) {
    test(`validation on: no header and socket ${socketAddress ?? "unknown"} is refused without the hint`, async () => {
      await expectRefused(await ping(await listen(true, socketAddress)));
      expect(logged()).toContain(`Request from non-GitHub IP: ${socketAddress ?? "unknown"}`);
      expect(logged()).not.toContain(PROXY_HINT);
    });
  }

  test("validation on: no header and a GitHub socket address is accepted", async () => {
    expect((await ping(await listen(true, GITHUB_IP))).status).toBe(200);
  });

  for (const header of ["x-forwarded-for", "x-real-ip"]) {
    test(`validation on: ${header} decides`, async () => {
      const baseUrl = await listen(true);
      expect((await ping(baseUrl, { [header]: GITHUB_IP })).status).toBe(200);
      await expectRefused(await ping(baseUrl, { [header]: OUTSIDE_IP }));
      await expectRefused(await ping(baseUrl, { [header]: "192.168.1.1" }));
      expect(logged()).not.toContain(PROXY_HINT);
    });
  }

  for (const socketAddress of [undefined, null]) {
    test(`validation off: no header is accepted (${socketAddress === null ? "unknown" : "loopback"} socket)`, async () => {
      expect((await ping(await listen(false, socketAddress))).status).toBe(200);
    });
  }

  for (const provider of ["github", "gitlab"]) {
    test(`${provider}: the socket address is the rate-limit key without a header`, async () => {
      const isAllowed = spyOn(rateLimiter, "isAllowed").mockReturnValue(false);
      try {
        const url = `${await listen(false)}/webhooks/${provider}`;
        expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(429);
        await fetch(url, { method: "POST", body: "{}", headers: { "x-real-ip": OUTSIDE_IP } });
        expect(isAllowed.mock.calls).toEqual([["127.0.0.1"], [OUTSIDE_IP]]);
      } finally {
        isAllowed.mockRestore();
      }
    });
  }
});
