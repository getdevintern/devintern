/**
 * PM story-generation engine.
 *
 * UI-agnostic orchestration of agent prompts and task-tracker backends,
 * consumed by both the CLI/TUI (index.ts) and desktop hosts. This module
 * (and everything it imports) must never pull in ink/React.
 */

import { runAgent as defaultRunAgent } from "../agent.js";
import { dumpAgentOutput } from "../agent-debug.js";
import { UsageLimitError } from "@devintern/agent-harness";
import type {
  AgentEffort,
  AgentHarness,
  AgentRunResult,
  ResolvedHarness,
} from "@devintern/agent-harness";
import {
  attachmentsGuidanceBlurb,
  cleanupAttachmentStaging,
  stageAttachments,
} from "../attachments.js";
import type { AttachmentRef } from "../attachments.js";
import { createBackend } from "../backends/index.js";
import type { CreatedTask, LabelListResult, TaskBackend } from "../backends/index.js";
import type { Config } from "../config.js";
import { recordCreatedTicket } from "../run-outputs.js";
import type { RecordTicketDeps } from "../run-outputs.js";
import { classifyAuthFailure, describeAgentFailure } from "./agent-failure.js";
import { extractJsonPayload } from "./json.js";
import { defaultPromptsDir, loadPrompt } from "./prompts.js";
import { EngineError } from "./types.js";
import type {
  EngineCallEvents,
  PromptStyle,
  SourceInput,
  StoryDraft,
  SubtaskDraft,
  ProjectRef,
} from "./types.js";
import { DEFAULT_ISSUE_TYPES, getDefaultIssueType, orderIssueTypes } from "../issue-types.js";

export { extractJsonPayload } from "./json.js";
export { defaultPromptsDir, loadPrompt } from "./prompts.js";
export {
  VAGUE_TERMS,
  REQUIRED_DRAFT_SECTIONS,
  REQUIRED_PROMPT_GUIDANCE,
  findVagueTerms,
  lintDraftDescription,
  lintPromptTemplate,
  type VagueTerm,
  type DraftSection,
  type DraftLintResult,
  type PromptTemplateLintResult,
} from "./prompt-guard.js";
export {
  EngineError,
  type EngineCallEvents,
  type EngineErrorCode,
  type PromptStyle,
  type SourceInput,
  type SourceType,
  type StoryDraft,
  type SubtaskDraft,
  type ProjectRef,
} from "./types.js";
export type { CreatedTask, LabelListResult, LabelRef } from "../backends/index.js";

/** Fallback issue types when a supporting backend cannot provide a list. */
export { DEFAULT_ISSUE_TYPES, getDefaultIssueType, orderIssueTypes };

/**
 * Appended to the one corrective re-run when an agent reply fails to parse.
 * Keeps the ask narrow: the same payload, strictly canonical JSON.
 */
const STRICT_JSON_REMINDER = [
  "IMPORTANT: Your previous reply could not be parsed as JSON.",
  "Respond again with ONLY the JSON object this task requires — no narration,",
  "no markdown fences, no comments, no trailing commas. Quote every key with",
  'double quotes and escape any double quotes inside values as \\".',
].join(" ");

export interface GenerateStoryInput {
  source: SourceInput;
  promptStyle: PromptStyle;
  epicKey?: string;
  extraInstructions?: string;
  /** Local files for agent context (staged into a temp dir for the run). */
  attachments?: AttachmentRef[];
}

export interface EditStoryInput {
  current: StoryDraft;
  editPrompt: string;
  issueType: string;
}

export interface DecomposeStoryInput {
  story: StoryDraft;
  sourceType: SourceInput["type"];
  promptStyle: PromptStyle;
}

export interface CreateTaskOptions {
  issueType: string;
  projectKey?: string;
  epicKey?: string;
  /** Existing label ids from {@link LabelRef.id} to apply after create. */
  labels?: string[];
  /** Local files to upload after create when the tracker supports attachments. */
  attachments?: AttachmentRef[];
}

