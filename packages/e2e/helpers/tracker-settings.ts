import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Per-project settings written under `[trackers]` in `workspace.toml`. */
export interface TrackerProjectSettings {
  inProgressStatus?: string;
  todoStatus?: string;
  prStatus?: string;
  storyPointsField?: string;
}

const TOML_KEYS = {
  inProgressStatus: "in_progress_status",
  todoStatus: "todo_status",
  prStatus: "pr_status",
  storyPointsField: "story_points_field",
} as const satisfies Record<keyof TrackerProjectSettings, string>;

/**
 * Append `[trackers.<tracker>.projects.<key>]` to the fixture's `workspace.toml`.
 *
 * Call it after the fixture wrote its workspace config. A fixture without one
 * (a plain CLI run in an unregistered checkout) gets a config with no repos.
 * The project key mirrors what `resolveProjectKey` derives for the tracker so
 * the CLI finds the configured per-project settings.
 *
 * @param fixture - Fixture whose env names the workspace home
 */
export function writeTrackerSettings(
  fixture: { env: Record<string, string | undefined> },
  trackerType: string,
  projectKey: string,
  settings: TrackerProjectSettings,
): void {
  const workspaceDir = fixture.env.DEVINTERN_WORKSPACE_DIR;
  if (!workspaceDir) throw new Error("the fixture env has no DEVINTERN_WORKSPACE_DIR");
  const configPath = join(workspaceDir, "workspace.toml");
  if (!existsSync(configPath)) {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(configPath, `[defaults]\ntracker = ${JSON.stringify(trackerType)}\n`);
  }
  const lines = (Object.keys(TOML_KEYS) as Array<keyof TrackerProjectSettings>)
    .filter((field) => settings[field] !== undefined)
    .map((field) => `${TOML_KEYS[field]} = ${JSON.stringify(settings[field])}`);
  const table = `[trackers.${trackerType}.projects.${JSON.stringify(projectKey)}]`;
  appendFileSync(configPath, `\n${[table, ...lines].join("\n")}\n`);
}
