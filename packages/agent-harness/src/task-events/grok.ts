/**
 * Model and token counts of a Grok Build task run, read from the usage file
 * that `grok -p` writes for itself. The CLI keeps running in plain-text mode:
 * its JSON output is not used, for the same reason as Codex's (see `codex.ts`).
 *
 * A run's files live under
 * `$GROK_HOME/sessions/<working directory, URL-encoded>/<session id>/`
 * (`~/.grok` by default). A session id is a UUIDv7, so its first 48 bits are
 * the time the session was created, in milliseconds. Plain mode prints no
 * session id, so a run is taken to be the first session created at or after
 * its start in the directory it was told to work in.
 *
 * `usage.json` is written when the turn ends. A run that was stopped before
 * that has no file, so none of its counts are known. The input count includes
 * the cached input: `totalTokens` is `inputTokens + outputTokens`. Shapes
 * captured from grok 1.0.116.
 */

import type { Dirent } from "fs";
import { readdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { asNumber, asObject, asString } from "../json-fields.js";
import type {
  AgentRunUsage,
  SessionLogObserver,
  SessionLogResult,
  TaskEventContext,
  TaskEventSupport,
} from "../limit-types.js";
import type { AgentStreamUsage } from "../types.js";
import { workingDirectories } from "./working-directories.js";

/** A session id: a UUID whose version is 7. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** When a session was created, in epoch ms; undefined when `id` is not a session id. */
function createdAtOf(id: string): number | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  // The first 48 bits of a UUIDv7: the first two groups without the dash.
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** Whether a sessions directory entry is the record of runs in `directory`. */
function holds(directory: string, entry: string): boolean {
  if (directory === entry) return true;
  try {
    return decodeURIComponent(entry) === directory;
  } catch {
    return false;
  }
}

/** Entries of a folder; empty when it does not exist or cannot be read. */
function list(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * The session folders of `directories`, in which a CLI files one folder per
 * run. Empty when the CLI has stored nothing yet.
 */
function sessionFolders(sessions: string, directories: readonly string[]): string[] {
  return list(sessions)
    .filter((entry) => entry.isDirectory() && directories.some((dir) => holds(dir, entry.name)))
    .map((entry) => join(sessions, entry.name));
}

/**
 * The folder of the first session created at or after `sinceMs` in one of
 * `directories`, or undefined when there is none.
 */
function findSession(
  sessions: string,
  directories: readonly string[],
  sinceMs: number,
): string | undefined {
  let found: { path: string; createdAt: number } | undefined;
  for (const folder of sessionFolders(sessions, directories)) {
    for (const entry of list(folder)) {
      const createdAt = entry.isDirectory() ? createdAtOf(entry.name) : undefined;
      if (createdAt === undefined || createdAt < sinceMs) continue;
      if (!found || createdAt < found.createdAt)
        found = { path: join(folder, entry.name), createdAt };
    }
  }
  return found?.path;
}

/**
 * The model and tokens a `usage.json` holds for a session. Counts it does not
 * list stay unknown; undefined when it lists none and no model.
 */
export function parseGrokUsage(value: unknown): AgentRunUsage | undefined {
  const session = asObject(asObject(value)?.session);
  if (!session) return undefined;
  const counts: AgentStreamUsage = {
    inputTokens: asNumber(session.inputTokens),
    outputTokens: asNumber(session.outputTokens),
    cachedInputTokens: asNumber(session.cachedReadTokens),
    cacheWriteTokens: asNumber(session.cacheCreationTokens),
    reasoningTokens: asNumber(session.reasoningTokens),
  };
  const tokens = Object.fromEntries(
    Object.entries(counts).filter(([, count]) => count !== undefined),
  );
  const model = asString(session.primaryModelId);
  if (!model && Object.keys(tokens).length === 0) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
  };
}

class GrokSessionLogObserver implements SessionLogObserver {
  private readonly sessions: string;
  private readonly directories: string[];
  private readonly startedAtMs: number;

  constructor(context: TaskEventContext) {
    this.startedAtMs = context.now();
    const home = context.env.GROK_HOME?.trim();
    this.sessions = join(
      home ? resolve(context.cwd, home) : join(context.env.HOME || homedir(), ".grok"),
      "sessions",
    );
    this.directories = workingDirectories(context, "--cwd");
  }

  stderr(): void {
    // Plain mode prints no session id: the session is found by its creation time.
  }

  read(): SessionLogResult | undefined {
    const session = findSession(this.sessions, this.directories, this.startedAtMs);
    if (!session) return undefined;
    try {
      const usage = parseGrokUsage(JSON.parse(readFileSync(join(session, "usage.json"), "utf8")));
      return usage ? { events: [], usage } : undefined;
    } catch {
      // No usage file yet, or an unreadable one: nothing is known.
      return undefined;
    }
  }
}

export const grokTaskEvents: TaskEventSupport = {
  source: "session-log",
  createObserver: (context) => new GrokSessionLogObserver(context),
};
