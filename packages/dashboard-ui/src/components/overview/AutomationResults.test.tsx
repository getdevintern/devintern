/**
 * Results of added automations on the Overview (the line, its link, access,
 * dismissing and reopening), and Pause on a finding about an automation
 * without results.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { ADVISOR_SECTION_ID } from "@/components/overview/focus";
import { AccessProvider } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import { ADVISOR_URL } from "@/lib/api-advisor";
import type { AdvisorResponse, AutomationResult } from "@/lib/api-advisor";

import {
  DISMISSED_FINDING,
  finding,
  INFO_FINDING,
  NOW,
  opportunity,
  report,
} from "./advisor-fixtures.test-helpers";
import { AdvisorPanel } from "./AdvisorSection";

const ADMIN: AccessMe = { caller: { kind: "local" }, level: "admin" };
const remote = (level: "read" | "act"): AccessMe => ({
  caller: { kind: "tailscale", login: "a@x.io", name: "A" },
  level,
  pageChatLevel: "act",
});
const result = (overrides: Partial<AutomationResult> = {}): AutomationResult => ({
  key: "automation-result:docs-drift",
  status: "open",
  automationId: "docs-drift",
  title: "Docs drift on web-app",
  detail: "3 PRs merged, 1 open",
  addedAt: new Date(2026, 11, 2, 12).getTime(),
  ...overrides,
});
const PAUSED = {
  automationId: "retro",
  reload: "applied",
  message: "workspace.toml written; the running worker applied it.",
};

let page: AssistantHarness;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;
afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  await page.close();
});

async function mount(
  answer: AdvisorResponse | (() => AdvisorResponse),
  { me = ADMIN, write = () => Response.json({}) }: { me?: AccessMe; write?: () => Response } = {},
): Promise<AssistantHarness> {
  page = new AssistantHarness((url, init) => {
    if (init?.method === "POST") return write();
    if (url !== ADVISOR_URL) return new Response("{}", { status: 404 });
    return Response.json(typeof answer === "function" ? answer() : answer);
  });
  await page.render(
    createElement(AccessProvider, { value: me }, createElement(AdvisorPanel, { now: NOW })),
  );
  return page;
}

const row = (h: AssistantHarness) => h.body.querySelector("[data-result-key]");
const dialog = (h: AssistantHarness) => h.body.querySelector('[role="dialog"]');
const notice = (h: AssistantHarness) => h.body.querySelector('[role="status"]')?.textContent;
const option = (h: AssistantHarness, label: string) =>
  [...h.body.querySelectorAll('[data-slot="toggle-group-item"]')].find((el) =>
    el.textContent?.startsWith(label),
  );

describe("results", () => {
  test("are one line each, below the suggestions, and link to the automation", async () => {
    const h = await mount(report({ opportunities: [opportunity()], results: [result()] }));
    expect(row(h)?.querySelector("p")?.textContent).toBe(
      "Docs drift on web-app: 3 PRs merged, 1 open, since 2 December",
    );
    expect(row(h)?.querySelector("a")?.getAttribute("href")).toBe("#/automations/docs-drift");
    expect([...h.body.querySelectorAll("section h3[id]")].map((el) => el.textContent)).toEqual([
      "Worth trying",
      "Results of added automations",
    ]);
  });

  test("nothing is shown without any, or from an older server", async () => {
    expect(row(await mount(report({ results: [] })))).toBeNull();
    await page.close();
    const h = await mount(report());
    expect(h.body.textContent).not.toContain("Results of added automations");
  });

  test("dismissing needs act and is not offered in the demo", async () => {
    const answer = report({ results: [result()] });
    expect((await mount(answer, { me: remote("act") })).button(/^Dismiss: Docs/)).not.toBeNull();
    await page.close();
    expect((await mount(answer, { me: remote("read") })).button(/^Dismiss: Docs/)).toBeNull();
    await page.close();
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    expect((await mount(answer)).button(/^Dismiss: Docs/)).toBeNull();
  });

  test("a dismissed one moves behind the filter and can be reopened", async () => {
    let status: "open" | "dismissed" = "open";
    const h = await mount(() => report({ results: [result({ status })] }), {
      write: () => {
        status = status === "open" ? "dismissed" : "open";
        return Response.json({ result: result({ status }) });
      },
    });
    await h.click(h.button(/^Dismiss: Docs/));
    expect(dialog(h)?.textContent).toContain("is not shown again.");
    await h.click(h.button("Dismiss result"));
    await h.settle();
    expect(h.writes()[0]?.url).toBe("/api/advisor/findings/automation-result%3Adocs-drift/dismiss");
    expect(row(h)).toBeNull();
    await h.click(option(h, "Dismissed (1)"));
    expect(h.body.textContent).not.toContain("No dismissed findings");
    await h.click(h.button(/^Reopen: Docs/));
    await h.settle();
    expect(notice(h)).toBe("Reopened “Docs drift on web-app”.");
  });
});

describe("Pause", () => {
  test("is offered on an open finding without results only, and needs admin", async () => {
    const answer = report({ findings: [finding(), INFO_FINDING, DISMISSED_FINDING] });
    const h = await mount(answer);
    expect(h.button(/^Pause: Automation "retro"/)).not.toBeNull();
    expect(h.button(/^Pause: CI/)).toBeNull();
    await h.click(option(h, "Dismissed (1)"));
    expect(h.button(/^Pause:/)).toBeNull();
    await page.close();
    expect((await mount(answer, { me: remote("act") })).button(/^Pause:/)).toBeNull();
    await page.close();
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    expect((await mount(answer)).button(/^Pause:/)).toBeNull();
  });

  test("writes only after confirmation, then the finding is gone", async () => {
    let findings = [INFO_FINDING];
    const h = await mount(() => report({ findings }), {
      write: () => {
        findings = [];
        return Response.json(PAUSED);
      },
    });
    await h.click(h.button(/^Pause:/));
    expect(dialog(h)?.textContent).toContain("Pause “retro”?");
    await h.click(h.button("Cancel"));
    expect(h.writes()).toEqual([]);
    await h.click(h.button(/^Pause:/));
    await h.click(h.button("Pause automation"));
    await h.settle();
    expect(h.writes()).toEqual([{ url: "/api/automations/retro/pause", method: "POST", body: {} }]);
    expect(dialog(h)).toBeNull();
    expect(h.body.querySelector("[data-finding-key]")).toBeNull();
    expect(notice(h)).toBe("Paused “retro”. It no longer runs on its schedule.");
    expect(h.window.document.activeElement?.id).toBe(ADVISOR_SECTION_ID);
  });

  test("a worker that did not take the change is not reported as paused by it", async () => {
    const message = "workspace.toml written; no worker is running to apply it.";
    const h = await mount(report({ findings: [INFO_FINDING] }), {
      write: () => Response.json({ ...PAUSED, reload: "no_worker", message }),
    });
    await h.click(h.button(/^Pause:/));
    await h.click(h.button("Pause automation"));
    await h.settle();
    expect(notice(h)).toBe(`Paused “retro”: ${message}`);
  });

  test("a refusal keeps the dialog open with the error", async () => {
    const h = await mount(report({ findings: [INFO_FINDING] }), {
      write: () => Response.json({ error: "already paused" }, { status: 409 }),
    });
    await h.click(h.button(/^Pause:/));
    await h.click(h.button("Pause automation"));
    await h.settle();
    expect(dialog(h)?.querySelector('[role="alert"]')?.textContent).toBe("already paused");
  });
});
