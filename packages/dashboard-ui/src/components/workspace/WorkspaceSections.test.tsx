import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AutomationsTable, MonitorsTable } from "@/components/workspace/WorkspaceSections";
import type { WorkspaceAutomationView } from "@/lib/api-workspace";

function automation(overrides: Partial<WorkspaceAutomationView> = {}): WorkspaceAutomationView {
  return {
    id: "nightly",
    enabled: true,
    cron: "0 3 * * *",
    repo: "devintern",
    openPr: false,
    allowNoChanges: false,
    prompt: "Do the thing.",
    ...overrides,
  };
}

function render(automations: WorkspaceAutomationView[]): string {
  return renderToStaticMarkup(createElement(AutomationsTable, { automations }));
}

test("workspace automations group by repo, one header per repo, even a single one", () => {
  const single = render([automation({ id: "a" }), automation({ id: "b" })]);
  expect(single.split('scope="rowgroup"').length - 1).toBe(1);
  expect(single).toContain(">devintern<");
  expect(single).not.toContain(">Repository<");

  const mixed = render([
    automation({ id: "web-job", repo: "web" }),
    automation({ id: "loose", repo: undefined }),
    automation({ id: "api-job", repo: "api" }),
  ]);
  expect(mixed.split("<tbody").length - 1).toBe(3);
  const order = ["General", "api", "web"].map((label) => mixed.indexOf(`>${label}<`));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("all-general workspace automations render flat", () => {
  const html = render([automation({ repo: undefined })]);
  expect(html).not.toContain('scope="rowgroup"');
  expect(html).not.toContain(">General<");
});

test("a prompt_file that cannot be read shows its problem in the row", () => {
  const html = render([
    automation({
      prompt: "",
      promptFile: "prompts/nightly.md",
      promptError: "prompt_file x does not exist",
    }),
  ]);
  expect(html).toContain("prompt_file x does not exist");
});

test("a Datadog monitor row shows its service and site", () => {
  const html = renderToStaticMarkup(
    createElement(MonitorsTable, {
      monitors: [
        {
          id: "api-production",
          provider: "datadog",
          enabled: true,
          repo: "backend",
          intervalSeconds: 60,
          minOccurrences: 5,
          maxIssuesPerTick: 3,
          commentOnAction: false,
          service: "api",
          site: "datadoghq.eu",
          envKeys: [],
        },
      ],
    }),
  );
  expect(html).toContain("Datadog");
  expect(html).toContain(">api<");
  expect(html).toContain("datadoghq.eu");
  expect(html).not.toContain("undefined");
});
