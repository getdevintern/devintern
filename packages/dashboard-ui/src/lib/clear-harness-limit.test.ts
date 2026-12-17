import { afterEach, expect, test } from "bun:test";

import { clearHarnessLimit } from "@/lib/api";
import { UNEXPECTED_RESPONSE } from "@/lib/parse";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function respondWith(body: string): void {
  globalThis.fetch = Object.assign(async () => new Response(body), {
    preconnect: realFetch.preconnect,
  });
}

test.each([
  ["not JSON", "<html>proxy</html>"],
  ["null", "null"],
  ["an empty object", "{}"],
  ["missing the outcome", '{"harness":"claude"}'],
  ["missing the harness", '{"cleared":true}'],
])("a 200 body that is %s is not a confirmed clear", async (_name, body) => {
  respondWith(body);
  expect(await clearHarnessLimit("claude")).toEqual({ ok: false, error: UNEXPECTED_RESPONSE });
});

test("a confirmed clear tolerates missing optional fields", async () => {
  respondWith('{"harness":"claude","cleared":true}');
  expect(await clearHarnessLimit("claude")).toEqual({
    ok: true,
    result: { harness: "claude", cleared: true, workerRunning: false, message: "" },
  });
});
