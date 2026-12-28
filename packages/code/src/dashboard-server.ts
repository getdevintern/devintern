import { readRunArtifactFile } from "./lib/observability/task-artifacts";
/**
 * Dashboard Server
 *
 * Serves the local observability dashboard: a read-only JSON API over the
 * worker's SQLite state (handlers in `lib/dashboard-api.ts`) plus the static
 * UI built from `packages/dashboard-ui`. Started standalone by
 * `devintern dashboard`, or alongside the daemon by `devintern worker`.
 *
 * All data stays in the customer's SQLite. The dashboard uses the loopback
 * interface as its access boundary and refuses non-loopback binds.
 */

import { existsSync } from "fs";
import { join, normalize, resolve } from "path";

import {
  DashboardData,
  handleAgentPrs,
  handleAutomations,
  handleLogs,
  handleRetryRun,
  handleRunArtifact,
  handleRunArtifacts,
  handleRunAutomation,
  handleRunHarnessLog,
  handleRunHarnessLogs,
  handleRuns,
  handleRunDetail,
  handleStats,
  handleWorkerStatus,
} from "./lib/observability/dashboard-api";
import { handleAdvisor, routeAdvisorWrite } from "./lib/observability/dashboard-advisor";
import { routePauseAutomation } from "./lib/observability/dashboard-automation-pause";
import {
  routeOpportunityEnable,
  routeOpportunityChange,
} from "./lib/observability/dashboard-advisor-enable";
import {
  handleAddAutomationPack,
  routeAutomationPackRead,
} from "./lib/observability/dashboard-automation-packs";
import { handleOverview } from "./lib/observability/dashboard-overview";
import { handleAgentPrSummary } from "./lib/observability/dashboard-agent-pr-summary";
import {
  DIFF_ROUTE_IDLE_TIMEOUT_SECONDS,
  handleAgentPrDiff,
  handleAgentPrDiscussion,
} from "./lib/observability/dashboard-pr-diff";
import { routeRunSuggestions } from "./lib/observability/dashboard-run-suggestions";
import { DashboardPlans } from "./lib/observability/dashboard-plans";
import { DashboardNotifications } from "./lib/observability/dashboard-notifications";
import { handleSources } from "./lib/observability/dashboard-sources";
import { handleQueuedWork } from "./lib/observability/queued-work";
import {
  handleCancelTask,
  handleCreateTask,
  handleGetTask,
  handleResumeTask,
  handleTaskOptions,
  handleUpdateTask,
} from "./lib/observability/dashboard-tasks";
import { handleClearHarnessLimit } from "./lib/observability/dashboard-harness";
import { VERSION } from "./lib/cli/bootstrap";
import { DashboardReports } from "./lib/observability/dashboard-report";
import type { DashboardReportDeps } from "./lib/observability/dashboard-report";
import { handleWorkspace } from "./lib/observability/dashboard-workspace";
import type {
  ApiResponse,
  AutomationRunDeps,
  RetryHandlerDeps,
} from "./lib/observability/dashboard-api";
import type { DashboardAutomationActions } from "./lib/automation/acquirer";
import {
  isDashboardTailscaleAutodetectDisabledByEnv,
  isLoopbackDashboardHost,
  mergeDashboardAllowedOrigins,
  parseDashboardAllowedOriginsEnv,
} from "./lib/observability/dashboard-origins";
import type { DashboardAllowedOrigin } from "./lib/observability/dashboard-origins";
import { resolveDashboardPort } from "./lib/observability/dashboard-port";
import { TailscaleOriginDetector } from "./lib/observability/dashboard-tailscale";
import type { TailscaleStatusProbe } from "./lib/observability/dashboard-tailscale";
import { AssistantRoutes } from "./lib/assistant/routes";
import type { AssistantRequestAccess } from "./lib/assistant/routes";
import { AssistantService } from "./lib/assistant/service";
import type { AssistantServiceOptions } from "./lib/assistant/service";
import { dashboardCallerActor } from "./lib/observability/dashboard-access";
import type {
  DashboardAccessMeResponse,
  DashboardAccessSettings,
  DashboardCaller,
  DashboardPageChatLevel,
} from "./lib/observability/dashboard-access";
import type { AutomationTriggerOutcome } from "./lib/proposals/worker-dashboard-trigger";
import { DashboardAccessControl } from "./lib/observability/dashboard-access-control";
import {
  FUNNEL_REFUSAL,
  isTailscaleFunnelRequest,
} from "./lib/observability/dashboard-access-identity";
import type { DashboardTokenVerifier } from "./lib/observability/dashboard-access-identity";
import {
  allowSlowTrialStart,
  automationTrialPattern,
  handleTryAutomation,
} from "./lib/observability/dashboard-automation-trial";

