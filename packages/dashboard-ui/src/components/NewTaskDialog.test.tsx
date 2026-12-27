import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { NewTaskDialog, NewTaskForm, NewTaskResult } from "@/components/NewTaskDialog";
import type { NewTaskFormProps } from "@/components/NewTaskDialog";
import {
  buildCreateTaskInput,
  emptyTaskDraft,
  fixedTeamsByRepo,
  isSubmitShortcut,
  isTaskDraftDirty,
  MAX_TASK_BODY_CHARS,
  newIdempotencyKey,
  taskDraftError,
  teamChoices,
} from "@/components/new-task-draft";
import {
  attachmentsError,
  MAX_TASK_ATTACHMENT_BYTES,
  MAX_TASK_ATTACHMENTS,
} from "@/lib/attachments";
import type { TaskDraft } from "@/components/new-task-draft";
import { AdvancedTaskOptions, parseAfterKeys } from "@/components/NewTaskAdvancedOptions";
import { createTask, parseCreatedTask, TASKS_URL } from "@/lib/api-create-task";
import type { CreatedTask, TaskOptionsResponse } from "@/lib/api-create-task";
import { parseHash, runHash } from "@/lib/routes";

const REPOS = ["backend", "web"];

function renderForm(overrides: Partial<NewTaskFormProps> = {}): string {
  return renderToStaticMarkup(
    createElement(NewTaskForm, {
      repos: REPOS,
      draft: { repo: "web", title: "Fix the flake", body: "Details" },
      onDraftChange: () => {},
      onSubmit: () => {},
      onCancel: () => {},
      submitting: false,
      error: null,
      ...overrides,
    }),
  );
}

function renderResult(task: CreatedTask, runId?: number): string {
  return renderToStaticMarkup(
    createElement(NewTaskResult, { task, runId, onCreateAnother: () => {}, onNavigate: () => {} }),
  );
}

