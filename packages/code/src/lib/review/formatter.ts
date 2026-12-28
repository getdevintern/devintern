/**
 * Review Formatter
 *
 * Formats PR review feedback into structured prompts for Agent.
 */

import { IMPLEMENTATION_SUMMARY_END, IMPLEMENTATION_SUMMARY_START } from "@devintern/agent-harness";
import type {
  ProcessedReviewBody,
  ProcessedReviewComment,
  ProcessedReviewFeedback,
  ThreadMessage,
} from "../../types/github-webhooks";
import type { AddressedCommentType } from "../state/worker-state";
import { feedbackOutcomeInstructions, listFeedbackItems } from "./feedback-outcomes";
import { SCRATCH_DIR_NOTE } from "../prompts/scratch-dir";
import { untrustedContentBlock } from "../prompts/untrusted-content";

/**
 * Frame a single-line, attacker-influenced header field (PR title, branch name,
 * file path, reviewer) as untrusted data.
 *
 * These fields embed into prompts too, so a PR author who controls a title,
 * branch name, or path could otherwise inject instructions or forge boundary
 * markers. Framing them through {@link untrustedContentBlock} keeps the whole
 * formatter consistent; an empty value yields an empty string so callers never
 * emit an empty block.
 *
 * @param value - Field text to frame
 * @param source - Short human-readable origin for the boundary markers
 */
function frameField(value: string | undefined, source: string): string {
  const trimmed = value?.trim();
  return trimmed ? untrustedContentBlock(trimmed, source) : "";
}

/**
 * Format structured PR review feedback into an agent prompt.
 *
 * @param feedback - Processed review metadata and comments
 * @returns Markdown prompt for the agent harness
 */
export function formatReviewPrompt(feedback: ProcessedReviewFeedback): string {
  const lines: string[] = [];
  const items = listFeedbackItems(feedback);
  /** The line naming a comment's id, outside the untrusted block that holds its text. */
  const idLine = (kind: AddressedCommentType, sourceId?: number): string => {
    const item = items.find((entry) => entry.kind === kind && entry.sourceId === sourceId);
    return item ? `Feedback id: \`${item.id}\`` : "Already handled earlier; for context only.";
  };

  // Header
  lines.push("# PR Review Feedback - Address Required Changes");
  lines.push("");

  // PR Information
  lines.push("## PR Information");
  lines.push("");
  lines.push(`- **Repository:** ${feedback.repository}`);
  lines.push(`- **PR #${feedback.prNumber}:** ${frameField(feedback.prTitle, "pr title")}`);
  lines.push(`- **Branch:** ${frameField(`\`${feedback.branch}\``, "branch name")}`);
  lines.push(`- **Reviewer:** ${frameField(`@${feedback.reviewer}`, "reviewer")}`);
  lines.push(`- **Review Status:** ${formatReviewState(feedback.reviewState)}`);
  lines.push("");

  // Overall review comment (if any)
  if (feedback.reviewBody && feedback.reviewBody.trim()) {
    lines.push("## Overall Review Comment");
    lines.push("");
    if (items.length > 0) lines.push(idLine("review_body", feedback.reviewBodyId), "");
    lines.push(untrustedContentBlock(feedback.reviewBody.trim(), "overall review comment"));
    lines.push("");
  }

  lines.push(...otherReviewBodyLines(feedback.otherReviewBodies ?? [], idLine));

  // Individual file comments
  if (feedback.comments.length > 0) {
    lines.push("## File-Specific Feedback");
    lines.push("");

    // Group comments by file
    const commentsByFile = groupCommentsByFile(feedback.comments);

    for (const [filePath, fileComments] of commentsByFile) {
      lines.push(`### ${frameField(`\`${filePath}\``, "file path")}`);
      lines.push("");

      for (const comment of fileComments) {
        lines.push(formatSingleComment(comment, idLine("review", comment.id)));
        lines.push("");
      }
    }
  }

  // Conversation comments
  if (feedback.conversationComments && feedback.conversationComments.length > 0) {
    lines.push("## General Conversation Feedback");
    lines.push("");
    lines.push("The reviewer also provided these general comments in the conversation:");
    lines.push("");

    for (const comment of feedback.conversationComments) {
      lines.push(idLine("conversation", comment.id), "");
      lines.push(untrustedContentBlock(quoteWithThread(comment), "review conversation comment"));
      lines.push("");
    }
  }

  // Instructions
  lines.push("## Instructions");
  lines.push("");
  lines.push(
    "Please address each piece of feedback above. Make the code changes it asks for. A question may be answered without changing code: never invent a change just to have something to commit.",
  );
  lines.push("");
  lines.push("**Guidelines:**");
  lines.push("1. Address each comment systematically, starting from the first file");
  lines.push("2. Make minimal, focused changes that directly address the feedback");
  lines.push(
    "3. If you disagree with a suggestion, or cannot decide without more information, leave the code as it is and explain your reasoning",
  );
  lines.push("4. Ensure your changes don't break existing functionality");
  lines.push("5. Run any relevant tests to verify your changes");
  lines.push("");
  lines.push("**IMPORTANT:**");
  lines.push("- If you made changes, commit them with a descriptive message");
  lines.push(
    "- Your commit message should summarize what changes you made to address the feedback",
  );
  lines.push("- Do NOT push to the remote - that will be done automatically");
  lines.push("", SCRATCH_DIR_NOTE);
  if (items.length > 0) lines.push("", feedbackOutcomeInstructions(items));

  return lines.join("\n");
}

