/**
 * The last thing `devintern worker init` does: suggest bundled automations that
 * fit the repository just connected. The wizard asks which to add;
 * `--non-interactive` lists the commands as optional next steps and installs
 * nothing. Setup has succeeded by then, so nothing here can fail or abandon it.
 */

import { createPromptAttempts } from "@devintern/task-trackers";
import { findProjectRoot } from "@devintern/utils";

import { workspaceFlagFor } from "../account/worker-pilot";
import { addPackCommand } from "../advisor/pack-command";
import { setupOpportunities } from "../advisor/setup-opportunities";
import type { AdvisorOpportunity } from "../advisor/types";
import { loadCatalogPack } from "../automation/catalog";
import type { CatalogPack } from "../automation/catalog";
import { installCatalogPack } from "../automation/install";
import { describeSchedule } from "../automation/schedule-text";
import { addAutomationStep } from "../observability/readiness-json";
import type { NextStep } from "../observability/readiness-json";
import {
  trackSetupPackAdded,
  trackSetupSuggestionsShown,
} from "../observability/setup-suggestion-events";
import { workspaceConfigPath } from "../workspace/paths";
import { errorMessage } from "./worker-init-fs";
import type { FlagsRun, PromptRun, SetupOutcome } from "./worker-init-run";

/** A suggested pack, ready to show and install. */
interface Suggestion {
  opportunity: AdvisorOpportunity;
  pack: CatalogPack;
  /** Id to install it under, when its own is taken. */
  automationId?: string;
  /** Installs it later. */
  command: string;
}

async function suggestionsFor(
  run: PromptRun | FlagsRun,
  repo: string | undefined,
  home?: string,
): Promise<Suggestion[]> {
  const { workspaceDir, deps } = run;
  if (!deps.suggestions || !repo) return [];
  const checkout = findProjectRoot({ startDir: run.cwd });
  const found = await setupOpportunities({ workspaceDir, repo, checkout }, deps.suggestions);
  const workspaceFlag = workspaceFlagFor(workspaceConfigPath(workspaceDir), home);
  return found.flatMap((opportunity): Suggestion[] => {
    const { action } = opportunity;
    const command = addPackCommand(opportunity, workspaceFlag);
    if (action.kind !== "add_pack" || !command) return [];
    const { packId, automationId } = action;
    return [
      {
        opportunity,
        pack: loadCatalogPack(packId),
        ...(automationId ? { automationId } : {}),
        command,
      },
    ];
  });
}

function suggestionLines({ opportunity, pack }: Suggestion, number: number): string[] {
  const { title, detail, requires = [] } = opportunity;
  return [
    `   ${number}. ${title} (${pack.id})`,
    `      ${detail}`,
    `      Runs ${describeSchedule(pack.schedule)}.`,
    ...(requires.length > 0 ? [`      Needs: ${requires.join(", ")}`] : []),
  ];
}

/** The chosen positions, or null when the answer names anything else. */
function parseChoice(answer: string, count: number): number[] | null {
  const words = answer.split(/[\s,]+/).filter((word) => word !== "");
  const numbers = words.map((word) => (/^\d+$/.test(word) ? Number(word) : 0));
  if (numbers.some((number) => number < 1 || number > count)) return null;
  return [...new Set(numbers)];
}

/** Ask which to add; none is the default. */
async function askWhich(run: PromptRun, suggestions: readonly Suggestion[]): Promise<Suggestion[]> {
  const count = suggestions.length;
  const question =
    count === 1
      ? "\nAdd it? Enter 1 to add it, or press Enter for none: "
      : "\nWhich ones to add? Enter their numbers (for example 1,2), or press Enter for none: ";
  const reject = createPromptAttempts("automation choice");
  for (;;) {
    const chosen = parseChoice(await run.prompt(question), count);
    if (chosen) return chosen.map((number) => suggestions[number - 1]!);
    run.log(`   Enter ${count === 1 ? "1" : `numbers from 1 to ${count}`}, or press Enter.`);
    reject();
  }
}

function install(run: PromptRun, { opportunity, pack, automationId, command }: Suggestion): void {
  try {
    const { repo } = opportunity;
    const { workspaceDir } = run;
    const result = installCatalogPack({ workspaceDir, pack, repo, id: automationId });
    void trackSetupPackAdded(pack.id);
    run.log(`   ✅ Added ${result.id} to ${result.configPath}`);
    if (result.promptPath) run.log(`      Prompt: ${result.promptPath}`);
  } catch (error) {
    run.log(`   ⚠️  Could not add ${pack.id}: ${errorMessage(error)}`);
    run.log(`      Try again with: ${command}`);
  }
}

/** Nothing is left to fix or confirm; a service the person declined is fine. */
function setupSucceeded({ blockers, service }: SetupOutcome): boolean {
  const { serviceInstall, serviceInstalled, serviceRunning } = service;
  if (blockers.length > 0 || serviceInstall === "failed") return false;
  return !serviceInstalled || serviceRunning;
}

/**
 * Show what fits the repository and add what the person picks. Prints nothing
 * when nothing fits or setup is not finished. Leaving the question (Ctrl+C, closed input, too many
 * invalid answers) adds nothing, like Enter.
 */
export async function offerSuggestions(run: PromptRun): Promise<void> {
  if (!setupSucceeded(run.outcome)) return;
  const suggestions = await run
    .guard(suggestionsFor(run, run.repoName))
    .catch((): Suggestion[] => []);
  if (suggestions.length === 0) return;
  try {
    run.log(`\n💡 Automations that fit ${run.repoName} (optional):`);
    suggestions.forEach((suggestion, index) => {
      for (const line of suggestionLines(suggestion, index + 1)) run.log(line);
    });
    void trackSetupSuggestionsShown(suggestions.map(({ pack }) => pack.id));
    run.log("\n   To add one later:");
    for (const { command } of suggestions) run.log(`   ${command}`);
    for (const suggestion of await askWhich(run, suggestions)) install(run, suggestion);
  } catch {
    run.log("\n   No automation added.");
  }
}

/** The same suggestions as optional next steps, for `--non-interactive`. */
export async function suggestionSteps(run: FlagsRun): Promise<NextStep[]> {
  try {
    const suggestions = await suggestionsFor(run, run.report.repo?.name, run.deps.home);
    return suggestions.map(({ opportunity, pack, command }) =>
      addAutomationStep({
        detail: opportunity.detail,
        title: opportunity.title,
        schedule: describeSchedule(pack.schedule),
        requires: opportunity.requires,
        command,
      }),
    );
  } catch {
    return [];
  }
}
