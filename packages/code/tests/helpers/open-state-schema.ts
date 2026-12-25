/**
 * Child process of `concurrent-schema-init.test.ts`: opens the same databases as
 * its peers, each at the same moment, and reports every failure.
 *
 * argv: target, number of peers, own id, one round directory per database.
 */
import { Database } from "bun:sqlite";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ArtifactStore } from "../../src/lib/artifacts/store";
import { AutomationStateStore } from "../../src/lib/automation/state";
import { DeliveryStateStore } from "../../src/lib/notifications/delivery/state";
import { AgentSessionStore } from "../../src/lib/state/agent-sessions";
import { RunRetryAuditStore, ScheduledRetryStore } from "../../src/lib/state/run-retry";
import { initRunsSchema } from "../../src/lib/state/run-schema";
import { RunStore } from "../../src/lib/state/run-store";
import { WebhookQueue } from "../../src/lib/state/webhook-queue";
import { WorkerState } from "../../src/lib/state/worker-state";
import { RoutingSkipStore } from "../../src/lib/workspace/state";

const PEER_TIMEOUT_MS = 20_000;

/** What a child can open, by name. */
const TARGETS: Record<string, (dbPath: string) => void> = {
  // Only the schema: on a brand-new file, switching to WAL has a race of its own.
  "runs-schema": (dbPath) => {
    const db = new Database(dbPath);
    db.run("PRAGMA busy_timeout = 5000");
    initRunsSchema(db);
    db.close();
  },
  runs: (dbPath) => void new RunStore(dbPath),
  "worker-state": (dbPath) => void new WorkerState(dbPath),
  "webhook-queue": (dbPath) => void new WebhookQueue({ dbPath }),
  automations: (dbPath) => void new AutomationStateStore(dbPath),
  "agent-sessions": (dbPath) => void new AgentSessionStore(dbPath),
  "retry-audit": (dbPath) =>
    new RunRetryAuditStore(dbPath).record({ runId: 1, actor: "test", action: "triggered" }),
  "scheduled-retries": (dbPath) =>
    void new ScheduledRetryStore(dbPath).schedule({ taskKey: "T-1", actor: "test" }),
  "routing-skips": (dbPath) => void new RoutingSkipStore(dbPath),
  notifications: (dbPath) => {
    const db = new Database(dbPath);
    db.run("PRAGMA busy_timeout = 5000");
    new DeliveryStateStore(db);
  },
  artifacts: (dbPath) => void new ArtifactStore(dbPath),
};

/** Announce this process and return once every peer has done the same. */
function waitForPeers(roundDir: string, id: string, peers: number): void {
  const readyDir = join(roundDir, "ready");
  writeFileSync(join(readyDir, id), "");
  const deadline = Date.now() + PEER_TIMEOUT_MS;
  while (readdirSync(readyDir).length < peers) {
    if (Date.now() > deadline) throw new Error("peers did not start in time");
  }
}

if (import.meta.main) {
  const [target = "", peers, id = "", ...roundDirs] = process.argv.slice(2);
  const open = TARGETS[target];
  if (!open) throw new Error(`unknown target ${target}`);
  for (const roundDir of roundDirs) {
    waitForPeers(roundDir, id, Number(peers));
    try {
      open(join(roundDir, "queue.db"));
    } catch (error) {
      // Keep going, so peers are not left waiting in the next round.
      console.error((error as Error).message);
      process.exitCode = 1;
    }
  }
}