/** Prompt section with the bodies of further reviews whose inline comments are addressed. */
function otherReviewBodyLines(
  bodies: readonly ProcessedReviewBody[],
  idLine: (kind: AddressedCommentType, sourceId: number) => string,
): string[] {
  if (bodies.length === 0) return [];
  return [
    "## Other Overall Review Comments",
    "",
    ...bodies.flatMap(({ id, author, body }) => [
      `By ${frameField(`@${author}`, "reviewer")}:`,
      "",
      idLine("review_body", id),
      "",
      untrustedContentBlock(body.trim(), "overall review comment"),
      "",
    ]),
  ];
}

/**
 * Map a review state enum to human-readable label text.
 *
 * @param state - GitHub review state
 */
function formatReviewState(state: ProcessedReviewFeedback["reviewState"]): string {
  switch (state) {
    case "approved":
      return "✅ Approved";
    case "changes_requested":
      return "🔄 Changes Requested";
    case "commented":
      return "💬 Commented";
    case "dismissed":
      return "❌ Dismissed";
    case "pending":
      return "⏳ Pending";
    default:
      return state;
  }
}

/**
 * Group review comments by file path, sorted by line within each file.
 *
 * @param comments - Processed review comments
 */
function groupCommentsByFile(
  comments: ProcessedReviewComment[],
): Map<string, ProcessedReviewComment[]> {
  const grouped = new Map<string, ProcessedReviewComment[]>();

  for (const comment of comments) {
    const fileComments = grouped.get(comment.path) ?? [];
    fileComments.push(comment);
    grouped.set(comment.path, fileComments);
  }

  // Sort comments within each file by line number
  for (const fileComments of grouped.values()) {
    fileComments.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  }

  return grouped;
}

/**
 * Render a single review comment with diff context and quoted body.
 *
 * @param comment - Processed review comment
 * @param idLine - Line that names the comment's feedback id
 */
function formatSingleComment(comment: ProcessedReviewComment, idLine: string): string {
  const lines: string[] = [];

  // Line reference
  const lineRef = comment.line ? `Line ${comment.line}` : "General";
  lines.push(`**${lineRef}** (by ${frameField(`@${comment.reviewer}`, "reviewer")}):`);
  lines.push("", idLine, "");

  const external: string[] = [];

  // Diff context (code block)
  if (comment.diffHunk) {
    const language = detectLanguage(comment.path);
    external.push("```" + language);
    external.push(comment.diffHunk);
    external.push("```");
    external.push("");
  }

  // The actual feedback
  external.push(quoteWithThread(comment));

  lines.push(untrustedContentBlock(external.join("\n"), "review comment"));

  return lines.join("\n");
}

/** A quoted comment, after the earlier messages of its thread when there are any. */
function quoteWithThread(comment: { body: string; thread?: ThreadMessage[] }): string {
  if (!comment.thread?.length) return quoteBody(comment.body);
  return [
    "Earlier in this thread:",
    ...comment.thread.map((message) => quoteBody(`@${message.author}: ${message.body}`)),
    "The comment to address:",
    quoteBody(comment.body),
  ].join("\n\n");
}

/**
 * Render multi-line text as a markdown blockquote.
 *
 * @param body - Raw text to quote
 */
function quoteBody(body: string): string {
  return `> ${body.split("\n").join("\n> ")}`;
}

/**
 * Infer a syntax-highlighting language id from a file path extension.
 *
 * @param filePath - Path to the commented file
 */
function detectLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase();

  const languageMap: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    py: "python",
    rb: "ruby",
    go: "go",
    rs: "rust",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    c: "c",
    cpp: "cpp",
    h: "c",
    hpp: "cpp",
    cs: "csharp",
    php: "php",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    yaml: "yaml",
    yml: "yaml",
    json: "json",
    md: "markdown",
    sql: "sql",
    html: "html",
    css: "css",
    scss: "scss",
    less: "less",
    vue: "vue",
    svelte: "svelte",
  };

  return languageMap[ext || ""] || "diff";
}

/**
 * Build a short reply message after addressing (or deferring) a comment.
 *
 * @param comment - Review comment being replied to
 * @param wasAddressed - Whether the feedback was fixed in the latest commit
 */
export function formatReplyMessage(comment: ProcessedReviewComment, wasAddressed: boolean): string {
  if (wasAddressed) {
    return `✅ Addressed this feedback in the latest commit.`;
  }
  return `⏳ Noted - will address this in a follow-up.`;
}

/**
 * Extract a concise summary section from agent stdout for GitHub replies.
 *
 * @param output - Raw agent output (may include ANSI codes)
 * @returns Truncated summary text (max 500 chars)
 */
export function extractAgentSummary(output: string): string {
  const MAX_LENGTH = 500;

  // Remove ANSI color codes
  const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "");

  // Helper to truncate if needed
  const truncate = (text: string): string => {
    return text.length > MAX_LENGTH ? text.substring(0, MAX_LENGTH) + "..." : text;
  };

  // Try to find a "Summary" section (## Summary or ## summary)
  const summaryMatch = cleanOutput.match(/##\s*Summary\s*\n+([\s\S]*?)(?=\n##|\n---|z)/i);
  if (summaryMatch && summaryMatch[1].trim()) {
    return truncate(summaryMatch[1].trim());
  }

  // Try to find "Changes Made" section (### Changes Made:)
  const changesMatch = cleanOutput.match(
    /###\s*Changes Made:?\s*\n+([\s\S]*?)(?=\n###|\n##|\n---|z)/i,
  );
  if (changesMatch && changesMatch[1].trim()) {
    const text = `**Changes Made:**\n${changesMatch[1].trim()}`;
    return truncate(text);
  }

  // Look for a paragraph after "Perfect!" or "I've successfully"
  const successMatch = cleanOutput.match(
    /(?:Perfect!|I've successfully[^\n]*)\s*\n+([\s\S]*?)(?=\n##|\n###|z)/,
  );
  if (successMatch && successMatch[1].trim()) {
    return truncate(successMatch[1].trim());
  }

  // Fallback: return a generic message
  return "Addressed review feedback by implementing the requested changes.";
}

/**
 * Build a minimal agent prompt for addressing one review comment.
 *
 * @param comment - Single processed review comment
 * @param repository - GitHub repository slug
 * @param branch - PR head branch name
 */
export function formatSingleCommentPrompt(
  comment: ProcessedReviewComment,
  repository: string,
  branch: string,
): string {
  const lines: string[] = [];

  lines.push("# Address Single PR Review Comment");
  lines.push("");
  lines.push(`**Repository:** ${repository}`);
  lines.push(`**Branch:** ${frameField(`\`${branch}\``, "branch name")}`);
  lines.push(`**File:** ${frameField(`\`${comment.path}\``, "file path")}`);
  if (comment.line) {
    lines.push(`**Line:** ${comment.line}`);
  }
  lines.push("");
  lines.push("## Code Context");
  lines.push("");

  if (comment.diffHunk) {
    const language = detectLanguage(comment.path);
    lines.push(
      untrustedContentBlock(`\`\`\`${language}\n${comment.diffHunk}\n\`\`\``, "code under review"),
    );
    lines.push("");
  }

  lines.push("## Reviewer Feedback");
  lines.push("");
  lines.push(untrustedContentBlock(quoteBody(comment.body), "review comment"));
  lines.push("");
  lines.push("## Instructions");
  lines.push("");
  lines.push("1. Make the minimal change needed to address this feedback");
  lines.push(
    "2. Stage only real work: `git add -u` for changed and deleted tracked files, plus `git add <path>` for each new file you intentionally created. Never stage the whole tree or every untracked entry in bulk: the sandbox mounts placeholder entries (`.bashrc`, `.profile`, `.gitconfig`, `.claude/…`, …) into the worktree root; git cannot stage them, and they must never be committed.",
  );
  lines.push("3. Commit with message: `fix: address PR review feedback`");

  return lines.join("\n");
}

