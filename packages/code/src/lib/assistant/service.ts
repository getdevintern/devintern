/**
 * Dashboard assistant service: harness selection and status, the usage-limit
 * gate, turn concurrency, turn execution with resume fallback, and saving
 * each reply when its turn ends.
 *
 * At most one turn runs per chat, and at most `[assistant]
 * max_concurrent_turns` (default 2) across chats, so the assistant never
 * competes with worker job slots. Turns are killed on stop and when the
 * dashboard shuts down.
 */

import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import { join } from "path";

import { listAssistantHarnessNames, UsageLimitError } from "@devintern/agent-harness";
import type {
  AgentHarness,
  AgentStreamEvent,
  McpServerConfig,
  SandboxPolicy,
} from "@devintern/agent-harness";

import type { ApplyDeps } from "../proposals/apply";
import { autoApplyHoldReason } from "../proposals/sensitive-config";
import { devinternSession, startMcpBridge } from "../mcp/bridge";
import type { McpBridge } from "../mcp/bridge";
import type { McpToolProfile } from "../mcp/tool-result";
import { ProposalStore } from "../state/proposals";
import { workspaceConfigPath, workspaceDbPath, workspaceStateDir } from "../workspace/paths";
import { ActiveTurn, refusalResponse } from "./active-turn";
import { assistantSandboxStatus, launchHarnessTurn } from "./harness-turn";
import type {
  AssistantConfinement,
  AssistantSandboxCheck,
  AssistantTurnLauncher,
} from "./harness-turn";
import { buildFirstTurnPrompt, buildResumedTurnPrompt } from "./prompt";
import { AssistantProposals } from "./proposal-actions";
import { createProposalPartMapper, DEVINTERN_MCP_SERVER } from "./proposal-parts";
import { ASSISTANT_SKILLS, installAssistantSkills, PAGE_CHAT_SKILLS } from "./skills";
import { selectAssistantHarness, workerHarnessChain, workspaceFileView } from "./selection";
import type { AssistantWorkspaceView } from "./selection";
import { AssistantChatStore, ChatKindConflictError, chatTitle } from "./store";
import type { AssistantChat, NewChatKind } from "./store";
import { workspaceSubjectResolver } from "./subject";
import type { ChatSubject, SubjectResolver } from "./subject";
import { messageText } from "./ui-message";
import type { ChatRequest, UIMessage } from "./ui-message";
import { workerUsageLimits } from "./usage-limits";
import type { AssistantUsageLimits } from "./usage-limits";

/** `GET /api/assistant/status` body (shared contract; `sandbox`/`confined` are additive). */
export interface AssistantStatus {
  enabled: boolean;
  harness?: string;
  reason?: string;
  supportedHarnesses: string[];
  /** Epoch ms until which the selected harness is paused by a usage limit. */
  limitedUntil?: number;
  /** Agent sandbox turns run in, or `none` when no sandbox is usable. */
  sandbox: string;
  /**
   * What that sandbox confines: the whole agent process, the shell plus
   * file-tool permission rules (native Claude Code), or nothing. With
   * `none`, turns are refused (`enabled: false` with a `reason`) unless
   * `[assistant] allow_unsandboxed` is set.
   */
  confined: AssistantConfinement;
}

/** Collaborators; everything but the paths has a production default. */
export interface AssistantServiceOptions {
  workspaceDir: string;
  /** Workspace DB holding the chats and the usage-limit windows. */
  queueDbPath: string;
  /** Workspace view (tests); defaults to re-reading `workspace.toml` when it changes. */
  workspace?: () => AssistantWorkspaceView;
  /** Worker harness chain, priority first. */
  harnessChain?: () => string[];
  /** Names of harnesses that support the assistant. */
  supportedHarnesses?: () => string[];
  launcher?: AssistantTurnLauncher;
  usageLimits?: AssistantUsageLimits;
  sandboxStatus?: (harness: string, allowUnsandboxed: boolean) => Promise<AssistantSandboxCheck>;
  /**
   * Starts the per-turn MCP bridge with the chat kind's tool set (defaults to
   * the real `devintern mcp` server in this process).
   */
  mcpBridge?: (workspaceDir: string, profile: McpToolProfile) => Promise<McpBridge>;
  /** Validates page-chat subjects (defaults to the workspace config and run store). */
  subjects?: SubjectResolver;
  /** Bundled skills directory; null skips copying skills into chats (tests). */
  skillsDir?: string | null;
  /** Apply collaborators (the dashboard passes its in-process automation trigger). */
  applyDeps?: Omit<ApplyDeps, "workspaceDir" | "store">;
  now?: () => number;
}

