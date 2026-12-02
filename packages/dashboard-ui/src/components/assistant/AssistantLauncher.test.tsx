/**
 * The launcher only appears on a dashboard that serves the assistant: a
 * server without it answers the status route with 404.
 */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { AssistantLauncher } from "@/components/assistant/AssistantLauncher";

import { AssistantHarness } from "./assistant-fixtures.test-helpers";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

async function mount(reply: () => Response): Promise<AssistantHarness> {
  page = new AssistantHarness(reply);
  await page.render(createElement(AssistantLauncher, { route: { view: "runs" } }));
  await page.settle();
  return page;
}

test("a dashboard without the assistant routes shows no launcher", async () => {
  // The dashboard server's answer to any unknown /api path.
  const harness = await mount(() => Response.json({ error: "not found" }, { status: 404 }));
  expect(harness.calls.map((call) => call.url)).toEqual(["/api/assistant/status"]);
  expect(harness.body.querySelector(".dashboard-assistant-button")).toBeNull();
});

test("a dashboard that serves the assistant shows the launcher, even when disabled", async () => {
  const harness = await mount(() =>
    Response.json({ enabled: false, supportedHarnesses: ["claude"] }),
  );
  expect(harness.body.querySelector(".dashboard-assistant-button")).not.toBeNull();
});
