/**
 * Chat kinds and subjects. A chat started from a run, PR or automation page
 * ("Ask") is a `page` chat about that subject; every other chat is a
 * `workspace` chat, including one an `admin` starts from the Orchestrator tab
 * or a plan page (those contexts only focus the prompt). Without `admin`, those
 * two start a confined plan chat instead: a `page` chat with no subject. Kind
 * and subject are fixed by the chat's first message and never change.
 *
 * The UI sends the page it was opened from as the first message's
 * `metadata.context` (see the dashboard's `assistant-context.ts`). It is
 * parsed here, then validated against the workspace (registered repos, the
 * run store, configured automations) and normalized, so a PR named by its
 * GitHub `owner/name` and by its `[[repos]] name` is the same subject.
 */

import { existsSync } from "fs";

import { loadWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { repoGitHubSlug } from "../workspace/env";
import { workspaceConfigPath } from "../workspace/paths";
import { baseWorktreePath } from "../workspace/worker-startup-recovery";
import { findRegisteredRepo } from "../proposals/pr-feedback";
import { RunStore } from "../state/run-recorder";

/** Chat kinds: the workspace assistant, or a chat about one page's subject. */
export const CHAT_KINDS = ["workspace", "page"] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];

/** A PR, by `[[repos]] name` (normalized) and number. */
export interface PrRef {
  repo: string;
  number: number;
}

/** What a page chat is about (stored as JSON in `assistant_chats.subject`). */
export type ChatSubject =
  | { type: "run"; runId: number; pr?: PrRef }
  | { type: "pr"; repo: string; number: number }
  | { type: "automation"; automationId: string };

/** The page context a message carries, as sent by the UI (not yet validated). */
export type WireContext =
  | { kind: "workspace" }
  /** The Orchestrator tab's composer, or a plan's page. */
  | { kind: "orchestrator" }
  | { kind: "plan"; planId: string }
  | { kind: "run"; runId: number; pr?: PrRef }
  | { kind: "pr"; repo: string; number: number }
  | { kind: "automation"; automationId: string };

/** A context that can make a page chat. */
export type SubjectWireContext = Extract<WireContext, { kind: "run" | "pr" | "automation" }>;

export function isSubjectWireContext(context: WireContext): context is SubjectWireContext {
  return context.kind === "run" || context.kind === "pr" || context.kind === "automation";
}

/** An Orchestrator context: it focuses a workspace chat without making a page chat. */
export type FocusContext = Extract<WireContext, { kind: "orchestrator" | "plan" }>;

export function isFocusContext(context: WireContext | undefined): context is FocusContext {
  return context?.kind === "orchestrator" || context?.kind === "plan";
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const AUTOMATION_ID = /^[A-Za-z0-9._-]{1,100}$/;
const REPO_REF = /^[A-Za-z0-9._/-]{1,200}$/;
const PLAN_ID = /^[A-Za-z0-9_-]{1,100}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parsePrRef(repo: unknown, number: unknown): PrRef | null {
  if (typeof repo !== "string" || !REPO_REF.test(repo) || !isPositiveInt(number)) return null;
  return { repo, number };
}

/**
 * Parse a page context from the wire (`{ kind: "run", runId }`, `{ kind:
 * "pr", repo, number }`, `{ kind: "automation", automationId }`, `{ kind:
 * "orchestrator" }`, `{ kind: "plan", planId }`, `{ kind: "workspace" }`). Unknown extra fields are ignored; a malformed context is
 * an error, so a page chat is never silently started as a workspace chat.
 */
export function parseWireContext(value: unknown): Parsed<WireContext> {
  if (!isRecord(value)) return { ok: false, error: "context must be an object with a kind" };
  switch (value.kind) {
    case "workspace":
      return { ok: true, value: { kind: "workspace" } };
    case "orchestrator":
      return { ok: true, value: { kind: "orchestrator" } };
    case "plan":
      if (typeof value.planId !== "string" || !PLAN_ID.test(value.planId)) {
        return { ok: false, error: "plan context needs a valid planId" };
      }
      return { ok: true, value: { kind: "plan", planId: value.planId } };
    case "run": {
      if (!isPositiveInt(value.runId)) {
        return { ok: false, error: "run context needs a positive runId" };
      }
      const pr = isRecord(value.pr) ? parsePrRef(value.pr.repo, value.pr.number) : null;
      return { ok: true, value: { kind: "run", runId: value.runId, ...(pr ? { pr } : {}) } };
    }
    case "pr": {
      const pr = parsePrRef(value.repo, value.number);
      if (!pr) return { ok: false, error: "pr context needs a repo and a positive number" };
      return { ok: true, value: { kind: "pr", ...pr } };
    }
    case "automation":
      if (typeof value.automationId !== "string" || !AUTOMATION_ID.test(value.automationId)) {
        return { ok: false, error: "automation context needs a valid automationId" };
      }
      return { ok: true, value: { kind: "automation", automationId: value.automationId } };
    default:
      return {
        ok: false,
        error: "context kind must be run, pr, automation, orchestrator, plan or workspace",
      };
  }
}

/** Index key of a subject (`run:42`, `pr:web#7`, `automation:weekly-deps`). */
export function subjectKey(subject: ChatSubject): string {
  switch (subject.type) {
    case "run":
      return `run:${subject.runId}`;
    case "pr":
      return `pr:${subject.repo.toLowerCase()}#${subject.number}`;
    case "automation":
      return `automation:${subject.automationId}`;
  }
}

/** Parse a stored `subject` column; null when absent or not a subject. */
export function parseStoredSubject(raw: string | null | undefined): ChatSubject | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const context = parseWireContext({ ...value, kind: value.type });
  if (!context.ok || !isSubjectWireContext(context.value)) return null;
  const { kind, ...rest } = context.value;
  return { type: kind, ...rest } as ChatSubject;
}

