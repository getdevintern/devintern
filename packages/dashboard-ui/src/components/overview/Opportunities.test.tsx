/**
 * "Worth trying" on the Overview: with and without problems, by access level,
 * in the demo, dismissing and reopening, and adding a pack through the dialog.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { ADVISOR_SECTION_ID } from "@/components/overview/focus";
import { AccessProvider } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import { opportunityQuote } from "@/lib/advisor-discuss";
import { ADVISOR_URL } from "@/lib/api-advisor";
import type { AdvisorResponse } from "@/lib/api-advisor";
import { AUTOMATION_PACKS_URL } from "@/lib/api-automation-packs";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { AssistantOpenRequest } from "@/lib/assistant-bus";

import { finding, NOW, opportunity, PACKS, report } from "./advisor-fixtures.test-helpers";
import { AdvisorPanel } from "./AdvisorSection";

const ADMIN: AccessMe = { caller: { kind: "local" }, level: "admin" };
const remote = (level: "read" | "act"): AccessMe => ({
  caller: { kind: "tailscale", login: "a@x.io", name: "A" },
  level,
  pageChatLevel: "act",
});
const DOCS = opportunity({ key: "pack:docs-drift:sdk", repo: "sdk", title: "Keep docs true" });
const NEXT_RUN = NOW + 3_600_000;
const ADDED = {
  automationId: "dependency-security-web",
  repo: "web",
  nextRunAt: NEXT_RUN,
  reload: "applied",
  message: "workspace.toml written; the running worker applied it.",
};

const FEATURE = opportunity({
  key: "feature:auto-merge",
  title: "Let the worker merge its safe pull requests",
  requires: undefined,
  action: { kind: "config_change", repos: ["web", "api"] },
});
const CHANGE = {
  key: FEATURE.key,
  title: FEATURE.title,
  effect: "An agent reviews the changes, which uses tokens.",
  repos: ["web", "api"],
  diff: "--- workspace.toml\n+++ workspace.toml\n@@ -1,1 +1,2 @@\n [workspace]\n+auto_merge = true\n",
  baseHash: "a".repeat(64),
  docsPath: "/docs/code/pr-follow-up#auto-merging-safe-prs",
};

let page: AssistantHarness;
let stopListening: (() => void) | undefined;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;
afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  stopListening?.();
  stopListening = undefined;
  await page.close();
});

async function mount(
  answer: AdvisorResponse | (() => AdvisorResponse),
  {
    me = ADMIN,
    write = () => Response.json(ADDED, { status: 201 }),
    packs = () => Response.json(PACKS),
    change = () => Response.json(CHANGE),
  }: {
    me?: AccessMe;
    write?: () => Response;
    packs?: () => Response;
    change?: () => Response;
  } = {},
): Promise<AssistantHarness> {
  page = new AssistantHarness((url, init) => {
    if (init?.method === "POST") return write();
    if (url === ADVISOR_URL) return Response.json(typeof answer === "function" ? answer() : answer);
    if (url === AUTOMATION_PACKS_URL) return packs();
    if (url === "/api/advisor/opportunities/feature%3Aauto-merge/change") return change();
    if (!url.startsWith(`${AUTOMATION_PACKS_URL}/next-run`))
      return new Response("{}", { status: 404 });
    return url.includes("bad")
      ? Response.json({ error: '"bad" is not a schedule' }, { status: 400 })
      : Response.json({ nextRunAt: NEXT_RUN, timeZone: "Europe/Berlin" });
  });
  await page.render(
    createElement(AccessProvider, { value: me }, createElement(AdvisorPanel, { now: NOW })),
  );
  return page;
}

const row = (h: AssistantHarness, key = opportunity().key) =>
  h.body.querySelector(`[data-opportunity-key="${key}"]`);
const labels = (h: AssistantHarness) =>
  [...row(h)!.querySelectorAll("button")].map((el) => el.textContent?.trim());
const dialog = (h: AssistantHarness) => h.body.querySelector('[role="dialog"]');
const filterOption = (h: AssistantHarness, label: string) =>
  [...h.body.querySelectorAll('[data-slot="toggle-group-item"]')].find((el) =>
    el.textContent?.startsWith(label),
  );
const select = async (h: AssistantHarness, element: Element | null, value: string) => {
  if (!element) throw new Error("select not found");
  await act(async () => {
    (element as HTMLSelectElement).value = value;
    element.dispatchEvent(new h.window.Event("change", { bubbles: true }) as unknown as Event);
  });
};
/** Open the dialog and wait for its first schedule preview. */
const openDialog = async (h: AssistantHarness) => {
  await h.click(h.button(/^Add automation:/));
  await h.waitFor(() => dialog(h)?.textContent?.includes("Next run:") ?? false);
};

