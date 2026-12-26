/**
 * The marker of an automation trial: one run that shows what an automation
 * would do and publishes nothing.
 *
 * The worker sets it on the trial's task subprocess, and every process that
 * subprocess starts (the agent, its shells, `devintern` run inside them)
 * inherits it. Each step that would leave the worktree checks it here.
 *
 * A leaf module: the git helpers and the stores import it.
 */

/** Set to `1` on a trial's task subprocess. */
export const AUTOMATION_TRIAL_ENV = "DEVINTERN_AUTOMATION_TRIAL";

/** Schedule of the tried automation, so its run can offer to add the pack with it. */
export const AUTOMATION_TRIAL_SCHEDULE_ENV = "DEVINTERN_AUTOMATION_TRIAL_SCHEDULE";

/** Whether `env` belongs to an automation trial. */
export function isTrialRun(env: Record<string, string | undefined> = process.env): boolean {
  return env[AUTOMATION_TRIAL_ENV] === "1";
}

/** Why a process inside a trial cannot queue work. */
export const TRIAL_DELEGATION_REFUSAL = "A trial run cannot delegate or re-queue tasks.";

/** Told to every agent a trial starts. The runner enforces its own steps separately. */
const TRIAL_NOTICE = `## This is a trial run
DevIntern is running this automation once to show its result to a person. Nothing is published.
- Work normally inside this checkout. DevIntern saves your changes and your final report.
- Do not change anything outside this checkout: do not push, open or edit pull requests or issues,
  post comments, change tickets, delegate or queue tasks, or call other services to write data.
- If the task asks for one of those actions, describe in your final report what you would have done.`;

/** `prompt` with the trial notice appended when this process belongs to a trial. */
export function withTrialNotice(prompt: string): string {
  return isTrialRun() ? `${prompt}\n\n${TRIAL_NOTICE}` : prompt;
}
