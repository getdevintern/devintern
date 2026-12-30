/**
 * Click-through tests for the proposal cards: each apply outcome shows
 * inline, an acted-on card cannot be acted on again, and an apply tells the
 * agent through the store.
 */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { UIMessage } from "ai";

import { ProposalCard } from "@/components/assistant/ProposalCards";
import {
  appliedFollowUp,
  outcomesFromMessages,
  parseAppliedFollowUp,
  ProposalStoreContext,
} from "@/components/assistant/proposal-store";
import type { ProposalStore } from "@/components/assistant/proposal-store";
import { AccessProvider } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { ProposalOutcome } from "@/lib/assistant-api";
import { parseProposalPart } from "@/lib/assistant-proposals";
import type { Proposal } from "@/lib/assistant-proposals";

import {
  AssistantHarness,
  CONFIG_INPUT,
  RUN_INPUT,
  TASK_INPUT,
} from "./assistant-fixtures.test-helpers";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

function proposal(type: string, input: object): Proposal {
  const parsed = parseProposalPart({ type, toolCallId: "c", state: "input-available", input });
  if (!parsed) throw new Error("fixture did not parse");
  return parsed;
}

const CONFIG = proposal("tool-proposeConfigChange", CONFIG_INPUT);
const TASK = proposal("tool-proposeTask", TASK_INPUT);
const RUN = proposal("tool-proposeRunAutomation", RUN_INPUT);

async function mount(card: Proposal, reply: object, status = 200): Promise<AssistantHarness> {
  page = new AssistantHarness(() => Response.json(reply, { status }));
  await page.render(createElement(ProposalCard, { proposal: card }));
  return page;
}

function notice(harness: AssistantHarness): string {
  return harness.body.querySelector("[data-outcome]")?.textContent ?? "";
}

test("Apply on a config change posts once and shows it applied", async () => {
  const harness = await mount(CONFIG, { status: "applied", message: "workspace.toml updated" });
  await harness.click(harness.button("Apply"));
  expect(harness.writes()).toEqual([
    { url: "/api/assistant/proposals/cfg-1/apply", method: "POST" },
  ]);
  expect(notice(harness)).toBe("Applied: workspace.toml updated");
  // Acted on: no buttons left to click.
  expect(harness.button("Apply")).toBeNull();
  expect(harness.button("Discard")).toBeNull();
});

test("a prompt change shows the file, every automation it affects, and applies", async () => {
  const card = proposal("tool-proposeAutomationPrompt", {
    proposalId: "prompt-1",
    rationale: "Add a changelog step",
    automationId: "code-release",
    path: "prompts/code-release.md",
    automationIds: ["code-release", "pm-release"],
    diff: "-old step\n+new step\n",
    baseHash: "abc",
  });
  const harness = await mount(card, { status: "applied", message: "written" });
  const target = harness.body.querySelector("[data-testid=proposal-prompt-target]")?.textContent;
  expect(target).toBe(
    "prompts/code-release.md, shared by automations code-release, pm-release. The change affects all of them.",
  );
  expect(harness.body.textContent).toContain("new step");
  await harness.click(harness.button("Apply"));
  expect(harness.writes()).toEqual([
    { url: "/api/assistant/proposals/prompt-1/apply", method: "POST" },
  ]);
  expect(notice(harness)).toBe("Applied: written");
});

test("a card cannot be applied twice, even with a second click mid-request", async () => {
  let resolve: (response: Response) => void = () => {};
  page = new AssistantHarness(() => new Promise<Response>((done) => (resolve = done)));
  await page.render(createElement(ProposalCard, { proposal: CONFIG }));
  const apply = page.button("Apply");
  await page.click(apply);
  expect(apply?.disabled).toBe(true);
  await page.click(apply);
  await page.click(page.button("Discard"));
  resolve(Response.json({ status: "applied", message: "" }));
  await page.settle();
  expect(page.writes()).toHaveLength(1);
  expect(notice(page)).toBe("Applied");
  expect(page.button("Apply")).toBeNull();
});

test("a conflict explains that the file changed", async () => {
  const harness = await mount(CONFIG, { status: "conflict", message: "hash mismatch" });
  await harness.click(harness.button("Apply"));
  expect(notice(harness)).toBe(
    "Conflict: The file changed since the assistant read it, ask it to redo the change.",
  );
  expect(harness.button("Apply")).toBeNull();
});

test("a rejection shows the server's message", async () => {
  const harness = await mount(CONFIG, { status: "rejected", message: "invalid cron expression" });
  await harness.click(harness.button("Apply"));
  expect(notice(harness)).toBe("Rejected: invalid cron expression");
  expect(harness.button("Apply")).toBeNull();
});

