/**
 * The signals a pack can name in `usefulWhen`: facts about a repository that
 * make the pack worth suggesting. Each is read from the files of its checkout or
 * from the stored numbers of its code host, and prefers missing a case over a
 * wrong suggestion.
 */

import type { CheckoutFiles } from "./checkout-files";
import {
  CI_WINDOW_DAYS,
  MIN_FAILED_COMMITS,
  MIN_PASSED_ON_RERUN,
  MIN_REVIEWS,
  REVIEW_WINDOW_DAYS,
} from "./host-activity";
import type { HostActivity } from "./host-activity";

/**
 * Lockfiles at the repository root that an audit tool of their ecosystem reads.
 * The first one found is named.
 */
const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "package-lock.json",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "pdm.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "packages.lock.json",
  "gradle.lockfile",
  "mix.lock",
  "pubspec.lock",
] as const;

/** Directories code hosts and Renovate read configuration from. */
const HOST_DIRS = [".github", ".gitlab", ".gitea", ".forgejo", ".azuredevops"];
const UPDATE_TOOL_NAME = /renovate|dependabot/i;
/** Configuration of other services that watch dependencies. */
const OTHER_UPDATE_TOOLS: ReadonlySet<string> = new Set([
  ".snyk",
  ".pyup.yml",
  ".depfu.yml",
  ".scala-steward.conf",
  ".whitesource",
  "updatecli.d",
]);

/** Whether anything in the checkout configures (or mentions by file name) an update tool. */
function hasUpdateTool(files: CheckoutFiles): boolean {
  const isTool = ({ name }: { name: string }) =>
    UPDATE_TOOL_NAME.test(name) || OTHER_UPDATE_TOOLS.has(name);
  const dirs = ["", ...HOST_DIRS.flatMap((dir) => [dir, `${dir}/workflows`])];
  if (dirs.some((dir) => files.list(dir).some(isTool))) return true;
  // Renovate also reads a `renovate` key of package.json.
  const manifest: unknown = JSON.parse(files.read("package.json") ?? "{}");
  return typeof manifest === "object" && manifest !== null && "renovate" in manifest;
}

function unwatchedLockfile(files: CheckoutFiles): string | null {
  const lockfile = LOCKFILES.find((name) => files.hasContent(name) && !files.ignored(name));
  if (!lockfile || hasUpdateTool(files)) return null;
  return `a ${lockfile} and no Dependabot or Renovate configuration`;
}

const DOCS_DIRS = ["docs", "doc", "documentation"];
/** Pages that make a documentation set. */
const MIN_DOCS_PAGES = 5;
const MAX_DOCS_DEPTH = 5;
const MAX_DOCS_ENTRIES = 2000;
const PAGE = /\.(md|mdx|markdown)$/i;
/** Every project has these; they do not make a documentation set. */
const PROJECT_FILE =
  /^(readme|changelog|history|license|contributing|code_of_conduct|security|support)\./i;
/** Records of a moment, which later changes do not make false, and other people's docs. */
const RECORDS_DIR =
  /^(\..*|_.*|adrs?|decisions|rfcs?|archived?|changelogs?|release-notes|node_modules|vendor)$/i;

function hasDocsPages(files: CheckoutFiles, folder: string): boolean {
  const pending = [{ path: folder, depth: 1 }];
  let pages = 0;
  let visited = 0;
  for (let dir = pending.shift(); dir; dir = pending.shift()) {
    for (const entry of files.list(dir.path)) {
      if (++visited > MAX_DOCS_ENTRIES) return false;
      const path = `${dir.path}/${entry.name}`;
      if (entry.isDirectory()) {
        const skip = dir.depth >= MAX_DOCS_DEPTH || RECORDS_DIR.test(entry.name);
        if (!skip && !files.ignored(path)) pending.push({ path, depth: dir.depth + 1 });
      } else if (entry.isFile() && PAGE.test(entry.name) && !PROJECT_FILE.test(entry.name)) {
        if (!files.ignored(path) && ++pages >= MIN_DOCS_PAGES) return true;
      }
    }
  }
  return false;
}

function documentationSet(files: CheckoutFiles): string | null {
  const root = files.list("");
  const folder = DOCS_DIRS.find(
    (name) =>
      root.some((entry) => entry.name === name && entry.isDirectory()) &&
      !files.ignored(name) &&
      hasDocsPages(files, name),
  );
  return folder ? `at least ${MIN_DOCS_PAGES} Markdown pages under ${folder}/` : null;
}

/** What is known about a repository; a part that could not be read is absent. */
export interface SignalSources {
  files?: CheckoutFiles;
  host?: HostActivity;
}

function fromFiles(evidence: (files: CheckoutFiles) => string | null) {
  return ({ files }: SignalSources) => {
    if (!files) throw new Error("no checkout");
    return evidence(files);
  };
}

function fromHost<K extends keyof HostActivity>(
  key: K,
  evidence: (value: NonNullable<HostActivity[K]>) => string | null,
) {
  return ({ host }: SignalSources) => {
    const value = host?.[key];
    if (value === undefined || value === null) throw new Error(`${key} is unknown`);
    return evidence(value);
  };
}

/**
 * Signal id → its evidence, worded to follow "<repo> has"; null when it does
 * not hold. The text names files from the lists above and counts, never
 * repository content. One that cannot tell throws.
 */
const SIGNALS = {
  "lockfile-without-update-tool": fromFiles(unwatchedLockfile),
  "documentation-set": fromFiles(documentationSet),
  "default-branch-often-red": fromHost("ci", ({ failedCommits, commits }) =>
    failedCommits >= MIN_FAILED_COMMITS
      ? `CI failures on ${failedCommits} of the ${commits} most recent commits tested on its default branch`
      : null,
  ),
  "runs-pass-on-rerun": fromHost("passedOnRerun", (runs) =>
    runs >= MIN_PASSED_ON_RERUN
      ? `at least ${runs} CI runs from the last ${CI_WINDOW_DAYS} days that failed and then passed when re-run on the same commit`
      : null,
  ),
  "frequent-review-comments": fromHost("reviews", ({ comments, changes }) =>
    comments >= MIN_REVIEWS.comments && changes >= MIN_REVIEWS.changes
      ? `at least ${comments} review comments from people on ${changes} pull requests merged in the last ${REVIEW_WINDOW_DAYS} days`
      : null,
  ),
} satisfies Record<string, (sources: SignalSources) => string | null>;

export type SignalId = keyof typeof SIGNALS;

export const SIGNAL_IDS = Object.keys(SIGNALS) as SignalId[];

export function isSignalId(value: unknown): value is SignalId {
  return typeof value === "string" && Object.hasOwn(SIGNALS, value);
}

/** The evidence of a signal; null when it does not hold, undefined when that cannot be told. */
export function signalEvidence(id: SignalId, sources: SignalSources): string | null | undefined {
  try {
    return SIGNALS[id](sources);
  } catch {
    return undefined;
  }
}
