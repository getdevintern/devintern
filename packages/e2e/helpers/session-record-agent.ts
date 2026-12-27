#!/usr/bin/env bun
/**
 * Stands in for Codex, OpenCode 2.x, or Grok Build (by the name it is installed
 * under). Writes the session record that CLI keeps for itself, next to decoy
 * records with very different counts, then hands its argv to the fixture agent.
 *
 * A prompt with `E2EBROKENRECORD` gets no usable record of its own: Codex
 * writes no log, OpenCode a message that is not JSON, Grok a cut-off file. The
 * decoys are written all the same.
 *
 * A `codex-script.json` next to the Codex stub ({@link CodexScript}) adds
 * rate-limit windows to the run's own log, or ends its turn in a failure.
 */

import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const harness = basename(import.meta.path, ".ts");
// Version probes are not agent runs.
if (args.includes("--version")) {
  console.log("2.1.2");
  process.exit(0);
}

const broken = args.join(" ").includes("E2EBROKENRECORD");
const { HOME, CODEX_HOME, GROK_HOME, XDG_DATA_HOME } = process.env;
appendFileSync(
  join(import.meta.dir, `${harness}-spawns.jsonl`),
  `${JSON.stringify({ broken, HOME, CODEX_HOME, GROK_HOME, XDG_DATA_HOME })}\n`,
);

/** One `rate_limits` window of a `token_count` event; `resets_at` is in epoch seconds. */
interface CodexRateWindow {
  used_percent: number;
  window_minutes: number;
  resets_at: number;
}

export interface CodexScript {
  rateLimits?: { primary?: CodexRateWindow; secondary?: CodexRateWindow };
  /** Fails the turn: `printed` goes to stderr, the rest to the log; no agent runs. */
  failure?: { printed: string; message: string; codex_error_info: string };
}

const scriptPath = join(import.meta.dir, "codex-script.json");
const script: CodexScript =
  harness === "codex" && existsSync(scriptPath)
    ? (JSON.parse(readFileSync(scriptPath, "utf8")) as CodexScript)
    : {};

const HOUR_MS = 3_600_000;
const ELSEWHERE = "/e2e/another-checkout";