test("Discard posts to the discard endpoint and settles the card", async () => {
  const harness = await mount(CONFIG, { status: "discarded" });
  await harness.click(harness.button("Discard"));
  expect(harness.writes()[0]?.url).toBe("/api/assistant/proposals/cfg-1/discard");
  expect(notice(harness)).toBe("Discarded");
  expect(harness.button("Apply")).toBeNull();
});

test("a failed request keeps the card usable for a retry", async () => {
  const harness = await mount(CONFIG, { error: "server exploded" }, 500);
  await harness.click(harness.button("Apply"));
  expect(notice(harness)).toContain("server exploded");
  expect(harness.button("Apply")?.disabled).toBe(false);
});

test("Delegate sends the edited title and body and shows the task key", async () => {
  const harness = await mount(TASK, {
    status: "enqueued",
    message: "queued",
    detail: { taskKey: "local-fix-flaky-retry-test" },
  });
  expect(harness.body.querySelector("[data-testid=proposal-repo]")?.textContent).toBe("backend");
  await harness.type(harness.body.querySelector("input"), "Fix the retry test");
  await harness.type(harness.body.querySelector("textarea"), "Make it deterministic.");
  await harness.click(harness.button("Delegate"));
  expect(harness.writes()).toEqual([
    {
      url: "/api/assistant/proposals/task-1/apply",
      method: "POST",
      body: { title: "Fix the retry test", body: "Make it deterministic." },
    },
  ]);
  expect(notice(harness)).toBe("Enqueued as local-fix-flaky-retry-test");
  expect(harness.button("Delegate")).toBeNull();
  expect((harness.body.querySelector("input") as HTMLInputElement).disabled).toBe(true);
});

test("Send to DevIntern posts the request, the comment switch is off by default, and the run links", async () => {
  const feedback = proposal("tool-proposePrFeedback", {
    proposalId: "fb-1",
    rationale: "Risky",
    repo: "web",
    prNumber: 787,
    prUrl: "https://github.com/acme/web/pull/787",
    body: "Split the migration.",
  });
  const harness = await mount(feedback, {
    status: "dispatched",
    message: "Queued; the run starts as soon as the worker has capacity.",
    runId: 41,
  });
  const checkbox = harness.body.querySelector("input[type=checkbox]") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  expect(harness.body.textContent).toContain("Also post as PR comment");
  await harness.click(harness.button("Send to DevIntern"));
  expect(harness.writes()[0]).toEqual({
    url: "/api/assistant/proposals/fb-1/apply",
    method: "POST",
    body: { body: "Split the migration.", alsoPostComment: false },
  });
  expect(notice(harness)).toContain("Sent to DevIntern: Queued");
  expect(harness.body.querySelector("[data-testid=proposal-run]")?.getAttribute("href")).toBe(
    "#/runs/41",
  );
  expect(harness.button("Send to DevIntern")).toBeNull();
});

test("Run now starts the automation; Dismiss is gone afterwards", async () => {
  const harness = await mount(RUN, { status: "started", message: "run #88" });
  await harness.click(harness.button("Run now"));
  expect(harness.writes()[0]?.url).toBe("/api/assistant/proposals/run-1/apply");
  expect(notice(harness)).toBe("Started: run #88");
  expect(harness.button("Dismiss")).toBeNull();
});

test("an apply reports to the store, which keeps the card settled across re-mounts", async () => {
  const applied: Array<[string, ProposalOutcome]> = [];
  const outcomes: Record<string, ProposalOutcome> = {};
  const store: ProposalStore = {
    outcomes,
    record: (id, outcome) => {
      outcomes[id] = outcome;
    },
    onApplied: (p, outcome) => applied.push([p.proposalId, outcome]),
  };
  page = new AssistantHarness(() => Response.json({ status: "started", message: "" }));
  const tree = () =>
    createElement(
      ProposalStoreContext.Provider,
      { value: { ...store, outcomes: { ...outcomes } } },
      createElement(ProposalCard, { key: Math.random(), proposal: RUN }),
    );
  await page.render(tree());
  await page.click(page.button("Run now"));
  expect(applied).toEqual([["run-1", { status: "started", message: "" }]]);
  // A fresh card instance for the same proposal reads the stored outcome.
  await page.render(tree());
  expect(page.button("Run now")).toBeNull();
  expect(notice(page)).toBe("Started");
});

