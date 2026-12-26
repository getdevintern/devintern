import { expect, test } from "bun:test";

import {
  parseHash,
  planHash,
  redirectHash,
  RUNS_HASH,
  runHash,
  runsHash,
  shareHash,
} from "@/lib/routes";

test("the landing hash is the overview", () => {
  expect(parseHash("")).toEqual({ view: "overview" });
  expect(parseHash("#/")).toEqual({ view: "overview" });
  expect(parseHash("#/no-such-page")).toEqual({ view: "overview" });
});

test("the runs list moved to #/runs and run detail still parses", () => {
  expect(parseHash(RUNS_HASH)).toEqual({ view: "runs" });
  expect(parseHash(runHash(42))).toEqual({ view: "run", id: 42 });
  expect(parseHash("#/runs/abc")).toEqual({ view: "overview" });
});

test("workspace and the existing sections parse", () => {
  expect(parseHash("#/workspace")).toEqual({ view: "workspace" });
  expect(parseHash("#/inbox")).toEqual({ view: "inbox" });
  expect(parseHash("#/automations")).toEqual({ view: "automations" });
  expect(parseHash("#/automations/needs%20space")).toEqual({
    view: "automation",
    id: "needs space",
  });
  expect(parseHash("#/automations/%E0%A4%A")).toEqual({ view: "automations" });
  expect(parseHash("#/prs")).toEqual({ view: "prs" });
  expect(parseHash("#/stats")).toEqual({ view: "stats" });
  expect(parseHash("#/logs")).toEqual({ view: "logs" });
});

test("the retired task activity page redirects to the overview", () => {
  expect(redirectHash("#/activity")).toBe("#/");
  expect(parseHash("#/activity")).toEqual({ view: "overview" });
  for (const current of ["", "#/", RUNS_HASH, runHash(7), "#/automations", "#/logs"]) {
    expect(redirectHash(current)).toBeNull();
  }
});

test("the share deep link opens Stats on one card and window", () => {
  expect(parseHash("#/stats?share=shipped&window=7d")).toEqual({
    view: "stats",
    share: { kind: "shipped", window: "7d" },
  });
  expect(parseHash("#/stats?window=all&share=agent-time")).toEqual({
    view: "stats",
    share: { kind: "agent-time", window: "all" },
  });
  expect(parseHash(shareHash({ kind: "agent-time", window: "90d" }))).toEqual({
    view: "stats",
    share: { kind: "agent-time", window: "90d" },
  });
});

test("invalid share params fall back to the plain Stats view", () => {
  expect(parseHash("#/stats?share=bogus&window=7d")).toEqual({ view: "stats" });
  expect(parseHash("#/stats?share=shipped&window=1y")).toEqual({ view: "stats" });
  expect(parseHash("#/stats?share=shipped")).toEqual({ view: "stats" });
  expect(parseHash("#/stats?")).toEqual({ view: "stats" });
});

test("plan hashes round-trip", () => {
  expect(parseHash("#/plans")).toEqual({ view: "plans" });
  expect(parseHash(planHash("plan_0123abcd"))).toEqual({ view: "plan", id: "plan_0123abcd" });
  expect(parseHash("#/plans/%E0%A4%A")).toEqual({ view: "plans" });
});

test("the runs list keeps filters and page in the hash", () => {
  const query = {
    status: "failed",
    origin: "scheduled",
    outcomeClass: "internal",
    page: 2,
  } as const;
  const hash = runsHash(query);

  expect(hash).toBe("#/runs?status=failed&origin=scheduled&class=internal&page=2");
  expect(parseHash(hash)).toEqual({ view: "runs", query });
});

test("default runs filters are omitted from the hash", () => {
  expect(runsHash({})).toBe(RUNS_HASH);
  expect(runsHash({ page: 1 })).toBe(RUNS_HASH);
  expect(runsHash({ status: "failed", page: 1 })).toBe("#/runs?status=failed");
});

test("unknown or invalid runs values are ignored", () => {
  expect(parseHash("#/runs?status=bogus&page=-1")).toEqual({ view: "runs" });
  expect(parseHash("#/runs?origin=all&class=&page=1.5&x=1")).toEqual({ view: "runs" });
  expect(parseHash("#/runs?page=1e30")).toEqual({ view: "runs" });
  expect(parseHash("#/runs?")).toEqual({ view: "runs" });
  expect(parseHash("#/runs?status=bogus&origin=task")).toEqual({
    view: "runs",
    query: { origin: "task" },
  });
});

test("a runs search term round-trips through the hash", () => {
  for (const search of ["fix login & signup #1222", "50%_off", "a+b=c?d", "überprüfen"]) {
    const query = { search, status: "failed", page: 2 } as const;
    expect(parseHash(runsHash(query))).toEqual({ view: "runs", query });
  }
  expect(runsHash({ search: "DEV-228" })).toBe("#/runs?q=DEV-228");
  expect(parseHash("#/runs?q=%20DEV-228%20")).toEqual({
    view: "runs",
    query: { search: "DEV-228" },
  });
});

test("blank and over-long runs search terms are ignored", () => {
  expect(runsHash({ search: "" })).toBe(RUNS_HASH);
  expect(parseHash("#/runs?q=%20")).toEqual({ view: "runs" });
  expect(parseHash(`#/runs?q=${"x".repeat(200)}`)).toEqual({
    view: "runs",
    query: { search: "x".repeat(200) },
  });
  expect(parseHash(`#/runs?q=${"x".repeat(201)}`)).toEqual({ view: "runs" });
});
