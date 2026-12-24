/** The comment the CI watcher posts when it stops retrying a PR's repairs. */
import { quoteExplanation } from "../review/ci-fix-explanation";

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
  const body = formatComment(params);
  try {
    await params.postComment(body);
    console.log(
      `📣 [${params.source}] ${params.change}: posted escalation comment after ` +
        `${params.attempts} failed attempt(s)`,
    );
  } catch (error) {
    console.warn(
      `⚠️  [${params.source}] could not post escalation comment on ${params.change}: ` +
        `${(error as Error).message}`,
    );
  }
}
