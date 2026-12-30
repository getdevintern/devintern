/**
 * Trying an automation once: what a trial does, the dialog for a configured
 * automation, and the started state it shares with the dialog that adds a pack.
 */

import { useEffect, useRef, useState } from "react";
import { FlaskConical } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAccessGate } from "@/lib/access";
import type { AutomationSchedule } from "@/lib/api";
import { fetchAutomationPacks } from "@/lib/api-automation-packs";
import { useTrial } from "@/lib/api-trials";
import type { TrialState } from "@/lib/api-trials";
import { isDemoMode } from "@/lib/demo";
import { CodeAndLinks } from "@/lib/markdown";
import { runHash, runsHash } from "@/lib/routes";
import { jobKind, jobTitle } from "@/lib/scheduled-jobs";

/** What a trial costs and what it leaves alone, or why there can be none. */
export function TrialNote({ unavailable, repo }: { unavailable?: string; repo?: string }) {
  return (
    <p
      className="text-xs [overflow-wrap:anywhere] text-muted-foreground"
      data-slot={unavailable ? "trial-unavailable" : "trial-note"}
    >
      {unavailable ? (
        <>
          You cannot try it from here yet. <CodeAndLinks>{unavailable}</CodeAndLinks>
        </>
      ) : (
        <>
          <span className="text-foreground">Try it once</span> runs the agent one time
          {repo ? ` in ${repo}` : ""} and uses your subscription like any run. Nothing is pushed and
          no pull request is opened.
        </>
      )}
    </p>
  );
}

/** Starting and failed; the started state replaces the dialog's content. */
export function TrialProgress({ trial }: { trial: TrialState }) {
  if (trial.step === "failed") {
    return (
      <p role="alert" className="text-xs [overflow-wrap:anywhere] text-danger">
        {trial.error}
      </p>
    );
  }
  return (
    <p role="status" className="text-xs text-muted-foreground empty:hidden">
      {trial.step === "starting"
        ? "Starting the trial. If the worker is busy, it begins when a slot is free, also if you close this."
        : null}
    </p>
  );
}

/** Dialog content once the trial runs: a link to its run page. */
export function TrialStarted({
  id,
  runId,
  onClose,
}: {
  id: string;
  runId?: number;
  onClose: () => void;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  // The button that had focus is gone.
  useEffect(() => link.current?.focus(), []);
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle>Trial started</DialogTitle>
        <DialogDescription role="status">
          The run page shows the report and the diff when the agent is done.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button asChild>
          <a
            ref={link}
            href={runId === undefined ? runsHash({ search: id }) : runHash(runId)}
            onClick={onClose}
          >
            {runId === undefined ? "Open runs" : `Open run #${runId}`}
          </a>
        </Button>
      </DialogFooter>
    </>
  );
}

/** Whether trials can start here; null while it is being asked. */
function useTrialsUnavailable(): { reason?: string } | null {
  const [answer, setAnswer] = useState<{ reason?: string } | null>(null);
  useEffect(() => {
    let stale = false;
    void fetchAutomationPacks().then((result) => {
      // A failed read must not hide the button: the server still refuses with a reason.
      if (!stale) setAnswer(result.ok ? { reason: result.body.trialsUnavailable } : {});
    });
    return () => {
      stale = true;
    };
  }, []);
  return answer;
}

function TryDialogBody({
  automation,
  onClose,
}: {
  automation: AutomationSchedule;
  onClose: () => void;
}) {
  const { trial, start } = useTrial();
  const availability = useTrialsUnavailable();
  const { id, repo } = automation;
  if (trial.step === "started") {
    return <TrialStarted id={id} runId={trial.runId} onClose={onClose} />;
  }
  const starting = trial.step === "starting";
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="[overflow-wrap:anywhere]">Try “{jobTitle(automation)}”</DialogTitle>
        <DialogDescription>
          See what it would do now. Its schedule and settings stay as they are.
        </DialogDescription>
      </DialogHeader>
      {availability ? (
        <TrialNote unavailable={availability.reason} repo={repo} />
      ) : (
        <div className="skeleton h-8 w-full" role="status" aria-label="Checking the worker" />
      )}
      <TrialProgress trial={trial} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {starting || availability?.reason ? "Close" : "Cancel"}
        </Button>
        {availability?.reason ? null : (
          <Button
            type="button"
            disabled={starting || !availability}
            aria-busy={starting || undefined}
            onClick={() => void start({ id })}
          >
            {starting ? "Starting…" : "Try it once"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

/** "Try it once" for a configured automation, enabled or not; nothing for the other job types. */
export function TryAutomationButton({
  automation,
  onDone,
}: {
  automation: AutomationSchedule;
  /** Called when the dialog closes, to read what the trial changed. */
  onDone?: () => void;
}) {
  const act = useAccessGate("act");
  const [open, setOpen] = useState(false);
  if (isDemoMode() || jobKind(automation) !== "automation") return null;
  const inFlight = automation.activity !== undefined;
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) onDone?.();
  };
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="auto-touch"
        disabled={inFlight || !act.allowed}
        title={
          act.hint ??
          (inFlight ? "An occurrence is already in flight" : "Run once without a pull request")
        }
        aria-label={`Try ${jobTitle(automation)} once`}
        onClick={() => setOpen(true)}
      >
        <FlaskConical aria-hidden="true" />
        <span className="auto-run-label">Try it once</span>
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent data-slot="try-automation-dialog" className="flex flex-col gap-4 p-5">
          {open ? <TryDialogBody automation={automation} onClose={() => change(false)} /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
