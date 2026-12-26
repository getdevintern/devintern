/**
 * Hold a worker's fake agent until the test has observed the running task.
 *
 * Unlike a fixed `E2E_AGENT_DELAY_MS`, a gate cannot end the task while a busy
 * machine is still starting the CLI processes that look at it.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerFixture } from "./worker";

/** An agent held through `E2E_AGENT_GATE`. */
export interface AgentGate {
  /** Let the held agent, and every later one, finish. Safe to call twice. */
  release(): void;
}

/** Hold every agent the worker starts from now on. Call before `worker.start()`. */
export function holdAgents(worker: WorkerFixture): AgentGate {
  const gate = join(worker.root, "agent-gate");
  worker.env.E2E_AGENT_GATE = gate;
  return { release: () => writeFileSync(gate, "") };
}
