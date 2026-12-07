import { useCallback, useEffect, useRef, useState } from "react";

import { AssistantNotServedError, fetchAssistantStatus } from "@/lib/assistant-api";
import type { AssistantStatus } from "@/lib/assistant-api";

/** Slow re-check while the drawer is open (limits reset, harnesses get installed). */
export const STATUS_POLL_MS = 60_000;

interface StatusState {
  status: AssistantStatus | null;
  error: string | null;
  /** The last probe found no assistant on this dashboard (404). */
  notServed: boolean;
  refresh: () => void;
}

/**
 * `GET /api/assistant/status`, fetched whenever the drawer opens and every
 * {@link STATUS_POLL_MS} while it stays open, plus once right after a usage
 * limit's reset time so the input unlocks on time.
 *
 * @param open - Whether the drawer is open
 */
export function useAssistantStatus(open: boolean): StatusState {
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notServed, setNotServed] = useState(false);
  const seq = useRef(0);

  const refresh = useCallback(() => {
    const current = ++seq.current;
    fetchAssistantStatus()
      .then((next) => {
        if (current !== seq.current) return;
        setStatus(next);
        setError(null);
        setNotServed(false);
      })
      .catch((cause: unknown) => {
        if (current !== seq.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setNotServed(cause instanceof AssistantNotServedError);
      });
  }, []);

  useEffect(() => {
    if (!open) return;
    refresh();
    const timer = setInterval(refresh, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [open, refresh]);

  const limitedUntil = status?.limitedUntil;
  useEffect(() => {
    if (!open || limitedUntil === undefined) return;
    const wait = limitedUntil - Date.now();
    if (wait <= 0 || wait > STATUS_POLL_MS) return;
    const timer = setTimeout(refresh, wait + 1000);
    return () => clearTimeout(timer);
  }, [open, limitedUntil, refresh]);

  return { status, error, notServed, refresh };
}
