/**
 * Plans that report back to a T3 Code thread: the plan fixture plus a fake
 * `t3` CLI, both under the fixture's temporary root. The thread variables are
 * handed only to the CLI call that proposes or enqueues, the way T3 Code hands
 * them to an agent; the worker never sees them.
 */

import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "bun:test";
import { FakeT3Cli } from "../providers/fake-t3-cli";
import type { McpStdioClient } from "./mcp-client";
import { withPlanFixture } from "./plans";
import { singleJson } from "./worker-cli-state";
import type { WorkerFixture } from "./worker";

/** In the worker's environment: the reporter must strip it before it runs `t3`. */
export const ENV_DECOY = "t3-env-decoy-VALUE-0123456789";

/** Looks like a GitHub token, so the message builder's redaction must remove it. */
export const TITLE_DECOY = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;

/** The reporter's success log line. */
export const SEND_LOG = /\[thread-report\] reported plan .* to T3 Code thread/;

/** One row of the `plan_thread_reports` outbox. */
export interface PlanThreadRow {
  event_key: string;
  kind: string;
  status: string;
  attempts: number;
}

/** Read the outbox of one plan straight from the worker's database. */
export function planThreadRows(dbPath: string, planId: string): PlanThreadRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query(
        "SELECT event_key, kind, status, attempts FROM plan_thread_reports WHERE plan_id = ? ORDER BY id",
      )
      .all(planId) as PlanThreadRow[];
  } catch {
    // The table appears with the first plan that has a thread.
    return [];
  } finally {
    db.close();
  }
}

export interface PlanThreadContext {
  worker: WorkerFixture;
  client: McpStdioClient;
  t3: FakeT3Cli;
  t3Home: string;
  /** The `T3CODE_*` variables of an agent running inside `threadId`. */
  threadEnv(threadId: string): Record<string, string>;
  /** Failure context with the decoy removed. */
  diagnostics(): string;
  /** `devintern worker plans <args> --json`; returns the single JSON document. */
  plans<T = Record<string, unknown>>(
    args: string[],
    env?: Record<string, string>,
    exitCode?: number,
  ): Promise<T>;
  /** Write `plan` to a file and `plans propose` it (optionally from a thread). */
  proposeFile(plan: object, env?: Record<string, string>, extra?: string[]): Promise<string>;
}

/** Run `fn` with a prepared plan workspace, a fake `t3`, and a connected MCP client. */
export async function withPlanThreadFixture(
  fn: (context: PlanThreadContext) => Promise<void>,
): Promise<void> {
  await withPlanFixture({ env: { T3CODE_TOKEN: ENV_DECOY } }, async (worker, client) => {
    const t3 = new FakeT3Cli(join(worker.root, "fake-t3"));
    const t3Home = join(worker.root, "t3-home");
    const context: PlanThreadContext = {
      worker,
      client,
      t3,
      t3Home,
      threadEnv: (threadId) => ({
        T3CODE_THREAD_ID: threadId,
        T3CODE_CLI_PATH: t3.path,
        T3CODE_HOME: t3Home,
      }),
      diagnostics: () =>
        `${worker.tail()}\nt3 calls: ${JSON.stringify(t3.invocations())}`.replaceAll(
          ENV_DECOY,
          "<decoy>",
        ),
      plans: async (args, env, exitCode = 0) => {
        const result = await worker.runCli(["worker", "plans", ...args, "--json"], { env });
        expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(exitCode);
        return singleJson(result);
      },
      proposeFile: async (plan, env, extra = []) => {
        const file = join(
          worker.root,
          `plan-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
        );
        writeFileSync(file, JSON.stringify(plan));
        const proposed = await context.plans<{ planId: string }>(
          ["propose", "--file", file, ...extra],
          env,
        );
        return proposed.planId;
      },
    };
    try {
      await fn(context);
    } finally {
      t3.dispose();
    }
  });
}
