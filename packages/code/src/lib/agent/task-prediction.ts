/**
 * What the feasibility check predicts about a task before it runs: how large
 * the change will be and what kind of judgment it needs. The prediction is
 * recorded and shown, and `[[model_routing.rules]]` may choose the
 * implementation model from it (`model-routing.ts`); no verdict or queue
 * decision reads it.
 */

import { z } from "zod";

/** Something a task needs, as the prompt explains it to the agent. */
export interface TaskTrait {
  id: string;
  /** Says when the trait applies; inserted into the feasibility prompt. */
  description: string;
}

/** Every known trait. The prompt and the parser are both built from this list. */
export const TASK_TRAITS: readonly TaskTrait[] = [
  {
    id: "ux",
    description:
      "visible UI, interaction, or user-facing wording where design judgment matters; not a mechanical change to a UI file",
  },
  {
    id: "security",
    description: "authentication, permissions, secrets, or untrusted input",
  },
  { id: "docs", description: "mainly documentation" },
  { id: "tests", description: "mainly tests" },
];

/** Every size the feasibility check may predict, smallest first. */
export const TASK_SIZES = ["small", "medium", "large"] as const;

export type TaskSize = (typeof TASK_SIZES)[number];

const predictionSchema = z.object({
  size: z.enum(TASK_SIZES).optional().catch(undefined),
  sizeConfidence: z.enum(["low", "high"]).optional().catch(undefined),
  sizeReason: z.string().trim().min(1).optional().catch(undefined),
  traits: z.array(z.unknown()).optional().catch(undefined),
});

/** Predicted size and traits. An absent field means there is no prediction. */
export interface TaskPrediction {
  /** Changed lines in the whole PR: up to 150, 151-900, or over 900. */
  size?: TaskSize;
  /** Only set together with `size`. */
  sizeConfidence?: "low" | "high";
  /** Only set together with `size`. */
  sizeReason?: string;
  /** Ids of {@link TASK_TRAITS}; empty when the agent found none. */
  traits?: string[];
}

/** The trait list for the feasibility prompt, one Markdown bullet per trait. */
export function renderTraitDefinitions(traits: readonly TaskTrait[] = TASK_TRAITS): string {
  return traits.map(({ id, description }) => `- "${id}": ${description}`).join("\n");
}

/**
 * Read the prediction from an assessment object. Never throws: an unknown trait
 * is dropped, and any other missing or invalid value leaves its field out.
 */
export function parseTaskPrediction(
  value: unknown,
  knownTraits: readonly TaskTrait[] = TASK_TRAITS,
): TaskPrediction {
  const parsed = predictionSchema.safeParse(value);
  if (!parsed.success) return {};
  const { size, sizeConfidence, sizeReason, traits } = parsed.data;
  const prediction: TaskPrediction = {};
  if (size) {
    prediction.size = size;
    if (sizeConfidence) prediction.sizeConfidence = sizeConfidence;
    if (sizeReason) prediction.sizeReason = sizeReason;
  }
  if (traits) {
    const known = new Set(knownTraits.map(({ id }) => id));
    prediction.traits = [
      ...new Set(traits.filter((id): id is string => typeof id === "string" && known.has(id))),
    ];
  }
  return prediction;
}
