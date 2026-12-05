/**
 * The "New task" draft model: field limits, validation, and the
 * `POST /api/tasks` body built from a draft. Pure (no React) so the form and
 * its tests share one definition.
 */

import { hasAdvancedOptions, parseAfterKeys } from "@/components/NewTaskAdvancedOptions";
import type { AdvancedTaskFields } from "@/components/NewTaskAdvancedOptions";
import type { CreateTaskInput, TaskAttachmentInput } from "@/lib/api-create-task";
import type { WorkspaceTeamView } from "@/lib/api-workspace";

/** Mirrors the server's body cap (`MAX_INJECTED_BODY_CHARS`). */
export const MAX_TASK_BODY_CHARS = 20_000;

/** Mirror the server's attachment limits (`MAX_INJECTED_ATTACHMENTS*`). */
export const MAX_TASK_ATTACHMENTS = 10;
export const MAX_TASK_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TASK_ATTACHMENTS_TOTAL_BYTES = 25 * 1024 * 1024;

/** A file picked or pasted into the form; only `name`/`size` are read before submit. */
export type DraftAttachment = Pick<File, "name" | "size"> & Partial<Pick<File, "arrayBuffer">>;

/** The run (and suggestion) a task from the run page follows up on. */
export interface TaskLineage {
  parentRunId: number;
  suggestionId?: string;
}

/** Fields a caller can prefill in the dialog. */
export type TaskPrefill = Partial<Pick<TaskDraft, "repo" | "title" | "body">>;

/** The editable fields of the "New task" form. */
export interface TaskDraft extends AdvancedTaskFields {
  repo: string;
  /** `[[teams]]` entry whose credentials the run uses; only asked for when the repo is fixed to several. */
  team?: string;
  title: string;
  body: string;
  /** Files handed to the agent with the task. */
  attachments?: readonly DraftAttachment[];
}

/** Human file size (`812 B`, `4.2 KB`, `3.1 MB`). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why the attachments cannot be sent, or null when they fit the limits. */
export function attachmentsError(
  attachments: readonly DraftAttachment[] | undefined,
): string | null {
  const files = attachments ?? [];
  if (files.length > MAX_TASK_ATTACHMENTS) {
    return `Attach at most ${MAX_TASK_ATTACHMENTS} files.`;
  }
  const large = files.find((file) => file.size > MAX_TASK_ATTACHMENT_BYTES);
  if (large) {
    return `${large.name} is larger than ${formatBytes(MAX_TASK_ATTACHMENT_BYTES)}.`;
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_TASK_ATTACHMENTS_TOTAL_BYTES) {
    return `Attachments add up to more than ${formatBytes(MAX_TASK_ATTACHMENTS_TOTAL_BYTES)}.`;
  }
  return null;
}

/** Same grammar the server and the task-description `Model:` line accept. */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@#-]*$/;

/** Teams fixed to each repo (`[[teams]] repo = ...`), keyed by repo name. */
export type FixedTeams = ReadonlyMap<string, readonly string[]>;

/** Group the workspace's teams by their fixed repo; teams routing across repos are skipped. */
export function fixedTeamsByRepo(teams: readonly WorkspaceTeamView[]): FixedTeams {
  const byRepo = new Map<string, string[]>();
  for (const team of teams) {
    if (!team.repo) continue;
    byRepo.set(team.repo, [...(byRepo.get(team.repo) ?? []), team.name]);
  }
  return byRepo;
}

/**
 * Teams the operator must pick between for `repo`, or an empty list when the
 * server picks on its own (zero or one fixed team), mirroring `resolveCredentialTeam`.
 */
export function teamChoices(fixedTeams: FixedTeams | undefined, repo: string): readonly string[] {
  const teams = fixedTeams?.get(repo) ?? [];
  return teams.length > 1 ? teams : [];
}

/** Initial draft: preselect the repo when the workspace has exactly one. */
export function emptyTaskDraft(repos: readonly string[]): TaskDraft {
  return { repo: repos.length === 1 ? (repos[0] ?? "") : "", title: "", body: "" };
}

/** Whether closing would throw away typed text, attached files, or chosen options. */
export function isTaskDraftDirty(draft: TaskDraft): boolean {
  return (
    draft.title.trim() !== "" ||
    draft.body.trim() !== "" ||
    (draft.attachments?.length ?? 0) > 0 ||
    hasAdvancedOptions(draft)
  );
}

/** Why the draft cannot be submitted yet, or null when it is ready. */
export function taskDraftError(
  draft: TaskDraft,
  repos: readonly string[],
  fixedTeams?: FixedTeams,
): string | null {
  if (!draft.repo || !repos.includes(draft.repo)) return "Choose a repository.";
  const teams = teamChoices(fixedTeams, draft.repo);
  if (teams.length > 0 && (!draft.team || !teams.includes(draft.team))) {
    return "Choose the team whose credentials the task uses.";
  }
  if (!draft.title.trim()) return "Give the task a title.";
  if (draft.body.length > MAX_TASK_BODY_CHARS) {
    return `The description is ${draft.body.length - MAX_TASK_BODY_CHARS} characters over the limit.`;
  }
  const attachments = attachmentsError(draft.attachments);
  if (attachments) return attachments;
  const model = draft.model?.trim();
  if (model && !MODEL_PATTERN.test(model)) {
    return "The model must be a single name or identifier, without spaces.";
  }
  return null;
}

/** Base64 of a file's bytes, for the JSON request body. */
async function fileToBase64(file: DraftAttachment): Promise<string> {
  if (!file.arrayBuffer) throw new Error(`could not read ${file.name}`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * The `POST /api/tasks` body for a draft: advanced options only when set, and
 * a team only where the picker was shown (elsewhere the server picks).
 */
export async function buildCreateTaskInput(
  draft: TaskDraft,
  idempotencyKey: string,
  fixedTeams?: FixedTeams,
  lineage?: TaskLineage,
): Promise<CreateTaskInput> {
  const pickedTeam = teamChoices(fixedTeams, draft.repo).length > 0 ? draft.team : undefined;
  const after = parseAfterKeys(draft.after);
  const model = draft.model?.trim();
  const attachments: TaskAttachmentInput[] = await Promise.all(
    (draft.attachments ?? []).map(async (file) => ({
      name: file.name,
      contentBase64: await fileToBase64(file),
    })),
  );
  return {
    repo: draft.repo,
    ...(pickedTeam ? { team: pickedTeam } : {}),
    title: draft.title,
    body: draft.body,
    idempotencyKey,
    ...(draft.harness ? { harness: draft.harness } : {}),
    ...(model ? { model } : {}),
    ...(draft.effort ? { effort: draft.effort } : {}),
    ...(after.length > 0 ? { after } : {}),
    ...(after.length > 0 && draft.dependencyMode ? { dependencyMode: draft.dependencyMode } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(lineage ? { parentRunId: lineage.parentRunId } : {}),
    ...(lineage?.suggestionId ? { suggestionId: lineage.suggestionId } : {}),
  };
}

/** Cmd+Enter (macOS) or Ctrl+Enter submits from the description. */
export function isSubmitShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
}): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

/**
 * A fresh idempotency key for one dialog session: a double-click or a retry of
 * the same submission reuses it, so the server returns the existing task.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === "function") return `dashboard-${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `dashboard-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
