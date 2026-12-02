/** `Work sources` row of `devintern worker doctor`. */

import type { WorkspaceConfig } from "../workspace/config";
import { AUTOMATIONS_ONLY_REASON, isAutomationsOnly } from "../workspace/worker-mode";
import type { ReadinessCheck } from "./readiness";

function plural(count: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

/** Report the empty work-source state instead of letting the worker idle silently. */
export function workSourcesCheck(
  config: WorkspaceConfig,
  manualOnlyRepos: string[] = [],
): ReadinessCheck {
  if (isAutomationsOnly(config) && config.repos.length > 0) {
    const detail = `${plural(config.automations.length, "automation")}, ${plural(config.repos.length, "repo")} (${AUTOMATIONS_ONLY_REASON})`;
    return config.automations.length > 0
      ? { id: "work-sources", label: "Work sources", status: "ok", detail }
      : {
          id: "work-sources",
          label: "Work sources",
          status: "warn",
          detail,
          hint: 'Add [[automations]] (open_pr = false), or remove [workspace].mode = "automations_only"',
        };
  }
  const queries = config.teams.length > 0 ? config.teams.length : config.defaults.taskQuery ? 1 : 0;
  const detail =
    `${plural(queries, "tracker query", "tracker queries")}, ${plural(config.automations.length, "automation")}, ` +
    `${plural(config.errorMonitors.length, "error monitor")}, ${plural(config.repos.length, "repo")}`;
  if (config.repos.length === 0) {
    return {
      id: "work-sources",
      label: "Work sources",
      status: "warn",
      detail,
      hint:
        manualOnlyRepos.length > 0
          ? `${manualOnlyRepos.map((name) => `"${name}"`).join(", ")} ${manualOnlyRepos.length === 1 ? "is" : "are"} ` +
            "manual-only (registered by `devintern init`); run `devintern worker add-repo` in its checkout " +
            "so the worker uses it"
          : "Add a repository with `devintern worker add-repo` (run inside its checkout)",
    };
  }
  if (queries === 0 && config.automations.length === 0 && config.errorMonitors.length === 0) {
    return {
      id: "work-sources",
      label: "Work sources",
      status: "warn",
      detail,
      hint: "Set [defaults].task_query, add a [[teams]] entry, or add [[automations]] so the worker has work to acquire",
    };
  }
  return { id: "work-sources", label: "Work sources", status: "ok", detail };
}
