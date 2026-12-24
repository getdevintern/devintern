/**
 * Records the model and tokens of each agent process on the run it works for
 * (`run_agent_usage`). Best effort: nothing here can fail or change a run, and
 * a process outside a recorded run is ignored.
 */

import type { AgentEffort, AgentHarness, AgentRunUsage } from "@devintern/agent-harness";
import type { ChildProcess } from "child_process";

import { inheritedLogRunId } from "../observability/harness-logs";
import type { AgentUsageStep } from "../state/run-agent-usage";
import { beginAgentUsage, getActiveRunContext } from "../state/run-recorder";
import type { RunOrigin } from "../state/run-recorder";

/** What an agent process is started for, and the settings it was given. */
export interface AgentCall {
  step: AgentUsageStep;
  model?: string;
  effort?: AgentEffort;
}

/** Records what is known now for each agent process still working. */
const working = new Set<() => void>();

function recordWorking(): void {
  for (const record of working) record();
}

/**
 * Some commands (`resolve-conflicts`, `auto-merge`, `address-review`) have no
 * signal handler, so a cancel ends them without an `exit` event. Record first,
 * then let the signal do what it would have done.
 */
function onSignal(signal: NodeJS.Signals): void {
  // Another handler decides when this process ends; `exit` covers it.
  if (process.listenerCount(signal) > 1) return;
  recordWorking();
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
}

function watch(record: () => void): void {
  if (working.size === 0) {
    process.on("exit", recordWorking);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  working.add(record);
}

function unwatch(record: () => void): void {
  if (!working.delete(record) || working.size > 0) return;
  process.off("exit", recordWorking);
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}

/** A real model name: `default` only says that none was chosen. */
function modelName(model: string | undefined): string | undefined {
  const name = model?.trim();
  return name && name.toLowerCase() !== "default" ? name : undefined;
}

/** The step of an agent that works on an existing pull request, by its run's origin. */
export function pullRequestStep(origin: RunOrigin | undefined): AgentUsageStep {
  switch (origin ?? getActiveRunContext()?.origin) {
    case "ci_fix":
      return "ci-fix";
    case "conflict_resolution":
      return "conflict-resolution";
    case "auto_merge":
      return "merge-review";
    default:
      return "review-feedback";
  }
}

/**
 * Record one agent process: a row when it starts, completed when it closes or
 * when this process ends first. Call right after the spawn.
 *
 * @param harness - Harness that was spawned
 * @param spawned - The child, and its decoded run when it has one
 * @param call - Step and configured model and effort
 */
export function trackAgentUsage(
  harness: Pick<AgentHarness, "name">,
  spawned: {
    child: Pick<ChildProcess, "pid" | "once">;
    run?: { usage(): AgentRunUsage | undefined };
  },
  call: AgentCall,
): void {
  const { child, run } = spawned;
  const runId = getActiveRunContext()?.id ?? inheritedLogRunId();
  // Without a pid the CLI never started.
  if (runId === undefined || child.pid === undefined) return;
  const startedAt = Date.now();
  const finish = beginAgentUsage(
    {
      runId,
      step: call.step,
      harness: harness.name,
      model: modelName(call.model),
      effort: call.effort,
    },
    startedAt,
  );
  if (!finish) return;
  const record = (): void => {
    unwatch(record);
    let reported: AgentRunUsage | undefined;
    try {
      reported = run?.usage();
    } catch {
      // An unreadable report is an unknown one.
    }
    finish({
      model: modelName(reported?.model),
      durationMs: Date.now() - startedAt,
      usage: reported?.tokens,
    });
  };
  watch(record);
  child.once("close", () => {
    if (working.has(record)) record();
  });
}
