import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  AgentPrsTable,
  AgentPrsView,
  groupPrsByRepo,
  MergedAgentPrsTable,
  sortOldestFirst,
  sortRecentlyMergedFirst,
} from "@/views/AgentPrsView";
import type { AgentPrRecord } from "@/lib/agent-prs";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function pr(overrides: Partial<AgentPrRecord> = {}): AgentPrRecord {
  return {
    repo: "acme/widgets",
    prNumber: 42,
    prUrl: "https://github.com/acme/widgets/pull/42",
    branch: "feature/dev-1",
    taskKey: "DEV-1",
    ticketUrl: "https://acme.atlassian.net/browse/DEV-1",
    createdAt: NOW - 3 * HOUR,
    updatedAt: NOW - HOUR,
    ...overrides,
  };
}

test("each open PR links to GitHub with branch, ticket, and age", () => {
  const html = renderToStaticMarkup(createElement(AgentPrsTable, { prs: [pr()], now: NOW }));

  expect(html).toContain("acme/widgets");
  expect(html).toContain("#42");
  expect(html).toContain('href="https://github.com/acme/widgets/pull/42"');
  expect(html).toContain("feature/dev-1");
  expect(html).toContain("DEV-1");
  expect(html).toContain('href="https://acme.atlassian.net/browse/DEV-1"');
  expect(html).toContain("3h");
});

test("missing branch or ticket metadata degrades to a dash", () => {
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, {
      prs: [pr({ branch: undefined, taskKey: undefined, ticketUrl: undefined })],
      now: NOW,
    }),
  );

  expect(html).toContain("#42");
  expect(html).not.toContain("feature/dev-1");
  expect(html).not.toContain("atlassian.net");
});

test("multiple PRs render one row each", () => {
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, {
      prs: [pr(), pr({ prNumber: 43, prUrl: "https://github.com/acme/widgets/pull/43" })],
      now: NOW,
    }),
  );

  expect(html).toContain("#42");
  expect(html).toContain("#43");
  expect(html).toContain("2</span> open PRs awaiting review");
});

test("oldest-waiting PR sorts first and stale ones are counted", () => {
  const old = pr({ prNumber: 7, createdAt: NOW - 9 * 24 * HOUR });
  const fresh = pr({ prNumber: 8 });
  expect(sortOldestFirst([fresh, old]).map((p) => p.prNumber)).toEqual([7, 8]);

  const html = renderToStaticMarkup(createElement(AgentPrsTable, { prs: [fresh, old], now: NOW }));
  expect(html).toContain("1 waiting over 7 days");
});

test("PRs are grouped by repo, led by the repo with the first-sorted PR", () => {
  const prs = [
    pr({ repo: "acme/api", prNumber: 1, prUrl: "u1", createdAt: NOW - HOUR }),
    pr({ prNumber: 2, prUrl: "u2", createdAt: NOW - 5 * HOUR }),
    pr({ repo: "acme/api", prNumber: 3, prUrl: "u3", createdAt: NOW - 3 * HOUR }),
    pr({ prNumber: 4, prUrl: "u4", createdAt: NOW - 2 * HOUR }),
  ];
  expect(
    groupPrsByRepo(sortOldestFirst(prs)).map((g) => [g.repo, g.prs.map((p) => p.prNumber)]),
  ).toEqual([
    ["acme/widgets", [2, 4]],
    ["acme/api", [3, 1]],
  ]);

  const html = renderToStaticMarkup(createElement(AgentPrsTable, { prs, now: NOW }));
  expect(html.match(/role="rowgroup"/g)).toHaveLength(2);
  expect(html.match(/2 pull requests/g)).toHaveLength(2);
  expect(html.indexOf("#4")).toBeLessThan(html.indexOf('title="acme/api"'));
});

test("the same repo path on two code hosts stays in separate groups", () => {
  const groups = groupPrsByRepo([pr({ provider: "github" }), pr({ provider: "gitlab" })]);
  expect(groups).toHaveLength(2);
});

