import { afterEach, expect, test } from "bun:test";
import { act, createElement, StrictMode } from "react";
import type { ReactElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { AssistantLauncher } from "@/components/assistant/AssistantLauncher";
import { AskAboutPlan } from "@/components/plans/AskAboutPlan";
import { DemoComposer, OrchestratorComposer } from "@/components/plans/OrchestratorComposer";
import { AccessProvider } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { AssistantOpenRequest } from "@/lib/assistant-bus";
import { PlansView } from "@/views/PlansView";

let page: AssistantHarness | undefined;
let unsubscribe: (() => void) | undefined;
afterEach(async () => {
  unsubscribe?.();
  unsubscribe = undefined;
  await page?.close();
  page = undefined;
});

const ENABLED = { enabled: true, supportedHarnesses: ["claude-code"] };

function backend(status: () => Response = () => Response.json(ENABLED), plans: unknown[] = []) {
  return (url: string) => {
    if (url === "/api/assistant/status") return status();
    if (url === "/api/plans") return Response.json({ plans });
    if (url === "/api/assistant/chat") {
      return new Response("data: [DONE]\n\n", {
        headers: {
          "Content-Type": "text/event-stream",
          "x-vercel-ai-ui-message-stream": "v1",
        },
      });
    }
    if (url.endsWith("/stream")) return new Response(null, { status: 204 });
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

function withAccess(level: AccessLevel, child: ReactElement) {
  return createElement(
    AccessProvider,
    { value: { caller: { kind: "tailscale", login: "a@b.c", name: "A" }, level } },
    child,
  );
}

function listen(): AssistantOpenRequest[] {
  const requests: AssistantOpenRequest[] = [];
  unsubscribe = onOpenAssistant((request) => requests.push(request));
  return requests;
}

const textarea = () => page!.body.querySelector("textarea") as HTMLTextAreaElement;
const reason = () => page!.body.querySelector('[data-testid="composer-unavailable"]');

test("Plan it asks the assistant to send the text in a new orchestrator chat", async () => {
  page = new AssistantHarness(backend());
  const requests = listen();
  await page.render(createElement(OrchestratorComposer));
  expect(textarea().disabled).toBe(false);
  expect(page.button("Plan it")?.disabled).toBe(true);
  await page.type(textarea(), "  Add checkout retries  ");
  await page.click(page.button("Plan it"));
  expect(requests).toEqual([
    {
      kind: "workspace",
      pageContext: { kind: "orchestrator" },
      draft: "Add checkout retries",
      send: true,
    },
  ]);
  expect(textarea().value).toBe("");
});

test("the composer is disabled with a setup link without an assistant", async () => {
  for (const status of [
    () => Response.json({ error: "not found" }, { status: 404 }),
    () => Response.json({ enabled: false, supportedHarnesses: [] }),
  ]) {
    page = new AssistantHarness(backend(status));
    await page.render(createElement(OrchestratorComposer));
    expect(textarea().disabled).toBe(true);
    expect(reason()?.textContent).toContain("The assistant is not set up.");
    expect(reason()?.querySelector("a")?.getAttribute("href")).toEndWith("/dashboard-assistant");
    await page.close();
    page = undefined;
  }
});

test("a failed status probe is not reported as a missing setup", async () => {
  for (const status of [
    () => Response.json({ error: "boom" }, { status: 502 }),
    (): Response => {
      throw new TypeError("fetch failed");
    },
  ]) {
    page = new AssistantHarness(backend(status));
    await page.render(createElement(OrchestratorComposer));
    expect(textarea().disabled).toBe(true);
    expect(reason()?.textContent).toBe("Could not reach the assistant.");
    expect(reason()?.querySelector("a")).toBeNull();
    await page.close();
    page = undefined;
  }
});

test("the composer names the access it lacks", async () => {
  for (const [level, expected] of [
    ["read", "read-only access"],
    ["act", "needs admin access"],
  ] as const) {
    page = new AssistantHarness(backend());
    await page.render(withAccess(level, createElement(OrchestratorComposer)));
    expect(textarea().disabled).toBe(true);
    expect(reason()?.textContent).toContain(expected);
    await page.close();
    page = undefined;
  }
});

test("the demo composer is disabled and probes nothing", async () => {
  page = new AssistantHarness(backend());
  await page.render(createElement(DemoComposer));
  expect(textarea().disabled).toBe(true);
  expect(page.body.textContent).toContain("Try DevIntern on your repo to run plans.");
  expect(page.calls).toEqual([]);
});

test("an empty tab shows the composer, the steps and the docs link", async () => {
  page = new AssistantHarness(backend());
  await page.render(createElement(PlansView));
  expect(page.body.querySelector("form")?.getAttribute("data-collapsed")).toBe("false");
  expect(page.body.querySelectorAll("ol li")).toHaveLength(3);
  expect(page.body.textContent).toContain("devintern mcp");
  const links = [...page.body.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  expect(links).toContain("https://devintern.com/docs/code/orchestrator");
});

test("with plans the composer is one line above the table", async () => {
  const plan = {
    id: "plan_1",
    title: "Checkout retries",
    status: "completed",
    createdAt: Date.now(),
    progress: { total: 1, done: 1, settled: 1 },
    openQuestions: 0,
    supervisorState: "idle",
  };
  page = new AssistantHarness(backend(undefined, [plan]));
  await page.render(createElement(PlansView));
  expect(page.body.querySelector("form")?.getAttribute("data-collapsed")).toBe("true");
  expect(textarea().getAttribute("rows")).toBe("1");
  expect(page.body.querySelector("table")).not.toBeNull();
  expect(page.body.textContent).not.toContain("devintern mcp");
});

test("Ask about this plan says why it is disabled", async () => {
  page = new AssistantHarness(backend());
  await page.render(
    withAccess("read", createElement(AskAboutPlan, { planId: "plan_1", title: "Retries" })),
  );
  expect(page.button("Ask about this plan")?.disabled).toBe(true);
  expect(page.body.textContent).toContain("read-only access");
});

test("Ask about this plan opens the assistant with the plan as context", async () => {
  page = new AssistantHarness(backend());
  const requests = listen();
  await page.render(createElement(AskAboutPlan, { planId: "plan_1", title: "Checkout retries" }));
  await page.click(page.button("Ask about this plan"));
  expect(requests).toEqual([
    {
      kind: "workspace",
      pageContext: { kind: "plan", planId: "plan_1", title: "Checkout retries" },
    },
  ]);
});

const launcherWithComposer = () =>
  createElement(
    "div",
    null,
    createElement(AssistantLauncher, { route: { view: "plans" } }),
    createElement(OrchestratorComposer),
  );

const sends = () => page!.writes().filter((call) => call.url === "/api/assistant/chat");

test("a request is sent once under StrictMode", async () => {
  page = new AssistantHarness(backend());
  await page.render(createElement(StrictMode, null, launcherWithComposer()));
  await page.type(page.body.querySelector("form textarea"), "Add checkout retries");
  await page.click(page.button("Plan it"));
  await page.waitFor(() => sends().length > 0);
  await page.settle();
  expect(sends()).toHaveLength(1);
});

test("a usage limit keeps the request in the composer", async () => {
  const limited = { ...ENABLED, limitedUntil: Date.now() + 3_600_000 };
  page = new AssistantHarness(backend(() => Response.json(limited)));
  const requests = listen();
  await page.render(createElement(OrchestratorComposer));
  await page.type(textarea(), "Add checkout retries");
  expect(page.button("Plan it")?.disabled).toBe(true);
  expect(page.body.textContent).toContain("usage limit resets");
  expect(textarea().value).toBe("Add checkout retries");
  expect(requests).toEqual([]);
});

test("a limit hit after the composer was checked leaves the request in the drawer", async () => {
  let status: object = ENABLED;
  page = new AssistantHarness(backend(() => Response.json(status)));
  await page.render(launcherWithComposer());
  await page.type(page.body.querySelector("form textarea"), "Add checkout retries");
  status = { ...ENABLED, limitedUntil: Date.now() + 3_600_000 };
  await page.click(page.button("Plan it"));
  const drawerInput = () =>
    document.querySelector<HTMLTextAreaElement>(".assistant-panel textarea")?.value;
  await page.waitFor(() => drawerInput() === "Add checkout retries");
  await page.settle();
  expect(drawerInput()).toBe("Add checkout retries");
  await page.click(page.button("Chats"));
  await page.settle();
  await page.click(page.button("Chats"));
  await page.settle();
  await page.settle();
  expect(drawerInput()).toBe("Add checkout retries");
  expect(sends()).toHaveLength(0);
});

test("a submitted request is sent once, in a new chat, even after the drawer was used", async () => {
  page = new AssistantHarness(backend());
  await page.render(launcherWithComposer());
  // The drawer already shows a chat, which must not receive the request.
  await page.click(page.button(/^Assistant/));
  await page.waitFor(() => document.querySelector(".assistant-panel textarea") !== null);

  const composer = page.body.querySelector("form textarea");
  await page.type(composer, "Add checkout retries");
  await page.click(page.button("Plan it"));
  await page.waitFor(() => sends().length > 0);
  await page.settle();

  expect(sends()).toHaveLength(1);
  const sent = sends()[0]!.body as {
    id: string;
    messages: Array<{ metadata: unknown; parts: unknown }>;
  };
  expect(sent.messages).toHaveLength(1);
  expect(sent.messages[0]!.parts).toEqual([{ type: "text", text: "Add checkout retries" }]);
  expect(sent.messages[0]!.metadata).toMatchObject({ context: { kind: "orchestrator" } });
  const opened = page.calls.filter((call) => call.url.startsWith("/api/assistant/chats/"));
  expect(opened).toHaveLength(2);
  expect(opened[0]!.url).not.toContain(sent.id);

  // Leaving the chat for the list and coming back does not send it again.
  await page.click(page.button("Chats"));
  await page.settle();
  await page.click(page.button("Chats"));
  await page.settle();
  expect(sends()).toHaveLength(1);
});

test("Plan it hands attached files to the assistant, which sends them with the request", async () => {
  page = new AssistantHarness(backend());
  await page.render(launcherWithComposer());
  const input = page.body.querySelector('input[type="file"]') as HTMLInputElement;
  const spec = new File(["# Spec"], "spec.md", { type: "text/markdown" });
  Object.defineProperty(input, "files", { configurable: true, value: [spec] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(page.body.querySelector('[aria-label="Attached files"]')?.textContent).toContain(
    "spec.md",
  );
  await page.type(page.body.querySelector("form textarea"), "Build this spec");
  await page.click(page.button("Plan it"));
  await page.waitFor(() => sends().length > 0);
  await page.settle();

  const sent = sends()[0]!.body as { messages: Array<{ parts: unknown[] }> };
  expect(sent.messages[0]!.parts).toContainEqual({
    type: "file",
    mediaType: expect.stringContaining("text/markdown"),
    filename: "spec.md",
    url: expect.stringContaining(`base64,${btoa("# Spec")}`),
  });
  // The drawer shows what went with the message.
  expect(document.querySelector(".assistant-panel")?.textContent).toContain("spec.md");
});
