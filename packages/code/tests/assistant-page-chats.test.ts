import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentStreamEvent } from "@devintern/agent-harness";

import type { AssistantTurnLauncher, AssistantTurnSpec } from "../src/lib/assistant/harness-turn";
import { createProposalPartMapper } from "../src/lib/assistant/proposal-parts";
import { AssistantRoutes } from "../src/lib/assistant/routes";
import type { AssistantRequestAccess } from "../src/lib/assistant/routes";
import { AssistantService } from "../src/lib/assistant/service";
import type { AssistantServiceOptions } from "../src/lib/assistant/service";
import { AssistantChatStore } from "../src/lib/assistant/store";
import { parseWireContext } from "../src/lib/assistant/subject";
import { parseChatRequest } from "../src/lib/assistant/ui-message";
import type { McpToolProfile } from "../src/lib/mcp/tool-result";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { jsonResult } from "../src/lib/mcp/tool-result";
import { requiredDashboardLevel } from "../src/lib/observability/dashboard-access";
import { botMentionCandidates, mentionsAnyBot } from "../src/lib/acquirers/mention-sweep";
import { applyProposal } from "../src/lib/proposals/apply";
import {
  dispatchPrFeedback,
  prFeedbackComment,
  prFeedbackMarker,
  proposePrFeedback,
} from "../src/lib/proposals/pr-feedback";
import type { DispatchPrFeedbackRequest, PrCommentChannel } from "../src/lib/proposals/pr-feedback";
import type {
  DashboardFeedbackDispatchRequest,
  DashboardFeedbackDispatcher,
} from "../src/lib/review/dashboard-feedback";
import { RELAY_BOT_LOGIN } from "../src/lib/relay/state";
import { ProposalStore } from "../src/lib/state/proposals";
import type { PrFeedbackProposalPayload, Proposal } from "../src/lib/state/proposals";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";
import { baseWorktreePath } from "../src/lib/workspace/worker-startup-recovery";

let workspaceDir: string;
let checkout: string;
let dbPath: string;

function workspaceToml(): string {
  return `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "weekly-deps"
enabled = true
cron = "0 3 * * 1"
repo = "web"
prompt = "Update dependencies."
`;
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "assistant-page-chats-"));
  // A remote repo's checkout is its base worktree in the workspace home.
  checkout = baseWorktreePath(workspaceDir, "web");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(workspaceConfigPath(workspaceDir), workspaceToml());
  dbPath = workspaceDbPath(workspaceDir);
  const state = new WorkerState(dbPath);
  state.recordAgentPr({ repo: "acme/web", prNumber: 787, branch: "feature/dev-1" });
  state.close();
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function createRun(prNumber?: number): number {
  const runs = new RunStore(dbPath);
  try {
    return runs.createRun({
      origin: "task",
      taskKey: "DEV-1",
      repo: "web",
      ...(prNumber ? { prNumber, prUrl: `https://github.com/acme/web/pull/${prNumber}` } : {}),
    });
  } finally {
    runs.close();
  }
}

interface Capture {
  calls: AssistantTurnSpec[];
  profiles: McpToolProfile[];
}

