import { afterEach, expect, test } from "bun:test";

import { UNEXPECTED_RESPONSE } from "@/lib/parse";
import { parseReportPreview, parseReportSubmitResult } from "@/lib/parsers/report";
import { previewReport, submitReport } from "@/lib/report-api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function respondWith(body: string, status = 200): void {
  globalThis.fetch = Object.assign(async () => new Response(body, { status }), {
    preconnect: realFetch.preconnect,
  });
}

const payload = { reportId: "r1", title: "t", description: "d" };
const draft = { title: "t", description: "d", shareIdentifiers: false };

test("a preview with missing fields gets renderable defaults", () => {
  expect(parseReportPreview({ previewId: "p1", payload })).toEqual({
    previewId: "p1",
    expiresAt: 0,
    runId: null,
    signedIn: false,
    contactRequired: false,
    destination: "",
    title: "",
    description: "",
    bytes: 0,
    attachments: {
      environment: {
        cliVersion: "",
        installKind: "",
        os: "",
        arch: "",
        ci: false,
        signedIn: false,
      },
      run: null,
      logs: [],
      evidenceCount: 0,
      identifiersShared: false,
    },
    omitted: [],
    payload,
  });
});

test("a preview keeps extra fields and drops only unusable values", () => {
  const preview = parseReportPreview({
    previewId: "p1",
    future: true,
    omitted: ["code", 3],
    attachments: {
      run: { status: "failed", durationMs: "slow", stageCount: 2 },
      logs: [{ source: "worker", lines: 4 }, { lines: 9 }, null],
      readiness: { checks: 3, failing: "git" },
    },
    payload: { ...payload, extra: { kept: 1 } },
  });
  expect(preview).toMatchObject({ future: true });
  expect(preview.omitted).toEqual(["code"]);
  expect(preview.attachments.run).toEqual({ status: "failed", stageCount: 2, hasReason: false });
  expect(preview.attachments.logs).toEqual([
    { source: "worker", lines: 4, bytes: 0, truncated: false },
  ]);
  expect(preview.attachments.readiness).toEqual({ checks: 3, failing: [], warnings: 0 });
  expect(preview.payload).toEqual({ ...payload, extra: { kept: 1 } });
});

test.each([
  ["no preview id", { payload }],
  ["a mistyped preview id", { previewId: 5, payload }],
  ["no payload", { previewId: "p1" }],
  ["an incomplete payload", { previewId: "p1", payload: { reportId: "r1" } }],
  ["a non-object body", []],
])("a preview with %s is rejected", (_name, body) => {
  expect(() => parseReportPreview(body)).toThrow(UNEXPECTED_RESPONSE);
});

test("a 2xx preview body that is not JSON throws", async () => {
  respondWith("<html>proxy</html>");
  expect(previewReport(null, draft)).rejects.toThrow(UNEXPECTED_RESPONSE);
});

test("a failed preview keeps the server's message", async () => {
  respondWith('{"error":"run not found"}', 404);
  expect(previewReport(1, draft)).rejects.toThrow("run not found");
});

test("a sent result tolerates missing, mistyped and extra fields", () => {
  const expected = { status: "sent" as const, reportId: "", shortId: "", future: 1 };
  expect(parseReportSubmitResult({ status: "sent", url: 7, future: 1 })).toEqual(expected);
});

test("a saved result tolerates missing and mistyped fields", () => {
  expect(parseReportSubmitResult({ status: "saved", savedPath: 5 })).toEqual({
    status: "saved",
    error: "",
    authExpired: false,
    savedPath: "",
    retryCommand: "",
  });
});

test("a saved result resolves even on a failure status", async () => {
  respondWith('{"status":"saved","error":"offline","savedPath":"/r.json"}', 502);
  expect(await submitReport("p1")).toMatchObject({ status: "saved", error: "offline" });
});

test("a submit body without a known status throws", async () => {
  respondWith('{"status":"queued"}');
  expect(submitReport("p1")).rejects.toThrow("Send failed (HTTP 200)");
  respondWith('{"error":"preview expired"}', 410);
  expect(submitReport("p1")).rejects.toThrow("preview expired");
  respondWith("<html>proxy</html>");
  expect(submitReport("p1")).rejects.toThrow("Send failed (HTTP 200)");
});
