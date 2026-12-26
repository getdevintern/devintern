/** Confirm pausing an automation that a finding is about. */

import { useRef, useState } from "react";

import { ADVISOR_SECTION_ID } from "@/components/overview/focus";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { pauseAutomation } from "@/lib/pause-automation";
import type { PausedAutomation } from "@/lib/pause-automation";

/** What pausing did, as a sentence. */
export function pausedNotice({ automationId, reload, message }: PausedAutomation): string {
  return reload === "applied"
    ? `Paused “${automationId}”. It no longer runs on its schedule.`
    : `Paused “${automationId}”: ${message}`;
}

export function PauseAutomationDialog({
  automationId,
  onClose,
  onPaused,
}: {
  /** The dialog is closed while this is null. */
  automationId: string | null;
  onClose: () => void;
  onPaused: (paused: PausedAutomation) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The controlled dialog has no trigger, so it returns focus by itself.
  const opener = useRef<HTMLElement | null>(null);
  const close = () => {
    setError(null);
    onClose();
  };
  const confirm = async () => {
    if (automationId === null || busy) return;
    setBusy(true);
    setError(null);
    const result = await pauseAutomation(automationId);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    opener.current = null;
    close();
    onPaused(result.body);
  };
  return (
    <Dialog open={automationId !== null} onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent
        data-slot="pause-automation-dialog"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // The finding is gone after pausing: stay in the section instead.
          (opener.current ?? document.getElementById(ADVISOR_SECTION_ID))?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">Pause “{automationId}”?</DialogTitle>
          <DialogDescription>
            This sets <code className="font-mono">enabled = false</code> for it in{" "}
            <code className="font-mono">workspace.toml</code> and changes nothing else. A run in
            progress finishes. Set it back to <code className="font-mono">true</code> to resume.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-xs [overflow-wrap:anywhere] text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void confirm()}
          >
            {busy ? "Pausing…" : "Pause automation"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
