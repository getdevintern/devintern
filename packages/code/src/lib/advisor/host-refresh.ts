/** The network part of the worker's advisor pass: look up each repository at most once a day. */

import { Database } from "bun:sqlite";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import { loadWorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceConfigPath } from "../workspace/paths";
import { agentPullNumbers } from "./agent-pulls";
import { lookupHostActivity } from "./host-lookup";
import { hostRepository, repoHostEnv } from "./host-repository";
import { initHostSchema, lastAttempt, writeHostActivity } from "./host-store";
import type { OpportunityTarget } from "./opportunities";

const LOOKUP_INTERVAL_MS = 24 * 60 * 60_000;

/** Each use is one short connection: none stays open during a request. */
function withWriteDb<T>(dbPath: string, write: (db: Database) => T): T {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    initHostSchema(db);
    return write(db);
  } finally {
    db.close();
  }
}

/**
 * Look up the repositories that are due and store their numbers. One failing
 * repository does not keep the others from being looked up.
 *
 * @param signal - Ends the pass at once; nothing is written afterwards
 * @returns Whether anything was stored
 */
export async function refreshHostActivity(
  target: OpportunityTarget,
  signal: AbortSignal,
): Promise<boolean> {
  const { dbPath, workspaceDir } = target;
  const now = target.now ?? Date.now();
  const config = workerWorkspaceView(loadWorkspaceConfig(workspaceConfigPath(workspaceDir)));
  const due = withWriteDb(dbPath, (db) =>
    config.repos
      .map((repo) => ({ repo, last: lastAttempt(db, repo) ?? 0 }))
      // A time in the future is from before the clock was set back.
      .filter(({ last }) => now - last >= LOOKUP_INTERVAL_MS || last > now)
      // Oldest first, so a rate limit does not always leave out the same ones.
      .sort((a, b) => a.last - b.last),
  );
  const limitedHosts = new Set<string>();
  let stored = false;
  for (const { repo } of due) {
    if (signal.aborted) break;
    try {
      const env = repoHostEnv(config, repo, workspaceDir);
      const host = hostRepository(repo.remote, env)?.instanceUrl;
      if (!host || limitedHosts.has(host)) continue;
      const agentPulls = withWriteDb(dbPath, (db) => {
        writeHostActivity(db, repo, now);
        return agentPullNumbers(db, repo.remote, now);
      });
      const options = { signal, now, agentPulls };
      const { activity, rateLimited } = await lookupHostActivity(repo.remote, env, options);
      if (signal.aborted) break;
      if (rateLimited) limitedHosts.add(host);
      withWriteDb(dbPath, (db) => writeHostActivity(db, repo, now, activity));
      stored = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  [advisor] could not look up ${repo.name} on its code host: ${message}`);
    }
  }
  return stored;
}
