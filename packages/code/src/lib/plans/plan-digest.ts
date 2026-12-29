/**
 * The plan as the `get_plan` MCP tools return it. A whole {@link PlanView}
 * repeats every review verdict and grows past what MCP clients accept as one
 * tool result, so agents get it with the repeated text shortened, and read one
 * task in full by naming it. Whatever is shortened belongs to a task, so it is
 * always reachable that way. The dashboard and `worker plans show` use the
 * unshortened view.
 */

import { CONFORMANCE_VERDICT_EVENT, parseStoredVerdict, REQUIREMENT_STATUSES } from "./conformance";
import type { ConformanceVerdict, StoredVerdict } from "./conformance";
import { INTERFACE_VERDICT_EVENT, parsePair, parseStoredInterfaceVerdict } from "./interface-check";
import { readPlanView } from "./plan-view";
import type { PlanTaskView, PlanView, TaskInterfaceVerdict } from "./plan-view";

type PlanEvent = PlanView["events"][number];

/** Longest text of a task's event in the shortened plan, not counting the ellipsis. */
const MAX_EVENT_TEXT_CHARS = 2_000;

/** What a shortened plan says about itself, one note per kind of shortening. */
const NOTES = {
  briefs: "the `brief` of a draft's tasks is left out",
  met: "conformance items with status `met` are counted in `met`, not listed",
  pairs: "an interface mismatch lists its items under one of its two tasks (`itemsUnder`)",
  verdicts: "verdict events carry counts instead of items",
  text: `event texts over ${MAX_EVENT_TEXT_CHARS} characters end in \`…\``,
} as const;

type Note = keyof typeof NOTES;

/** Sentence for the tool descriptions: what is shortened and how to read the rest. */
export const SHORTENED_PLAN_DESCRIPTION =
  "Review text is shortened, and `shortened` says how: `met` conformance items are only counted " +
  "(all others are listed with their evidence) and verdict events carry counts. Pass `task` (a " +
  "localId) to get that one task and its recent events in full (on a draft, with its brief) instead of the whole plan.";

/** Description of the `task` argument. */
export const PLAN_TASK_DESCRIPTION =
  "localId (or task key) of one plan task: return only that task and its recent events, in full";

/** Result of {@link readPlanForAgent}. */
export type AgentPlanRead =
  | { ok: true; document: object }
  | { ok: false; missing: "plan" | "task"; error: string };

function statusCounts(items: ConformanceVerdict["items"]): Record<string, number> {
  return Object.fromEntries(
    REQUIREMENT_STATUSES.map((status) => [
      status,
      items.filter((item) => item.status === status).length,
    ]),
  );
}

function shortenConformance(verdict: StoredVerdict, notes: Set<Note>) {
  const open = verdict.items.filter((item) => item.status !== "met");
  const met = verdict.items.length - open.length;
  if (met === 0) return verdict;
  notes.add("met");
  return { ...verdict, met, items: open };
}

/** Both tasks of a pair carry its verdict: only the first of them lists the items. */
function shortenInterface(
  review: TaskInterfaceVerdict,
  listed: ReadonlySet<string>,
  notes: Set<Note>,
) {
  if (review.items.length === 0 || !listed.has(review.with)) return review;
  notes.add("pairs");
  const { items: _items, ...rest } = review;
  return { ...rest, itemsUnder: review.with };
}

function shortenTasks(tasks: readonly PlanTaskView[], notes: Set<Note>) {
  const listed = new Set<string>();
  return tasks.map((task) => {
    const { brief, ...rest } = task;
    const { conformance, interfaces } = rest;
    if (brief !== undefined) notes.add("briefs");
    const short = {
      ...rest,
      ...(conformance ? { conformance: shortenConformance(conformance, notes) } : {}),
      ...(interfaces
        ? { interfaces: interfaces.map((review) => shortenInterface(review, listed, notes)) }
        : {}),
    };
    listed.add(task.localId);
    return short;
  });
}

/** Counts that stand in for a verdict event's items, or null when it has none to replace. */
function verdictCounts(event: PlanEvent): object | null {
  if (event.kind === CONFORMANCE_VERDICT_EVENT) {
    const verdict = parseStoredVerdict(event);
    return verdict && verdict.items.length > 0 ? statusCounts(verdict.items) : null;
  }
  if (event.kind === INTERFACE_VERDICT_EVENT) {
    const verdict = parseStoredInterfaceVerdict(event);
    return verdict && verdict.items.length > 0 ? { mismatches: verdict.items.length } : null;
  }
  return null;
}

function isAbout(event: PlanEvent, task: PlanTaskView): boolean {
  const { taskKey, localId, pair } = event.detail;
  return (
    (task.taskKey !== undefined && taskKey === task.taskKey) ||
    localId === task.localId ||
    parsePair(pair)?.includes(task.localId) === true
  );
}

function shortenText(value: unknown, notes: Set<Note>): unknown {
  if (typeof value !== "string" || value.length <= MAX_EVENT_TEXT_CHARS) return value;
  notes.add("text");
  return `${value.slice(0, MAX_EVENT_TEXT_CHARS).trimEnd()}…`;
}

function shortenEvent(
  event: PlanEvent,
  tasks: readonly PlanTaskView[],
  notes: Set<Note>,
): PlanEvent {
  // Only a task's events can be read in full with `task`.
  if (!tasks.some((task) => isAbout(event, task))) return event;
  const counts = verdictCounts(event);
  if (counts) notes.add("verdicts");
  const { items, ...rest } = event.detail;
  const detail = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [key, shortenText(value, notes)]),
  );
  return {
    ...event,
    detail: { ...detail, ...(counts ?? (items === undefined ? {} : { items })) },
  };
}

/** The plan with repeated review text shortened; `shortened` says what, when anything was. */
function shortenPlan(view: PlanView): object {
  const notes = new Set<Note>();
  const tasks = shortenTasks(view.tasks, notes);
  const events = view.events.map((event) => shortenEvent(event, view.tasks, notes));
  const short = { ...view, tasks, events };
  if (notes.size === 0) return short;
  const what = [...notes].map((note) => NOTES[note]).join("; ");
  return {
    shortened: `Shortened: ${what}. Call get_plan with \`task\` set to a localId for that task in full.`,
    ...short,
  };
}

/**
 * Read a plan for an agent: the whole plan shortened, or one task in full.
 *
 * @param workspaceDir - Workspace home
 * @param planId - The plan
 * @param taskRef - localId or task key of the only task to return, unshortened
 */
export function readPlanForAgent(
  workspaceDir: string,
  planId: string,
  taskRef?: string,
): AgentPlanRead {
  const view = readPlanView(workspaceDir, planId);
  if (!view) return { ok: false, missing: "plan", error: `plan ${planId} not found` };
  if (taskRef === undefined) return { ok: true, document: shortenPlan(view) };
  const task =
    view.tasks.find((entry) => entry.localId === taskRef) ??
    view.tasks.find((entry) => entry.taskKey === taskRef);
  if (!task) {
    const known = view.tasks.map((entry) => entry.localId).join(", ");
    const error = `plan ${planId} has no task "${taskRef}"; its tasks are: ${known}`;
    return { ok: false, missing: "task", error };
  }
  return {
    ok: true,
    document: {
      id: view.id,
      title: view.title,
      status: view.status,
      tasks: [task],
      events: view.events.filter((event) => isAbout(event, task)),
    },
  };
}
