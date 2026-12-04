import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AgentStreamEvent } from "@devintern/agent-harness";

import { appliedProposalBody } from "../src/lib/assistant/proposal-actions";
import {
  createProposalPartMapper,
  proposalIdFromToolOutput,
} from "../src/lib/assistant/proposal-parts";
import { AssistantRoutes } from "../src/lib/assistant/routes";
import type { AssistantRequestAccess } from "../src/lib/assistant/routes";
import { AssistantService } from "../src/lib/assistant/service";
import type { AssistantServiceOptions } from "../src/lib/assistant/service";
import type { AssistantTurnLauncher } from "../src/lib/assistant/harness-turn";
import { jsonResult } from "../src/lib/mcp/tool-result";
import {
  proposeRunAutomation,
  proposeTask,
  proposeWorkspaceChange,
} from "../src/lib/proposals/propose";
import { hashWorkspaceText, redactWorkspaceText } from "../src/lib/proposals/workspace-text";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { ProposalStore } from "../src/lib/state/proposals";
import type { Proposal } from "../src/lib/state/proposals";
import {
  workspaceAppliedConfigPath,
  workspaceConfigPath,
  workspaceDbPath,
} from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[automations]]
id = "weekly-deps"
enabled = true
cron = "0 3 * * 1"
repo = "web"
prompt = "Update dependencies."
`;

let workspaceDir: string;
let configPath: string;
let store: ProposalStore;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "assistant-proposals-"));
  configPath = workspaceConfigPath(workspaceDir);
  writeFileSync(configPath, WORKSPACE_TOML);
  store = new ProposalStore(workspaceDbPath(workspaceDir));
});

afterEach(() => {
  store.close();
  rmSync(workspaceDir, { recursive: true, force: true });
});

function proposeConfig(): Proposal {
  const redacted = redactWorkspaceText(readFileSync(configPath, "utf8"));
  const outcome = proposeWorkspaceChange(
    { workspaceDir, store },
    {
      toml: redacted.text!.replace(
        "dashboard = false",
        "dashboard = false\nworktrees_ttl_days = 5",
      ),
      baseHash: redacted.baseHash,
      rationale: "Keep worktrees for five days.",
    },
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.proposal;
}

function proposeTaskFor(title = "Fix the flaky test"): Proposal {
  const outcome = proposeTask(
    { workspaceDir, store },
    { repo: "web", title, body: "It fails on CI.", rationale: "CI is red." },
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.proposal;
}

function proposeRun(): Proposal {
  const outcome = proposeRunAutomation(
    { workspaceDir, store },
    { automationId: "weekly-deps", rationale: "Try it once." },
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.proposal;
}

/** What the MCP server returns for a stored proposal (`proposalDocument`). */
function mcpResult(proposal: Proposal) {
  return jsonResult({ ok: true, proposalId: proposal.id, proposal: { id: proposal.id } });
}

describe("proposal tool results become typed parts", () => {
  test("reads the proposal id from Claude Code and Codex result shapes", () => {
    const result = jsonResult({ ok: true, proposalId: "p_0123456789" });
    // Claude Code: the content blocks; Codex: the whole CallToolResult.
    expect(proposalIdFromToolOutput(result.content)).toBe("p_0123456789");
    expect(proposalIdFromToolOutput({ content: result.content })).toBe("p_0123456789");
    expect(
      proposalIdFromToolOutput({
        content: [],
        structured_content: { ok: true, proposalId: "p_1" },
      }),
    ).toBe("p_1");
    expect(proposalIdFromToolOutput(JSON.stringify({ ok: true, proposalId: "p_2" }))).toBe("p_2");
    expect(proposalIdFromToolOutput(jsonResult({ ok: false, errors: ["bad"] }).content)).toBeNull();
    expect(proposalIdFromToolOutput("not json")).toBeNull();
  });

  test("each proposal kind maps to its contract part, built from the stored proposal", () => {
    const mapper = createProposalPartMapper((id) => store.get(id));
    const config = proposeConfig();
    const task = proposeTaskFor();
    const run = proposeRun();
    const cases: Array<[string, Proposal, string, Record<string, string>]> = [
      [
        "propose_workspace_change",
        config,
        "proposeConfigChange",
        {
          proposalId: config.id,
          rationale: "Keep worktrees for five days.",
          diff: config.kind === "workspace_config" ? config.payload.diff : "",
          baseHash: config.kind === "workspace_config" ? config.payload.baseHash : "",
        },
      ],
      [
        "propose_task",
        task,
        "proposeTask",
        {
          proposalId: task.id,
          rationale: "CI is red.",
          repo: "web",
          title: "Fix the flaky test",
          body: "It fails on CI.",
        },
      ],
      [
        "propose_run_automation",
        run,
        "proposeRunAutomation",
        { proposalId: run.id, rationale: "Try it once.", automationId: "weekly-deps" },
      ],
    ];
    for (const [tool, proposal, partName, input] of cases) {
      const call = { toolCallId: "c", toolName: `mcp__devintern__${tool}`, input: {} };
      // Held back until the result says whether it succeeded.
      expect(mapper.call(call)).toBeNull();
      const mapped = mapper.result(call, mcpResult(proposal).content, false);
      expect(mapped).toMatchObject({ toolName: partName, input, dynamic: false });
    }
    expect(config.kind === "workspace_config" && config.payload.diff).toContain(
      "+worktrees_ttl_days = 5",
    );
  });

  test("failed proposals and other tools stay generic tool parts", () => {
    const mapper = createProposalPartMapper((id) => store.get(id));
    const call = {
      toolCallId: "c",
      toolName: "mcp__devintern__propose_workspace_change",
      input: { toml: "x" },
    };
    const failed = jsonResult({ ok: false, errors: ["[workspace].foo is not supported"] });
    expect(mapper.result(call, failed.content, false)).toEqual({
      toolName: call.toolName,
      input: call.input,
      dynamic: true,
    });
    expect(mapper.result(call, "tool error", true).dynamic).toBe(true);
    // An id that is not stored, or of another kind, is not trusted.
    const task = proposeTaskFor();
    expect(mapper.result(call, mcpResult(task).content, false).dynamic).toBe(true);
    const read = { toolCallId: "r", toolName: "mcp__devintern__get_workspace_config", input: {} };
    expect(mapper.call(read)).toEqual({ toolName: read.toolName, input: {}, dynamic: true });
  });
});

/** A launcher that replays `events` once per turn. */
function scripted(runs: Array<(spec: { mcpServers?: unknown }) => AgentStreamEvent[]>) {
  const launcher: AssistantTurnLauncher = async (spec) => {
    const events = runs.shift()?.(spec) ?? [];
    const done = (async () => {
      for (const event of events) {
        await Bun.sleep(1);
        spec.onEvent(event);
      }
    })();
    return { done, kill: () => {} };
  };
  return launcher;
}

function service(
  launcher: AssistantTurnLauncher,
  overrides: Partial<AssistantServiceOptions> = {},
): AssistantService {
  return new AssistantService({
    workspaceDir,
    queueDbPath: workspaceDbPath(workspaceDir),
    workspace: () => ({ settings: { enabled: true, maxConcurrentTurns: 2 }, checkoutPaths: [] }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    sandboxStatus: async () => ({ name: "nono", confined: "process" }),
    usageLimits: { limitedUntil: () => null, record: () => Date.now() },
    skillsDir: null,
    mcpBridge: async () => ({
      socketPath: join(workspaceDir, "mcp.sock"),
      token: "t",
      close: async () => {},
    }),
    applyDeps: { config: { workerRunning: () => false } },
    launcher,
    ...overrides,
  });
}

async function frames(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map((frame) => JSON.parse(frame.slice("data: ".length)) as Record<string, unknown>);
}

function chatRequest(chatId: string) {
  return {
    chatId,
    message: {
      id: "m1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "add a weekly automation" }],
    },
  };
}

function proposalRun(proposal: () => Proposal, toolName: string) {
  return (): AgentStreamEvent[] => {
    const stored = proposal();
    return [
      { type: "tool-call", toolCallId: "t1", toolName, input: { rationale: "x" } },
      { type: "tool-result", toolCallId: "t1", output: mcpResult(stored).content, isError: false },
      { type: "done" },
    ];
  };
}

describe("assistant turns stream proposal parts", () => {
  test("a successful proposal is a typed part; a failed one a dynamic part with its error", async () => {
    let config: Proposal | undefined;
    const assistant = service(
      scripted([
        proposalRun(() => (config = proposeConfig()), "mcp__devintern__propose_workspace_change"),
        () => [
          {
            type: "tool-call",
            toolCallId: "t2",
            toolName: "mcp__devintern__propose_workspace_change",
            input: { toml: "bad" },
          },
          {
            type: "tool-result",
            toolCallId: "t2",
            output: jsonResult({ ok: false, errors: ["invalid TOML"] }).content,
            isError: false,
          },
          { type: "done" },
        ],
      ]),
    );
    const chunks = await frames(assistant.startTurn(chatRequest("c1")));
    const input = chunks.find((chunk) => chunk.type === "tool-input-available");
    expect(input).toMatchObject({
      toolCallId: "t1",
      toolName: "proposeConfigChange",
      input: { proposalId: config!.id, rationale: "Keep worktrees for five days." },
    });
    expect(input).not.toHaveProperty("dynamic");
    const saved = assistant.store.listMessages("c1").at(-1)!;
    expect(saved.parts.map((part) => part.type)).toContain("tool-proposeConfigChange");

    await Bun.sleep(5);
    const failed = await frames(
      assistant.startTurn({
        ...chatRequest("c1"),
        message: { ...chatRequest("c1").message, id: "m2" },
      }),
    );
    expect(failed.find((chunk) => chunk.type === "tool-input-available")).toMatchObject({
      toolName: "mcp__devintern__propose_workspace_change",
      dynamic: true,
    });
  });

  test("[assistant] auto_apply applies a config proposal and the card carries the result", async () => {
    let config: Proposal | undefined;
    const assistant = service(
      scripted([
        proposalRun(() => (config = proposeConfig()), "mcp__devintern__propose_workspace_change"),
      ]),
      {
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2, autoApply: true },
          checkoutPaths: [],
        }),
      },
    );
    const chunks = await frames(
      assistant.startTurn(chatRequest("c1"), { actor: "dashboard:local" }),
    );
    const outputs = chunks.filter((chunk) => chunk.type === "tool-output-available");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.output).toMatchObject({ status: "applied", autoApplied: true });
    expect(readFileSync(configPath, "utf8")).toContain("worktrees_ttl_days = 5");
    expect(store.get(config!.id)).toMatchObject({
      status: "applied",
      actor: "dashboard:local (auto-apply)",
    });
    expect(chunks.at(-1)).toEqual({ type: "finish" });
  });

  test("a failed auto-apply is the card's output, marked auto-applied, and stays pending", async () => {
    let config: Proposal | undefined;
    const lockPath = join(workspaceDir, ".worker-init.lock");
    const assistant = service(
      scripted([
        proposalRun(() => {
          config = proposeConfig();
          // Another writer holds the workspace lock, so the apply step fails.
          writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
          return config;
        }, "mcp__devintern__propose_workspace_change"),
      ]),
      {
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2, autoApply: true },
          checkoutPaths: [],
        }),
      },
    );
    const chunks = await frames(
      assistant.startTurn(chatRequest("c1"), { actor: "dashboard:local" }),
    );
    rmSync(lockPath, { force: true });
    const outputs = chunks.filter((chunk) => chunk.type === "tool-output-available");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.output).toEqual({
      error: expect.stringContaining("being modified"),
      autoApplied: true,
    });
    expect(store.get(config!.id)?.status).toBe("pending");
    expect(readFileSync(configPath, "utf8")).toBe(WORKSPACE_TOML);
  });

  test("auto_apply holds a proposal that turns off the sandbox for a click", async () => {
    let config: Proposal | undefined;
    const assistant = service(
      scripted([
        proposalRun(() => {
          const redacted = redactWorkspaceText(readFileSync(configPath, "utf8"));
          const outcome = proposeWorkspaceChange(
            { workspaceDir, store },
            {
              toml: `${redacted.text!}\n[assistant]\nallow_unsandboxed = true\n`,
              baseHash: redacted.baseHash,
            },
          );
          if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
          config = outcome.proposal;
          return config;
        }, "mcp__devintern__propose_workspace_change"),
      ]),
      {
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2, autoApply: true },
          checkoutPaths: [],
        }),
      },
    );
    const chunks = await frames(
      assistant.startTurn(chatRequest("c1"), { actor: "dashboard:local" }),
    );
    const outputs = chunks.filter((chunk) => chunk.type === "tool-output-available");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.output).toEqual({
      error: expect.stringContaining("assistant.allow_unsandboxed"),
      autoApplied: true,
    });
    expect(store.get(config!.id)?.status).toBe("pending");
    expect(readFileSync(configPath, "utf8")).toBe(WORKSPACE_TOML);
  });

  test("auto_apply leaves task proposals for a click", async () => {
    const assistant = service(
      scripted([proposalRun(() => proposeTaskFor(), "mcp__devintern__propose_task")]),
      {
        workspace: () => ({
          settings: { enabled: true, maxConcurrentTurns: 2, autoApply: true },
          checkoutPaths: [],
        }),
      },
    );
    await frames(assistant.startTurn(chatRequest("c1")));
    expect(store.list()[0]?.status).toBe("pending");
  });
});

describe("proposal apply and discard endpoints", () => {
  const admin: AssistantRequestAccess = {
    caller: { kind: "local" },
    level: "admin",
    pageChatLevel: "admin",
  };
  const actor: AssistantRequestAccess = {
    caller: { kind: "tailscale", login: "alice@example.com", name: "Alice" },
    level: "act",
    pageChatLevel: "act",
  };

  function routes(overrides: Partial<AssistantServiceOptions> = {}) {
    return new AssistantRoutes(service(scripted([]), overrides));
  }

  async function post(
    r: AssistantRoutes,
    path: string,
    access: AssistantRequestAccess,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await r.route(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      path,
      access,
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  }

  test("a config proposal is applied once; a second apply returns the same result", async () => {
    const r = routes();
    const proposal = proposeConfig();
    const first = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, admin);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "applied" });
    expect(first.body.message).toContain("workspace.toml written");
    const second = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, admin);
    expect(second).toEqual(first);
    expect(store.get(proposal.id)?.actor).toBe("dashboard:local");
  });

  test("a config change the worker rejects is reported as rejected with the reason", async () => {
    const r = routes({
      applyDeps: {
        config: {
          workerRunning: () => true,
          sleep: async () => {
            const hash = hashWorkspaceText(readFileSync(configPath, "utf8"));
            writeFileSync(
              workspaceAppliedConfigPath(workspaceDir),
              JSON.stringify({
                pid: process.pid,
                appliedAt: 1,
                fileModifiedAt: 1,
                contentHash: "old",
                rejection: {
                  at: 2,
                  reason: "repo web is broken",
                  fileModifiedAt: 2,
                  contentHash: hash,
                },
              }),
            );
          },
        },
      },
    });
    const proposal = proposeConfig();
    const result = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, admin);
    expect(result.body).toMatchObject({ status: "rejected" });
    expect(result.body.message).toContain("repo web is broken");
  });

  test("a config proposal made against an older file is a conflict and stays pending", async () => {
    const r = routes();
    const proposal = proposeConfig();
    writeFileSync(configPath, `${WORKSPACE_TOML}\n# edited by hand\n`);
    const result = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, admin);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ status: "conflict" });
    expect(store.get(proposal.id)?.status).toBe("pending");
  });

  test("config proposals need admin; act may not apply or discard them", async () => {
    const r = routes();
    const proposal = proposeConfig();
    for (const action of ["apply", "discard"]) {
      const result = await post(r, `/api/assistant/proposals/${proposal.id}/${action}`, actor);
      expect(result.status).toBe(403);
    }
    expect(store.get(proposal.id)?.status).toBe("pending");
  });

  test("a task proposal is enqueued with the edited title and body, recording the caller", async () => {
    // The real `worker add` path runs the license check; skip it like the
    // `runWorkerAdd` tests do so the result never depends on this machine.
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
    try {
      await enqueuesEditedTask();
    } finally {
      delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    }
  });

  async function enqueuesEditedTask() {
    const r = routes();
    const proposal = proposeTaskFor();
    const result = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, actor, {
      title: "Fix the flaky login test",
      body: "It fails on CI since Monday.",
    });
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("enqueued");
    const tasks = new InjectedTaskStore(workspaceDbPath(workspaceDir));
    try {
      const [task] = tasks.list();
      expect(task).toMatchObject({
        title: "Fix the flaky login test",
        actor: "dashboard:alice@example.com",
      });
      expect(readFileSync(task!.taskFile, "utf8")).toContain("It fails on CI since Monday.");
      expect(result.body.detail).toMatchObject({ taskKey: task!.taskKey });
    } finally {
      tasks.close();
    }
    expect(store.get(proposal.id)?.actor).toBe("dashboard:alice@example.com");
    // A second Delegate returns the stored result and enqueues nothing.
    const again = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, actor, {
      title: "Something else",
      body: "",
    });
    expect(again.body).toEqual(result.body);
  }

  test("an automation proposal is started through the Run now trigger", async () => {
    const started: Array<{ id: string; actor?: string }> = [];
    const r = routes({
      applyDeps: {
        runAutomation: async (id, by) => {
          started.push({ id, ...(by ? { actor: by } : {}) });
          return { ok: true, status: 202, body: {} };
        },
      },
    });
    const proposal = proposeRun();
    const result = await post(r, `/api/assistant/proposals/${proposal.id}/apply`, actor);
    expect(result.body).toMatchObject({ status: "started" });
    expect(started).toEqual([{ id: "weekly-deps", actor: "dashboard:alice@example.com" }]);
  });

  test("discard is idempotent and records the outcome in the stored chat", async () => {
    let task: Proposal | undefined;
    const assistant = service(
      scripted([proposalRun(() => (task = proposeTaskFor()), "mcp__devintern__propose_task")]),
    );
    await frames(assistant.startTurn(chatRequest("c1")));
    const r = new AssistantRoutes(assistant);
    const path = `/api/assistant/proposals/${task!.id}/discard`;
    expect((await post(r, path, actor)).body).toEqual({ status: "discarded" });
    expect((await post(r, path, actor)).body).toEqual({ status: "discarded" });
    const apply = await post(r, `/api/assistant/proposals/${task!.id}/apply`, actor);
    expect(apply.status).toBe(409);
    const part = assistant.store
      .listMessages("c1")
      .at(-1)!
      .parts.find((p) => p.type === "tool-proposeTask");
    expect(part).toMatchObject({ state: "output-available", output: { status: "discarded" } });
  });

  test("unknown and malformed proposal ids", async () => {
    const r = routes();
    expect((await post(r, "/api/assistant/proposals/p_0000000000/apply", admin)).status).toBe(404);
    expect((await post(r, "/api/assistant/proposals/../apply", admin)).status).toBe(400);
  });

  test("applied response bodies per kind", () => {
    const base = { id: "p_1", status: "applied" as const, createdAt: 1, updatedAt: 1 };
    expect(
      appliedProposalBody({
        ...base,
        kind: "run_automation",
        payload: { automationId: "a" },
        result: { summary: "Started" },
      }),
    ).toEqual({ status: "started", message: "Started" });
  });
});