/**
 * The MCP server a turn's harness starts: `devintern mcp --connect`, a stdio
 * relay to the turn's bridge socket, run with this executable's runtime and
 * entry script (`dist/index.js`, or `src/index.ts` from source). The real
 * server runs in the dashboard process (see `lib/mcp/bridge.ts`), so the
 * sandbox never needs write access to the workspace DB.
 */
export function devinternMcpServer(
  bridge: Pick<McpBridge, "socketPath" | "token">,
  runtime: string = process.execPath,
  entry: string | undefined = process.argv[1],
): McpServerConfig {
  return {
    command: runtime,
    args: [
      ...(entry ? [entry] : []),
      "mcp",
      "--connect",
      bridge.socketPath,
      "--token",
      bridge.token,
    ],
  };
}

/** Who started a turn, recorded on a proposal it auto-applies. */
export interface TurnCaller {
  actor: string;
}

/** Harness messages that mean the session to resume does not exist. */
const MISSING_SESSION =
  /no (?:conversation|session|thread|rollout)[^\n]*found|(?:session|thread|conversation|rollout)[^\n]*(?:not found|does not exist|missing)/i;

/** Whether a harness error says the session to resume is gone. */
export function isMissingSessionError(message: string): boolean {
  return MISSING_SESSION.test(message);
}

type AttemptOutcome = "finished" | "resume-failed" | "stopped";

/** A chat's kind and subject, and the subject checkout its turns may read. */
export interface ChatTarget extends NewChatKind {
  /** Whether the chat is already stored (its kind came from its first message). */
  existing: boolean;
  checkoutPath?: string;
}

type TargetOutcome = { ok: true; target: ChatTarget } | { ok: false; error: string };

/** The assistant behind the `/api/assistant/*` routes. */
export class AssistantService {
  readonly store: AssistantChatStore;
  readonly proposals: AssistantProposals;
  private readonly turns = new Map<string, ActiveTurn>();
  private readonly workspace: () => AssistantWorkspaceView;
  private readonly harnessChain: () => string[];
  private readonly supportedHarnesses: () => string[];
  private readonly launcher: AssistantTurnLauncher;
  private readonly usageLimits: AssistantUsageLimits;
  private readonly sandboxStatus: (
    harness: string,
    allowUnsandboxed: boolean,
  ) => Promise<AssistantSandboxCheck>;
  private readonly now: () => number;
  private readonly subjects: SubjectResolver;

  constructor(private readonly options: AssistantServiceOptions) {
    this.now = options.now ?? Date.now;
    this.store = new AssistantChatStore(options.queueDbPath, this.now);
    this.workspace = options.workspace ?? workspaceFileView(options.workspaceDir);
    this.harnessChain = options.harnessChain ?? (() => workerHarnessChain(options.workspaceDir));
    this.supportedHarnesses = options.supportedHarnesses ?? (() => listAssistantHarnessNames());
    this.launcher = options.launcher ?? launchHarnessTurn;
    this.usageLimits =
      options.usageLimits ?? workerUsageLimits(options.workspaceDir, options.queueDbPath, this.now);
    this.sandboxStatus = options.sandboxStatus ?? assistantSandboxStatus;
    this.subjects =
      options.subjects ?? workspaceSubjectResolver(options.workspaceDir, options.queueDbPath);
    this.proposals = new AssistantProposals({
      workspaceDir: options.workspaceDir,
      queueDbPath: workspaceDbPath(options.workspaceDir),
      chats: this.store,
      ...(options.applyDeps ? { applyDeps: options.applyDeps } : {}),
    });
  }

  /** Whether a reply is running in `chatId`. */
  isActive(chatId: string): boolean {
    return this.turns.has(chatId);
  }

