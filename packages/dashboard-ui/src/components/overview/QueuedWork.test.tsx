import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { cancelConfirmText, QueuedWork } from "@/components/overview/QueuedWork";
import { cancelTask, cancelTaskUrl } from "@/lib/api";
import type { CancelledTaskItem, QueuedWorkItem } from "@/lib/api";

const NOW = new Date(2026, 10, 18, 12, 0, 0).getTime();
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const adHoc: QueuedWorkItem = {
  id: "ad-hoc:1",
  kind: "ad-hoc",
  title: "Fix the flaky test",
  taskKey: "local-fix-the-flaky-test",
  repo: "backend",
  actor: "local:add",
  createdAt: NOW - 60_000,
  notBefore: NOW + 3_600_000,
};

const retry: QueuedWorkItem = {
  id: "retry:4",
  kind: "retry",
  title: "DEV-1 retry",
  taskKey: "DEV-1",
  createdAt: NOW - 30_000,
};

function render(props: { items: QueuedWorkItem[]; cancelled?: CancelledTaskItem[] }) {
  return renderToStaticMarkup(
    createElement(QueuedWork, { total: props.items.length, now: NOW, ...props }),
  );
}

test("offers Cancel only on pending ad-hoc rows and shows the deferred time", () => {
  const html = render({ items: [adHoc, retry] });
  expect(html.match(/Cancel task/g)).toHaveLength(1);
  expect(html).toContain("local-fix-the-flaky-test");
  expect(html).toContain("Eligible");
});

test("says why a claimed ad-hoc task is held and offers Cancel", () => {
  const held: QueuedWorkItem = { ...adHoc, notBefore: undefined };
  const reasons = [
    ["daily-cap", "Daily cap reached"],
    ["memory", "Waiting for free memory"],
    ["disk", "Waiting for free disk space"],
    ["repo", "Waiting for a slot"],
    ["global", "Waiting for a slot"],
  ] as const;
  for (const [waitingOn, reason] of reasons) {
    const html = render({ items: [{ ...held, waitingOn, message: "Held by the worker" }] });
    expect(html).toContain(reason);
    expect(html).toContain("<dt>Waiting</dt><dd>Held by the worker</dd>");
    expect(html).toContain("Cancel task");
  }
});

test("hides Cancel on a held row that is already cancelling", () => {
  const html = render({
    items: [{ ...adHoc, notBefore: undefined, waitingOn: "daily-cap", cancelling: true }],
  });
  expect(html).toContain("Cancelling");
  expect(html).not.toContain("Cancel task");
});

test("labels a held task of unknown origin as a task", () => {
  const html = render({ items: [{ ...retry, id: "tracker:job", kind: "tracker" }] });
  expect(html).toContain("<dt>Source</dt><dd>Task</dd>");
});

test("shows the ad-hoc prompt above the Cancel control", () => {
  const html = render({
    items: [{ ...adHoc, body: "Retry the **checkout** step.", bodyTruncated: true }],
  });
  expect(html).toContain('class="aq-prompt"');
  expect(html).toContain(">checkout</strong>");
  expect(html).toContain("Prompt shortened for display.");
  expect(html.indexOf("aq-prompt")).toBeLessThan(html.indexOf("Cancel task"));
});

test("shows the detailed host-memory reason for a PR job held by memory pressure", () => {
  const html = render({
    items: [
      {
        id: "pr-job:held",
        kind: "pr-job",
        title: "CI fix on acme/web#13",
        repo: "web",
        createdAt: NOW - 1_000,
        waitingOn: "memory",
        message: "Waiting for the host to have enough free memory",
        blockReason: "only 0.4 GB of host memory is available (need 3.2 GB)",
      },
    ],
  });
  expect(html).toContain("Waiting for the host to have enough free memory");
  expect(html).toContain("only 0.4 GB of host memory is available (need 3.2 GB)");
  expect(html).toContain("<dt>Memory</dt>");
});

test("shows which daily cap holds a PR job back", () => {
  const html = render({
    items: [
      {
        id: "pr-job:capped",
        kind: "pr-job",
        title: "Review feedback on acme/web#14",
        repo: "web",
        createdAt: NOW - 1_000,
        waitingOn: "daily-cap",
        message: "Waiting for the daily cap to reset at local midnight",
        blockReason:
          "daily cap reached: 20/20 runs (max_runs_per_day); new jobs wait until 00:00 local time",
      },
    ],
  });
  expect(html).toContain("Daily cap reached");
  expect(html).toContain("20/20 runs (max_runs_per_day)");
  expect(html).toContain("<dt>Daily cap</dt>");
});

test("shows that a ticket waits for an open pull request to be reviewed", () => {
  const html = render({
    items: [
      {
        id: "tracker::PROJ-42",
        kind: "tracker",
        title: "PROJ-42",
        taskKey: "PROJ-42",
        repo: "backend",
        createdAt: NOW - 1_000,
        waitingOn: "open-pr-limit",
        blockReason: "Waiting for review: 2 of 2 DevIntern pull requests are open (max_open_prs)",
      },
    ],
  });
  expect(html).toContain("Waiting for review");
  expect(html).toContain("<dt>Open pull requests</dt>");
  expect(html).toContain("2 of 2 DevIntern pull requests are open (max_open_prs)");
});

test("renders nothing, and no Cancel control, when nothing is queued or cancelled", () => {
  expect(render({ items: [] })).toBe("");
});

