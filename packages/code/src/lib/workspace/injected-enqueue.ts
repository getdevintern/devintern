/**
 * Core enqueue of an ad-hoc ("injected") task, shared by `devintern worker add`
 * and the dashboard's `POST /api/tasks`.
 *
 * Materializes the title/body as an owner-only markdown task file under the
 * workspace's injected-tasks directory, then inserts a durable `pending` row
 * the workspace worker drains on its next poll. An idempotency key dedupes
 * only against an active (pending/running) row; a settled row under the same
 * key is history and a new occurrence is enqueued.
 *
 * Callers own validation (repo membership, title, body size), entitlement, and
 * output; this module only writes the file + row.
 */

import { randomBytes } from "crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { extname, join } from "path";

import type { AgentSelection } from "../agent/selection";
import { isTrialRun, TRIAL_DELEGATION_REFUSAL } from "../automation/trial-env";

import type { TaskThreadTarget } from "../notifications/task-thread-target";
import type { DependencyMode } from "../dependencies/gate";
import { evaluateDependencyGate, findDependencyCycle } from "../dependencies/gate";
import type {
  EnqueueInjectedTaskResult,
  InjectedTask,
  InjectedTaskStore,
} from "../state/injected-tasks";
import { injectedAttachmentsDir } from "../state/injected-task-files";
import { extractDependsOn } from "../utils/general";
import { sanitizeAttachmentName } from "./attachment-files";
import type { InjectedAttachment } from "./attachment-files";
import { referencedChatUploads } from "./chat-uploads";
import { findRepo, loadWorkspaceConfig, resolveCredentialTeam } from "./config";
import { buildRepoRunEnv, parseEnvFile } from "./env";
import { injectedTasksDir, workspaceConfigPath, workspaceEnvPath } from "./paths";
import { isConfidentialTitle } from "../task/confidential";

/** Maximum body size accepted (matches the run recorder's description cap). */
export const MAX_INJECTED_BODY_CHARS = 20_000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);

/** Opening of the generated section that lists a task's files. */
const ATTACHMENTS_HEADING = [
  "## Attachments",
  "",
  "Files attached to this task. They are outside the repository: open them from these paths, " +
    "and do not copy them into the repository unless the task asks for it.",
  "",
  "",
].join("\n");

/**
 * Save one file in `dir` (owner-only) under its sanitized name, suffixed when
 * that name holds other content. An identical file already there is reused.
 *
 * @returns The file's path
 */
function storeAttachment(dir: string, { name, data }: InjectedAttachment): string {
  const safe = sanitizeAttachmentName(name);
  const ext = extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  for (let suffix = 1; ; suffix++) {
    const path = join(dir, suffix === 1 ? safe : `${stem}-${suffix}${ext}`);
    if (!existsSync(path)) {
      writeFileSync(path, data, { mode: 0o600 });
      return path;
    }
    if (readFileSync(path).equals(data)) return path;
  }
}

/** Remove the section listing the files in `dir`, so an edited body never lists them twice. */
function withoutAttachmentsSection(body: string, dir: string): string {
  const start = body.indexOf(`${ATTACHMENTS_HEADING}- \`${dir}/`);
  if (start === -1) return body;
  const lines = body.slice(start + ATTACHMENTS_HEADING.length).split("\n");
  const end = lines.findIndex((line) => !line.startsWith(`- \`${dir}/`));
  const rest = end === -1 ? "" : lines.slice(end).join("\n").trim();
  return [body.slice(0, start).trimEnd(), rest].filter(Boolean).join("\n\n");
}

