import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { getHarness, spawnAgent, UsageLimitError } from "@devintern/agent-harness";
import type { AgentStreamEvent } from "@devintern/agent-harness";

import { createHarnessTurnLauncher } from "../src/lib/assistant/harness-turn";
import { AssistantService } from "../src/lib/assistant/service";
import { workerUsageLimits } from "../src/lib/assistant/usage-limits";

const FIXTURES = join(import.meta.dir, "../../agent-harness/tests/fixtures");
const SESSION = "00000000-0000-4000-8000-000000000000";
const RESETS_AT = "2100-01-01T00:00:00.000Z";
const ENV_KEYS = ["CLAUDE_CODE_CLI_PATH", "CODEX_CLI_PATH", "AGENT_CLI_PATH", "CODEX_HOME"];

interface Recording {
  exitCode: number;
  stdout: string;
  stderr: string;
  sessionLog?: string;
}

const recording = (path: string): Recording =>
  JSON.parse(readFileSync(join(FIXTURES, "usage-limits", path), "utf8")) as Recording;

const launcher = createHarnessTurnLauncher({
  getSandbox: async () => null,
  configuredSandbox: () => "none",
  spawnAgent,
});

let dir: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "turn-usage-limit-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Install a CLI that replays `run`, then does `after` before it exits. */
function stubCli(variable: string, run: Recording, after = ""): void {
  writeFileSync(join(dir, "out"), run.stdout);
  writeFileSync(join(dir, "err"), run.stderr);
  const cli = join(dir, "cli");
  writeFileSync(
    cli,
    `#!/bin/sh\n[ "$1" = "--version" ] && { echo 2.1.351; exit 0; }\n` +
      `cat "${dir}/out"\ncat "${dir}/err" >&2\n${after}\nexit ${run.exitCode}\n`,
  );
  chmodSync(cli, 0o755);
  process.env[variable] = cli;
}

async function start(harness: string, onEvent: (event: AgentStreamEvent) => void) {
  return launcher({
    harness: getHarness(harness)!,
    prompt: "hi",
    workspaceDir: dir,
    cwd: dir,
    policy: {},
    allowUnsandboxed: true,
    onEvent,
  });
}

/** Run a turn to its end. */
async function turn(harness: string) {
  const events: AgentStreamEvent[] = [];
  const running = await start(harness, (event) => events.push(event));
  const error = await running.done.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  return { error, last: events.at(-1), errors: events.filter((e) => e.type === "error") };
}

