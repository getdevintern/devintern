/**
 * Page chats in the dashboard: Ask buttons on PR rows and run pages, the
 * subject starter prompts of an empty page chat, the chats-about-this list,
 * the drawer's subject badges, and the access gates around them.
 */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  AskButton,
  SubjectChatList,
  SubjectChats,
  usePrChats,
} from "@/components/assistant/AskAssistant";
import { AssistantPanelBody, displayedChatKind } from "@/components/assistant/AssistantPanel";
import { ChatRows } from "@/components/assistant/ChatList";
import { AccessProvider } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import type { AgentPrRecord } from "@/lib/agent-prs";
import type { RunDetailResponse } from "@/lib/api";
import {
  chatsUrl,
  groupPrChats,
  parseChatList,
  parseProposalOutcome,
  PR_CHATS_URL,
  prChatKey,
} from "@/lib/assistant-api";
import type { ChatSummary } from "@/lib/assistant-api";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { AssistantOpenRequest } from "@/lib/assistant-bus";
import { contextMetadata, runAskContext, subjectStarterPrompts } from "@/lib/assistant-context";
import { parseProposalPart } from "@/lib/assistant-proposals";
import { demoAssistantFetch } from "@/lib/assistant-demo";
import { AgentPrsTable } from "@/views/AgentPrsView";
import { RunHeader } from "@/views/RunDetailView";

import { AssistantHarness } from "./assistant-fixtures.test-helpers";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

const ADMIN: AccessMe = { caller: { kind: "local" }, level: "admin", pageChatLevel: "act" };
const ACT: AccessMe = {
  caller: { kind: "tailscale", login: "a@x.io", name: "A" },
  level: "act",
  pageChatLevel: "act",
};
const READ: AccessMe = {
  caller: { kind: "tailscale", login: "r@x.io", name: "R" },
  level: "read",
  pageChatLevel: "act",
};

const ACT_DEFAULT: AccessMe = { ...ACT, pageChatLevel: "admin" };

function withAccess(me: AccessMe, element: ReactElement): ReactElement {
  return createElement(AccessProvider, { value: me }, element);
}

const PR: AgentPrRecord = {
  repo: "acme/widgets",
  prNumber: 42,
  prUrl: "https://github.com/acme/widgets/pull/42",
  createdAt: 1,
  updatedAt: 1,
};

const RETRY_STUB = {
  confirming: false,
  setConfirming: () => {},
  posting: false,
  feedback: null,
  setFeedback: () => {},
  handleRetry: async () => {},
};

function runDetail(status: "failed" | "succeeded", prNumber?: number): RunDetailResponse {
  return {
    run: {
      id: 1293,
      origin: "task",
      status,
      taskKey: "DEV-1",
      repo: "acme/widgets",
      ...(prNumber ? { prNumber, prUrl: `https://github.com/acme/widgets/pull/${prNumber}` } : {}),
      startedAt: 1,
    },
    stages: [],
    retry: { eligible: false, audit: [] },
    harnessLogs: [],
    artifacts: [],
  };
}

test("each agent PR row has an Ask button; read-only devices do not", () => {
  const html = renderToStaticMarkup(
    withAccess(ACT, createElement(AgentPrsTable, { prs: [PR], now: 2 })),
  );
  expect(html).toContain('data-testid="ask-assistant"');
  expect(html).toContain("Ask the assistant about PR acme/widgets#42");
  const readOnly = renderToStaticMarkup(
    withAccess(READ, createElement(AgentPrsTable, { prs: [PR], now: 2 })),
  );
  expect(readOnly).not.toContain('data-testid="ask-assistant"');
});

