/** "Try it once": from the dialog that adds a pack, and for configured automations. */

import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import type { ReactElement } from "react";

import { AddPackDialog } from "@/components/AddPackDialog";
import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { PACKS } from "@/components/overview/advisor-fixtures.test-helpers";
import { TryAutomationButton } from "@/components/TryAutomation";
import { AccessProvider } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { AutomationSchedule } from "@/lib/api";
import { AUTOMATION_PACKS_URL } from "@/lib/api-automation-packs";

const NO_WORKER = "The worker is not running. Start it with `devintern worker`.";

let page: AssistantHarness;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;
afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  await page.close();
});

interface Setup {
  level?: AccessLevel;
  unavailable?: string;
  /** Answer of the trial route. */
  answer?: () => Response | Promise<Response>;
  /** Repository of the run the trial becomes. */
  repo?: string;
}

async function mount(
  element: ReactElement,
  {
    level = "admin",
    unavailable,
    answer = () => Response.json({ status: "triggered" }, { status: 202 }),
    repo = "web",
  }: Setup = {},
): Promise<AssistantHarness> {
  let started = false;
  const trial = (id: number, inRepo: string) => ({ id, trial: true, repo: inRepo });
  page = new AssistantHarness((url, init) => {
    if (init?.method === "POST") {
      started = true;
      return answer();
    }
    if (url.startsWith("/api/runs?")) {
      const old = [{ id: 4, repo: "web" }, trial(3, "web")];
      return Response.json({ runs: started ? [trial(9, "other"), trial(8, repo), ...old] : old });
    }
    if (url === AUTOMATION_PACKS_URL) {
      return Response.json({
        ...PACKS,
        ...(unavailable ? { trialsUnavailable: unavailable } : {}),
      });
    }
    return Response.json({ nextRunAt: Date.now() + 90_000_000, timeZone: "UTC" });
  });
  const me = { caller: { kind: "local" as const }, level };
  await page.render(createElement(AccessProvider, { value: me }, element));
  await page.settle();
  return page;
}

const dialog = (h: AssistantHarness) => h.body.querySelector('[role="dialog"]')!;

describe("in the dialog that adds a pack", () => {
  const target = { packId: "dependency-security", repo: "web", schedule: "15 6 * * 2" };
  const element = createElement(AddPackDialog, { target, returnFocusId: "x", onClose: () => {} });

  test("says what a trial does, sends the repository and schedule, and links to the run", async () => {
    const h = await mount(element);
    expect(dialog(h).textContent).toContain("uses your subscription like any run");
    expect(dialog(h).textContent).toContain("no pull request is opened");
    await h.waitFor(() => dialog(h).textContent?.includes("Next run:") ?? false);
    await h.click(h.button("Try it once"));
    await h.settle();
    expect(h.writes()).toEqual([
      {
        url: "/api/automations/dependency-security/trial",
        method: "POST",
        body: { repo: "web", schedule: "15 6 * * 2" },
      },
    ]);
    expect(dialog(h).textContent).toContain("Trial started");
    // Not the older trial, and not the newer one in another repository.
    expect(dialog(h).querySelector("a")?.getAttribute("href")).toBe("#/runs/8");
  });

  test("while it waits for a slot, the dialog can be closed but nothing sent twice", async () => {
    let release: (response: Response) => void = () => {};
    const answer = () => new Promise<Response>((resolve) => (release = resolve));
    const h = await mount(element, { answer });
    await h.click(h.button("Try it once"));
    await h.settle();
    expect(dialog(h).textContent).toContain("it begins when a slot is free");
    expect(h.button("Starting…")?.disabled).toBe(true);
    expect(h.button("Add automation")?.disabled).toBe(true);
    expect(h.button("Close")?.disabled).toBe(false);
    release(Response.json({}, { status: 202 }));
    await h.settle();
    expect(dialog(h).textContent).toContain("Trial started");
  });

  test("a refusal is shown and leaves both buttons usable", async () => {
    const h = await mount(element, {
      answer: () => Response.json({ error: "already running" }, { status: 409 }),
    });
    await h.click(h.button("Try it once"));
    await h.settle();
    expect(dialog(h).querySelector('[role="alert"]')?.textContent).toBe("already running");
    expect(h.button("Try it once")?.disabled).toBe(false);
    expect(h.button("Add automation")?.disabled).toBe(false);
  });

  test("a lost connection does not claim that nothing started", async () => {
    const h = await mount(element, { answer: () => Promise.reject(new Error("network")) });
    await h.click(h.button("Try it once"));
    await h.settle();
    expect(dialog(h).querySelector('[role="alert"]')?.textContent).toContain("may still start");
  });

  test("without a worker the reason replaces the button, and adding still works", async () => {
    const h = await mount(element, { unavailable: NO_WORKER });
    expect(dialog(h).textContent).toContain("The worker is not running.");
    expect(h.button("Try it once")).toBeNull();
    expect(h.button("Add automation")?.disabled).toBe(false);
  });

  test("act may try but not add; read may do neither", async () => {
    const h = await mount(element, { level: "act" });
    expect(dialog(h).textContent).toContain("Try “Dependency security” in web");
    expect(h.button("Try it once")?.disabled).toBe(false);
    expect(h.button("Add automation")?.disabled).toBe(true);
    await h.close();
    const reader = await mount(element, { level: "read" });
    expect(reader.button("Try it once")?.disabled).toBe(true);
    expect(reader.button("Add automation")?.disabled).toBe(true);
  });
});

describe("for a configured automation", () => {
  const button = (overrides: Partial<AutomationSchedule> = {}) =>
    createElement(TryAutomationButton, {
      automation: { id: "nightly", enabled: false, repo: "web", prompt: "Tidy.", ...overrides },
    });

  test("a disabled one can be tried, after a dialog that says what happens", async () => {
    const h = await mount(button());
    await h.click(h.button("Try nightly once"));
    await h.settle();
    expect(h.writes()).toEqual([]);
    expect(dialog(h).textContent).toContain("no pull request is opened");
    await h.click(h.button("Try it once", dialog(h)));
    await h.settle();
    expect(h.writes()).toEqual([
      { url: "/api/automations/nightly/trial", method: "POST", body: {} },
    ]);
    expect(dialog(h).querySelector("a")?.getAttribute("href")).toMatch(/^#\/runs\/\d+$/);
  });

  test("without a worker the dialog explains it and has nothing to start", async () => {
    const h = await mount(button(), { unavailable: NO_WORKER });
    await h.click(h.button("Try nightly once"));
    await h.settle();
    expect(dialog(h).textContent).toContain("The worker is not running.");
    expect(h.button("Try it once", dialog(h))).toBeNull();
  });

  test("needs act, and no occurrence in flight", async () => {
    const h = await mount(button(), { level: "read" });
    expect(h.button("Try nightly once")?.disabled).toBe(true);
    await h.close();
    const activity = { state: "running" as const, since: 1, trigger: "trial" as const };
    const busy = await mount(button({ activity }));
    expect(busy.button("Try nightly once")?.disabled).toBe(true);
  });

  test("other job types and the demo have no button", async () => {
    const h = await mount(button({ kind: "estimation" }));
    expect(h.body.querySelector("button")).toBeNull();
    await h.close();
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    expect((await mount(button())).body.querySelector("button")).toBeNull();
  });
});