/** Append the section listing `paths` to a task body. */
function withAttachmentsSection(body: string, paths: readonly string[]): string {
  const lines = paths.map((path) => {
    const kind = IMAGE_EXTENSIONS.has(extname(path).toLowerCase()) ? " (image)" : "";
    return `- \`${path}\`${kind}`;
  });
  const section = `${ATTACHMENTS_HEADING}${lines.join("\n")}`;
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${section}\n` : `${section}\n`;
}

/**
 * Write a task's files (those passed in, plus a copy of every chat upload its
 * body names) into `dir`, and return the body pointing at the task's own
 * copies. Files already in `dir` stay listed, so an edited body keeps them.
 */
export function writeTaskAttachments(
  workspaceDir: string,
  dir: string,
  request: Pick<InjectedTaskRequest, "body" | "attachments">,
): string {
  const kept = existsSync(dir)
    ? readdirSync(dir)
        .sort()
        .map((name) => join(dir, name))
    : [];
  const uploads = referencedChatUploads(workspaceDir, request.body);
  const passed = request.attachments ?? [];
  if (kept.length + passed.length + uploads.length === 0) return request.body;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const added = passed.map((attachment) => storeAttachment(dir, attachment));
  // Longest first, so one upload path that prefixes another is not cut short.
  const body = uploads
    .sort((a, b) => b.path.length - a.path.length)
    .reduce((text, upload) => {
      const copy = storeAttachment(dir, upload.attachment);
      added.push(copy);
      return text.replaceAll(upload.path, copy);
    }, request.body);
  return withAttachmentsSection(withoutAttachmentsSection(body, dir), [
    ...new Set([...kept, ...added]),
  ]);
}

/** Bound the re-derive/retry loop if many callers race the same title. */
const MAX_TASK_KEY_ATTEMPTS = 50;

/** Filesystem-safe slug derived from a task title. */
export function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

/**
 * Derive a unique `local-<slug>` task key.
 *
 * The `local-` prefix keeps generated keys (and therefore `feature/local-…`
 * branches) from colliding with tracker keys, which always carry a
 * `PROJ-123`-style shape.
 *
 * A confidential title (`task/confidential.ts`) contributes nothing: the key
 * names the branch, so it is the neutral `local-task`.
 *
 * @param confidential - Whether the title must stay out of the key.
 */
export function deriveInjectedTaskKey(
  title: string,
  isTaken: (key: string) => boolean,
  confidential: boolean = isConfidentialTitle(title),
): string {
  const slug = confidential ? "" : slugifyTitle(title);
  const base = `local-${slug || "task"}`;
  if (!isTaken(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!isTaken(candidate)) return candidate;
  }
}

/** Render the local markdown task file the pipeline consumes. */
export function buildInjectedTaskMarkdown(input: {
  taskKey: string;
  title: string;
  body: string;
  now?: Date;
}): string {
  const title = input.title.replace(/\s+/g, " ").trim();
  const created = (input.now ?? new Date()).toISOString();
  const body = input.body.trimEnd();
  return [
    "---",
    `key: ${input.taskKey}`,
    `created_at: ${created}`,
    "---",
    "",
    `# ${title}`,
    "",
    body,
    "",
  ].join("\n");
}

/** A per-invocation filename so concurrent callers never share a prompt path. */
function injectedTaskFileName(taskKey: string): string {
  return `${taskKey}-${randomBytes(4).toString("hex")}.md`;
}

/** Whether an insert failed on the `task_key` unique index (lost a key race). */
function isTaskKeyConflict(error: unknown): boolean {
  return /UNIQUE constraint failed: injected_tasks\.task_key/i.test(String(error));
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup.
  }
}

/** A validated ad-hoc task ready to be written to the workspace queue. */
export interface InjectedTaskRequest {
  /** Registered `[[repos]]` name (callers validate membership). */
  repo: string;
  /** Validated `[[teams]]` name whose credentials the run layers. */
  team?: string;
  /** Non-empty task title. */
  title: string;
  /** Markdown description, at most {@link MAX_INJECTED_BODY_CHARS}. */
  body: string;
  /** Dedupe key; reuses an active (pending/running) row with the same key. */
  idempotencyKey?: string;
  /** Audit identity stored on the row (default `local:add`). */
  actor?: string;
  /**
   * Dependencies from `--after`; merged (de-duplicated) with any
   * `Depends on:` lines in {@link body}.
   */
  after?: string[];
  /** Resolved dependency mode (default `merged`); stored only with dependencies. */
  dependencyMode?: DependencyMode;
  /** Agent run that delegated the task (run lineage); never applied to a deduplicated row. */
  parentRunId?: number;
  /**
   * Set when the worker cannot honor dependencies (automations-only mode: no
   * task opens a PR, so none can merge or be stacked on). A request that
   * resolves to any dependency is then rejected with this reason.
   */
  dependenciesUnsupported?: string;
  /**
   * Repos whose PR merges the worker cannot observe (see
   * `mergeUnobservableRepos`), with the reason. A dependency in one of them
   * from a task in another repo is rejected, since it could never be released.
   */
  mergeUnobservable?: ReadonlyMap<string, string>;
  /** Validated harness/model/effort for the task's runs (dashboard advanced options). */
  agent?: AgentSelection;
  /** Host thread to report the settled result back to (T3 Code). */
  threadTarget?: TaskThreadTarget;
  /**
   * Files saved next to the prompt and listed in an `## Attachments` section
   * of the body. Callers enforce the count and size limits. Chat uploads the
   * body names are copied and listed there too.
   */
  attachments?: readonly InjectedAttachment[];
}

