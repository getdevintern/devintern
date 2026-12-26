/**
 * Validation and proposal MCP tools. Proposals are stored pending; nothing
 * is applied here (a person runs `devintern worker proposals apply <id>`).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  MAX_AUTOMATION_PROMPT_CHARS,
  proposeAutomationPromptChange,
  readAutomationPrompt,
} from "../proposals/automation-prompt";
import {
  proposeRunAutomation,
  proposeTask,
  proposeWorkspaceChange,
  validateWorkspaceConfigText,
} from "../proposals/propose";
import type { ProposeOutcome } from "../proposals/propose";
import { MAX_PR_FEEDBACK_CHARS, proposePrFeedback } from "../proposals/pr-feedback";
import { toProposalView } from "../proposals/view";
import { PROPOSAL_STATUSES, ProposalStore } from "../state/proposals";
import type { Proposal } from "../state/proposals";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { workspaceDbPath } from "../workspace/paths";
import { proposalDescription } from "./shared-descriptions";
import { codedError, jsonResult, PROPOSES, READ_ONLY, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

const ProposalOutput = z.looseObject({
  ok: z.boolean(),
  errors: z.array(z.string()).optional(),
  proposalId: z.string().optional(),
  proposal: z.looseObject({ id: z.string(), kind: z.string(), status: z.string() }).optional(),
  next: z.string().optional(),
});

const Rationale = z
  .string()
  .max(4000)
  .describe("Why this change, in one or two sentences for the reviewer");

const CHECK_OUTCOME = " Check the outcome later with get_proposal.";

const NEXT_STEP = "A person reviews and applies it with `devintern worker proposals apply <id>`.";

function proposalDocument(
  outcome: ProposeOutcome<{ proposal: Proposal }>,
  extra: Record<string, unknown> = {},
) {
  if (!outcome.ok) return jsonResult({ ok: false, errors: outcome.errors });
  return jsonResult({
    ok: true,
    proposalId: outcome.proposal.id,
    proposal: toProposalView(outcome.proposal),
    ...extra,
    next: NEXT_STEP.replace("<id>", outcome.proposal.id),
  });
}

/** Run `fn` with a proposal store on the workspace DB, closing it after. */
function withStore<T>(ctx: McpContext, fn: (store: ProposalStore) => T): T {
  const store = new ProposalStore(workspaceDbPath(ctx.workspaceDir));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function registerValidate(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "validate_workspace_config",
    {
      title: "Validate workspace config",
      description:
        "Run the same parsing and semantic validation as a live reload on a full workspace.toml " +
        "text. Writes nothing. Returns ok, or the list of errors; restartRequired lists " +
        "startup-only settings the change touches. The running worker restarts itself when idle " +
        "to apply them unless [worker] restart_on_config_change = false.",
      inputSchema: { toml: z.string().describe("Full workspace.toml text") },
      outputSchema: z.looseObject({
        ok: z.boolean(),
        errors: z.array(z.string()).optional(),
        restartRequired: z.array(z.string()).optional(),
        counts: z.record(z.string(), z.number()).optional(),
      }),
      annotations: READ_ONLY,
    },
    ({ toml }) => jsonResult(validateWorkspaceConfigText(ctx.workspaceDir, toml)),
  );
}

function registerProposeWorkspaceChange(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_workspace_change",
    {
      title: "Propose workspace change",
      description:
        "Propose a full replacement workspace.toml. It is validated first (invalid configs are " +
        "rejected with the errors) and stored as a pending proposal with a unified diff; nothing " +
        "is applied. A startup-only change takes effect after the worker restarts itself when " +
        "idle (unless [worker] restart_on_config_change = false). baseHash must be the one " +
        "get_workspace_config returned." +
        CHECK_OUTCOME,
      inputSchema: {
        toml: z.string().describe("Full new workspace.toml text, secret placeholders unchanged"),
        baseHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .describe("baseHash from get_workspace_config"),
        rationale: Rationale,
      },
      outputSchema: ProposalOutput.extend({
        diff: z.string().optional(),
        restartRequired: z.array(z.string()).optional(),
      }),
      annotations: PROPOSES,
    },
    ({ toml, baseHash, rationale }) =>
      withStore(ctx, (store) => {
        const outcome = proposeWorkspaceChange(
          { workspaceDir: ctx.workspaceDir, store },
          { toml, baseHash, rationale },
        );
        return proposalDocument(
          outcome,
          outcome.ok
            ? {
                diff:
                  outcome.proposal.kind === "workspace_config"
                    ? outcome.proposal.payload.diff
                    : undefined,
                restartRequired: outcome.restartRequired,
              }
            : {},
        );
      }),
  );
}

