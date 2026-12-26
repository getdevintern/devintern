/**
 * Add a bundled automation pack, or try it once first: what it does, its full
 * prompt, when it runs and what it needs, with the schedule open to change.
 * Nothing is installed before the person confirms.
 */

import { useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, FormEvent, ReactNode } from "react";
import { CircleCheck } from "lucide-react";

import { TrialNote, TrialProgress, TrialStarted } from "@/components/TryAutomation";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccessGate } from "@/lib/access";
import { addAutomationPack, fetchAutomationPacks, fetchNextRun } from "@/lib/api-automation-packs";
import type {
  AddedAutomation,
  ApiResult,
  AutomationPack,
  AutomationPacksResponse,
  NextRun,
  PackRepo,
} from "@/lib/api-automation-packs";
import { useTrial } from "@/lib/api-trials";
import { automationHash } from "@/lib/routes";
import { formToSchedule, FREQUENCIES, scheduleToForm } from "@/lib/schedule-form";
import type { Frequency, ScheduleForm } from "@/lib/schedule-form";
import { cn, formatTime } from "@/lib/utils";
import { formatNextRun, humanizeSchedule } from "@/views/automation-schedule";

/** What to add; without a `repo` the person picks one. */
export interface PackTarget {
  packId: string;
  repo?: string;
  /** Schedule to start from instead of the pack's own. */
  schedule?: string;
  /** Opened from a trial's result, so no other trial is offered. */
  tried?: boolean;
}

const FREQUENCY_LABELS: Record<Frequency, string> = {
  daily: "Every day",
  weekdays: "Every weekday",
  weekly: "Every week",
  monthly: "Every month",
  custom: "Custom",
};
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PREVIEW_DELAY_MS = 250;

/** A native select: the platform's own picker is the easier one on a phone. */
function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <select
      className={cn(
        "h-9 w-full min-w-0 rounded-md border border-border-strong bg-card px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 sm:h-8 sm:text-xs",
        className,
      )}
      {...props}
    />
  );
}

