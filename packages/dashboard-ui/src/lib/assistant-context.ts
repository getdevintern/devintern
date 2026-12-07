/**
 * Page context for the assistant: opening the drawer from a run, an
 * automation, or the Workspace view pre-fills a chip naming that page.
 *
 * Wire shape: the first user message of a chat carries the chip in its
 * metadata; the message text stays what the user typed:
 *
 * ```json
 * {
 *   "role": "user",
 *   "parts": [{ "type": "text", "text": "Why did this fail?" }],
 *   "metadata": {
 *     "context": { "kind": "run", "runId": 42 },
 *     "contextPrefix": "[Context: run 42]"
 *   }
 * }
 * ```
 *
 * `context` is one of `{ kind: "run", runId: number, pr?: { repo, number } }`,
 * `{ kind: "pr", repo: string, number: number }`,
 * `{ kind: "automation", automationId: string }`, `{ kind: "orchestrator" }`,
 * `{ kind: "plan", planId: string, title: string }`, or `{ kind: "workspace" }`.
 * `contextPrefix` is the same thing as one line of text, ready for the server
 * to prepend to the turn's prompt.
 *
 * The first message's context also fixes the chat's kind on the server: a
 * run, PR or automation context starts a page chat about that subject (needs
 * `act`), anything else a workspace chat (needs `admin`). Without `admin`, an
 * orchestrator or plan context starts a confined plan chat (a page chat).
 */

import type { Route } from "./routes";

/** A PR by repo (`[[repos]] name` or GitHub `owner/name`) and number. */
export interface PrRef {
  repo: string;
  number: number;
}

export type AssistantContext =
  /** `failed` only picks the starter prompts; the server reads the run itself. */
  | { kind: "run"; runId: number; pr?: PrRef; failed?: boolean }
  | { kind: "pr"; repo: string; number: number }
  | { kind: "automation"; automationId: string }
  /** The Orchestrator tab's composer: the person wants a plan. */
  | { kind: "orchestrator" }
  | { kind: "plan"; planId: string; title: string }
  | { kind: "workspace" };

/** A context that starts a page chat (about one run, PR or automation). */
export type SubjectContext = Extract<AssistantContext, { kind: "run" | "pr" | "automation" }>;

/** Whether a context starts a page chat rather than a workspace chat. */
export function isSubjectContext(
  context: AssistantContext | null | undefined,
): context is SubjectContext {
  return context?.kind === "run" || context?.kind === "pr" || context?.kind === "automation";
}

/** Metadata of a user message sent from the drawer. */
export interface AssistantMessageMetadata {
  /** The chat's subject (decides the kind of a new chat on the server). */
  context?: AssistantContext;
  /**
   * The page the drawer was opened from with the global button or shortcut:
   * shown as the chip and passed on as text, but a workspace chat stays one.
   */
  pageContext?: AssistantContext;
  contextPrefix?: string;
}

/**
 * The Ask context of a run: the run, with the PR it opened attached when it
 * has one; failed runs also get "Why did this fail?".
 */
export function runAskContext(run: {
  id: number;
  status: string;
  repo?: string;
  prNumber?: number;
}): SubjectContext {
  const failed =
    run.status === "failed" || run.status === "escalated" || run.status === "abandoned";
  return {
    kind: "run",
    runId: run.id,
    ...(run.repo && run.prNumber !== undefined
      ? { pr: { repo: run.repo, number: run.prNumber } }
      : {}),
    ...(failed ? { failed: true } : {}),
  };
}

/** The context a page offers, or null for pages without one. */
export function contextFromRoute(route: Route): AssistantContext | null {
  switch (route.view) {
    case "run":
      return { kind: "run", runId: route.id };
    case "automation":
      return { kind: "automation", automationId: route.id };
    case "workspace":
      return { kind: "workspace" };
    default:
      return null;
  }
}

/** Chip label, e.g. "Run #42". */
export function contextLabel(context: AssistantContext): string {
  switch (context.kind) {
    case "run":
      return `Run #${context.runId}`;
    case "pr":
      return `PR ${context.repo}#${context.number}`;
    case "automation":
      return `Automation ${context.automationId}`;
    case "orchestrator":
      return "Orchestrator";
    case "plan":
      return `Plan: ${context.title}`;
    case "workspace":
      return "Workspace";
  }
}

