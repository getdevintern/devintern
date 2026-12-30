/** A trial's run page: running, changed, without changes and failed, by access level, and in the demo. */

import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { PACKS } from "@/components/overview/advisor-fixtures.test-helpers";
import { AccessProvider } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { RunDetailResponse, RunRecord, TaskArtifactFile } from "@/lib/api";
import { AUTOMATION_PACKS_URL } from "@/lib/api-automation-packs";
import { RunDetailView } from "@/views/RunDetailView";

const PATCH = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-one\n+two\n";
const ADD_PACK = { packId: "dependency-security", repo: "api", schedule: "15 6 * * 2" };
const NONE = "The trial changed no files.\n";

let page: AssistantHarness;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;
afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  await page.close();
});

const artifact = (key: string, extra: Partial<TaskArtifactFile> = {}): TaskArtifactFile => ({
  id: `id-${key}`,
  key,
  name: key,
  title: key,
  kind: "report",
  mediaType: "text/plain",
  step: "trial",
  iteration: 1,
  createdAt: 1,
  size: 1,
  available: true,
  ...extra,
});

interface Setup {
  run?: Partial<RunRecord>;
  diff?: string;
  storedReport?: string;
  stageReport?: string;
  detail?: Partial<RunDetailResponse>;
  level?: AccessLevel;
}

