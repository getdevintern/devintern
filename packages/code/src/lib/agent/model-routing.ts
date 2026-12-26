/**
 * Model routing: `[[model_routing.rules]]` choose a task's implementation
 * model from the size and traits its feasibility check predicted, or split
 * tasks between models so the models can be compared.
 *
 * This module holds the pure parts: matching, the split, and the form in which
 * the worker hands its rules to a task process. `workspace/config-model-routing.ts`
 * parses the config and `task/apply-model-routing.ts` applies a decision.
 */

import { createHash } from "crypto";
import { z } from "zod";

import { TASK_SIZES } from "./task-prediction";
import type { TaskPrediction } from "./task-prediction";

/**
 * Rules the worker passes to a task process (JSON of {@link TaskModelRoutingRule}s).
 * Handing them over, instead of the task reading `workspace.toml`, keeps a
 * broken edit from changing what the running worker does.
 */
export const MODEL_ROUTING_ENV = "DEVINTERN_MODEL_ROUTING";

/** A matcher that is absent matches every task. */
const ruleSchema = z.object({
  id: z.string().min(1),
  /** Any of these predicted sizes. */
  size: z.array(z.enum(TASK_SIZES)).optional(),
  /** Any of these predicted traits. */
  traits: z.array(z.string()).optional(),
  /** Any of these workspace repos. */
  repos: z.array(z.string()).optional(),
  /** Harness the model names belong to; unset means the first in `AGENT_HARNESS`. */
  harness: z.string().optional(),
  /** Models and their weights, sorted by model. A `model = "x"` rule has one entry. */
  models: z
    .array(z.object({ model: z.string().min(1), weight: z.number().int().positive() }))
    .min(1),
  /** Written as `split`, even when it names a single model. */
  split: z.boolean(),
});

const taskRulesSchema = z.array(ruleSchema.extend({ harness: z.string().min(1) }));

/** One rule from `[[model_routing.rules]]`. */
export type ModelRoutingRule = z.infer<typeof ruleSchema>;

/** A rule as a task process gets it, with its harness resolved. */
export type TaskModelRoutingRule = z.infer<typeof taskRulesSchema>[number];

/** The rule that chose a run's implementation model, as recorded with the run. */
export interface RunModelRouting {
  rule: string;
  model: string;
  /** Harness the model was chosen for. */
  harness: string;
  split: boolean;
  /** The split's weights when the model was chosen; only for a split. */
  weights?: Record<string, number>;
}

/** Order that does not depend on the TOML key order or the locale. */
export function compareModelNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Read the rules the worker passed to this process.
 *
 * @returns The rules, or none when the value is absent or unreadable
 */
export function readModelRoutingEnv(
  env: Record<string, string | undefined> = process.env,
): TaskModelRoutingRule[] {
  const raw = env[MODEL_ROUTING_ENV];
  if (!raw) return [];
  try {
    return taskRulesSchema.parse(JSON.parse(raw));
  } catch {
    console.warn("⚠️  Model routing rules could not be read; using the default model");
    return [];
  }
}

/**
 * The first rule that matches a task, in file order.
 *
 * @param prediction - The feasibility check's prediction; without a size or
 *   traits there is none, and no rule matches
 */
export function matchModelRoutingRule<T extends ModelRoutingRule>(
  rules: readonly T[],
  prediction: TaskPrediction | undefined,
  repo: string | undefined,
): T | undefined {
  const { size, traits } = prediction ?? {};
  if (!size && !traits) return undefined;
  return rules.find(
    (rule) =>
      (!rule.size || (size !== undefined && rule.size.includes(size))) &&
      (!rule.traits || rule.traits.some((trait) => traits?.includes(trait))) &&
      (!rule.repos || (repo !== undefined && rule.repos.includes(repo))),
  );
}

/** The model a rule gives a task: always the same one for the same rule id, task, and weights. */
export function chooseModel(
  rule: Pick<ModelRoutingRule, "id" | "models">,
  taskKey: string,
): string {
  const models = [...rule.models].sort((a, b) => compareModelNames(a.model, b.model));
  const total = models.reduce((sum, { weight }) => sum + BigInt(weight), 0n);
  const hash = createHash("sha256")
    .update(JSON.stringify([rule.id, taskKey]))
    .digest();
  let point = hash.readBigUInt64BE() % total;
  for (const { model, weight } of models) {
    if (point < BigInt(weight)) return model;
    point -= BigInt(weight);
  }
  throw new Error("unreachable: the point is below the total weight");
}

/** The decision to record when `rule` picks `taskKey`'s model. */
export function decideModel(rule: TaskModelRoutingRule, taskKey: string): RunModelRouting {
  return {
    rule: rule.id,
    model: chooseModel(rule, taskKey),
    harness: rule.harness,
    split: rule.split,
    ...(rule.split
      ? { weights: Object.fromEntries(rule.models.map(({ model, weight }) => [model, weight])) }
      : {}),
  };
}

/** Whether the current rules still offer an earlier decision's model on its harness. */
export function stillOffered(
  decision: RunModelRouting,
  rules: readonly TaskModelRoutingRule[],
): boolean {
  return rules.some(
    (rule) =>
      rule.id === decision.rule &&
      rule.harness === decision.harness &&
      rule.models.some(({ model }) => model === decision.model),
  );
}

/** `sonnet (rule sonnet-trial, split)`, as the log and `worker runs show` print it. */
export function describeModelRouting(decision: RunModelRouting): string {
  return `${decision.model} (rule ${decision.rule}${decision.split ? ", split" : ""})`;
}