/**
 * In-process trusted-caller extension of {@link CreateTaskOptions}.
 * Not exported — desktop IPC / CLI must never set `labelsPrevalidated`.
 */
interface TrustedCreateTaskOptions extends CreateTaskOptions {
  /**
   * When true, skip the allowlist refetch — caller already constrained ids
   * (e.g. engine tests). Untrusted callers cannot set this via the public type.
   */
  labelsPrevalidated?: boolean;
}

export interface CreateTaskResult {
  task: CreatedTask;
  /** True when an epic link was requested and persisted. */
  epicLinked: boolean;
  /** Present when epic linking was attempted but failed (task still created). */
  epicLinkError?: string;
  /** True when labels were requested and applied successfully. */
  labelsApplied: boolean;
  /** Present when label apply was attempted but failed (task still created). */
  labelsApplyError?: string;
  /** Number of attachments uploaded successfully after create. */
  attachmentsUploaded: number;
  /** Per-file upload failures (task still created). */
  attachmentErrors?: string[];
}

export interface PmEngine {
  readonly backendName: string;
  readonly supportsIssueTypes: boolean;
  readonly supportsEpicLinking: boolean;
  readonly supportsLabels: boolean;
  /** True when inventing label names outside the catalog is allowed (markdown). */
  readonly supportsFreeformLabels: boolean;
  /** True when local files can be uploaded onto created tickets. */
  readonly supportsAttachments: boolean;
  /** Default project/team/board key from tracker config, if any. */
  readonly defaultProjectKey: string | undefined;

  /** List projects, or `undefined` when the backend has no project listing. */
  listProjects(): Promise<ProjectRef[] | undefined>;
  /**
   * List issue types for a project. Returns `[]` when the backend does not
   * support issue types; falls back to {@link DEFAULT_ISSUE_TYPES} when the
   * backend supports them but provides no fetcher. Backend fetch errors
   * propagate so callers can decide how to degrade.
   */
  listIssueTypes(projectKey?: string): Promise<string[]>;
  /**
   * List existing labels for a project/repo/board/team. Returns an empty
   * catalog when the backend does not support labels. Backend fetch errors
   * propagate so callers can decide how to degrade. Soft-capped catalogs set
   * `truncated` so pickers can surface an incomplete-list affordance.
   */
  listLabels(projectKey?: string): Promise<LabelListResult>;

  generateStory(input: GenerateStoryInput, events?: EngineCallEvents): Promise<StoryDraft>;
  editStory(input: EditStoryInput, events?: EngineCallEvents): Promise<StoryDraft>;
  decomposeStory(input: DecomposeStoryInput, events?: EngineCallEvents): Promise<SubtaskDraft[]>;

  createTask(draft: StoryDraft, options: CreateTaskOptions): Promise<CreateTaskResult>;
  createSubtask(
    parentKey: string,
    subtask: SubtaskDraft,
    projectKey?: string,
  ): Promise<CreatedTask>;
}

/** Injectable dependencies for tests. */
export interface EngineDeps {
  runAgent?: typeof defaultRunAgent;
  backend?: TaskBackend;
  /** Env and warning sink for run-output recording; defaults to the process. */
  runOutputs?: RecordTicketDeps;
}

export interface CreateEngineOptions {
  /** Root prompts directory (defaults to the package's bundled prompts/). */
  promptsDir?: string;
  /** Model override passed to every agent call. */
  model?: string;
  /**
   * Reasoning-effort override passed to every agent call alongside `model`.
   * Emitted by harnesses that support it; others ignore it with a warning.
   */
  effort?: AgentEffort;
  /**
   * Base directory for resolving relative backend paths (markdown tasks dir).
   * Defaults to cwd; desktop hosts pass the project directory.
   */
  baseDir?: string;
}

/** One harness the engine may run, in failover order. */
interface AgentCandidate {
  readonly harness: AgentHarness;
  readonly path: string;
  /** Model passed to this harness (`undefined` → CLI default). */
  readonly model?: string;
  /** Effort passed to this harness (primary only). */
  readonly effort?: AgentEffort;
}

