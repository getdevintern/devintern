/**
 * Agent-usage part of the demo seed (see `seed.ts`): one agent call per seeded
 * pipeline stage, so the Stats view and the run page show agent time and
 * tokens. Some runs reported no tokens.
 */

import type { Database } from "bun:sqlite";

import type { AgentUsageStep, RunAgentUsage } from "../../../code/src/lib/state/run-agent-usage";
import type { RunStore } from "../../../code/src/lib/state/run-recorder";

interface StageRow {
  id: number;
  run_id: number;
  stage: string;
  created_at: number;
  origin: string;
  harness: string;
  run_started_at: number;
}

const STEPS: Record<string, AgentUsageStep> = {
  feasibility: "feasibility",
  implementation: "implement",
  verify: "verify",
  auto_review: "auto-review",
};

/** Every n-th run reported no tokens. */
const SILENT_RUN = 6;

function stepOf({ stage, origin }: StageRow): AgentUsageStep | undefined {
  if (stage === "change_request") return origin === "ci_fix" ? "ci-fix" : "review-feedback";
  return STEPS[stage];
}

function modelOf(harness: string, step: AgentUsageStep): string {
  if (harness === "codex") return "gpt-5.5-codex";
  return step === "implement" ? "opus" : "sonnet";
}

/** Token counts that grow with the call's length. */
function tokensFor(harness: string, durationMs: number): RunAgentUsage["usage"] {
  const perMinute = (tokens: number) => Math.round((tokens * durationMs) / 60_000);
  if (harness === "codex") {
    return {
      inputTokens: perMinute(61_000),
      outputTokens: perMinute(900),
      cachedInputTokens: perMinute(54_000),
      cacheWriteTokens: perMinute(5_000),
      reasoningTokens: perMinute(350),
    };
  }
  return {
    inputTokens: perMinute(90),
    outputTokens: perMinute(1_400),
    cachedInputTokens: perMinute(210_000),
    cacheWriteTokens: perMinute(14_000),
    reasoningTokens: perMinute(300),
  };
}

/** Write the calls of every stage seeded so far; each ran since the stage before it. */
export function seedUsage(input: { db: Database; store: RunStore }): void {
  const stages = input.db
    .query<StageRow, []>(
      `SELECT s.id, s.run_id, s.stage, s.created_at, r.origin, r.harness,
         r.started_at AS run_started_at
       FROM run_stages s JOIN runs r ON r.id = s.run_id ORDER BY s.run_id, s.id`,
    )
    .all();
  let previous: StageRow | undefined;
  for (const stage of stages) {
    const startedAt =
      previous?.run_id === stage.run_id ? previous.created_at : stage.run_started_at;
    previous = stage;
    const step = stepOf(stage);
    if (!step) continue;
    const { run_id: runId, harness } = stage;
    const durationMs = stage.created_at - startedAt;
    const id = input.store.agentUsage.start(
      { runId, step, harness, model: modelOf(harness, step) },
      startedAt,
    );
    if (id === undefined) throw new Error(`demo seed: no run #${runId}`);
    const usage = runId % SILENT_RUN === 0 ? undefined : tokensFor(harness, durationMs);
    input.store.agentUsage.finish(id, { durationMs, usage });
    // Verify passes are matched to calls by the time the stage ran.
    input.db.run("UPDATE run_stages SET started_at = ? WHERE id = ?", [startedAt, stage.id]);
  }
}