function LabeledField({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={cn("grid min-w-0 gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children(id)}
    </div>
  );
}

function ScheduleFields({
  form,
  onChange,
}: {
  form: ScheduleForm;
  onChange: (form: ScheduleForm) => void;
}) {
  const { frequency } = form;
  const set = (change: Partial<ScheduleForm>) => onChange({ ...form, ...change });
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <LabeledField label="Runs" className="col-span-2 sm:col-span-1">
        {(id) => (
          <NativeSelect
            id={id}
            value={frequency}
            onChange={(event) => {
              const next = FREQUENCIES.find((option) => option === event.target.value);
              // Custom starts from what the pickers said.
              if (next === "custom") set({ frequency: next, custom: formToSchedule(form) });
              else if (next) set({ frequency: next });
            }}
          >
            {FREQUENCIES.map((option) => (
              <option key={option} value={option}>
                {FREQUENCY_LABELS[option]}
              </option>
            ))}
          </NativeSelect>
        )}
      </LabeledField>
      {frequency === "weekly" || frequency === "monthly" ? (
        <LabeledField label={frequency === "monthly" ? "On the first" : "On"}>
          {(id) => (
            <NativeSelect
              id={id}
              value={form.day}
              onChange={(event) => set({ day: Number(event.target.value) })}
            >
              {DAYS.map((day, index) => (
                <option key={day} value={index}>
                  {day}
                </option>
              ))}
            </NativeSelect>
          )}
        </LabeledField>
      ) : null}
      {frequency === "custom" ? (
        <LabeledField label="Cron expression or interval" className="col-span-2">
          {(id) => (
            <Input
              id={id}
              value={form.custom}
              placeholder="0 8 * * 1 or 12h"
              autoComplete="off"
              spellCheck={false}
              className="h-9 font-mono sm:h-8"
              onChange={(event) => set({ custom: event.target.value })}
            />
          )}
        </LabeledField>
      ) : (
        <LabeledField label="At">
          {(id) => (
            <Input
              id={id}
              type="time"
              value={form.time}
              className="h-9 sm:h-8"
              onChange={(event) => set({ time: event.target.value })}
            />
          )}
        </LabeledField>
      )}
    </div>
  );
}

/** The next run of `schedule` by the worker host's clock; null while it is being asked. */
function useNextRun(schedule: string): ApiResult<NextRun> | null {
  const [answer, setAnswer] = useState<{ schedule: string; result: ApiResult<NextRun> } | null>(
    null,
  );
  useEffect(() => {
    if (!schedule) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void fetchNextRun(schedule).then((result) => {
        if (!stale) setAnswer({ schedule, result });
      });
    }, PREVIEW_DELAY_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [schedule]);
  if (!schedule) return { ok: false, error: "Choose when it runs." };
  return answer?.schedule === schedule ? answer.result : null;
}

function SchedulePreview({
  schedule,
  nextRun,
}: {
  schedule: string;
  nextRun: ApiResult<NextRun> | null;
}) {
  if (nextRun && !nextRun.ok) {
    return (
      <p role="alert" className="text-xs [overflow-wrap:anywhere] text-danger">
        {nextRun.error}
      </p>
    );
  }
  return (
    <p className="text-xs text-muted-foreground" aria-live="polite" data-slot="schedule-preview">
      <span className="text-foreground">{humanizeSchedule(schedule) ?? schedule}</span>
      {nextRun
        ? `, ${nextRun.body.timeZone} time on the worker host. Next run: ${formatTime(nextRun.body.nextRunAt)} (${formatNextRun(nextRun.body.nextRunAt)}).`
        : ". Checking the next run…"}
    </p>
  );
}

function RepoField({
  repo,
  repos,
  onChange,
}: {
  repo: string;
  repos: readonly PackRepo[];
  onChange: (repo: string) => void;
}) {
  return (
    <LabeledField label="Repository">
      {(id) => (
        <NativeSelect id={id} value={repo} onChange={(event) => onChange(event.target.value)}>
          {repos.map(({ name }) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </NativeSelect>
      )}
    </LabeledField>
  );
}

/** Someone who cannot add an automation opens the form to try it. */
function packFormTitle(name: string, repo: string | undefined, mayAdd: boolean): string {
  if (mayAdd) return `Add “${name}”${repo ? ` to ${repo}` : ""}`;
  return `Try “${name}”${repo ? ` in ${repo}` : ""}`;
}

function PackFormButtons({
  busy,
  starting,
  blocked,
  canTry,
  onTry,
  onClose,
}: {
  /** The pack is being added. */
  busy: boolean;
  /** A trial is being started. */
  starting: boolean;
  /** The schedule is not valid. */
  blocked: boolean;
  canTry: boolean;
  onTry: () => void;
  onClose: () => void;
}) {
  const admin = useAccessGate("admin");
  const mayTry = useAccessGate("act");
  const locked = busy || starting || blocked;
  return (
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
        {starting ? "Close" : "Cancel"}
      </Button>
      {canTry ? (
        <Button
          type="button"
          variant="outline"
          disabled={locked || !mayTry.allowed}
          title={mayTry.hint}
          aria-busy={starting || undefined}
          onClick={onTry}
        >
          {starting ? "Starting…" : "Try it once"}
        </Button>
      ) : null}
      <Button
        type="submit"
        disabled={locked || !admin.allowed}
        title={admin.hint}
        aria-busy={busy || undefined}
      >
        {busy ? "Adding…" : "Add automation"}
      </Button>
    </DialogFooter>
  );
}

function PackForm({
  pack,
  repos,
  trialsUnavailable,
  target,
  onClose,
  onAdded,
}: {
  pack: AutomationPack;
  repos: readonly PackRepo[];
  trialsUnavailable?: string;
  target: PackTarget;
  onClose: () => void;
  onAdded: (added: AddedAutomation) => void;
}) {
  const [repo, setRepo] = useState(target.repo ?? repos[0]?.name ?? "");
  const [form, setForm] = useState(() => scheduleToForm(target.schedule ?? pack.schedule));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const promptId = useId();
  const schedule = formToSchedule(form);
  const nextRun = useNextRun(schedule);
  const admin = useAccessGate("admin");
  const { trial, start } = useTrial();
  const starting = trial.step === "starting";
  const locked = busy || starting || nextRun?.ok === false;
  const requires = repos.find(({ name }) => name === repo)?.requires ?? [];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked || !admin.allowed) return;
    setBusy(true);
    setError(null);
    const result = await addAutomationPack({ packId: pack.id, repo, schedule });
    setBusy(false);
    if (result.ok) onAdded(result.body);
    else setError(result.error);
  };

  if (trial.step === "started") {
    return <TrialStarted id={pack.id} runId={trial.runId} onClose={onClose} />;
  }
  return (
    <form className="grid min-w-0 gap-4" onSubmit={(event) => void submit(event)}>
      <DialogHeader className="pr-8">
        <DialogTitle className="[overflow-wrap:anywhere]">
          {packFormTitle(pack.name, target.repo, admin.allowed)}
        </DialogTitle>
        <DialogDescription>{pack.description}</DialogDescription>
      </DialogHeader>
      {target.repo ? null : <RepoField repo={repo} repos={repos} onChange={setRepo} />}
      <div className="grid gap-2">
        <ScheduleFields form={form} onChange={setForm} />
        <SchedulePreview schedule={schedule} nextRun={nextRun} />
      </div>
      <ul className="grid list-disc gap-1 pl-4 text-xs [overflow-wrap:anywhere] text-muted-foreground">
        <li>
          {pack.openPr
            ? "Opens a pull request when it has a change. A run with nothing to do opens none."
            : "Does not open pull requests."}
        </li>
        {requires.length > 0 ? (
          <li data-slot="pack-requires">Needs {requires.join(", ")}.</li>
        ) : null}
      </ul>
      <div className="grid min-w-0 gap-1.5">
        <h3 id={promptId} className="text-xs font-medium">
          Prompt
        </h3>
        <pre
          // Scrolls on its own, so the keyboard has to reach it.
          tabIndex={0}
          aria-labelledby={promptId}
          role="region"
          className="max-h-60 overflow-y-auto rounded-md border border-border bg-card px-3 py-2 font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {pack.prompt}
        </pre>
        <p className="text-xs text-subtle-foreground">
          You can edit the prompt later: it is a file in the workspace&rsquo;s{" "}
          <code className="font-mono">prompts</code> folder.
        </p>
      </div>
      {target.tried ? null : <TrialNote unavailable={trialsUnavailable} repo={repo} />}
      <TrialProgress trial={trial} />
      {error ? (
        <p role="alert" className="text-xs [overflow-wrap:anywhere] text-danger">
          {error}
        </p>
      ) : null}
      <PackFormButtons
        busy={busy}
        starting={starting}
        blocked={nextRun?.ok === false}
        canTry={!target.tried && !trialsUnavailable}
        onTry={() => {
          setError(null);
          void start({ id: pack.id, repo, schedule });
        }}
        onClose={onClose}
      />
    </form>
  );
}

function Added({ added, onClose }: { added: AddedAutomation; onClose: () => void }) {
  const link = useRef<HTMLAnchorElement>(null);
  // The button that had focus is gone.
  useEffect(() => link.current?.focus(), []);
  const live = added.reload === "applied";
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="flex items-center gap-2">
          <CircleCheck className="size-4 shrink-0 text-success" aria-hidden="true" />
          Automation added
        </DialogTitle>
        <DialogDescription role="status" className="[overflow-wrap:anywhere]">
          {live
            ? `“${added.automationId}” first runs in ${added.repo} on ${formatTime(added.nextRunAt)}.`
            : added.message}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button asChild>
          <a ref={link} href={automationHash(added.automationId)} onClick={onClose}>
            Open {added.automationId}
          </a>
        </Button>
      </DialogFooter>
    </>
  );
}