/** Structured CI-failure feedback handed to {@link formatCiFixPrompt}. */
export interface CiFailureFeedback {
  repository: string;
  prNumber: number;
  prTitle?: string;
  branch?: string;
  /** Commit the failing checks ran on; always the PR head when the worker sets it. */
  headSha?: string;
  failures: Array<{
    name: string;
    conclusion: string | null;
    detailsUrl?: string;
    /** The check failed again when its jobs were re-run on the same commit. */
    failedOnRerun?: boolean;
  }>;
  /** Watcher ids of the failures, kept with an explanation for making no change. */
  failureIds?: string[];
  /** Failure-relevant excerpt, or null when GitHub did not expose logs. */
  logs: string | null;
}

/** Short form of a worker-supplied commit SHA, or undefined when it is not hex. */
function validCiHeadSha(sha: string | undefined): string | undefined {
  return typeof sha === "string" && /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 8) : undefined;
}

/** Format failing CI metadata and logs into an implementation prompt. */
export function formatCiFixPrompt(feedback: CiFailureFeedback): string {
  const lines = [
    "# CI Failure - Fix Failing Checks",
    "",
    "## PR Information",
    "",
    `- **Repository:** ${feedback.repository}`,
    `- **PR #${feedback.prNumber}:** ${frameField(feedback.prTitle, "pr title")}`.trimEnd(),
  ];
  if (feedback.branch) {
    lines.push(`- **Branch:** ${frameField(`\`${feedback.branch}\``, "branch name")}`);
  }
  const headSha = validCiHeadSha(feedback.headSha);
  if (headSha) {
    lines.push(`- **Failing commit:** \`${headSha}\` (the current head of this branch)`);
  }
  lines.push("", "## Failing Checks", "");
  for (const failure of feedback.failures) {
    const details = failure.detailsUrl ? ` (${failure.detailsUrl})` : "";
    lines.push(
      untrustedContentBlock(
        `- **${failure.name}** — \`${failure.conclusion ?? "unknown"}\`${details}`,
        "ci check metadata",
      ),
    );
    if (failure.failedOnRerun) {
      lines.push("  This check failed again when it was re-run on the same commit.");
    }
  }
  const failedOnRerun = feedback.failures.some((failure) => failure.failedOnRerun);
  if (failedOnRerun) {
    lines.push(
      "",
      "An earlier attempt made no change, so the failed jobs were re-run once on the same commit, without any code change, and failed again. Treat this as evidence of a real failure: do not call it flaky or unrelated without proof from the logs or a reproduction.",
    );
  }
  lines.push("");
  if (feedback.logs?.trim()) {
    lines.push(
      "## Failure Logs (excerpt)",
      "",
      untrustedContentBlock(`\`\`\`\n${feedback.logs.trimEnd()}\n\`\`\``, "ci logs"),
      "",
    );
  } else {
    lines.push(
      "## Failure Logs",
      "",
      "> Job logs were not available. Reproduce the failures locally by running",
      "> the project's test/lint/build pipeline for the affected checks.",
      "",
    );
  }
  lines.push(
    "## Instructions",
    "",
    "Fix the code so every failing check above passes without regressing the rest of the suite.",
    "",
    "**Guidelines:**",
    "1. Identify the root cause from the log excerpt before editing",
    "2. Make minimal, focused changes that fix the failure",
    "3. Treat flaky infrastructure as such instead of masking it",
    "4. Run the relevant tests to verify the fix",
    ...(headSha
      ? [
          `5. The checks failed on exactly \`${headSha}\`, so a local pass does not mean the failure is stale: compare \`git rev-parse HEAD\` with that SHA, and if it does not reproduce locally, look for what differs in CI (test order or isolation, environment, missing setup) instead of assuming an older commit`,
        ]
      : []),
    `${headSha ? 6 : 5}. If no code change is right, make none, and let your final message say what failed, why no change is needed, and what a person should do next. Put that explanation between a \`${IMPLEMENTATION_SUMMARY_START}\` line and a \`${IMPLEMENTATION_SUMMARY_END}\` line`,
    "",
    "**IMPORTANT:**",
    "- Commit the changes with a descriptive message",
    "- Do NOT push to the remote - that will be done automatically",
    "",
    SCRATCH_DIR_NOTE,
  );
  return lines.join("\n");
}
