/**
 * Types for user-submitted bug reports.
 *
 * The payload is deliberately narrow: environment metadata, an optional run
 * summary, and bounded logs. Task descriptions, prompts, diffs, environment
 * values, and credentials are never represented here.
 */

/** Where a report came from. */
export type ReportSource = "cli";

export interface ReportRuntimeInfo {
  bun?: string;
  node?: string;
  os: string;
  arch: string;
  ci: boolean;
}

export interface ReportHarnessInfo {
  name: string;
  version?: string;
}

export interface ReportEnvironment {
  cliVersion: string;
  installKind: string;
  runtime: ReportRuntimeInfo;
  harness?: ReportHarnessInfo;
  tracker?: string;
  sandbox?: string;
  signedIn: boolean;
  telemetry: boolean;
}

export interface ReportRunStage {
  stage: string;
  status: string;
  summary?: string;
}

export interface ReportRunSummary {
  id?: number;
  taskKey?: string;
  status: string;
  origin?: string;
  failedStep?: string;
  haltKind?: "incomplete" | "stop" | "noop";
  reason?: string;
  startedAt?: string;
  durationMs?: number;
  stages: ReportRunStage[];
}

export interface ReportLogAttachment {
  source: string;
  lines: number;
  text: string;
  truncated?: boolean;
}

export interface ReportEvidence {
  key: string;
  title?: string;
  mediaType?: string;
  text: string;
}

export interface ReportContext {
  command?: string;
  pipelineScope?: string;
  pipelineSteps?: string[];
  run?: ReportRunSummary;
  logs?: ReportLogAttachment[];
  evidence?: ReportEvidence[];
}

/** Status of one readiness check, as `devintern worker doctor` reports it. */
export type ReportReadinessStatus = "ok" | "warn" | "action" | "fail";

/** One redacted `devintern worker doctor` check. */
export interface ReportReadinessCheck {
  id: string;
  status: ReportReadinessStatus;
  detail?: string;
}

/** The `devintern sandbox` verdict for the configured primary harness. */
export interface ReportSandboxVerdict {
  /** Effective `AGENT_SANDBOX` value ("none" when unset). */
  configured: string;
  /** Primary harness of `AGENT_HARNESS`. */
  harness: string;
  /** What the next run does for that harness. */
  nextRun: {
    /** Shared picker decision: none, unsandboxed, provider, inherited, or error. */
    kind: string;
    provider?: string;
    /** Error reason when `kind` is "error" (removed, unknown, unavailable, incompatible). */
    reason?: string;
    message?: string;
  };
  /** True when the configured sandbox guarantees a failed next run. */
  nextRunFails: boolean;
  /** Native sandbox availability for this harness on this host. */
  native?: { available: boolean; reason?: string };
}

/**
 * Worker readiness at report time: the doctor's offline checks plus the
 * sandbox verdict, or the reason they could not be computed.
 */
export type ReportReadiness =
  | { checks: ReportReadinessCheck[]; sandbox?: ReportSandboxVerdict }
  | { error: string };

/** Unredacted readiness from a caller-supplied source; the reporter redacts it. */
export interface ReportReadinessInput {
  checks: Array<{ id: string; status: string; detail?: string }>;
  sandbox?: ReportSandboxVerdict;
  /**
   * Workspace identifiers (repository remotes and slugs, repo and team names)
   * masked wherever they stand alone, unless the user shares identifiers.
   */
  identifiers?: Array<{ text: string; replacement: string }>;
}

/**
 * Computes readiness for the current worker workspace. Resolves null when
 * there is no workspace to check (the payload then has no `readiness`).
 *
 * `signal` aborts when the report stops waiting (the readiness budget ran
 * out); a source should stop starting new work once it fires, so a
 * long-lived caller such as the dashboard does not keep probing.
 */
export type ReportReadinessSource = (signal: AbortSignal) => Promise<ReportReadinessInput | null>;

export interface BugReportPayload {
  schema: 1;
  reportId: string;
  createdAt: string;
  source: ReportSource;
  title: string;
  description: string;
  /** Optional; marks a report to be handled privately as a security issue. */
  security?: boolean;
  contact?: { email?: string; signedIn: boolean };
  environment: ReportEnvironment;
  context?: ReportContext;
  /** Optional; added after schema 1 shipped, so older payloads omit it. */
  readiness?: ReportReadiness;
  fingerprint: string;
  userAgent: string;
}

/** What a caller supplies; preparation adds identity, diagnostics, and caps. */
export interface BugReportDraft {
  title: string;
  description: string;
  source?: ReportSource;
  /** Mark as a security issue. */
  security?: boolean;
  /** Attach the most recent non-successful run. */
  last?: boolean;
  /** Attach a specific local run id. */
  runId?: number;
  /** Attach a local run at all. Default true; false skips run selection (environment and logs only). */
  attachRun?: boolean;
  /** Attach the latest local run for this task key. */
  taskKey?: string;
  /** Extra log files (tailed and redacted). */
  logPaths?: string[];
  /** Collect environment/run context. Default true. */
  diagnostics?: boolean;
  /** Include log text. Default true for manual reports. */
  logs?: boolean;
  /** Include the task key and repository slug. Default false. */
  shareIdentifiers?: boolean;
  /** Contact address for anonymous reports. */
  contactEmail?: string;
  /** Caller-supplied structured evidence, capped at 16 KB per item. */
  evidence?: ReportEvidence[];
  /** Caller-supplied command description, reviewed before submission. */
  command?: string;
}

export interface PreparedReport {
  payload: BugReportPayload;
  /** Serialized payload size in bytes. */
  bytes: number;
}

export interface SubmittedReport {
  id: string;
  url?: string;
  receipt?: string;
}

export interface BugReporterOptions {
  /** Submission endpoint; defaults to `DEVINTERN_REPORT_URL` or devintern.com. */
  endpoint?: string;
  /** Supabase access token for signed-in reports. */
  accessToken?: string;
  /** Whether the caller is signed in (controls the contact block). */
  signedIn?: boolean;
  /** CLI version shown to maintainers. */
  cliVersion?: string;
  /** Install kind ("bun-global", "npm-global", "local", ...). */
  installKind?: string;
  /** Working directory used for redaction and run lookup. */
  cwd?: string;
  /** Config directory used for run lookup and logs. */
  configDir?: string;
  /** Address for anonymous reports (required server-side). */
  contactEmail?: string;
  /** Injectable fetch for tests and self-hosted transports. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Submission timeout. Default 10 seconds. */
  timeoutMs?: number;
  /** Run database for run lookup; defaults to `WEBHOOK_QUEUE_DB` or the nearest `queue.db`. */
  runDbPath?: string;
  /** Directories holding worker capture files; defaults to the workspace home. */
  workerLogDirs?: string[];
  /** Worker readiness source; omitted → no `readiness` section. Skipped with `diagnostics: false`. */
  readiness?: ReportReadinessSource;
  /** Budget for {@link readiness}. Default 5 seconds; past it the payload records an error. */
  readinessTimeoutMs?: number;
}

export interface BugReporter {
  prepare(draft: BugReportDraft): Promise<PreparedReport>;
  submit(draft: BugReportDraft): Promise<SubmittedReport>;
  submitPrepared(prepared: PreparedReport): Promise<SubmittedReport>;
}

export interface RunDiagnostics {
  run: ReportRunSummary | null;
  logs: ReportLogAttachment[];
}
