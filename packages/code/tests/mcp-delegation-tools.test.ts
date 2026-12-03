import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import type { McpContext } from "../src/lib/mcp/tool-result";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import type { InjectedTask } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { runWorkerWait } from "../src/lib/workspace/wait-command";

setDefaultTimeout(30_000);

// Enqueueing runs the same license check as `worker add`; without this the
// suite only passes where a license or Worker Pilot session happens to exist.
const savedSkipLicense = process.env.DEVINTERN_SKIP_LICENSE_CHECK;
beforeEach(() => {
  process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
});
afterEach(() => {
  if (savedSkipLicense === undefined) delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
  else process.env.DEVINTERN_SKIP_LICENSE_CHECK = savedSkipLicense;
});

const CLI_PATH = join(__dirname, "..", "src", "index.ts");

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"
worker_task_args = "--no-git"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

const BRIEF = "## Goal\nRetry checkout calls once on a 503.\n\n## Acceptance\n- a test covers it\n";

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text?: string }[];
};

function createWorkspace(extraToml = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-delegate-"));
  writeFileSync(join(dir, "workspace.toml"), `${WORKSPACE_TOML}${extraToml}`);
  return dir;
}

/** A live worker lock, so a pending row is waited on instead of failing fast. */
function holdWorkerLock(dir: string): void {
  writeFileSync(
    join(dir, ".worker.lock"),
    JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
  );
}

async function connect(ctx: McpContext): Promise<Client> {
  const server = createDevinternMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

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

function rows(dir: string): InjectedTask[] {
  const store = new InjectedTaskStore(workspaceDbPath(dir));
  try {
    return store.list();
  } finally {
    store.close();
  }
}

/** The fields `worker add` decides; ids, paths, and times differ per workspace. */
function comparable(task: InjectedTask) {
  const { taskFile: _file, createdAt: _created, ...rest } = task;
  return rest;
}

/** Claim the oldest pending row and settle it with a run that opened a PR. */
function settleWithPr(dir: string): InjectedTask {
  const store = new InjectedTaskStore(workspaceDbPath(dir));
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    const claimed = store.claimNext()!;
    const runId = runs.createRun({
      origin: "local",
      tracker: "local",
      taskKey: claimed.taskKey,
      repo: claimed.repo,
      branch: `feature/${claimed.taskKey}`,
    });
    runs.setRunPr(runId, {
      url: `https://github.com/acme/backend/pull/${claimed.id}`,
      prNumber: claimed.id,
    });
    runs.finishRun(runId, "succeeded");
    store.finish(claimed.id, "done");
    return claimed;
  } finally {
    runs.close();
    store.close();
  }
}

