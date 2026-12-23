import {
  PROBE_TIMEOUT_MS,
  condenseMessage,
  describeGitHubTokenProblem,
  withTimeout,
} from "@devintern/task-trackers";
import type { EnvPromptStep } from "./scaffold";

type PromptFn = (question: string) => Promise<string>;
type LogFn = (message: string) => void;
type ProbeFn = (trackerId: string, env: Record<string, string>) => Promise<void>;

/**
 * Offer the `GITHUB_TOKEN` exported in the shell for the GitHub tracker's
 * token step. The token is probed first and never printed; a rejected token
 * is explained in one line and the hidden prompt takes over.
 *
 * @returns true when the token was accepted and written into `values`
 */
export async function reuseExportedGitHubToken(options: {
  values: Record<string, string>;
  stepDefaults?: Record<string, string>;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
}): Promise<boolean> {
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token || options.values.GITHUB_TOKEN) return false;
  const repoSlug =
    options.values.GITHUB_REPO || options.stepDefaults?.GITHUB_REPO || process.env.GITHUB_REPO;
  const env: Record<string, string> = { GITHUB_TOKEN: token };
  if (repoSlug) env.GITHUB_REPO = repoSlug;
  try {
    await withTimeout(options.probe("github", env), PROBE_TIMEOUT_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = describeGitHubTokenProblem(message, repoSlug)?.text ?? condenseMessage(message);
    options.log(`⚠️  Not using GITHUB_TOKEN from your environment: ${reason}`);
    return false;
  }
  const answer = (await options.prompt("Use GITHUB_TOKEN from your environment? [Y/n]: "))
    .trim()
    .toLowerCase();
  if (answer === "n" || answer === "no") return false;
  options.values.GITHUB_TOKEN = token;
  options.log("🔑 Using GITHUB_TOKEN from your environment.");
  return true;
}

/**
 * Make an exported `GITLAB_TOKEN` the Enter default of the GitLab token step.
 * The connection check that follows validates it.
 */
export function withExportedGitLabToken(steps: EnvPromptStep[]): EnvPromptStep[] {
  const token = process.env.GITLAB_TOKEN?.trim();
  if (!token) return steps;
  return steps.map((step) =>
    step.key === "GITLAB_TOKEN" && !step.defaultValue
      ? {
          ...step,
          defaultValue: token,
          label: `${step.label} (Enter to use GITLAB_TOKEN from your environment)`,
        }
      : step,
  );
}
