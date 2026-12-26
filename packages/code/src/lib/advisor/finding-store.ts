/**
 * The `advisor_findings` table: the last evaluation's findings and what a
 * person decided about them. Readers work on a read-only connection and treat a
 * missing table as "nothing stored yet"; only writers create it.
 */

import type { Database } from "bun:sqlite";
import { z } from "zod";

import type { StoredFinding } from "./finding-state";
import { ADVISOR_STATUSES } from "./types";

const FindingSchema = z.object({
  key: z.string(),
  check: z.string(),
  severity: z.enum(["info", "warning"]),
  status: z.enum(ADVISOR_STATUSES),
  title: z.string(),
  detail: z.string(),
  metric: z.object({
    name: z.string(),
    value: z.number(),
    count: z.number().optional(),
    total: z.number().optional(),
    max: z.number().optional(),
    lowerIsBetter: z.boolean(),
  }),
  evidence: z.array(
    z.union([z.object({ runId: z.number() }), z.object({ automationId: z.string() })]),
  ),
  docsPath: z.string().optional(),
  firstSeenAt: z.number(),
  openedAt: z.number().optional(),
  lastSeenAt: z.number(),
  dismissedReason: z.string().optional(),
  dismissedValue: z.number().optional(),
  fixedAt: z.number().optional(),
  laterRuns: z.number().optional(),
});

export function initAdvisorSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS advisor_findings (
      key TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      finding TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
}

/** Rows stored before `openedAt` existed: the first sighting is the best estimate. */
function withOpenedAt(finding: StoredFinding): StoredFinding {
  const closed = finding.status === "resolved" || finding.status === "fixed";
  if (closed || finding.openedAt !== undefined) return finding;
  return { ...finding, openedAt: finding.firstSeenAt };
}

/** Every stored finding; an unreadable row is skipped, so it is judged afresh. */
export function readStoredFindings(db: Database): StoredFinding[] {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'advisor_findings'")
    .get();
  if (!table) return [];
  const rows = db.query("SELECT finding FROM advisor_findings ORDER BY key").all() as {
    finding: unknown;
  }[];
  return rows.flatMap((row) => {
    try {
      const parsed = FindingSchema.safeParse(JSON.parse(String(row.finding)));
      return parsed.success ? [withOpenedAt(parsed.data)] : [];
    } catch {
      return [];
    }
  });
}

/** Insert or replace findings. Call inside the transaction that read the prior state. */
export function writeFindings(db: Database, findings: readonly StoredFinding[], now: number): void {
  const upsert = db.query(
    `INSERT INTO advisor_findings (key, status, finding, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET status = excluded.status, finding = excluded.finding,
       updated_at = excluded.updated_at`,
  );
  for (const finding of findings) {
    upsert.run(finding.key, finding.status, JSON.stringify(finding), now);
  }
}
