/**
 * Functions that run inside the captured page. {@link pageCall} ships their
 * source, so each one must be self-contained: no imports, no outer variables.
 */

export interface LocateRequest {
  mode: "click" | "focus";
  text: string;
}

export type LocateResult =
  | { found: true; x: number; y: number }
  /** `available`: labels a `click` could have named instead. */
  | { found: false; available: string[] };

export interface PageState {
  /** The app has put something on the page. */
  rendered: boolean;
  /** Nothing announces that it is still loading. */
  idle: boolean;
  /** Changes whenever the layout or text does. */
  signature: string;
}

/**
 * JavaScript that calls `fn` in the page. The argument travels as JSON, so text
 * from the agent's plan is only ever data.
 */
export function pageCall<A, R>(fn: (arg: A) => R, arg: A): string {
  return `(${fn.toString()})(${JSON.stringify(arg)})`;
}

export function readPageState(): PageState {
  const root = document.getElementById("root");
  return {
    rendered: Boolean(root?.childElementCount && root.textContent?.trim()),
    idle:
      document.readyState === "complete" &&
      document.fonts?.status !== "loading" &&
      !document.querySelector('[aria-busy="true"]'),
    signature: [
      location.hash,
      document.querySelectorAll("*").length,
      document.body?.textContent?.length ?? 0,
      document.documentElement?.scrollHeight ?? 0,
    ].join("|"),
  };
}

/**
 * Find the element a shot names by its visible text and scroll it into view.
 * Whitespace and case are ignored, since the page may restyle both.
 *
 * `click` only considers tabs, toggles and buttons, and needs the whole label
 * (a trailing count, as in "Merged 12", may be left out). `focus` considers any
 * element, preferring exact matches, then headings, then the smallest text.
 */
export function locateElement({ mode, text }: LocateRequest): LocateResult {
  const CONTROLS =
    'button, summary, label, [role="tab"], [role="button"], [role="switch"], ' +
    '[role="checkbox"], [role="radio"], [role="menuitem"], [role="option"]';
  const squash = (value: string | null): string => (value ?? "").replace(/\s+/g, "").toLowerCase();
  const visible = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    // Screen-reader-only text is a 1px box.
    return box.width > 1 && box.height > 1 && style.visibility !== "hidden";
  };
  const enabled = (element: Element): boolean =>
    !element.matches(':disabled, [aria-disabled="true"]') &&
    !element.closest('a[href]:not([href^="#"])');
  const inContent = (element: Element): boolean =>
    element.closest('main, [role="dialog"]') !== null;

  const wanted = squash(text);
  /** Lower is better; null does not match. */
  const rank = (element: Element): number | null => {
    const outside = inContent(element) ? 0 : 10;
    const content = squash(element.textContent);
    if (mode === "click") {
      const names = [content, squash(element.getAttribute("aria-label"))];
      if (names.includes(wanted)) return outside;
      return names.some((name) => name.replace(/\(?\d+\+?\)?$/, "") === wanted)
        ? outside + 1
        : null;
    }
    if (!content.includes(wanted)) return null;
    const heading = element.matches('h1, h2, h3, h4, h5, h6, [role="heading"]') ? 0 : 1;
    return outside + (content === wanted ? 0 : 2) + heading;
  };

  const candidates = [
    ...document.body.querySelectorAll(mode === "click" ? CONTROLS : "*:not(script, style)"),
  ].filter((element) => mode === "focus" || enabled(element));
  let best: { element: Element; rank: number; length: number } | undefined;
  for (const element of candidates) {
    const score = rank(element);
    if (score === null || (best && score > best.rank)) continue;
    const length = squash(element.textContent).length;
    const better =
      !best ||
      score < best.rank ||
      length < best.length ||
      (length === best.length && best.element.contains(element));
    if (better && visible(element)) best = { element, rank: score, length };
  }
  if (!best) {
    const labels = mode === "click" ? candidates.filter(visible) : [];
    const names = labels.map((element) =>
      (element.textContent?.trim() || element.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ")
        .slice(0, 40),
    );
    return { found: false, available: [...new Set(names.filter(Boolean))].slice(0, 40) };
  }
  const target = best.element as HTMLElement;
  // Clear the sticky top bar.
  target.style.scrollMarginTop = "96px";
  target.scrollIntoView({
    block: mode === "click" ? "center" : "start",
    inline: "nearest",
    behavior: "instant",
  });
  const box = target.getBoundingClientRect();
  return { found: true, x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