describe("delegate_task", () => {
  const dirs: string[] = [];
  let client: Client | undefined;

  const workspace = (extraToml = "") => {
    const dir = createWorkspace(extraToml);
    dirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    await client?.close();
    client = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("enqueues the same row and --json body as worker add for identical input", async () => {
    const cliDir = workspace();
    const mcpDir = workspace();
    const stdout: string[] = [];
    const code = await runWorkerAdd(
      [
        "--workspace",
        join(cliDir, "workspace.toml"),
        "--repo",
        "backend",
        "--title",
        "Retry checkout on 503",
        "--body-file",
        "-",
        "--idempotency-key",
        "checkout-retry",
        "--json",
      ],
      { readStdin: () => BRIEF, log: (line) => stdout.push(line), error: () => {}, env: {} },
    );
    expect(code).toBe(0);

    client = await connect({ workspaceDir: mcpDir, env: {} });
    const result = await call(client, "delegate_task", {
      repo: "backend",
      title: "Retry checkout on 503",
      body: BRIEF,
      idempotencyKey: "checkout-retry",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(JSON.parse(stdout.at(-1)!));
    expect(result.structuredContent).toMatchObject({
      taskKey: "local-retry-checkout-on-503",
      status: "pending",
      deduplicated: false,
    });

    const [cliRow] = rows(cliDir);
    const [mcpRow] = rows(mcpDir);
    expect(comparable(mcpRow)).toEqual(comparable(cliRow));
    expect(mcpRow.body).toBe(BRIEF);
  });

  test("an idempotent retry returns the same task with deduplicated: true", async () => {
    const dir = workspace();
    client = await connect({ workspaceDir: dir, env: {} });
    const input = { repo: "web", title: "Add a footer", body: "Add it.", idempotencyKey: "foot-1" };
    const first = await call(client, "delegate_task", input);
    const retry = await call(client, "delegate_task", input);
    expect(first.structuredContent?.deduplicated).toBe(false);
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toMatchObject({
      taskKey: first.structuredContent?.taskKey,
      deduplicated: true,
    });
    expect(rows(dir)).toHaveLength(1);
  });

  test("records the calling run as parent and pins the requested agent", async () => {
    const dir = workspace();
    client = await connect({ workspaceDir: dir, env: { DEVINTERN_RUN_ID: "41" } });
    const result = await call(client, "delegate_task", {
      repo: "backend",
      title: "Pinned work",
      body: "Do it.",
      harness: "codex",
      effort: "high",
    });
    expect(result.isError).toBeFalsy();
    const [row] = rows(dir);
    expect(row.parentRunId).toBe(41);
    expect(row.agent).toEqual({ harness: "codex", effort: "high" });
  });

  test("refuses invalid input with worker add's messages and enqueues nothing", async () => {
    const dir = workspace();
    client = await connect({ workspaceDir: dir, env: {} });
    const unknownRepo = await call(client, "delegate_task", {
      repo: "mobile",
      title: "X",
      body: "Y",
    });
    expect(unknownRepo.isError).toBe(true);
    expect(textOf(unknownRepo)).toContain('Unknown repo "mobile"');
    // The same code and next steps as `worker add --json`, as structured content.
    expect(unknownRepo.structuredContent).toMatchObject({
      errorCode: "unknown_repo",
      message: expect.stringContaining('Unknown repo "mobile"'),
    });
    // No shell retry: the brief went in on stdin and the agent choice is not a
    // flag, so `worker add ... --body-file -` would hang or enqueue an empty
    // brief. The message lists the valid repos to retry delegate_task with.
    expect(unknownRepo.structuredContent?.nextSteps).toEqual([]);
    expect(textOf(unknownRepo)).toContain("Valid repos: backend, web");
    const tooLong = await call(client, "delegate_task", {
      repo: "backend",
      title: "X",
      body: "x".repeat(20_001),
    });
    expect(tooLong.isError).toBe(true);
    expect(textOf(tooLong)).toContain("Body is too large");
    expect(tooLong.structuredContent?.errorCode).toBe("body_too_large");
    const badHarness = await call(client, "delegate_task", {
      repo: "backend",
      title: "X",
      body: "Y",
      harness: "nope",
    });
    expect(badHarness.isError).toBe(true);
    expect(textOf(badHarness)).toContain('Unknown harness "nope"');
    expect(badHarness.structuredContent?.errorCode).toBe("invalid_arguments");
    const unknownAfter = await call(client, "delegate_task", {
      repo: "backend",
      title: "X",
      body: "Y",
      after: ["local-missing"],
    });
    expect(unknownAfter.isError).toBe(true);
    expect(textOf(unknownAfter)).toContain("unknown dependency local-missing");
    expect(unknownAfter.structuredContent?.errorCode).toBe("unknown_dependency");
    expect(rows(dir)).toHaveLength(0);
  });

  test("delegate_task and update_task accept a dependency in another repo", async () => {
    const dir = workspace();
    client = await connect({ workspaceDir: dir, env: {} });
    const library = await call(client, "delegate_task", {
      repo: "backend",
      title: "Add the date helper",
      body: "Add it.",
    });
    expect(library.isError, textOf(library)).toBeFalsy();
    const libraryKey = library.structuredContent?.taskKey as string;

    const website = await call(client, "delegate_task", {
      repo: "web",
      title: "Use the date helper",
      body: "Use it.",
      after: [libraryKey],
    });
    expect(website.isError, textOf(website)).toBeFalsy();
    const websiteKey = website.structuredContent?.taskKey as string;
    expect(rows(dir).find((row) => row.taskKey === websiteKey)?.dependsOn).toEqual([libraryKey]);

    const removed = await call(client, "update_task", {
      taskKey: websiteKey,
      removeAfter: [libraryKey],
    });
    expect(removed.isError, textOf(removed)).toBeFalsy();
    expect(removed.structuredContent).toMatchObject({ outcome: "updated", dependsOn: [] });

    const readded = await call(client, "update_task", { taskKey: websiteKey, after: [libraryKey] });
    expect(readded.isError, textOf(readded)).toBeFalsy();
    expect(readded.structuredContent).toMatchObject({
      outcome: "updated",
      dependsOn: [libraryKey],
      dependencyState: "waiting",
    });
  });

  test("allow_direct_delegation = false refuses and names propose_task", async () => {
    const dir = workspace("\n[mcp]\nallow_direct_delegation = false\n");
    expect(() => loadWorkspaceConfig(join(dir, "workspace.toml"))).not.toThrow();
    client = await connect({ workspaceDir: dir, env: {} });
    const result = await call(client, "delegate_task", {
      repo: "backend",
      title: "Refused",
      body: "Do it.",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("propose_task");
    expect(result.structuredContent?.errorCode).toBe("delegation_disabled");
    expect(rows(dir)).toHaveLength(0);
    // propose_task still works.
    const proposal = await call(client, "propose_task", {
      repo: "backend",
      title: "Refused",
      body: "Do it.",
    });
    expect(proposal.structuredContent?.ok).toBe(true);
  });

  test("an invalid [mcp] table refuses instead of falling back to the default", async () => {
    const dir = workspace('\n[mcp]\nallow_direct_delegation = "no"\n');
    expect(() => loadWorkspaceConfig(join(dir, "workspace.toml"))).toThrow("[mcp]");
    client = await connect({ workspaceDir: dir, env: {} });
    const result = await call(client, "delegate_task", { repo: "backend", title: "X", body: "Y" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("allow_direct_delegation");
  });

  test("an unknown [mcp] key is a config error", () => {
    const dir = workspace("\n[mcp]\nallow = true\n");
    expect(() => loadWorkspaceConfig(join(dir, "workspace.toml"))).toThrow(
      "[mcp].allow is not supported",
    );
  });
});

describe("wait_for_tasks and list_my_tasks", () => {
  let dir: string;
  let client: Client;

  beforeEach(async () => {
    dir = createWorkspace();
    holdWorkerLock(dir);
    client = await connect({ workspaceDir: dir, env: {}, waitPollIntervalMs: 10 });
  });

  afterEach(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function delegate(title: string, env?: NodeJS.ProcessEnv): Promise<string> {
    const scoped = env ? await connect({ workspaceDir: dir, env }) : client;
    try {
      const result = await call(scoped, "delegate_task", { repo: "backend", title, body: "Do." });
      expect(result.isError).toBeFalsy();
      return result.structuredContent!.taskKey as string;
    } finally {
      if (scoped !== client) await scoped.close();
    }
  }

  test("caps the timeout and returns the same body as worker wait --json", async () => {
    const taskKey = await delegate("Finished work");
    settleWithPr(dir);
    const result = await call(client, "wait_for_tasks", {
      taskKeys: [taskKey],
      timeoutSeconds: 86_400,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.timeoutSeconds).toBe(600);

    const stdout: string[] = [];
    const code = await runWorkerWait(
      ["--workspace", join(dir, "workspace.toml"), taskKey, "--json"],
      { log: (line) => stdout.push(line), error: () => {} },
    );
    expect(code).toBe(0);
    const { timeoutSeconds: _cap, ...body } = result.structuredContent!;
    expect(body).toEqual(JSON.parse(stdout.at(-1)!));
    expect(body).toMatchObject({
      timedOut: false,
      tasks: [{ taskKey, status: "done", result: { outcome: "pr_opened" } }],
    });
  });

  test("returns timedOut with the current states instead of an error", async () => {
    const taskKey = await delegate("Slow work");
    const started = Date.now();
    const result = await call(client, "wait_for_tasks", {
      taskKeys: [taskKey],
      mode: "all",
      timeoutSeconds: 1,
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      timedOut: true,
      timeoutSeconds: 1,
      tasks: [{ taskKey, status: "pending" }],
    });
  });

  test("rejects a missing timeout and reports unknown keys as a tool error", async () => {
    const missing = await call(client, "wait_for_tasks", { taskKeys: ["local-x"] });
    expect(missing.isError).toBe(true);
    const unknown = await call(client, "wait_for_tasks", {
      taskKeys: ["local-nope"],
      timeoutSeconds: 5,
    });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("Unknown ad-hoc task key: local-nope");
  });

  test("list_my_tasks filters by parent run, key prefix, and defaults to the calling run", async () => {
    const mine = await delegate("Mine", { DEVINTERN_RUN_ID: "7" });
    const other = await delegate("Other");
    settleWithPr(dir);

    const byParent = await call(client, "list_my_tasks", { parentRunId: 7 });
    expect(byParent.structuredContent?.tasks).toEqual([
      expect.objectContaining({
        taskKey: mine,
        status: "done",
        parentRunId: 7,
        result: expect.objectContaining({ outcome: "pr_opened", verification: [] }),
      }),
    ]);

    const asRun = await connect({ workspaceDir: dir, env: { DEVINTERN_RUN_ID: "7" } });
    try {
      const defaulted = await call(asRun, "list_my_tasks");
      expect(
        (defaulted.structuredContent!.tasks as { taskKey: string }[]).map((t) => t.taskKey),
      ).toEqual([mine]);
    } finally {
      await asRun.close();
    }

    const recent = await call(client, "list_my_tasks", { sinceMinutes: 5 });
    expect(
      (recent.structuredContent!.tasks as { taskKey: string }[]).map((t) => t.taskKey),
    ).toEqual([other, mine]);
    expect(
      (recent.structuredContent!.tasks as { taskKey: string; result?: unknown }[])[0].result,
    ).toBeUndefined();
  });

  test("list_my_tasks filters by idempotency key prefix", async () => {
    for (const key of ["session-a:1", "session-a:2", "session-b:1"]) {
      const result = await call(client, "delegate_task", {
        repo: "web",
        title: `Task ${key}`,
        body: "Do.",
        idempotencyKey: key,
      });
      expect(result.isError).toBeFalsy();
    }
    const listed = await call(client, "list_my_tasks", { idempotencyKeyPrefix: "session-a:" });
    expect(
      (listed.structuredContent!.tasks as { idempotencyKey: string }[])
        .map((t) => t.idempotencyKey)
        .sort(),
    ).toEqual(["session-a:1", "session-a:2"]);
  });
});

describe("delegation over stdio", () => {
  let dir: string;

  beforeEach(() => {
    dir = createWorkspace();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("initialize, tools/list, then a delegate_task → get_task round trip", async () => {
    const env: Record<string, string> = { ...process.env, DEVINTERN_NO_UPDATE: "1" } as Record<
      string,
      string
    >;
    delete env.DEVINTERN_RUN_ID;
    const proc = Bun.spawn(["bun", CLI_PATH, "mcp", "--workspace", dir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    const responses = new Map<number, { result?: Record<string, unknown>; error?: unknown }>();

    const request = async (id: number, method: string, params: unknown) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      await proc.stdin.flush();
      while (!responses.has(id)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stdout closed before response ${id}`);
        buffered += decoder.decode(value, { stream: true });
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          // Only JSON-RPC may appear on stdout.
          const message = JSON.parse(line) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: unknown;
          };
          if (typeof message.id === "number") responses.set(message.id, message);
          newline = buffered.indexOf("\n");
        }
      }
      return responses.get(id)!;
    };

    try {
      const init = await request(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      });
      expect(init.result?.serverInfo).toMatchObject({ name: "devintern" });
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );

      const list = await request(2, "tools/list", {});
      const names = (list.result!.tools as { name: string }[]).map((tool) => tool.name);
      for (const name of ["delegate_task", "wait_for_tasks", "list_my_tasks", "get_task"]) {
        expect(names).toContain(name);
      }

      const delegated = await request(3, "tools/call", {
        name: "delegate_task",
        arguments: { repo: "backend", title: "Stdio round trip", body: BRIEF },
      });
      expect(delegated.result?.isError).toBeFalsy();
      const taskKey = (delegated.result!.structuredContent as { taskKey: string }).taskKey;
      expect(taskKey).toBe("local-stdio-round-trip");

      const shown = await request(4, "tools/call", {
        name: "get_task",
        arguments: { taskKey },
      });
      expect(shown.result?.isError).toBeFalsy();
      expect(shown.result?.structuredContent).toMatchObject({
        taskKey,
        repo: "backend",
        status: "pending",
        body: BRIEF,
      });
    } finally {
      await proc.stdin.end();
      expect(await proc.exited).toBe(0);
    }
  });
});