test("the follow-up message tells the agent what happened", () => {
  expect(appliedFollowUp("cfg-1", { status: "applied", message: "ok" })).toBe(
    "Applied proposal cfg-1: applied",
  );
  expect(appliedFollowUp("cfg-1", { status: "conflict", message: "hash mismatch" })).toBe(
    "Applied proposal cfg-1: conflict (hash mismatch)",
  );
  expect(appliedFollowUp("cfg-1", { status: "discarded" })).toBeNull();
  expect(appliedFollowUp("cfg-1", { status: "error", message: "x" })).toBeNull();
});

test("every follow-up the drawer sends parses back to the outcome it reports", () => {
  const outcomes: ProposalOutcome[] = [
    { status: "applied", message: "workspace.toml updated" },
    { status: "enqueued", message: "", detail: { taskKey: "DI-7" } },
    { status: "started", message: "" },
    { status: "rejected", message: "invalid: missing name" },
    { status: "conflict", message: "base changed (re-read it)" },
  ];
  for (const outcome of outcomes) {
    const text = appliedFollowUp("cfg: 1", outcome);
    expect(text).not.toBeNull();
    const parsed = parseAppliedFollowUp(text as string);
    expect(parsed?.proposalId).toBe("cfg: 1");
    expect(parsed?.outcome.status).toBe(outcome.status);
  }
  expect(parseAppliedFollowUp("Applied proposal x: maybe")).toBeNull();
  expect(parseAppliedFollowUp("please apply proposal x")).toBeNull();
});

function withAccess(level: AccessLevel, card: Proposal) {
  return createElement(
    AccessProvider,
    { value: { caller: { kind: "tailscale", login: "alice@example.com", name: "Alice" }, level } },
    createElement(ProposalCard, { proposal: card }),
  );
}

test("below admin, a config card's Apply is disabled with the admin tooltip", async () => {
  page = new AssistantHarness(() => Response.json({ status: "applied", message: "" }));
  await page.render(withAccess("act", CONFIG));
  const apply = page.button("Apply") as HTMLButtonElement;
  expect(apply.disabled).toBe(true);
  expect(apply.title).toStartWith("Needs admin access on this worker: ");
  expect((page.button("Discard") as HTMLButtonElement).disabled).toBe(true);
});

test("act may still delegate a task proposal", async () => {
  page = new AssistantHarness(() => Response.json({ status: "enqueued", message: "" }));
  await page.render(withAccess("act", TASK));
  expect((page.button("Delegate") as HTMLButtonElement).disabled).toBe(false);
});

test("an auto-applied outcome says so on the card", async () => {
  page = new AssistantHarness(() => Response.json({}));
  const store: ProposalStore = {
    outcomes: {
      "cfg-1": { status: "applied", message: "the worker applied it", autoApplied: true },
    },
    record: () => {},
    onApplied: () => {},
  };
  await page.render(
    createElement(
      ProposalStoreContext.Provider,
      { value: store },
      createElement(ProposalCard, { proposal: CONFIG }),
    ),
  );
  expect(page.body.querySelector("[data-auto-applied]")?.textContent).toContain(
    "Applied automatically",
  );
  expect(page.button("Apply")).toBeNull();
});

test("a failed auto-apply says so and keeps Apply available", async () => {
  page = new AssistantHarness(() => Response.json({}));
  const parsed = outcomesFromMessages([
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-proposeConfigChange",
          toolCallId: "c",
          state: "output-available",
          input: CONFIG_INPUT,
          output: { error: "Cannot read workspace.toml.", autoApplied: true },
        },
      ],
    },
  ] as UIMessage[]);
  const outcome = parsed[CONFIG.proposalId];
  expect(outcome).toEqual({
    status: "failed",
    message: "Cannot read workspace.toml.",
    autoApplied: true,
  });
  const store: ProposalStore = { outcomes: parsed, record: () => {}, onApplied: () => {} };
  await page.render(
    createElement(
      ProposalStoreContext.Provider,
      { value: store },
      createElement(ProposalCard, { proposal: CONFIG }),
    ),
  );
  expect(notice(page)).toContain("Auto-apply failed: Cannot read workspace.toml.");
  expect(page.body.querySelector("[data-auto-applied]")).toBeNull();
  expect((page.button("Apply") as HTMLButtonElement).disabled).toBe(false);
});

test("a refused apply shows the server's error and leaves the card usable", async () => {
  const harness = await mount(CONFIG, { error: "The proposed config no longer validates" }, 422);
  await harness.click(harness.button("Apply"));
  expect(notice(harness)).toBe("Could not apply: The proposed config no longer validates");
  expect(harness.button("Apply")?.disabled).toBe(false);
});
