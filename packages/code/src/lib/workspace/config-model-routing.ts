// Parses `[[model_routing.rules]]`: which model implements a task.
import { getHarness, listHarnesses } from "@devintern/agent-harness";

import { compareModelNames } from "../agent/model-routing";
import type { ModelRoutingRule } from "../agent/model-routing";
import { TASK_SIZES, TASK_TRAITS } from "../agent/task-prediction";
import type { TaskSize } from "../agent/task-prediction";
import { asTable, asTableArray, readString, readStringList } from "./config-readers";

const RULE_KEYS = ["id", "size", "traits", "repos", "model", "split", "harness"];

function rejectUnknownKeys(
  table: Record<string, unknown>,
  known: readonly string[],
  label: string,
  errors: string[],
): void {
  for (const key of Object.keys(table)) {
    if (!known.includes(key)) {
      errors.push(`${label}.${key} is not a known setting. Use: ${known.join(", ")}.`);
    }
  }
}

/** Read an any-of matcher whose entries must come from `known`; undefined when unset. */
function readMatcher(
  table: Record<string, unknown>,
  key: string,
  known: readonly string[],
  label: string,
  errors: string[],
): string[] | undefined {
  if (table[key] === undefined) return undefined;
  const values = readStringList(table, key, label, errors);
  if (Array.isArray(table[key]) && table[key].length === 0) {
    errors.push(`${label}.${key} must not be empty; leave it out to match every task.`);
  }
  for (const value of values) {
    if (!known.includes(value)) {
      errors.push(
        `${label}.${key} "${value}" is not known. Use: ${known.join(", ") || "(none configured)"}.`,
      );
    }
  }
  return values;
}

/** Read a `split` table as models with weights, sorted by model name. */
function readSplit(value: unknown, label: string, errors: string[]): ModelRoutingRule["models"] {
  const entries = Object.entries(asTable(value, `${label}.split`, errors));
  const models: ModelRoutingRule["models"] = [];
  for (const [model, weight] of entries) {
    if (!model || model !== model.trim()) {
      errors.push(`${label}.split has an empty or padded model name "${model}".`);
    } else if (typeof weight !== "number" || !Number.isSafeInteger(weight) || weight < 1) {
      errors.push(
        `${label}.split "${model}" must be a positive integer weight. ` +
          'Quote model names that contain dots or slashes, e.g. "provider/model" = 50.',
      );
    } else {
      models.push({ model, weight });
    }
  }
  if (entries.length === 0) errors.push(`${label}.split must name at least one model.`);
  return models.sort((a, b) => compareModelNames(a.model, b.model));
}

/** Read the rule's one of `model` and `split`. */
function readModels(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): ModelRoutingRule["models"] {
  if ((table.model === undefined) === (table.split === undefined)) {
    errors.push(`${label} must set exactly one of model and split.`);
    return [];
  }
  if (table.split !== undefined) return readSplit(table.split, label, errors);
  const model = readString(table, "model", label, errors);
  return model ? [{ model, weight: 1 }] : [];
}

/** Read `harness` as a canonical name; aliases are accepted. */
function readHarness(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): string | undefined {
  const name = readString(table, "harness", label, errors);
  if (!name) return undefined;
  const harness = getHarness(name);
  if (!harness) {
    const known = listHarnesses().map((entry) => entry.name);
    errors.push(
      `${label}.harness "${name}" is not a known agent harness. Use: ${known.join(", ")}.`,
    );
  }
  return harness?.name;
}

/** Parse and validate `[[model_routing.rules]]`, in file order. */
export function parseModelRoutingSection(
  document: Record<string, unknown>,
  repoNames: ReadonlySet<string>,
  errors: string[],
): ModelRoutingRule[] {
  const section = asTable(document.model_routing, "[model_routing]", errors);
  rejectUnknownKeys(section, ["rules"], "[model_routing]", errors);
  const ids = new Set<string>();
  return asTableArray(section.rules, "[[model_routing.rules]]", errors).map((table, index) => {
    const id = readString(table, "id", `[[model_routing.rules]][${index}]`, errors);
    const label = id ? `[[model_routing.rules]] "${id}"` : `[[model_routing.rules]][${index}]`;
    if (table.id === undefined) errors.push(`${label}.id is required.`);
    if (id && ids.has(id)) errors.push(`${label}.id is used by more than one rule.`);
    if (id) ids.add(id);
    rejectUnknownKeys(table, RULE_KEYS, label, errors);

    const size = readMatcher(table, "size", TASK_SIZES, label, errors);
    const traitIds = TASK_TRAITS.map((trait) => trait.id);
    const traits = readMatcher(table, "traits", traitIds, label, errors);
    const repos = readMatcher(table, "repos", [...repoNames], label, errors);
    const harness = readHarness(table, label, errors);
    return {
      id: id ?? "",
      // Unknown sizes were reported above, and any error rejects the config.
      ...(size ? { size: size as TaskSize[] } : {}),
      ...(traits ? { traits } : {}),
      ...(repos ? { repos } : {}),
      ...(harness ? { harness } : {}),
      models: readModels(table, label, errors),
      split: table.split !== undefined,
    };
  });
}