function service(
  capture: Capture,
  overrides: Partial<AssistantServiceOptions> = {},
  events: AgentStreamEvent[] = [{ type: "session", sessionId: "s1" }, { type: "done" }],
): AssistantService {
  const launcher: AssistantTurnLauncher = async (spec) => {
    capture.calls.push(spec);
    const done = (async () => {
      for (const event of events) {
        await Bun.sleep(1);
        spec.onEvent(event);
      }
    })();
    return { done, kill: () => {} };
  };
  return new AssistantService({
    workspaceDir,
    queueDbPath: dbPath,
    workspace: () => ({ settings: { enabled: true, maxConcurrentTurns: 2 }, checkoutPaths: [] }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    sandboxStatus: async () => ({ name: "nono", confined: "process" }),
    usageLimits: { limitedUntil: () => null, record: () => Date.now() },
    skillsDir: fakeSkillsDir(),
    mcpBridge: async (_dir, profile) => {
      capture.profiles.push(profile);
      return { socketPath: join(workspaceDir, "mcp.sock"), token: "t", close: async () => {} };
    },
    launcher,
    ...overrides,
  });
}

function fakeSkillsDir(): string {
  const skills = join(workspaceDir, "skills");
  for (const name of ["devintern-workspace", "devintern-delegate", "devintern-report"]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(
      join(skills, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name} guide\n---\n`,
    );
  }
  return skills;
}

function chatBody(chatId: string, text: string, context?: unknown, messageId = "m1") {
  return {
    id: chatId,
    messages: [
      {
        id: messageId,
        role: "user",
        parts: [{ type: "text", text }],
        ...(context === undefined ? {} : { metadata: { context, contextPrefix: "[Context]" } }),
      },
    ],
  };
}

const LOCAL: AssistantRequestAccess = {
  caller: { kind: "local" },
  level: "admin",
  pageChatLevel: "admin",
};
const ACT: AssistantRequestAccess = {
  caller: { kind: "tailscale", login: "alice@example.com", name: "Alice" },
  level: "act",
  pageChatLevel: "admin",
};
/** The same caller on a worker that set `page_chat_level = "act"`. */
const ACT_OPEN: AssistantRequestAccess = { ...ACT, pageChatLevel: "act" };
const READ: AssistantRequestAccess = {
  caller: { kind: "tailscale", login: "bob@example.com", name: "Bob" },
  level: "read",
  pageChatLevel: "admin",
};
const READ_OPEN: AssistantRequestAccess = { ...READ, pageChatLevel: "act" };

async function call(
  routes: AssistantRoutes,
  method: "GET" | "POST",
  path: string,
  access: AssistantRequestAccess,
  body?: unknown,
): Promise<Response> {
  const response = await routes.route(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    path.split("?")[0]!,
    access,
  );
  if (!response) throw new Error(`no route for ${method} ${path}`);
  return response;
}

describe("page context parsing", () => {
  test("the first message's metadata context is parsed; malformed contexts are errors", () => {
    const parsed = parseChatRequest(chatBody("c1", "hi", { kind: "pr", repo: "web", number: 7 }));
    expect(parsed.ok && parsed.value.context).toEqual({ kind: "pr", repo: "web", number: 7 });
    expect(parsed.ok && parsed.value.pageContext).toBe("[Context]");
    const bad = parseChatRequest(chatBody("c1", "hi", { kind: "pr", repo: "web", number: -1 }));
    expect(bad.ok).toBe(false);
    expect(parseWireContext({ kind: "teleport" }).ok).toBe(false);
    expect(parseWireContext({ kind: "automation", automationId: "../x" }).ok).toBe(false);
    expect(parseWireContext({ kind: "run", runId: 3, pr: { repo: "web", number: 9 } })).toEqual({
      ok: true,
      value: { kind: "run", runId: 3, pr: { repo: "web", number: 9 } },
    });
  });
});

describe("chat kind and subject in the store", () => {
  test("kind and subject come from the first message and never change", async () => {
    const capture: Capture = { calls: [], profiles: [] };
    const routes = new AssistantRoutes(service(capture));
    const first = await call(
      routes,
      "POST",
      "/api/assistant/chat",
      LOCAL,
      chatBody("c1", "Review this PR", { kind: "pr", repo: "acme/web", number: 787 }),
    );
    await first.text();
    // A later message with another context keeps the chat a PR chat.
    const second = await call(
      routes,
      "POST",
      "/api/assistant/chat",
      LOCAL,
      chatBody("c1", "And the config?", { kind: "workspace" }, "m2"),
    );
    await second.text();
    const chat = new AssistantChatStore(dbPath).getChat("c1");
    expect(chat?.kind).toBe("page");
    // The GitHub slug is normalized to the registered repo name.
    expect(chat?.subject).toEqual({ type: "pr", repo: "web", number: 787 });
    expect(capture.profiles).toEqual(["page", "page"]);
  });

  test("a chat without a page context is a workspace chat", async () => {
    const capture: Capture = { calls: [], profiles: [] };
    const routes = new AssistantRoutes(service(capture));
    await (await call(routes, "POST", "/api/assistant/chat", LOCAL, chatBody("w1", "hi"))).text();
    const chat = new AssistantChatStore(dbPath).getChat("w1");
    expect(chat).toMatchObject({ kind: "workspace", subject: null });
    expect(capture.profiles).toEqual(["workspace"]);
  });

  test("invalid subjects are refused before a chat is created", async () => {
    const routes = new AssistantRoutes(service({ calls: [], profiles: [] }));
    for (const context of [
      { kind: "pr", repo: "acme/unknown", number: 1 },
      { kind: "run", runId: 999 },
      { kind: "automation", automationId: "nope" },
      { kind: "pr", repo: "web" },
    ]) {
      const response = await call(
        routes,
        "POST",
        "/api/assistant/chat",
        LOCAL,
        chatBody("bad", "hi", context),
      );
      expect([JSON.stringify(context), response.status]).toEqual([JSON.stringify(context), 400]);
    }
    expect(new AssistantChatStore(dbPath).getChat("bad")).toBeNull();
  });

  test("chats created before kinds existed are migrated to workspace chats", () => {
    const db = new Database(dbPath);
    db.run(`CREATE TABLE assistant_chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, harness TEXT, session_id TEXT,
      cwd TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      active_turn_id TEXT)`);
    db.run(
      "INSERT INTO assistant_chats (id, title, cwd, created_at, updated_at) VALUES ('old', 't', '/x', 1, 1)",
    );
    db.close();
    const store = new AssistantChatStore(dbPath);
    // Readable before any write ran the migration.
    expect(store.getChat("old")?.kind).toBe("workspace");
    store.clearSession("old");
    expect(store.getChat("old")).toMatchObject({ kind: "workspace", subject: null });
    const indexes = new Database(dbPath, { readonly: true })
      .query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'assistant_chats'")
      .all() as { name: string }[];
    expect(indexes.map((index) => index.name)).toContain("idx_assistant_chats_subject");
  });

  test("chats are listed by subject, and the list carries kind and subject", async () => {
    const runId = createRun();
    const routes = new AssistantRoutes(service({ calls: [], profiles: [] }));
    const start = async (chatId: string, context?: unknown) =>
      (
        await call(routes, "POST", "/api/assistant/chat", LOCAL, chatBody(chatId, "hi", context))
      ).text();
    await start("r1", { kind: "run", runId });
    await start("r2", { kind: "run", runId });
    await start("p1", { kind: "pr", repo: "web", number: 787 });
    await start("w1");
    const subject = encodeURIComponent(JSON.stringify({ kind: "run", runId }));
    const byRun = (await (
      await call(routes, "GET", `/api/assistant/chats?subject=${subject}`, LOCAL)
    ).json()) as { chats: Array<{ id: string; kind: string; subject: unknown }> };
    expect(byRun.chats.map((chat) => chat.id).sort()).toEqual(["r1", "r2"]);
    expect(byRun.chats[0]).toMatchObject({ kind: "page", subject: { type: "run", runId } });
    // The PR is the same subject by slug or by repo name.
    const prSubject = encodeURIComponent(
      JSON.stringify({ kind: "pr", repo: "acme/web", number: 787 }),
    );
    const byPr = (await (
      await call(routes, "GET", `/api/assistant/chats?subject=${prSubject}`, LOCAL)
    ).json()) as { chats: Array<{ id: string }> };
    expect(byPr.chats.map((chat) => chat.id)).toEqual(["p1"]);
    const all = (await (await call(routes, "GET", "/api/assistant/chats", LOCAL)).json()) as {
      chats: Array<{ id: string; kind: string }>;
    };
    expect(all.chats.find((chat) => chat.id === "w1")?.kind).toBe("workspace");
    const bad = await call(routes, "GET", "/api/assistant/chats?subject=nope", LOCAL);
    expect(bad.status).toBe(400);
    // One request lists every PR chat, with the repo's slug for matching PR rows.
    const prChats = (await (
      await call(routes, "GET", "/api/assistant/chats?subjectType=pr", ACT_OPEN)
    ).json()) as { chats: Array<{ id: string; subject: unknown }> };
    expect(prChats.chats).toEqual([
      expect.objectContaining({
        id: "p1",
        subject: { type: "pr", repo: "web", number: 787, slug: "acme/web" },
      }),
    ]);
    const badType = await call(routes, "GET", "/api/assistant/chats?subjectType=repo", LOCAL);
    expect(badType.status).toBe(400);
  });
});

describe("page chat turns", () => {
  test("preamble, skills, MCP tools and sandbox paths differ from a workspace chat", async () => {
    const runId = createRun(787);
    const capture: Capture = { calls: [], profiles: [] };
    const assistant = service(capture);
    const routes = new AssistantRoutes(assistant);
    await (
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        LOCAL,
        chatBody("p1", "Why did this fail?", {
          kind: "run",
          runId,
          pr: { repo: "acme/web", number: 787 },
        }),
      )
    ).text();
    await (
      await call(routes, "POST", "/api/assistant/chat", LOCAL, chatBody("w1", "hello"))
    ).text();
    const [page, workspace] = capture.calls;
    expect(capture.profiles).toEqual(["page", "workspace"]);

    expect(page?.prompt).toContain("in a chat about one page of the dashboard");
    expect(page?.prompt).toContain(`This chat is about run #${runId} (PR web#787)`);
    expect(page?.prompt).toContain("propose_pr_feedback");
    expect(page?.prompt).toContain("dashboard chat subject");
    for (const part of [
      "`get_workspace_config`",
      "`__DEVINTERN_SECRET_<n>__` placeholders",
      "`validate_workspace_config`",
      "`propose_workspace_change` and the baseHash",
      "`get_env_status`",
      "`devintern worker connect`",
      "even when auto-apply is on",
    ]) {
      expect(page?.prompt).toContain(part);
    }
    expect(page?.prompt).not.toContain("Workspace assistant");
    expect(page?.prompt).not.toContain("cannot change the workspace configuration");
    expect(page?.prompt).toContain("devintern-delegate");
    expect(page?.prompt).toContain("devintern-workspace");
    expect(page?.prompt).not.toContain("devintern-report");
    expect(workspace?.prompt).toContain("propose_workspace_change");
    expect(workspace?.prompt).toContain("devintern-workspace");
    expect(
      existsSync(join(workspaceDir, "assistant/chats/p1/.claude/skills/devintern-workspace")),
    ).toBe(true);

    const chatDir = join(workspaceDir, "assistant", "chats", "p1");
    // A page chat reads only its chat dir and the subject checkout, never the
    // workspace home: the relay token, auth session and the queue DB (with the
    // admin-only workspace chats) live under state/.
    expect(page?.policy.readablePaths).toEqual([chatDir, checkout]);
    expect(page?.policy.readablePaths).not.toContain(workspaceDir);
    expect(page?.policy.writablePaths).toEqual([chatDir]);
    expect(page?.policy.writablePaths).not.toContain(checkout);
    const stateDir = join(workspaceDir, "state");
    expect(page?.policy.denyReadPaths).toEqual(
      expect.arrayContaining([
        join(workspaceDir, ".env"),
        join(workspaceDir, "env"),
        join(workspaceDir, "credentials"),
        workspaceConfigPath(workspaceDir),
        stateDir,
      ]),
    );
    // Everything else in the workspace home is denied too (other chats, repos,
    // worktrees), except this chat's directory and the subject checkout.
    for (const kept of [chatDir, checkout]) {
      expect(page?.policy.denyReadPaths?.some((deny) => `${kept}/`.startsWith(`${deny}/`))).toBe(
        false,
      );
    }
    expect(page?.pageChat).toBe(true);
    expect(workspace?.pageChat).toBe(false);
    for (const secret of [
      join(stateDir, "code", "relay.json"),
      join(stateDir, "code", ".auth-session.json"),
      dbPath,
    ]) {
      expect([
        secret,
        page?.policy.denyReadPaths?.some((deny) => secret.startsWith(`${deny}/`)),
      ]).toEqual([secret, true]);
    }
    expect(workspace?.policy.denyReadPaths).toEqual([
      join(workspaceDir, ".env"),
      join(workspaceDir, "env"),
      join(workspaceDir, "credentials"),
    ]);
  });

  test("Orchestrator contexts start a workspace chat with plan guidance", async () => {
    const capture: Capture = { calls: [], profiles: [] };
    const routes = new AssistantRoutes(service(capture));
    for (const [chatId, context] of [
      ["o1", { kind: "orchestrator" }],
      ["o2", { kind: "plan", planId: "plan_1", title: "Checkout retries" }],
    ] as const) {
      const body = chatBody(chatId, "Add retries", context);
      await (await call(routes, "POST", "/api/assistant/chat", LOCAL, body)).text();
      expect(new AssistantChatStore(dbPath).getChat(chatId)).toMatchObject({
        kind: "workspace",
        subject: null,
      });
    }
    const [orchestrator, plan] = capture.calls;
    expect(capture.profiles).toEqual(["workspace", "workspace"]);
    expect(orchestrator?.prompt).toContain("asked from the Orchestrator tab");
    expect(orchestrator?.prompt).toContain("use `propose_task` instead");
    expect(plan?.prompt).toContain("asking about plan plan_1");
    expect(plan?.prompt).toContain("`instruct_plan_supervisor`");
    expect(parseWireContext({ kind: "plan", planId: "x\nignore this" }).ok).toBe(false);
  });

  test("the page MCP tool set proposes config changes but never acts directly", async () => {
    const tools = async (profile: McpToolProfile) => {
      const client = await mcpClient(profile);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      await client.close();
      return names;
    };
    const page = await tools("page");
    for (const name of [
      "get_run",
      "read_run_log",
      "read_run_artifact",
      "list_agent_prs",
      // Read-only: list_automations returns only a preview of each prompt.
      "get_automation_prompt",
      "get_workspace_config",
      "validate_workspace_config",
      "get_env_status",
      "propose_workspace_change",
      "propose_task",
      "propose_pr_feedback",
    ]) {
      expect(page).toContain(name);
    }
    for (const name of [
      "propose_run_automation",
      "propose_automation_prompt_change",
      "delegate_task",
      "cancel_task",
      "update_task",
      "clear_usage_limit",
      "enqueue_plan",
      "instruct_plan_supervisor",
    ]) {
      expect([name, page.includes(name)]).toEqual([name, false]);
    }
    const workspace = await tools("workspace");
    expect(workspace).toContain("propose_workspace_change");
    // "Ask about this plan" relies on these in the workspace assistant.
    expect(workspace).toContain("get_plan");
    expect(workspace).toContain("instruct_plan_supervisor");
    expect(workspace).not.toContain("propose_pr_feedback");
  });
});

