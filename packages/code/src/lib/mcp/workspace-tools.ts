/**
 * MCP tools describing the workspace configuration, its environment, and
 * the worker's usage limits. Read-only; secrets are never returned.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { DashboardData } from "../observability/dashboard-api";
import { buildWorkspaceResponse } from "../observability/dashboard-workspace";
import { buildEnvStatus } from "../observability/env-status";
import { buildUsageStatus } from "../observability/usage-status";
import { readWorkspaceText, redactWorkspaceText, SecretMap } from "../proposals/workspace-text";
import { createWorkerDashboardData } from "../worker/dashboard-read-cli";
import { readAppliedConfigRecord } from "../workspace/config-reload";
import { workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { PROMPT_PREVIEW_FIELDS, withPromptPreview } from "./prompt-preview";
import { jsonResult, READ_ONLY } from "./tool-result";
import type { McpContext } from "./tool-result";

const Reload = z.object({ at: z.string(), contentHash: z.string(), isCurrentFile: z.boolean() });

const WorkspaceConfigOutput = z.looseObject({
  configPath: z.string(),
  exists: z.boolean(),
  text: z.string().nullable(),
  baseHash: z.string().nullable(),
  redactedSecrets: z.number(),
  summary: z.looseObject({
    status: z.enum(["ok", "missing", "invalid"]),
    config: z
      .looseObject({
        automations: z.array(z.looseObject({ id: z.string(), ...PROMPT_PREVIEW_FIELDS })),
      })
      .optional(),
  }),
  lastApplied: Reload.nullable(),
  lastRejected: Reload.extend({ reason: z.string() }).nullable(),
});

const EnvStatusOutput = z.looseObject({
  scopes: z.array(z.looseObject({ scope: z.string(), keys: z.array(z.string()) })),
  credentials: z.array(
    z.looseObject({
      kind: z.enum(["tracker", "code_host", "error_monitor"]),
      subject: z.string(),
      requires: z.enum(["all", "any"]),
      keys: z.array(z.object({ name: z.string(), set: z.boolean() })),
      satisfied: z.boolean(),
      credentialKind: z.enum(["api-token", "oauth"]).optional(),
      needsReauth: z.boolean().optional(),
    }),
  ),
  note: z.string(),
});

const UsageStatusOutput = z.looseObject({
  checkedAt: z.string(),
  chain: z.array(z.string()),
  harnesses: z.array(
    z.looseObject({
      name: z.string(),
      limited: z.boolean(),
      limitedUntil: z.string().optional(),
      quota: z
        .looseObject({
          observedAt: z.string(),
          reservePercent: z.number(),
          windows: z.array(
            z.looseObject({
              window: z.string(),
              label: z.string(),
              utilization: z.number().optional(),
              usedPercent: z.number().optional(),
              resetsAt: z.string().optional(),
              status: z.string().optional(),
            }),
          ),
          summary: z.string(),
          reserveReached: z.boolean().optional(),
          blockedUntil: z.string().optional(),
        })
        .optional(),
    }),
  ),
  allPaused: z.boolean(),
  pausedUntil: z.string().optional(),
  dailyCap: z
    .looseObject({ runs: z.number(), agentMinutes: z.number(), resetsAt: z.string() })
    .nullable(),
});

const TEXT_NOTE =
  'Inline secrets are shown as "__DEVINTERN_SECRET_<n>__" placeholders; keep them unchanged in proposals and they are restored.';

/** Why the text is withheld and which settings to fix. */
function withheldNote(withheldBy: string[]): string {
  return (
    "The text is withheld: it holds secrets in a form that cannot be redacted. " +
    `The secret value set at ${withheldBy.join(", ")} also appears in a form that cannot be ` +
    "hidden (for example inside a longer string or a comment); remove the repeat from " +
    "workspace.toml."
  );
}