function registerGetAutomationPrompt(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "get_automation_prompt",
    {
      title: "Get automation prompt",
      description:
        "The current text of an automation's prompt_file, its baseHash for " +
        "propose_automation_prompt_change, and every automation that shares the file. An inline " +
        "prompt, or a file outside the workspace home's prompts/ directory, comes back as text " +
        "without a baseHash, and note says how it can be changed.",
      inputSchema: {
        automationId: z.string().min(1).describe("Automation id from list_automations"),
      },
      outputSchema: z.looseObject({
        ok: z.boolean(),
        errors: z.array(z.string()).optional(),
        path: z.string().optional(),
        automationIds: z.array(z.string()).optional(),
        text: z.string().optional(),
        baseHash: z.string().optional(),
        note: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    ({ automationId }) => {
      const outcome = readAutomationPrompt(ctx.workspaceDir, automationId);
      return jsonResult(outcome.ok ? { ok: true, ...outcome.prompt } : outcome);
    },
  );
}

function registerProposeAutomationPromptChange(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_automation_prompt_change",
    {
      title: "Propose automation prompt change",
      description:
        "Propose a full replacement of an automation's prompt file. Stored as a pending proposal " +
        "with a unified diff; nothing is written until a person applies it. The file is chosen " +
        "by automation id; automationIds in the result lists every automation the change " +
        "affects. baseHash must be the one get_automation_prompt returned." +
        CHECK_OUTCOME,
      inputSchema: {
        automationId: z.string().min(1).describe("Automation id from list_automations"),
        text: z
          .string()
          .describe(`Full new prompt text (at most ${MAX_AUTOMATION_PROMPT_CHARS} characters)`),
        baseHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .describe("baseHash from get_automation_prompt"),
        rationale: Rationale,
      },
      outputSchema: ProposalOutput.extend({
        diff: z.string().optional(),
        automationIds: z.array(z.string()).optional(),
      }),
      annotations: PROPOSES,
    },
    (input) =>
      withStore(ctx, (store) => {
        const outcome = proposeAutomationPromptChange(
          { workspaceDir: ctx.workspaceDir, store },
          input,
        );
        const stored =
          outcome.ok && outcome.proposal.kind === "automation_prompt"
            ? outcome.proposal.payload
            : undefined;
        return proposalDocument(
          outcome,
          stored ? { diff: stored.diff, automationIds: stored.automationIds } : {},
        );
      }),
  );
}

function registerProposeTask(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_task",
    {
      title: "Propose task",
      description:
        "Propose a one-off task for a workspace repo (what `devintern worker add` enqueues). " +
        "The repo is checked against [[repos]]; nothing is enqueued until a person applies it. " +
        "Use it when a human should approve the task first: direct delegation is off " +
        "(`[mcp].allow_direct_delegation = false`) or you are not a coding agent handing off agreed " +
        "work. Otherwise a coding agent calls delegate_task, which enqueues immediately." +
        CHECK_OUTCOME,
      inputSchema: {
        repo: z.string().min(1).describe("[[repos]] name"),
        title: z.string().min(1).max(200).describe("Short task title (at most 200 characters)"),
        body: z
          .string()
          .describe(`Task description (at most ${MAX_INJECTED_BODY_CHARS} characters)`),
        idempotencyKey: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Stable key so a retried proposal returns the same task instead of a second one",
          ),
        parentRunId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Run this task follows up on (the run being discussed), recorded as its source",
          ),
        suggestionId: z
          .string()
          .min(1)
          .max(50)
          .optional()
          .describe(
            "id from get_run_suggestions when the task delegates one of that run's suggestions (needs parentRunId); applying marks it delegated",
          ),
        rationale: Rationale.optional(),
      },
      outputSchema: ProposalOutput,
      annotations: PROPOSES,
    },
    (input) =>
      withStore(ctx, (store) =>
        proposalDocument(
          proposeTask(
            { workspaceDir: ctx.workspaceDir, store },
            {
              ...input,
              ...(input.parentRunId === undefined && ctx.pageRunId !== undefined
                ? { parentRunId: ctx.pageRunId }
                : {}),
            },
          ),
        ),
      ),
  );
}

