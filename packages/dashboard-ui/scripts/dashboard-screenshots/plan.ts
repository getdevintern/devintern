/**
 * The agent's screenshot plan: which dashboard routes to capture, and in which
 * state. Everything here comes from an agent, so each field is validated and
 * bounded before the browser driver sees it.
 */

export interface Shot {
  route: string;
  title: string;
  reason: string;
  width: number;
  height: number;
  /** Visible label of one tab, toggle or button to activate before capturing. */
  click?: string;
  /** Visible text to scroll into view before capturing, after `click`. */
  focus?: string;
}

export interface ScreenshotPlan {
  shots: Shot[];
  notes: string;
  /** Why entries were left out, for the review prompt and the step result. */
  rejected: string[];
}

/** Longest `click` or `focus` text; a label or heading, not a paragraph. */
export const MAX_TARGET_TEXT = 120;

const ROUTE_PATTERN = /^#\/[A-Za-z0-9._~/?=&%:+-]*$/;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(Math.max(value, min), max))
    : fallback;
}

/** Trimmed target text, undefined when absent; throws when it cannot be honored. */
function parseTargetText(value: unknown, field: "click" | "focus"): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${field} is not text`);
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  if (text.length > MAX_TARGET_TEXT) {
    throw new Error(`${field} is longer than ${MAX_TARGET_TEXT} characters`);
  }
  return text;
}

function parseShot(entry: unknown): Shot {
  if (!entry || typeof entry !== "object") throw new Error("not an object");
  const { route, title, reason, width, height, click, focus } = entry as Record<string, unknown>;
  if (typeof route !== "string" || !ROUTE_PATTERN.test(route)) {
    throw new Error('route is not a dashboard hash route like "#/runs"');
  }
  // A shot without its click or focus would show the wrong state, so an
  // unusable one rejects the entry instead of being ignored.
  const clickText = parseTargetText(click, "click");
  const focusText = parseTargetText(focus, "focus");
  const cleanTitle =
    typeof title === "string"
      ? title
          .replace(/[\r\n[\]]/g, " ")
          .trim()
          .slice(0, 100)
      : "";
  return {
    route,
    title: cleanTitle || `Dashboard ${route}`,
    reason: typeof reason === "string" ? reason.slice(0, 500) : "",
    width: clamp(width, 360, 2560, 1440),
    height: clamp(height, 480, 2400, 900),
    ...(clickText ? { click: clickText } : {}),
    ...(focusText ? { focus: focusText } : {}),
  };
}

/**
 * Validate a plan file. A bad entry is dropped with a reason; a file that is
 * not a plan at all throws.
 *
 * @param raw - Plan file contents
 * @param maxShots - Most entries considered
 */
export function parsePlan(raw: string, maxShots: number): ScreenshotPlan {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("the plan is not a JSON object");
  const { shots: entries, notes } = parsed as { shots?: unknown; notes?: unknown };
  if (!Array.isArray(entries)) throw new Error('the plan has no "shots" array');
  const shots: Shot[] = [];
  const rejected: string[] = [];
  for (const [index, entry] of entries.slice(0, maxShots).entries()) {
    try {
      shots.push(parseShot(entry));
    } catch (error) {
      rejected.push(`shot ${index + 1}: ${(error as Error).message}`);
    }
  }
  return { shots, notes: typeof notes === "string" ? notes.slice(0, 1_000) : "", rejected };
}
