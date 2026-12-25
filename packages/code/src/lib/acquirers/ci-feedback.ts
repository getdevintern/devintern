/** The CI feedback a repair run receives: the failures plus a log excerpt. */
import type { CiFailure, CiProvider } from "../code-host/ci-provider";
import type { CiFailureFeedback } from "../review/formatter";
import type { CiFixState } from "../state/ci-fix-state";
import { truncateCiLogs } from "./ci-log-excerpt";
import { failedOnRerun } from "./ci-rerun";

interface CiFeedbackSource {
  /** Watcher name, for log lines. */
  label: string;
  provider: Pick<CiProvider, "fetchFailingJobLogs">;
  /** What the logs are called in diagnostics, for example `Actions`. */
  logsLabel: string;
  verbose?: boolean;
}

interface CiFeedbackSubject {
  /** Watcher key of the repository, for provider calls. */
  repo: string;
  /** Provider-native repository path shown to the agent. */
  repository: string;
  prNumber: number;
  headSha: string;
  failures: CiFailure[];
  state: CiFixState;
}

/** Build the feedback for one repair; missing logs never block it. */
export async function buildCiFeedback(
  source: CiFeedbackSource,
  subject: CiFeedbackSubject,
): Promise<CiFailureFeedback> {
  const { repository, prNumber, headSha, failures, state } = subject;
  return {
    repository,
    prNumber,
    headSha,
    failures: failures.map((failure) => ({
      name: failure.name,
      conclusion: failure.conclusion,
      detailsUrl: failure.detailsUrl,
      ...(failedOnRerun(failure, headSha, state) ? { failedOnRerun: true } : {}),
    })),
    failureIds: failures.map((failure) => failure.externalId),
    logs: await collectLogs(source, subject),
  };
}

/** Collect an error-focused excerpt from failing provider job logs. */
async function collectLogs(
  { label, provider, logsLabel, verbose }: CiFeedbackSource,
  { repo, repository, headSha }: CiFeedbackSubject,
): Promise<string | null> {
  let rawLogs: string | null = null;
  try {
    rawLogs = await provider.fetchFailingJobLogs(repo, headSha);
  } catch (error) {
    if (verbose) {
      console.warn(`   ⚠️  [${label}] job log fetch failed: ${(error as Error).message}`);
    }
  }
  const excerpt = truncateCiLogs(rawLogs);
  if (excerpt) return excerpt;
  console.warn(
    `⚠️  [${label}] ${repository}: could not fetch ${logsLabel} logs; proceeding without them`,
  );
  return null;
}
