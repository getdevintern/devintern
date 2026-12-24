import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDirectCreate } from "./lib/create-flow";
import type { PmEngine } from "./lib/engine";

const CLI = join(import.meta.dir, "index.ts");

/**
 * A project using the markdown tracker by default, with a `claude` that behaves like the
 * real one inside an agent sandbox: settings warning on stderr, no sign-in.
 */
async function runDevpm(args: string[], projectEnv = "TASK_TRACKER=markdown\n") {
  const dir = mkdtempSync(join(tmpdir(), "devpm-direct-"));
  try {
    mkdirSync(join(dir, ".devintern-pm"));
    writeFileSync(join(dir, ".devintern-pm", ".env"), projectEnv);
    const agent = join(dir, "claude");
    writeFileSync(
      agent,
      [
        "#!/bin/sh",
        'touch "$(dirname "$0")/agent-ran"',
        'echo ".claude/settings.json: Settings file could not be read: Not a regular file" >&2',
        'echo "Not logged in · Please run /login"',
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );
    const proc = Bun.spawn([process.execPath, CLI, ...args, "--no-update"], {
      cwd: dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        AGENT_HARNESS: "claude-code",
        AGENT_CLI_PATH: agent,
        SANDBOX_RUNTIME: "1",
        SENTRY_DISABLED: "1",
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const tasksDir = join(dir, ".devintern-pm", "tasks");
    const agentRan = readdirSync(dir).includes("agent-ran");
    let tickets: string[] = [];
    try {
      tickets = readdirSync(tasksDir).map((name) => readFileSync(join(tasksDir, name), "utf8"));
    } catch {
      // No ticket was created.
    }
    return { stdout, stderr, exitCode, tickets, agentRan };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ptyAvailable = typeof Bun.Terminal === "function" && process.platform !== "win32";

/** Open `devpm --interactive` on a real terminal, quit with Ctrl+C, and return the raw output. */
async function openWizard(rows: number): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "devpm-wizard-"));
  const decoder = new TextDecoder();
  let raw = "";
  try {
    mkdirSync(join(dir, ".devintern-pm"));
    writeFileSync(
      join(dir, ".devintern-pm", ".env"),
      "TASK_TRACKER=github\nGITHUB_TOKEN=ghp_test\nGITHUB_REPO=my-app\nGITHUB_OWNER=acme\n",
    );
    const agent = join(dir, "claude");
    writeFileSync(agent, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const child = Bun.spawn([process.execPath, CLI, "--interactive", "--no-update"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        TERM: "xterm",
        AGENT_HARNESS: "claude-code",
        AGENT_CLI_PATH: agent,
        SENTRY_DISABLED: "1",
        // Keep any tracker request off the network.
        HTTPS_PROXY: "http://127.0.0.1:1",
      },
      terminal: {
        cols: 120,
        rows,
        data: (_terminal, data) => {
          raw += decoder.decode(data, { stream: true });
        },
      },
    });
    try {
      const deadline = Date.now() + 20_000;
      while (!raw.includes("Ctrl+C: Exit")) {
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`The wizard never appeared (exit ${child.exitCode}).\n${raw}`);
        }
        await Bun.sleep(20);
      }
      child.terminal!.write("\x03");
      await child.exited;
      return raw;
    } finally {
      child.kill();
      child.terminal?.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("devpm inside an agent sandbox", () => {
  test("--title/--description creates the ticket without launching the agent", async () => {
    const result = await runDevpm([
      "--title",
      "Fix redirect",
      "--description",
      "## Steps\n1. Log in",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.agentRan).toBe(false);
    expect(result.tickets).toHaveLength(1);
    expect(result.tickets[0]).toContain("Fix redirect");
    expect(result.tickets[0]).toContain("## Steps\n1. Log in");
  }, 30_000);

  test("a drafting run points the calling agent at --title instead of /login", async () => {
    const result = await runDevpm(["--prompt", "Add login"]);
    expect(result.exitCode).toBe(1);
    expect(result.agentRan).toBe(true);
    expect(result.tickets).toHaveLength(0);
    expect(result.stderr).toContain("logging in will not help");
    expect(result.stderr).toContain("devpm --title");
  }, 30_000);
});

describe("devpm with the deprecated GITHUB_OWNER fallback", () => {
  test("warns once on stderr and never on stdout", async () => {
    // GitHub can't store attachments, so the run stops before any API call.
    const result = await runDevpm(
      ["--title", "Fix redirect", "--description", "Steps", "--attach", CLI],
      "TASK_TRACKER=github\nGITHUB_TOKEN=ghp_test\nGITHUB_REPO=my-app\nGITHUB_OWNER=acme\n",
    );
    expect(result.stderr).toContain("does not support attachments");
    expect(
      result.stderr.split("GITHUB_OWNER is deprecated; set GITHUB_REPO=acme/my-app instead"),
    ).toHaveLength(2);
    expect(result.stdout).not.toContain("GITHUB_OWNER");
  }, 30_000);

  // A roomy terminal, and one so short that Ink clears it on every frame.
  test.skipIf(!ptyAvailable).each([50, 8])(
    "keeps the notice on screen in interactive mode with %d rows",
    async (rows) => {
      const screen = await openWizard(rows);
      const lastClear = screen.lastIndexOf("\x1b[2J");
      expect(lastClear).toBeGreaterThan(-1);
      expect(screen.slice(lastClear)).toContain(
        "Warning: GITHUB_OWNER is deprecated; set GITHUB_REPO=acme/my-app instead",
      );
    },
    30_000,
  );
});

describe("runDirectCreate attachments", () => {
  test("fails before creating when the tracker cannot store them", async () => {
    let created = 0;
    const engine = {
      backendName: "GitHub",
      supportsAttachments: false,
      createTask: async () => {
        created += 1;
        throw new Error("createTask should not run");
      },
    } as unknown as PmEngine;

    await expect(
      runDirectCreate(engine, {
        draft: { summary: "Fix redirect", description: "Steps" },
        issueType: "Task",
        attachments: [{ path: "/tmp/shot.png" }],
      }),
    ).rejects.toThrow(/does not support attachments.*\/tmp\/shot\.png/);
    expect(created).toBe(0);
  });
});
