/**
 * Orchestrator plan fixtures: a prepared worker workspace with a connected
 * `devintern mcp` client, plus typed readers over the plan MCP tools. Plan
 * state is only ever read through the product's own surfaces.
 */

import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { throwCleanupFailures } from "./cleanup";
import type { CleanupFailure } from "./cleanup";
import { McpStdioClient, nonJsonRpcLines, toolJson } from "./mcp-client";
import type { McpToolResult } from "./mcp-client";
import { WorkerFixture } from "./worker";
import type { WorkerFixtureOptions } from "./worker";

/** Task runs without `--create-pr`: a success has nothing to deliver or merge. */
const NO_PR_TASK_ARGS = "--skip-clarity-check --skip-comments";

/** Keeps every plan on the supervisor's deterministic path. */
export const NO_CONFORMANCE_TOML = "[orchestrator]\nconformance_review = false";

/** A brief that is long enough, with the sections `propose_plan` asks for. */
export function planBrief(step: string): string {
  return [
    `Change the greeting in the fixture project to Hello, world! (${step}).`,
    "Keep the diff small, follow the existing style, and leave unrelated files alone.",
    "Do not add dependencies, rename exports, or reformat code outside the change.",
    "",
    "## Acceptance",
    "- The greeting reads Hello, world!",
    "",
    "## Verification",
    "- Run the fixture's tests with `bun test` and make sure they pass.",
    "",
  ].join("\n");
}

/** `propose_plan` input of two tasks on one repo, `b` depending on `a`. */
export function chainPlan(repo: string, title: string, contract: string) {
  return {
    title,
    goal: `Greet the whole world (${title}).`,
    contract,
    tasks: [
      { localId: "a", title: `${title} first step`, brief: planBrief("first"), repo },
      {
        localId: "b",
        title: `${title} second step`,
        brief: planBrief("second"),
        repo,
        dependsOn: ["a"],
      },
    ],
  };
}

export interface EnqueuedPlan {
  planId: string;
  status: string;
  alreadyEnqueued: boolean;
  tasks: Array<{ localId: string; taskKey: string; dependsOn: string[] }>;
}

export interface PlanQuestionDoc {
  id: number;
  question: string;
  options: string[];
  recommendation?: { option: string; reason?: string };
  status: string;
  askedBy: string;
  taskKey?: string;
}

/** The parts of a `get_plan` document the tests read. */
export interface PlanDoc {
  id: string;
  status: string;
  progress: { total: number; done: number; settled: number };
  supervisor: { state: string; turns: number };
  questions: PlanQuestionDoc[];
  tasks: Array<{
    localId: string;
    status: string;
    blockedBy?: string[];
    dependencyState?: string;
    waitingReason?: string;
    /** The stored conformance verdict, when a review gave one. */
    conformance?: unknown;
    result?: { prUrl?: string; prState?: string };
  }>;
  events: Array<{ kind: string; detail?: Record<string, unknown> }>;
  report?: { markdown: string; outcome: string; createdAt: number };
}

export interface PlanWaitDoc {
  reason: string;
  timedOut: boolean;
  status: string;
  report?: string;
}

/** Propose a plan and return its id and warnings. */
export async function proposePlan(
  client: McpStdioClient,
  input: Record<string, unknown>,
): Promise<{ planId: string; status: string; warnings: string[] }> {
  return toolJson(await client.callTool("propose_plan", input));
}

export async function enqueuePlan(client: McpStdioClient, planId: string): Promise<EnqueuedPlan> {
  return toolJson<EnqueuedPlan>(await client.callTool("enqueue_plan", { planId }));
}

/** `get_plan`: the whole plan with review text shortened. */
export async function getPlan(client: McpStdioClient, planId: string): Promise<PlanDoc> {
  return toolJson<PlanDoc>(await client.callTool("get_plan", { planId }));
}

/** `get_plan` for one task: that task and its events, in full. */
export async function getPlanTask(
  client: McpStdioClient,
  planId: string,
  task: string,
): Promise<Pick<PlanDoc, "id" | "status" | "tasks" | "events">> {
  return toolJson(await client.callTool("get_plan", { planId, task }));
}

/** `wait_for_plan`, with a request deadline that outlasts the tool's own timeout. */
export async function waitForPlan(
  client: McpStdioClient,
  args: { planId: string; timeoutSeconds: number; afterQuestionId?: number },
): Promise<PlanWaitDoc> {
  const result = await client.request<McpToolResult>(
    "tools/call",
    { name: "wait_for_plan", arguments: args },
    (args.timeoutSeconds + 30) * 1_000,
  );
  return toolJson<PlanWaitDoc>(result);
}

/** What {@link withPlanClient} prepares, disposes and reports on. */
export interface PlanHost {
  worker: WorkerFixture;
  prepare: () => Promise<void>;
  dispose: () => Promise<void>;
  /** Applied to the failure diagnostics, for fixtures that hold tokens. */
  redact?: (text: string) => string;
}

/**
 * Run `fn` with a prepared workspace and a connected MCP server. The worker is
 * not started. Both are disposed afterwards, and anything left behind is
 * reported.
 */
export async function withPlanClient(
  { worker, prepare, dispose, redact = (text) => text }: PlanHost,
  fn: (client: McpStdioClient) => Promise<void>,
): Promise<void> {
  let client: McpStdioClient | undefined;
  try {
    await prepare();
    client = new McpStdioClient(worker.workspaceDir, worker.env);
    await client.initialize();
    await fn(client);
    expect(nonJsonRpcLines(client.stdoutLines)).toEqual([]);
  } catch (error) {
    console.error(
      redact(`worker log:\n${worker.tail()}\ndevintern mcp stderr:\n${client?.stderr}`),
    );
    throw error;
  } finally {
    const failures: CleanupFailure[] = [];
    await client?.close().catch((error: unknown) => failures.push({ resource: "mcp", error }));
    await dispose().catch((error: unknown) => failures.push({ resource: "worker", error }));
    if (existsSync(worker.root)) {
      failures.push({ resource: worker.root, error: new Error("temp directory not removed") });
    }
    throwCleanupFailures("plan fixture cleanup failed", failures);
  }
}

/** {@link withPlanClient} on a local bare remote, with no PRs and no conformance reviews. */
export async function withPlanFixture(
  options: WorkerFixtureOptions,
  fn: (worker: WorkerFixture, client: McpStdioClient) => Promise<void>,
): Promise<void> {
  const extra = [NO_CONFORMANCE_TOML, options.workspaceTomlExtra].filter(Boolean).join("\n\n");
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-plan-",
    workerTaskArgs: NO_PR_TASK_ARGS,
    ...options,
    workspaceTomlExtra: extra,
  });
  await withPlanClient(
    { worker, prepare: () => worker.prepare(), dispose: () => worker.dispose() },
    (client) => fn(worker, client),
  );
}