/** A task that cannot be enqueued as declared: an unknown or cyclic dependency, or a trial run. */
export class InjectedTaskDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedTaskDependencyError";
  }
}

/** Dependencies of a new ad-hoc task, after checking them against the queue. */
export interface ResolvedInjectedDependencies {
  /** Keys the task will wait on, de-duplicated in declaration order. */
  dependsOn: string[];
  /**
   * `Depends on:` keys from the body that name no ad-hoc task in this
   * workspace (e.g. a tracker ticket mentioned for context). They are not
   * dependencies; callers may surface them as a warning.
   */
  ignored: string[];
}

/**
 * Collect `--after` keys plus the body's `Depends on:` keys and check them.
 *
 * `--after` is an explicit request, so an unknown key there is an error. A
 * body is free-form markdown written by people and agents, so a `Depends on:`
 * key that matches no ad-hoc task is dropped (reported in `ignored`) rather
 * than rejecting the whole enqueue. A dependency may be in any repo of the
 * workspace; one in another repo always waits for its PR to merge (see
 * {@link crossRepoDependencyError} for repos whose merges cannot be observed).
 *
 * @throws {InjectedTaskDependencyError} unknown `--after` key
 */
export function resolveInjectedDependencies(
  store: InjectedTaskStore,
  after: readonly string[] | undefined,
  body: string,
): ResolvedInjectedDependencies {
  const explicit = [...new Set((after ?? []).map((key) => key.trim()).filter(Boolean))];
  const fromBody = extractDependsOn(body).filter((key) => !explicit.includes(key));
  const all = [...explicit, ...fromBody];
  if (all.length === 0) return { dependsOn: [], ignored: [] };
  const repos = store.reposByTaskKey(all);
  const unknown = explicit.filter((key) => !repos.has(key));
  if (unknown.length > 0) {
    throw new InjectedTaskDependencyError(
      `unknown dependency ${unknown.join(", ")}: no ad-hoc task with that key in this workspace ` +
        "(check `devintern worker queue` / `devintern worker runs`)",
    );
  }
  const ignored = fromBody.filter((key) => !repos.has(key));
  const dependsOn = all.filter((key) => repos.has(key));
  return { dependsOn, ignored };
}

/** Reject a dependency set that would make `taskKey` (transitively) depend on itself. */
function assertNoDependencyCycle(
  store: InjectedTaskStore,
  taskKey: string,
  dependsOn: readonly string[],
): void {
  const cycle = findDependencyCycle(taskKey, dependsOn, (key) => store.dependenciesOf(key));
  if (cycle) {
    throw new InjectedTaskDependencyError(`dependency cycle: ${cycle.join(" → ")}`);
  }
}

/**
 * Rewrite a task's markdown prompt from its stored row and a (possibly
 * augmented) body, e.g. with a stacked base section added at claim time.
 * Always derived from the row's original body, so a later claim never keeps a
 * stale base from an earlier one.
 */
export function rewriteInjectedTaskFile(
  task: Pick<InjectedTask, "taskKey" | "title" | "taskFile" | "createdAt">,
  body: string,
): void {
  writeFileSync(
    task.taskFile,
    buildInjectedTaskMarkdown({
      taskKey: task.taskKey,
      title: task.title,
      body,
      now: new Date(task.createdAt),
    }),
    { encoding: "utf8", mode: 0o600 },
  );
}