async function mount({
  run,
  diff,
  storedReport,
  stageReport,
  detail,
  level = "admin",
}: Setup = {}): Promise<AssistantHarness> {
  const contents: Record<string, string | undefined> = {
    "id-trial-diff": diff,
    "id-trial-report": storedReport,
  };
  let addPack: RunDetailResponse["addPack"] = ADD_PACK;
  const body = (): RunDetailResponse => ({
    run: {
      id: 7,
      origin: "manual",
      trial: true,
      automationId: "dependency-security",
      repo: "api",
      status: "succeeded",
      startedAt: 1_800_000_000_000,
      finishedAt: 1_800_000_600_000,
      ...run,
    },
    stages: stageReport
      ? [
          {
            id: 1,
            runId: 7,
            stage: "implementation",
            status: "succeeded",
            detail: JSON.stringify({ report: stageReport }),
            createdAt: 1,
          },
        ]
      : [],
    retry: { eligible: false, audit: [] },
    harnessLogs: [],
    artifacts: [
      ...(diff === undefined ? [] : [artifact("trial-diff")]),
      ...(storedReport === undefined ? [] : [artifact("trial-report")]),
    ],
    addPack,
    ...detail,
  });
  page = new AssistantHarness((url, init) => {
    if (init?.method === "POST") {
      addPack = undefined;
      return Response.json(
        { automationId: "ds", repo: "api", nextRunAt: 1, reload: "applied", message: "" },
        { status: 201 },
      );
    }
    if (url === "/api/runs/7") return Response.json(body());
    const content = contents[url.split("/").at(-1) ?? ""];
    if (content !== undefined) return Response.json({ name: "x", content, truncated: false });
    if (url === AUTOMATION_PACKS_URL) return Response.json(PACKS);
    if (url.startsWith(AUTOMATION_PACKS_URL)) {
      return Response.json({ nextRunAt: 1_800_000_000_000, timeZone: "UTC" });
    }
    return new Response("{}", { status: 404 });
  });
  page.window.matchMedia = (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as never;
  const me = { caller: { kind: "local" as const }, level };
  await page.render(
    createElement(AccessProvider, { value: me }, createElement(RunDetailView, { runId: 7 })),
  );
  await page.settle();
  return page;
}

const text = (h: AssistantHarness) => h.body.textContent ?? "";
const dialog = (h: AssistantHarness) => h.body.querySelector('[role="dialog"]');

describe("a trial", () => {
  test("says when a file is missing from a diff that was not cut", async () => {
    const h = await mount({ diff: `[The trial changed 2 files.]\n\n${PATCH}` });
    expect(text(h)).toContain("1 of 2 files are not listed.");
    expect(text(h)).not.toContain("too large");
  });

  test("with changes shows the report, then the diff in the diff view", async () => {
    const h = await mount({ diff: PATCH, stageReport: "Upgraded one package.\n\nDetails." });
    await h.waitFor(() => h.body.querySelector(".prd-file") !== null);
    expect(text(h)).toContain("Trial run: nothing was pushed");
    expect(text(h)).toContain("1 changed file");
    const order = [...h.body.querySelectorAll("h3")].map((el) => el.id);
    expect(order.indexOf("rd-result-heading")).toBeGreaterThan(order.indexOf("rd-trial-title"));
    expect(order.indexOf("rd-trial-diff")).toBe(order.indexOf("rd-result-heading") + 1);
    // There is no automation page to open before the pack is added.
    expect(h.body.querySelector('a[href="#/automations/dependency-security"]')).toBeNull();
  });

  test("is added with the repository and schedule it was tried with", async () => {
    const h = await mount({ diff: NONE });
    await h.click(h.button("Add automation"));
    await h.waitFor(() => dialog(h)?.textContent?.includes("Next run:") ?? false);
    expect(dialog(h)?.textContent).toContain("Add “Dependency security” to api");
    expect(h.button("Try it once", dialog(h)!)).toBeNull();
    await h.click(h.button("Add automation", dialog(h)!));
    await h.settle();
    expect(h.writes()).toEqual([{ url: "/api/automations", method: "POST", body: ADD_PACK }]);
    await h.click(h.button("Close", dialog(h)!));
    await h.settle();
    expect(h.button("Add automation")).toBeNull();
    expect(text(h)).toContain("No pull request was opened");
  });

  test("without changes says so and still offers to add the automation", async () => {
    const h = await mount({ diff: NONE });
    expect(text(h)).toContain("This trial found nothing to change.");
    expect(text(h)).toContain("You can still add the automation");
    expect(h.button("Add automation")?.disabled).toBe(false);
    expect(h.body.querySelector(".prd-file")).toBeNull();
  });

  test("that is running promises the result and offers nothing yet", async () => {
    const h = await mount({ run: { status: "in_progress", finishedAt: undefined } });
    expect(text(h)).toContain("Trial run: nothing will be pushed");
    expect(h.button("Add automation")).toBeNull();
    expect(h.body.querySelector("#rd-trial-diff")).toBeNull();
  });

  test("that failed shows the report and diff it left", async () => {
    const h = await mount({
      run: { status: "failed", outcomeReason: "Tests failed" },
      diff: PATCH,
      storedReport: "## What changed\n\nHalf of the upgrade.",
    });
    await h.waitFor(() => h.body.querySelector(".prd-file") !== null);
    expect(h.body.querySelector("#rd-result-body")?.textContent).toContain("Half of the upgrade.");
    expect(text(h)).toContain("Tests failed");
    expect(h.button("Add automation")).not.toBeNull();
  });

  test.each([
    [{ run: { status: "failed" as const }, diff: NONE }, "stopped without changing any files"],
    [{ run: { status: "failed" as const } }, "ended before a diff was recorded"],
    [{ run: { repo: undefined } }, "works without a repository"],
    [{ diff: "The diff could not be read: bad object\n" }, "could not be read: bad object"],
    [{ detail: { artifacts: [artifact("trial-diff", { available: false })] } }, "no longer stored"],
  ])("explains a missing diff (%#)", async (setup, message) => {
    const h = await mount(setup);
    expect(text(h)).toContain(message);
    expect(text(h)).not.toContain("found nothing to change");
  });
});

test("adding needs admin", async () => {
  const limits = {
    act: "Needs admin access on this worker: ",
    read: "Read-only from this device: ",
  };
  for (const level of ["act", "read"] as const) {
    const h = await mount({ diff: NONE, level });
    expect(h.button("Add automation")?.disabled).toBe(true);
    expect(h.button("Add automation")?.title).toStartWith(limits[level]);
    if (level === "act") await h.close();
  }
});

test("the demo shows the result without a button", async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = "1";
  const h = await mount({ diff: PATCH });
  await h.waitFor(() => h.body.querySelector(".prd-file") !== null);
  expect(text(h)).toContain("Trial run: nothing was pushed");
  expect(h.button("Add automation")).toBeNull();
});

test("any other run has none of it", async () => {
  const h = await mount({ run: { trial: undefined }, detail: { addPack: undefined }, diff: PATCH });
  expect(text(h)).not.toContain("Trial run");
  expect(h.body.querySelector("#rd-trial-diff")).toBeNull();
});
