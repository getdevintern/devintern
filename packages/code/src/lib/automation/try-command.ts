/** `devintern automations try <pack|automation>`: one run that publishes nothing. */

import { parseArgs } from "util";

import { tryAutomationViaWorkerDashboard } from "../proposals/worker-dashboard-trigger";
import { loadWorkspaceConfig } from "../workspace/config";
import { resolveTrial } from "./trial";

const USAGE = "Usage: devintern automations try <pack|automation> [--repo <name>]";

/** `--workspace` for the follow-up commands, when the trial was started with one. */
function workspaceFlag(path: string | undefined): string {
  return path ? ` --workspace ${path}` : "";
}

/**
 * Start a trial through the running worker.
 *
 * @param args - Arguments after `automations try`
 * @param workspacePaths - Resolve `--workspace` to the workspace home and config file
 * @returns Process exit code
 */
export async function runTry(
  args: string[],
  workspacePaths: (flag: string | undefined) => { workspaceDir: string; configPath: string },
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { repo: { type: "string" }, workspace: { type: "string" } },
    });
  } catch (error) {
    console.error(`❌ ${(error as Error).message}\n   ${USAGE}`);
    return 1;
  }
  const [id, ...extra] = parsed.positionals;
  const { repo, workspace } = parsed.values;
  if (!id || extra.length > 0) {
    console.error(`❌ ${USAGE}`);
    return 1;
  }

  const paths = workspacePaths(workspace);
  const request = { id, ...(repo ? { repo } : {}) };
  // Checked here too, so a typo is reported without a running worker.
  try {
    const config = loadWorkspaceConfig(paths.configPath);
    const resolved = resolveTrial(config, config.automations, request);
    if (!resolved.ok) {
      console.error(`❌ ${resolved.reason}`);
      return 1;
    }
  } catch (error) {
    console.error(`❌ ${(error as Error).message}`);
    return 1;
  }

  const listRuns = `devintern worker runs --automation ${id}${workspaceFlag(workspace)}`;
  const outcome = await tryAutomationViaWorkerDashboard(paths, request);
  if (!outcome.ok) {
    console.error(`❌ ${outcome.error}`);
    if (outcome.timedOut) {
      console.error("   It may be waiting for another run to finish and can still start.");
      console.error(`   Check with: ${listRuns}`);
    }
    return 1;
  }
  console.log(`🧪 Trial of "${id}" started. DevIntern will not push or open a pull request.`);
  console.log(`   Find the run:             ${listRuns}`);
  console.log(
    `   Read its report and diff: devintern worker runs artifacts <run id>${workspaceFlag(workspace)}`,
  );
  return 0;
}