test("merged PRs render newest merge first with the merge age", () => {
  const older = pr({ prNumber: 5, mergedAt: NOW - 2 * 24 * HOUR });
  const newer = pr({ prNumber: 6, mergedAt: NOW - 2 * HOUR });
  expect(sortRecentlyMergedFirst([older, newer]).map((p) => p.prNumber)).toEqual([6, 5]);

  const html = renderToStaticMarkup(
    createElement(MergedAgentPrsTable, { prs: [older, newer], now: NOW }),
  );
  expect(html).toContain("2</span> recently merged PRs");
  expect(html).toContain("Merged");
  expect(html.indexOf("#6")).toBeLessThan(html.indexOf("#5"));
  expect(html).toContain("2h");
  expect(html).not.toContain("awaiting review");
});

test("AgentPrsView renders the Open/Merged switch", () => {
  const html = renderToStaticMarkup(createElement(AgentPrsView));
  expect(html).toContain("Open");
  expect(html).toContain("Merged");
});

test("an open PR with a run shows its latest verdict linked to the run", () => {
  const reason = "src/auth.ts matches deny pattern src/auth*";
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, {
      prs: [
        pr({
          taskKey: undefined,
          ticketUrl: undefined,
          latestRun: {
            id: 314,
            origin: "auto_merge",
            status: "escalated",
            outcomeReason: reason,
            startedAt: NOW - HOUR,
            finishedAt: NOW - HOUR + 5_000,
          },
        }),
      ],
      now: NOW,
    }),
  );

  expect(html).toContain("Last activity");
  expect(html).toContain('href="#/runs/314"');
  expect(html).toContain("Auto-merge");
  expect(html).toContain(">escalated<");
  expect(html).toContain(`title="${reason}"`);
  expect(html).toContain(`<span class="prs-run-reason">${reason}</span>`);
});

test("a successful follow-up run renders a different badge and no reason line", () => {
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, {
      prs: [
        pr({ latestRun: { id: 9, origin: "ci_fix", status: "succeeded", startedAt: NOW - HOUR } }),
      ],
      now: NOW,
    }),
  );

  expect(html).toContain('href="#/runs/9"');
  expect(html).toContain("CI fix");
  expect(html).toContain(">succeeded<");
  expect(html).not.toContain(">escalated<");
  expect(html).not.toContain("prs-run-reason");
});

test("a PR without a run has no run link", () => {
  const html = renderToStaticMarkup(createElement(AgentPrsTable, { prs: [pr()], now: NOW }));

  expect(html).not.toContain("#/runs/");
  expect(html).toContain("prs-run-empty");
});

test("a titled PR leads with its title as the PR link and keeps the details", () => {
  const prs = [pr({ title: "Fix the login redirect", mergedAt: NOW - HOUR })];
  for (const table of [AgentPrsTable, MergedAgentPrsTable]) {
    const html = renderToStaticMarkup(createElement(table, { prs, now: NOW }));
    expect(html).toContain("prs-item-titled");
    expect(html.indexOf("Fix the login redirect")).toBeLessThan(html.indexOf("#42"));
    expect(html.match(/href="https:\/\/github\.com\/acme\/widgets\/pull\/42"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="View diff of acme/widgets #42"');
    expect(html).toContain('href="https://acme.atlassian.net/browse/DEV-1"');
    expect(html).toContain('aria-label="Copy branch feature/dev-1"');
  }
});

test("a PR without a title keeps the number as its link, with no placeholder", () => {
  const html = renderToStaticMarkup(createElement(AgentPrsTable, { prs: [pr()], now: NOW }));
  expect(html).not.toContain("prs-item-titled");
  expect(html).not.toContain("prs-title-link");
  expect(html).toContain('class="prs-pr-link"');
});

test("a very long title stays complete in the link's text", () => {
  const title = `Explain ${"unbroken".repeat(18)} end`;
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, { prs: [pr({ title })], now: NOW }),
  );
  expect(html).toContain(`title="${title}"`);
  expect(html).toContain(`>${title}<span class="sr-only"> (acme/widgets #42)</span></a>`);
});
