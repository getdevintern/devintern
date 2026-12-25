/**
 * The CI fix agent's explanation for making no change.
 *
 * The repair subprocess stores the agent's final answer on its run, and the
 * worker's watcher reads it back for the exhausted-attempts comment. The text
 * is agent output influenced by untrusted CI logs and ends up where others can
 * read it, so it is cleaned before it is stored.
 */
import { extractImplementationSummary } from "../agent/implementation-summary";
import { redactSecrets, stripAnsi } from "../observability/worker-logs";
import { recordRunStage } from "../state/run-recorder";
import type { RunStore } from "../state/run-recorder";

const MAX_EXPLANATION_CHARS = 1_500;

/** The part of a CI-fix run's `implementation` stage detail that is read back. */
interface NoChangeDetail {
  /** Head commit the agent looked at. */
  noChangeHeadSha: string;
  /** Cleaned final answer; the dashboard renders `report` as Markdown. */
  report: string;
  /** Watcher ids of the CI results the agent looked at. */
  noChangeFailureIds?: string[];
}

/**
 * Make agent output safe to store and post: no terminal control sequences,
 * credentials, live `@` mentions, or HTML comments (which could forge a
 * `<!-- devintern:... -->` marker), and bounded in length. Only the marked
 * final block is kept when there is one, and a long text loses its start: the
 * conclusion and next step come last.
 *
 * @returns The cleaned text, or undefined when nothing is left
 */
export function cleanAgentExplanation(answer: string): string | undefined {
  const plain = stripAnsi(answer.replace(/\r\n?/g, "\n"))
    // oxlint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "");
  const text = keepEnd(redactSecrets(extractImplementationSummary(plain)).trim());
  if (!text) return undefined;
  // After the cut, so it can never separate a neutralizer from what it guards.
  return text.replace(/@/g, "@\u200b").replace(/<!--/g, "<\u200b!--");
}

/** The last {@link MAX_EXPLANATION_CHARS}, starting on a whole line where one is near. */
function keepEnd(text: string): string {
  if (text.length <= MAX_EXPLANATION_CHARS) return text;
  const cut = text.length - MAX_EXPLANATION_CHARS;
  let tail = text.slice(cut);
  const newline = tail.indexOf("\n");
  if (text[cut - 1] !== "\n" && newline >= 0 && newline < MAX_EXPLANATION_CHARS / 2) {
    tail = tail.slice(newline + 1);
  }
  return `…${tail.trimStart()}`;
}

/** Every line quoted, so the text's Markdown cannot break out of its section. */
export function quoteExplanation(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

/**
 * Keep the agent's final answer with the current run (best effort).
 *
 * @param headSha - Head commit the failing checks ran on
 * @param answer - The agent's stdout; never the combined output, which can echo the prompt
 * @param failureIds - Watcher ids of the CI results the agent was given
 */
export function recordNoChangeExplanation(
  headSha: string,
  answer: string | undefined,
  failureIds?: string[],
): void {
  const report = cleanAgentExplanation(answer ?? "");
  if (!report) return;
  const detail: NoChangeDetail = {
    noChangeHeadSha: headSha,
    report,
    ...(failureIds ? { noChangeFailureIds: failureIds } : {}),
  };
  recordRunStage("implementation", {
    status: "skipped",
    summary: "agent made no change and explained why",
    detail,
  });
}

/** The no-change detail in a stage detail, when it is one for this head commit. */
function noChangeForHead(detail: string | undefined, headSha: string): NoChangeDetail | undefined {
  if (!detail) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { noChangeHeadSha, report, noChangeFailureIds } = parsed as Partial<
    Record<keyof NoChangeDetail, unknown>
  >;
  if (noChangeHeadSha !== headSha || typeof report !== "string" || !report) return undefined;
  return {
    noChangeHeadSha: headSha,
    report,
    noChangeFailureIds: Array.isArray(noChangeFailureIds)
      ? noChangeFailureIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/**
 * Walk the no-change details of this PR/MR's CI-fix runs on one head commit.
 *
 * @yields Details, latest run first
 */
function* noChangeDetails(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): Generator<NoChangeDetail> {
  const runs = store
    .listRuns({ origin: "ci_fix", limit: 1_000 })
    .filter((run) => run.repo === repo && run.prNumber === prNumber);
  for (const run of runs) {
    for (const stage of store.listStages(run.id)) {
      const detail = noChangeForHead(stage.detail, headSha);
      if (detail) yield detail;
    }
  }
}

/**
 * Explanation from the latest CI-fix run on this PR/MR that made no change on
 * this head commit.
 *
 * @param store - Run store shared with the repair subprocess
 * @param repo - Repository slug (GitLab: project path) stored on the run
 */
export function latestNoChangeExplanation(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): string | undefined {
  for (const detail of noChangeDetails(store, repo, prNumber, headSha)) return detail.report;
  return undefined;
}

/**
 * Ids of the CI results on this head commit for which a repair already
 * concluded, with an explanation, that no code change is right.
 *
 * @param repo - Repository slug (GitLab: project path) stored on the run
 */
export function explainedCiFailureIds(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): Set<string> {
  const ids = new Set<string>();
  for (const detail of noChangeDetails(store, repo, prNumber, headSha)) {
    for (const id of detail.noChangeFailureIds ?? []) ids.add(id);
  }
  return ids;
}
