/**
 * Confidential tasks: a ticket can ask that its title and description never
 * reach git or the code host. The signal is explicit, a tracker label or a tag
 * in the title. Commit messages, the PR title and body, and generated branch
 * names then carry only the ticket key, and an unfinished run on a repository
 * that is not known to be private keeps its branch local.
 *
 * Code and comments the agent writes are not redacted.
 */

import { breakClosingReferences } from "../utils/inert-text";

/** Labels that mark a task confidential when `CONFIDENTIAL_LABELS` is unset. */
const DEFAULT_LABELS = "confidential";
/** Title tags that mark a task confidential when `CONFIDENTIAL_TITLE_TAGS` is unset. */
const DEFAULT_TITLE_TAGS = "[Confidential],[Security]";

/** What stands in for the ticket title in published text. */
export const CONFIDENTIAL_SUMMARY = "Confidential change";

/** Opens the body of a confidential task's change request, after its key. */
export const CONFIDENTIAL_BODY_NOTE = "is confidential, so its title, description, and";

function configuredList(value: string | undefined, fallback: string): string[] {
  return (value ?? fallback)
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether `title` carries one of the confidential title tags (case-insensitive). */
export function isConfidentialTitle(
  title: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const lower = (title ?? "").toLowerCase();
  return configuredList(env.CONFIDENTIAL_TITLE_TAGS, DEFAULT_TITLE_TAGS).some((tag) =>
    lower.includes(tag),
  );
}

/** The parts of a task (normalized or raw Jira issue) that can mark it confidential. */
export interface ConfidentialSignals {
  summary?: string;
  labels?: string[];
  fields?: { summary?: string; labels?: string[] };
}

/** Whether a task is marked confidential by a label or its title. */
export function isConfidentialTask(
  task: ConfidentialSignals | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!task) return false;
  const marked = configuredList(env.CONFIDENTIAL_LABELS, DEFAULT_LABELS);
  const labels = task.labels ?? task.fields?.labels ?? [];
  return (
    labels.some((label) => marked.includes(label.trim().toLowerCase())) ||
    isConfidentialTitle(task.summary ?? task.fields?.summary, env)
  );
}

/**
 * The title to store with a task's run, or `undefined` to have it derived from
 * the description. A confidential task stores {@link CONFIDENTIAL_SUMMARY}, so
 * no list falls back to its description; a markdown or ad-hoc task carries its
 * own title in the description.
 */
export function storedTicketTitle(
  task: ConfidentialSignals,
  markdownInput: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (isConfidentialTask(task, env)) return CONFIDENTIAL_SUMMARY;
  return markdownInput ? undefined : (task.summary ?? task.fields?.summary);
}

/**
 * Whether a pull or merge request belongs to a confidential task. Only the
 * published title and body are known here: DevIntern writes neutral ones for
 * such a task, and either is enough.
 */
export function isConfidentialChange(
  change: { title?: string; body?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (change.title?.trim().endsWith(CONFIDENTIAL_SUMMARY) ?? false) ||
    (change.body?.includes(CONFIDENTIAL_BODY_NOTE) ?? false) ||
    isConfidentialTitle(change.title, env)
  );
}

/**
 * The implementation commit message; a confidential task's names only its key.
 * A ticket title like `Fixes #1` must not close issue 1 when the commit merges.
 */
export function implementationCommitMessage(
  taskKey: string,
  taskSummary: string,
  confidential: boolean,
): string {
  return confidential
    ? `feat: implement ${taskKey}`
    : `feat: implement ${taskKey} - ${breakClosingReferences(taskSummary)}`;
}

/**
 * Why an unfinished confidential task's branch must not be pushed, or
 * `undefined` when the repository is confirmed private. An unknown visibility
 * blocks the push: publishing cannot be undone.
 */
export async function confidentialPushBlocker(
  visibility: () => Promise<"public" | "private" | undefined>,
): Promise<string | undefined> {
  const found = await visibility().catch(() => undefined);
  if (found === "private") return undefined;
  return found === "public"
    ? "confidential task on a public repository"
    : "confidential task, and the repository could not be confirmed private";
}

/** Instructions appended to a confidential task's agent prompt. */
export function confidentialPromptSection(taskKey: string): string {
  return `

## Confidential task

This task is confidential. Its title and description must not be published.

- Do not push, open a pull request, or create or rename branches.
- If you commit, use exactly this message: \`feat: implement ${taskKey}\`
- Do not quote the ticket in commit messages, file names, or code comments.
`;
}