/**
 * Per-harness model env var (`claude-code` → `CLAUDE_CODE_MODEL`), matching the
 * worker's `<HARNESS>_MODEL` convention.
 *
 * @param harnessName - Canonical harness name.
 * @returns The env var naming that harness's model.
 */
export function harnessModelEnvKey(harnessName: string): string {
  return `${harnessName.toUpperCase().replace(/-/g, "_")}_MODEL`;
}

/**
 * Build the failover order: the primary with the caller's model/effort (unless
 * it stands in for a dropped first entry, see `Config.agentIsFallback`), then
 * each configured fallback with only its own `<HARNESS>_MODEL` (never the
 * primary's model or effort, which are harness-specific).
 *
 * @param config - Loaded config (primary + optional fallbacks).
 * @param model - Model for the primary (`--model` / `AGENT_MODEL`).
 * @param effort - Effort for the primary (`--effort` / `AGENT_EFFORT`).
 * @returns Ordered candidates, primary first.
 */
function agentCandidates(
  config: Config,
  model: string | undefined,
  effort: AgentEffort | undefined,
): AgentCandidate[] {
  const ownModel = (name: string): string | undefined =>
    process.env[harnessModelEnvKey(name)]?.trim() || undefined;
  // A primary standing in for a dropped first entry gets fallback treatment:
  // the caller's model/effort were meant for the configured first entry.
  const primary: AgentCandidate = config.agentIsFallback
    ? {
        harness: config.agent.harness,
        path: config.agent.path,
        model: ownModel(config.agent.harness.name),
      }
    : { harness: config.agent.harness, path: config.agent.path, model, effort };
  const fallbacks = (config.agentFallbacks ?? [])
    .filter((entry) => entry.name !== config.agent.harness.name)
    .map((entry): AgentCandidate => ({
      harness: entry.harness,
      path: entry.path,
      model: ownModel(entry.name),
    }));
  return [primary, ...fallbacks];
}

/** Harness name plus its reset hint, for usage-limit messages. */
function describeLimited(name: string, error: UsageLimitError): string {
  return error.resetHint ? `"${name}" (resets ${error.resetHint})` : `"${name}"`;
}

function isStoryPayload(value: unknown): value is StoryDraft {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return Boolean(record.summary) && Boolean(record.description);
}

interface DecompositionPayload {
  subtasks: SubtaskDraft[];
}

function isDecompositionPayload(value: unknown): value is DecompositionPayload {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.subtasks);
}

/**
 * Map each requested label to a catalog id. Accepts the id itself (desktop
 * picker) or a name that identifies exactly one label (CLI `--label`, on
 * trackers like Linear where ids are opaque). Unmatched entries are undefined.
 */
function resolveLabelIds(labels: string[], catalog: LabelListResult): Array<string | undefined> {
  const known = new Set(catalog.labels.map((label) => label.id));
  return labels.map((requested) => {
    if (known.has(requested)) return requested;
    const named = catalog.labels.filter((label) => label.name === requested);
    return named.length === 1 ? named[0]?.id : undefined;
  });
}

/**
 * Create a {@link PmEngine} bound to a loaded config and its task backend.
 *
 * @param config - Loaded application config (tracker + agent harness).
 * @param options - Prompts directory and model overrides.
 * @param deps - Injectable runAgent/backend for tests.
 */
