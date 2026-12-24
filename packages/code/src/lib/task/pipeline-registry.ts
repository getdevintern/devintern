import type { AgentPromptOptions, ParseReviewFeedbackOptions } from "../review/auto-review-loop";
import type { ReviewFeedback, ReviewFeedbackItem, ReviewPriority } from "../../types/auto-review";
import type { ProjectSettings } from "../../types/settings";
import type { TaskTrackerClient } from "../trackers/client";
import type { TaskStepRecord, TaskStepResult } from "./step-runner";

/** Fields available to a custom delivery step. */
export interface PipelineContext {
  taskKey?: string;
  taskSummary?: string;
  task?: unknown;
  tracker?: TaskTrackerClient;
  projectSettings: ProjectSettings | null;
  taskContent: string;
  taskFile: string;
  workingDir: string;
  /**
   * Absolute directory of the workspace pipeline file that declared this run's
   * pipeline (`pipeline_file` in `workspace.toml`), so a plugin can resolve
   * its own relative config paths, such as a prompt file, next to that file.
   * `null` when the built-in default (or the CLI `--verify` fallback) runs;
   * resolve against `workingDir` in that case. Core never rewrites plugin
   * options: each plugin decides which of its options are paths.
   */
  pipelineDir: string | null;
  outputDir: string;
  /** Explicit immutable outputs, independent of plugin names and step data. */
  artifacts: import("../artifacts/types").ArtifactRegistry;
  output: string;
  committed: boolean;
  prTargetBranch: string;
  enableGit: boolean;
  createPr: boolean;
  /** Treat a run that makes no repository changes as a successful no-op. */
  allowNoChanges: boolean;
  skipComments: boolean;
  autoReview: boolean;
  autoReviewIterations: number;
  maxTurns: number;
  warnings: string[];
  results: TaskStepRecord[];
  loopbackFeedback?: ReviewFeedback;
  loopbackReason?: string;
  /**
   * Run the configured coding agent with a custom prompt. `options.label`
   * names the run's transcript on the dashboard; it defaults to the name of
   * the step making the call.
   */
  runAgentPrompt(prompt: string, options?: AgentPromptOptions): Promise<string>;
  /** Read the current diff against the configured PR target branch. */
  getDiff(): string;
  /** Parse an agent review verdict and filter findings by priority. */
  parseReviewFeedback(output: string, options?: ParseReviewFeedbackOptions): ReviewFeedback;
  filterByPriority(items: ReviewFeedbackItem[], minPriority: ReviewPriority): ReviewFeedbackItem[];
}

export interface PipelineStep {
  name: string;
  run(context: PipelineContext): Promise<TaskStepResult | void>;
}

/** Default export from a plugin module. */
export interface StepDefinition {
  name: string;
  create(config: Record<string, unknown>): PipelineStep;
}

const registryKey = Symbol.for("@getdevintern/code/pipeline/registry");
const registry = globalThis as typeof globalThis &
  Record<symbol, Map<string, StepDefinition> | undefined>;
const reservedNames = new Set([
  "clarity",
  "implement",
  "commit",
  "verify",
  "auto-review",
  "finalize",
  "publish",
  "repair",
]);

function definitions(): Map<string, StepDefinition> {
  return (registry[registryKey] ??= new Map());
}

/** Register a step factory. Names must not replace a different definition. */
export function registerStep(definition: StepDefinition): void {
  if (
    !definition ||
    typeof definition.name !== "string" ||
    !definition.name.trim() ||
    typeof definition.create !== "function"
  ) {
    throw new Error("Pipeline step definition needs a name and create(config) function");
  }
  if (reservedNames.has(definition.name) || definition.name.startsWith("__")) {
    throw new Error(`Pipeline step name '${definition.name}' is reserved`);
  }
  const existing = definitions().get(definition.name);
  if (existing && existing !== definition) {
    throw new Error(`A pipeline step named '${definition.name}' is already registered`);
  }
  definitions().set(definition.name, definition);
}

export function getStep(name: string): StepDefinition | undefined {
  return definitions().get(name);
}

export function listSteps(): StepDefinition[] {
  return [...definitions().values()];
}

/** Request one retry when a plugin fails for a transient execution reason. */
export class StepExecutionError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "StepExecutionError";
  }
}
