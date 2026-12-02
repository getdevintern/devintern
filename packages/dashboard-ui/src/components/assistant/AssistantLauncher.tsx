/**
 * Entry point to the assistant: the sidebar button and the Ctrl/Cmd+I
 * shortcut. The panel module (chat, markdown, AI SDK) loads only on first
 * open, so it does not weigh on the dashboard's initial load.
 */

import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Sparkles } from "lucide-react";

import { contextFromRoute } from "@/lib/assistant-context";
import type { AssistantContext } from "@/lib/assistant-context";
import type { Route } from "@/lib/routes";
import { cn } from "@/lib/utils";
// oxlint-disable-next-line import/no-unassigned-import -- entry point and drawer styles
import "./assistant.css";

const AssistantPanel = lazy(() => import("./AssistantPanel"));

/** Ctrl+I, or Cmd+I on a Mac, toggles the panel. */
export function isAssistantShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "i"
  );
}

const isMac = (): boolean =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

export function AssistantLauncher({ route }: { route: Route }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [context, setContext] = useState<AssistantContext | null>(null);

  const toggle = useCallback(() => {
    // Opening from a run, automation, or the workspace pre-fills its chip.
    if (!open) setContext(contextFromRoute(route));
    setOpen(!open);
    setLoaded(true);
  }, [open, route]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isAssistantShortcut(event)) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle]);

  const shortcut = isMac() ? "⌘I" : "Ctrl+I";
  return (
    <>
      <button
        type="button"
        className={cn("dashboard-assistant-button", open && "dashboard-assistant-button-active")}
        aria-expanded={open}
        aria-keyshortcuts="Control+I Meta+I"
        title={`Assistant (${shortcut})`}
        onClick={toggle}
      >
        <Sparkles size={17} aria-hidden="true" />
        <span className="dashboard-assistant-label">Assistant</span>
        <kbd className="dashboard-assistant-kbd">{shortcut}</kbd>
      </button>
      {loaded ? (
        <Suspense fallback={null}>
          <AssistantPanel
            open={open}
            onClose={() => setOpen(false)}
            context={context}
            onClearContext={() => setContext(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