export async function createEngine(
  config: Config,
  options: CreateEngineOptions = {},
  deps: EngineDeps = {},
): Promise<PmEngine> {
  const backend = deps.backend ?? (await createBackend(config, options.baseDir));
  const runAgent = deps.runAgent ?? defaultRunAgent;
  const promptsDir = options.promptsDir ?? defaultPromptsDir();
  const model = options.model;
  const effort = options.effort;
  /**
   * Failover position that last ran without a usage limit, for the primary it
   * was computed against. Kept for the rest of the process so later calls (and
   * the strict-JSON re-run) skip a primary that is already limited; reset when
   * a host swaps `config.agent` (e.g. the interactive harness picker).
   */
  let sticky: { primary: ResolvedHarness; index: number } | undefined;

  const defaultProjectKey =
    config.jira?.defaultProjectKey ||
    config.linear?.defaultTeamKey ||
    config.trello?.defaultBoardId ||
    config.azureDevOps?.defaultProject ||
    config.asana?.defaultProjectGid ||
    config.github?.repository ||
    config.gitlab?.projectPath;

  /** Report a created ticket to the parent DevIntern run (no-op outside one). */
  function recordCreated(task: CreatedTask, title: string): Promise<void> {
    return recordCreatedTicket(
      { tracker: config.backend.type, key: task.key, url: task.url, title },
      deps.runOutputs,
    );
  }

  /** Session cache of listLabels results — avoids re-paginating on createTask. */
  const labelsByProject = new Map<string, LabelListResult>();

  async function loadLabels(
    projectKey: string | undefined,
    options?: { maxLabels?: number },
  ): Promise<LabelListResult> {
    if (!backend.getLabels) {
      return { labels: [], truncated: false };
    }
    const result = await backend.getLabels(projectKey, options);
    labelsByProject.set(projectKey ?? "", result);
    return result;
  }

  /** Link a newly created task to its epic when the backend supports it. */
  async function linkEpic(
    taskKey: string,
    taskOptions: TrustedCreateTaskOptions,
  ): Promise<{ epicLinked: boolean; epicLinkError?: string }> {
    if (!taskOptions.epicKey || !backend.supportsEpicLinking || !backend.linkToEpic) {
      return { epicLinked: false };
    }
    try {
      await backend.linkToEpic(taskKey, taskOptions.epicKey);
      return { epicLinked: true };
    } catch (error) {
      return {
        epicLinked: false,
        epicLinkError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Apply labels to a newly created task, validating against the catalog first. */
  async function applyTaskLabels(
    taskKey: string,
    taskOptions: TrustedCreateTaskOptions,
    labels: string[],
  ): Promise<{ labelsApplied: boolean; labelsApplyError?: string }> {
    if (labels.length === 0 || !backend.supportsLabels || !backend.applyLabels) {
      return { labelsApplied: false };
    }
    try {
      // Name-keyed trackers (GitHub/Jira) auto-create unknown labels — never
      // apply without a catalog API to allowlist against (unless freeform).
      if (!backend.supportsFreeformLabels && !backend.getLabels) {
        throw new Error(
          "Cannot apply labels: tracker supports labels but does not expose a label catalog",
        );
      }
      let labelIds = labels;
      if (!taskOptions.labelsPrevalidated && !backend.supportsFreeformLabels) {
        const cacheKey = taskOptions.projectKey ?? "";
        let catalog = labelsByProject.get(cacheKey);
        if (!catalog) {
          catalog = await loadLabels(taskOptions.projectKey);
        }
        let resolved = resolveLabelIds(labels, catalog);
        let unknown = labels.filter((_, i) => resolved[i] === undefined);
        // Soft-capped catalogs can miss real labels — exhaust before rejecting.
        if (unknown.length > 0 && catalog.truncated) {
          catalog = await loadLabels(taskOptions.projectKey, {
            maxLabels: Number.POSITIVE_INFINITY,
          });
          resolved = resolveLabelIds(labels, catalog);
          unknown = labels.filter((_, i) => resolved[i] === undefined);
        }
        if (unknown.length > 0) {
          throw new Error(`Unknown label(s): ${unknown.join(", ")}`);
        }
        labelIds = [...new Set(resolved.filter((id): id is string => id !== undefined))];
      }
      await backend.applyLabels(taskKey, labelIds);
      return { labelsApplied: true };
    } catch (error) {
      return {
        labelsApplied: false,
        labelsApplyError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Upload attachments after create (best-effort; same partial-success model). */
  async function uploadAttachments(
    taskKey: string,
    taskOptions: TrustedCreateTaskOptions,
  ): Promise<{ attachmentsUploaded: number; attachmentErrors?: string[] }> {
    const attachList = taskOptions.attachments ?? [];
    if (attachList.length === 0 || !backend.supportsAttachments || !backend.uploadAttachment) {
      return { attachmentsUploaded: 0 };
    }
    const errors: string[] = [];
    let uploaded = 0;
    for (const attachment of attachList) {
      const name = attachment.name || attachment.path;
      try {
        await backend.uploadAttachment(taskKey, attachment.path, { filename: attachment.name });
        uploaded += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${name}: ${message}`);
      }
    }
    return {
      attachmentsUploaded: uploaded,
      ...(errors.length > 0 ? { attachmentErrors: errors } : {}),
    };
  }

  async function runAndParse<T>(
    label: string,
    prompt: string,
    validate: (value: unknown) => value is T,
    messages: { failure: string; invalid: string },
    events?: EngineCallEvents,
    agentFiles?: { attachmentPaths: string[]; imagePaths: string[] },
  ): Promise<T> {
    const onAgentChunk = events?.onAgentChunk;

    type AttemptOutcome =
      | { ok: true; payload: T }
      | { ok: false; stage: "agent"; error: EngineError }
      | {
          ok: false;
          stage: "parse";
          error: EngineError;
          rawResult: AgentRunResult;
          dumpContext: { harness: string; cliPath: string };
        };

    /**
     * Run one attempt, failing over down the configured harness chain while
     * the active harness reports a usage limit. Any other outcome (including
     * non-zero exits) is returned as-is for {@link attemptParse} to judge.
     */
    async function runWithFailover(
      currentPrompt: string,
    ): Promise<{ result: AgentRunResult; candidate: AgentCandidate }> {
      const candidates = agentCandidates(config, model, effort);
      const start =
        sticky?.primary === config.agent && sticky.index < candidates.length ? sticky.index : 0;
      // Start at the harness that last worked, then wrap around so every
      // configured entry is tried once before giving up.
      const order = candidates.map((_, offset) => (start + offset) % candidates.length);
      const limited: { name: string; error: UsageLimitError }[] = [];
      for (const [position, index] of order.entries()) {
        const candidate = candidates[index];
        if (!candidate) continue;
        try {
          const result = await runAgent(candidate.harness, candidate.path, currentPrompt, {
            maxTurns: 100,
            skipPermissions: true,
            model: candidate.model,
            effort: candidate.effort,
            silent: true,
            attachmentPaths: agentFiles?.attachmentPaths,
            imagePaths: agentFiles?.imagePaths,
            onStdout: onAgentChunk ? (chunk) => onAgentChunk(chunk, "stdout") : undefined,
            onStderr: onAgentChunk ? (chunk) => onAgentChunk(chunk, "stderr") : undefined,
          });
          const nextIndex = order[position + 1];
          const next = nextIndex === undefined ? undefined : candidates[nextIndex];
          if (next && result.exitCode !== 0) {
            const auth = classifyAuthFailure(result);
            if (auth) {
              // Not signed in: like a usage limit, try the next configured harness.
              console.error(
                `⚠️  Agent harness "${candidate.harness.name}" is not signed in (${auth.reason}); switching to "${next.harness.name}".`,
              );
              continue;
            }
          }
          sticky = { primary: config.agent, index };
          return { result, candidate };
        } catch (error) {
          if (!(error instanceof UsageLimitError)) throw error;
          const name = candidate.harness.name;
          limited.push({ name, error });
          const nextIndex = order[position + 1];
          const next = nextIndex === undefined ? undefined : candidates[nextIndex];
          if (next) {
            const hint = error.resetHint ? ` (resets ${error.resetHint})` : "";
            console.error(
              `⚠️  Agent harness "${name}" hit its usage limit${hint}; switching to "${next.harness.name}".`,
            );
          }
        }
      }
      const names = limited.map(({ name, error }) => describeLimited(name, error)).join(", ");
      throw new EngineError(
        "agent-failed",
        limited.length > 1
          ? `All configured agent harnesses are usage-limited: ${names}.`
          : `Agent harness ${names} is usage-limited and no fallback harness is configured.`,
        limited.map(({ name, error }) => `${name}: ${error.message}`).join("\n"),
      );
    }

    async function attemptParse(currentPrompt: string): Promise<AttemptOutcome> {
      const { result, candidate } = await runWithFailover(currentPrompt);
      const dumpContext = { harness: candidate.harness.name, cliPath: candidate.path };

      // A completed turn is not a successful turn: harnesses such as Muse Code
      // may report a model-step/time limit through the result instead of (or in
      // addition to) a non-zero exit code. Treat that as an agent failure so the
      // engine does not retry a run that ran out of budget or parse partial JSON.
      if (result.exitCode !== 0 || result.maxTurnsReached === true) {
        const dumpFile = await dumpAgentOutput(label, result, dumpContext);
        return {
          ok: false,
          stage: "agent",
          error: new EngineError(
            "agent-failed",
            messages.failure,
            describeAgentFailure(result, {
              harness: candidate.harness,
              sandboxed: process.env.SANDBOX_RUNTIME === "1",
              alternatives: agentCandidates(config, model, effort)
                .map((entry) => entry.harness.name)
                .filter((name) => name !== candidate.harness.name),
            }),
            dumpFile ?? undefined,
          ),
        };
      }

      try {
        return { ok: true, payload: extractJsonPayload(result.stdout, validate, messages.invalid) };
      } catch (error) {
        if (!(error instanceof EngineError)) throw error;
        return { ok: false, stage: "parse", error, rawResult: result, dumpContext };
      }
    }

    /**
     * Agent runs are by far the slowest part of a generation, so give
     * malformed output one corrective re-run before giving up. The re-run
     * appends a strict-output reminder to the same prompt; whatever still
     * fails is dumped and raised as `parse-failed`.
     */
    const first = await attemptParse(prompt);
    if (first.ok) return first.payload;
    if (first.stage === "agent") throw first.error;

    const retry = await attemptParse(`${prompt}\n\n${STRICT_JSON_REMINDER}`);
    if (retry.ok) return retry.payload;
    if (retry.stage === "agent") throw retry.error;

    // Both attempts failed to parse — surface the latest failure alongside a
    // dump of the final attempt so users can inspect exactly what came back.
    const dumpFile = await dumpAgentOutput(`${label}-parse`, retry.rawResult, retry.dumpContext);
    throw new EngineError(
      retry.error.code,
      retry.error.message,
      retry.error.detail,
      dumpFile ?? undefined,
    );
  }

  return {
    backendName: backend.name,
    supportsIssueTypes: backend.supportsIssueTypes,
    supportsEpicLinking: backend.supportsEpicLinking,
    supportsLabels: backend.supportsLabels,
    supportsFreeformLabels: backend.supportsFreeformLabels,
    supportsAttachments: backend.supportsAttachments,
    defaultProjectKey,

    async listProjects() {
      if (!backend.getProjects) {
        return undefined;
      }
      const projects = await backend.getProjects();
      return projects.map((p) => ({ key: p.key, name: p.name }));
    },

    async listIssueTypes(projectKey?: string) {
      if (!backend.supportsIssueTypes) {
        return [];
      }
      if (!backend.getIssueTypes) {
        return [...DEFAULT_ISSUE_TYPES];
      }
      return backend.getIssueTypes(projectKey);
    },

    async listLabels(projectKey?: string) {
      if (!backend.supportsLabels || !backend.getLabels) {
        return { labels: [], truncated: false };
      }
      return loadLabels(projectKey);
    },

    async generateStory(input, events) {
      const { source, promptStyle, epicKey, extraInstructions, attachments } = input;
      const hasAttachments = Boolean(attachments?.length);

      const replacements: Record<string, string> = {
        epicContext: epicKey ? `\nThis story will be part of epic: ${epicKey}` : "",
        extraInstructions: extraInstructions
          ? `\nAdditional instructions: ${extraInstructions}`
          : "",
        attachmentsSection: attachmentsGuidanceBlurb(hasAttachments),
      };
      if (source.type === "figma") {
        replacements.figmaUrl = source.content;
      } else if (source.type === "log") {
        replacements.logContent = source.content;
      } else {
        replacements.promptContent = source.content;
      }

      const prompt = await loadPrompt(
        promptsDir,
        source.type,
        promptStyle,
        "story-generation.txt",
        replacements,
      );

      let stagingDir: string | undefined;
      try {
        let agentFiles: { attachmentPaths: string[]; imagePaths: string[] } | undefined;
        if (hasAttachments && attachments) {
          const staged = await stageAttachments(attachments);
          stagingDir = staged.dir;
          agentFiles = {
            attachmentPaths: staged.files.map((file) => file.path),
            imagePaths: staged.files
              .filter((file) => file.kind === "image")
              .map((file) => file.path),
          };
        }

        return await runAndParse(
          "story-generation",
          prompt,
          isStoryPayload,
          {
            failure: "Failed to generate story from source",
            invalid: "Missing required fields: summary and description",
          },
          events,
          agentFiles,
        );
      } finally {
        await cleanupAttachmentStaging(stagingDir);
      }
    },

    async editStory(input, events) {
      const { current, editPrompt, issueType } = input;
      const prompt = `Revise this ${issueType.toLowerCase()} based on the user's feedback. Keep the title unless they ask to change it.

Current Title: ${current.summary}

Current Description:
${current.description}

Edit request: ${editPrompt}

Return only valid JSON (no other text). Use markdown inside the description string:

{
  "summary": "Updated or same title",
  "description": "Updated description in markdown format"
}`;

      return runAndParse(
        "story-edit",
        prompt,
        isStoryPayload,
        { failure: "Failed to update story", invalid: "Missing required fields in update" },
        events,
      );
    },

    async decomposeStory(input, events) {
      const prompt = await loadPrompt(
        promptsDir,
        input.sourceType,
        input.promptStyle,
        "decomposition.txt",
        {
          storySummary: input.story.summary,
          storyDescription: input.story.description,
        },
      );

      const payload = await runAndParse(
        "decomposition",
        prompt,
        isDecompositionPayload,
        { failure: "Failed to decompose story", invalid: "Expected subtasks array in response" },
        events,
      );
      return payload.subtasks;
    },

    async createTask(draft, options) {
      const taskOptions = options as TrustedCreateTaskOptions;
      const task = await backend.createTask(
        draft.summary,
        draft.description,
        taskOptions.issueType,
        taskOptions.projectKey,
      );
      // Report the ticket to the enclosing DevIntern run right after create so
      // a later epic/label/attachment failure cannot drop it.
      await recordCreated(task, draft.summary);

      // Link to epic if requested and the tracker can persist a real link.
      // Trackers without epic support skip this silently so we never create
      // a misleading attachment/text reference.
      const { epicLinked, epicLinkError } = await linkEpic(task.key, taskOptions);

      // Apply labels after create so a labeling failure does not block the
      // ticket itself (same partial-success model as epic linking).
      // Validate against existing labels first so name-keyed trackers (Jira /
      // GitHub) cannot invent labels that the picker never offered. Prefer the
      // session listLabels cache (or labelsPrevalidated) over a full refetch.
      // Freeform backends (markdown) skip the allowlist — any name is writable.
      const labels = taskOptions.labels?.filter((id) => id.trim().length > 0) ?? [];
      const { labelsApplied, labelsApplyError } = await applyTaskLabels(
        task.key,
        taskOptions,
        labels,
      );

      // Upload attachments after create (best-effort; same partial-success model).
      const { attachmentsUploaded, attachmentErrors } = await uploadAttachments(
        task.key,
        taskOptions,
      );

      return {
        task,
        epicLinked,
        epicLinkError,
        labelsApplied,
        labelsApplyError,
        attachmentsUploaded,
        attachmentErrors,
      };
    },

    async createSubtask(parentKey, subtask, projectKey) {
      // Ensure we have a description, use summary as fallback
      const description = subtask.description?.trim() || subtask.summary;
      const task = await backend.createSubtask(parentKey, subtask.summary, description, projectKey);
      await recordCreated(task, subtask.summary);
      return task;
    },
  };
}