/**
 * Why a dependency set cannot be stored, or `undefined` when it can. Shared by
 * `worker add` and `worker task update` so an edit cannot add a dependency the
 * enqueue path refuses (for example in an automations-only workspace).
 *
 * @param dependsOn - Final dependency keys for the row
 * @param dependenciesUnsupported - Workspace reason dependencies are refused
 */
export function dependencySupportError(
  dependsOn: readonly string[],
  dependenciesUnsupported: string | undefined,
): string | undefined {
  if (dependsOn.length === 0 || !dependenciesUnsupported) return undefined;
  return `cannot depend on ${dependsOn.join(", ")}: ${dependenciesUnsupported}`;
}

/**
 * Why a dependency set includes a cross-repo dependency whose merge the worker
 * cannot observe, or `undefined` when there is none. Shared by `worker add`
 * and `worker task update`.
 *
 * @param store - Queue store (dependency key → repo)
 * @param repo - The dependent task's repo
 * @param dependsOn - Final dependency keys for the row
 * @param mergeUnobservable - Repo → reason its merges cannot be observed
 */
export function crossRepoDependencyError(
  store: Pick<InjectedTaskStore, "reposByTaskKey">,
  repo: string,
  dependsOn: readonly string[],
  mergeUnobservable: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (dependsOn.length === 0 || !mergeUnobservable || mergeUnobservable.size === 0) {
    return undefined;
  }
  const repos = store.reposByTaskKey(dependsOn);
  for (const key of dependsOn) {
    const depRepo = repos.get(key);
    if (depRepo === undefined || depRepo === repo) continue;
    const reason = mergeUnobservable.get(depRepo);
    if (reason === undefined) continue;
    return (
      `cannot depend on ${key} (repo ${depRepo}): a task in another repo waits for its PR to merge, ` +
      `and ${reason}. Enqueue the task once ${key}'s PR has merged, or put both tasks in the same repo.`
    );
  }
  return undefined;
}

/** {@link enqueueInjectedTask} result. */
export interface EnqueueInjectedTaskOutcome extends EnqueueInjectedTaskResult {
  /** Body `Depends on:` keys skipped because no ad-hoc task has them. */
  ignoredDependencies: string[];
}

/**
 * Whether the title is confidential under the settings the task's run will see:
 * the workspace `.env`, repo and team layers, which the enqueuing process has
 * not necessarily loaded. Unreadable settings count as confidential, because a
 * title published in a branch name cannot be taken back.
 */
function isConfidentialForRun(workspaceDir: string, request: InjectedTaskRequest): boolean {
  try {
    const configPath = workspaceConfigPath(workspaceDir);
    const config = existsSync(configPath) ? loadWorkspaceConfig(configPath) : undefined;
    const repo = config && findRepo(config, request.repo);
    if (!config || !repo) {
      const shared = parseEnvFile(workspaceEnvPath(workspaceDir));
      return isConfidentialTitle(request.title, { ...process.env, ...shared });
    }
    const credentials = resolveCredentialTeam(config, repo.name, request.team);
    const team = credentials.ok ? credentials.team : undefined;
    return isConfidentialTitle(request.title, buildRepoRunEnv(repo, team, workspaceDir));
  } catch {
    return true;
  }
}

/**
 * Enqueue an ad-hoc task: write its markdown prompt and insert the durable row.
 *
 * An active row under `idempotencyKey` is returned unchanged with
 * `deduplicated: true` and nothing is written. Throws on filesystem/DB
 * failures (callers translate them into their own error surface).
 *
 * @param store - Workspace queue store the worker drains
 * @param workspaceDir - Workspace home (task files live under it)
 * @param request - Validated task fields
 */
