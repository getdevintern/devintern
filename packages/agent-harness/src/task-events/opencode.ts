/**
 * Model and token counts of an OpenCode task run, read from the session store
 * that `opencode run` keeps for itself. The CLI keeps running in plain-text
 * mode: its JSON output is not used, for the same reason as Codex's (see
 * `codex.ts`).
 *
 * The store is one SQLite database, `opencode.db` in `$XDG_DATA_HOME/opencode`
 * (`~/.local/share/opencode` by default; `OPENCODE_DB` names another file).
 * OpenCode 2.x writes the tables `session_v2` and `session_message`; 1.x wrote
 * `session` and `message`. Both hold a session's working directory and creation
 * time, and each assistant message's model and token counts.
 *
 * Plain mode prints no session id and the ids do not follow time, so a run is
 * taken to be the first session created at or after its start in its working
 * directory. Only a session's own assistant messages are counted, as Claude
 * Code and Codex count theirs: sessions of subagents are separate rows with a
 * parent, and the session's own totals also include the CLI's side requests.
 * The store is updated while the run goes on, so a run that was stopped keeps
 * what it had reported. Shapes captured from opencode 2.1.2, with 1.x rows read
 * from a store that version had written.
 */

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
import { openReadonlySqlite } from "./sqlite-readonly.js";
import type { SqliteReader } from "./sqlite-readonly.js";
import { workingDirectories } from "./working-directories.js";

/** Path of the database a run writes; undefined when OpenCode keeps it in memory. */
export function opencodeDatabase(
  context: Pick<TaskEventContext, "cwd" | "env">,
): string | undefined {
  const file = context.env.OPENCODE_DB?.trim() || "opencode.db";
  if (file === ":memory:") return undefined;
  const data = context.env.XDG_DATA_HOME?.trim();
  const root = data
    ? resolve(context.cwd, data)
    : join(context.env.HOME || homedir(), ".local", "share");
  return resolve(root, "opencode", file);
}

/** A row of a message table. 1.x has no `type` column and keeps the role in `data`. */
interface MessageRow {
  type?: string | null;
  data: string;
}

/** Whether the store has the tables OpenCode 2.x writes. */
function isCurrent(db: SqliteReader): boolean {
  const tables = db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'",
  );
  return tables.length > 0;
}

/**
 * The messages of the first session a run started at or after `sinceMs` in one
 * of `directories`, in one statement: the session and its messages are read
 * from the same snapshot, even while the CLI is still writing to the store.
 */
function messagesOf(
  db: SqliteReader,
  directories: readonly string[],
  sinceMs: number,
): MessageRow[] {
  const current = isCurrent(db);
  const sessions = current ? "session_v2" : "session";
  const messages = current ? "session_message" : "message";
  const marks = directories.map(() => "?").join(", ");
  // 1.x has no `type` column and keeps the role in `data`; it also has no `seq`.
  const columns = current ? "m.type, m.data" : "NULL AS type, m.data";
  const order = current ? "m.seq, m.time_created" : "m.time_created";
  return db.query<MessageRow>(
    `WITH run AS (
       SELECT id FROM ${sessions}
       WHERE directory IN (${marks}) AND parent_id IS NULL AND time_created >= ?
       ORDER BY time_created LIMIT 1
     )
     SELECT ${columns}
     FROM ${messages} m JOIN run ON run.id = m.session_id
     ORDER BY ${order}`,
    ...directories,
    sinceMs,
  );
}

/**
 * `provider/model`, as DevIntern names a model. 2.x messages nest the model as
 * `{ id, providerID }`; 1.x messages have `modelID` and `providerID` at the top.
 */
function modelOf(data: Record<string, unknown>): string | undefined {
  const model = asObject(data.model);
  const id = asString(model?.id) ?? asString(data.modelID);
  const provider = asString(model?.providerID) ?? asString(data.providerID);
  return id ? [provider, id].filter(Boolean).join("/") : undefined;
}

function add(
  tokens: AgentStreamUsage,
  field: keyof AgentStreamUsage,
  count: number | undefined,
): void {
  if (count !== undefined) tokens[field] = (tokens[field] ?? 0) + count;
}

/** Model and tokens of a session's assistant messages; undefined when they say nothing. */
function usageOf(rows: readonly MessageRow[]): AgentRunUsage | undefined {
  const tokens: AgentStreamUsage = {};
  let model: string | undefined;
  for (const row of rows) {
    let data: Record<string, unknown> | undefined;
    try {
      data = asObject(JSON.parse(row.data));
    } catch {
      continue;
    }
    if (!data || (row.type ?? asString(data.role)) !== "assistant") continue;
    const counts = asObject(data.tokens) ?? {};
    const cache = asObject(counts.cache) ?? {};
    add(tokens, "inputTokens", asNumber(counts.input));
    add(tokens, "outputTokens", asNumber(counts.output));
    add(tokens, "reasoningTokens", asNumber(counts.reasoning));
    add(tokens, "cachedInputTokens", asNumber(cache.read));
    add(tokens, "cacheWriteTokens", asNumber(cache.write));
    model = modelOf(data) ?? model;
  }
  if (!model && Object.keys(tokens).length === 0) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
  };
}

/**
 * What the store holds for a run that started at `sinceMs` in one of
 * `directories`. Undefined when the store cannot be read or has no such run.
 */
export function readOpencodeRunUsage(
  database: string,
  directories: readonly string[],
  sinceMs: number,
): AgentRunUsage | undefined {
  if (directories.length === 0) return undefined;
  const db = openReadonlySqlite(database);
  if (!db) return undefined;
  try {
    return usageOf(messagesOf(db, directories, sinceMs));
  } catch {
    // A table or column this version does not have: nothing is known.
    return undefined;
  } finally {
    db.close();
  }
}

class OpencodeSessionLogObserver implements SessionLogObserver {
  private readonly database: string | undefined;
  private readonly directories: string[];
  private readonly startedAtMs: number;

  constructor(context: TaskEventContext) {
    this.startedAtMs = context.now();
    this.database = opencodeDatabase(context);
    this.directories = workingDirectories(context, "--dir");
  }

  stderr(): void {
    // Plain mode prints no session id: the session is found by its creation time.
  }

  read(): SessionLogResult | undefined {
    if (!this.database) return undefined;
    const usage = readOpencodeRunUsage(this.database, this.directories, this.startedAtMs);
    return usage ? { events: [], usage } : undefined;
  }
}

export const opencodeTaskEvents: TaskEventSupport = {
  source: "session-log",
  createObserver: (context) => new OpencodeSessionLogObserver(context),
};