test("lists recently cancelled tasks with actor and reason, without Cancel controls", () => {
  const html = render({
    items: [],
    cancelled: [
      {
        id: "ad-hoc:2",
        taskKey: "local-dup",
        title: "Duplicate",
        repo: "backend",
        createdAt: NOW - 120_000,
        cancelledAt: NOW - 60_000,
        cancelledBy: "dashboard",
        cancelReason: "duplicate",
      },
    ],
  });
  expect(html).toContain("Nothing queued.");
  expect(html).toContain("Recently cancelled");
  expect(html).toContain("Cancelled from the dashboard");
  expect(html).toContain("duplicate");
  expect(html).not.toContain("Cancel task");
});

test("the confirmation names the task", () => {
  expect(cancelConfirmText(adHoc)).toContain("local-fix-the-flaky-test");
});

test("cancelTask posts same-origin JSON and maps outcomes", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(
      JSON.stringify({ taskKey: "local-a", outcome: "cancelled", message: "Cancelled local-a" }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  expect(await cancelTask("local-a")).toEqual({
    ok: true,
    outcome: "cancelled",
    message: "Cancelled local-a",
  });
  expect(calls[0]!.url).toBe(cancelTaskUrl("local-a"));
  expect(calls[0]!.init?.method).toBe("POST");

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        taskKey: "local-a",
        outcome: "already_started",
        message: "local-a already started; it was not cancelled",
      }),
      { status: 409 },
    )) as unknown as typeof fetch;
  expect(await cancelTask("local-a")).toEqual({
    ok: false,
    outcome: "already_started",
    error: "local-a already started; it was not cancelled",
  });
});

const blocked: QueuedWorkItem = {
  id: "ad-hoc:9",
  kind: "ad-hoc",
  title: "Recover from a tracker repo mismatch",
  taskKey: "local-onboarding-recover",
  repo: "backend",
  createdAt: NOW - 60_000,
  dependsOn: ["local-github-token-errors", "local-docs", "local-pruned"],
  dependencyMode: "stacked",
  dependencyState: "blocked",
  dependencyReason: "local-github-token-errors failed",
  stackedOn: "local-docs",
  dependencyLinks: [
    {
      key: "local-github-token-errors",
      status: "failed",
      latestRunId: 41,
      latestRunStatus: "abandoned",
      retryKind: "injected",
    },
    { key: "local-docs", status: "pending", queuedItemId: "ad-hoc:7" },
    { key: "local-pruned", status: "unknown" },
  ],
};

test("links each dependency to its latest run or queued row, with its status", () => {
  const html = render({ items: [blocked] });
  expect(html).toContain('href="#/runs/41"');
  expect(html).toMatch(/href="#\/runs\/41"[^>]*><code[^>]*>local-github-token-errors<\/code>/);
  expect(html).toMatch(
    />local-github-token-errors<\/code><\/a><span class="[^"]*text-danger">failed</,
  );
  expect(html).toMatch(/title="Show local-docs in the queue"><code[^>]*>local-docs</);
  expect(html).toContain(">stack base<");
  expect(html).toContain('id="aq-item-ad-hoc:9"');
  // The reason text stays for screen readers and older layouts.
  expect(html).toContain("Blocked: local-github-token-errors failed");
});

test("an unresolved dependency key shows as plain text marked unknown", () => {
  const html = render({ items: [blocked] });
  expect(html).toMatch(/<span><code[^>]*>local-pruned<\/code><\/span><span[^>]*>unknown</);
  expect(html).not.toMatch(/<a[^>]*><code[^>]*>local-pruned</);
});

test("offers the inline retry only for a dependency whose run can be retried", () => {
  const html = render({ items: [blocked] });
  expect(html.match(/data-dependency-retry=/g)).toHaveLength(1);
  expect(html).toContain('data-dependency-retry="local-github-token-errors"');
  expect(html).toContain(">Re-queue<");
});

test("falls back to plain dependency keys when the server sends no links", () => {
  const { dependencyLinks: _links, ...older } = blocked;
  const html = render({ items: [older] });
  expect(html).toContain("local-github-token-errors, local-docs, local-pruned (stacked)");
  expect(html).not.toContain("data-dependency-retry");
});

test("names the repo of a cross-repo dependency and notes it waits for the merge", () => {
  const html = render({
    items: [
      {
        ...blocked,
        dependsOn: ["local-lib", "local-docs"],
        dependencyState: "waiting",
        dependencyReason: "waiting for lib:local-lib PR #12 to merge",
        dependencyLinks: [
          { key: "local-lib", status: "done", repo: "lib", mode: "merged", latestRunId: 50 },
          { key: "local-docs", status: "pending", repo: "backend", queuedItemId: "ad-hoc:7" },
        ],
      },
    ],
  });
  expect(html).toMatch(/href="#\/runs\/50"[^>]*><code[^>]*>lib:local-lib<\/code>/);
  expect(html.match(/>waits for merge</g)).toHaveLength(1);
  expect(html).toMatch(/><code[^>]*>local-docs</);
  expect(html).toContain("Waiting: waiting for lib:local-lib PR #12 to merge");
});

test("queued rows use the stacked grid template in the narrow container query", async () => {
  const css = await Bun.file(new URL("../../views/overview.css", import.meta.url)).text();
  const narrow = css.slice(css.indexOf("@container (max-width: 540px)"));
  const rule = narrow.slice(0, narrow.indexOf("}") + 1);
  // The wide queued template outranks a bare `.aw-row`, so the query must match its selector.
  expect(rule).toContain(".aq-item > details > summary.aw-row {");
  expect(rule).toContain("grid-template-columns: minmax(0, 1fr) 4.75rem;");
});