const TASK: CreatedTask = {
  id: 7,
  taskKey: "local-fix-the-flake",
  repo: "web",
  status: "pending",
  deduplicated: false,
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("New task is a dialog, not a route", () => {
  expect(parseHash("#/tasks/new")).toEqual({ view: "overview" });
  // Closed: nothing renders (the session mounts only while open).
  expect(
    renderToStaticMarkup(createElement(NewTaskDialog, { open: false, onOpenChange: () => {} })),
  ).toBe("");
});

test("a single-repo workspace preselects its repo", () => {
  expect(emptyTaskDraft(["only"]).repo).toBe("only");
  expect(emptyTaskDraft(REPOS).repo).toBe("");
});

test("draft validation requires a known repo, a title, and a body within the cap", () => {
  const ok: TaskDraft = { repo: "web", title: "x", body: "" };
  expect(taskDraftError(ok, REPOS)).toBeNull();
  expect(taskDraftError({ ...ok, repo: "" }, REPOS)).toContain("repository");
  expect(taskDraftError({ ...ok, repo: "mobile" }, REPOS)).toContain("repository");
  expect(taskDraftError({ ...ok, title: "   " }, REPOS)).toContain("title");
  expect(taskDraftError({ ...ok, body: "x".repeat(MAX_TASK_BODY_CHARS) }, REPOS)).toBeNull();
  expect(taskDraftError({ ...ok, body: "x".repeat(MAX_TASK_BODY_CHARS + 3) }, REPOS)).toContain(
    "3 characters over",
  );
});

const FIXED_TEAMS = fixedTeamsByRepo([
  { name: "alpha", tracker: "jira", repo: "web", envKeys: [] },
  { name: "beta", tracker: "github", repo: "web", envKeys: [] },
  { name: "solo", tracker: "jira", repo: "backend", envKeys: [] },
  { name: "router", tracker: "jira", envKeys: [] },
]);

test("only a repo fixed to several teams asks for a team", () => {
  expect(teamChoices(FIXED_TEAMS, "web")).toEqual(["alpha", "beta"]);
  // One fixed team, or none: the server picks, so no picker.
  expect(teamChoices(FIXED_TEAMS, "backend")).toEqual([]);
  expect(teamChoices(FIXED_TEAMS, "mobile")).toEqual([]);
  expect(teamChoices(undefined, "web")).toEqual([]);
});

test("draft validation requires a team for a repo fixed to several teams", () => {
  const draft: TaskDraft = { repo: "web", title: "x", body: "" };
  expect(taskDraftError(draft, REPOS, FIXED_TEAMS)).toContain("team");
  expect(taskDraftError({ ...draft, team: "gamma" }, REPOS, FIXED_TEAMS)).toContain("team");
  expect(taskDraftError({ ...draft, team: "beta" }, REPOS, FIXED_TEAMS)).toBeNull();
  expect(taskDraftError({ ...draft, repo: "backend" }, REPOS, FIXED_TEAMS)).toBeNull();
});

test("the form shows a team picker only for a repo fixed to several teams", () => {
  const ambiguous = renderForm({ fixedTeams: FIXED_TEAMS });
  expect(ambiguous).toContain('for="new-task-team"');
  expect(ambiguous).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  const picked = renderForm({
    fixedTeams: FIXED_TEAMS,
    draft: { repo: "web", team: "alpha", title: "Fix the flake", body: "Details" },
  });
  expect(picked).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  const single = renderForm({
    fixedTeams: FIXED_TEAMS,
    draft: { repo: "backend", title: "Fix the flake", body: "Details" },
  });
  expect(single).not.toContain('for="new-task-team"');
});

test("a draft is dirty once it holds a title or description", () => {
  expect(isTaskDraftDirty({ repo: "web", title: "", body: "" })).toBe(false);
  expect(isTaskDraftDirty({ repo: "web", title: "  ", body: "\n" })).toBe(false);
  expect(isTaskDraftDirty({ repo: "", title: "x", body: "" })).toBe(true);
  expect(isTaskDraftDirty({ repo: "", title: "", body: "notes" })).toBe(true);
});

test("Cmd/Ctrl+Enter submits; plain Enter does not", () => {
  expect(isSubmitShortcut({ key: "Enter", metaKey: true, ctrlKey: false })).toBe(true);
  expect(isSubmitShortcut({ key: "Enter", metaKey: false, ctrlKey: true })).toBe(true);
  expect(isSubmitShortcut({ key: "Enter", metaKey: false, ctrlKey: false })).toBe(false);
  expect(isSubmitShortcut({ key: "a", metaKey: true, ctrlKey: false })).toBe(false);
});

test("idempotency keys are unique per dialog session", () => {
  const a = newIdempotencyKey();
  const b = newIdempotencyKey();
  expect(a).toStartWith("dashboard-");
  expect(a).not.toBe(b);
});

test("the form uses the shared field components with the notice and a character counter", () => {
  const html = renderForm();
  expect(html).toContain("bypass quiet hours");
  expect(html).toContain("[defaults].worker_task_args");
  expect(html).toContain("--create-pr");
  expect(html).toContain('data-slot="field"');
  expect(html).toContain('data-slot="input"');
  expect(html).toContain('data-slot="textarea"');
  expect(html).toContain('for="new-task-repo"');
  expect(html).toContain('id="new-task-title"');
  expect(html).toContain('id="new-task-body"');
  expect(html).toContain(`7 / ${MAX_TASK_BODY_CHARS.toLocaleString("en-US")}`);
  expect(html).toContain("Enqueue task");
  expect(html).toContain("Cancel");
  expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);
});

test("an incomplete or oversized draft disables submit and flags the counter", () => {
  expect(renderForm({ draft: { repo: "web", title: "", body: "" } })).toMatch(
    /<button[^>]*type="submit"[^>]*disabled/,
  );
  const over = renderForm({
    draft: { repo: "web", title: "x", body: "x".repeat(MAX_TASK_BODY_CHARS + 1) },
  });
  expect(over).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  expect(over).toContain('aria-invalid="true"');
  expect(over).toContain("text-danger");
});

test("submitting disables the inputs and Cancel", () => {
  const html = renderForm({ submitting: true });
  expect(html).toContain("Enqueuing…");
  expect(html).toMatch(/<input[^>]*id="new-task-title"[^>]*disabled/);
  expect(html).toMatch(/<textarea[^>]*disabled/);
  expect(html).toMatch(/<button[^>]*type="button"[^>]*disabled[^>]*>Cancel/);
});

