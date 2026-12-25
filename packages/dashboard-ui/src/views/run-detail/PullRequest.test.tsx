import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunDetailResponse, RunPullRequest, RunRecord } from "@/lib/api";
import { RunHeader } from "@/views/RunDetailView";

const DAY_MS = 86_400_000;
const REASON = "auto-merge left this PR for a person to review and merge on the code host";

const OPEN_PR: RunPullRequest = {
  provider: "github",
  instanceUrl: "https://github.com",
  repo: "acme/web",
  prNumber: 7,
  state: "open",
  title: "Fix the login",
  diffAvailable: true,
};
const CLOSED_PR: RunPullRequest = { ...OPEN_PR, state: "closed", diffAvailable: false };
const mergedPr = (): RunPullRequest => ({
  ...OPEN_PR,
  state: "merged",
  mergedAt: Date.now() - 2 * DAY_MS - 60_000,
});

const RETRY_STUB = {
  confirming: false,
  setConfirming: () => {},
  posting: false,
  feedback: null,
  setFeedback: () => {},
  handleRetry: async () => {},
};

function header(pr: RunPullRequest | undefined, overrides: Partial<RunRecord> = {}): string {
  const run: RunRecord = {
    id: 5,
    origin: "auto_merge",
    status: "escalated",
    repo: "acme/web",
    prNumber: 7,
    prUrl: "https://github.com/acme/web/pull/7",
    outcomeReason: "too many changed lines",
    startedAt: 1_800_000_000_000,
    finishedAt: 1_800_000_060_000,
    ...overrides,
  };
  const data: RunDetailResponse = {
    run,
    stages: [],
    retry: { eligible: false, reason: REASON, audit: [] },
    harnessLogs: [],
    artifacts: [],
    ...(pr ? { pr } : {}),
  };
  return renderToStaticMarkup(createElement(RunHeader, { data, retry: RETRY_STUB }));
}

describe("run header pull request", () => {
  afterEach(() => {
    delete import.meta.env.VITE_DASHBOARD_DEMO;
  });

  test("an escalated auto-merge run on an open PR shows title, state, diff and next step", () => {
    const html = header(OPEN_PR);
    expect(html).toContain("Fix the login");
    expect(html).toContain('data-pr-state="open"');
    expect(html).toContain("Open</span>");
    expect(html).toContain(
      'href="#/prs/diff?provider=github&amp;repo=acme%2Fweb&amp;number=7&amp;instance=https%3A%2F%2Fgithub.com"',
    );
    expect(html.indexOf("View diff")).toBeLessThan(html.indexOf("Open PR"));
    expect(html).toContain("too many changed lines");
    expect(html).toContain(REASON);
    expect(html).toContain("px-4 border-attention-border bg-attention-subtle");
    expect(html).not.toContain("data-settled-pr");
  });

  test.each(["failed", "escalated", "deferred"] as const)(
    "a %s follow-up run on a merged PR says so in a neutral panel",
    (status) => {
      const html = header(mergedPr(), { status });
      expect(html).toContain("Merged</span>");
      expect(html).toContain("This PR was merged 2d ago.");
      expect(html).toContain("rounded-lg border py-3 px-4 border-border bg-card");
      // The run's own badge and reason stay.
      expect(html).toContain(`</span>${status}</span>`);
      expect(html).toContain("too many changed lines");
    },
  );

  test("the banner of a classified run goes neutral with the panel", () => {
    const classified = { outcomeClass: "review_hold" } as const;
    expect(header(OPEN_PR, classified)).toContain("border-dashed bg-attention-subtle");
    const html = header(mergedPr(), classified);
    expect(html).not.toContain("border-dashed bg-attention-subtle");
    expect(html).not.toContain("review the PR and merge or close it");
    expect(html).toContain("Waiting on review");
    expect(html).toContain("too many changed lines");
  });

  test("a closed PR shows Closed and offers no diff", () => {
    const html = header(CLOSED_PR);
    expect(html).toContain("Closed</span>");
    expect(html).toContain("This PR was closed.");
    expect(html).not.toContain("View diff");
    expect(html).toContain("Open PR");
  });

  test("a merge without a recorded time has no age", () => {
    expect(header({ ...mergedPr(), mergedAt: undefined })).toContain("This PR was merged.");
  });

  test("a response without pr looks as before", () => {
    const html = header(undefined);
    expect(html).not.toContain("data-pr-state");
    expect(html).not.toContain("View diff");
    expect(html).not.toContain("data-settled-pr");
    expect(html).toContain("px-4 border-attention-border bg-attention-subtle");
    expect(html).toContain("Open PR");
  });

  test("a task run names its PR, keeps its own title and its panel", () => {
    const task = { origin: "task", taskKey: "DEV-7", taskTitle: "Own title" } as const;
    const html = header(mergedPr(), { ...task, status: "failed" });
    expect(html).toContain("PR #7</span>");
    expect(html).toContain("Merged</span>");
    expect(html).toContain("View diff");
    expect(html).toContain("Own title");
    expect(html).not.toContain("Fix the login");
    expect(html).not.toContain("data-settled-pr");
    expect(html).toContain("bg-danger-subtle");
  });

  test("the recorded demo shows the state but no diff link", () => {
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    const html = header(OPEN_PR);
    expect(html).toContain('data-pr-state="open"');
    expect(html).not.toContain("View diff");
  });
});
