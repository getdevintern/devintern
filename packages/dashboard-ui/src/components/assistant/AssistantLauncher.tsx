/**
 * Entry point to the assistant: the floating bottom-right button, the Ctrl/Cmd+I
 * shortcut, and the Ask buttons and chat links on run, PR and automation
 * pages (through `openAssistant`). The panel module (chat, markdown, AI SDK)
 * loads only on first open, so it does not weigh on the dashboard's initial
 * load.
 */

import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Sparkles } from "lucide-react";

import { ASSISTANT_STATUS_URL, assistantFetch } from "@/lib/assistant-api";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { ChatSelection, ComposerDraft } from "@/lib/assistant-bus";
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

/**
 * Whether this dashboard serves the assistant: one probe of the status route
 * on mount. A dashboard server without the assistant answers any unknown
 * `/api` path with 404, so a 404 hides the launcher instead of offering a
 * drawer that can only say "Could not reach the assistant". Any other answer
 * (including a disabled status or a network error) shows it, since the
 * drawer explains those itself. Hidden until the probe answers.
 */
function useAssistantServed(): boolean {
  const [served, setServed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    assistantFetch(ASSISTANT_STATUS_URL, { signal: controller.signal })
      .then((response) => setServed(response.status !== 404))
      .catch(() => {
        if (!controller.signal.aborted) setServed(true);
      });
    return () => controller.abort();
  }, []);
  return served;
}

export function AssistantLauncher({ route }: { route: Route }) {
  const served = useAssistantServed();
  return served ? <AssistantEntry route={route} /> : null;
}

function AssistantEntry({ route }: { route: Route }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [context, setContext] = useState<AssistantContext | null>(null);
  // Set by an Ask button: the chip is the subject of a new page chat.
  const [asSubject, setAsSubject] = useState(false);
  const [selection, setSelection] = useState<ChatSelection | null>(null);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);

  const toggle = useCallback(() => {
    // Opening from a run, automation, or the workspace pre-fills its chip.
    if (!open) {
      setContext(contextFromRoute(route));
      setAsSubject(false);
    }
    setOpen(!open);
    setLoaded(true);
  }, [open, route]);

  useEffect(
    () =>
      onOpenAssistant((request) => {
        setSelection((current) => ({
          seq: (current?.seq ?? 0) + 1,
          ...(request.kind === "chat" ? { chatId: request.chatId } : {}),
        }));
        setContext(
          request.kind === "ask"
            ? request.context
            : request.kind === "workspace"
              ? (request.pageContext ?? null)
              : null,
        );
        setAsSubject(request.kind === "ask");
        const text = request.kind === "chat" ? undefined : request.draft;
        const send = request.kind === "workspace" && request.send === true;
        const files = request.kind === "workspace" ? request.files : undefined;
        setDraft(
          text
            ? (current) => ({
                seq: (current?.seq ?? 0) + 1,
                text,
                ...(send && { send }),
                ...(files && { files }),
              })
            : null,
        );
        setOpen(true);
        setLoaded(true);
      }),
    [],
  );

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
        <span>Assistant</span>
      </button>
      {loaded ? (
        <Suspense fallback={null}>
          <AssistantPanel
            open={open}
            onClose={() => setOpen(false)}
            context={context}
            asSubject={asSubject}
            selection={selection}
            draft={draft}
            onClearContext={() => setContext(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