describe("usage limits of Claude Code turns", () => {
  test("a recorded limit rejects with the event's reset time and no error event", async () => {
    stubCli("CLAUDE_CODE_CLI_PATH", recording("claude-code/five-hour-limit-events.json"));
    const { error, errors } = await turn("claude-code");
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error).toMatchObject({ resetHint: RESETS_AT, source: "event" });
    expect(errors).toEqual([]);
  });

  test("a weekly limit carries its period", async () => {
    stubCli("CLAUDE_CODE_CLI_PATH", recording("claude-code/weekly-limit-events.json"));
    expect((await turn("claude-code")).error).toMatchObject({ period: "weekly", source: "event" });
  });

  for (const file of ["five-hour-limit-plain", "stderr-limit-without-result"]) {
    test(`a limit outside the events still counts: ${file}`, async () => {
      stubCli("CLAUDE_CODE_CLI_PATH", recording(`claude-code/${file}.json`));
      expect((await turn("claude-code")).error).toBeInstanceOf(UsageLimitError);
    });
  }

  for (const [file, last] of [
    ["quoted-in-assistant-and-tool-output", "done"],
    ["final-answer-is-a-limit-message", "done"],
    ["per-minute-429-events", "error"],
  ] as const) {
    test(`not a limit: ${file}`, async () => {
      stubCli("CLAUDE_CODE_CLI_PATH", recording(`claude-code/${file}.json`));
      const result = await turn("claude-code");
      expect(result.error).toBeUndefined();
      expect(result.last?.type).toBe(last);
      expect(result.errors).toHaveLength(last === "error" ? 1 : 0);
    });
  }

  test("a stopped turn is not judged", async () => {
    const limit = recording("claude-code/five-hour-limit-events.json");
    stubCli("CLAUDE_CODE_CLI_PATH", limit, "exec sleep 30");
    const seen = Promise.withResolvers<void>();
    const running = await start("claude-code", (event) => {
      if (event.type === "text-delta") seen.resolve();
    });
    await seen.promise;
    running.kill();
    expect(await running.done).toBeUndefined();
  });

  /** One chat message through the service, with the pause the workspace then has. */
  async function chat(file: string) {
    stubCli("CLAUDE_CODE_CLI_PATH", recording(`claude-code/${file}.json`));
    const dbPath = join(dir, "queue.db");
    const service = new AssistantService({
      workspaceDir: dir,
      queueDbPath: dbPath,
      launcher,
      sandboxStatus: async () => ({ name: "nono", confined: "process" }),
      harnessChain: () => ["claude-code"],
      usageLimits: workerUsageLimits(dir, dbPath),
      workspace: () => ({
        settings: { enabled: true, maxConcurrentTurns: 1, allowUnsandboxed: true },
        checkoutPaths: [],
      }),
      mcpBridge: async () => ({
        socketPath: join(dir, "bridge.sock"),
        token: "a".repeat(48),
        close: async () => {},
      }),
    });
    const send = async (id: string) => {
      const message = { id, role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
      const body = await service.startTurn({ chatId: id, message }).text();
      return [...body.matchAll(/"errorText":"([^"]*)"/g)].map((match) => match[1]);
    };
    const errors = await send("c1");
    const { limitedUntil } = await service.status();
    const reply = JSON.stringify(service.store.listMessages("c1").at(-1));
    return { errors, reply, send, limitedUntil };
  }

  test("the chat records the event's reset, says so once and refuses the next message", async () => {
    const { errors, send, limitedUntil } = await chat("five-hour-limit-events");
    expect(limitedUntil).toBe(Date.parse(RESETS_AT));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Claude Code hit its usage limit. The assistant is paused until ");
    rmSync(join(dir, "cli"));
    expect((await send("c2"))[0]).toContain("paused until");
  });

  test("the chat records no pause for an answer that quotes a limit", async () => {
    const { errors, reply, limitedUntil } = await chat("quoted-in-assistant-and-tool-output");
    expect(reply).toContain("You've hit your session limit");
    expect(errors).toEqual([]);
    expect(limitedUntil ?? null).toBeNull();
  });

  test("the chat records no pause for a per-minute 429 and shows its message", async () => {
    const { errors, limitedUntil } = await chat("per-minute-429-events");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("not your usage limit");
    expect(limitedUntil ?? null).toBeNull();
  });
});

describe("usage limits of Codex turns", () => {
  const stream = readFileSync(join(FIXTURES, "stream-events/codex-usage-limit.jsonl"), "utf8");

  /** Give the turn the session log of a corpus recording, written as if by this run. */
  function sessionLog(file: string): Recording {
    const run = recording(`codex/${file}.json`);
    const sessions = join(dir, "codex-home", "sessions", "2026", "12", "27");
    mkdirSync(sessions, { recursive: true });
    const now = new Date(Date.now() + 1_000).toISOString();
    writeFileSync(
      join(sessions, `rollout-2026-12-27T10-00-00-${SESSION}.jsonl`),
      run.sessionLog!.replace(/"timestamp":"[^"]*"/g, `"timestamp":"${now}"`),
    );
    process.env.CODEX_HOME = join(dir, "codex-home");
    return run;
  }

  test("a recorded limit rejects with the reset time of the session log", async () => {
    sessionLog("usage-limit-session-log");
    stubCli("CODEX_CLI_PATH", { exitCode: 1, stdout: stream, stderr: "" });
    const { error, errors } = await turn("codex");
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error).toMatchObject({ resetHint: "2026-12-17T17:53:20.000Z", source: "event" });
    expect(errors).toEqual([]);
  });

  test("without a session log the failed turn's message decides", async () => {
    process.env.CODEX_HOME = join(dir, "none");
    stubCli("CODEX_CLI_PATH", { exitCode: 1, stdout: stream, stderr: "" });
    expect((await turn("codex")).error).toMatchObject({ resetHint: "10:51 PM", source: "text" });
  });

  test("an answer that quotes a limit is not one", async () => {
    sessionLog("quoted-in-assistant-and-command-output");
    const text = "You’ve hit your usage limit. Try again at 10:51 PM.";
    const lines = [
      { type: "thread.started", thread_id: SESSION },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text } },
      { type: "turn.completed", usage: {} },
    ];
    const stdout = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
    stubCli("CODEX_CLI_PATH", { exitCode: 0, stdout, stderr: "" });
    const { error, last } = await turn("codex");
    expect(error).toBeUndefined();
    expect(last?.type).toBe("done");
  });
});