test("server errors are visible", () => {
  expect(renderForm({ error: 'unknown repo "mobile"' })).toContain(
    "Could not enqueue the task: unknown repo &quot;mobile&quot;",
  );
});

test("the error and buttons sit in a bar outside the scrolling fields", () => {
  const html = renderForm({ error: "boom" });
  const scroll = html.indexOf('data-slot="new-task-scroll"');
  const bar = html.indexOf('data-slot="new-task-action-bar"');
  expect(scroll).toBeGreaterThan(-1);
  expect(bar).toBeGreaterThan(html.indexOf("Advanced options"));
  expect(html.indexOf("Could not enqueue the task")).toBeGreaterThan(bar);
  expect(html.indexOf("Enqueue task")).toBeGreaterThan(bar);
});

test("the result links to the run once it exists, and always to the runs list", () => {
  const waiting = renderResult(TASK);
  expect(waiting).toContain("Enqueued <code>local-fix-the-flake</code>");
  expect(waiting).toContain('href="#/runs"');
  expect(waiting).toContain("Create another task");
  expect(waiting).not.toContain("Open run");

  const started = renderResult(TASK, 42);
  expect(started).toContain(`href="${runHash(42)}"`);
  expect(started).toContain("Open run #42");
  expect(started).toContain('href="#/runs"');
});

test("a deduplicated submission says so", () => {
  const html = renderResult({ ...TASK, deduplicated: true, status: "running" });
  expect(html).toContain("Already queued");
  expect(html).toContain("no duplicate");
});

test("createTask POSTs same-origin JSON and parses the result", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(TASK), { status: 201 });
  }) as unknown as typeof fetch;

  const result = await createTask({
    repo: "web",
    title: "Fix the flake",
    body: "",
    idempotencyKey: "dashboard-1",
  });
  expect(result).toEqual({ ok: true, task: TASK });
  expect(calls[0]?.url).toBe(TASKS_URL);
  expect(calls[0]?.init?.method).toBe("POST");
  expect(calls[0]?.init?.credentials).toBe("same-origin");
  expect(new Headers(calls[0]?.init?.headers).get("Content-Type")).toBe("application/json");
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    repo: "web",
    title: "Fix the flake",
    body: "",
    idempotencyKey: "dashboard-1",
  });
});

test("createTask sends the picked team", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(TASK), { status: 201 });
  }) as unknown as typeof fetch;
  await createTask({ repo: "web", team: "beta", title: "x", body: "", idempotencyKey: "k" });
  expect(bodies[0]).toEqual({
    repo: "web",
    team: "beta",
    title: "x",
    body: "",
    idempotencyKey: "k",
  });
});

test("createTask surfaces the server's error message", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "no workspace" }), {
      status: 409,
    })) as unknown as typeof fetch;
  expect(
    await createTask({ repo: "web", title: "x", body: "", idempotencyKey: "dashboard-2" }),
  ).toEqual({ ok: false, error: "no workspace" });
});

test("parseCreatedTask rejects malformed bodies", () => {
  expect(parseCreatedTask(TASK)).toEqual(TASK);
  expect(parseCreatedTask({ ...TASK, id: "7" })).toBeNull();
  expect(parseCreatedTask(null)).toBeNull();
});

const TASK_OPTIONS: TaskOptionsResponse = {
  harnesses: [
    { name: "claude-code", displayName: "Claude Code", installed: true, supportsEffort: true },
    { name: "goose", displayName: "Goose", installed: false, supportsEffort: false },
  ],
  defaultHarness: "claude-code",
  efforts: ["low", "medium", "high"],
  limits: { maxAttachments: 10, maxAttachmentBytes: 1, maxAttachmentsTotalBytes: 1 },
};

function renderAdvanced(draft: TaskDraft): string {
  return renderToStaticMarkup(
    createElement(AdvancedTaskOptions<TaskDraft>, {
      draft,
      onDraftChange: () => {},
      submitting: false,
      taskOptions: TASK_OPTIONS,
    }),
  );
}

