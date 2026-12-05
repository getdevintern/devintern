/**
 * The flags-mode tracker step: `--tracker` and `--env-file`, checked without
 * touching the disk. Kept apart from the plan so `--tracker try` ("Try it on
 * this repo first") stays in one place.
 */

import { resolve } from "path";

import { findProjectRoot } from "@devintern/utils";

import { trackersSupportingPolling } from "../trackers/capabilities";
import { TRY_TRACKER_ID, tryRepoName, tryTasksDir } from "./try-mode";
import { readEnvFile } from "./worker-init-noninteractive-plan";
import type { Env, NonInteractiveInitArgs } from "./worker-init-noninteractive-types";
import type { PlanDraft, PlanFailure } from "./worker-init-noninteractive-plan";

/** Tracker step: check `--tracker` and read `--env-file`. Touches nothing on disk. */
export function planTracker(
  args: NonInteractiveInitArgs,
  cwd: string,
  ctx: { workspaceDir: string; processEnv: Env } = { workspaceDir: "", processEnv: {} },
): { ok: true; draft: PlanDraft } | PlanFailure {
  const supported = trackersSupportingPolling();
  const requestedTracker = args.tracker?.trim().toLowerCase();
  // `--tracker try` is the picker's "Try it on this repo first": a Markdown
  // tracker whose folder is in the workspace unless one is given.
  const trial = requestedTracker === TRY_TRACKER_ID;
  const flagTracker = trial ? "markdown" : requestedTracker;
  if (flagTracker && !supported.includes(flagTracker)) {
    return {
      ok: false,
      code: "unsupported_tracker",
      error: `Unsupported --tracker "${args.tracker}". Supported trackers: ${supported.join(", ")}.`,
    };
  }
  const draft: PlanDraft = { flagTracker, envFileValues: {}, configSnapshot: null };
  if (args.envFile) {
    draft.envFilePath = resolve(cwd, args.envFile);
    const read = readEnvFile(draft.envFilePath);
    if (!read.ok) return { ...read, code: "env_file_unreadable" };
    draft.envFileValues = read.values;
  }
  if (trial) {
    const tasksDir =
      draft.envFileValues.MARKDOWN_TASKS_DIR ||
      ctx.processEnv.MARKDOWN_TASKS_DIR ||
      tryTasksDir(ctx.workspaceDir, tryRepoName(findProjectRoot({ startDir: cwd })));
    draft.envFileValues = { ...draft.envFileValues, MARKDOWN_TASKS_DIR: tasksDir };
    draft.trial = { tasksDir };
  }
  return { ok: true, draft };
}