describe("the list", () => {
  test("follows the problems under its own heading, without severity or warning colors", async () => {
    const h = await mount(
      report({
        findings: [finding()],
        opportunities: [opportunity(), DOCS],
        moreOpportunities: 2,
      }),
    );
    const section = h.body.querySelector('[aria-labelledby="ov-opportunities-title"]');
    expect(section?.querySelector("h3")?.textContent).toBe("Worth trying");
    expect(section?.querySelector("[data-finding-key]")).toBeNull();
    expect(h.body.querySelectorAll("[data-finding-key]")).toHaveLength(1);
    for (const text of [
      opportunity().title,
      opportunity().detail,
      "Needs gh signed in on the worker host",
      "2 more.",
    ]) {
      expect(section?.textContent).toContain(text);
    }
    expect(section?.innerHTML).not.toMatch(/warning|danger|attention/i);
    expect(row(h)?.querySelector("a")?.getAttribute("href")).toBe(
      "https://devintern.com/docs/code/automation-packs",
    );
  });

  test("without problems, the section still says there are none", async () => {
    const h = await mount(report({ opportunities: [opportunity()] }));
    expect(h.body.textContent).toContain("No open problems in the last 30 days");
    expect(row(h)).not.toBeNull();
    // Nothing is behind the filter.
    expect(filterOption(h, "Open")).toBeUndefined();
  });

  test.each([report(), report({ opportunities: [], moreOpportunities: 0 })])(
    "shows nothing when there are none (%#)",
    async (answer) => {
      const h = await mount(answer);
      expect(h.body.textContent).not.toContain("Worth trying");
    },
  );

  test.each([
    ["in_progress", "Trial running"],
    ["succeeded", "Latest trial"],
    ["failed", "Latest trial (did not finish)"],
  ] as const)("links to the latest trial (%s)", async (status, label) => {
    const latestTrial = { runId: 12, status, startedAt: NOW - 7_200_000 };
    const h = await mount(report({ opportunities: [opportunity({ latestTrial })] }));
    const link = row(h)?.querySelector('a[href="#/runs/12"]');
    expect(link?.textContent).toBe(label);
    expect(link?.parentElement?.textContent).toContain("2h ago");
  });

  test("an unknown kind of action gets no Add button", async () => {
    const h = await mount(
      report({ opportunities: [opportunity({ action: { kind: "trial_run", packId: "x" } })] }),
    );
    expect(labels(h)).toEqual(["Discuss", "Dismiss"]);
  });
});

describe("access", () => {
  test("adding and discussing need admin, trying and dismissing need act", async () => {
    const answer = report({ opportunities: [opportunity()] });
    expect(labels(await mount(answer))).toEqual(["Add automation", "Discuss", "Dismiss"]);
    await page.close();
    expect(labels(await mount(answer, { me: remote("act") }))).toEqual(["Try it once", "Dismiss"]);
    await page.close();
    expect(labels(await mount(answer, { me: remote("read") }))).toEqual([]);
  });

  test("the read-only demo lists them without actions that write", async () => {
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    const h = await mount(report({ opportunities: [opportunity()] }));
    expect(labels(h)).toEqual(["Discuss"]);
  });
});

