/** Read `[orchestrator]` for views that show the supervisor's limits. */

import {
  DEFAULT_CONFORMANCE_REVIEW,
  DEFAULT_MAX_AUTO_RETRIES,
  DEFAULT_MAX_SUPERVISOR_TURNS,
  DEFAULT_MAX_TURNS_PER_TASK,
} from "../workspace/config-orchestrator";
import { loadWorkspaceConfig } from "../workspace/config";
import type { OrchestratorSettings } from "../workspace/config-types";
import { workspaceConfigPath } from "../workspace/paths";

/** The workspace's `[orchestrator]` settings; the defaults when the file cannot be read. */
export function readOrchestratorSettings(workspaceDir: string): OrchestratorSettings {
  try {
    return loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).orchestrator;
  } catch {
    return {
      conformanceReview: DEFAULT_CONFORMANCE_REVIEW,
      maxSupervisorTurns: DEFAULT_MAX_SUPERVISOR_TURNS,
      maxTurnsPerTask: DEFAULT_MAX_TURNS_PER_TASK,
      maxAutoRetries: DEFAULT_MAX_AUTO_RETRIES,
    };
  }
}
