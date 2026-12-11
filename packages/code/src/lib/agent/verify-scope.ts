/**
 * Requirements this repository cannot satisfy.
 *
 * A ticket can span several repositories or include operational work. Verify
 * judges it against one repository's diff, so without this split it blocks on
 * parts no repair round can deliver, and the run escalates even when the
 * in-repo part is complete.
 *
 * The verifier claims a finding is out of repo; the claim counts only when it
 * quotes a file as it exists on the base branch. A missing diff hunk proves
 * nothing, and reading the base revision keeps the implementer from writing its
 * own excuse. Any claim that fails the check stays an ordinary finding.
 */
import { execFileSync } from "child_process";
import type { ReviewFeedbackItem } from "../../types/auto-review";

const NEEDS = {
  "other-repository": "needs another repository",
  "human-action": "needs a human action",
} as const;

/** A requirement that has to be completed outside this repository. */
export interface RemainingWorkItem {
  requirement: string;
  needs: keyof typeof NEEDS;
  /** What someone has to do, as the verifier suggested it. */
  nextStep: string;
  /** The base-branch passage showing why it cannot be done here. */
  evidence: { file: string; quote: string };
}

/** Reads a repository file as of the base branch; `undefined` when absent. */
export type ReadBaseFile = (path: string) => string | undefined;

/** Shorter quotes ("the API") match almost any file and show nothing. */
const MIN_QUOTE_LENGTH = 20;

/** Appended to every verify prompt, custom ones included. */
export const OUT_OF_REPO_NOTE = `Some requirements cannot be satisfied by any change to this repository: the code they need lives in another repository, or they are operational work a person has to do (such as changing settings in an external console). Report such a requirement as an item with its normal priority and add "outOfRepo":{"needs":"other-repository|human-action","file":"path of a repository file","quote":"exact text copied from that file"}. The quoted text must itself show that the work happens outside this repository, for example documentation saying the component lives elsewhere. The file is read from the base branch, so text added by this diff does not count. A requirement missing from the diff is not evidence, and neither is the task description: when you have no such quote, or any part of the requirement can be done here, omit outOfRepo and report the gap as usual. Report the in-repository part of a mixed requirement as its own item without outOfRepo. Items with a valid outOfRepo do not prevent approval.`;

function isNeeds(value: unknown): value is RemainingWorkItem["needs"] {
  return typeof value === "string" && Object.hasOwn(NEEDS, value);
}

/** Single line without HTML comments, so it cannot forge headings or report markers. */
function oneLine(text: string): string {
  return text
    .replace(/<!--|-->/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The finding as remaining work, or `undefined` when its claim does not hold up. */
function parseRemainingWork(
  item: ReviewFeedbackItem,
  readBaseFile: ReadBaseFile,
): RemainingWorkItem | undefined {
  const claim = item.outOfRepo;
  if (!claim || typeof claim !== "object") return undefined;
  const { needs, file, quote } = claim as Record<string, unknown>;
  if (!isNeeds(needs) || typeof file !== "string" || typeof quote !== "string") return undefined;
  const wanted = collapseWhitespace(quote);
  if (wanted.length < MIN_QUOTE_LENGTH) return undefined;
  const content = readBaseFile(file);
  if (content === undefined || !collapseWhitespace(content).includes(wanted)) return undefined;
  return {
    requirement: oneLine(item.issue),
    needs,
    nextStep: oneLine(item.suggestion),
    evidence: { file: oneLine(file), quote: oneLine(wanted) },
  };
}

/**
 * Split findings into those this repository must still address and remaining
 * work with verified evidence that it belongs elsewhere.
 */
export function partitionByRepoScope(
  items: readonly ReviewFeedbackItem[],
  readBaseFile: ReadBaseFile,
): { inRepo: ReviewFeedbackItem[]; remaining: RemainingWorkItem[] } {
  const inRepo: ReviewFeedbackItem[] = [];
  const remaining: RemainingWorkItem[] = [];
  for (const item of items) {
    const work = parseRemainingWork(item, readBaseFile);
    if (work) {
      remaining.push(work);
      continue;
    }
    if (item.outOfRepo) {
      console.warn(
        `⚠️  Treating a finding as in scope: its out-of-repository evidence was not found on the base branch (${oneLine(item.issue)})`,
      );
    }
    inRepo.push(item);
  }
  return { inRepo, remaining };
}

/** Read `path` from `origin/<baseBranch>`, which the diff step has already fetched. */
export function readBaseBranchFile(
  baseBranch: string,
  path: string,
  workingDir: string,
): string | undefined {
  const ref = `refs/remotes/origin/${baseBranch.replace(/^origin\//, "")}`;
  try {
    return execFileSync("git", ["cat-file", "blob", `${ref}:${path.replace(/^\.\//, "")}`], {
      cwd: workingDir,
      encoding: "utf8",
      stdio: "pipe",
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/** One line naming a remaining requirement and what it needs. */
export function describeRemainingWork(item: RemainingWorkItem): string {
  return `${item.requirement} (${NEEDS[item.needs]})`;
}

/**
 * The requirements listed in a remaining-work section, one line each, without
 * their next step and evidence. A section without a list is returned whole.
 */
export function remainingRequirements(section: string): string[] {
  const items = section.split("\n").flatMap((line) => /^[-*+]\s+(.+)/.exec(line)?.[1].trim() ?? []);
  if (items.length > 0) return items;
  return section.trim() ? [collapseWhitespace(section)] : [];
}

/** Markdown body of the remaining-work section in the PR body and run report. */
export function renderRemainingWork(items: readonly RemainingWorkItem[]): string {
  const list = items.map(
    (item) =>
      `- ${describeRemainingWork(item)}\n  - Next step: ${item.nextStep}\n  - Evidence: ${item.evidence.file} says "${item.evidence.quote}"`,
  );
  return `This task is not fully resolved. These requirements cannot be met in this repository:\n\n${list.join("\n")}`;
}