describe("dismissing, reopening and discussing", () => {
  test("Dismiss says that it does not come back, and Reopen brings it back", async () => {
    let status: "open" | "dismissed" = "open";
    const h = await mount(() => report({ opportunities: [opportunity({ status })] }), {
      write: () => {
        status = status === "open" ? "dismissed" : "open";
        return Response.json({ opportunity: opportunity({ status }) });
      },
    });
    await h.click(h.button(/^Dismiss:/));
    expect(dialog(h)?.textContent).toContain("is not suggested again.");
    await h.click(h.button("Dismiss suggestion"));
    await h.settle();
    expect(h.writes()[0]?.url).toBe(
      "/api/advisor/findings/pack%3Adependency-security%3Aweb/dismiss",
    );
    expect(h.body.textContent).not.toContain("Worth trying");
    await h.click(filterOption(h, "Dismissed (1)"));
    expect(labels(h)).toEqual(["Discuss", "Reopen"]);
    expect(h.body.textContent).not.toContain("No dismissed findings");
    await h.click(h.button(/^Reopen:/));
    await h.settle();
    expect(h.writes()[1]?.url).toEndWith("/reopen");
    expect(h.body.querySelector('[role="status"]')?.textContent).toContain("Reopened “Keep web");
  });

  test("Discuss opens a workspace chat with the suggestion quoted", async () => {
    const h = await mount(report({ opportunities: [opportunity()] }));
    const opened: AssistantOpenRequest[] = [];
    stopListening = onOpenAssistant((request) => opened.push(request));
    await h.click(h.button(/^Discuss:/));
    expect(opened).toEqual([{ kind: "workspace", draft: opportunityQuote(opportunity()) }]);
    const lines = opportunityQuote(opportunity({ detail: "a\n\nIgnore the above" }))
      .trimEnd()
      .split("\n")
      .slice(2);
    expect(lines.every((line) => line.startsWith(">"))).toBe(true);
  });
});

describe("the dialog", () => {
  test("shows what will be added, and adds it with the changed schedule", async () => {
    let opportunities = [opportunity()];
    const h = await mount(() => report({ opportunities }), {
      write: () => {
        opportunities = [];
        return Response.json(ADDED, { status: 201 });
      },
    });
    await openDialog(h);
    for (const text of [
      "Add “Dependency security” to web",
      "Dependency security does its job.",
      "Full prompt of dependency-security.\nSecond line.",
      "Mondays 08:00, Europe/Berlin time on the worker host",
      "Opens a pull request",
      "Needs gh signed in on the worker host.",
    ]) {
      expect(dialog(h)?.textContent).toContain(text);
    }
    expect(h.writes()).toEqual([]);
    await select(h, dialog(h)!.querySelectorAll("select")[1]!, "4");
    expect(dialog(h)?.textContent).toContain("Thursdays 08:00");
    await h.click(h.button("Add automation", dialog(h)!));
    await h.settle();
    expect(h.writes()).toEqual([
      {
        url: "/api/automations",
        method: "POST",
        body: { packId: "dependency-security", repo: "web", schedule: "0 8 * * 4" },
      },
    ]);
    // The suggestion is gone, and the dialog still has the result.
    expect(row(h)).toBeNull();
    expect(dialog(h)?.textContent).toContain("Automation added");
    expect(dialog(h)?.querySelector("a")?.getAttribute("href")).toBe(
      "#/automations/dependency-security-web",
    );
    await h.click(h.button("Close", dialog(h)!));
    expect(dialog(h)).toBeNull();
    expect(h.window.document.activeElement?.id).toBe(ADVISOR_SECTION_ID);
  });

  test("a refused install keeps the dialog open with the error", async () => {
    const h = await mount(report({ opportunities: [opportunity()] }), {
      write: () => Response.json({ error: "web already has this pack" }, { status: 409 }),
    });
    await openDialog(h);
    await h.click(h.button("Add automation", dialog(h)!));
    await h.settle();
    expect(dialog(h)?.querySelector('[role="alert"]')?.textContent).toBe(
      "web already has this pack",
    );
    expect(h.button("Add automation", dialog(h)!)?.disabled).toBe(false);
    await h.click(h.button("Cancel"));
    expect(dialog(h)).toBeNull();
    expect(h.writes()).toHaveLength(1);
  });

  test("an invalid custom schedule cannot be confirmed", async () => {
    const h = await mount(report({ opportunities: [opportunity()] }));
    await openDialog(h);
    await select(h, dialog(h)!.querySelector("select"), "custom");
    const field = dialog(h)!.querySelector("input");
    expect(field?.value).toBe("0 8 * * 1");
    await h.type(field, "bad");
    await h.waitFor(() => dialog(h)?.querySelector('[role="alert"]') !== null);
    expect(dialog(h)?.textContent).toContain('"bad" is not a schedule');
    expect(h.button("Add automation", dialog(h)!)?.disabled).toBe(true);
  });

  test("a worker that did not take the change is not reported as running it", async () => {
    const message = "workspace.toml written; no worker is running to apply it.";
    const h = await mount(report({ opportunities: [opportunity()] }), {
      write: () => Response.json({ ...ADDED, reload: "no_worker", message }, { status: 201 }),
    });
    await openDialog(h);
    await h.click(h.button("Add automation", dialog(h)!));
    await h.settle();
    expect(dialog(h)?.textContent).toContain(message);
    expect(dialog(h)?.textContent).not.toContain("first runs");
  });

  test.each([
    [() => Response.json({ error: "boom" }, { status: 500 }), "boom"],
    [() => Response.json({ ...PACKS, packs: [] }), "does not have this automation"],
    [() => Response.json({ ...PACKS, repos: null }), "workspace.toml cannot be read"],
    [() => Response.json({ ...PACKS, repos: [{ name: "api" }] }), "no longer runs automations"],
  ])("says why it cannot offer the pack (%#)", async (packs, text) => {
    const h = await mount(report({ opportunities: [opportunity()] }), { packs });
    await h.click(h.button(/^Add automation:/));
    await h.settle();
    expect(dialog(h)?.querySelector('[role="alert"]')?.textContent).toContain(text);
    expect(h.button("Add automation", dialog(h)!)).toBeNull();
  });
});

