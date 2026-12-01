/**
 * Readiness section of a bug report: the worker doctor's offline checks and
 * the sandbox verdict, bounded in time and redacted like every other field.
 *
 * The source is injected (see `readiness-source.ts` for the CLI's) so this
 * module, and `@getdevintern/code/report`, never load workspace code.
 */

import { escapeRegExp, redactReportText } from "./redact";
import type { ReportRedactionOptions } from "./redact";
import type {
  ReportReadiness,
  ReportReadinessCheck,
  ReportReadinessInput,
  ReportReadinessSource,
  ReportReadinessStatus,
  ReportSandboxVerdict,
} from "./types";

/** Default budget for computing readiness. */
export const DEFAULT_READINESS_TIMEOUT_MS = 5_000;
const MAX_CHECKS = 40;
const MAX_ID_CHARS = 60;
const MAX_DETAIL_CHARS = 500;
const STATUSES: readonly ReportReadinessStatus[] = ["ok", "warn", "action", "fail"];

function isStatus(value: string): value is ReportReadinessStatus {
  return (STATUSES as readonly string[]).includes(value);
}

/** Redacts free text (`redact`) and code-defined names (`redactName`). */
interface Redactors {
  redact: (text: string, maxChars?: number) => string;
  redactName: (text: string) => string;
}

function redactSandbox(
  sandbox: ReportSandboxVerdict,
  { redact, redactName }: Redactors,
): ReportSandboxVerdict {
  const { nextRun, native } = sandbox;
  return {
    configured: redactName(sandbox.configured),
    harness: redactName(sandbox.harness),
    nextRun: {
      kind: redactName(nextRun.kind),
      ...(nextRun.provider ? { provider: redactName(nextRun.provider) } : {}),
      ...(nextRun.reason ? { reason: redactName(nextRun.reason) } : {}),
      ...(nextRun.message ? { message: redact(nextRun.message) } : {}),
    },
    nextRunFails: sandbox.nextRunFails === true,
    ...(native
      ? {
          native: {
            available: native.available === true,
            ...(native.reason ? { reason: redact(native.reason) } : {}),
          },
        }
      : {}),
  };
}

/**
 * Replaces workspace identifiers in one pass. Each must stand on its own
 * (no letter or digit on either side), so a repo named `api` leaves "rapid"
 * alone while `api-github` or `"api"` is still masked. Alternatives are tried
 * longest first, so a remote or slug wins over a name it contains; a single
 * pass never re-masks a placeholder (a repo named `repo` stays `<repo>`).
 */
function identifierMasker(
  entries: NonNullable<ReportReadinessInput["identifiers"]>,
): (text: string) => string {
  const replacements = new Map<string, string>();
  for (const entry of [...entries].sort((a, b) => b.text.length - a.text.length)) {
    if (entry.text.trim() && !replacements.has(entry.text)) {
      replacements.set(entry.text, entry.replacement);
    }
  }
  if (replacements.size === 0) return (text) => text;
  const alternatives = [...replacements.keys()].map(escapeRegExp).join("|");
  const pattern = new RegExp(`(?<![A-Za-z0-9])(?:${alternatives})(?![A-Za-z0-9])`, "g");
  return (text) => text.replace(pattern, (match) => replacements.get(match) ?? match);
}

/**
 * Run a readiness source within a time budget and redact its result.
 *
 * Never throws: a failing or slow source yields `{ error }` so the report is
 * still sent. Resolves undefined when the source has nothing to check.
 *
 * @param source - Readiness source (doctor checks + sandbox verdict).
 * @param redaction - The report's shared redaction options.
 * @param timeoutMs - Budget before giving up.
 */
export async function buildReportReadiness(
  source: ReportReadinessSource,
  redaction: ReportRedactionOptions,
  timeoutMs: number = DEFAULT_READINESS_TIMEOUT_MS,
): Promise<ReportReadiness | undefined> {
  let maskIdentifiers = (text: string): string => text;
  const redact = (text: string, maxChars = MAX_DETAIL_CHARS): string =>
    redactReportText(maskIdentifiers(text), { ...redaction, maxChars });
  // Check ids and sandbox/harness/provider names come from code, not the
  // workspace: masking a repo or team that shares one (`worker`, `claude`)
  // would erase the report's diagnostic structure, so skip identifier masking.
  const redactName = (text: string): string =>
    redactReportText(text, { ...redaction, maxChars: MAX_ID_CHARS });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Aborted when the budget runs out, so the source stops its remaining
  // probes instead of running on unobserved in a long-lived process.
  const controller = new AbortController();
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
      // A hung probe must not keep the CLI alive after the report is sent.
      timer.unref?.();
    });
    const input = await Promise.race([source(controller.signal), timeout]);
    if (!input) return undefined;
    if (!redaction.shareIdentifiers) {
      maskIdentifiers = identifierMasker(input.identifiers ?? []);
    }
    const checks: ReportReadinessCheck[] = input.checks.slice(0, MAX_CHECKS).map((check) => ({
      id: redactName(check.id),
      status: isStatus(check.status) ? check.status : "warn",
      ...(check.detail ? { detail: redact(check.detail) } : {}),
    }));
    return {
      checks,
      ...(input.sandbox ? { sandbox: redactSandbox(input.sandbox, { redact, redactName }) } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: redact(message || "readiness check failed") };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
