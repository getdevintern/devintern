import { expect, test } from "bun:test";

import { mergeWaits, openPrCount, prName, waitingReasonParts } from "@/lib/plan-waits";
import type { PlanTaskView } from "@/lib/plans";

function done(localId: string, number: number, prState: "open" | "merged" | "closed" = "open") {
  return {
    localId,
    title: localId,
    repo: "web",
    dependsOn: [],
    taskKey: `local-${localId}`,
    status: "done",
    result: { outcome: "pr_opened", prUrl: `https://github.com/a/web/pull/${number}`, prState },
  } satisfies PlanTaskView;
}

function pending(
  localId: string,
  dependsOn: string[],
  waitingReason: string,
  overrides: Partial<PlanTaskView> = {},
): PlanTaskView {
  return {
    localId,
    title: localId,
    repo: "web",
    dependsOn,
    taskKey: `local-${localId}`,
    status: "pending",
    dependencyState: "waiting",
    waitingReason,
    ...overrides,
  };
}

const summary = (tasks: PlanTaskView[]) =>
  mergeWaits(tasks).map((wait) => [wait.task.localId, wait.waiting.map((task) => task.localId)]);

test("a merge wait names the task whose PR is open", () => {
  const tasks = [done("api", 1), pending("ui", ["api"], "local-api PR #1 not merged")];
  expect(summary(tasks)).toEqual([["api", ["ui"]]]);
});

test("a cross-repo merge wait is found", () => {
  const tasks = [
    { ...done("api", 1), repo: "backend" },
    pending("ui", ["api"], "waiting for backend:local-api PR #1 to merge"),
  ];
  expect(summary(tasks)).toEqual([["api", ["ui"]]]);
});

test("a stacked dependency that starts without a merge is not a wait", () => {
  // Mode from the repo's default, so the response does not say "stacked".
  const tasks = [
    done("api", 1),
    { ...done("db", 2), status: "running" as const, result: undefined },
    pending("ui", ["api", "db"], "local-db running"),
  ];
  expect(summary(tasks)).toEqual([]);
});

test("a failed or closed dependency is not a merge wait", () => {
  const failed = [
    { ...done("api", 1), status: "failed" as const },
    pending("ui", ["api"], "local-api failed", { blockedBy: ["api"] }),
  ];
  expect(summary(failed)).toEqual([]);
  const closed = [
    done("api", 1, "closed"),
    pending("ui", ["api"], "local-api PR #1 closed without merging", {
      dependencyState: "blocked",
    }),
  ];
  expect(summary(closed)).toEqual([]);
});

test("two tasks waiting for one PR list it once", () => {
  const tasks = [
    done("api", 1),
    pending("ui", ["api"], "local-api PR #1 not merged"),
    pending("docs", ["api"], "local-api PR #1 not merged"),
  ];
  expect(summary(tasks)).toEqual([["api", ["ui", "docs"]]]);
});

test("one task waiting for two PRs lists both", () => {
  const tasks = [
    done("api", 1),
    done("db", 2),
    pending(
      "ui",
      ["api", "db"],
      "2 dependencies unmerged (local-api PR #1, local-db PR #2); stacked mode waits until at most one remains unmerged",
    ),
  ];
  expect(summary(tasks)).toEqual([
    ["api", ["ui"]],
    ["db", ["ui"]],
  ]);
});

test("a dependency whose PR is already merged is not a wait", () => {
  const tasks = [done("api", 1, "merged"), pending("ui", ["api"], "local-api PR #1 not merged")];
  expect(summary(tasks)).toEqual([]);
});

test("a stacked dependency merged into its base waits for the base's PR", () => {
  // The gate names the base's key, which `ui` does not depend on directly.
  const tasks = [
    done("base", 1),
    { ...done("api", 2, "merged"), dependsOn: ["base"] },
    pending("ui", ["api"], "local-base PR #1 not merged"),
  ];
  expect(summary(tasks)).toEqual([["base", ["ui"]]]);
  expect(waitingReasonParts(tasks[2]!, tasks)).toEqual([
    { text: "base " },
    { text: "PR #1", prUrl: "https://github.com/a/web/pull/1" },
    { text: " not merged" },
  ]);
});

test("a PR without a recorded state counts as open, as the gate counts it", () => {
  const api = done("api", 1);
  const tasks = [
    { ...api, result: { ...api.result, prState: undefined } },
    pending("ui", ["api"], "local-api PR #1 not merged"),
  ];
  expect(summary(tasks)).toEqual([["api", ["ui"]]]);
});

test("a task key inside a branch name is left as it is", () => {
  const tasks = [done("api", 1), pending("ui", ["api"], "merged into feature/local-api")];
  expect(waitingReasonParts(tasks[1]!, tasks)).toEqual([{ text: "merged into feature/local-api" }]);
});

test("the reason uses plan-local ids and links the PR", () => {
  const tasks = [
    done("api", 1),
    { ...done("api-v2", 2), status: "running" as const, result: undefined },
    pending("ui", ["api", "api-v2"], "local-api-v2 running; local-api PR #1 not merged"),
  ];
  expect(waitingReasonParts(tasks[2]!, tasks)).toEqual([
    { text: "api-v2" },
    { text: " running; " },
    { text: "api " },
    { text: "PR #1", prUrl: "https://github.com/a/web/pull/1" },
    { text: " not merged" },
  ]);
});

test("open PRs are counted once each, and numbers come from any host's URL", () => {
  expect(openPrCount([done("a", 1), done("b", 1), done("c", 2, "merged")])).toBe(1);
  expect(prName("https://gitlab.com/a/b/-/merge_requests/7")).toBe("PR #7");
  expect(prName("https://example.com/review")).toBe("PR");
});