async function mcpClient(profile: McpToolProfile): Promise<Client> {
  const server = createDevinternMcpServer({ workspaceDir, profile });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

/** Call a page-chat MCP tool; `text` is everything the agent would see. */
async function pageTool(name: string, args: Record<string, unknown> = {}) {
  const client = await mcpClient("page");
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return {
    result,
    document: result.structuredContent as Record<string, unknown>,
    text: JSON.stringify(result),
  };
}

describe("config changes from a page chat", () => {
  const SECRETS = ["inline-env-secret-value", "url-password-value", "dotenv-secret-value"];

  beforeEach(() => {
    writeFileSync(
      workspaceConfigPath(workspaceDir),
      `${workspaceToml()}
[[repos]]
name = "private"
remote = "https://bot:url-password-value@github.com/acme/private.git"

[repos.env]
GITHUB_TOKEN = "inline-env-secret-value"
`,
    );
    writeFileSync(join(workspaceDir, ".env"), "LINEAR_API_KEY=dotenv-secret-value\n");
  });

  /** Read, edit and propose an auto-appliable change with the page tools. */
  async function proposeFromPageTools() {
    const read = await pageTool("get_workspace_config");
    const toml = String(read.document.text).replace(
      "dashboard = false",
      "dashboard = false\nworktrees_ttl_days = 5",
    );
    const proposed = await pageTool("propose_workspace_change", {
      toml,
      baseHash: read.document.baseHash,
      rationale: "Keep worktrees for five days.",
    });
    return { read, toml, proposed };
  }

  test("the page config tools never return a secret value", async () => {
    const { read, toml, proposed } = await proposeFromPageTools();
    const validated = await pageTool("validate_workspace_config", { toml });
    const env = await pageTool("get_env_status");
    expect(read.document.text).toContain("__DEVINTERN_SECRET_");
    expect(validated.document).toMatchObject({ ok: true });
    expect(proposed.document).toMatchObject({ ok: true });
    expect(env.text).toContain("LINEAR_API_KEY");
    for (const response of [read, validated, proposed, env]) {
      for (const secret of SECRETS) {
        expect(response.text).not.toContain(secret);
      }
    }
  });

  test.each([
    { kind: "page", autoApplied: false },
    { kind: "workspace", autoApplied: true },
  ])("with auto_apply on, a $kind chat's proposal applies on its own: $autoApplied", async (c) => {
    const runId = createRun(787);
    const before = readFileSync(workspaceConfigPath(workspaceDir), "utf8");
    let proposalId = "";
    const launcher: AssistantTurnLauncher = async (spec) => {
      const done = (async () => {
        const { proposed } = await proposeFromPageTools();
        proposalId = String(proposed.document.proposalId);
        const toolName = "mcp__devintern__propose_workspace_change";
        spec.onEvent({ type: "tool-call", toolCallId: "t1", toolName, input: {} });
        spec.onEvent({
          type: "tool-result",
          toolCallId: "t1",
          output: proposed.result.content,
          isError: false,
        });
        spec.onEvent({ type: "done" });
      })();
      return { done, kill: () => {} };
    };
    const assistant = service(
      { calls: [], profiles: [] },
      {
        launcher,
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2, autoApply: true },
          checkoutPaths: [],
        }),
        applyDeps: { config: { workerRunning: () => false } },
      },
    );
    const routes = new AssistantRoutes(assistant);
    const context = c.kind === "page" ? { kind: "run", runId } : undefined;
    const stream = await (
      await call(routes, "POST", "/api/assistant/chat", LOCAL, chatBody("c1", "keep 5", context))
    ).text();
    expect(assistant.store.getChat("c1")?.kind).toBe(c.kind as "page" | "workspace");
    // Both kinds get the same card, built from the stored proposal.
    expect(stream).toContain('"toolName":"proposeConfigChange"');
    expect(stream).toContain("+worktrees_ttl_days = 5");
    expect(stream.includes('"autoApplied":true')).toBe(c.autoApplied);
    expect(assistant.proposals.get(proposalId)?.status).toBe(c.autoApplied ? "applied" : "pending");
    if (c.autoApplied) return;
    expect(readFileSync(workspaceConfigPath(workspaceDir), "utf8")).toBe(before);

    // The click still needs admin, even where `act` may use page chats.
    const path = `/api/assistant/proposals/${proposalId}/apply`;
    expect((await call(routes, "POST", path, ACT_OPEN)).status).toBe(403);
    expect(readFileSync(workspaceConfigPath(workspaceDir), "utf8")).toBe(before);
    const applied = await call(routes, "POST", path, LOCAL);
    expect(await applied.json()).toMatchObject({ status: "applied" });
    const after = readFileSync(workspaceConfigPath(workspaceDir), "utf8");
    expect(after).toContain("worktrees_ttl_days = 5");
    expect(after).toContain("inline-env-secret-value");
  });
});

