import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ArtifactStore } from "../src/lib/artifacts/store";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { harnessLogFileName, harnessLogsDir } from "../src/lib/observability/harness-logs";
import { ProposalStore } from "../src/lib/state/proposals";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import type { WorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { toPersistedQuotaSnapshot } from "../src/lib/worker/harness-quota";
import { workspaceDbPath, workspaceStateDir } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");

const SECRET = "ghp_SENTINEL_inline_repo_token_9f3a";
const SHARED_SECRET = "lin_SENTINEL_shared_env_value_7c1d";
const FILE_SECRET = "SENTINEL_repo_env_file_value_42aa";
const TEAM_SECRET = "SENTINEL_team_inline_value_5b5b";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
env_file = "env/web.env"

[repos.env]
GITHUB_TOKEN = "${SECRET}"

[[teams]]
name = "platform"
tracker = "linear"
repo = "web"
task_query = "label:devintern"

[teams.env]
LINEAR_API_KEY = "${TEAM_SECRET}"

[[automations]]
id = "nightly-retro"
enabled = true
cron = "0 3 * * *"
repo = "web"
prompt = "Review yesterday's runs."
`;

/** A workspace with run history, a harness log, an artifact, and queued work. */
function createFixtureWorkspace(): {
  workspaceDir: string;
  runId: number;
  logName: string;
  artifactId: string;
} {
  const workspaceDir = mkdtempSync(join(tmpdir(), "mcp-server-"));
  writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
  writeFileSync(
    join(workspaceDir, ".env"),
    `LINEAR_API_KEY=${SHARED_SECRET}\nAGENT_HARNESS=claude-code,codex\n`,
  );
  mkdirSync(join(workspaceDir, "env"));
  writeFileSync(join(workspaceDir, "env", "web.env"), `SENTRY_AUTH_TOKEN=${FILE_SECRET}\n`);
  mkdirSync(workspaceStateDir(workspaceDir), { recursive: true });
  const dbPath = workspaceDbPath(workspaceDir);

  const runs = new RunStore(dbPath);
  const runId = runs.createRun({
    origin: "scheduled",
    automationId: "nightly-retro",
    taskKey: "nightly-retro-1",
    repo: "web",
    harness: "claude-code",
  });
  runs.addStage(runId, "implementation", "succeeded", "agent ran", JSON.stringify({ turns: 3 }));
  runs.finishRun(runId, "succeeded");
  const failed = runs.createRun({ origin: "task", taskKey: "PROJ-1", repo: "web" });
  runs.modelRouting.set(failed, {
    rule: "trial",
    model: "opus",
    harness: "claude-code",
    split: true,
    weights: { opus: 1, sonnet: 1 },
  });
  runs.finishRun(failed, "failed", "tests failed");
  runs.close();

  const state = new WorkerState(dbPath);
  state.recordAgentPr({
    repo: "acme/web",
    prNumber: 7,
    branch: "feature/proj-1",
    taskKey: "PROJ-1",
  });
  state.close();

  const injected = new InjectedTaskStore(dbPath);
  injected.enqueue({
    taskKey: "local-queued",
    repo: "web",
    title: "Queued work",
    body: "Do it",
    taskFile: join(workspaceDir, "local-queued.md"),
  });
  injected.close();

  const queue = new WebhookQueue({ dbPath });
  queue.setRateLimit("codex", Date.now() + 60 * 60 * 1000);
  queue.setQuotaSnapshot(
    "claude-code",
    toPersistedQuotaSnapshot(
      {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: Date.now() + 2 * 60 * 60 * 1000 } },
      },
      Date.now(),
    ),
  );
  queue.close();

  const logName = harnessLogFileName({
    startedAt: new Date(),
    origin: "scheduled",
    runId,
    taskKey: "nightly-retro-1",
    label: "implementation",
  });
  mkdirSync(harnessLogsDir(workspaceDir), { recursive: true });
  writeFileSync(
    join(harnessLogsDir(workspaceDir), logName),
    "=== devintern harness run ===\nhello\n",
  );
  writeFileSync(
    join(workspaceDir, "worker.stdout.log"),
    "2026-11-17T07:00:00.000Z 🔄 Processing PROJ-1\n",
  );

  const reportPath = join(workspaceDir, "report.md");
  writeFileSync(reportPath, "# Report\nAll good.\n");
  const artifacts = new ArtifactStore(dbPath);
  const artifact = artifacts.add(
    {
      key: "explanation",
      path: reportPath,
      title: "Explanation",
      kind: "explanation",
      mediaType: "text/markdown",
    },
    { scope: `run-${runId}`, runId, step: "implementation", iteration: 1 },
    [workspaceDir],
  );
  artifacts.close();
  return { workspaceDir, runId, logName, artifactId: artifact.id };
}

async function connect(workspaceDir: string): Promise<Client> {
  const server = createDevinternMcpServer({ workspaceDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text?: string }[];
};

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text ?? "").join("");
}

describe("devintern mcp", () => {
  let fixture: ReturnType<typeof createFixtureWorkspace>;
  let client: Client;

  beforeAll(async () => {
    fixture = createFixtureWorkspace();
    client = await connect(fixture.workspaceDir);
  });

  afterAll(async () => {
    await client.close();
    rmSync(fixture.workspaceDir, { recursive: true, force: true });
  });

  test("every tool and every input property has a description", async () => {
    const { tools } = await client.listTools();
    const missing: string[] = [];
    for (const tool of tools) {
      if (!tool.description?.trim()) missing.push(tool.name);
      const properties = (tool.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      for (const [name, schema] of Object.entries(properties)) {
        if (!schema.description?.trim()) missing.push(`${tool.name}.${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("lists every read, workspace, proposal, queue-control, and delegation tool", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "cancel_plan",
        "cancel_task",
        "clear_harness_limit",
        "delegate_task",
        "enqueue_plan",
        "get_advisor_findings",
        "get_automation_prompt",
        "get_env_status",
        "get_overview",
        "get_plan",
        "get_proposal",
        "get_task",
        "get_queue",
        "get_run",
        "get_run_suggestions",
        "get_stats",
        "get_usage_status",
        "get_worker_status",
        "get_workspace_config",
        "list_agent_prs",
        "list_automations",
        "list_my_tasks",
        "list_plans",
        "pause_plan",
        "list_proposals",
        "list_runs",
        "propose_automation_prompt_change",
        "propose_plan",
        "propose_run_automation",
        "propose_task",
        "propose_workspace_change",
        "read_run_artifact",
        "read_run_log",
        "read_worker_logs",
        "resume_plan",
        "update_task",
        "validate_workspace_config",
        "wait_for_tasks",
        "wait_for_plan",
        "list_plan_questions",
        "answer_plan_question",
        "dismiss_plan_question",
        "instruct_plan_supervisor",
      ].sort(),
    );
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
    }
  });

  // list_automations is the exception: mcp-prompt-preview.test.ts covers it.
  test("each read tool returns exactly the matching `worker ... --json` document", async () => {
    // Freeze the clock so time-derived fields agree between the two reads.
    setSystemTime(new Date());
    try {
      const { workspaceDir, runId, logName, artifactId } = fixture;
      const cases: [string, Record<string, unknown>, WorkerReadCommand, string[]][] = [
        ["list_runs", {}, "runs", []],
        [
          "list_runs",
          { status: "failed", limit: 5 },
          "runs",
          ["--status", "failed", "--limit", "5"],
        ],
        [
          "list_runs",
          { automation: "nightly-retro", origin: "scheduled", taskKey: "nightly-retro-1" },
          "runs",
          [
            "--automation",
            "nightly-retro",
            "--origin",
            "scheduled",
            "--task-key",
            "nightly-retro-1",
          ],
        ],
        ["get_run", { runId }, "runs", ["show", String(runId)]],
        ["get_run_suggestions", { runId }, "runs", ["suggestions", String(runId)]],
        ["read_run_log", { runId, name: logName }, "runs", ["logs", String(runId), logName]],
        [
          "read_run_artifact",
          { runId, artifactId },
          "runs",
          ["artifacts", String(runId), artifactId],
        ],
        ["get_stats", { window: "7d" }, "stats", ["--window", "7d"]],
        ["get_advisor_findings", {}, "advise", []],
        ["get_advisor_findings", { all: true }, "advise", ["--all"]],
        ["list_agent_prs", {}, "prs", []],
        ["get_queue", {}, "queue", []],
        ["get_worker_status", {}, "status", []],
        ["get_overview", {}, "overview", []],
        [
          "read_worker_logs",
          { lines: 10, level: "all" },
          "logs",
          ["--lines", "10", "--level", "all"],
        ],
      ];
      for (const [tool, args, command, cliArgs] of cases) {
        let stdout = "";
        const code = runWorkerReadCommand(
          command,
          [...cliArgs, "--json", "--workspace", workspaceDir],
          {
            stdout: (text) => (stdout += text),
            stderr: () => {},
          },
        );
        expect(code, `${command} ${cliArgs.join(" ")}`).toBe(0);
        const result = await call(client, tool, args);
        expect(result.isError, tool).toBeFalsy();
        expect(JSON.parse(textOf(result)), tool).toEqual(JSON.parse(stdout));
        if (tool === "get_stats") {
          expect(JSON.parse(stdout).stats.splitComparisons.rules).toMatchObject([
            { rule: "trial", tooFewTasks: true, models: [{ model: "opus", withoutPr: 1 }, {}] },
          ]);
        }
        expect(JSON.parse(JSON.stringify(result.structuredContent)), tool).toEqual(
          JSON.parse(stdout),
        );
      }
    } finally {
      setSystemTime();
    }
  });

  test("a failing read reports the CLI's error as a tool error", async () => {
    let stderr = "";
    runWorkerReadCommand("runs", ["show", "9999", "--json", "--workspace", fixture.workspaceDir], {
      stdout: () => {},
      stderr: (text) => (stderr += text),
    });
    const result = await call(client, "get_run", { runId: 9999 });
    expect(result.isError).toBe(true);
    expect(stderr).toContain(textOf(result));
  });

  test("get_env_status reports key names and credential presence, never a value", async () => {
    const result = await call(client, "get_env_status");
    const text = textOf(result);
    for (const secret of [SECRET, SHARED_SECRET, FILE_SECRET, TEAM_SECRET]) {
      expect(text).not.toContain(secret);
      // Not even a fragment of one.
      expect(text).not.toContain(secret.slice(0, 12));
      expect(text).not.toContain(secret.slice(-8));
    }
    const body = result.structuredContent as {
      scopes: { scope: string; owner?: string; keys: string[] }[];
      credentials: {
        kind: string;
        subject: string;
        satisfied: boolean;
        keys: { name: string; set: boolean }[];
      }[];
    };
    expect(body.scopes).toContainEqual(
      expect.objectContaining({ scope: "shared_env", keys: ["AGENT_HARNESS", "LINEAR_API_KEY"] }),
    );
    expect(body.scopes).toContainEqual(
      expect.objectContaining({ scope: "repo_inline", owner: "web", keys: ["GITHUB_TOKEN"] }),
    );
    expect(body.scopes).toContainEqual(
      expect.objectContaining({
        scope: "repo_env_file",
        owner: "web",
        keys: ["SENTRY_AUTH_TOKEN"],
      }),
    );
    expect(body.scopes).toContainEqual(
      expect.objectContaining({
        scope: "team_inline",
        owner: "platform",
        keys: ["LINEAR_API_KEY"],
      }),
    );
    expect(body.credentials).toContainEqual(
      expect.objectContaining({
        kind: "tracker",
        subject: "linear (team platform)",
        satisfied: true,
      }),
    );
    expect(body.credentials).toContainEqual(
      expect.objectContaining({ kind: "code_host", subject: "github repo web", satisfied: true }),
    );
  });

  test("get_workspace_config hides inline secrets behind placeholders and returns the file hash", async () => {
    const result = await call(client, "get_workspace_config");
    const text = textOf(result);
    for (const secret of [SECRET, TEAM_SECRET]) expect(text).not.toContain(secret);
    const body = result.structuredContent as {
      text: string;
      baseHash: string;
      redactedSecrets: number;
      summary: { status: string };
    };
    expect(body.text).toContain('GITHUB_TOKEN = "__DEVINTERN_SECRET_');
    expect(body.redactedSecrets).toBe(2);
    expect(body.baseHash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.summary.status).toBe("ok");
  });

  test("get_usage_status reports persisted usage-limit windows and quota usage", async () => {
    const result = await call(client, "get_usage_status");
    const body = result.structuredContent as {
      chain: string[];
      allPaused: boolean;
      pausedUntil?: string;
      harnesses: {
        name: string;
        limited: boolean;
        limitedUntil?: string;
        quota?: {
          summary: string;
          reserveReached?: boolean;
          blockedUntil?: string;
          windows: { window: string; label: string; usedPercent?: number }[];
        };
      }[];
    };
    expect(body.chain).toEqual(["claude-code", "codex"]);
    expect(body.allPaused).toBe(true);
    expect(typeof body.pausedUntil).toBe("string");
    expect(body.harnesses.find((harness) => harness.name === "codex")?.limited).toBe(true);
    const primary = body.harnesses.find((harness) => harness.name === "claude-code");
    expect(primary?.limited).toBe(true);
    expect(primary?.limitedUntil).toBe(primary?.quota?.blockedUntil);
    expect(primary?.quota?.reserveReached).toBe(true);
    expect(primary?.quota?.summary).toMatch(/^92% of 5h window, resets /);
    expect(primary?.quota?.windows[0]).toMatchObject({
      window: "five_hour",
      label: "5h",
      usedPercent: 92,
    });
  });

  test("validation rejects a routing rule for an unknown repo and writes nothing", async () => {
    const before = textOf(await call(client, "get_workspace_config"));
    const { text } = JSON.parse(before) as { text: string };
    const invalid = `${text}\n[[routing.rules]]\nrepo = "mobile"\nlabels = ["app"]\n`;
    const result = await call(client, "validate_workspace_config", { toml: invalid });
    const body = result.structuredContent as { ok: boolean; errors: string[] };
    expect(body.ok).toBe(false);
    expect(body.errors.join("\n")).toContain('repo "mobile" does not match any [[repos]] name');
    const valid = await call(client, "validate_workspace_config", { toml: text });
    expect((valid.structuredContent as { ok: boolean }).ok).toBe(true);
    expect(textOf(await call(client, "get_workspace_config"))).toBe(before);
  });

  test("proposals are validated before they are stored", async () => {
    const config = JSON.parse(textOf(await call(client, "get_workspace_config"))) as {
      text: string;
      baseHash: string;
    };
    const stale = await call(client, "propose_workspace_change", {
      toml: config.text,
      baseHash: "0".repeat(64),
      rationale: "x",
    });
    expect((stale.structuredContent as { errors: string[] }).errors[0]).toContain("baseHash");
    const invalid = await call(client, "propose_workspace_change", {
      toml: config.text.replace('tracker = "markdown"', 'tracker = "nope"'),
      baseHash: config.baseHash,
      rationale: "x",
    });
    expect((invalid.structuredContent as { ok: boolean }).ok).toBe(false);
    const unknownRepo = await call(client, "propose_task", {
      repo: "mobile",
      title: "T",
      body: "B",
    });
    expect((unknownRepo.structuredContent as { errors: string[] }).errors[0]).toContain(
      'Unknown repo "mobile"',
    );
    const tooLong = await call(client, "propose_task", {
      repo: "web",
      title: "T",
      body: "x".repeat(20_001),
    });
    expect((tooLong.structuredContent as { errors: string[] }).errors[0]).toContain("too large");
    const unknownAutomation = await call(client, "propose_run_automation", {
      automationId: "nope",
    });
    expect((unknownAutomation.structuredContent as { ok: boolean }).ok).toBe(false);
    const automation = await call(client, "propose_run_automation", {
      automationId: "nightly-retro",
    });
    expect((automation.structuredContent as { ok: boolean; proposalId: string }).ok).toBe(true);
  });

  test("get_proposal and list_proposals report each proposal's outcome", async () => {
    const store = new ProposalStore(workspaceDbPath(fixture.workspaceDir));
    const task = (title: string) =>
      store.create({ kind: "task", payload: { repo: "web", title, body: "B" } });
    const pending = task("pending");
    const applied = task("applied");
    store.claim(applied.id);
    store.markApplied(
      applied.id,
      { summary: "Enqueued T-1", detail: { taskKey: "adhoc-1" } },
      Date.now(),
      "cli",
    );
    const cfg = store.create({
      kind: "workspace_config",
      payload: { baseHash: "a".repeat(64), text: "x", diff: "d" },
    });
    store.claim(cfg.id);
    store.markApplied(
      cfg.id,
      { summary: "Applied", detail: { hash: "h".repeat(64), reload: "applied" } },
      Date.now(),
      "cli",
    );
    const run = store.create({ kind: "run_automation", payload: { automationId: "nightly" } });
    store.claim(run.id);
    store.markApplied(
      run.id,
      { summary: "Started a manual run", detail: { automationId: "nightly", runId: 7 } },
      Date.now(),
      "cli",
    );
    const discarded = task("discarded");
    store.discard(discarded.id);
    const failed = store.create({
      kind: "workspace_config",
      payload: { baseHash: "a".repeat(64), text: "x", diff: "d" },
    });
    store.claim(failed.id);
    store.release(failed.id, "Conflict: workspace.toml changed");
    const stale = task("stale");
    store.claim(stale.id, Date.now() - 11 * 60_000);
    const applying = task("applying");
    store.claim(applying.id);
    store.close();

    type View = { id: string; status: string; outcome: Record<string, unknown> };
    const get = async (id: string) =>
      (
        (await call(client, "get_proposal", { proposalId: id })).structuredContent as {
          proposal: View;
        }
      ).proposal;
    expect((await get(pending.id)).outcome).toEqual({ state: "pending" });
    const appliedView = await get(applied.id);
    expect(appliedView.outcome).toMatchObject({
      state: "applied",
      taskKey: "adhoc-1",
      decidedBy: "cli",
    });
    expect((await get(cfg.id)).outcome).toMatchObject({
      state: "applied",
      configHash: "h".repeat(64),
      reload: "applied",
    });
    expect((await get(run.id)).outcome).toMatchObject({ state: "applied", runId: 7 });
    expect((await get(discarded.id)).outcome.state).toBe("discarded");
    const failedView = await get(failed.id);
    expect(failedView.status).toBe("pending");
    expect(failedView.outcome).toMatchObject({
      state: "failed",
      error: "Conflict: workspace.toml changed",
    });
    expect((await get(stale.id)).outcome.state).toBe("stale");
    expect((await get(applying.id)).outcome.state).toBe("applying");

    const missing = await call(client, "get_proposal", { proposalId: "p_nope" });
    expect(missing.isError).toBe(true);
    expect((missing.structuredContent as { errorCode: string }).errorCode).toBe("not_found");

    const all = ((await call(client, "list_proposals")).structuredContent as { proposals: View[] })
      .proposals;
    expect(all.length).toBeGreaterThanOrEqual(8);
    const onlyApplied = (
      (await call(client, "list_proposals", { status: "applied" })).structuredContent as {
        proposals: View[];
      }
    ).proposals;
    expect(onlyApplied.map((p) => p.id).sort()).toEqual([applied.id, cfg.id, run.id].sort());
    const limited = (
      (await call(client, "list_proposals", { limit: 2 })).structuredContent as {
        proposals: View[];
      }
    ).proposals;
    expect(limited).toHaveLength(2);
    const tools = (await client.listTools()).tools.filter((t) =>
      ["get_proposal", "list_proposals"].includes(t.name),
    );
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    }
  });
});

