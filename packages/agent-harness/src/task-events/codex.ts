/**
 * Typed events of a Codex task run, read from the session log ("rollout") that
 * `codex exec` writes to `$CODEX_HOME/sessions/**\/rollout-*-<session id>.jsonl`.
 *
 * `codex exec --json` is not used for tasks: its events leave out most of what
 * plain mode prints (the header fields, patch diffs, the token footer of a
 * failed turn), so logs and transcripts could not stay the same. Codex keeps
 * running in plain-text mode, and the session id from its startup header
 * locates the log. The turn result (`task_complete`, with `error` and
 * `codex_error_info` when it failed) and the account's rate-limit windows
 * (`token_count`) are read from there once the process has exited, and so are
 * the model (`turn_context`) and token counts. Shapes captured from Codex 0.178.
 */

import { readdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { asNumber, asObject, asString } from "../json-fields.js";
import type {
  AgentLimitEvent,
  AgentQuotaSnapshot,
  AgentQuotaWindow,
  SessionLogObserver,
  SessionLogResult,
  TaskEventContext,
  TaskEventSupport,
} from "../limit-types.js";
import { CLOCK_SLACK_MS, parseSessionLogLine, readCodexRunUsage } from "./codex-usage.js";

/** The id in the startup header, which Codex prints before it echoes the prompt. */
const SESSION_ID_LINE =
  /^session id:[ \t]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[ \t]*\r?$/im;

/** How much stderr is searched for the header. Warnings can precede it. */
const HEADER_SEARCH_CHARS = 256 * 1024;

function codexHome(context: TaskEventContext): string {
  const home = context.env.CODEX_HOME?.trim();
  return home ? resolve(context.cwd, home) : join(context.env.HOME || homedir(), ".codex");
}

function entries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? 1 : -1));
  } catch {
    return [];
  }
}

/**
 * Path of a session's log. Logs are filed by the date the session started, so
 * the newest directories are searched first; a resumed session can be older.
 */
function findSessionLog(dir: string, suffix: string, depth = 3): string | undefined {
  const listed = entries(dir);
  const file = listed.find((entry) => entry.isFile() && entry.name.endsWith(suffix));
  if (file) return join(dir, file.name);
  if (depth === 0) return undefined;
  for (const entry of listed) {
    const found = entry.isDirectory()
      ? findSessionLog(join(dir, entry.name), suffix, depth - 1)
      : undefined;
    if (found) return found;
  }
  return undefined;
}

function windowName(slot: string, minutes: number | undefined): string {
  if (minutes === 300) return "five_hour";
  if (minutes === 10_080) return "seven_day";
  return slot;
}

function quotaWindows(rateLimits: Record<string, unknown>): Record<string, AgentQuotaWindow> {
  const windows: Record<string, AgentQuotaWindow> = {};
  for (const slot of ["primary", "secondary"]) {
    const window = asObject(rateLimits[slot]);
    if (!window) continue;
    const percent = asNumber(window.used_percent);
    const resetsAt = asNumber(window.resets_at);
    windows[windowName(slot, asNumber(window.window_minutes))] = {
      ...(percent === undefined ? {} : { utilization: percent / 100 }),
      ...(resetsAt === undefined || resetsAt <= 0 ? {} : { resetsAtMs: resetsAt * 1000 }),
    };
  }
  return windows;
}

/** `codex_error_info` is a string, or an object keyed by the code (`{ "<code>": {...} }`). */
function errorInfo(value: unknown): { code?: string; apiStatus?: number } {
  if (typeof value === "string") return { code: value };
  const [code, details] = Object.entries(asObject(value) ?? {})[0] ?? [];
  const apiStatus = asNumber(asObject(details)?.http_status_code);
  return {
    ...(code ? { code } : {}),
    ...(apiStatus === undefined ? {} : { apiStatus }),
  };
}

/** The used-up window that opens last: the run cannot continue before it does. */
function exhaustedWindow(windows: Record<string, AgentQuotaWindow>): AgentLimitEvent | undefined {
  const used = Object.entries(windows)
    .filter(([, window]) => (window.utilization ?? 0) >= 1)
    .sort(([, a], [, b]) => (b.resetsAtMs ?? 0) - (a.resetsAtMs ?? 0))[0];
  if (!used) return undefined;
  const [window, { resetsAtMs }] = used;
  return {
    type: "rate-limit",
    status: "rejected",
    window,
    ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
  };
}

/**
 * Whether a used-up window explains the failure. A window stays at 100% while
 * credits carry turns on, and those turns can fail for any other reason.
 */
function isLimitFailure(failed: { code?: string; apiStatus?: number }): boolean {
  return (
    failed.code === "usage_limit_reached" ||
    failed.code === "usage_limit_exceeded" ||
    failed.apiStatus === 429
  );
}

