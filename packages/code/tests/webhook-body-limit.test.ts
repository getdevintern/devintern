/**
 * Request body cap for the direct GitHub/GitLab webhook server.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "crypto";
import { createServer } from "http";
import type { IncomingMessage, Server } from "http";
import { connect } from "net";
import type { AddressInfo } from "net";
import { PassThrough } from "stream";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { createWebhookRequestListener, DEFAULT_CONFIG } from "../src/webhook-server";
import {
  MAX_WEBHOOK_BODY_BYTES,
  PayloadTooLargeError,
  readBody,
  runtime,
} from "../src/lib/webhook/runtime";

function fakeRequest(headers: Record<string, string> = {}) {
  const stream = new PassThrough();
  return { stream, req: Object.assign(stream, { headers }) as unknown as IncomingMessage };
}

describe("readBody", () => {
  test("defaults to 25 MiB", () => {
    expect(MAX_WEBHOOK_BODY_BYTES).toBe(25 * 1024 * 1024);
  });

  test("rejects an oversized Content-Length without reading", async () => {
    const { stream, req } = fakeRequest({ "content-length": "9" });
    stream.write("123456789");
    const error = await readBody(req, 8).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PayloadTooLargeError);
    expect(stream.listenerCount("data")).toBe(0);
    expect(stream.readableLength).toBe(9);
  });

  test("stops buffering once a streamed body passes the limit", async () => {
    const { stream, req } = fakeRequest();
    const result = readBody(req, 8).catch((e: unknown) => e);
    stream.write("12345");
    stream.write("6789");
    // The stream is never ended: rejection must not wait for the rest.
    const error = await result;
    expect(error).toBeInstanceOf(PayloadTooLargeError);
    expect((error as PayloadTooLargeError).bufferedBytes).toBe(5);
    expect(stream.listenerCount("data")).toBe(0);
    expect(stream.isPaused()).toBe(true);
  });

  test("accepts a body exactly at the limit, split inside a multibyte character", async () => {
    const bytes = Buffer.from("abcé", "utf8");
    const { stream, req } = fakeRequest();
    const result = readBody(req, bytes.length);
    stream.write(bytes.subarray(0, 4));
    stream.end(bytes.subarray(4));
    expect(await result).toBe("abcé");
  });
});

describe("webhook server body limit", () => {
  const limit = 1024;
  const config = {
    ...DEFAULT_CONFIG,
    webhookSecret: "github-secret",
    gitlabWebhookSecret: "gitlab-secret",
    gitlabWebhookSigningToken: "",
    validateIp: false,
    debug: false,
  };
  let server: Server | undefined;

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
    runtime.queue?.close();
    runtime.queue = null;
  });

  async function listen(): Promise<number> {
    server = createServer(createWebhookRequestListener(config, limit));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  /** Send raw bytes, never completing the request, and collect the reply. */
  function sendUnfinished(port: number, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let reply = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(payload));
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`no complete response: ${reply}`));
      }, 4000);
      const finish = (): void => {
        clearTimeout(timer);
        socket.destroy();
        resolve(reply);
      };
      socket.on("data", (chunk) => {
        reply += chunk.toString();
        if (reply.includes('{"error":"Payload too large"}')) finish();
      });
      socket.on("close", finish);
      socket.on("error", finish);
    });
  }

  for (const provider of ["github", "gitlab"]) {
    const head = `POST /webhooks/${provider} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n`;

    test(`${provider}: declared Content-Length over the limit gets 413 before the upload`, async () => {
      const reply = await sendUnfinished(
        await listen(),
        `${head}Content-Length: ${limit + 1}\r\n\r\n{`,
      );
      expect(reply).toStartWith("HTTP/1.1 413");
      expect(reply).toContain('{"error":"Payload too large"}');
    });

    test(`${provider}: chunked body growing past the limit gets 413`, async () => {
      const chunk = "x".repeat(limit + 1);
      const reply = await sendUnfinished(
        await listen(),
        `${head}Transfer-Encoding: chunked\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n`,
      );
      expect(reply).toStartWith("HTTP/1.1 413");
      expect(reply).toContain('{"error":"Payload too large"}');
    });
  }

  test("a signed GitHub ping below the limit succeeds", async () => {
    const port = await listen();
    const body = JSON.stringify({
      zen: "Keep it small",
      hook_id: 1,
      hook: { events: ["pull_request_review"] },
    });
    const signature = createHmac("sha256", config.webhookSecret).update(body).digest("hex");
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
  });

  test("a token-authenticated GitLab event below the limit succeeds", async () => {
    runtime.queue = new WebhookQueue({ dbPath: ":memory:" });
    const port = await listen();
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/gitlab`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Note Hook",
        "x-gitlab-token": config.gitlabWebhookSecret,
      },
      body: JSON.stringify({ object_kind: "note", object_attributes: { noteable_type: "Issue" } }),
    });
    expect(response.status).toBe(200);
  });
});
