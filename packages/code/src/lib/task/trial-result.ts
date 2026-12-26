/**
 * What an automation trial leaves behind: its diff and its report, stored as
 * run artifacts so both outlive the worktree. Recorded however the run ends,
 * since a trial that failed halfway is worth reading too.
 */

import { spawnSync } from "child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { findImplementationReport } from "../agent/implementation-report";
import { RunArtifactRegistry } from "../artifacts/registry";
import { MAX_ARTIFACT_TEXT_BYTES } from "../artifacts/store";
import { runContext } from "../cli/context";
import { taskOutputDir } from "../config/output-dir";
import { redactSecrets, stripAnsi } from "../observability/worker-logs";
import { getActiveRunContext } from "../state/run-recorder";
import { Utils } from "../utils";
import { stageWorkTreeChanges } from "../utils/git-stage";
import { writeSecretFile } from "../utils/secret-file";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { countDiffFiles, redactDiff } from "./diff-redaction";
import { isSecretLikePath } from "./secret-paths";

/** Artifact key of a trial's diff. */
export const TRIAL_DIFF_KEY = "trial-diff";
/** Artifact key of a trial's report. */
export const TRIAL_REPORT_KEY = "trial-report";

/** Room left for the notes around the text, so the artifact stays small enough to preview. */
const MAX_TRIAL_TEXT_BYTES = MAX_ARTIFACT_TEXT_BYTES - 32 * 1024;
/** Largest diff read from git; anything longer is cut far below this anyway. */
const MAX_GIT_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_WITHHELD_LISTED = 50;

/** Where the running trial started; one trial per process. */
let capture: { base?: string; startedAt: number } | undefined;

/**
 * Note the commit the trial starts from, once its branch is checked out: the
 * target branch's fork point for a run with a branch of its own (an attempt
 * that took over from another harness inherits commits), else `HEAD`.
 */
