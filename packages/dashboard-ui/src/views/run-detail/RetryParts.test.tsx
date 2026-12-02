import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RetryAuditEntry } from "@/lib/api";
import { newRetryResult, RetryAuditList, RetryFeedback, resultReasonLine } from "./RetryParts";

const BASE: RetryAuditEntry = {
  id: 1,
  runId: 40,
  taskKey: "PROJ-1931",
  actor: "local-dashboard",
  action: "triggered",
  createdAt: 1_780_000_000_000,
};

function renderList(entries: RetryAuditEntry[]): string {
  return renderToStaticMarkup(createElement(RetryAuditList, { entries }));
}

describe("RetryAuditList", () => {
  test("links the resulting run with its status and the first line of a non-success reason", () => {
    const html = renderList([
      {
        ...BASE,
        id: 2,
        resultRun: { id: 43, status: "succeeded", outcomeReason: "Opened PR #1", startedAt: 2 },
      },
      {
        ...BASE,
        resultRun: {
          id: 42,
          status: "deferred",
          outcomeReason: "Agent usage limit reached\nretrying later",
          startedAt: 1,
        },
      },
    ]);
    expect(html).toContain('href="#/runs/43"');
    expect(html).toContain('href="#/runs/42"');
    expect(html).toContain("Run #42");
    expect(html).toContain("deferred");
    expect(html).toContain("Agent usage limit reached");
    expect(html).not.toContain("retrying later");
    // Succeeded runs carry no reason line.
    expect(html).not.toContain("Opened PR #1");
    expect(html).not.toContain("waiting for the run to start");
  });

  test("shows the waiting text while the retry's run has not started", () => {
    const html = renderList([BASE]);
    expect(html).toContain("waiting for the run to start");
    expect(html).not.toContain("#/runs/");
  });

  test("a failed (spawn failure) entry shows no result", () => {
    const html = renderList([{ ...BASE, action: "failed", message: "entry point missing" }]);
    expect(html).toContain("entry point missing");
    expect(html).not.toContain("waiting for the run to start");
    expect(html).not.toContain("#/runs/");
  });
});

describe("RetryFeedback", () => {
  const result = { id: 77, status: "in_progress" as const, startedAt: 1 };

  test("links the resulting run once it exists", () => {
    const html = renderToStaticMarkup(
      createElement(RetryFeedback, {
        kind: "success",
        message: "A fresh run will appear in the run list shortly.",
        resultRun: result,
      }),
    );
    expect(html).toContain('href="#/runs/77"');
    expect(html).not.toContain("shortly");
  });

  test("keeps the message until then", () => {
    const html = renderToStaticMarkup(
      createElement(RetryFeedback, { kind: "success", message: "appear shortly" }),
    );
    expect(html).toContain("appear shortly");
  });
});

describe("newRetryResult", () => {
  const withResult: RetryAuditEntry = {
    ...BASE,
    id: 5,
    resultRun: { id: 9, status: "succeeded", startedAt: 1 },
  };

  test("ignores the newest entry when it predates the click", () => {
    expect(newRetryResult([withResult], 5)).toBeUndefined();
    expect(newRetryResult([withResult], undefined)).toBeUndefined();
  });

  test("returns the result of an entry added after the click", () => {
    expect(newRetryResult([withResult], 4)?.id).toBe(9);
    expect(newRetryResult([withResult], -1)?.id).toBe(9);
  });
});

describe("resultReasonLine", () => {
  test("is empty for succeeded runs and blank reasons", () => {
    expect(
      resultReasonLine({ id: 1, status: "succeeded", outcomeReason: "x", startedAt: 1 }),
    ).toBeUndefined();
    expect(
      resultReasonLine({ id: 1, status: "failed", outcomeReason: "  \nx", startedAt: 1 }),
    ).toBeUndefined();
  });
});