test("the run page has an Ask button that attaches the PR the run opened", () => {
  const html = renderToStaticMarkup(
    withAccess(ACT, createElement(RunHeader, { data: runDetail("failed", 42), retry: RETRY_STUB })),
  );
  expect(html).toContain("Ask the assistant about Run #1293");
  expect(runAskContext(runDetail("failed", 42).run)).toEqual({
    kind: "run",
    runId: 1293,
    pr: { repo: "acme/widgets", number: 42 },
    failed: true,
  });
  expect(runAskContext(runDetail("succeeded").run)).toEqual({ kind: "run", runId: 1293 });
  const readOnly = renderToStaticMarkup(
    withAccess(READ, createElement(RunHeader, { data: runDetail("failed"), retry: RETRY_STUB })),
  );
  expect(readOnly).not.toContain('data-testid="ask-assistant"');
});

test("Ask opens the drawer with a new chat about its subject", () => {
  page = new AssistantHarness(() => Response.json({}));
  const seen: AssistantOpenRequest[] = [];
  const stop = onOpenAssistant((request) => seen.push(request));
  const context = { kind: "pr" as const, repo: "acme/widgets", number: 42 };
  return page.render(createElement(AskButton, { context })).then(async () => {
    await page?.click(page.body.querySelector("[data-testid=ask-assistant]"));
    stop();
    expect(seen).toEqual([{ kind: "ask", context }]);
  });
});

test("starter prompts per subject, with Why did this fail? for failed runs only", () => {
  expect(subjectStarterPrompts({ kind: "run", runId: 1, failed: true })).toEqual([
    "Why did this fail?",
    "Summarize the outcome",
    "Turn its suggestions into tasks",
  ]);
  expect(subjectStarterPrompts({ kind: "run", runId: 1 })).not.toContain("Why did this fail?");
  expect(subjectStarterPrompts({ kind: "pr", repo: "web", number: 7 })).toEqual([
    "Review this PR",
    "What's risky here?",
    "Ask DevIntern for changes…",
  ]);
  expect(subjectStarterPrompts({ kind: "automation", automationId: "a" })[0]).toBe(
    "What did the last run find?",
  );
  // An Ask makes the chip the chat's subject; the global button only notes the page.
  const run = { kind: "run" as const, runId: 1, failed: true };
  expect(contextMetadata(run, { asSubject: true }).context).toEqual({ kind: "run", runId: 1 });
  expect(contextMetadata(run).context).toBeUndefined();
  expect(contextMetadata(run).pageContext).toEqual({ kind: "run", runId: 1 });
});

/** Backend: status enabled, an empty chat, the rest from the demo. */
function backend(url: string, init: RequestInit | undefined): Promise<Response> | Response {
  if (url === "/api/assistant/status") {
    return Response.json({ enabled: true, harness: "claude", supportedHarnesses: ["claude"] });
  }
  if (url.startsWith("/api/assistant/chats/")) return Response.json({ messages: [] });
  return demoAssistantFetch(url, init);
}

test("an empty page chat shows its starters under the chip; a click sends with the subject", async () => {
  page = new AssistantHarness(backend);
  await page.render(
    withAccess(
      ADMIN,
      createElement(AssistantPanelBody, {
        open: true,
        chatId: "page-1",
        context: { kind: "pr", repo: "acme/widgets", number: 42 },
        asSubject: true,
        onClearContext: () => {},
      }),
    ),
  );
  await page.settle();
  const starters = page.body.querySelector("[data-testid=subject-starters]");
  expect(starters?.textContent).toContain("Review this PR");
  expect(starters?.textContent).toContain("Ask DevIntern for changes…");
  expect(page.body.textContent).toContain("Ask about PR acme/widgets#42");
  expect(page.body.querySelector("[data-testid=open-workspace-assistant]")).not.toBeNull();
  await page.click(page.button("Review this PR"));
  await page.settle(20);
  const post = page.calls.find((call) => call.url === "/api/assistant/chat");
  const body = post?.body as { messages: Array<{ metadata?: { context?: unknown } }> };
  expect(body.messages[0]?.metadata?.context).toEqual({
    kind: "pr",
    repo: "acme/widgets",
    number: 42,
  });
});