/** Why the form cannot be shown, or null when it can. */
function blockedReason(
  packs: ApiResult<AutomationPacksResponse>,
  { packId, repo }: PackTarget,
): string | null {
  if (!packs.ok) return `Could not load the automation: ${packs.error}`;
  const { repos } = packs.body;
  if (!packs.body.packs.some(({ id }) => id === packId)) {
    return "This worker does not have this automation.";
  }
  if (repos === null) return "workspace.toml cannot be read. The Workspace page shows why.";
  if (repos.length === 0) return "The worker has no repository to run it in yet.";
  if (repo && !repos.some(({ name }) => name === repo)) {
    return `The worker no longer runs automations in ${repo}.`;
  }
  return null;
}

function DialogBody({ target, onClose }: { target: PackTarget; onClose: () => void }) {
  const [packs, setPacks] = useState<ApiResult<AutomationPacksResponse> | null>(null);
  const [added, setAdded] = useState<AddedAutomation | null>(null);
  useEffect(() => {
    let stale = false;
    void fetchAutomationPacks().then((result) => {
      if (!stale) setPacks(result);
    });
    return () => {
      stale = true;
    };
  }, []);

  if (added) return <Added added={added} onClose={onClose} />;
  const blocked = packs ? blockedReason(packs, target) : null;
  const pack = packs?.ok ? packs.body.packs.find(({ id }) => id === target.packId) : undefined;
  if (packs?.ok && packs.body.repos && pack && !blocked) {
    return (
      <PackForm
        pack={pack}
        repos={packs.body.repos}
        trialsUnavailable={packs.body.trialsUnavailable}
        target={target}
        onClose={onClose}
        onAdded={setAdded}
      />
    );
  }
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle>Add automation</DialogTitle>
        {blocked ? (
          <DialogDescription role="alert" className="text-danger">
            {blocked}
          </DialogDescription>
        ) : (
          <DialogDescription className="sr-only">Loading the automation</DialogDescription>
        )}
      </DialogHeader>
      {blocked ? null : <div className="skeleton h-40 w-full" aria-hidden="true" />}
    </>
  );
}

/**
 * The dialog for `target`, closed while it is null. Render it where it outlives
 * the list it was opened from: adding a pack empties that list, and the dialog
 * still has the result to show.
 */
export function AddPackDialog({
  target,
  returnFocusId,
  onClose,
}: {
  target: PackTarget | null;
  /** Element focused on close when the opening button is gone. */
  returnFocusId: string;
  onClose: () => void;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={target !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-slot="add-pack-dialog"
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto p-5 sm:max-w-xl"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // Some browsers do not focus a clicked button: the opener is the body then.
          const usable = opener.current?.isConnected && opener.current !== document.body;
          (usable ? opener.current : document.getElementById(returnFocusId))?.focus();
        }}
      >
        {target ? <DialogBody target={target} onClose={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}
