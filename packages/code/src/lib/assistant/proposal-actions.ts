/**
 * `POST /api/assistant/proposals/:id/apply|discard`: the dashboard side of
 * the assistant's proposals, on the same library as
 * `devintern worker proposals apply|discard`.
 *
 * Both are idempotent per proposal id: applying an applied proposal returns
 * its stored result, and discarding a discarded one answers `discarded`
 * again. Each outcome is also written into the proposal's tool part in the
 * stored chat, so a reopened chat shows the card settled.
 */

import { applyProposal, discardProposal } from "../proposals/apply";
import type { ApplyDeps, ApplyOutcome, ApplyRequest } from "../proposals/apply";
import { ProposalStore } from "../state/proposals";
import type { Proposal } from "../state/proposals";
import type { ApiResponse } from "../observability/dashboard-api";
import type { AssistantChatStore } from "./store";

/** Statuses of an apply response (shared contract). */
export type ProposalApplyStatus =
  | "applied"
  | "rejected"
  | "conflict"
  | "enqueued"
  | "started"
  | "dispatched";

/**
 * Body of an apply or discard response. For PR feedback `url` is the optional
 * PR comment and `runId` the run, once it exists.
 */
export type ProposalActionBody =
  | {
      status: ProposalApplyStatus;
      message: string;
      detail?: unknown;
      autoApplied?: boolean;
      url?: string;
      runId?: number;
    }
  | { status: "discarded" };

/** Collaborators of {@link AssistantProposals}. */
export interface AssistantProposalsOptions {
  workspaceDir: string;
  queueDbPath: string;
  chats: AssistantChatStore;
  /** Apply collaborators (the dashboard passes its in-process automation trigger). */
  applyDeps?: Omit<ApplyDeps, "workspaceDir" | "store">;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The response body of an applied proposal, from its stored result. */
export function appliedProposalBody(proposal: Proposal): ProposalActionBody {
  const message = proposal.result?.summary ?? `Proposal ${proposal.id} was applied.`;
  const detail = proposal.result?.detail;
  const withDetail = detail ? { detail } : {};
  switch (proposal.kind) {
    case "automation_prompt":
      return { status: "applied", message, ...withDetail };
    case "workspace_config":
      return {
        status: detail?.reload === "rejected" ? "rejected" : "applied",
        message,
        ...withDetail,
      };
    case "task":
      return { status: "enqueued", message, ...withDetail };
    case "run_automation":
      return { status: "started", message, ...withDetail };
    case "pr_feedback": {
      const url = typeof detail?.url === "string" ? detail.url : undefined;
      const runId = typeof detail?.runId === "number" ? detail.runId : undefined;
      return {
        status: "dispatched",
        message,
        ...(url ? { url } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...withDetail,
      };
    }
  }
}

/**
 * Parse the optional apply body: `{ title, body }` edits of a task proposal,
 * or `{ body }` (the edited comment) of a PR feedback proposal.
 */
export function parseApplyEdits(
  kind: Proposal["kind"],
  body: unknown,
):
  | { ok: true; edits?: Pick<ApplyRequest, "taskEdits" | "commentEdits"> }
  | { ok: false; error: string } {
  if (body === undefined || body === null) return { ok: true };
  if (!isRecord(body)) return { ok: false, error: "request body must be a JSON object" };
  if (body.title === undefined && body.body === undefined) return { ok: true };
  if (kind === "pr_feedback") {
    if (typeof body.body !== "string") return { ok: false, error: "body must be a string" };
    if (body.alsoPostComment !== undefined && typeof body.alsoPostComment !== "boolean") {
      return { ok: false, error: "alsoPostComment must be a boolean" };
    }
    return {
      ok: true,
      edits: {
        commentEdits: {
          body: body.body,
          ...(typeof body.alsoPostComment === "boolean"
            ? { alsoPostComment: body.alsoPostComment }
            : {}),
        },
      },
    };
  }
  if (typeof body.title !== "string" || typeof body.body !== "string") {
    return { ok: false, error: "title and body must both be strings" };
  }
  if (kind !== "task") return { ok: true };
  return { ok: true, edits: { taskEdits: { title: body.title, body: body.body } } };
}

/**
 * An error answer. `autoApplied` marks one the backend's auto-apply got, which
 * the chat emits as the card's tool output so the card can say the attempt
 * failed (and still offer Apply).
 */
function errorResponse(status: number, error: string, autoApplied = false): ApiResponse {
  return { status, body: autoApplied ? { error, autoApplied: true } : { error } };
}

/** Apply and discard for the dashboard assistant. */
export class AssistantProposals {
  constructor(private readonly options: AssistantProposalsOptions) {}

  private withStore<T>(fn: (store: ProposalStore) => T): T {
    const store = new ProposalStore(this.options.queueDbPath);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  /** One stored proposal, or null. */
  get(proposalId: string): Proposal | null {
    return this.withStore((store) => store.get(proposalId));
  }

  /**
   * Apply a proposal for `actor`. Task edits replace the proposed title and
   * body. A repeated apply returns the first result without acting again.
   */
  async apply(
    proposalId: string,
    request: ApplyRequest & { autoApplied?: boolean },
  ): Promise<ApiResponse> {
    const store = new ProposalStore(this.options.queueDbPath);
    let outcome: ApplyOutcome;
    try {
      const chatId = request.chatId ?? this.options.chats.findChatIdForProposal(proposalId);
      outcome = await applyProposal(
        { ...this.options.applyDeps, workspaceDir: this.options.workspaceDir, store },
        proposalId,
        { ...request, ...(chatId ? { chatId } : {}) },
      );
      if (!outcome.ok && outcome.code === "not_pending") {
        const current = store.get(proposalId);
        if (current?.status === "applied") {
          return { status: 200, body: appliedProposalBody(current) };
        }
      }
    } finally {
      store.close();
    }
    if (!outcome.ok) {
      switch (outcome.code) {
        case "not_found":
          return errorResponse(404, outcome.error);
        case "not_pending":
          return errorResponse(409, outcome.error, request.autoApplied);
        case "conflict":
          return this.respond(proposalId, 409, {
            status: "conflict",
            message: outcome.error,
          });
        case "failed":
          return errorResponse(422, outcome.error, request.autoApplied);
      }
    }
    const body = appliedProposalBody(outcome.proposal);
    return this.respond(
      proposalId,
      200,
      request.autoApplied && body.status !== "discarded" ? { ...body, autoApplied: true } : body,
    );
  }

  /** Discard a pending proposal; a discarded one answers `discarded` again. */
  discard(proposalId: string, actor: string): ApiResponse {
    const outcome = this.withStore((store) => {
      const result = discardProposal(store, proposalId, actor);
      if (!result.ok && result.code === "not_pending") {
        const current = store.get(proposalId);
        if (current?.status === "discarded") return { ok: true as const, proposal: current };
      }
      return result;
    });
    if (!outcome.ok) {
      return errorResponse(outcome.code === "not_found" ? 404 : 409, outcome.error);
    }
    return this.respond(proposalId, 200, { status: "discarded" });
  }

  /** Record the outcome on the chat's proposal part, then answer with it. */
  private respond(proposalId: string, status: number, body: ProposalActionBody): ApiResponse {
    try {
      this.options.chats.recordProposalOutcome(proposalId, body);
    } catch (error) {
      console.warn(
        `⚠️  Could not record proposal outcome in the chat: ${(error as Error).message}`,
      );
    }
    return { status, body };
  }
}
