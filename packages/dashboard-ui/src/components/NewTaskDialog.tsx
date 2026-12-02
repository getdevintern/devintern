import { useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, FormEvent, KeyboardEvent, Ref } from "react";
import { CircleCheck, Info, Paperclip, Send, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  AdvancedTaskOptions,
  hasAdvancedOptions,
  parseAfterKeys,
} from "@/components/NewTaskAdvancedOptions";
import type { AdvancedTaskFields } from "@/components/NewTaskAdvancedOptions";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { createTask, TASK_OPTIONS_URL, usePoll, WORKSPACE_URL } from "@/lib/api";
import type {
  CreatedTask,
  CreateTaskInput,
  RunsResponse,
  TaskAttachmentInput,
  TaskOptionsResponse,
} from "@/lib/api";
import type { WorkspaceResponse, WorkspaceTeamView } from "@/lib/api-workspace";
import { RUNS_HASH, runHash } from "@/lib/routes";
import { cn } from "@/lib/utils";

/** Mirrors the server's body cap (`MAX_INJECTED_BODY_CHARS`). */
export const MAX_TASK_BODY_CHARS = 20_000;

/** Mirror the server's attachment limits (`MAX_INJECTED_ATTACHMENTS*`). */
export const MAX_TASK_ATTACHMENTS = 10;
export const MAX_TASK_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TASK_ATTACHMENTS_TOTAL_BYTES = 25 * 1024 * 1024;

/** A file picked or pasted into the form; only `name`/`size` are read before submit. */
export type DraftAttachment = Pick<File, "name" | "size"> & Partial<Pick<File, "arrayBuffer">>;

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

const DISCARD_PROMPT = "Discard this task draft?";

/** Bypass/PR side effects the operator should know before dispatching. */
export function NewTaskNotice() {
  return (
    <div
      role="note"
      className="flex gap-2.5 rounded-lg border border-info-border bg-info-subtle px-3 py-2.5 text-xs/relaxed text-foreground"
    >
      <Info className="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
      <p>
        A running worker starts this task on its next poll. Ad-hoc tasks bypass quiet hours (working
        windows) and inherit <code>[defaults].worker_task_args</code>, which defaults to{" "}
        <code>--create-pr</code>, so a pull request may open as soon as the run finishes.
      </p>
    </div>
  );
}

