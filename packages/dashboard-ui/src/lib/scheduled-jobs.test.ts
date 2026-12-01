import { expect, test } from "bun:test";

import { runMatchesFilter, scheduledJobRunsUrl } from "@/lib/api";
import type { RunRecord } from "@/lib/api";
import {
  AUTO_MERGE_JOB_ID,
  CONFLICT_RESOLUTION_JOB_ID,
  jobKindLabel,
  jobSummary,
  promptPreview,
  runFilterForJobId,
} from "@/lib/scheduled-jobs";

test("run filters mirror the worker's job ids", () => {
  expect(runFilterForJobId("nightly")).toEqual({ automationId: "nightly" });
  expect(runFilterForJobId("estimation:groom")).toEqual({
    automationId: "groom",
    origin: "estimate",
  });
  expect(runFilterForJobId(CONFLICT_RESOLUTION_JOB_ID)).toEqual({ origin: "conflict_resolution" });
  expect(runFilterForJobId(AUTO_MERGE_JOB_ID)).toEqual({ origin: "auto_merge" });
  expect(jobKindLabel("auto_merge")).toBe("Auto-merge");
});

test("run filter builds the runs URL and matches runs client-side", () => {
  expect(scheduledJobRunsUrl({ automationId: "groom", origin: "estimate" }, 5)).toBe(
    "/api/runs?limit=5&automationId=groom&origin=estimate",
  );
  const run: RunRecord = {
    id: 1,
    origin: "scheduled",
    status: "succeeded",
    startedAt: 0,
    automationId: "groom",
  };
  expect(runMatchesFilter(run, { automationId: "groom" })).toBe(true);
  expect(runMatchesFilter(run, { automationId: "groom", origin: "estimate" })).toBe(false);
});

test("prompt previews drop markdown markers", () => {
  expect(promptPreview("\n## Release `@acme/code` **now**\nmore")).toBe("Release @acme/code now");
  expect(promptPreview("- see [docs](https://x.dev)")).toBe("see docs");
});

test("job summaries: first prompt line, or the estimation query", () => {
  expect(jobSummary({ prompt: "# Triage\nthen more" })).toBe("Triage");
  expect(jobSummary({ kind: "conflict_resolution", prompt: "Rebases PRs.\nDetails" })).toBe(
    "Rebases PRs.",
  );
  expect(jobSummary({ kind: "estimation", prompt: "", query: " project = DEV " })).toBe(
    "project = DEV",
  );
  expect(jobSummary({ kind: "estimation", prompt: "" })).toBe("");
});
