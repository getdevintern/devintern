import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { NewerAttempt, RunDetailResponse, RunStatus } from "@/lib/api";
import { RunHeader } from "@/views/RunDetailView";
import { RetryConfirm } from "./RetryParts";

function attempt(overrides: Partial<NewerAttempt> = {}): NewerAttempt {
  return { id: 52, status: "succeeded", startedAt: 2, count: 1, ...overrides };
}

function header(status: RunStatus, newerAttempt?: NewerAttempt, confirming = false): string {
  const data: RunDetailResponse = {
    run: { id: 31, origin: "task", taskKey: "PRD-214", repo: "acme/web", status, startedAt: 1 },
    stages: [],
    retry: { eligible: status !== "succeeded", kind: "task", audit: [] },
    harnessLogs: [],
    artifacts: [],
    ...(newerAttempt ? { newerAttempt } : {}),
  };
  const retry = {
    confirming,
    setConfirming: () => {},
    posting: false,
    feedback: null,
    setFeedback: () => {},
    handleRetry: async () => {},
  };
  return renderToStaticMarkup(createElement(RunHeader, { data, retry }));
}

/** The opening tag of the header's Retry button. */
function retryButton(html: string): string {
  return (
    html.match(/<button[^>]*>(?:(?!<\/button>).)*Retry this run/)?.[0].split(">")[0] ?? "missing"
  );
}

describe("newer attempt line", () => {
  for (const status of ["failed", "escalated", "abandoned", "deferred"] as const) {
    test(`a ${status} run links the newer run and its PR`, () => {
      const html = header(status, attempt({ prNumber: 1890 }));
      expect(html).toContain("A newer attempt exists:");
      expect(html).toContain('href="#/runs/52"');
      expect(html).toContain('href="https://github.com/acme/web/pull/1890"');
      expect(html).toContain("succeeded");
    });
  }

  test("an in-progress newer attempt is phrased as such", () => {
    expect(header("failed", attempt({ id: 53, status: "in_progress" }))).toContain(
      "is in progress",
    );
  });

  test("no line without a newer attempt, or on a succeeded run", () => {
    expect(header("failed")).not.toContain("newer attempt");
    expect(header("succeeded", attempt())).not.toContain("newer attempt");
  });

  test("Retry stays available, non-primary only when the newest attempt succeeded or runs", () => {
    expect(retryButton(header("failed"))).toContain("bg-primary");
    expect(retryButton(header("failed", attempt({ status: "failed" })))).toContain("bg-primary");
    for (const status of ["succeeded", "in_progress"] as const) {
      const button = retryButton(header("failed", attempt({ status })));
      expect(button).not.toBe("missing");
      expect(button).not.toContain("bg-primary ");
      expect(button).toContain("border-border-strong");
    }
  });

  test("the header's confirm names the newer run", () => {
    expect(header("escalated", attempt(), true)).toContain("This work was already retried");
  });
});

describe("RetryConfirm", () => {
  const confirm = (newerAttempt?: NewerAttempt) =>
    renderToStaticMarkup(
      createElement(RetryConfirm, {
        taskKey: "PRD-214",
        newerAttempt,
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    ).replaceAll("<!-- -->", "");

  test("names a succeeded newer run and its PR", () => {
    const html = confirm(attempt({ prNumber: 1890 }));
    expect(html).toContain("This work was already retried");
    expect(html).toContain("Run #52");
    expect(html).toContain("succeeded (PR #1890)");
  });

  test("names an in-progress newer run", () => {
    expect(confirm(attempt({ status: "in_progress" }))).toContain("is in progress");
  });

  test("says nothing extra for a failed newer run or none", () => {
    expect(confirm(attempt({ status: "failed" }))).not.toContain("already retried");
    expect(confirm()).not.toContain("already retried");
  });
});