describe("devintern mcp over stdio", () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "mcp-stdio-"));
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("--help exits 0 with usage", () => {
    const result = Bun.spawnSync(["bun", CLI_PATH, "mcp", "--help"], {
      env: { ...process.env, DEVINTERN_NO_UPDATE: "1" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("Usage: devintern mcp");
  });

  test("answers initialize and tools/list, with only JSON-RPC on stdout", async () => {
    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ];
    const proc = Bun.spawn(["bun", CLI_PATH, "mcp", "--workspace", workspaceDir], {
      stdin: new Blob([`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`]),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DEVINTERN_NO_UPDATE: "1" },
    });
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const messages = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    const init = messages.find((message) => message.id === 1);
    expect(init?.result.serverInfo).toMatchObject({ name: "devintern" });
    const list = messages.find((message) => message.id === 2);
    expect(list?.result.tools).toHaveLength(43);
  });
});

describe("devintern mcp queue-control tools", () => {
  let fixture: ReturnType<typeof createFixtureWorkspace>;
  let client: Client;

  beforeEach(async () => {
    fixture = createFixtureWorkspace();
    client = await connect(fixture.workspaceDir);
  });

  afterEach(async () => {
    await client.close();
    rmSync(fixture.workspaceDir, { recursive: true, force: true });
  });

  test("get_task, update_task, and cancel_task wrap the CLI actions", async () => {
    const details = await call(client, "get_task", { taskKey: "local-queued" });
    expect(details.isError).toBeFalsy();
    expect(details.structuredContent).toMatchObject({
      taskKey: "local-queued",
      status: "pending",
      body: "Do it",
      editCount: 0,
    });

    const updated = await call(client, "update_task", {
      taskKey: "local-queued",
      title: "Sharper title",
      expectedEditCount: 0,
    });
    expect(updated.isError, textOf(updated)).toBeFalsy();
    expect(updated.structuredContent).toMatchObject({ outcome: "updated", editCount: 1 });

    // A second edit computed from the old revision must not overwrite it.
    const stale = await call(client, "update_task", {
      taskKey: "local-queued",
      title: "Stale title",
      expectedEditCount: 0,
    });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain("changed while it was being edited");

    const cancelled = await call(client, "cancel_task", {
      taskKey: "local-queued",
      reason: "superseded",
    });
    expect(cancelled.isError, textOf(cancelled)).toBeFalsy();
    expect(cancelled.structuredContent).toMatchObject({ outcome: "cancelled" });
    const store = new InjectedTaskStore(workspaceDbPath(fixture.workspaceDir));
    try {
      expect(store.getByTaskKey("local-queued")).toMatchObject({
        status: "cancelled",
        title: "Sharper title",
        cancelReason: "superseded",
      });
    } finally {
      store.close();
    }

    const missing = await call(client, "get_task", { taskKey: "local-missing" });
    expect(missing.isError).toBe(true);
  });

  test("clear_harness_limit clears a persisted window with no worker running", async () => {
    const cleared = await call(client, "clear_harness_limit", { harness: "codex" });
    expect(cleared.isError, textOf(cleared)).toBeFalsy();
    expect(cleared.structuredContent).toMatchObject({
      harness: "codex",
      cleared: true,
      workerRunning: false,
    });
    const queue = new WebhookQueue({ dbPath: workspaceDbPath(fixture.workspaceDir) });
    try {
      expect(queue.getAllRateLimits().codex).toBeUndefined();
    } finally {
      queue.close();
    }
    const unknown = await call(client, "clear_harness_limit", { harness: "nope" });
    expect(unknown.isError).toBe(true);
  });
});