  /**
   * The kind and subject of the chat a request goes to: the stored ones for
   * an existing chat (a later message's context never changes them), else
   * from the message's page context, validated. A run, PR or automation
   * context makes a page chat; no context, or the workspace, a workspace chat.
   */
  chatTarget(request: Pick<ChatRequest, "chatId" | "context">): TargetOutcome {
    const stored = this.store.getChat(request.chatId);
    if (stored) {
      return {
        ok: true,
        target: {
          kind: stored.kind,
          subject: stored.subject,
          existing: true,
          ...this.checkoutOf(stored.subject),
        },
      };
    }
    const context = request.context;
    if (!context || context.kind === "workspace") {
      return { ok: true, target: { kind: "workspace", subject: null, existing: false } };
    }
    const resolved = this.subjects.resolve(context);
    if (!resolved.ok)
      return { ok: false, error: `Cannot start a chat about this page: ${resolved.error}.` };
    return {
      ok: true,
      target: {
        kind: "page",
        subject: resolved.value.subject,
        existing: false,
        ...(resolved.value.checkoutPath ? { checkoutPath: resolved.value.checkoutPath } : {}),
      },
    };
  }

  /** The workspace home this assistant serves. */
  get workspaceDir(): string {
    return this.options.workspaceDir;
  }

  /** Validate a subject again (or the PR a chat-list filter names); null when it does not resolve. */
  resolveSubject(context: Parameters<SubjectResolver["resolve"]>[0]): ChatSubject | null {
    const resolved = this.subjects.resolve(context);
    return resolved.ok ? resolved.value.subject : null;
  }

  /** The checkout a stored subject's turns may read (re-resolved: the repo may have moved). */
  private checkoutOf(subject: ChatSubject | null): { checkoutPath?: string } {
    if (!subject) return {};
    const { type, ...rest } = subject;
    const resolved = this.subjects.resolve({ kind: type, ...rest } as Parameters<
      SubjectResolver["resolve"]
    >[0]);
    return resolved.ok && resolved.value.checkoutPath
      ? { checkoutPath: resolved.value.checkoutPath }
      : {};
  }

  /** Current status for the UI. */
  async status(): Promise<AssistantStatus> {
    const supportedHarnesses = this.supportedHarnesses();
    const { settings } = this.workspace();
    const selection = selectAssistantHarness(settings, this.harnessChain(), supportedHarnesses);
    if (!selection.enabled) {
      return {
        enabled: false,
        reason: selection.reason,
        supportedHarnesses,
        sandbox: "none",
        confined: "none",
      };
    }
    const name = selection.harness.name;
    const sandbox = await this.sandboxStatus(name, settings.allowUnsandboxed === true);
    const sandboxFields = { sandbox: sandbox.name, confined: sandbox.confined };
    if (sandbox.refusal) {
      return {
        enabled: false,
        harness: name,
        reason: sandbox.refusal,
        supportedHarnesses,
        ...sandboxFields,
      };
    }
    const limitedUntil = this.usageLimits.limitedUntil(name);
    return {
      enabled: true,
      harness: name,
      supportedHarnesses,
      ...(limitedUntil !== null ? { limitedUntil } : {}),
      ...sandboxFields,
    };
  }

  /**
   * Start a turn for the request and return its UI message stream. Refusals
   * (disabled, paused, busy) are a complete stream with one error part; no
   * harness is started for them.
   */
  startTurn(
    request: ChatRequest,
    caller: TurnCaller = { actor: "dashboard:local" },
    resolvedTarget?: ChatTarget,
  ): Response {
    const messageId = randomUUID();
    let target = resolvedTarget;
    if (!target) {
      const outcome = this.chatTarget(request);
      if (!outcome.ok) return refusalResponse(messageId, outcome.error);
      target = outcome.target;
    }
    const view = this.workspace();
    const selection = selectAssistantHarness(
      view.settings,
      this.harnessChain(),
      this.supportedHarnesses(),
    );
    if (!selection.enabled) return refusalResponse(messageId, selection.reason);
    const { harness } = selection;
    const limitedUntil = this.usageLimits.limitedUntil(harness.name);
    if (limitedUntil !== null) {
      return refusalResponse(messageId, pausedMessage(harness, limitedUntil));
    }
    const current = this.turns.get(request.chatId);
    if (current) {
      return refusalResponse(
        messageId,
        current.isEnded
          ? "The previous reply in this chat is still stopping. Try again in a few seconds."
          : "A reply is already running in this chat. Wait for it or stop it first.",
      );
    }
    if (this.turns.size >= view.settings.maxConcurrentTurns) {
      return refusalResponse(
        messageId,
        `The assistant is busy with ${this.turns.size} other chat(s) ` +
          `([assistant] max_concurrent_turns = ${view.settings.maxConcurrentTurns}). Try again shortly.`,
      );
    }
    // Held open for the turn: proposal lookups, and the open connection keeps
    // the DB's WAL files in place for an MCP server confined to those files.
    const proposalStore = new ProposalStore(workspaceDbPath(this.options.workspaceDir));
    const turn = new ActiveTurn(
      randomUUID(),
      request.chatId,
      messageId,
      harness,
      createProposalPartMapper((id) => proposalStore.get(id)),
    );
    const chatDir = this.chatDir(request.chatId);
    let chat: AssistantChat;
    try {
      mkdirSync(chatDir, { recursive: true, mode: 0o700 });
      chat = this.store.beginTurn({
        chatId: request.chatId,
        cwd: chatDir,
        title: chatTitle(messageText(request.message)),
        turnId: turn.id,
        message: request.message,
        create: { kind: target.kind, subject: target.subject },
      });
      proposalStore.list({ limit: 1 });
    } catch (error) {
      proposalStore.close();
      if (error instanceof ChatKindConflictError) {
        return Response.json({ error: error.message }, { status: 403 });
      }
      return refusalResponse(messageId, `Could not save the chat: ${(error as Error).message}`);
    }
    this.turns.set(request.chatId, turn);
    turn.emit(turn.adapter.start(messageId));
    const response = turn.response();
    // The stored row wins: a concurrent first message may have created the chat.
    const context: TurnContext = {
      view,
      caller,
      target: { ...target, kind: chat.kind, subject: chat.subject },
    };
    void this.runTurn(turn, chat, request, context).finally(() => proposalStore.close());
    return response;
  }

