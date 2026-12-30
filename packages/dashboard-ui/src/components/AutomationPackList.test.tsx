/** The Automations page without any scheduled job: bundled packs instead of TOML instructions. */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { opportunity, PACKS, report } from "@/components/overview/advisor-fixtures.test-helpers";
import { AccessProvider } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import { ADVISOR_URL } from "@/lib/api-advisor";
import type { AutomationSchedule } from "@/lib/api";
import { AUTOMATION_PACKS_URL } from "@/lib/api-automation-packs";
import { AutomationsView } from "@/views/AutomationsView";

let page: AssistantHarness;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;
afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  await page.close();
});

async function mount({
  level = "admin",
  packs = () => Response.json(PACKS),
  advisor = () => Response.json(report({ opportunities: [opportunity()] })),
}: {
  level?: AccessMe["level"];
  packs?: () => Response;
  advisor?: () => Response;
} = {}): Promise<AssistantHarness> {
  let automations: AutomationSchedule[] = [];
  page = new AssistantHarness((url, init) => {
    if (init?.method === "POST") {
      automations = [{ id: "docs-drift", enabled: true, prompt: "x", schedule: "0 8 * * 1" }];
      return Response.json(
        { automationId: "docs-drift", repo: "api", nextRunAt: 1, reload: "applied", message: "" },
        { status: 201 },
      );
    }
    if (url === "/api/automations") return Response.json({ automations });
    if (url === "/api/sources") return Response.json({ sources: [] });
    if (url === AUTOMATION_PACKS_URL) return packs();
    if (url === ADVISOR_URL) return advisor();
    return Response.json({ nextRunAt: Date.now() + 90_000_000, timeZone: "UTC" });
  });
  const me: AccessMe = { caller: { kind: "remote-anonymous", origin: "" }, level };
  await page.render(
    createElement(
      AccessProvider,
      { value: me },
      createElement(AutomationsView, { onOpenRun: () => {} }),
    ),
  );
  await page.settle();
  return page;
}

const rows = (h: AssistantHarness) =>
  [...h.body.querySelectorAll("[data-pack]")].map((el) => el.getAttribute("data-pack"));

test("suggested packs come first with their evidence, the rest below, and a link to the docs", async () => {
  const h = await mount();
  expect(rows(h)).toEqual(["dependency-security:web", "ci-red-fixer", "docs-drift"]);
  expect(h.body.textContent).toContain(opportunity().detail);
  expect(h.body.textContent).toContain("Daily 07:00");
  expect(h.body.textContent).not.toContain("[[automations]]");
  expect(
    h.body.querySelector('a[href="https://devintern.com/docs/code/automations"]'),
  ).not.toBeNull();
});

test("without evidence, or without the advisor, every pack is in one list", async () => {
  const h = await mount({
    advisor: () => Response.json(report({ opportunities: [opportunity({ status: "dismissed" })] })),
  });
  expect(rows(h)).toEqual(["ci-red-fixer", "dependency-security", "docs-drift"]);
  expect(h.body.textContent).not.toContain("Suggested for your repositories");
  await h.close();
  const failing = await mount({ advisor: () => Response.json({ error: "x" }, { status: 500 }) });
  expect(rows(failing)).toHaveLength(3);
});

test("a pack is added to the chosen repository, and the result outlives the list", async () => {
  const h = await mount();
  await h.click(h.button("Add automation: Docs drift"));
  const dialog = () => h.body.querySelector('[role="dialog"]');
  await h.waitFor(() => dialog()?.textContent?.includes("Next run:") ?? false);
  const repo = dialog()?.querySelector("select") as HTMLSelectElement;
  expect([...repo.options].map((option) => option.value)).toEqual(["web", "api"]);
  await h.click(h.button("Add automation", dialog()!));
  await h.settle();
  expect(h.writes()[0]?.body).toEqual({
    packId: "docs-drift",
    repo: "web",
    schedule: "0 8 * * 1",
  });
  await h.click(h.button("Close", dialog()!));
  await h.settle();
  expect(rows(h)).toEqual([]);
  expect(h.body.querySelector("table")?.textContent).toContain("docs-drift");
});

test("below admin the packs are readable and the buttons say why they are off", async () => {
  const h = await mount({ level: "act" });
  const button = h.button(/^Add automation:/);
  expect(button?.disabled).toBe(true);
  expect(button?.title).toStartWith("Needs admin access on this worker: ");
  // Trying one needs only `act`.
  await h.click(h.button(/^Try it once: CI/));
  await h.settle();
  expect(h.body.querySelector('[role="dialog"]')?.textContent).toContain("Try “CI red fixer”");
});

test("without a repository nothing can be added", async () => {
  const h = await mount({ packs: () => Response.json({ ...PACKS, repos: [] }) });
  expect(h.body.textContent).toContain("devintern worker add-repo");
  expect(h.button(/^Add automation: CI/)?.disabled).toBe(true);
});

test("packs that cannot be loaded leave the link to the docs", async () => {
  const h = await mount({ packs: () => Response.json({ error: "not found" }, { status: 404 }) });
  expect(h.body.textContent).toContain("could not be loaded: not found");
  expect(h.body.textContent).toContain("Write your own automation");
});

test("the demo has no buttons", async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = "1";
  const h = await mount();
  expect(rows(h)).toHaveLength(3);
  expect(h.button(/^Add automation/)).toBeNull();
});