export { isLoopbackDashboardHost };

export interface DashboardServerOptions {
  port?: number;
  host?: string;
  /** Database owning run history (defaults to the project-scoped worker DB). */
  dbPath?: string;
  /**
   * Database owning durable queue counts (ad-hoc tasks, scheduled retries).
   * Defaults to `dbPath` when supplied, else the configured workspace DB.
   */
  queueDbPath?: string;
  /** Project root used to locate the worker lock file. */
  workingDir?: string;
  /**
   * Workspace home holding the worker lock, capture files, and harness
   * transcripts (defaults to `resolveWorkspaceDir()`, or `DEVINTERN_WORKSPACE_DIR`).
   */
  workspaceDir?: string;
  /** Live working-window snapshot provider (embedded dashboard). */
  scheduleSnapshot?: () => import("./lib/worker/schedule").ScheduleSnapshot | null;
  /** Jobs waiting in the worker's supervisor (embedded dashboard). */
  supervisorQueuedJobs?: () => import("./lib/worker/supervisor").QueuedJobSnapshot[];
  /**
   * Retry execution mode (default `spawn`). The workspace worker passes
   * `schedule` so dashboard retries are drained through the fleet pipeline;
   * a standalone `devintern dashboard` keeps the detached-CLI spawn.
   */
  retryMode?: "spawn" | "schedule";
  /** Collaborator overrides for the retry action (tests). */
  retryDeps?: RetryHandlerDeps;
  /**
   * Automation listing/triggering overrides. The workspace worker passes its
   * in-process scheduler so "Run now" rides the exact scheduled pipeline;
   * a standalone dashboard passes the workspace's read-only catalog.
   */
  automationActions?: DashboardAutomationActions;
  /** Collaborator overrides for the manual-run action (tests). */
  automationDeps?: AutomationRunDeps;
  /** Directories to search for worker capture files (primary first). */
  logDirs?: string[];
  /** Automation sources the running config polls (embedded worker dashboard). */
  configuredSources?: () => import("./lib/observability/dashboard-sources").ConfiguredSource[];
  /**
   * Explicitly trusted non-loopback origins (`--allow-origin`,
   * `[dashboard].allowed_origins`); merged with `DASHBOARD_ALLOWED_ORIGINS`.
   */
  allowedOrigins?: readonly DashboardAllowedOrigin[];
  /**
   * Trust names `tailscale serve` proxies to this dashboard (default true).
   * `DASHBOARD_TAILSCALE_AUTODETECT=0` also disables it.
   */
  tailscaleAutodetect?: boolean;
  /** Replacement for `tailscale serve status --json` (tests). */
  tailscaleProbe?: TailscaleStatusProbe;
  /** Collaborator overrides for bug-report preview/submission (tests). */
  reportDeps?: DashboardReportDeps;
  /**
   * Dashboard assistant overrides: the embedded worker passes its live
   * `[assistant]` view; tests pass a fake turn launcher.
   */
  assistant?: Partial<Omit<AssistantServiceOptions, "workspaceDir" | "queueDbPath">>;
  /**
   * Live `[dashboard.access]` grants, read per request so edits apply
   * without a restart (default: read and act for everyone, admin loopback only).
   */
  accessSettings?: () => DashboardAccessSettings;
  /** Bearer-token checker override (tests); defaults to the workspace DB's tokens. */
  verifyToken?: DashboardTokenVerifier;
}

