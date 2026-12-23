import { mkdirSync } from "fs";
import { join } from "path";

import { writeSecretFile } from "../utils/secret-file";
import { automationsDir } from "../workspace/paths";
import type { AutomationRunContext } from "./acquirer";
import type { AutomationConfig } from "./config";

/**
 * Directory that receives one markdown task file per occurrence: the
 * context's explicit directory, else the workspace `automations/` directory.
 */
function automationTaskDir(context: AutomationRunContext): string {
  return context.taskFileDir ?? automationsDir();
}

function inlinePromptText(automation: AutomationConfig): string {
  if (automation.prompt === undefined) {
    throw new Error(
      `automation "${automation.id}": prompt_file must be read before the run starts`,
    );
  }
  return automation.prompt.trim();
}

/**
 * Materialize the automation prompt as a local markdown task file so the
 * regular task pipeline can process it like any other tracker-less task.
 */
export function writeAutomationTaskFile(
  automation: AutomationConfig,
  context: AutomationRunContext,
): string {
  const dir = join(automationTaskDir(context), automation.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = join(dir, `${stamp}.md`);
  const body = [
    "---",
    "type: Task",
    "---",
    "",
    `# ${automation.id}`,
    "",
    inlinePromptText(automation),
    "",
  ].join("\n");
  writeSecretFile(filePath, body);
  return filePath;
}
