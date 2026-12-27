/**
 * Scroll positions for Back and Forward.
 *
 * A page is unmounted when the hash changes and loads its data again on the
 * way back, so the browser's own restoration runs while the page is still
 * short and cuts the position to what fits. This remembers where each history
 * entry was left and returns there while the content loads.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";

import { parseHash } from "@/lib/routes";

/**
 * How long content may still arrive. Being tall enough is no sign that it has:
 * a loading placeholder can be as tall, and the data then moves everything.
 * Below the 5 s poll interval, so a poll never moves the page.
 */
export const RESTORE_LIMIT_MS = 4000;

/** Input that means the person has taken over the scroll position. */
const TAKEOVER_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

const STATE_KEY = "scrollKey";

/** The scroll key in a history entry's state, or null for an entry not seen before. */
function readKey(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !(STATE_KEY in state)) return null;
  const key = state[STATE_KEY];
  return typeof key === "string" ? key : null;
}

/** Whether both hashes show the Overview, which has several: none at all, `#/`, and unknown ones. */
function staysOnOverview(from: string, to: string): boolean {
  return parseHash(from).view === "overview" && parseHash(to).view === "overview";
}

let keyCount = 0;

/** Unique across reloads too: old entries keep their keys, but not their positions. */
function newKey(): string {
  return `${Date.now().toString(36)}-${keyCount++}`;
}

function scrollPageTo(top: number): void {
  window.scrollTo({ top, behavior: "instant" });
}

/**
 * Keep the page at `target` while its content loads. Stops when the person
 * takes over or after {@link RESTORE_LIMIT_MS}. A page that stays shorter is
 * left at its bottom.
 */
function holdPosition(target: number, onStop: () => void): () => void {
  const stop = () => {
    clearTimeout(limit);
    observer.disconnect();
    for (const type of TAKEOVER_EVENTS) window.removeEventListener(type, stop, true);
    onStop();
  };
  const apply = () => scrollPageTo(target); // the browser cuts this to the page's height
  const limit = setTimeout(stop, RESTORE_LIMIT_MS);
  // Runs before paint, so content that arrives late is never shown elsewhere.
  const observer = new window.ResizeObserver(apply);
  observer.observe(document.body);
  for (const type of TAKEOVER_EVENTS) {
    window.addEventListener(type, stop, { capture: true, passive: true });
  }
  apply();
  return stop;
}

/** Positions of this page load's history entries, and the restoration in progress. */
export class ScrollMemory {
  private readonly positions = new Map<string, number>();
  private current: string;
  /** Where to go once the new page is rendered; null when nothing is due. */
  private pending: number | null = null;
  private hold: { target: number; stop: () => void } | null = null;
  /** Hash of the rendered page. */
  private hash = window.location.hash;

  constructor() {
    this.current = readKey(window.history.state) ?? newKey();
  }

  /** Mark the open history entry as the current one. */
  stamp(): void {
    if (readKey(window.history.state) === this.current) return;
    window.history.replaceState({ [STATE_KEY]: this.current }, "");
  }

  /** The hash changed: remember the page being left and look up the new one. */
  arrive(): void {
    const key = readKey(window.history.state);
    // Two quick steps can both be reported after the second one.
    if (key === this.current) return;
    // Mid-restoration the page is not where the person left it yet.
    this.positions.set(this.current, this.hold?.target ?? this.pending ?? window.scrollY);
    this.hold?.stop();
    this.current = key ?? newKey();
    this.stamp();
    if (key === null && staysOnOverview(this.hash, window.location.hash)) {
      // The Overview stays mounted, and the link may already have gone to one of its sections.
      this.pending = null;
      return;
    }
    this.pending = this.positions.get(this.current) ?? 0;
  }

  /** `popstate`: handle the moves that keep the hash, as those fire no `hashchange`. */
  popped(): void {
    if (window.location.hash !== this.hash) return;
    if (readKey(window.history.state) === null) {
      // A link to the page already open replaced its entry, and with it the key.
      this.stamp();
      return;
    }
    this.arrive();
    this.rendered();
  }

  /** The current page is in the document: scroll it if that is due. */
  rendered(): void {
    this.hash = window.location.hash;
    const target = this.pending;
    if (target === null) return;
    this.pending = null;
    if (target <= 0) {
      scrollPageTo(0);
      return;
    }
    const stop = holdPosition(target, () => {
      this.hold = null;
    });
    this.hold = { target, stop };
  }

  /** Stop a restoration in progress, leaving the page where it is. */
  cancel(): void {
    this.hold?.stop();
  }
}

/**
 * Return to each history entry's scroll position on Back and Forward, and
 * start pages opened by a link at the top. `route` must be a new object per
 * navigation. Call the returned function on `hashchange`, before anything
 * renders the new page.
 */
export function useScrollMemory(route: object): () => void {
  const memory = useMemo(() => new ScrollMemory(), []);

  // Before the pages' own effects, so a link to a section still ends up there.
  useLayoutEffect(() => memory.rendered(), [memory, route]);

  useEffect(() => {
    memory.stamp();
    const onPopState = () => memory.popped();
    // The browser keeps restoring reloads and returns from other sites, which
    // is over once the page has loaded; from then on it would only interfere.
    const takeOver = () => {
      window.history.scrollRestoration = "manual";
    };
    const handBack = () => {
      window.history.scrollRestoration = "auto";
    };
    if (document.readyState === "complete") takeOver();
    window.addEventListener("pageshow", takeOver);
    window.addEventListener("pagehide", handBack);
    window.addEventListener("popstate", onPopState);
    return () => {
      memory.cancel();
      handBack();
      window.removeEventListener("pageshow", takeOver);
      window.removeEventListener("pagehide", handBack);
      window.removeEventListener("popstate", onPopState);
    };
  }, [memory]);

  return useCallback(() => memory.arrive(), [memory]);
}