/** Parse a stored `focus` column; null when absent or not a focus context. */
export function parseStoredFocus(raw: string | null | undefined): FocusContext | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const context = parseWireContext(value);
  return context.ok && isFocusContext(context.value) ? context.value : null;
}

/** One-line label of a subject (`run #42`, `PR web#7`, `automation weekly-deps`). */
export function subjectLabel(subject: ChatSubject): string {
  switch (subject.type) {
    case "run":
      return `run #${subject.runId}${subject.pr ? ` (PR ${subject.pr.repo}#${subject.pr.number})` : ""}`;
    case "pr":
      return `PR ${subject.repo}#${subject.number}`;
    case "automation":
      return `automation ${subject.automationId}`;
  }
}

/**
 * GitHub `owner/name` of each registered repo, by lower-cased `[[repos]]
 * name`, so a list of PR chats can be matched to PR rows (which show the
 * slug). Empty when the config cannot be loaded.
 */
export function repoSlugsByName(workspaceDir: string): Map<string, string> {
  const slugs = new Map<string, string>();
  try {
    for (const repo of loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).repos) {
      const slug = repoGitHubSlug(repo);
      if (slug) slugs.set(repo.name.toLowerCase(), slug);
    }
  } catch {
    // An unreadable config only drops the slugs; the chats are still listed.
  }
  return slugs;
}

/** A registered repo's `[[repos]] name` and checkout. */
export interface RepoCheckout {
  name: string;
  path: string;
}

/** Every registered repo's checkout; empty when the config cannot be loaded. */
export function registeredCheckouts(workspaceDir: string): RepoCheckout[] {
  try {
    return loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).repos.map((repo) => ({
      name: repo.name,
      path: repoCheckout(workspaceDir, repo),
    }));
  } catch {
    return [];
  }
}

/** A validated subject and the checkout of its repo, when it has one. */
export interface ResolvedSubject {
  subject: ChatSubject;
  /** The subject repo's checkout, readable (never writable) to the chat's agent. */
  checkoutPath?: string;
}

/** Validates page contexts against the workspace. */
export interface SubjectResolver {
  /** Validate and normalize a page context into a subject; an error names what is wrong. */
  resolve(context: SubjectWireContext): Parsed<ResolvedSubject>;
}

/** The checkout a turn may read for `repo`: its `path`, or its base worktree. */
function repoCheckout(workspaceDir: string, repo: RepoConfig): string {
  return repo.path ?? baseWorktreePath(workspaceDir, repo.name);
}

/**
 * The default resolver: repos and automations from `workspace.toml`, runs
 * from the dashboard's run store (`queueDbPath`).
 */
export function workspaceSubjectResolver(
  workspaceDir: string,
  queueDbPath: string,
): SubjectResolver {
  const loadConfig = (): WorkspaceConfig | null => {
    try {
      return loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    } catch {
      return null;
    }
  };
  const resolvePr = (config: WorkspaceConfig | null, ref: PrRef): Parsed<ResolvedSubject> => {
    const repo = config ? findRegisteredRepo(config, ref.repo) : undefined;
    if (!repo) return { ok: false, error: `"${ref.repo}" is not a registered workspace repo` };
    return {
      ok: true,
      value: {
        subject: { type: "pr", repo: repo.name, number: ref.number },
        checkoutPath: repoCheckout(workspaceDir, repo),
      },
    };
  };
  const readRun = (runId: number) => {
    if (!existsSync(queueDbPath)) return null;
    let store: RunStore | null = null;
    try {
      store = new RunStore(queueDbPath, { readonly: true });
      return store.getRun(runId);
    } catch {
      return null;
    } finally {
      store?.close();
    }
  };
  return {
    resolve(context) {
      const config = loadConfig();
      switch (context.kind) {
        case "pr":
          return resolvePr(config, context);
        case "run": {
          const run = readRun(context.runId);
          if (!run) return { ok: false, error: `run ${context.runId} does not exist` };
          const repo = run.repo && config ? findRegisteredRepo(config, run.repo) : undefined;
          // An attached PR that no longer resolves is dropped: the run is still the subject.
          const pr = context.pr ? resolvePr(config, context.pr) : null;
          const prRef = pr?.ok && pr.value.subject.type === "pr" ? pr.value.subject : null;
          return {
            ok: true,
            value: {
              subject: {
                type: "run",
                runId: context.runId,
                ...(prRef ? { pr: { repo: prRef.repo, number: prRef.number } } : {}),
              },
              ...(repo ? { checkoutPath: repoCheckout(workspaceDir, repo) } : {}),
            },
          };
        }
        case "automation": {
          const automation = config?.automations.find((item) => item.id === context.automationId);
          if (!automation) {
            return { ok: false, error: `automation "${context.automationId}" is not configured` };
          }
          const repo =
            automation.repo && config ? findRegisteredRepo(config, automation.repo) : undefined;
          return {
            ok: true,
            value: {
              subject: { type: "automation", automationId: automation.id },
              ...(repo ? { checkoutPath: repoCheckout(workspaceDir, repo) } : {}),
            },
          };
        }
      }
    },
  };
}