test("by default an act device sees neither Ask nor a page chat", async () => {
  page = new AssistantHarness(backend);
  await page.render(
    withAccess(ACT_DEFAULT, createElement(AskButton, { context: { kind: "run", runId: 3 } })),
  );
  await page.settle();
  expect(page.body.querySelector("button")).toBeNull();
  await page.render(
    withAccess(
      ACT_DEFAULT,
      createElement(AssistantPanelBody, {
        open: true,
        chatId: "p-1",
        context: { kind: "run", runId: 3 },
        asSubject: true,
        onClearContext: () => {},
      }),
    ),
  );
  await page.settle();
  expect(page.body.querySelector("[data-testid=assistant-needs-access]")).not.toBeNull();
  expect(page.body.querySelector("textarea")).toBeNull();
});

test("below admin, a workspace chat is replaced by a notice; a page chat opens", async () => {
  page = new AssistantHarness(backend);
  await page.render(
    withAccess(
      ACT,
      createElement(AssistantPanelBody, {
        open: true,
        chatId: "w-1",
        context: { kind: "workspace" },
        onClearContext: () => {},
      }),
    ),
  );
  await page.settle();
  expect(page.body.querySelector("[data-testid=assistant-needs-admin]")).not.toBeNull();
  expect(page.body.querySelector("textarea")).toBeNull();
  await page.render(
    withAccess(
      ACT,
      createElement(AssistantPanelBody, {
        open: true,
        chatId: "p-1",
        context: { kind: "run", runId: 3 },
        asSubject: true,
        onClearContext: () => {},
      }),
    ),
  );
  await page.settle();
  expect(page.body.querySelector("textarea")).not.toBeNull();
  // The workspace assistant link is for admins only.
  expect(page.body.querySelector("[data-testid=open-workspace-assistant]")).toBeNull();
  expect(displayedChatKind(null, { kind: "run", runId: 3 }, false)).toBe("workspace");
});

const CHATS: ChatSummary[] = [
  {
    id: "c1",
    title: "Why did this fail?",
    updatedAt: 1000,
    active: false,
    kind: "page",
    subject: { type: "run", runId: 1293 },
  },
  {
    id: "c2",
    title: "Review this PR",
    updatedAt: 500,
    active: false,
    kind: "page",
    subject: { type: "pr", repo: "web", number: 787 },
  },
  {
    id: "c3",
    title: "Add a repo",
    updatedAt: 100,
    active: false,
    kind: "workspace",
    subject: null,
  },
];

test("the drawer's chat list shows a subject badge per chat", () => {
  const html = renderToStaticMarkup(
    createElement(ChatRows, { chats: CHATS, currentId: "c2", onPick: () => {}, now: 2000 }),
  );
  expect(html).toContain("Run #1293");
  expect(html).toContain("PR web#787");
  expect(html).toContain("Workspace");
  expect(html.match(/data-testid="chat-subject-badge"/g)).toHaveLength(3);
});

test("a subject page lists the chats about it, each reopening in the drawer", async () => {
  const context = { kind: "run" as const, runId: 1293 };
  const html = renderToStaticMarkup(
    createElement(SubjectChatList, { context, chats: CHATS.slice(0, 2), now: 2000 }),
  );
  expect(html).toContain("2 chats about this run");
  expect(renderToStaticMarkup(createElement(SubjectChatList, { context, chats: [] }))).toBe("");
  expect(chatsUrl(context)).toBe(
    `/api/assistant/chats?subject=${encodeURIComponent('{"kind":"run","runId":1293}')}`,
  );

  page = new AssistantHarness(() => Response.json({}));
  const seen: AssistantOpenRequest[] = [];
  const stop = onOpenAssistant((request) => seen.push(request));
  await page.render(createElement(SubjectChatList, { context, chats: CHATS.slice(0, 1) }));
  await page.click(page.button(/^Why did this fail\?/));
  stop();
  expect(seen).toEqual([{ kind: "chat", chatId: "c1" }]);
});