/** Ask DevIntern for changes: the starter that leads to a `propose_pr_feedback` card. */
export const ASK_FOR_CHANGES_PROMPT = "Ask DevIntern for changes…";

/**
 * Clickable suggestions under the chip of an empty page chat (static: two
 * to four per subject).
 */
export function subjectStarterPrompts(context: SubjectContext): string[] {
  switch (context.kind) {
    case "run":
      return [
        ...(context.failed ? ["Why did this fail?"] : []),
        "Summarize the outcome",
        "Turn its suggestions into tasks",
        ...(context.pr ? ["Review the PR it opened"] : []),
      ];
    case "pr":
      return ["Review this PR", "What's risky here?", ASK_FOR_CHANGES_PROMPT];
    case "automation":
      return ["What did the last run find?", "How often does it fail, and why?"];
  }
}

/** The `?subject=` value of `GET /api/assistant/chats` for a subject's chats. */
export function subjectQuery(context: SubjectContext): string {
  switch (context.kind) {
    case "run":
      return JSON.stringify({ kind: "run", runId: context.runId });
    case "pr":
      return JSON.stringify({ kind: "pr", repo: context.repo, number: context.number });
    case "automation":
      return JSON.stringify({ kind: "automation", automationId: context.automationId });
  }
}

/** One-line prompt prefix for the context, e.g. "[Context: run 42]". */
function contextPrefix(context: AssistantContext): string {
  switch (context.kind) {
    case "run":
      return context.pr
        ? `[Context: run ${context.runId}, PR ${context.pr.repo}#${context.pr.number}]`
        : `[Context: run ${context.runId}]`;
    case "pr":
      return `[Context: PR ${context.repo}#${context.number}]`;
    case "automation":
      return `[Context: automation ${context.automationId}]`;
    case "orchestrator":
      return "[Context: orchestrator]";
    case "plan":
      return `[Context: plan ${context.planId}, titled ${JSON.stringify(context.title)}]`;
    case "workspace":
      return "[Context: workspace]";
  }
}

/**
 * Metadata for a message sent with a context chip. `asSubject` (an Ask
 * button) makes a run, PR or automation the subject of a new page chat;
 * without it the chip is only the page the user is looking at.
 */
export function contextMetadata(
  context: AssistantContext,
  options: { asSubject?: boolean } = {},
): AssistantMessageMetadata {
  // `failed` is UI-only; the server reads the run.
  const wire = context.kind === "run" ? withoutFailed(context) : context;
  const prefix = contextPrefix(context);
  if (isSubjectContext(wire) && !options.asSubject) {
    return { pageContext: wire, contextPrefix: prefix };
  }
  return { context: wire, contextPrefix: prefix };
}

function withoutFailed(context: Extract<AssistantContext, { kind: "run" }>): AssistantContext {
  return {
    kind: "run",
    runId: context.runId,
    ...(context.pr ? { pr: context.pr } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePrRef(repo: unknown, number: unknown): PrRef | null {
  return typeof repo === "string" && repo !== "" && typeof number === "number"
    ? { repo, number }
    : null;
}

/** The context in a stored message's metadata, if any. */
export function messageContext(metadata: unknown): AssistantContext | null {
  if (!isRecord(metadata)) return null;
  const context = isRecord(metadata.context)
    ? metadata.context
    : isRecord(metadata.pageContext)
      ? metadata.pageContext
      : null;
  if (!context) return null;
  if (context.kind === "run" && typeof context.runId === "number") {
    const pr = isRecord(context.pr) ? parsePrRef(context.pr.repo, context.pr.number) : null;
    return { kind: "run", runId: context.runId, ...(pr ? { pr } : {}) };
  }
  if (context.kind === "pr") {
    const pr = parsePrRef(context.repo, context.number);
    return pr ? { kind: "pr", ...pr } : null;
  }
  if (context.kind === "automation" && typeof context.automationId === "string") {
    return { kind: "automation", automationId: context.automationId };
  }
  if (context.kind === "orchestrator") return { kind: "orchestrator" };
  if (context.kind === "plan" && typeof context.planId === "string") {
    const title = typeof context.title === "string" ? context.title : context.planId;
    return { kind: "plan", planId: context.planId, title };
  }
  if (context.kind === "workspace") return { kind: "workspace" };
  return null;
}