/** The `GET /api/workspace` body with each automation's prompt cut to a preview. */
function workspaceSummary(data: DashboardData) {
  const response = buildWorkspaceResponse(data);
  if (response.status !== "ok") return response;
  const automations = response.config.automations.map(withPromptPreview);
  return { ...response, config: { ...response.config, automations } };
}

/** `get_workspace_config` document. */
export function buildWorkspaceConfigDocument(workspaceDir: string): Record<string, unknown> {
  const configPath = workspaceConfigPath(workspaceDir);
  const current = readWorkspaceText(configPath);
  const redacted = current ? redactWorkspaceText(current.text) : null;
  const map = current ? new SecretMap().learn(current.text) : new SecretMap();
  const data = createWorkerDashboardData(workspaceDir);
  let summary;
  try {
    summary = workspaceSummary(data);
  } finally {
    data.close();
  }
  const record = readAppliedConfigRecord(workspaceDir);
  const rejection = record?.rejection;
  return {
    configPath,
    exists: current !== null,
    text: redacted?.text ?? null,
    baseHash: redacted?.baseHash ?? null,
    redactedSecrets: redacted?.redactedSecrets ?? 0,
    ...(redacted && redacted.text === null
      ? { textNote: withheldNote(redacted.withheldBy) }
      : { textNote: TEXT_NOTE }),
    summary,
    lastApplied: record
      ? {
          at: new Date(record.appliedAt).toISOString(),
          contentHash: record.contentHash,
          isCurrentFile: record.contentHash === current?.hash,
        }
      : null,
    lastRejected: rejection
      ? {
          at: new Date(rejection.at).toISOString(),
          contentHash: rejection.contentHash,
          isCurrentFile: rejection.contentHash === current?.hash,
          reason: map.redactMessage(rejection.reason),
        }
      : null,
  };
}

/** Register the config and env tools (also part of the page-chat tool set). */
export function registerConfigReadTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "get_workspace_config",
    {
      title: "Get workspace config",
      description:
        "The raw workspace.toml text (inline secrets replaced by placeholders), its baseHash for " +
        "propose_workspace_change, the parsed and validated summary, and the last applied and " +
        "rejected reload of the running worker. The summary cuts each automation's prompt to " +
        "promptPreview and promptChars: an inline prompt is in full in text, and " +
        "get_automation_prompt returns the full text of a prompt file.",
      inputSchema: {},
      outputSchema: WorkspaceConfigOutput,
      annotations: READ_ONLY,
    },
    () => jsonResult(buildWorkspaceConfigDocument(ctx.workspaceDir)),
  );
  server.registerTool(
    "get_env_status",
    {
      title: "Get env status",
      description:
        "Are the credentials and tools the worker needs set up? Returns the names of the env keys set " +
        "in each scope (shared .env, env_file, inline env) and whether the credentials each tracker, " +
        "code host, and error monitor needs are set. Never returns values. Use get_usage_status for " +
        "agent rate limits and get_overview for overall health.",
      inputSchema: {},
      outputSchema: EnvStatusOutput,
      annotations: READ_ONLY,
    },
    () => jsonResult(buildEnvStatus(ctx.workspaceDir)),
  );
}

/** Register the workspace, env, and usage tools. */
export function registerWorkspaceTools(server: McpServer, ctx: McpContext): void {
  registerConfigReadTools(server, ctx);
  server.registerTool(
    "get_usage_status",
    {
      title: "Get usage status",
      description:
        "Is an agent rate-limited? Returns whether each agent harness is paused by a usage limit or " +
        "close to its quota limit and until when, its latest reported quota windows where known, " +
        "whether the whole chain is paused, and the remaining daily caps. Works while the worker " +
        "runs elsewhere. Use get_env_status for missing credentials and get_overview for overall " +
        "health.",
      inputSchema: {},
      outputSchema: UsageStatusOutput,
      annotations: READ_ONLY,
    },
    () => jsonResult(buildUsageStatus(ctx.workspaceDir, workspaceDbPath(ctx.workspaceDir))),
  );
}