export async function beginTrialCapture(targetBranch: string): Promise<void> {
  const startedAt = Date.now();
  // Without a repository the run works in the workspace home, which may be
  // under version control itself; its files are not the trial's result.
  if (!process.env[WORKSPACE_REPO_ENV]) {
    capture = { startedAt };
    return;
  }
  const target = targetBranch.replace(/^origin\//, "");
  const fork = runContext.options?.git
    ? await Utils.executeGitCommand(["merge-base", "HEAD", `refs/remotes/origin/${target}`])
    : undefined;
  const base = fork?.success
    ? fork
    : await Utils.executeGitCommand(["rev-parse", "--verify", "HEAD"]);
  capture = { startedAt, ...(base.success ? { base: base.output.trim() } : {}) };
}

interface CutText {
  text: string;
  /** Set when lines were left out. */
  cut: boolean;
}

/** Redact `text`, then keep whole lines up to `maxBytes`. Redacting first keeps a cut secret out. */
export function redactAndCut(
  text: string,
  maxBytes = MAX_TRIAL_TEXT_BYTES,
  redact = redactSecrets,
): CutText {
  const clean = redact(stripAnsi(text));
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.length <= maxBytes) return { text: clean, cut: false };
  const lineEnd = bytes.lastIndexOf(0x0a, maxBytes - 1);
  // One line longer than the limit: cut inside it, never inside a character.
  let end = lineEnd >= 0 ? lineEnd + 1 : maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/** Everything a worktree changed since a commit, ready to store. */
export type TrialDiff =
  | { ok: true; text: string; cut: boolean; files: number }
  | { ok: false; error: string };

/**
 * Diff the worktree against `base`: commits, uncommitted changes and new
 * files. Reads through a copy of the index, so the worktree is left as it is.
 * Files that commonly hold credentials are named but their content is left out.
 *
 * @param cwd - Any directory inside the worktree
 */
export function readTrialDiff(cwd: string, base: string, maxBytes?: number): TrialDiff {
  const scratch = mkdtempSync(join(tmpdir(), "devintern-trial-diff-"));
  try {
    const indexFile = join(scratch, "index");
    const located = spawnSync("git", ["rev-parse", "--show-toplevel", "--git-path", "index"], {
      cwd,
      encoding: "utf8",
    });
    if (located.status !== 0) return { ok: false, error: located.stderr.trim() };
    const [root = cwd, index = ""] = located.stdout.trim().split("\n");
    const source = resolve(cwd, index);
    if (existsSync(source)) copyFileSync(source, indexFile);

    const skipped = new Set<string>();
    const staged = stageWorkTreeChanges(root, {
      indexFile,
      skip: (path) => isSecretLikePath(path) && Boolean(skipped.add(path)),
    });
    if (!staged.success) return { ok: false, error: staged.error?.trim() ?? "git add failed" };

    const diff = (args: string[]) =>
      spawnSync(
        "git",
        [
          // The dashboard reads the paths back: keep a person's git config out of them.
          "-c",
          "core.quotePath=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--cached",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          ...args,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, GIT_INDEX_FILE: indexFile },
          maxBuffer: MAX_GIT_DIFF_BYTES,
        },
      );
    const listed = diff(["--name-only", "--no-renames", "-z", base]);
    if (listed.status !== 0) return { ok: false, error: listed.stderr.trim() || "git diff failed" };
    const changed = listed.stdout.split("\0").filter((path) => path !== "");
    for (const path of changed.filter(isSecretLikePath)) skipped.add(path);

    const excluded = [...skipped].map((path) => `:(top,exclude,literal)${path}`);
    const patch = diff([base, "--", ":/", ...excluded]);
    // Past the buffer git is stopped and the output so far is kept.
    const overflow = patch.error !== undefined && "code" in patch.error;
    if (patch.status !== 0 && !(overflow && patch.stdout)) {
      return {
        ok: false,
        error: patch.stderr?.trim() || patch.error?.message || "git diff failed",
      };
    }
    const body = redactAndCut(patch.stdout, maxBytes, redactDiff);
    return {
      ok: true,
      text: body.text,
      cut: body.cut || overflow,
      files: countFiles({ text: patch.stdout, overflow }, changed, skipped),
      ...withheldNote(body.text, [...skipped]),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Changed files as the diff lists them: a rename is one file there, two in
 * `changed`. Without a whole patch, `changed` is the best count there is.
 */
function countFiles(
  patch: { text: string; overflow: boolean },
  changed: string[],
  skipped: Set<string>,
): number {
  return patch.overflow
    ? new Set([...changed, ...skipped]).size
    : countDiffFiles(patch.text) + skipped.size;
}

/** The diff text preceded by the names of the files left out of it. */
function withheldNote(text: string, withheld: string[]): { text?: string } {
  if (withheld.length === 0) return {};
  const more = withheld.length - MAX_WITHHELD_LISTED;
  const lines = [
    "Changed, content not shown because the file may hold credentials:",
    ...withheld.slice(0, MAX_WITHHELD_LISTED).map((path) => `  ${path}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
  ];
  return { text: `${lines.join("\n")}\n\n${text}` };
}

/**
 * Title and file content of the diff artifact. The dashboard's run page parses
 * the content (`packages/dashboard-ui/src/lib/trial-diff.ts`): change the
 * sentences around the diff in both places.
 */
export function describeTrialDiff(diff: TrialDiff): { title: string; content: string } {
  if (!diff.ok) {
    const error = redactSecrets(diff.error);
    return {
      title: "Trial diff (not available)",
      content: `The diff could not be read: ${error}\n`,
    };
  }
  if (diff.files === 0) {
    return { title: "Trial diff (no changes)", content: "The trial changed no files.\n" };
  }
  const files = `${diff.files} file${diff.files === 1 ? "" : "s"}`;
  if (!diff.cut) {
    // Counted before redaction, so the run page can tell when it misses a file.
    return {
      title: `Trial diff (${files})`,
      content: `[The trial changed ${files}.]\n\n${diff.text}`,
    };
  }
  const notice = `[This diff was cut: it is too large to keep whole. The trial changed ${files}.]`;
  return {
    title: `Trial diff (${files}, cut)`,
    content: `${notice}\n\n${diff.text.trimEnd()}\n\n${notice}\n`,
  };
}

/** The agent's report, ready to store. */
function trialReport(path: string): string {
  const report = redactAndCut(readFileSync(path, "utf8"));
  return report.cut
    ? `${report.text.trimEnd()}\n\n[This report was cut: it is too large to keep whole.]\n`
    : report.text;
}

/**
 * Store the active trial's diff and report as run artifacts. Best-effort: a
 * failure is logged and never changes how the run ends.
 */
export async function recordTrialResult(): Promise<void> {
  const taskKey = getActiveRunContext()?.taskKey;
  const started = capture;
  capture = undefined;
  if (!taskKey || !started) return;
  try {
    const cwd = process.cwd();
    const outputDir = taskOutputDir(taskKey);
    mkdirSync(outputDir, { recursive: true });
    const artifacts = new RunArtifactRegistry(cwd, outputDir);
    artifacts.beginStep("trial", 1);

    const report = findImplementationReport(outputDir, started.startedAt).path;
    if (report) {
      const path = join(outputDir, "trial-report.md");
      writeSecretFile(path, trialReport(report));
      await artifacts.addFile({
        key: TRIAL_REPORT_KEY,
        path,
        title: "Trial report",
        kind: "report",
        mediaType: "text/markdown",
      });
    }
    // No commit to compare with: the automation has no repository.
    if (started.base) {
      const { title, content } = describeTrialDiff(readTrialDiff(cwd, started.base));
      const path = join(outputDir, "trial.diff");
      writeSecretFile(path, content);
      await artifacts.addFile({
        key: TRIAL_DIFF_KEY,
        path,
        title,
        kind: "report",
        mediaType: "text/x-diff",
      });
    }
  } catch (error) {
    console.warn(`⚠️  Could not record the trial's result: ${(error as Error).message}`);
  }
}
