/**
 * The `advisor_opportunities` table, apart from the findings so that no reader
 * of those meets one. Readers treat a missing table as "nothing stored yet".
 */

import type { Database } from "bun:sqlite";
import { z } from "zod";

import { OPPORTUNITY_STATUSES } from "./types";
import type { AdvisorOpportunity } from "./types";

const OpportunitySchema = z.object({
  key: z.string(),
  status: z.enum(OPPORTUNITY_STATUSES),
  repo: z.string(),
  title: z.string(),
  detail: z.string(),
  action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("add_pack"), packId: z.string() }),
    z.object({ kind: z.literal("open_docs") }),
    z.object({
      kind: z.literal("config_change"),
      section: z.string(),
      lines: z.array(z.string()),
      repos: z.array(z.string()),
    }),
  ]),
  requires: z.array(z.string()).optional(),
  docsPath: z.string().optional(),
  firstSeenAt: z.number(),
  lastSeenAt: z.number(),
  dismissedReason: z.string().optional(),
});

export function initOpportunitySchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS advisor_opportunities (
      key TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      opportunity TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
}

/** Every stored opportunity; an unreadable row is skipped. */
export function readStoredOpportunities(db: Database): AdvisorOpportunity[] {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'advisor_opportunities'")
    .get();
  if (!table) return [];
  const rows = db.query("SELECT opportunity FROM advisor_opportunities ORDER BY key").all() as {
    opportunity: unknown;
  }[];
  return rows.flatMap((row) => {
    try {
      const parsed = OpportunitySchema.safeParse(JSON.parse(String(row.opportunity)));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

/** Insert or replace opportunities. Call inside the transaction that read the prior state. */
export function writeOpportunities(
  db: Database,
  opportunities: readonly AdvisorOpportunity[],
  now: number,
): void {
  const upsert = db.query(
    `INSERT INTO advisor_opportunities (key, status, opportunity, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET status = excluded.status, opportunity = excluded.opportunity,
       updated_at = excluded.updated_at`,
  );
  for (const opportunity of opportunities) {
    upsert.run(opportunity.key, opportunity.status, JSON.stringify(opportunity), now);
  }
}