export function enqueueInjectedTask(
  store: InjectedTaskStore,
  workspaceDir: string,
  request: InjectedTaskRequest,
): EnqueueInjectedTaskOutcome {
  // Every way to delegate work ends here; an agent's shell inherits the marker.
  if (isTrialRun()) throw new InjectedTaskDependencyError(TRIAL_DELEGATION_REFUSAL);
  if (request.idempotencyKey) {
    const existing = store.findActiveByIdempotencyKey(request.idempotencyKey);
    if (existing) return { task: existing, deduplicated: true, ignoredDependencies: [] };
  }

  const { dependsOn, ignored } = resolveInjectedDependencies(store, request.after, request.body);
  if (dependsOn.length > 0 && request.dependenciesUnsupported) {
    const unsupported = dependencySupportError(dependsOn, request.dependenciesUnsupported)!;
    throw new InjectedTaskDependencyError(unsupported);
  }
  const crossRepo = crossRepoDependencyError(
    store,
    request.repo,
    dependsOn,
    request.mergeUnobservable,
  );
  if (crossRepo) throw new InjectedTaskDependencyError(crossRepo);
  // Callers resolve the mode per repo (`resolveDependencyMode`); without one,
  // fall back to the mode that needs no stacked-PR maintenance.
  const dependencyMode = request.dependencyMode ?? "merged";

  const dir = injectedTasksDir(workspaceDir);
  // Prompts hold arbitrary operator context, so keep them owner-only like the
  // workspace .env. `mode` only applies to newly created paths.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const confidential = isConfidentialForRun(workspaceDir, request);

  for (let attempt = 0; ; attempt++) {
    const taskKey = deriveInjectedTaskKey(
      request.title,
      (key) => store.hasTaskKey(key),
      confidential,
    );
    // A new key cannot be referenced by existing rows unless a pruned task's
    // key is reused; check anyway so a stored graph can never loop.
    assertNoDependencyCycle(store, taskKey, dependsOn);
    // Record the initial verdict so the queue view explains the wait before
    // the worker's next gate pass.
    const initial =
      dependsOn.length > 0
        ? evaluateDependencyGate(dependencyMode, store.dependencyFacts(dependsOn, request.repo))
        : undefined;
    // Unique per call: if a concurrent caller wins the same key or idempotency
    // row, unlinking our own file can never delete the winner's prompt.
    const taskFile = join(dir, injectedTaskFileName(taskKey));
    const attachmentsDir = injectedAttachmentsDir(taskFile);
    let body: string;
    try {
      body = writeTaskAttachments(workspaceDir, attachmentsDir, request);
      writeFileSync(taskFile, buildInjectedTaskMarkdown({ taskKey, title: request.title, body }), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (writeError) {
      rmSync(attachmentsDir, { recursive: true, force: true });
      unlinkQuietly(taskFile);
      throw writeError;
    }
    const discardFiles = () => {
      unlinkQuietly(taskFile);
      rmSync(attachmentsDir, { recursive: true, force: true });
    };

    let enqueued: EnqueueInjectedTaskResult;
    try {
      enqueued = store.enqueue({
        taskKey,
        repo: request.repo,
        ...(request.team ? { team: request.team } : {}),
        title: request.title.trim(),
        body,
        taskFile,
        idempotencyKey: request.idempotencyKey,
        actor: request.actor ?? "local:add",
        ...(request.parentRunId !== undefined ? { parentRunId: request.parentRunId } : {}),
        ...(request.agent && Object.keys(request.agent).length > 0 ? { agent: request.agent } : {}),
        ...(request.threadTarget ? { threadTarget: request.threadTarget } : {}),
        dependsOn,
        dependencyMode,
        dependencyState: initial && initial.kind !== "ready" ? initial.kind : undefined,
        dependencyReason: initial && initial.kind !== "ready" ? initial.reason : undefined,
      });
    } catch (enqueueError) {
      discardFiles();
      // A concurrent caller claimed this task_key first; re-derive (now seeing
      // their committed row) and retry with a suffixed key.
      if (isTaskKeyConflict(enqueueError) && attempt < MAX_TASK_KEY_ATTEMPTS) continue;
      throw enqueueError;
    }

    // Lost an idempotency race: drop our own file and report their row.
    if (enqueued.deduplicated) discardFiles();
    return { ...enqueued, ignoredDependencies: enqueued.deduplicated ? [] : ignored };
  }
}