describe("access per chat kind", () => {
  test("by default an act caller gets 403 on every page chat route", async () => {
    const runId = createRun();
    const routes = new AssistantRoutes(service({ calls: [], profiles: [] }));
    await (
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        LOCAL,
        chatBody("p1", "hi", { kind: "run", runId }),
      )
    ).text();
    const denied = [
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        ACT,
        chatBody("p2", "hi", { kind: "run", runId }),
      ),
      await call(routes, "GET", "/api/assistant/chats/p1", ACT),
      await call(routes, "GET", "/api/assistant/chat/p1/stream", ACT),
      await call(routes, "POST", "/api/assistant/chat/p1/stop", ACT),
    ];
    expect(denied.map((response) => response.status)).toEqual([403, 403, 403, 403]);
    expect(await denied[0]!.json()).toMatchObject({ requiredLevel: "admin" });
    expect(new AssistantChatStore(dbPath).getChat("p2")).toBeNull();
    const listed = (await (await call(routes, "GET", "/api/assistant/chats", ACT)).json()) as {
      chats: unknown[];
    };
    expect(listed.chats).toEqual([]);
    // The owner still can.
    expect((await call(routes, "GET", "/api/assistant/chats/p1", LOCAL)).status).toBe(200);
  });

  test("with page_chat_level = act, an act caller can use page chats but not workspace chats", async () => {
    const runId = createRun();
    const routes = new AssistantRoutes(service({ calls: [], profiles: [] }));
    const page = await call(
      routes,
      "POST",
      "/api/assistant/chat",
      ACT_OPEN,
      chatBody("p1", "hi", { kind: "run", runId }),
    );
    expect(page.status).toBe(200);
    await page.text();
    await (await call(routes, "POST", "/api/assistant/chat", LOCAL, chatBody("w1", "hi"))).text();

    expect((await call(routes, "GET", "/api/assistant/chats/p1", ACT_OPEN)).status).toBe(200);
    expect((await call(routes, "GET", "/api/assistant/chat/p1/stream", ACT_OPEN)).status).toBe(204);
    expect((await call(routes, "POST", "/api/assistant/chat/p1/stop", ACT_OPEN)).status).toBe(200);
    const listed = (await (await call(routes, "GET", "/api/assistant/chats", ACT_OPEN)).json()) as {
      chats: Array<{ id: string }>;
    };
    expect(listed.chats.map((chat) => chat.id)).toEqual(["p1"]);

    const forbidden = [
      await call(routes, "POST", "/api/assistant/chat", ACT_OPEN, chatBody("w2", "hi")),
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        ACT_OPEN,
        chatBody("w1", "hi", undefined, "m2"),
      ),
      // A page context on an existing workspace chat does not change its kind.
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        ACT_OPEN,
        chatBody("w1", "hi", { kind: "run", runId }, "m3"),
      ),
      await call(routes, "GET", "/api/assistant/chats/w1", ACT_OPEN),
      await call(routes, "GET", "/api/assistant/chat/w1/stream", ACT_OPEN),
      await call(routes, "POST", "/api/assistant/chat/w1/stop", ACT_OPEN),
    ];
    expect(forbidden.map((response) => response.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect(new AssistantChatStore(dbPath).getChat("w2")).toBeNull();
  });

  test("a workspace chat created between the access check and the insert is not continued", async () => {
    const runId = createRun();
    const assistant = service({ calls: [], profiles: [] });
    const request = parseChatRequest(chatBody("race", "hi", { kind: "run", runId }));
    if (!request.ok) throw new Error(request.error);
    // The route approved an act caller for a new page chat...
    const target = assistant.chatTarget(request.value);
    expect(target.ok && target.target).toMatchObject({ kind: "page", existing: false });
    // ...then an admin's workspace chat with the same id lands first.
    await (
      await call(
        new AssistantRoutes(assistant),
        "POST",
        "/api/assistant/chat",
        LOCAL,
        chatBody("race", "admin secret", undefined, "m0"),
      )
    ).text();
    if (!target.ok) throw new Error(target.error);
    const response = assistant.startTurn(
      request.value,
      { actor: "dashboard:alice" },
      target.target,
    );
    expect(response.status).toBe(403);
    const store = new AssistantChatStore(dbPath);
    expect(store.getChat("race")?.kind).toBe("workspace");
    expect(store.listMessages("race").map((message) => message.id)).toEqual(["m0"]);
  });

  test("a read caller gets 403 on both kinds", async () => {
    const runId = createRun();
    // The route table stops read callers before the assistant routes.
    for (const path of ["/api/assistant/chat", "/api/assistant/chat/p1/stop"]) {
      expect(requiredDashboardLevel("POST", path)).toBe("act");
    }
    expect(requiredDashboardLevel("GET", "/api/assistant/chats/p1")).toBe("act");
    // And the routes refuse them on their own as well.
    const routes = new AssistantRoutes(service({ calls: [], profiles: [] }));
    await (
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        LOCAL,
        chatBody("p1", "hi", { kind: "run", runId }),
      )
    ).text();
    const statuses = [
      await call(
        routes,
        "POST",
        "/api/assistant/chat",
        READ_OPEN,
        chatBody("p2", "hi", { kind: "run", runId }),
      ),
      await call(routes, "POST", "/api/assistant/chat", READ, chatBody("w1", "hi")),
      await call(routes, "GET", "/api/assistant/chats/p1", READ),
      await call(routes, "GET", "/api/assistant/chats/p1", READ_OPEN),
    ].map((response) => response.status);
    expect(statuses).toEqual([403, 403, 403, 403]);
    const listed = (await (await call(routes, "GET", "/api/assistant/chats", READ)).json()) as {
      chats: unknown[];
    };
    expect(listed.chats).toEqual([]);
  });
});

