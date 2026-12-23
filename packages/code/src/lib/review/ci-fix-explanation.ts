/**
 * The CI fix agent's explanation for making no change.
 *
 * The repair subprocess stores the agent's final answer on its run, and the
 * worker's watcher reads it back for the exhausted-attempts comment. The text
 * is agent output influenced by untrusted CI logs and ends up where others can
 * read it, so it is cleaned before it is stored.
 */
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
}

/**
 * Make agent output safe to store and post: no terminal control sequences,
 * credentials, live `@` mentions, or HTML comments (which could forge a
 * `<!-- devintern:... -->` marker), and bounded in length.
 *
 * @returns The cleaned text, or undefined when nothing is left
 */
export function cleanAgentExplanation(answer: string): string | undefined {
  const plain = stripAnsi(answer.replace(/\r\n?/g, "\n"))
    // oxlint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "");
  const text = redactSecrets(plain).trim().replace(/@/g, "@\u200b").replace(/<!--/g, "<\u200b!--");
  if (!text) return undefined;
  return text.length > MAX_EXPLANATION_CHARS
    ? `${text.slice(0, MAX_EXPLANATION_CHARS).trimEnd()}…`
    : text;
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
 */
export function recordNoChangeExplanation(headSha: string, answer: string | undefined): void {
  const report = cleanAgentExplanation(answer ?? "");
  if (!report) return;
  const detail: NoChangeDetail = { noChangeHeadSha: headSha, report };
  recordRunStage("implementation", {
    status: "skipped",
    summary: "agent made no change and explained why",
    detail,
  });
}

/** The explanation in a stage detail, when it is one for this head commit. */
function explanationForHead(detail: string | undefined, headSha: string): string | undefined {
  if (!detail) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { noChangeHeadSha, report } = parsed as Partial<Record<keyof NoChangeDetail, unknown>>;
  return noChangeHeadSha === headSha && typeof report === "string" && report ? report : undefined;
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
  const runs = store
    .listRuns({ origin: "ci_fix", limit: 1_000 })
    .filter((run) => run.repo === repo && run.prNumber === prNumber);
  for (const run of runs) {
    for (const stage of store.listStages(run.id)) {
      const explanation = explanationForHead(stage.detail, headSha);
      if (explanation) return explanation;
    }
  }
  return undefined;
}
