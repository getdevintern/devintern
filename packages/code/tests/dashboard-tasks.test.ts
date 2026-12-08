import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { DashboardData } from "../src/lib/observability/dashboard-api";
import {
  DASHBOARD_TASK_ACTOR,
  handleCreateTask,
  handleTaskOptions,
  parseDashboardTaskRequest,
} from "../src/lib/observability/dashboard-tasks";
import type {
  DashboardTaskOptionsResponse,
  DashboardTaskResponse,
} from "../src/lib/observability/dashboard-tasks";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { injectedAttachmentsDir } from "../src/lib/state/injected-task-files";
import {
  MAX_INJECTED_ATTACHMENT_BYTES,
  MAX_INJECTED_ATTACHMENTS,
  sanitizeAttachmentName,
} from "../src/lib/workspace/attachment-files";
import { MAX_INJECTED_BODY_CHARS } from "../src/lib/workspace/injected-enqueue";
import { injectedTasksDir, workspaceConfigPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

describe("POST /api/tasks", () => {
  let workspaceDir: string;
  let dbPath: string;
  let data: DashboardData;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "dashboard-tasks-test-"));
    dbPath = join(workspaceDir, "queue.db");
    data = new DashboardData({ dbPath, workingDir: workspaceDir, workspaceDir, logDirs: [] });
  });

  afterEach(() => {
    data.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function writeWorkspace(toml: string = WORKSPACE_TOML): void {
    writeFileSync(workspaceConfigPath(workspaceDir), toml);
  }

  function readRows() {
    const store = new InjectedTaskStore(dbPath);
    try {
      return store.list();
    } finally {
      store.close();
    }
  }

  test("enqueues a pending task with its markdown prompt", () => {
    writeWorkspace();
    const response = handleCreateTask(data, {
      repo: "web",
      title: "Fix the flaky login test",
      body: "It fails on **CI** only.",
    });

    expect(response.status).toBe(201);
    const body = response.body as DashboardTaskResponse;
    expect(body).toEqual({
      id: body.id,
      taskKey: "local-fix-the-flaky-login-test",
      repo: "web",
      status: "pending",
      deduplicated: false,
    });

    const [row] = readRows();
    expect(row?.repo).toBe("web");
    expect(row?.title).toBe("Fix the flaky login test");
    expect(row?.actor).toBe(DASHBOARD_TASK_ACTOR);
    expect(row?.taskFile.startsWith(injectedTasksDir(workspaceDir))).toBe(true);
    const markdown = readFileSync(row!.taskFile, "utf8");
    expect(markdown).toContain("key: local-fix-the-flaky-login-test");
    expect(markdown).toContain("# Fix the flaky login test");
    expect(markdown).toContain("It fails on **CI** only.");
  });

  test("an active idempotency key returns the existing task without a second row", () => {
    writeWorkspace();
    const input = { repo: "backend", title: "Bump deps", body: "", idempotencyKey: "form-1" };
    const first = handleCreateTask(data, input);
    const second = handleCreateTask(data, input);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    const firstBody = first.body as DashboardTaskResponse;
    const secondBody = second.body as DashboardTaskResponse;
    expect(secondBody).toEqual({ ...firstBody, deduplicated: true });
    expect(readRows()).toHaveLength(1);

    // A different key is a separate submission.
    const third = handleCreateTask(data, { ...input, idempotencyKey: "form-2" });
    expect(third.status).toBe(201);
    expect((third.body as DashboardTaskResponse).taskKey).toBe("local-bump-deps-2");
  });

  test("rejects an unknown repo with the valid names", () => {
    writeWorkspace();
    const response = handleCreateTask(data, { repo: "mobile", title: "x" });
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("backend, web");
    expect(readRows()).toHaveLength(0);
  });

  test("needs a team when the repo is fixed to several, and stores the chosen one", () => {
    writeWorkspace(`[defaults]
tracker = "markdown"
task_query = "is:open"

[[teams]]
name = "web-a"
tracker = "github"
repo = "web"

[[teams]]
name = "web-b"
tracker = "github"
repo = "web"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`);
    const ambiguous = handleCreateTask(data, { repo: "web", title: "Ambiguous" });
    expect(ambiguous.status).toBe(400);
    expect((ambiguous.body as { error: string }).error).toContain("several teams (web-a, web-b)");
    expect(readRows()).toHaveLength(0);

    expect(handleCreateTask(data, { repo: "web", title: "Typo", team: "web-c" }).status).toBe(400);

    const picked = handleCreateTask(data, { repo: "web", title: "Picked", team: "web-b" });
    expect(picked.status).toBe(201);
    expect(readRows()[0]?.team).toBe("web-b");
  });

  test("rejects an oversized body", () => {
    writeWorkspace();
    const response = handleCreateTask(data, {
      repo: "web",
      title: "Too long",
      body: "x".repeat(MAX_INJECTED_BODY_CHARS + 1),
    });
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("too large");
    expect(readRows()).toHaveLength(0);
  });

  test("stores the harness, model, and effort on the row", () => {
    writeWorkspace();
    const response = handleCreateTask(data, {
      repo: "web",
      title: "Pinned",
      harness: "codex",
      model: "gpt-5.2",
      effort: "HIGH",
    });
    expect(response.status).toBe(201);
    expect(readRows()[0]?.agent).toEqual({ harness: "codex", model: "gpt-5.2", effort: "high" });

    const plain = handleCreateTask(data, { repo: "web", title: "Plain", harness: "", model: " " });
    expect(plain.status).toBe(201);
    expect(readRows()[0]?.agent).toBeUndefined();
  });

  test("rejects an unknown harness, a bad effort, or a model with spaces", () => {
    writeWorkspace();
    for (const extra of [{ harness: "nope" }, { effort: "max" }, { model: "two words" }]) {
      const response = handleCreateTask(data, { repo: "web", title: "Bad", ...extra });
      expect(response.status).toBe(400);
    }
    expect(readRows()).toHaveLength(0);
  });

  test("saves attachments next to the prompt and lists them in the body", () => {
    writeWorkspace();
    const response = handleCreateTask(data, {
      repo: "web",
      title: "With files",
      body: "See the screenshot.",
      attachments: [
        { name: "../screen shot.png", contentBase64: Buffer.from("png-bytes").toString("base64") },
        { name: "screen shot.png", contentBase64: Buffer.from("second").toString("base64") },
        { name: "trace.log", contentBase64: "" },
      ],
    });
    expect(response.status).toBe(201);

    const [row] = readRows();
    const dir = injectedAttachmentsDir(row!.taskFile);
    expect(readdirSync(dir).sort()).toEqual(["screen_shot-2.png", "screen_shot.png", "trace.log"]);
    expect(readFileSync(join(dir, "screen_shot.png"), "utf8")).toBe("png-bytes");
    expect(statSync(join(dir, "screen_shot.png")).mode & 0o777).toBe(0o600);
    const markdown = readFileSync(row!.taskFile, "utf8");
    expect(markdown).toContain("See the screenshot.\n\n## Attachments");
    expect(markdown).toContain(`- \`${join(dir, "screen_shot.png")}\` (image)`);
    expect(markdown).toContain(`- \`${join(dir, "trace.log")}\``);
    // The stored body carries the section too, so a claim-time rewrite keeps it.
    expect(row?.body).toContain("## Attachments");
  });

  test("a deduplicated submission leaves no attachment files behind", () => {
    writeWorkspace();
    const input = {
      repo: "web",
      title: "Dedupe",
      idempotencyKey: "form-files",
      attachments: [{ name: "a.txt", contentBase64: Buffer.from("a").toString("base64") }],
    };
    expect(handleCreateTask(data, input).status).toBe(201);
    expect(handleCreateTask(data, input).status).toBe(200);
    const entries = readdirSync(injectedTasksDir(workspaceDir));
    expect(entries.filter((name) => name.endsWith(".attachments"))).toHaveLength(1);
    expect(entries.filter((name) => name.endsWith(".md"))).toHaveLength(1);
  });

  test("pruning a settled task removes its attachments", () => {
    writeWorkspace();
    handleCreateTask(data, {
      repo: "web",
      title: "Prune me",
      attachments: [{ name: "a.txt", contentBase64: Buffer.from("a").toString("base64") }],
    });
    const store = new InjectedTaskStore(dbPath);
    try {
      const [task] = store.list();
      store.cancel(task!.taskKey, { actor: "dashboard" });
      expect(store.pruneSettled(0, Date.now() + 1_000)).toBe(1);
      expect(existsSync(injectedAttachmentsDir(task!.taskFile))).toBe(false);
    } finally {
      store.close();
    }
  });

  test("rejects too many, oversized, or malformed attachments", () => {
    writeWorkspace();
    const file = { name: "a.txt", contentBase64: "" };
    const cases = [
      Array.from({ length: MAX_INJECTED_ATTACHMENTS + 1 }, () => file),
      [
        {
          name: "big.bin",
          contentBase64: Buffer.alloc(MAX_INJECTED_ATTACHMENT_BYTES + 1).toString("base64"),
        },
      ],
      [{ name: "bad.bin", contentBase64: "not base64!" }],
      [{ name: "", contentBase64: "" }],
      "a.txt",
    ];
    for (const attachments of cases) {
      const response = handleCreateTask(data, { repo: "web", title: "Files", attachments });
      expect(response.status).toBe(400);
    }
    expect(readRows()).toHaveLength(0);
  });

  test("passes dependencies and their mode through like worker add --after/--stack", () => {
    writeWorkspace();
    expect(handleCreateTask(data, { repo: "web", title: "Base" }).status).toBe(201);
    const response = handleCreateTask(data, {
      repo: "web",
      title: "Follow-up",
      after: ["local-base"],
      dependencyMode: "stacked",
    });
    expect(response.status).toBe(201);
    const row = readRows().find((task) => task.title === "Follow-up");
    expect(row?.dependsOn).toEqual(["local-base"]);
    expect(row?.dependencyMode).toBe("stacked");

    const unknown = handleCreateTask(data, { repo: "web", title: "Orphan", after: ["local-x"] });
    expect(unknown.status).toBe(400);
    expect(
      handleCreateTask(data, { repo: "web", title: "Bad mode", dependencyMode: "later" }).status,
    ).toBe(400);
  });

  test("accepts a dependency in another registered repo", () => {
    writeWorkspace();
    expect(handleCreateTask(data, { repo: "backend", title: "Library" }).status).toBe(201);
    const response = handleCreateTask(data, {
      repo: "web",
      title: "Uses library",
      after: ["local-library"],
      dependencyMode: "stacked",
    });
    expect(response.status).toBe(201);
    const row = readRows().find((task) => task.title === "Uses library");
    expect(row?.repo).toBe("web");
    expect(row?.dependsOn).toEqual(["local-library"]);
  });

  test("accepts a body at exactly the cap", () => {
    writeWorkspace();
    const response = handleCreateTask(data, {
      repo: "web",
      title: "At the cap",
      body: "x".repeat(MAX_INJECTED_BODY_CHARS),
    });
    expect(response.status).toBe(201);
  });

  test("returns 409 when the dashboard has no workspace", () => {
    const response = handleCreateTask(data, { repo: "web", title: "x" });
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("workspace");
    expect(existsSync(dbPath)).toBe(false);
  });

  test("returns 409 for an invalid workspace config", () => {
    writeWorkspace("[[repos]]\nname = 1\n");
    const response = handleCreateTask(data, { repo: "web", title: "x" });
    expect(response.status).toBe(409);
  });

  test("returns 500 with the cause when the prompt cannot be written", () => {
    if (process.getuid?.() === 0) return; // root ignores directory modes
    writeWorkspace();
    // A read-only workspace home: the injected/ prompt dir cannot be created.
    data.getInjectedTaskStore(); // open the DB first so only the prompt write fails
    chmodSync(workspaceDir, 0o500);
    try {
      const response = handleCreateTask(data, { repo: "web", title: "x" });
      expect(response.status).toBe(500);
      expect((response.body as { error: string }).error).toContain("could not enqueue the task");
    } finally {
      chmodSync(workspaceDir, 0o700);
    }
  });

  /** Start a real server on an ephemeral port against this workspace. */
  function startServer() {
    data.close();
    return startDashboardServer({
      port: 0,
      dbPath,
      workingDir: workspaceDir,
      workspaceDir,
      logDirs: [],
    });
  }

  test("the server routes POST /api/tasks and rejects malformed JSON", async () => {
    writeWorkspace();
    const server = startServer();
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const url = `${base}/api/tasks`;
      // Same-origin JSON, as the dashboard page sends it.
      const headers = { "Content-Type": "application/json", Origin: base };
      const created = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ repo: "web", title: "From the server", idempotencyKey: "k" }),
      });
      expect(created.status).toBe(201);
      expect(((await created.json()) as DashboardTaskResponse).taskKey).toBe(
        "local-from-the-server",
      );

      const malformed = await fetch(url, { method: "POST", headers, body: "{not json" });
      expect(malformed.status).toBe(400);

      const wrongMethod = await fetch(url);
      expect(wrongMethod.status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("a cross-origin POST is refused and enqueues nothing", async () => {
    writeWorkspace();
    const server = startServer();
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ repo: "web", title: "Smuggled" }),
      });
      expect(response.status).toBe(403);
    } finally {
      server.stop(true);
    }
    expect(existsSync(injectedTasksDir(workspaceDir))).toBe(false);
    expect(readRows()).toHaveLength(0);
  });
});