  /** Replay-then-follow stream of the chat's running reply, or null when none runs. */
  reconnect(chatId: string): Response | null {
    const turn = this.turns.get(chatId);
    return turn && !turn.isEnded ? turn.response() : null;
  }

  /**
   * Stop the chat's running reply (kills the harness); false when none runs.
   * The client gets the abort and `[DONE]` at once, but the chat and global
   * slots stay held until the process has exited (see {@link runTurn}), so a
   * new turn cannot resume the same session while the old one is exiting.
   */
  stop(chatId: string): boolean {
    const turn = this.turns.get(chatId);
    if (!turn) return false;
    if (turn.stopped) return true;
    turn.stopped = true;
    turn.running?.kill();
    turn.emit(turn.adapter.abort());
    this.complete(turn);
    return true;
  }

  /** Stop every running reply (dashboard shutdown); partial replies are saved. */
  shutdown(): void {
    // Deleting the visited entry while iterating a Map is safe.
    for (const chatId of this.turns.keys()) this.stop(chatId);
  }

  private chatDir(chatId: string): string {
    return join(this.options.workspaceDir, "assistant", "chats", chatId);
  }

  private async runTurn(
    turn: ActiveTurn,
    chat: AssistantChat,
    request: ChatRequest,
    context: TurnContext,
  ): Promise<void> {
    const { view, target } = context;
    const userText = messageText(request.message);
    const resumable = chat.sessionId && chat.harness === turn.harness.name ? chat.sessionId : null;
    // A page chat's subject is fixed: later page contexts are not passed on.
    const pageContext = target.subject ? undefined : request.pageContext;
    const firstPrompt = (history?: UIMessage[]): string =>
      buildFirstTurnPrompt({
        userText,
        workspaceDir: this.options.workspaceDir,
        workspaceConfigPath: workspaceConfigPath(this.options.workspaceDir),
        chatDir: chat.cwd,
        skills: this.installSkills(chat.cwd, target.subject ? PAGE_CHAT_SKILLS : ASSISTANT_SKILLS),
        autoApply: view.settings.autoApply === true,
        ...(pageContext ? { pageContext } : {}),
        ...(target.subject ? { subject: target.subject } : {}),
        ...(target.checkoutPath ? { subjectCheckout: target.checkoutPath } : {}),
        ...(history && history.length > 0 ? { history } : {}),
      });
    try {
      let outcome: AttemptOutcome;
      if (resumable) {
        outcome = await this.attempt(turn, context, {
          prompt: buildResumedTurnPrompt(userText, pageContext),
          resumeSessionId: resumable,
        });
        if (outcome === "resume-failed") {
          this.store.clearSession(chat.id);
          turn.adapter.forgetSession();
          const history = this.store
            .listMessages(chat.id)
            .filter((message) => message.id !== request.message.id);
          outcome = await this.attempt(turn, context, { prompt: firstPrompt(history) });
        }
      } else {
        // A chat whose session belongs to another harness starts over with
        // its transcript.
        const history = chat.sessionId
          ? this.store.listMessages(chat.id).filter((m) => m.id !== request.message.id)
          : undefined;
        outcome = await this.attempt(turn, context, { prompt: firstPrompt(history) });
      }
      if (outcome === "finished") turn.emit(turn.adapter.finish());
    } catch (error) {
      if (!turn.stopped) turn.emit(turn.adapter.fail(this.describeFailure(turn.harness, error)));
    } finally {
      // Reached only after the harness process has exited (or never started).
      this.complete(turn);
      if (this.turns.get(turn.chatId) === turn) this.turns.delete(turn.chatId);
    }
  }