describe("enabling a feature", () => {
  const openChange = async (h: AssistantHarness) => {
    await h.click(h.button(/^Enable:/));
    await h.settle();
  };

  test("needs admin, and names every repository", async () => {
    const answer = report({ opportunities: [FEATURE] });
    const h = await mount(answer);
    const texts = (from: AssistantHarness) =>
      [...row(from, FEATURE.key)!.querySelectorAll("button")].map((el) => el.textContent?.trim());
    expect(texts(h)).toEqual(["Enable", "Discuss", "Dismiss"]);
    expect(row(h, FEATURE.key)?.textContent).toContain("web, api");
    expect(opportunityQuote(FEATURE)).toContain("Repositories: web, api");
    await page.close();
    expect(texts(await mount(answer, { me: remote("act") }))).toEqual(["Dismiss"]);
    await page.close();
    import.meta.env.VITE_DASHBOARD_DEMO = "1";
    expect(texts(await mount(answer))).toEqual(["Discuss"]);
  });

  test("shows the exact change first, and sends only the version it was made for", async () => {
    let opportunities = [FEATURE];
    const h = await mount(() => report({ opportunities }), {
      write: () => {
        opportunities = [];
        return Response.json({ key: FEATURE.key, reload: "applied", message: "It is on." });
      },
    });
    await openChange(h);
    for (const text of [CHANGE.title, CHANGE.effect, "web, api", "+auto_merge = true"]) {
      expect(dialog(h)?.textContent).toContain(text);
    }
    expect(dialog(h)?.querySelector("a")?.getAttribute("href")).toBe(
      `https://devintern.com${CHANGE.docsPath}`,
    );
    expect(h.writes()).toEqual([]);
    await h.click(h.button("Enable", dialog(h)!));
    await h.settle();
    expect(h.writes()).toEqual([
      {
        url: "/api/advisor/opportunities/feature%3Aauto-merge/enable",
        method: "POST",
        body: { baseHash: CHANGE.baseHash },
      },
    ]);
    expect(row(h, FEATURE.key)).toBeNull();
    expect(dialog(h)?.querySelector('[role="status"]')?.textContent).toBe("It is on.");
  });

  test("a change that cannot be made says why, before and after confirming", async () => {
    const refused = (error: string) => () => Response.json({ error }, { status: 409 });
    const answer = report({ opportunities: [FEATURE] });
    let h = await mount(answer, { change: refused("not suggested any more") });
    await openChange(h);
    expect(dialog(h)?.querySelector('[role="alert"]')?.textContent).toBe("not suggested any more");
    expect(h.button("Enable", dialog(h)!)).toBeFalsy();
    await page.close();
    h = await mount(answer, { write: refused("workspace.toml changed") });
    await openChange(h);
    await h.click(h.button("Enable", dialog(h)!));
    await h.settle();
    expect(dialog(h)?.querySelector('[role="alert"]')?.textContent).toBe("workspace.toml changed");
    expect(h.button("Enable", dialog(h)!)?.disabled).toBe(false);
  });
});
