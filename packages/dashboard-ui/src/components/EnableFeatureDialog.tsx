/**
 * Enable a worker feature the advisor suggests: what it will do, where, and the
 * exact change of `workspace.toml`. Nothing changes before the person confirms.
 */

import { useEffect, useRef, useState } from "react";
import { CircleCheck } from "lucide-react";

import { DiffBlock } from "@/components/ai/code-block";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { enableOpportunity, fetchOpportunityChange } from "@/lib/api-advisor-enable";
import type { EnabledOpportunity, OpportunityChange } from "@/lib/api-advisor-enable";
import type { ApiResult } from "@/lib/api-automation-packs";
import { DOCS_ORIGIN } from "@/lib/feedback-links";
import { useReturnFocus } from "@/lib/use-return-focus";

function Enabled({ enabled, onClose }: { enabled: EnabledOpportunity; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  // The button that had focus is gone.
  useEffect(() => close.current?.focus(), []);
  const live = enabled.reload === "applied";
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="flex items-center gap-2">
          {live ? (
            <CircleCheck className="size-4 shrink-0 text-success" aria-hidden="true" />
          ) : null}
          {live ? "Enabled" : "Saved to workspace.toml"}
        </DialogTitle>
        <DialogDescription role="status" className="[overflow-wrap:anywhere]">
          {enabled.message}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button ref={close} type="button" onClick={onClose}>
          Close
        </Button>
      </DialogFooter>
    </>
  );
}

function ChangeReview({
  change,
  onClose,
  onEnabled,
}: {
  change: OpportunityChange;
  onClose: () => void;
  onEnabled: (enabled: EnabledOpportunity) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enable = async () => {
    setBusy(true);
    setError(null);
    const result = await enableOpportunity(change);
    setBusy(false);
    if (result.ok) onEnabled(result.body);
    else setError(result.error);
  };
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="[overflow-wrap:anywhere]">{change.title}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">{change.effect}</DialogDescription>
      </DialogHeader>
      <p className="text-sm [overflow-wrap:anywhere]">
        {change.repos.length === 1 ? "Affects repository " : "Affects repositories "}
        <span className="font-medium">{change.repos.join(", ")}</span>.{" "}
        {change.docsPath ? (
          <a
            className="ref-link"
            href={`${DOCS_ORIGIN}${change.docsPath}`}
            target="_blank"
            rel="noreferrer"
          >
            Read the guide
          </a>
        ) : null}
      </p>
      <DiffBlock diff={change.diff} />
      {error ? (
        <p role="alert" className="text-sm [overflow-wrap:anywhere] text-danger">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" disabled={busy} onClick={() => void enable()}>
          {busy ? "Enabling…" : "Enable"}
        </Button>
      </DialogFooter>
    </>
  );
}

function DialogBody({ opportunityKey, onClose }: { opportunityKey: string; onClose: () => void }) {
  const [change, setChange] = useState<ApiResult<OpportunityChange> | null>(null);
  const [enabled, setEnabled] = useState<EnabledOpportunity | null>(null);
  useEffect(() => {
    let stale = false;
    void fetchOpportunityChange(opportunityKey).then((result) => {
      if (!stale) setChange(result);
    });
    return () => {
      stale = true;
    };
  }, [opportunityKey]);

  if (enabled) return <Enabled enabled={enabled} onClose={onClose} />;
  if (change?.ok) {
    return <ChangeReview change={change.body} onClose={onClose} onEnabled={setEnabled} />;
  }
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle>Enable feature</DialogTitle>
        {change ? (
          <DialogDescription role="alert" className="[overflow-wrap:anywhere] text-danger">
            {change.error}
          </DialogDescription>
        ) : (
          <DialogDescription className="sr-only">Loading the change</DialogDescription>
        )}
      </DialogHeader>
      {change ? null : <div className="skeleton h-40 w-full" aria-hidden="true" />}
    </>
  );
}

/**
 * The dialog for one opportunity, closed while the key is null. Render it where
 * it outlives the list: enabling a feature removes it from there, and the
 * dialog still has the result to show.
 */
export function EnableFeatureDialog({
  opportunityKey,
  returnFocusId,
  onClose,
}: {
  opportunityKey: string | null;
  /** Element focused on close when the opening button is gone. */
  returnFocusId: string;
  onClose: () => void;
}) {
  const focus = useReturnFocus(returnFocusId);
  return (
    <Dialog open={opportunityKey !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-slot="enable-feature-dialog"
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto p-5 sm:max-w-xl"
        {...focus}
      >
        {opportunityKey ? <DialogBody opportunityKey={opportunityKey} onClose={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}