test("advanced options stay collapsed until one is set", () => {
  const plain = renderAdvanced({ repo: "web", title: "x", body: "" });
  expect(plain).toContain("Advanced options");
  expect(plain).not.toContain("new-task-harness");

  const pinned = renderAdvanced({
    repo: "web",
    title: "x",
    body: "",
    harness: "goose",
    effort: "high",
  });
  expect(pinned).toContain('id="new-task-harness"');
  expect(pinned).toContain("does not fail over");
  expect(pinned).toContain("Goose does not support effort");
  expect(pinned).toContain('id="new-task-model"');
  // The dependency mode appears only once a dependency is named.
  expect(pinned).not.toContain("new-task-dependency-mode");
  expect(renderAdvanced({ repo: "web", title: "x", body: "", after: "local-a" })).toContain(
    'id="new-task-dependency-mode"',
  );
});

test("the form offers attachments and paste-to-attach", () => {
  const html = renderForm({
    draft: {
      repo: "web",
      title: "x",
      body: "",
      attachments: [{ name: "shot.png", size: 2048 }],
    },
  });
  expect(html).toContain('id="new-task-files"');
  expect(html).toContain("Attach files");
  expect(html).toContain("shot.png");
  expect(html).toContain("2.0 KB");
  expect(html).toContain("Paste a screenshot");
});

test("Depends on accepts commas or spaces and drops duplicates", () => {
  expect(parseAfterKeys(" local-a, local-b  local-a,")).toEqual(["local-a", "local-b"]);
  expect(parseAfterKeys(undefined)).toEqual([]);
});

test("attachments and the model are validated before submit", () => {
  const ok: TaskDraft = { repo: "web", title: "x", body: "" };
  const file = { name: "a.txt", size: 10 };
  expect(attachmentsError([file])).toBeNull();
  expect(attachmentsError(Array.from({ length: MAX_TASK_ATTACHMENTS + 1 }, () => file))).toContain(
    "at most",
  );
  expect(attachmentsError([{ name: "big.bin", size: MAX_TASK_ATTACHMENT_BYTES + 1 }])).toContain(
    "big.bin",
  );
  expect(taskDraftError({ ...ok, model: "two words" }, REPOS)).toContain("model");
  expect(taskDraftError({ ...ok, model: "claude-sonnet-4-6" }, REPOS)).toBeNull();
});

test("attachments or advanced options make a draft dirty", () => {
  const empty: TaskDraft = { repo: "web", title: "", body: "" };
  expect(isTaskDraftDirty(empty)).toBe(false);
  expect(isTaskDraftDirty({ ...empty, attachments: [{ name: "a", size: 1 }] })).toBe(true);
  expect(isTaskDraftDirty({ ...empty, harness: "codex" })).toBe(true);
  expect(isTaskDraftDirty({ ...empty, model: "  " })).toBe(false);
});

test("buildCreateTaskInput sends only the options that are set, with base64 files", async () => {
  const bytes = new TextEncoder().encode("hello");
  const input = await buildCreateTaskInput(
    {
      repo: "web",
      title: "x",
      body: "b",
      harness: "codex",
      model: " gpt-5.2 ",
      effort: "high",
      after: "local-a, local-b",
      dependencyMode: "stacked",
      attachments: [
        { name: "a.txt", size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer },
      ],
    },
    "key-1",
  );
  expect(input).toEqual({
    repo: "web",
    title: "x",
    body: "b",
    idempotencyKey: "key-1",
    harness: "codex",
    model: "gpt-5.2",
    effort: "high",
    after: ["local-a", "local-b"],
    dependencyMode: "stacked",
    attachments: [{ name: "a.txt", contentBase64: btoa("hello") }],
  });

  // No dependencies: the mode is not sent; defaults send nothing extra.
  expect(
    await buildCreateTaskInput(
      { repo: "web", title: "x", body: "", dependencyMode: "merged", model: "" },
      "key-2",
    ),
  ).toEqual({ repo: "web", title: "x", body: "", idempotencyKey: "key-2" });
});