function storeRoot(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} did not reach the ${harness} stub`);
  return value;
}

/** `rollout-*-<id>.jsonl`; only the id Codex prints tells its log from another's. */
function recordCodex(): void {
  const day = new Date().toISOString().slice(0, 10).split("-");
  const dir = join(storeRoot(CODEX_HOME, "CODEX_HOME"), "sessions", ...day);
  mkdirSync(dir, { recursive: true });
  // Record shapes follow Codex 0.178, as parsed by agent-harness
  // `src/task-events/codex.ts` and captured in its fixture
  // `tests/fixtures/usage-limits/codex/usage-limit-session-log.json`.
  const log = (
    time: string,
    id: string,
    model: string,
    totals: number[][],
    own: CodexScript = {},
  ): void => {
    const timestamp = new Date().toISOString();
    const event = (payload: object) => ({ timestamp, type: "event_msg", payload });
    const records = [
      event({ type: "task_started" }),
      { timestamp, type: "turn_context", payload: { cwd: process.cwd(), model } },
      ...totals.map(([input, cached, cacheWrite, output, reasoning]) =>
        event({
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: input,
              cached_input_tokens: cached,
              cache_write_input_tokens: cacheWrite,
              output_tokens: output,
              reasoning_output_tokens: reasoning,
            },
          },
          rate_limits: own.rateLimits ?? null,
        }),
      ),
      event(
        own.failure
          ? {
              type: "task_complete",
              last_agent_message: null,
              error: {
                message: own.failure.message,
                codex_error_info: own.failure.codex_error_info,
              },
            }
          : { type: "task_complete", last_agent_message: "All done." },
      ),
    ];
    writeFileSync(
      join(dir, `rollout-${day.join("-")}T${time}-${id}.jsonl`),
      records.map((record) => `${JSON.stringify(record)}\n`).join(""),
    );
  };

  const id = crypto.randomUUID();
  const decoy = [[9_000_001, 8_000_001, 7_000_001, 6_000_001, 5_000_001]];
  // Same directory and moment, filed on either side of the run's own log.
  log("00-00-00", crypto.randomUUID(), "decoy-model", decoy);
  log("23-59-59", crypto.randomUUID(), "decoy-model", decoy);
  if (!broken) {
    // A running total: the last one covers the run.
    log(
      "12-00-00",
      id,
      "gpt-e2e-codex",
      [
        [2_000, 500, 100, 30, 10],
        [48_210, 40_960, 300, 1_337, 512],
      ],
      script,
    );
  }
  process.stderr.write(`OpenAI Codex v0.178.0\n--------\nsession id: ${id}\n--------\n`);
}

/** `session_v2` and `session_message` of `opencode.db`; 2.x works in `$PWD`. */
function recordOpencode(): void {
  const dir = join(storeRoot(XDG_DATA_HOME, "XDG_DATA_HOME"), "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.run(
    "CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
  );
  const session = (
    directory: string,
    createdAt: number,
    messages: string[],
    parent: string | null = null,
  ): string => {
    const id = `ses_${crypto.randomUUID()}`;
    db.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run(id, parent, directory, createdAt);
    messages.forEach((data, seq) =>
      db
        .query("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, ?)")
        .run(`${id}-${seq}`, id, seq, createdAt, data),
    );
    return id;
  };
  const reply = (id: string, [input, output, reasoning, read, write]: number[]): string =>
    JSON.stringify({
      model: { providerID: "e2e-provider", id },
      tokens: { input, output, reasoning, cache: { read, write } },
    });

  const cwd = storeRoot(process.env.PWD, "PWD");
  const now = Date.now();
  const decoy = reply("decoy-model", [9_000_001, 8_000_001, 7_000_001, 6_000_001, 5_000_001]);
  session(cwd, now - HOUR_MS, [decoy]);
  session(ELSEWHERE, now, [decoy]);
  // Later than the other directory's session, so time alone would pick that one.
  const own = session(
    cwd,
    now + 1,
    broken
      ? ['{"model":{"providerID":"e2e-prov']
      : [
          reply("glm-e2e", [242, 16, 17, 1_792, 10_752]),
          reply("glm-e2e", [36, 52, 134, 12_544, 256]),
        ],
  );
  session(cwd, now + 2, [decoy], own);
  db.close();
}

/** `sessions/<encoded directory>/<UUIDv7>/usage.json`; the id holds the creation time. */
function recordGrok(): void {
  const sessions = join(storeRoot(GROK_HOME, "GROK_HOME"), "sessions");
  const session = (directory: string, createdAt: number, usage: string): void => {
    const hex = createdAt.toString(16).padStart(12, "0");
    const id = `${hex.slice(0, 8)}-${hex.slice(8)}-7${crypto.randomUUID().slice(15)}`;
    const dir = join(sessions, encodeURIComponent(directory), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "usage.json"), usage);
  };
  const usage = (
    model: string,
    [input, cached, cacheWrite, output, reasoning]: [number, number, number, number, number],
  ): string =>
    JSON.stringify({
      session: {
        inputTokens: input,
        outputTokens: output,
        cachedReadTokens: cached,
        cacheCreationTokens: cacheWrite,
        reasoningTokens: reasoning,
        totalTokens: input + output,
        primaryModelId: model,
      },
      turns: [],
    });

  const cwd = args.includes("--cwd") ? args[args.indexOf("--cwd") + 1]! : process.cwd();
  const now = Date.now();
  const decoy = usage("decoy-model", [9_000_001, 8_000_001, 7_000_001, 6_000_001, 5_000_001]);
  session(cwd, now - HOUR_MS, decoy);
  session(ELSEWHERE, now, decoy);
  const own = usage("grok-e2e-build", [22_616, 7_040, 64, 340, 33]);
  session(cwd, now + 1, broken ? own.slice(0, 40) : own);
}

const recorders: Record<string, () => void> = {
  codex: recordCodex,
  opencode: recordOpencode,
  grok: recordGrok,
};
const record = recorders[harness];
if (!record) throw new Error(`No session record for ${harness}`);
record();

if (script.failure) {
  process.stderr.write(`${script.failure.printed}\n`);
  process.exit(1);
}

const agent = Bun.spawn([process.execPath, join(import.meta.dir, "agent.ts"), ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await agent.exited);
