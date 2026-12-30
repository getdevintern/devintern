import { describe, expect, test } from "bun:test";
import {
  ATTACHMENT_TIMEOUT_MS,
  AttachmentBudget,
  AttachmentLimitError,
  fetchWithSignal,
  MAX_ATTACHMENT_BYTES,
  MAX_RUN_ATTACHMENT_BYTES,
} from "./src/clients/attachment-download.ts";

/** An endless body of 10-byte chunks that records how it was consumed. */
function endlessBody(headers: Record<string, string> = {}) {
  const seen = { chunks: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.chunks++;
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { response: new Response(body, { headers }), seen };
}

/** A body that sends one chunk and then nothing. */
function stalledBody() {
  const seen = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
    },
    cancel() {
      seen.cancelled = true;
      // A source that never confirms must not hold up the run.
      return new Promise(() => {});
    },
  });
  return { response: new Response(body), seen };
}

const text = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);

describe("AttachmentBudget", () => {
  test("has the documented defaults", () => {
    expect([MAX_ATTACHMENT_BYTES, MAX_RUN_ATTACHMENT_BYTES, ATTACHMENT_TIMEOUT_MS]).toEqual([
      104_857_600, 524_288_000, 300_000,
    ]);
  });

  test("returns a body of exactly the limit, and an empty one", async () => {
    const budget = new AttachmentBudget({ maxFileBytes: 5 });
    expect(text(await budget.download(async () => new Response("12345")))).toBe("12345");
    expect((await budget.download(async () => new Response(null))).byteLength).toBe(0);
  });

  test("joins the chunks of a streamed body in order", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of ["one ", "two ", "three"]) {
          controller.enqueue(new TextEncoder().encode(part));
        }
        controller.close();
      },
    });
    const bytes = await new AttachmentBudget().download(async () => new Response(body));
    expect(text(bytes)).toBe("one two three");
  });

  test("refuses a too large Content-Length without reading the body", async () => {
    const { response, seen } = endlessBody({ "Content-Length": "31" });

    await expect(
      new AttachmentBudget({ maxFileBytes: 30 }).download(async () => response),
    ).rejects.toThrow("larger than the 30 bytes limit per file");

    expect(seen).toEqual({ chunks: 0, cancelled: true });
  });

  test.each([
    ["no", {}],
    ["a too small", { "Content-Length": "5" }],
    ["an unreadable", { "Content-Length": "many" }],
  ])("cancels a body over the limit with %s Content-Length", async (_case, headers) => {
    const { response, seen } = endlessBody(headers as Record<string, string>);

    await expect(
      new AttachmentBudget({ maxFileBytes: 30 }).download(async () => response),
    ).rejects.toBeInstanceOf(AttachmentLimitError);

    expect(seen).toEqual({ chunks: 4, cancelled: true });
  });

  test("times out a stalled body and cancels it", async () => {
    const { response, seen } = stalledBody();

    await expect(
      new AttachmentBudget({ timeoutMs: 20 }).download(async () => response),
    ).rejects.toThrow("not finished within the 0.02-second limit per file");

    expect(seen.cancelled).toBe(true);
  });

  test("times out a request that ignores the signal, and drops its late response", async () => {
    const late = Promise.withResolvers<Response>();
    const { response, seen } = endlessBody();

    await expect(
      new AttachmentBudget({ timeoutMs: 20 }).download(() => late.promise),
    ).rejects.toBeInstanceOf(AttachmentLimitError);
    late.resolve(response);
    await Bun.sleep(0);

    expect(seen).toEqual({ chunks: 0, cancelled: true });
  });

  test("closes the connection of a stalled download over HTTP", async () => {
    const closed = Promise.withResolvers<void>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        request.signal.addEventListener("abort", () => closed.resolve());
        return stalledBody().response;
      },
    });
    try {
      await expect(
        new AttachmentBudget({ timeoutMs: 100 }).download((signal) =>
          fetchWithSignal(signal)(server.url.href, {}),
        ),
      ).rejects.toBeInstanceOf(AttachmentLimitError);
      await closed.promise;
    } finally {
      await server.stop(true);
    }
  });

  test("counts complete files towards the run total, and refused ones not", async () => {
    const budget = new AttachmentBudget({ maxFileBytes: 8, maxRunBytes: 10 });
    const get = (body: string) => budget.download(async () => new Response(body));

    await get("123456");
    await expect(get("123456789")).rejects.toThrow("limit per file");
    await expect(get("12345")).rejects.toThrow(
      "over the 10 bytes limit for all attachments of a run",
    );
    expect(text(await get("1234"))).toBe("1234");
    await expect(get("1")).rejects.toBeInstanceOf(AttachmentLimitError);
  });

  test("passes on an error of the request, which is not a skipped file", async () => {
    const budget = new AttachmentBudget();
    const error = new Error("HTTP 404");

    await expect(budget.download(() => Promise.reject(error))).rejects.toBe(error);

    expect(budget.markSkipped("a", error)).toBe(false);
    expect(budget.isSkipped("a")).toBe(false);
    expect(budget.markSkipped("a", new AttachmentLimitError("too large"))).toBe(true);
    expect(budget.isSkipped("a")).toBe(true);
  });
});