describe("parseDashboardTaskRequest", () => {
  test("requires an object with a repo and a non-blank title", () => {
    expect(parseDashboardTaskRequest(null).ok).toBe(false);
    expect(parseDashboardTaskRequest([]).ok).toBe(false);
    expect(parseDashboardTaskRequest({ title: "x" }).ok).toBe(false);
    expect(parseDashboardTaskRequest({ repo: "web", title: "   " }).ok).toBe(false);
    expect(parseDashboardTaskRequest({ repo: "web", title: "x", body: 3 }).ok).toBe(false);
  });

  test("rejects blank idempotency keys and defaults the body", () => {
    expect(parseDashboardTaskRequest({ repo: "web", title: "x", idempotencyKey: " " }).ok).toBe(
      false,
    );
    expect(parseDashboardTaskRequest({ repo: "web", title: "x" })).toEqual({
      ok: true,
      request: { repo: "web", title: "x", body: "" },
    });
  });
});

describe("GET /api/tasks/options", () => {
  test("lists registered harnesses, efforts, and attachment limits", () => {
    const response = handleTaskOptions();
    expect(response.status).toBe(200);
    const body = response.body as DashboardTaskOptionsResponse;
    expect(body.harnesses.map((harness) => harness.name)).toContain("claude-code");
    expect(body.efforts).toEqual(["low", "medium", "high"]);
    expect(body.limits.maxAttachments).toBe(MAX_INJECTED_ATTACHMENTS);
    expect(typeof body.defaultHarness).toBe("string");
  });
});

describe("sanitizeAttachmentName", () => {
  test("drops directories, leading dots, and unsafe characters", () => {
    expect(sanitizeAttachmentName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeAttachmentName("C:\\Users\\me\\shot 1.png")).toBe("shot_1.png");
    expect(sanitizeAttachmentName(".env")).toBe("env");
    expect(sanitizeAttachmentName("..")).toBe("attachment");
  });
});
