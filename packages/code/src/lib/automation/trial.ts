/**
 * What an automation trial runs: a configured automation, enabled or not, or a
 * bundled pack with its default settings. Nothing is written to
 * `workspace.toml` or `prompts/` for either.
 */

import type { WorkspaceConfig } from "../workspace/config";
import { loadCatalogPack } from "./catalog";
import type { CatalogPack, CatalogSchedule } from "./catalog";
import type { AutomationConfig } from "./config";
import { resolvePackRepo } from "./install";
import { AUTOMATION_TRIAL_ENV, AUTOMATION_TRIAL_SCHEDULE_ENV } from "./trial-env";

/** A request to try an automation or pack. */
export interface TrialRequest {
  /** Configured automation id, or bundled pack id. */
  id: string;
  /** `[[repos]]` name; required for a pack when the worker has several repos. */
  repo?: string;
  /**
   * Schedule the person has in mind for a pack. A trial runs once whatever it
   * says; it is kept with the run for adding the pack afterwards.
   */
  schedule?: CatalogSchedule;
}

/** The entry a trial runs. */
export interface TrialTarget {
  automation: AutomationConfig;
  /**
   * Identifies the trial among this worker's runs. A configured automation's
   * own id, so its schedule and "Run now" see the trial as a run of theirs.
   */
  key: string;
}

export type TrialResolution = ({ ok: true } & TrialTarget) | { ok: false; reason: string };

/** Env of a trial's task subprocess, on top of the automation's own. */
export function trialRunEnv(
  env: Record<string, string | undefined>,
  automation: Pick<AutomationConfig, "cron" | "interval">,
): Record<string, string | undefined> {
  return {
    ...env,
    [AUTOMATION_TRIAL_ENV]: "1",
    [AUTOMATION_TRIAL_SCHEDULE_ENV]: automation.cron ?? automation.interval,
  };
}

/** The entry `automations add <pack>` would install, in memory only. */
function packAutomation(
  pack: CatalogPack,
  repo: string | undefined,
  schedule: CatalogSchedule = pack.schedule,
): AutomationConfig {
  return {
    id: pack.id,
    enabled: false,
    prompt: pack.prompt,
    ...(schedule.cron ? { cron: schedule.cron } : {}),
    ...(schedule.interval ? { interval: schedule.interval } : {}),
    ...(repo ? { repo } : {}),
    openPr: pack.openPr,
    allowNoChanges: pack.allowNoChanges,
  };
}

function findPack(id: string): CatalogPack | undefined {
  try {
    return loadCatalogPack(id);
  } catch {
    return undefined;
  }
}

/**
 * Choose what a trial runs. A configured automation wins over a pack of the
 * same name, unless `repo` names a repository the automation does not run in.
 *
 * @param config - Workspace config
 * @param automations - Configured automations, disabled ones included
 */
export function resolveTrial(
  config: WorkspaceConfig,
  automations: AutomationConfig[],
  request: TrialRequest,
): TrialResolution {
  const { id, repo } = request;
  const configured = automations.find((item) => item.id === id);
  const onlyRepo = config.repos.length === 1 ? config.repos[0]?.name : undefined;
  if (configured && (repo === undefined || repo === (configured.repo ?? onlyRepo))) {
    return { ok: true, automation: configured, key: configured.id };
  }
  const pack = findPack(id);
  if (!pack) {
    return {
      ok: false,
      reason: configured
        ? `automation "${id}" ${configured.repo ? `runs in "${configured.repo}"` : "has no repo"}, ` +
          `not in "${repo}"; leave out the repo to try it as configured`
        : `"${id}" is neither a configured automation nor a bundled pack; ` +
          "`devintern automations list` shows the packs",
    };
  }
  try {
    const target = resolvePackRepo(config, repo) ?? onlyRepo;
    return {
      ok: true,
      automation: packAutomation(pack, target, request.schedule),
      key: configured ? `${id}@${target}` : id,
    };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}