/** Log trusted origins and the access warning they carry. */
function logAllowedOrigins(
  origins: readonly DashboardAllowedOrigin[],
  label: string,
  pageChatLevel: DashboardPageChatLevel,
): void {
  if (origins.length === 0) return;
  console.log(`   ${label}: ${origins.map((entry) => entry.origin).join(", ")}`);
  console.warn(
    "   ⚠️  Anyone who can reach these addresses gets the [dashboard.access] read and act levels " +
      "(by default: everyone), including retries and automation runs. Narrow `act` in " +
      "[dashboard.access] to limit this.",
  );
  if (pageChatLevel === "act") {
    console.warn(
      '   ⚠️  page_chat_level = "act": page chats run an agent with shell access on this machine ' +
        "for every caller with act, and asking for PR changes posts a PR comment with the repo's GITHUB_TOKEN.",
    );
  }
  const funnel = origins.filter((entry) => entry.source === "tailscale-funnel");
  if (funnel.length > 0) {
    console.warn(
      `   🚨 Tailscale Funnel publishes ${funnel.map((entry) => entry.origin).join(", ")} on the PUBLIC INTERNET. ` +
        "The dashboard refuses Funnel requests (403); run `tailscale funnel reset` to stop publishing it.",
    );
  }
}

/** Resolve the built dashboard UI directory, or null when not shipped/built. */
export function resolveUiDir(): string | null {
  const candidates = [
    // Published package: dist/index.js next to dist/dashboard-ui/
    join(import.meta.dir, "dashboard-ui"),
    // Monorepo source run (bun run src/index.ts): sibling workspace package
    join(import.meta.dir, "..", "..", "dashboard-ui", "dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return null;
}

function json(payload: { status: number; body: unknown }): Response {
  return new Response(JSON.stringify(payload.body), {
    status: payload.status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A route result as a response: streaming routes return a `Response` already. */
function toResponse(result: ApiResponse | Response): Response {
  return result instanceof Response ? result : json(result);
}

/**
 * `POST /api/tasks`: decode the JSON body and enqueue the ad-hoc task. The
 * Origin/Content-Type checks and the caller's level check already ran.
 */
async function createTaskFromRequest(
  data: DashboardData,
  request: Request,
  caller: DashboardCaller,
): Promise<ApiResponse> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { status: 400, body: { error: "request body must be valid JSON" } };
  }
  return handleCreateTask(data, payload, dashboardCallerActor(caller));
}

/** Parse a JSON request body; undefined when it is missing or malformed. */
async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

/** Serve a file from the UI dir, confined to it; null on miss/traversal. */
function serveStatic(uiDir: string, pathname: string): Response | null {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = normalize(join(uiDir, relative));
  if (!filePath.startsWith(resolve(uiDir))) {
    return null;
  }
  if (!existsSync(filePath)) {
    return null;
  }
  return new Response(Bun.file(filePath));
}

const MISSING_UI_PAGE =
  "devintern dashboard: UI assets not found.\n\n" +
  "The JSON API is available under /api (try /api/overview, /api/runs, /api/stats, /api/worker).\n" +
  "If you are running from source, build the UI first:\n" +
  "  bun run --filter @devintern/dashboard-ui build\n";

/** Start a proposed automation run through the dashboard's own Run now handler. */
async function runAutomationForProposal(
  data: DashboardData,
  automationId: string,
  deps: AutomationRunDeps | undefined,
  actor: string | undefined,
): Promise<AutomationTriggerOutcome> {
  const result = await handleRunAutomation(data, encodeURIComponent(automationId), deps, actor);
  if (result.status < 300) return { ok: true, status: result.status, body: result.body };
  const body = result.body as { error?: unknown } | undefined;
  return {
    ok: false,
    error: typeof body?.error === "string" ? body.error : `HTTP ${result.status}`,
  };
}

/**
 * `GET /api/tasks/options`, `GET /api/tasks/:key`, `GET /api/suggestions`,
 * `GET /api/advisor`, `GET /api/advisor/opportunities/:key/change`,
 * `GET /api/automation-packs[/next-run]`,
 * `GET /api/runs/:id/suggestions` and `GET /api/agent-prs/{diff,discussion,summary}` (kept out of the server's route body).
 */
async function readLeafRoute(
  data: DashboardData,
  pathname: string,
  params: URLSearchParams,
  setIdleTimeout: (seconds: number) => void,
): Promise<ApiResponse | null> {
  if (pathname === "/api/agent-prs/diff" || pathname === "/api/agent-prs/discussion") {
    // Both wait on the code host, past Bun's 10s default.
    setIdleTimeout(DIFF_ROUTE_IDLE_TIMEOUT_SECONDS);
    return pathname.endsWith("/diff")
      ? handleAgentPrDiff(data, params)
      : handleAgentPrDiscussion(data, params);
  }
  if (pathname === "/api/agent-prs/summary") return handleAgentPrSummary(data, params);
  if (pathname === "/api/advisor") return handleAdvisor(data, params);
  const change = routeOpportunityChange(data, pathname);
  if (change) return change;
  const packs = routeAutomationPackRead(data, pathname, params);
  if (packs) return packs;
  if (pathname === "/api/tasks/options") return handleTaskOptions();
  const detail = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  if (detail) return handleGetTask(data, detail[1]!);
  return routeRunSuggestions(data, "GET", pathname, "");
}

/**
 * Start the dashboard HTTP server.
 *
 * @param options - Port (default 4400 or DASHBOARD_PORT), host (default
 *                  localhost), database path, and project root
 * @returns The running Bun server (stop with `server.stop()`)
 */
export function startDashboardServer(
  options: DashboardServerOptions = {},
): ReturnType<typeof Bun.serve> {
  const port = resolveDashboardPort(options.port);
  const host = options.host ?? "127.0.0.1";
  if (!isLoopbackDashboardHost(host)) {
    throw new Error(
      `Dashboard host "${host}" is not loopback. ` +
        "Remote dashboard access is disabled until request authentication is implemented; " +
        "use 127.0.0.1, localhost, or ::1.",
    );
  }
  const data = new DashboardData({
    dbPath: options.dbPath,
    queueDbPath: options.queueDbPath,
    workingDir: options.workingDir,
    workspaceDir: options.workspaceDir,
    scheduleSnapshot: options.scheduleSnapshot,
    supervisorQueuedJobs: options.supervisorQueuedJobs,
    retryMode: options.retryMode,
    automationActions: options.automationActions,
    logDirs: options.logDirs,
    configuredSources: options.configuredSources,
  });
  const reports = new DashboardReports(data, options.reportDeps);
  // Notifications live in the durable queue DB, which is the workspace DB a
  // `--workspace` worker writes to; run history and the queue can differ.
  const notifications = new DashboardNotifications(data.queueDbPath);
  const plans = new DashboardPlans(data.workspaceDir);
  const assistant = new AssistantService({
    ...options.assistant,
    // Proposed automation runs start in this process, like the Run now button.
    applyDeps: {
      historyDbPath: data.dbPath,
      runAutomation: (automationId, actor) =>
        runAutomationForProposal(data, automationId, options.automationDeps, actor),
      ...options.assistant?.applyDeps,
    },
    workspaceDir: data.workspaceDir,
    queueDbPath: data.queueDbPath,
  });
  const assistantRoutes = new AssistantRoutes(assistant);
  const uiDir = resolveUiDir();

  const runDetailPattern = /^\/api\/runs\/([^/]+)$/;
  const runHarnessLogsPattern = /^\/api\/runs\/([^/]+)\/harness-logs$/;
  const runHarnessLogPattern = /^\/api\/runs\/([^/]+)\/harness-logs\/([^/]+)$/;
  const runArtifactsPattern = /^\/api\/runs\/([^/]+)\/artifacts$/;
  const runArtifactFilePattern = /^\/api\/runs\/([1-9][0-9]*)\/artifacts\/([a-f0-9-]{36})\/file$/;
  const runArtifactPattern = /^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)$/;
  const runRetryPattern = /^\/api\/runs\/([^/]+)\/retry$/;
  const runReportPreviewPattern = /^\/api\/runs\/([^/]+)\/report\/preview$/;
  const automationRunPattern = /^\/api\/automations\/([^/]+)\/run$/;
  const taskCancelPattern = /^\/api\/tasks\/([^/]+)\/cancel$/;
  const taskResumePattern = /^\/api\/tasks\/([^/]+)\/resume$/;
  const taskDetailPattern = /^\/api\/tasks\/([^/]+)$/;
  const harnessClearLimitPattern = /^\/api\/harnesses\/([^/]+)\/clear-limit$/;
  const notificationReadPattern = /^\/api\/notifications\/([^/]+)\/read$/;
  const notificationResolvePattern = /^\/api\/notifications\/([^/]+)\/resolve$/;

  const envOrigins = parseDashboardAllowedOriginsEnv(process.env.DASHBOARD_ALLOWED_ORIGINS);
  if (envOrigins.errors.length > 0) {
    throw new Error(envOrigins.errors.join("\n"));
  }
  const explicitOrigins = mergeDashboardAllowedOrigins(
    options.allowedOrigins ?? [],
    envOrigins.origins,
  );
  const tailscaleAutodetect =
    (options.tailscaleAutodetect ?? true) &&
    !isDashboardTailscaleAutodetectDisabledByEnv(process.env.DASHBOARD_TAILSCALE_AUTODETECT);
  // Assigned once the bound port is known (port 0 binds an ephemeral one).
  let tailscale: TailscaleOriginDetector | null = null;
  const access = new DashboardAccessControl({
    queueDbPath: data.queueDbPath,
    settings: options.accessSettings,
    verifyToken: options.verifyToken,
  });
  const authorize = (request: Request, pathname: string) =>
    access.authorize(
      request,
      pathname,
      tailscale
        ? mergeDashboardAllowedOrigins(explicitOrigins, tailscale.current)
        : explicitOrigins,
    );

  /** Suggestion, advisor, automation pack and pause, assistant and plan POST routes, tried in that order. */
  const routeFeatureWrite = async (
    request: Request,
    pathname: string,
    access: AssistantRequestAccess,
    actor: string,
  ): Promise<ApiResponse | Response | null> =>
    routeRunSuggestions(data, "POST", pathname, actor) ??
    (await routeAdvisorWrite(data, pathname, () => readJsonBody(request))) ??
    (await routeOpportunityEnable(data, pathname, () => readJsonBody(request), actor)) ??
    (pathname === "/api/automations"
      ? await handleAddAutomationPack(data, await readJsonBody(request), actor)
      : null) ??
    (await routePauseAutomation(data, pathname, actor)) ??
    (await assistantRoutes.route(request, pathname, access)) ??
    (await plans.routeWrite(pathname, actor, () => readJsonBody(request)));

  /**
   * Non-GET `/api` routes (already past the guard and the level check in
   * `DASHBOARD_ROUTE_LEVELS`); anything else is 405.
   */
  const routeWrite = async (
    request: Request,
    pathname: string,
    access: AssistantRequestAccess,
  ): Promise<ApiResponse | Response> => {
    const { caller } = access;
    if (request.method === "PATCH") {
      const taskUpdate = pathname.match(taskDetailPattern);
      if (taskUpdate) {
        return handleUpdateTask(data, taskUpdate[1]!, await readJsonBody(request));
      }
      return { status: 405, body: { error: "method not allowed" } };
    }
    if (request.method !== "POST") {
      return { status: 405, body: { error: "method not allowed" } };
    }
    const actor = dashboardCallerActor(caller);
    const featureWrite = await routeFeatureWrite(request, pathname, access, actor);
    if (featureWrite) {
      return featureWrite;
    }
    const retry = pathname.match(runRetryPattern);
    if (retry) {
      return handleRetryRun(data, retry[1], options.retryDeps, actor, await readJsonBody(request));
    }
    const automationRun = pathname.match(automationRunPattern);
    if (automationRun) {
      return handleRunAutomation(data, automationRun[1], options.automationDeps, actor);
    }
    const automationTrial = pathname.match(automationTrialPattern);
    if (automationTrial) {
      const body = await readJsonBody(request);
      return handleTryAutomation(data, automationTrial[1]!, body, actor);
    }
    const harnessClear = pathname.match(harnessClearLimitPattern);
    if (harnessClear) {
      return handleClearHarnessLimit(data, harnessClear[1]!, await readJsonBody(request));
    }
    if (pathname === "/api/tasks") {
      return createTaskFromRequest(data, request, caller);
    }
    const taskCancel = pathname.match(taskCancelPattern);
    if (taskCancel) {
      return handleCancelTask(data, taskCancel[1], await readJsonBody(request));
    }
    const taskResume = pathname.match(taskResumePattern);
    if (taskResume) {
      return handleResumeTask(data, taskResume[1]!, actor, await readJsonBody(request));
    }
    const reportPreview = pathname.match(runReportPreviewPattern);
    if (reportPreview) {
      return reports.preview(reportPreview[1], await readJsonBody(request));
    }
    if (pathname === "/api/reports/preview") {
      return reports.previewGeneral(await readJsonBody(request));
    }
    if (pathname === "/api/reports") {
      return reports.submit(await readJsonBody(request));
    }
    if (pathname === "/api/notifications/read-all") {
      return notifications.markAllRead();
    }
    if (pathname === "/api/notifications/mute") {
      return notifications.mute(await readJsonBody(request));
    }
    if (pathname === "/api/notifications/unmute") {
      return notifications.unmute(await readJsonBody(request));
    }
    const notificationRead = pathname.match(notificationReadPattern);
    if (notificationRead) {
      return notifications.markRead(notificationRead[1]);
    }
    const notificationResolve = pathname.match(notificationResolvePattern);
    if (notificationResolve) {
      return notifications.resolve(notificationResolve[1]);
    }
    return { status: 405, body: { error: "method not allowed" } };
  };

  /** GET routes owned by a feature module (notifications, assistant); null when none matches. */
  const routeModuleGet = async (
    request: Request,
    pathname: string,
    params: URLSearchParams,
    access: AssistantRequestAccess,
  ): Promise<Response | null> => {
    const notificationRead = notifications.routeGet(pathname, params);
    if (notificationRead) {
      return json(notificationRead);
    }
    const planRead = plans.routeGet(pathname, params);
    if (planRead) {
      return json(planRead);
    }
    return assistantRoutes.route(request, pathname, access);
  };

  /**
   * Central CSRF / DNS-rebinding guard, caller identity, and route level;
   * must run ahead of every `/api` route. Answers `GET /api/access/me` itself.
   */
  const gateApi = async (
    request: Request,
    pathname: string,
  ): Promise<Response | AssistantRequestAccess> => {
    let auth = authorize(request, pathname);
    if (!auth.ok && auth.reason === "host" && tailscale) {
      // An unknown Host may be a `tailscale serve` added after startup:
      // re-detect (rate limited) before refusing.
      await tailscale.refreshIfStale();
      auth = authorize(request, pathname);
    }
    if (!auth.ok) return json(auth);
    if (pathname === "/api/access/me" && request.method === "GET") {
      const body: DashboardAccessMeResponse = {
        caller: auth.caller,
        level: auth.level,
        pageChatLevel: auth.pageChatLevel,
      };
      return json({ status: 200, body });
    }
    return { caller: auth.caller, level: auth.level, pageChatLevel: auth.pageChatLevel };
  };

  const server = Bun.serve({
    port,
    hostname: host,
    async fetch(request, bunServer): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;
      if (isTailscaleFunnelRequest(request)) {
        // The public internet never reaches the API or the UI.
        return json({ status: 403, body: { error: FUNNEL_REFUSAL } });
      }

      if (pathname.startsWith("/api")) {
        const auth = await gateApi(request, pathname);
        if (auth instanceof Response) return auth;
        if (request.method !== "GET") {
          allowSlowTrialStart(request, pathname, bunServer);
          return toResponse(await routeWrite(request, pathname, auth));
        }
        if (pathname === "/api/health") {
          return json({ status: 200, body: { status: "ok", version: VERSION } });
        }
        if (pathname === "/api/automations") {
          return json(handleAutomations(data));
        }
        if (pathname === "/api/task-activity") {
          return json({ status: 200, body: data.getTaskActivity() });
        }
        if (pathname === "/api/runs") {
          return json(handleRuns(data, url.searchParams));
        }
        const harnessLogs = pathname.match(runHarnessLogsPattern);
        if (harnessLogs) {
          return json(handleRunHarnessLogs(data, harnessLogs[1]));
        }
        const harnessLog = pathname.match(runHarnessLogPattern);
        if (harnessLog) {
          return json(handleRunHarnessLog(data, harnessLog[1], harnessLog[2]));
        }
        const artifacts = pathname.match(runArtifactsPattern);
        if (artifacts) {
          return json(handleRunArtifacts(data, artifacts[1]));
        }
        const artifactFile = pathname.match(runArtifactFilePattern);
        if (artifactFile)
          return readRunArtifactFile(
            data.dbPath,
            Number(artifactFile[1]),
            artifactFile[2],
            url.searchParams.has("download"),
          );
        const artifact = pathname.match(runArtifactPattern);
        if (artifact) {
          return json(handleRunArtifact(data, artifact[1], artifact[2]));
        }
        const runDetail = pathname.match(runDetailPattern);
        if (runDetail) {
          return json(handleRunDetail(data, runDetail[1]));
        }
        if (pathname === "/api/stats") {
          return json(handleStats(data, url.searchParams));
        }
        if (pathname === "/api/worker") {
          return json(handleWorkerStatus(data, process.pid));
        }
        if (pathname === "/api/sources") {
          return json(handleSources(data));
        }
        if (pathname === "/api/queue") {
          return json(handleQueuedWork(data));
        }
        if (pathname === "/api/overview") {
          return json(handleOverview(data));
        }
        if (pathname === "/api/workspace") {
          return json(handleWorkspace(data));
        }
        const taskRead = await readLeafRoute(data, pathname, url.searchParams, (seconds) =>
          bunServer.timeout(request, seconds),
        );
        if (taskRead) return json(taskRead);
        if (pathname === "/api/agent-prs") {
          return json(handleAgentPrs(data, url.searchParams));
        }
        const moduleRead = await routeModuleGet(request, pathname, url.searchParams, auth);
        if (moduleRead) {
          return moduleRead;
        }
        if (pathname === "/api/logs") {
          return json(handleLogs(data, url.searchParams));
        }
        return json({ status: 404, body: { error: "not found" } });
      }

      if (!uiDir) {
        return new Response(MISSING_UI_PAGE, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }
      // Static asset, falling back to index.html for SPA routes.
      return (
        serveStatic(uiDir, pathname) ??
        serveStatic(uiDir, "/") ??
        new Response("not found", { status: 404 })
      );
    },
  });

  console.log(`📊 Dashboard running at http://${host}:${port}`);
  console.log(`   Database: ${data.dbPath}${data.dbMissing ? " (not created yet)" : ""}`);
  if (data.queueDbPath !== data.dbPath) {
    console.log(
      `   Queue database: ${data.queueDbPath}${existsSync(data.queueDbPath) ? "" : " (not created yet)"}`,
    );
  }
  if (!uiDir) {
    console.log("   UI assets not found — JSON API only (see /api/runs, /api/stats).");
  }
  const pageChatLevel = (): DashboardPageChatLevel =>
    options.accessSettings?.().pageChatLevel ?? "admin";
  logAllowedOrigins(explicitOrigins, "Allowed origins", pageChatLevel());
  if (tailscaleAutodetect) {
    tailscale = new TailscaleOriginDetector({
      boundPort: server.port ?? port,
      probe: options.tailscaleProbe,
      onChange: (origins) => {
        if (origins.length > 0)
          logAllowedOrigins(origins, "Tailscale Serve origins (auto-detected)", pageChatLevel());
        else console.log("   Tailscale Serve no longer proxies to this dashboard.");
      },
    });
    // Fire-and-forget: detection never delays or fails startup.
    void tailscale.refresh();
  }

  // Assistant turns are harness processes: kill them (saving partial
  // replies) whenever the dashboard stops, standalone or inside the worker.
  const stopServer = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    assistant.shutdown();
    return stopServer(closeActiveConnections);
  };

  return server;
}
