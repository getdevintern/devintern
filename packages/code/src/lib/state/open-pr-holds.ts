/**
 * What `max_open_prs` holds back right now, kept as one `worker_meta` value so
 * `worker queue`, `worker status`, and a separate dashboard process can show
 * it. Written only by the running worker (`worker/open-pr-limit.ts`).
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { z } from "zod";

import { configureSqliteConnection } from "./sqlite";

/** `worker_meta` key holding the {@link OpenPrHolds} JSON. */
export const OPEN_PR_HOLDS_KEY = "open-pr-limit:holds";

const heldTicketSchema = z.object({
  taskKey: z.string(),
  team: z.string().optional(),
  tracker: z.string().optional(),
  /** Acquirer that found the ticket (`poll:jira:platform`). */
  source: z.string(),
  repo: z.string(),
  /** Full sentence shown to people. */
  reason: z.string(),
  /** When the ticket was first held (epoch ms). */
  since: z.number(),
});

const holdsSchema = z.object({
  /** Held repositories, with the started runs that may still open a PR there. */
  repos: z.record(z.string(), z.object({ pending: z.number() })),
  tickets: z.array(heldTicketSchema),
});

/** A tracker ticket waiting for an open pull request to be merged or closed. */
export type HeldTicket = z.infer<typeof heldTicketSchema>;

/** Every repository and ticket held by `max_open_prs`. */
export type OpenPrHolds = z.infer<typeof holdsSchema>;

/** The recorded holds; none when the database is missing, older, or unreadable. */
export function readOpenPrHolds(dbPath: string): OpenPrHolds {
  const none: OpenPrHolds = { repos: {}, tickets: [] };
  if (!existsSync(dbPath)) return none;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const row = z
      .object({ value: z.string() })
      .nullable()
      .parse(db.query("SELECT value FROM worker_meta WHERE key = ?").get(OPEN_PR_HOLDS_KEY));
    return row ? holdsSchema.parse(JSON.parse(row.value)) : none;
  } catch {
    return none;
  } finally {
    db?.close();
  }
}