function registerProposeRunAutomation(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_run_automation",
    {
      title: "Propose automation run",
      description:
        "Propose one manual run of a configured automation (the dashboard's Run now). The id is " +
        "checked against list_automations; nothing runs until a person applies it." +
        CHECK_OUTCOME,
      inputSchema: {
        automationId: z.string().min(1).describe("Automation id from list_automations"),
        rationale: Rationale.optional(),
      },
      outputSchema: ProposalOutput,
      annotations: PROPOSES,
    },
    (input) =>
      withStore(ctx, (store) =>
        proposalDocument(proposeRunAutomation({ workspaceDir: ctx.workspaceDir, store }, input)),
      ),
  );
}

function registerProposePrFeedback(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_pr_feedback",
    {
      title: "Propose PR feedback",
      description:
        "Propose a change request for one of DevIntern's open PRs. Applying it sends the request " +
        "straight to the worker, which addresses it like review feedback; nothing is posted on the " +
        "PR unless the person ticks the card's comment option. Only open agent PRs " +
        "(list_agent_prs) of registered repos are accepted. Nothing happens until a person " +
        "reviews (and may edit) the request and applies it.",
      inputSchema: {
        repo: z.string().min(1).describe("[[repos]] name, or the PR's owner/name"),
        prNumber: z.number().int().positive().describe("PR number"),
        body: z
          .string()
          .min(1)
          .max(MAX_PR_FEEDBACK_CHARS)
          .describe(
            "What DevIntern should change, written as a clear review comment (no bot mention needed)",
          ),
        rationale: Rationale,
      },
      outputSchema: ProposalOutput,
      annotations: PROPOSES,
    },
    (input) =>
      withStore(ctx, (store) =>
        proposalDocument(proposePrFeedback({ workspaceDir: ctx.workspaceDir, store }, input)),
      ),
  );
}

/**
 * Register the proposal tools of the page-chat profile: tasks and PR feedback,
 * plus the read-only `get_automation_prompt`, since `list_automations` returns
 * only a preview of each prompt.
 */
export function registerPageProposalTools(server: McpServer, ctx: McpContext): void {
  registerGetAutomationPrompt(server, ctx);
  registerProposeTask(server, ctx);
  registerProposePrFeedback(server, ctx);
}

const ProposalDocument = z.looseObject({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  outcome: z.looseObject({ state: z.string() }),
});

function registerGetProposal(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "get_proposal",
    {
      title: "Get proposal",
      description: proposalDescription("list_runs (automationId)"),
      inputSchema: {
        proposalId: z
          .string()
          .min(1)
          .max(100)
          .describe("Proposal id (`p_…`) from a propose_* tool"),
      },
      outputSchema: withToolError(z.looseObject({ proposal: ProposalDocument })),
      annotations: READ_ONLY,
    },
    ({ proposalId }) => {
      const proposal = withStore(ctx, (store) => store.get(proposalId));
      return proposal
        ? jsonResult({ proposal: toProposalView(proposal) })
        : codedError(ctx, "not_found", `proposal ${proposalId} not found`);
    },
  );
}

function registerListProposals(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "list_proposals",
    {
      title: "List proposals",
      description:
        "Proposals, newest first, optionally only one stored status (pending, applying, applied, " +
        "discarded). Each entry has the same fields as get_proposal; a failed apply shows as " +
        "pending with outcome.state failed.",
      inputSchema: {
        status: z.enum(PROPOSAL_STATUSES).optional().describe("Only proposals with this status"),
        limit: z.number().int().min(1).max(100).default(20).describe("Page size (default 20)"),
      },
      outputSchema: withToolError(z.looseObject({ proposals: z.array(ProposalDocument) })),
      annotations: READ_ONLY,
    },
    ({ status, limit }) =>
      jsonResult({
        proposals: withStore(ctx, (store) => store.list({ status, limit })).map(toProposalView),
      }),
  );
}

/** Register the validation and proposal tools. */
export function registerProposalTools(server: McpServer, ctx: McpContext): void {
  registerValidate(server, ctx);
  registerProposeWorkspaceChange(server, ctx);
  registerGetAutomationPrompt(server, ctx);
  registerProposeAutomationPromptChange(server, ctx);
  registerProposeTask(server, ctx);
  registerProposeRunAutomation(server, ctx);
  registerGetProposal(server, ctx);
  registerListProposals(server, ctx);
}