  private installSkills(chatDir: string, names: readonly string[]) {
    if (this.options.skillsDir === null) return [];
    return installAssistantSkills(chatDir, this.options.skillsDir, names);
  }

  /**
   * Emit the chunks of one agent event. A config proposal under `[assistant]
   * auto_apply` is applied first, and its card carries the apply outcome as
   * the tool output; one that changes a setting outside the auto-apply allowlist is held
   * for a click instead (its card says why).
   */
  private async handleEvent(
    turn: ActiveTurn,
    context: TurnContext,
    event: AgentStreamEvent,
  ): Promise<void> {
    if (event.type !== "tool-result") {
      turn.emit(turn.adapter.map(event));
      return;
    }
    const mapped = turn.adapter.mapToolResult(event);
    const proposal = mapped.deferred?.proposal;
    if (
      !proposal ||
      proposal.kind !== "workspace_config" ||
      context.target.kind !== "workspace" ||
      !context.view.settings.autoApply
    ) {
      turn.emit(mapped.chunks);
      return;
    }
    turn.emit(mapped.chunks.filter((chunk) => chunk.type === "tool-input-available"));
    // Only allowlisted settings (queries, routing, automations, schedule)
    // apply on their own; the rest wait for a person, since the agent may
    // have been steered by text it read.
    const hold = autoApplyHoldReason(
      workspaceConfigPath(this.options.workspaceDir),
      proposal.payload.text,
    );
    if (hold) {
      turn.emit(turn.adapter.toolOutputChunk(event.toolCallId, { error: hold, autoApplied: true }));
      return;
    }
    const applied = await this.proposals.apply(proposal.id, {
      actor: `${context.caller.actor} (auto-apply)`,
      autoApplied: true,
    });
    turn.emit(turn.adapter.toolOutputChunk(event.toolCallId, applied.body));
  }

  /** Run the harness once; rejects like the launcher (usage limit, timeout, spawn error). */
  private async attempt(
    turn: ActiveTurn,
    context: TurnContext,
    input: { prompt: string; resumeSessionId?: string },
  ): Promise<AttemptOutcome> {
    const { view } = context;
    let resumeFailed = false;
    // Events are handled in order; an auto-apply holds back later events.
    let pending: Promise<void> = Promise.resolve();
    const onEvent = (event: AgentStreamEvent): void => {
      if (turn.stopped || resumeFailed) return;
      if (
        input.resumeSessionId &&
        event.type === "error" &&
        !turn.builder.hasContent &&
        isMissingSessionError(event.message)
      ) {
        // Hold the error back: the turn retries in a fresh session.
        resumeFailed = true;
        return;
      }
      pending = pending
        .then(() => (turn.stopped ? undefined : this.handleEvent(turn, context, event)))
        .catch((error: unknown) => {
          console.warn(`⚠️  Assistant event handling failed: ${(error as Error).message}`);
        });
    };
    const profile: McpToolProfile = context.target.kind === "page" ? "page" : "workspace";
    const bridge = await (this.options.mcpBridge ?? defaultMcpBridge)(
      this.options.workspaceDir,
      profile,
    );
    try {
      const running = await this.launcher({
        harness: turn.harness,
        prompt: input.prompt,
        cwd: this.chatDir(turn.chatId),
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
        ...(view.settings.model ? { model: view.settings.model } : {}),
        ...(view.settings.effort ? { effort: view.settings.effort } : {}),
        policy: {
          ...assistantPolicy(
            this.options.workspaceDir,
            this.chatDir(turn.chatId),
            view,
            context.target,
          ),
          unixSockets: [bridge.socketPath],
        },
        mcpServers: { [DEVINTERN_MCP_SERVER]: devinternMcpServer(bridge) },
        allowUnsandboxed: view.settings.allowUnsandboxed === true,
        onEvent,
      });
      turn.running = running;
      if (turn.stopped) running.kill();
      try {
        await running.done;
      } finally {
        await pending;
      }
    } finally {
      await bridge.close();
    }
    if (turn.stopped) return "stopped";
    return resumeFailed ? "resume-failed" : "finished";
  }