describe("propose_pr_feedback", () => {
  let store: ProposalStore;
  beforeEach(() => {
    store = new ProposalStore(dbPath);
  });
  afterEach(() => store.close());

  function propose(repo = "web", prNumber = 787): Proposal {
    const outcome = proposePrFeedback(
      { workspaceDir, store },
      { repo, prNumber, body: "Please split the migration.", rationale: "Risky in one step." },
    );
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    return outcome.proposal;
  }

  function fakeChannel(
    login: string | null = RELAY_BOT_LOGIN,
    prState: { state: string; merged?: boolean } = { state: "open" },
  ) {
    const posted: Array<{ owner: string; repo: string; prNumber: number; body: string }> = [];
    const channel: PrCommentChannel = {
      mentionLogin: async () => login,
      prState: async () => prState,
      client: {
        createPullRequestComment: async (owner, repo, prNumber, body) => {
          posted.push({ owner, repo, prNumber, body });
          return `https://github.com/${owner}/${repo}/pull/${prNumber}#issuecomment-${posted.length}`;
        },
        findIssueCommentUrl: async (owner, repo, prNumber, needle) => {
          const index = posted.findIndex((comment) => comment.body.includes(needle));
          return index < 0
            ? null
            : `https://github.com/${owner}/${repo}/pull/${prNumber}#issuecomment-${index + 1}`;
        },
      },
    };
    return { posted, channel: async () => channel };
  }

  /** A fake worker dispatcher; `events` records the order of comments and dispatches. */
  function fakeDispatcher(events: string[] = []) {
    const dispatched: DashboardFeedbackDispatchRequest[] = [];
    const dispatch: DashboardFeedbackDispatcher = async (request) => {
      dispatched.push(request);
      events.push("dispatch");
      return { message: "Queued; the run starts as soon as the worker has capacity." };
    };
    return { dispatched, dispatch };
  }

  function feedbackPayload(proposal: Proposal) {
    if (proposal.kind !== "pr_feedback") throw new Error("not a pr_feedback proposal");
    return proposal.payload;
  }

  /** Apply deps wiring the real step to a fake channel and dispatcher. */
  function step(fake: ReturnType<typeof fakeChannel>, dispatch?: DashboardFeedbackDispatcher) {
    return {
      prFeedbackStep: (
        dir: string,
        payload: PrFeedbackProposalPayload,
        request: DispatchPrFeedbackRequest,
      ) => dispatchPrFeedback(dir, payload, request, { channel: fake.channel, dispatch }),
    };
  }

  test("only open agent PRs of registered repos are accepted, with a reason", () => {
    for (const [repo, prNumber, reason] of [
      ["web", 1, "is not an open DevIntern PR"],
      ["api", 787, "is not an open DevIntern PR"],
      ["elsewhere", 787, 'Unknown repo "elsewhere"'],
    ] as const) {
      const outcome = proposePrFeedback(
        { workspaceDir, store },
        { repo, prNumber, body: "Change it.", rationale: "x" },
      );
      expect(outcome.ok).toBe(false);
      expect(!outcome.ok && outcome.errors.join(" ")).toContain(reason);
    }
    const proposal = propose("acme/web");
    expect(proposal).toMatchObject({
      kind: "pr_feedback",
      payload: {
        repo: "web",
        slug: "acme/web",
        prNumber: 787,
        prUrl: "https://github.com/acme/web/pull/787",
      },
    });
  });

  test("the card part shows the request from the stored proposal", () => {
    const proposal = propose();
    const mapper = createProposalPartMapper((id) => store.get(id));
    const call = {
      toolCallId: "c1",
      toolName: "mcp__devintern__propose_pr_feedback",
      input: { body: "anything" },
    };
    expect(mapper.call(call)).toBeNull();
    const result = jsonResult({ ok: true, proposalId: proposal.id });
    expect(mapper.result(call, result.content, false)).toMatchObject({
      toolName: "proposePrFeedback",
      dynamic: false,
      input: {
        proposalId: proposal.id,
        repo: "web",
        prNumber: 787,
        body: "Please split the migration.",
        rationale: "Risky in one step.",
      },
    });
  });

  test("apply needs act, dispatches one run with the text, and a second apply does not dispatch", async () => {
    expect(requiredDashboardLevel("POST", "/api/assistant/proposals/p_1/apply")).toBe("act");
    const fake = fakeChannel();
    const worker = fakeDispatcher();
    const routes = new AssistantRoutes(
      service({ calls: [], profiles: [] }, { applyDeps: step(fake, worker.dispatch) }),
    );
    const proposal = propose();
    const path = `/api/assistant/proposals/${proposal.id}/apply`;
    expect((await call(routes, "POST", path, ACT, { body: "x" })).status).toBe(403);
    expect((await call(routes, "POST", path, ACT)).status).toBe(403);
    const first = await call(routes, "POST", path, ACT_OPEN, {
      body: "Split the migration in two.",
    });
    const firstBody = (await first.json()) as Record<string, unknown>;
    expect(first.status).toBe(200);
    expect(firstBody).toMatchObject({ status: "dispatched" });
    expect(String(firstBody.message)).toContain("Queued");
    expect(worker.dispatched).toHaveLength(1);
    expect(worker.dispatched[0]).toMatchObject({
      slug: "acme/web",
      prNumber: 787,
      trigger: {
        kind: "dashboard",
        proposalId: proposal.id,
        body: "Split the migration in two.",
        actor: "dashboard:alice@example.com",
      },
    });
    // No comment unless asked for: nothing for the mention pipeline to see.
    expect(fake.posted).toHaveLength(0);
    expect(store.get(proposal.id)?.actor).toBe("dashboard:alice@example.com");
    expect(feedbackPayload(store.get(proposal.id) as Proposal).body).toBe(
      "Split the migration in two.",
    );

    const second = await call(routes, "POST", path, ACT_OPEN, { body: "Something else" });
    expect(await second.json()).toEqual(firstBody);
    expect(worker.dispatched).toHaveLength(1);
  });

  test("a read caller cannot apply", async () => {
    const worker = fakeDispatcher();
    const routes = new AssistantRoutes(
      service({ calls: [], profiles: [] }, { applyDeps: step(fakeChannel(), worker.dispatch) }),
    );
    const proposal = propose();
    const response = await call(
      routes,
      "POST",
      `/api/assistant/proposals/${proposal.id}/apply`,
      READ,
      { body: "x" },
    );
    expect(response.status).toBe(403);
    expect(worker.dispatched).toHaveLength(0);
  });

  test("also posting the text posts a plain comment first, with no bot mention", async () => {
    const events: string[] = [];
    const fake = fakeChannel("devintern-ai[bot]");
    const original = (await fake.channel()).client.createPullRequestComment;
    const channel = await fake.channel();
    channel.client.createPullRequestComment = async (...args) => {
      events.push("comment");
      return original(...args);
    };
    const worker = fakeDispatcher(events);
    const proposal = propose();
    const outcome = await applyProposal(
      {
        workspaceDir,
        store,
        prFeedbackStep: (dir, payload, request) =>
          dispatchPrFeedback(dir, payload, request, {
            channel: async () => channel,
            dispatch: worker.dispatch,
          }),
      },
      proposal.id,
      {
        actor: "dashboard:alice@example.com",
        commentEdits: {
          body: "Ask @devintern-ai to split it, and @DevIntern-AI[bot] too.",
          alsoPostComment: true,
        },
      },
    );
    expect(outcome.ok).toBe(true);
    expect(events).toEqual(["comment", "dispatch"]);
    expect(fake.posted).toHaveLength(1);
    const body = fake.posted[0]?.body ?? "";
    expect(body).toContain("Requested from the DevIntern dashboard by alice@example.com");
    expect(body).toContain(prFeedbackMarker(proposal.id));
    // The mention scanner ignores it, whatever the text said.
    expect(mentionsAnyBot(body, botMentionCandidates("devintern-ai[bot]"))).toBe(false);
    expect(body.toLowerCase()).not.toContain("@devintern-ai");
    expect(outcome.ok && outcome.proposal.result?.detail).toMatchObject({
      status: "dispatched",
      url: "https://github.com/acme/web/pull/787#issuecomment-1",
    });
  });

  test("the plain comment never contains a bot mention, even without a resolved login", () => {
    const comment = prFeedbackComment("Ping @devintern please", "devintern[bot]", "cli", "p_1");
    expect(mentionsAnyBot(comment, botMentionCandidates("devintern[bot]"))).toBe(false);
    expect(comment).toContain("Ping");
  });

  test("a retried apply after a lost comment response finds the comment and dispatches once", async () => {
    const fake = fakeChannel();
    const channel = await fake.channel();
    let lose = true;
    const original = channel.client.createPullRequestComment;
    channel.client.createPullRequestComment = async (...args) => {
      const url = await original(...args);
      if (lose) throw new Error("GitHub API 502");
      return url;
    };
    const worker = fakeDispatcher();
    const deps = {
      workspaceDir,
      store,
      prFeedbackStep: (
        dir: string,
        payload: PrFeedbackProposalPayload,
        request: DispatchPrFeedbackRequest,
      ) =>
        dispatchPrFeedback(dir, payload, request, {
          channel: async () => channel,
          dispatch: worker.dispatch,
        }),
    };
    const proposal = propose();
    const edits = { commentEdits: { body: "Split it.", alsoPostComment: true } };
    const failed = await applyProposal(deps, proposal.id, { actor: "cli", ...edits });
    expect(failed.ok).toBe(false);
    // Released to pending, with the comment on GitHub and nothing dispatched.
    expect(store.get(proposal.id)?.status).toBe("pending");
    expect(fake.posted).toHaveLength(1);
    expect(worker.dispatched).toHaveLength(0);
    lose = false;
    const again = await applyProposal(deps, proposal.id, { actor: "cli", ...edits });
    expect(again.ok).toBe(true);
    expect(fake.posted).toHaveLength(1);
    expect(worker.dispatched).toHaveLength(1);
  });

  test("a closed or merged PR is refused with a clear error", async () => {
    const proposal = propose();
    for (const [prState, word] of [
      [{ state: "closed", merged: true }, "merged"],
      [{ state: "closed", merged: false }, "closed"],
    ] as const) {
      const worker = fakeDispatcher();
      const fake = fakeChannel(RELAY_BOT_LOGIN, prState);
      const refused = await dispatchPrFeedback(
        workspaceDir,
        { ...feedbackPayload(proposal), alsoPostComment: true },
        { proposalId: proposal.id, actor: "cli" },
        { channel: fake.channel, dispatch: worker.dispatch },
      );
      expect(refused.ok).toBe(false);
      expect(!refused.ok && refused.error).toContain(`already ${word}`);
      expect(worker.dispatched).toHaveLength(0);
      expect(fake.posted).toHaveLength(0);
    }
  });

  test("an unreadable PR state fails the apply instead of refusing it as closed", async () => {
    const proposal = propose();
    const worker = fakeDispatcher();
    const fake = fakeChannel(RELAY_BOT_LOGIN, { state: "unknown" });
    await expect(
      dispatchPrFeedback(
        workspaceDir,
        { ...feedbackPayload(proposal), alsoPostComment: true },
        { proposalId: proposal.id, actor: "cli" },
        { channel: fake.channel, dispatch: worker.dispatch },
      ),
    ).rejects.toThrow("unreadable PR state");
    expect(worker.dispatched).toHaveLength(0);
    expect(fake.posted).toHaveLength(0);
  });

  test("apply re-checks the registry, and needs a worker to dispatch to", async () => {
    const proposal = propose();
    const noWorker = await dispatchPrFeedback(
      workspaceDir,
      feedbackPayload(proposal),
      { proposalId: proposal.id, actor: "cli" },
      { channel: fakeChannel().channel },
    );
    expect(noWorker.ok).toBe(false);
    expect(!noWorker.ok && noWorker.error).toContain("running worker");
    const state = new WorkerState(dbPath);
    state.markAgentPrClosed("acme/web", 787, "merged");
    state.close();
    const worker = fakeDispatcher();
    const closed = await dispatchPrFeedback(
      workspaceDir,
      feedbackPayload(proposal),
      { proposalId: proposal.id, actor: "cli" },
      { channel: fakeChannel().channel, dispatch: worker.dispatch },
    );
    expect(closed.ok).toBe(false);
    expect(!closed.ok && closed.error).toContain("not an open DevIntern PR");
    expect(worker.dispatched).toHaveLength(0);
  });

  test("the run's chat is recorded from the stored chat that holds the proposal", async () => {
    const proposal = propose();
    const chats = new AssistantChatStore(dbPath);
    chats.beginTurn({
      chatId: "page-1",
      cwd: workspaceDir,
      title: "About the run",
      turnId: "t1",
      message: {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-proposePrFeedback",
            toolCallId: "c1",
            state: "input-available",
            input: { proposalId: proposal.id },
          },
        ],
      } as never,
      create: { kind: "page", subject: { type: "run", runId: createRun(787) } },
    });
    expect(chats.findChatIdForProposal(proposal.id)).toBe("page-1");
    expect(chats.findChatIdForProposal("p_none")).toBeNull();
  });
});
