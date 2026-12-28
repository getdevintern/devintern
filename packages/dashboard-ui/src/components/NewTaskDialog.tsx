import { useCallback, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent, Ref } from "react";
import { CircleCheck, Info, Send, X } from "lucide-react";

import { AttachButton, AttachmentList } from "@/components/Attachments";
import { Button } from "@/components/ui/button";
import { AdvancedTaskOptions } from "@/components/NewTaskAdvancedOptions";
import {
  buildCreateTaskInput,
  emptyTaskDraft,
  fixedTeamsByRepo,
  isSubmitShortcut,
  isTaskDraftDirty,
  MAX_TASK_BODY_CHARS,
  newIdempotencyKey,
  taskDraftError,
  teamChoices,
} from "@/components/new-task-draft";
import type { FixedTeams, TaskDraft, TaskLineage, TaskPrefill } from "@/components/new-task-draft";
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
import { createTask, TASK_OPTIONS_URL } from "@/lib/api-create-task";
import type { CreatedTask, TaskOptionsResponse } from "@/lib/api-create-task";
import { usePoll, WORKSPACE_URL } from "@/lib/api";
import type { RunsResponse } from "@/lib/api";
import type { WorkspaceResponse } from "@/lib/api-workspace";
import { RUNS_HASH, runHash } from "@/lib/routes";
import {
  attachmentsError,
  formatBytes,
  MAX_TASK_ATTACHMENT_BYTES,
  MAX_TASK_ATTACHMENTS,
  pastedFiles,
} from "@/lib/attachments";
import { cn } from "@/lib/utils";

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

/**
 * Whether a scroll container has more content than it shows. Attach the ref to
 * the container; its first child is watched for content that grows or shrinks.
 */
function useOverflow() {
  const [overflowing, setOverflowing] = useState(false);
  const ref = useCallback((scroller: HTMLDivElement | null) => {
    if (!scroller) return;
    const observer = new ResizeObserver(() =>
      setOverflowing(scroller.scrollHeight > scroller.clientHeight),
    );
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return [ref, overflowing] as const;
}

/**
 * Browsers leave a partly visible field where it is when Tab reaches it, which
 * can leave half of it under the action bar. Scroll it fully into view.
 */
function revealTabbedField(event: KeyboardEvent<HTMLElement>) {
  if (event.key === "Tab" && event.target instanceof HTMLElement) {
    event.target.scrollIntoView({ block: "nearest" });
  }
}

/**
 * The form's pinned bottom bar: submit error, validation hint and buttons. It
 * is always separated on phones; from 640px up only when fields scroll under it.
 */
function NewTaskActionBar({
  separated,
  error,
  hint,
  submitting,
  submitDisabled,
  onCancel,
}: {
  separated: boolean;
  error: string | null;
  hint: string | null;
  submitting: boolean;
  submitDisabled: boolean;
  onCancel: () => void;
}) {
  return (
    <div
      data-slot="new-task-action-bar"
      className={cn(
        "-mx-5 flex shrink-0 flex-col gap-3 border-t border-border px-5 pt-3",
        !separated && "sm:border-t-0 sm:pt-0",
      )}
    >
      {error ? (
        <FieldError role="alert" className="text-[0.8125rem] text-danger">
          Could not enqueue the task: {error}
        </FieldError>
      ) : null}

      <DialogFooter className="flex-row flex-wrap items-center gap-2">
        {hint ? (
          <span className="w-full text-xs text-subtle-foreground sm:mr-auto sm:w-auto">{hint}</span>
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
          disabled={submitDisabled}
          aria-busy={submitting || undefined}
        >
          <Send aria-hidden="true" />
          {submitting ? "Enqueuing…" : "Enqueue task"}
        </Button>
      </DialogFooter>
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
  const [scrollRef, overflowing] = useOverflow();
  const attachments = draft.attachments ?? [];
  const addFiles = (files: readonly File[]) => {
    if (files.length === 0) return;
    onDraftChange({ ...draft, attachments: [...attachments, ...files] });
  };
  // A pasted screenshot becomes an attachment instead of being dropped.
  const onBodyPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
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
    <form ref={formRef} className="flex min-h-0 flex-col" onSubmit={handleSubmit} noValidate>
      {/* Only the fields scroll. `relative` keeps visually hidden inputs inside this box. */}
      <div
        ref={scrollRef}
        data-slot="new-task-scroll"
        onKeyUp={revealTabbedField}
        className="relative -mx-5 min-h-0 scroll-py-4 overflow-y-auto px-5"
      >
        <div className="flex flex-col gap-4 pb-4">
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
                  <SelectValue placeholder="Choose a repository">
                    {draft.repo || undefined}
                  </SelectValue>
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
                  <code>{draft.repo}</code> is the fixed repo of several teams; the task runs with
                  the chosen team&apos;s credentials.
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
                Press <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Enter</kbd> to enqueue. Paste a screenshot
                to attach it.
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
              <AttachmentList
                files={attachments}
                disabled={submitting}
                onRemove={removeAttachment}
              />
              <div>
                <AttachButton
                  id="new-task-files"
                  label="Attach files"
                  disabled={submitting || attachments.length >= MAX_TASK_ATTACHMENTS}
                  onAdd={addFiles}
                />
              </div>
              <FieldDescription>
                Screenshots, logs, or specs the agent should look at. They are saved with the task,
                not committed. Up to {MAX_TASK_ATTACHMENTS} files,{" "}
                {formatBytes(MAX_TASK_ATTACHMENT_BYTES)} each.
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
        </div>
      </div>

      <NewTaskActionBar
        separated={overflowing}
        error={error}
        hint={isTaskDraftDirty(draft) ? invalid : null}
        submitting={submitting}
        submitDisabled={invalid !== null}
        onCancel={onCancel}
      />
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
function NewTaskSession({
  onClose,
  prefill,
  lineage,
  onCreated,
}: {
  onClose: () => void;
  prefill?: TaskPrefill;
  lineage?: TaskLineage;
  onCreated?: (task: CreatedTask) => void;
}) {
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
  const blank = emptyTaskDraft(repos);
  const current =
    draft ??
    (prefill
      ? {
          ...blank,
          ...(prefill.repo && repos.includes(prefill.repo) ? { repo: prefill.repo } : {}),
          title: prefill.title ?? "",
          body: prefill.body ?? "",
        }
      : blank);
  // A prefilled draft is not "typed text" until the person edits it.
  const dirty = created === null && draft !== null && isTaskDraftDirty(current);

  const confirmDiscard = () => !dirty || window.confirm(DISCARD_PROMPT);
  const requestClose = () => {
    if (submitting) return;
    if (confirmDiscard()) onClose();
  };

  const submit = () => {
    setSubmitting(true);
    setError(null);
    void buildCreateTaskInput(current, idempotencyKey, fixedTeams, lineage)
      .then((input) => createTask(input))
      .then((result) => {
        if (result.ok) {
          setCreated(result.task);
          onCreated?.(result.task);
        } else setError(result.error);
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
  prefill,
  lineage,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Initial repo, title and description (for example from a run suggestion). */
  prefill?: TaskPrefill;
  /** Run (and suggestion) the task follows up on. */
  lineage?: TaskLineage;
  /** Called once the task is queued. */
  onCreated?: (task: CreatedTask) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <NewTaskSession
          onClose={() => onOpenChange(false)}
          prefill={prefill}
          lineage={lineage}
          onCreated={onCreated}
        />
      ) : null}
    </Dialog>
  );
}