  /** Error text for a rejected run; a usage limit is also recorded for the worker. */
  private describeFailure(harness: AgentHarness, error: unknown): string {
    if (error instanceof UsageLimitError) {
      let until: number;
      try {
        until = this.usageLimits.record(harness.name, error);
      } catch {
        until = this.now();
      }
      return `${harness.displayName} hit its usage limit. ${pausedMessage(harness, until)}`;
    }
    return error instanceof Error ? error.message : String(error);
  }

  /** Save the reply (even partial) and end the stream; idempotent. The slot is freed by runTurn. */
  private complete(turn: ActiveTurn): void {
    if (turn.isEnded) return;
    try {
      this.store.finishTurn({
        chatId: turn.chatId,
        turnId: turn.id,
        message: turn.builder.hasContent ? turn.builder.message() : null,
        harness: turn.harness.name,
        sessionId: turn.adapter.session ?? null,
      });
    } catch (error) {
      console.warn(`⚠️  Could not save assistant reply: ${(error as Error).message}`);
    }
    turn.end();
  }
}

/** What a turn was started with. */
interface TurnContext {
  view: AssistantWorkspaceView;
  caller: TurnCaller;
  target: ChatTarget;
}

/** The real bridge: the DevIntern MCP server with the profile's tools, in this process. */
function defaultMcpBridge(workspaceDir: string, profile: McpToolProfile): Promise<McpBridge> {
  return startMcpBridge(workspaceDir, devinternSession(workspaceDir, profile));
}

/**
 * Sandbox grants of a turn. Only the chat directory is writable (the merged
 * default policy still adds the harness state, temp and browser caches, and
 * `AGENT_SANDBOX_WRITABLE_PATHS`). workspace.toml stays read-only: the worker
 * hot-reloads it, and its repo `env` can switch later worker runs to
 * AGENT_SANDBOX=none, so a turn must not widen access beyond its own
 * lifetime; config changes go through the `devintern` MCP proposal tools.
 * The workspace DB is not writable either: the MCP server runs in the
 * dashboard process behind a socket. The workspace env files are unreadable:
 * the masked MCP tools report credential state instead. workspace.toml stays
 * readable because the `devintern worker ...` status commands the agent may
 * run load it.
 *
 * A page chat (which an `act` caller may use) reads only its chat directory
 * and its subject repo's checkout. The rest of the workspace home holds
 * admin-only data: workspace.toml (inline env secrets) and its backups, the
 * relay token and auth session under `state/`, the queue DB with the
 * workspace chats' transcripts, and the other chats' directories. A page chat
 * reads runs and PRs through the MCP tools instead, which run in the
 * dashboard process. The deny list repeats those paths so a sandbox that
 * widens reads (for example the harness defaults) still refuses them.
 */
function assistantPolicy(
  workspaceDir: string,
  chatDir: string,
  view: AssistantWorkspaceView,
  target: Pick<ChatTarget, "kind" | "checkoutPath">,
): Partial<SandboxPolicy> {
  const envDenies = [join(workspaceDir, ".env"), join(workspaceDir, "env")];
  const writable = { writablePaths: [chatDir], fileToolWritablePaths: [chatDir] };
  if (target.kind === "page") {
    return {
      ...writable,
      readablePaths: [chatDir, ...(target.checkoutPath ? [target.checkoutPath] : [])],
      denyReadPaths: [...envDenies, ...pageChatDeniedPaths(workspaceDir)],
    };
  }
  return {
    ...writable,
    readablePaths: [workspaceDir, ...view.checkoutPaths],
    denyReadPaths: envDenies,
  };
}

/** Admin-only parts of the workspace home a page chat must never read. */
function pageChatDeniedPaths(workspaceDir: string): string[] {
  return [workspaceConfigPath(workspaceDir), workspaceStateDir(workspaceDir)];
}

function pausedMessage(harness: AgentHarness, untilMs: number): string {
  return (
    `The assistant is paused until ${new Date(untilMs).toISOString()} ` +
    `because ${harness.displayName} reached its usage limit.`
  );
}