export interface NewTaskFormProps {
  repos: readonly string[];
  /** Teams fixed to each repo; a picker appears when the chosen repo has several. */
  fixedTeams?: FixedTeams;
  draft: TaskDraft;
  onDraftChange: (next: TaskDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
  submitting: boolean;
  /** Server/network failure from the last submit. */
  error: string | null;
  titleRef?: Ref<HTMLInputElement>;
  /** Harness and effort choices; null while loading or when the server lacks them. */
  taskOptions?: TaskOptionsResponse | null;
}

/** Presentational "New task" form (state lives in the dialog session). */
export function NewTaskForm({
  repos,
  fixedTeams,
  draft,
  onDraftChange,
  onSubmit,
  onCancel,
  submitting,
  error,
  titleRef,
  taskOptions,
}: NewTaskFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Stable React keys for attached files (the same file may be attached twice).
  const fileKeys = useRef(new WeakMap<DraftAttachment, number>());
  const nextFileKey = useRef(0);
  const fileKey = (file: DraftAttachment) => {
    let key = fileKeys.current.get(file);
    if (key === undefined) {
      key = ++nextFileKey.current;
      fileKeys.current.set(file, key);
    }
    return key;
  };
  const attachments = draft.attachments ?? [];
  const addFiles = (files: readonly File[]) => {
    if (files.length === 0) return;
    onDraftChange({ ...draft, attachments: [...attachments, ...files] });
  };
  const onFilesPicked = (event: ChangeEvent<HTMLInputElement>) => {
    addFiles(Array.from(event.target.files ?? []));
    // Allow picking the same file again after removing it.
    event.target.value = "";
  };
  // A pasted screenshot becomes an attachment instead of being dropped.
  const onBodyPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(
      files.map((file, index) =>
        file.name && file.name !== "image.png"
          ? file
          : new File(
              [file],
              `pasted-${Date.now()}-${index + 1}.${file.type.split("/")[1] || "png"}`,
              {
                type: file.type,
              },
            ),
      ),
    );
  };
  const removeAttachment = (index: number) =>
    onDraftChange({ ...draft, attachments: attachments.filter((_, at) => at !== index) });
  const attachmentProblem = attachmentsError(attachments);
  const invalid = taskDraftError(draft, repos, fixedTeams);
  const teams = teamChoices(fixedTeams, draft.repo);
  const overLimit = draft.body.length > MAX_TASK_BODY_CHARS;
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!invalid && !submitting) onSubmit();
  };
  // Enter in the single-line title must not submit a half-written task.
  const onTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
  };
  const onBodyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSubmitShortcut(event)) {
      event.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  return (
    <form ref={formRef} className="flex min-h-0 flex-col gap-4" onSubmit={handleSubmit} noValidate>
      <NewTaskNotice />
      <FieldGroup>
        <Field data-disabled={submitting || undefined}>
          <FieldLabel htmlFor="new-task-repo">Repository</FieldLabel>
          <Select
            value={draft.repo || undefined}
            // A team picked for another repo does not carry over.
            onValueChange={(repo) => onDraftChange({ ...draft, repo, team: undefined })}
            disabled={submitting}
          >
            <SelectTrigger
              id="new-task-repo"
              size="sm"
              className="w-full data-[size=sm]:h-10 sm:max-w-xs sm:data-[size=sm]:h-8"
            >
              <SelectValue placeholder="Choose a repository">{draft.repo || undefined}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {repos.map((repo) => (
                  <SelectItem key={repo} value={repo}>
                    {repo}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>

        {teams.length > 0 ? (
          <Field data-disabled={submitting || undefined}>
            <FieldLabel htmlFor="new-task-team">Team</FieldLabel>
            <Select
              value={draft.team || undefined}
              onValueChange={(team) => onDraftChange({ ...draft, team })}
              disabled={submitting}
            >
              <SelectTrigger
                id="new-task-team"
                size="sm"
                className="w-full data-[size=sm]:h-10 sm:max-w-xs sm:data-[size=sm]:h-8"
              >
                <SelectValue placeholder="Choose a team">{draft.team || undefined}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {teams.map((team) => (
                    <SelectItem key={team} value={team}>
                      {team}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription>
              <code>{draft.repo}</code> is the fixed repo of several teams; the task runs with the
              chosen team&apos;s credentials.
            </FieldDescription>
          </Field>
        ) : null}

        <Field data-disabled={submitting || undefined}>
          <FieldLabel htmlFor="new-task-title">Title</FieldLabel>
          <Input
            id="new-task-title"
            ref={titleRef}
            className="h-10 sm:h-8"
            value={draft.title}
            onChange={(event) => onDraftChange({ ...draft, title: event.target.value })}
            onKeyDown={onTitleKeyDown}
            placeholder="Fix the flaky checkout test"
            autoComplete="off"
            autoFocus
            required
            disabled={submitting}
          />
        </Field>

        <Field data-invalid={overLimit || undefined} data-disabled={submitting || undefined}>
          <div className="flex items-baseline justify-between gap-3">
            <FieldLabel htmlFor="new-task-body">
              Description <span className="font-normal text-muted-foreground">(Markdown)</span>
            </FieldLabel>
            <span
              id="new-task-body-count"
              className={cn(
                "text-xs tabular-nums",
                overLimit ? "text-danger" : "text-subtle-foreground",
              )}
              aria-live="polite"
            >
              {draft.body.length.toLocaleString("en-US")} /{" "}
              {MAX_TASK_BODY_CHARS.toLocaleString("en-US")}
            </span>
          </div>
          <Textarea
            id="new-task-body"
            className="h-40 max-h-[40vh] sm:h-56 resize-y overflow-y-auto font-mono [field-sizing:fixed]"
            value={draft.body}
            onChange={(event) => onDraftChange({ ...draft, body: event.target.value })}
            onKeyDown={onBodyKeyDown}
            onPaste={onBodyPaste}
            placeholder={
              "What should change and why, relevant files, acceptance criteria, and how to verify.\n" +
              "The worker sees only this text, so keep it self-contained. Never include credentials."
            }
            aria-describedby="new-task-body-count new-task-body-hint"
            aria-invalid={overLimit || undefined}
            disabled={submitting}
          />
          <FieldDescription id="new-task-body-hint">
            Press <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Enter</kbd> to enqueue. Paste a screenshot to
            attach it.
          </FieldDescription>
        </Field>

        <Field
          data-invalid={attachmentProblem ? true : undefined}
          data-disabled={submitting || undefined}
        >
          <div className="flex items-baseline justify-between gap-3">
            <FieldLabel htmlFor="new-task-files">Attachments</FieldLabel>
            <span className="text-xs text-subtle-foreground tabular-nums">
              {attachments.length} / {MAX_TASK_ATTACHMENTS}
            </span>
          </div>
          <input
            ref={fileInputRef}
            id="new-task-files"
            type="file"
            multiple
            className="sr-only"
            onChange={onFilesPicked}
            disabled={submitting}
          />
          {attachments.length > 0 ? (
            <ul className="flex flex-col gap-1" aria-label="Attached files">
              {attachments.map((file, index) => (
                <li
                  key={fileKey(file)}
                  className="flex items-center gap-2 rounded-md border border-border px-2 py-1 text-xs"
                >
                  <Paperclip
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono">{file.name}</span>
                  <span className="shrink-0 text-subtle-foreground tabular-nums">
                    {formatBytes(file.size)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-6"
                    onClick={() => removeAttachment(index)}
                    disabled={submitting}
                    aria-label={`Remove ${file.name}`}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={submitting || attachments.length >= MAX_TASK_ATTACHMENTS}
            >
              <Paperclip aria-hidden="true" />
              Attach files
            </Button>
          </div>
          <FieldDescription>
            Screenshots, logs, or specs the agent should look at. They are saved with the task, not
            committed. Up to {MAX_TASK_ATTACHMENTS} files, {formatBytes(MAX_TASK_ATTACHMENT_BYTES)}{" "}
            each.
          </FieldDescription>
          {attachmentProblem ? (
            <FieldError className="text-xs text-danger">{attachmentProblem}</FieldError>
          ) : null}
        </Field>

        <AdvancedTaskOptions
          draft={draft}
          onDraftChange={onDraftChange}
          submitting={submitting}
          taskOptions={taskOptions ?? null}
        />
      </FieldGroup>

      {error ? (
        <FieldError role="alert" className="text-[0.8125rem] text-danger">
          Could not enqueue the task: {error}
        </FieldError>
      ) : null}

      <DialogFooter className="sticky bottom-0 z-10 -mx-5 -mb-5 flex-row flex-wrap items-center gap-2 border-t border-border bg-popover px-5 py-3 sm:static sm:z-auto sm:mx-0 sm:mb-0 sm:border-t-0 sm:bg-transparent sm:p-0">
        {invalid && isTaskDraftDirty(draft) ? (
          <span className="w-full text-xs text-subtle-foreground sm:mr-auto sm:w-auto">
            {invalid}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className="h-10 flex-1 sm:h-8 sm:flex-none"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          className="h-10 flex-[2] sm:h-8 sm:flex-none"
          disabled={invalid !== null}
          aria-busy={submitting || undefined}
        >
          <Send aria-hidden="true" />
          {submitting ? "Enqueuing…" : "Enqueue task"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Success panel: the enqueued task, and its run once the worker starts it. */
export function NewTaskResult({
  task,
  runId,
  onCreateAnother,
  onNavigate,
}: {
  task: CreatedTask;
  /** Latest run for the task key, once the worker has picked it up. */
  runId?: number;
  onCreateAnother: () => void;
  /** Close the dialog when a link leaves it. */
  onNavigate: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div
        role="status"
        className="flex gap-2.5 rounded-lg border border-success-border bg-success-subtle px-3 py-2.5 text-[0.8125rem]"
      >
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <p className="font-medium">
            {task.deduplicated ? "Already queued" : "Enqueued"} <code>{task.taskKey}</code> for{" "}
            <code>{task.repo}</code> (task #{task.id}, {task.status}).
          </p>
          {task.deduplicated ? (
            <p className="text-muted-foreground">
              This submission matched a task that is still pending or running, so no duplicate was
              created.
            </p>
          ) : null}
          <p className="text-muted-foreground">
            {runId !== undefined
              ? "The worker has started it."
              : "It appears in Runs once the worker picks it up; no worker is started for you."}
          </p>
        </div>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onCreateAnother}>
          Create another task
        </Button>
        <Button asChild variant={runId !== undefined ? "outline" : "default"}>
          <a href={RUNS_HASH} onClick={onNavigate}>
            View runs
          </a>
        </Button>
        {runId !== undefined ? (
          <Button asChild>
            <a href={runHash(runId)} onClick={onNavigate}>
              Open run #{runId}
            </a>
          </Button>
        ) : null}
      </DialogFooter>
    </div>
  );
}

/** Polls for the run the worker records for a freshly enqueued task. */
function CreatedTaskPanel({
  task,
  onCreateAnother,
  onNavigate,
}: {
  task: CreatedTask;
  onCreateAnother: () => void;
  onNavigate: () => void;
}) {
  const params = new URLSearchParams({ taskKey: task.taskKey, limit: "1" });
  const { data } = usePoll<RunsResponse>(`/api/runs?${params}`, 3000);
  return (
    <NewTaskResult
      task={task}
      runId={data?.runs[0]?.id}
      onCreateAnother={onCreateAnother}
      onNavigate={onNavigate}
    />
  );
}

/** Body text when the workspace cannot take ad-hoc tasks, or null when it can. */
function workspaceProblem(
  workspace: WorkspaceResponse | null,
  error: string | null,
): string | null {
  if (error) return `Could not load the workspace: ${error}`;
  if (!workspace) return null;
  if (workspace.status !== "ok") {
    return `${workspace.error} Register a repository with \`devintern worker add-repo\`, then dispatch tasks here or with \`devintern worker add\`.`;
  }
  if (workspace.config.repos.length === 0) {
    return "No repositories are registered. Register a checkout with `devintern worker add-repo` first.";
  }
  return null;
}

/**
 * One open-to-close session of the dialog. Mounted only while the dialog is
 * open, so reopening starts a fresh draft and idempotency key.
 */
function NewTaskSession({ onClose }: { onClose: () => void }) {
  const workspace = usePoll<WorkspaceResponse>(WORKSPACE_URL, 30_000);
  const taskOptions = usePoll<TaskOptionsResponse>(TASK_OPTIONS_URL, 5 * 60_000);
  const repos =
    workspace.data?.status === "ok" ? workspace.data.config.repos.map((repo) => repo.name) : [];
  const fixedTeams = fixedTeamsByRepo(
    workspace.data?.status === "ok" ? workspace.data.config.teams : [],
  );
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedTask | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  // The repo list arrives asynchronously; start the draft once it does.
  const current = draft ?? emptyTaskDraft(repos);
  const dirty = created === null && isTaskDraftDirty(current);

  const confirmDiscard = () => !dirty || window.confirm(DISCARD_PROMPT);
  const requestClose = () => {
    if (submitting) return;
    if (confirmDiscard()) onClose();
  };

  const submit = () => {
    setSubmitting(true);
    setError(null);
    void buildCreateTaskInput(current, idempotencyKey, fixedTeams)
      .then((input) => createTask(input))
      .then((result) => {
        if (result.ok) setCreated(result.task);
        else setError(result.error);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setSubmitting(false));
  };

  const problem = workspaceProblem(workspace.data, workspace.error);

  return (
    <DialogContent
      showCloseButton={false}
      className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto p-5 sm:max-w-2xl"
      onOpenAutoFocus={(event) => {
        // The title also autofocuses when the form mounts after the repo list loads.
        if (!titleRef.current) return;
        event.preventDefault();
        titleRef.current.focus();
      }}
      // Never silently drop a draft (or abandon an in-flight submit).
      onEscapeKeyDown={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onInteractOutside={(event) => {
        if (submitting || dirty) event.preventDefault();
      }}
    >
      {/* Our own close button (not DialogContent's) so it can confirm a discard. */}
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute top-2 right-2 size-10 sm:top-3 sm:right-3 sm:size-7"
        onClick={requestClose}
        disabled={submitting}
        aria-label="Close"
      >
        <X aria-hidden="true" />
      </Button>
      <DialogHeader>
        <DialogTitle>New task</DialogTitle>
        <DialogDescription>
          Hand the worker a one-off task for a registered repository, like{" "}
          <code>devintern worker add</code>.
        </DialogDescription>
      </DialogHeader>

      {created ? (
        <CreatedTaskPanel
          task={created}
          onNavigate={onClose}
          onCreateAnother={() => {
            setCreated(null);
            setDraft(emptyTaskDraft(repos));
            setIdempotencyKey(newIdempotencyKey());
            setError(null);
          }}
        />
      ) : problem ? (
        <>
          <p className="text-[0.8125rem] text-muted-foreground">{problem}</p>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Close
            </Button>
          </DialogFooter>
        </>
      ) : workspace.data ? (
        <NewTaskForm
          repos={repos}
          fixedTeams={fixedTeams}
          draft={current}
          onDraftChange={setDraft}
          onSubmit={submit}
          onCancel={requestClose}
          submitting={submitting}
          error={error}
          titleRef={titleRef}
          taskOptions={taskOptions.data}
        />
      ) : (
        <div className="skeleton h-80 rounded-lg" />
      )}
    </DialogContent>
  );
}

/** "New task" dialog: enqueue an ad-hoc task (the dashboard's `devintern worker add`). */
export function NewTaskDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <NewTaskSession onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}
