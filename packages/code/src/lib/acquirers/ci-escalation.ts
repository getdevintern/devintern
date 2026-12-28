/** The comment the CI watcher posts when it stops retrying a PR's repairs. */
import { quoteExplanation } from "../review/agent-text";

interface CiEscalation {
  /** Watcher name, for log lines. */
  source: string;
  /** Display reference of the PR/MR, for log lines. */
  change: string;
  /** Names of the checks that are still failing. */
  failureNames: string[];
  /** Repairs that ran before giving up. */
  attempts: number;
  /** The checks failed again when their jobs were re-run on the same commit. */
  failedOnRerun?: boolean;
  /** Provider-specific recovery sentence. */
  recoveryText?: string;
  /**
   * Reads the cleaned explanation of the latest repair that made no change on
   * the failing head. Best effort: a failure here never blocks the comment.
   */
  readExplanation: () => string | undefined;
  postComment: (body: string) => Promise<void>;
}

/** The exhausted-attempts comment, with the agent's assessment when there is one. */
function formatComment(params: CiEscalation): string {
  let explanation: string | undefined;
  try {
    explanation = params.readExplanation();
  } catch (error) {
    console.warn(
      `⚠️  [${params.source}] could not read the CI fix explanation for ${params.change}: ` +
        `${(error as Error).message}`,
    );
  }
  const names = params.failureNames.map((name) => `- ${name}`).join("\n");
  return (
    "⚠️ I could not fix the following CI failure(s) automatically after " +
    `${params.attempts} attempt(s):\n\n${names}\n\n` +
    (explanation
      ? "The agent's assessment, from its latest attempt that made no change:\n\n" +
        `${quoteExplanation(explanation)}\n\n`
      : "") +
    (params.failedOnRerun
      ? "I also re-ran the failed job(s) once on the same commit, and they failed again.\n\n"
      : "") +
    "I have stopped retrying to avoid churn. " +
    (params.recoveryText ?? "Push a new commit (or mention me) and I will take another look.") +
    (explanation && !params.failedOnRerun ? " Re-running the failed job is also an option." : "")
  );
}

/** Post the give-up comment; a failed post is logged, never thrown. */
export async function postCiEscalation(params: CiEscalation): Promise<void> {
  await post(params, formatComment(params), `after ${params.attempts} failed attempt(s)`);
}

interface BaseFailureEscalation extends Pick<
  CiEscalation,
  "source" | "change" | "failureNames" | "postComment"
> {
  /** The failing base branch, and the commit last seen with the failure. */
  baseRef: string;
  baseSha?: string;
  /** How long the repair waited for the base branch. */
  heldHours: number;
}

/** Hand over a PR whose base branch kept failing; no repair was the PR's to make. */
export async function postBaseFailureEscalation(params: BaseFailureEscalation): Promise<void> {
  const { baseRef, baseSha, heldHours } = params;
  const names = params.failureNames.map((name) => `- ${name}`).join("\n");
  const commit = baseSha ? ` (last seen at ${baseSha.slice(0, 7)})` : "";
  const body =
    `⚠️ The base branch \`${baseRef}\` is failing${commit}, and this PR fails the same ` +
    `check(s) for the same reason:\n\n${names}\n\n` +
    `I waited ${heldHours} hours for \`${baseRef}\` to be fixed and did not change this PR, ` +
    `because the failure does not come from it. Fix \`${baseRef}\`, then update this branch ` +
    "(or push a new commit) and I will take another look.";
  await post(params, body, `because the base branch ${baseRef} keeps failing`);
}

async function post(
  { source, change, postComment }: Pick<CiEscalation, "source" | "change" | "postComment">,
  body: string,
  reason: string,
): Promise<void> {
  try {
    await postComment(body);
    console.log(`📣 [${source}] ${change}: posted escalation comment ${reason}`);
  } catch (error) {
    console.warn(
      `⚠️  [${source}] could not post escalation comment on ${change}: ${(error as Error).message}`,
    );
  }
}
