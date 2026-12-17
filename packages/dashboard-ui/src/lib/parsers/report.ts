/** Parsers for the bug-report preview and submit responses. */

import {
  bool,
  count,
  flag,
  isRecord,
  list,
  must,
  num,
  object,
  response,
  section,
  str,
  text,
} from "@/lib/parse";
import type { Parser } from "@/lib/parse";
import type { ReportPayload, ReportPreview, ReportSubmitResult } from "@/lib/report-api";

type Attachments = ReportPreview["attachments"];
type Environment = Attachments["environment"];
type Run = NonNullable<Attachments["run"]>;
type Log = Attachments["logs"][number];
type Readiness = NonNullable<Attachments["readiness"]>;

const strings = list(str);

const run = object<Run>({
  id: num,
  status: text,
  failedStep: str,
  durationMs: num,
  stageCount: count,
  hasReason: flag,
});

const attachments = section<Attachments>({
  environment: section<Environment>({
    cliVersion: text,
    installKind: text,
    os: text,
    arch: text,
    ci: flag,
    harness: str,
    tracker: str,
    sandbox: str,
    signedIn: flag,
  }),
  run: (value) => run(value) ?? null,
  logs: list(object<Log>({ source: must(str), lines: count, bytes: count, truncated: flag })),
  readiness: object<Readiness>({
    checks: count,
    failing: strings,
    warnings: count,
    sandbox: str,
    sandboxFails: bool,
    error: str,
  }),
  evidenceCount: count,
  identifiersShared: flag,
});

/**
 * A preview is unusable without the id that Send submits or the payload the
 * user reviews before sending. The payload gets no fallbacks: the dialog shows
 * it as "exactly what is sent", so it must not contain invented fields.
 */
export const parseReportPreview: Parser<ReportPreview> = response(
  object<ReportPreview>({
    previewId: must(str),
    expiresAt: count,
    runId: (value) => num(value) ?? null,
    signedIn: flag,
    contactRequired: flag,
    destination: text,
    title: text,
    description: text,
    bytes: count,
    attachments,
    omitted: strings,
    payload: must(
      object<ReportPayload>({ reportId: must(str), title: must(str), description: must(str) }),
    ),
  }),
);

type Variant<S extends ReportSubmitResult["status"]> = Extract<ReportSubmitResult, { status: S }>;

// A known status is the outcome itself (the report left the machine, or was
// saved), so a bad field falls back instead of turning it into a send failure.
const sent = object<Variant<"sent">>({
  status: () => "sent",
  reportId: text,
  shortId: text,
  url: str,
  receipt: str,
});
const saved = object<Variant<"saved">>({
  status: () => "saved",
  error: text,
  authExpired: flag,
  savedPath: text,
  retryCommand: text,
});

/** The outcome in a submit response, or undefined when it carries no known status. */
export function parseReportSubmitResult(value: unknown): ReportSubmitResult | undefined {
  switch (isRecord(value) ? value.status : undefined) {
    case "sent":
      return sent(value);
    case "saved":
      return saved(value);
    default:
      return undefined;
  }
}