function turnEnd(payload: Record<string, unknown>): AgentLimitEvent | "unknown" {
  if (asString(payload.type) === "turn_aborted") {
    return { type: "turn-failed", message: `turn aborted: ${asString(payload.reason) ?? ""}` };
  }
  const error = asObject(payload.error);
  if (error) {
    return {
      type: "turn-failed",
      message: asString(error.message) ?? "Codex turn failed",
      ...errorInfo(error.codex_error_info),
    };
  }
  // A completed turn has a last message. Without one and without an error, this
  // is a Codex that does not record failures here: leave the run to the text path.
  return asString(payload.last_agent_message) ? { type: "turn-succeeded" } : "unknown";
}

/**
 * Payloads of the log's `event_msg` records from `sinceMs` on, with their timestamps.
 *
 * @yields Payload and parsed timestamp of one record
 */
function* eventPayloads(
  text: string,
  sinceMs: number,
): Generator<{ payload: Record<string, unknown>; atMs: number | undefined }> {
  for (const line of text.split("\n")) {
    if (!line.includes('"event_msg"')) continue;
    const record = parseSessionLogLine(line);
    if (asString(record?.type) !== "event_msg") continue;
    const timestamp = asString(record?.timestamp) ?? "";
    const atMs = Date.parse(timestamp);
    if (!(atMs >= sinceMs - CLOCK_SLACK_MS)) continue;
    const payload = asObject(record?.payload);
    if (payload) yield { payload, atMs: Number.isFinite(atMs) ? atMs : undefined };
  }
}

/**
 * The turn result and quota a session log holds for a run that started at
 * `sinceMs`, or undefined when the log says nothing usable about that run.
 * Older lines belong to earlier runs of a resumed session.
 */
export function readCodexSessionLog(text: string, sinceMs: number): SessionLogResult | undefined {
  let started = false;
  let end: AgentLimitEvent | "unknown" | undefined;
  let windows: Record<string, AgentQuotaWindow> = {};
  let observedAtMs: number | undefined;
  for (const { payload, atMs } of eventPayloads(text, sinceMs)) {
    switch (asString(payload.type)) {
      case "task_started":
        started = true;
        end = undefined;
        break;
      case "task_complete":
      case "turn_aborted":
        end = turnEnd(payload);
        break;
      case "token_count": {
        const next = quotaWindows(asObject(payload.rate_limits) ?? {});
        if (Object.keys(next).length > 0) {
          windows = { ...windows, ...next };
          if (atMs !== undefined) observedAtMs = atMs;
        }
        break;
      }
    }
  }
  // No events for a turn that never ended (crash, another version, incomplete
  // log): there is no result to classify from, so the run goes to the text path.
  if (end === "unknown" || (!started && !end)) return undefined;
  const events: AgentLimitEvent[] = [];
  if (end?.type === "turn-failed" && isLimitFailure(end)) {
    const rejected = exhaustedWindow(windows);
    if (rejected) events.push(rejected);
  }
  if (end) events.push(end);
  const quota: AgentQuotaSnapshot | undefined =
    Object.keys(windows).length > 0
      ? {
          ...(observedAtMs === undefined ? {} : { observedAtMs }),
          windows,
        }
      : undefined;
  return { events, ...(quota ? { quota } : {}) };
}

class CodexSessionLogObserver implements SessionLogObserver {
  private header = "";
  private sessionId: string | undefined;
  private readonly startedAtMs: number;

  constructor(private readonly context: TaskEventContext) {
    this.startedAtMs = context.now();
  }

  stderr(text: string): void {
    if (this.sessionId || this.header.length >= HEADER_SEARCH_CHARS) return;
    this.header += text;
    // Only whole lines: a chunk can end inside the id.
    this.sessionId = SESSION_ID_LINE.exec(
      this.header.slice(0, this.header.lastIndexOf("\n") + 1),
    )?.[1];
  }

  /** `codex exec --json` prints no startup header; `thread.started` has the id. */
  session(id: string): void {
    this.sessionId = id;
  }

  read(): SessionLogResult | undefined {
    if (!this.sessionId) return undefined;
    const path = findSessionLog(
      join(codexHome(this.context), "sessions"),
      `-${this.sessionId}.jsonl`,
    );
    if (!path) return undefined;
    try {
      const text = readFileSync(path, "utf8");
      const result = readCodexSessionLog(text, this.startedAtMs);
      const usage = readCodexRunUsage(text, this.startedAtMs);
      return usage ? { events: [], ...result, usage } : result;
    } catch {
      return undefined;
    }
  }
}

export const codexTaskEvents: TaskEventSupport = {
  source: "session-log",
  createObserver: (context) => new CodexSessionLogObserver(context),
};