test("chat lists parse kind and subject; older servers' chats are workspace chats", () => {
  expect(
    parseChatList({
      chats: [
        {
          id: "a",
          title: "t",
          updatedAt: 1,
          kind: "page",
          subject: { type: "pr", repo: "w", number: 2 },
        },
        { id: "b", title: "t", updatedAt: 1 },
        { title: "no id" },
      ],
    }),
  ).toEqual([
    {
      id: "a",
      title: "t",
      updatedAt: 1,
      active: false,
      kind: "page",
      subject: { type: "pr", repo: "w", number: 2 },
    },
    { id: "b", title: "t", updatedAt: 1, active: false, kind: "workspace", subject: null },
  ]);
});

test("PR feedback proposals parse into a card, and dispatched outcomes carry the comment URL and run", () => {
  const part = {
    type: "tool-proposePrFeedback",
    toolCallId: "t1",
    state: "input-available",
    input: {
      proposalId: "p_1",
      rationale: "Risky",
      repo: "web",
      prNumber: 787,
      prUrl: "https://github.com/acme/web/pull/787",
      body: "Split the migration.",
    },
  };
  expect(parseProposalPart(part)).toEqual({
    kind: "prFeedback",
    toolCallId: "t1",
    proposalId: "p_1",
    rationale: "Risky",
    repo: "web",
    prNumber: 787,
    prUrl: "https://github.com/acme/web/pull/787",
    body: "Split the migration.",
  });
  expect(
    parseProposalOutcome({
      status: "dispatched",
      message: "Queued",
      url: "https://github.com/c/1",
      runId: 12,
    }),
  ).toEqual({ status: "dispatched", message: "Queued", url: "https://github.com/c/1", runId: 12 });
  expect(
    parseProposalOutcome({ status: "dispatched", message: "", url: "javascript:x", runId: -1 }),
  ).toEqual({ status: "dispatched", message: "" });
});

/** A PR list as the view renders it: one chat fetch for every row. */
function PrListWithChats({ prs }: { prs: AgentPrRecord[] }) {
  return createElement(AgentPrsTable, { prs, now: 2, chats: usePrChats() });
}

test("a PR list fetches its chats once and shows them on the matching rows", async () => {
  const other: AgentPrRecord = { ...PR, prNumber: 43, prUrl: `${PR.prUrl.slice(0, -2)}43` };
  page = new AssistantHarness(() =>
    Response.json({
      chats: [
        {
          id: "c9",
          title: "Review this PR",
          updatedAt: 1,
          kind: "page",
          subject: { type: "pr", repo: "widgets", number: 42, slug: "acme/widgets" },
        },
      ],
    }),
  );
  await page.render(withAccess(ACT, createElement(PrListWithChats, { prs: [PR, other] })));
  expect(page.calls.map((call) => call.url)).toEqual([PR_CHATS_URL]);
  const lists = page.body.querySelectorAll("[data-testid=subject-chats]");
  expect(lists).toHaveLength(1);
  expect(lists[0]?.textContent).toContain("1 chat");
});

test("below act, no chat list is fetched (the server would refuse it)", async () => {
  page = new AssistantHarness(() => Response.json({ chats: [] }));
  await page.render(
    withAccess(
      READ,
      createElement("div", null, [
        createElement(PrListWithChats, { key: "prs", prs: [PR] }),
        createElement(SubjectChats, { key: "run", context: { kind: "run", runId: 1 } }),
      ]),
    ),
  );
  expect(page.calls).toEqual([]);
});

test("PR chats group by the repo's GitHub slug, or its name without one", () => {
  const chat = (id: string, subject: ChatSummary["subject"]): ChatSummary => ({
    id,
    title: id,
    updatedAt: 1,
    active: false,
    kind: "page",
    subject,
  });
  const groups = groupPrChats([
    chat("a", { type: "pr", repo: "widgets", number: 42, slug: "Acme/Widgets" }),
    chat("b", { type: "pr", repo: "widgets", number: 42, slug: "acme/widgets" }),
    chat("c", { type: "pr", repo: "gl-repo", number: 1 }),
    chat("d", { type: "run", runId: 5 }),
  ]);
  expect(groups.get(prChatKey("acme/widgets", 42))?.map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(groups.get(prChatKey("gl-repo", 1))?.map((entry) => entry.id)).toEqual(["c"]);
  expect(groups.size).toBe(2);
});
