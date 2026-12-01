/**
 * Bug-report endpoints of the dashboard API: preview a redacted report, then
 * send exactly the previewed payload.
 */

/** What the user typed in the "Report a problem" form. */
export interface ReportDraft {
  title: string;
  description: string;
  shareIdentifiers: boolean;
}

/** Redacted bug-report payload exactly as it will be sent (opaque to the UI). */
export interface ReportPayload {
  reportId: string;
  title: string;
  description: string;
  [key: string]: unknown;
}

/**
 * `POST /api/runs/:id/report/preview` (or `POST /api/reports/preview` for a
 * report with no run) response: what will be sent.
 */
export interface ReportPreview {
  previewId: string;
  expiresAt: number;
  /** The attached run, or null for a general report. */
  runId: number | null;
  signedIn: boolean;
  /** Anonymous reports need a contact email to submit. */
  contactRequired: boolean;
  destination: string;
  title: string;
  description: string;
  bytes: number;
  attachments: {
    environment: {
      cliVersion: string;
      installKind: string;
      os: string;
      arch: string;
      ci: boolean;
      harness?: string;
      tracker?: string;
      sandbox?: string;
      signedIn: boolean;
    };
    run: {
      id?: number;
      status: string;
      failedStep?: string;
      durationMs?: number;
      stageCount: number;
      hasReason: boolean;
    } | null;
    logs: { source: string; lines: number; bytes: number; truncated: boolean }[];
    /** Worker readiness (offline doctor checks + sandbox verdict), when attached. */
    readiness?: {
      checks: number;
      /** Ids of failing or action-needed checks. */
      failing: string[];
      warnings: number;
      sandbox?: string;
      sandboxFails?: boolean;
      /** Why readiness could not be attached (for example a timeout). */
      error?: string;
    };
    evidenceCount: number;
    identifiersShared: boolean;
  };
  omitted: string[];
  payload: ReportPayload;
}

/** `POST /api/reports` outcome. */
export type ReportSubmitResult =
  | { status: "sent"; reportId: string; shortId: string; url?: string; receipt?: string }
  | {
      status: "saved";
      error: string;
      authExpired: boolean;
      savedPath: string;
      retryCommand: string;
    };

/** Read an error message from a JSON error body. */
function errorMessage(body: unknown, fallback: string): string {
  if (body !== null && typeof body === "object" && "error" in body) {
    const { error } = body as { error: unknown };
    if (typeof error === "string" && error.trim()) return error;
  }
  return fallback;
}

/**
 * Build the redacted report without sending it, for a run or (with a null
 * run id) for the worker as a whole. Throws with the server's message on
 * failure.
 */
export async function previewReport(
  runId: number | null,
  draft: ReportDraft,
): Promise<ReportPreview> {
  const url = runId === null ? "/api/reports/preview" : `/api/runs/${runId}/report/preview`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(errorMessage(body, `Preview failed (HTTP ${response.status})`));
  }
  return body as ReportPreview;
}

/**
 * Send a previewed report. A failed delivery that was saved locally resolves
 * with `status: "saved"`; validation errors (missing email, expired preview)
 * throw with the server's message.
 */
export async function submitReport(previewId: string, email?: string): Promise<ReportSubmitResult> {
  const response = await fetch("/api/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(email ? { previewId, email } : { previewId }),
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (body !== null && typeof body === "object" && "status" in body) {
    const { status } = body as { status: unknown };
    if (status === "sent" || status === "saved") return body as ReportSubmitResult;
  }
  throw new Error(errorMessage(body, `Send failed (HTTP ${response.status})`));
}
