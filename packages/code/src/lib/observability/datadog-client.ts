/**
 * Minimal, read-only Datadog Error Tracking client for the error-watching
 * acquirer: searches one service's open issues and reads the stack trace of an
 * issue that is about to be fixed.
 *
 * API reference: https://docs.datadoghq.com/api/latest/error-tracking/
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import type {
  ErrorMonitorIssue,
  ErrorMonitorProvider,
  IssueValidity,
} from "../acquirers/error-monitor";
import { errorMonitorTaskMarkdown } from "../acquirers/error-monitor-task";
import { SourceFetchError } from "../acquirers/source-fetch";
import { parseRetryAfterMs, SourceRequester } from "../acquirers/source-request";
import type { SourceRequestTuning } from "../acquirers/source-request";
import { singleLineText } from "../prompts/untrusted-content";
import { buildDatadogQuery, DEFAULT_DATADOG_SITE } from "./datadog-query";
import type { DatadogSite } from "./datadog-query";

/** Counts cover only the searched window, so this is what `min_occurrences` counts over. */
export const DATADOG_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const MAX_MESSAGE_LENGTH = 1_000;
const MAX_TITLE_LENGTH = 200;
const MAX_FACT_LENGTH = 300;
const MAX_STACK_FRAMES = 15;

/** An issue whose stack trace has no usable frame is not looked up again for this long. */
const UNLOCATED_RECHECK_MS = DAY_MS;
/** The same after a failed lookup, which says nothing about the issue. */
const FAILED_LOOKUP_RECHECK_MS = 60 * 60 * 1000;

// Datadog leaves unknown fields out or empty, so a missing one is never an error.
const text = z.string().catch("");
/** Epoch ms that `Date` can represent; null otherwise. */
const epochMs = z.number().int().min(0).max(8.64e15).nullable().catch(null);

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  included: z.array(z.unknown()).nullish(),
});

const resultSchema = z.object({
  attributes: z.object({ total_count: z.number() }),
  relationships: z.object({ issue: z.object({ data: z.object({ id: z.string().min(1) }) }) }),
});

const issueSchema = z.object({
  type: z.literal("issue"),
  id: z.string().min(1),
  attributes: z.object({
    error_type: text,
    error_message: text,
    file_path: text,
    function_name: text,
    service: text,
    platform: text,
    languages: z.array(z.string()).catch([]),
    first_seen: epochMs,
    last_seen: epochMs,
    first_seen_version: text,
    last_seen_version: text,
    regression: z.object({ regressed_at: text }).nullable().catch(null),
  }),
});

const detailsSchema = z.object({ included: z.array(z.unknown()).nullish() });

/** Only the frames are read: a sample's raw `event` can hold customer data. */
const sampleSchema = z.object({
  type: z.literal("error_tracking_issue_sample"),
  attributes: z.object({
    error_stack: z.object({
      frames: z.array(
        z.object({
          text,
          git_file_location: z
            .object({
              filepath: text,
              first_line: z.number().int().positive().nullable().catch(null),
            })
            .nullable()
            .catch(null),
        }),
      ),
    }),
  }),
});

export interface DatadogIssue extends ErrorMonitorIssue {
  errorType: string;
  errorMessage: string;
  /** Empty when Datadog has no readable stack trace, like {@link functionName}. */
  filePath: string;
  functionName: string;
  service: string;
  platform: string;
  languages: string[];
  firstSeen: number | null;
  lastSeen: number | null;
  firstSeenVersion: string;
  lastSeenVersion: string;
  /** Epoch ms of the latest regression; null when it never regressed. */
  regressedAt: number | null;
}

export interface DatadogClientOptions extends SourceRequestTuning {
  accessToken: string;
  service: string;
  site?: DatadogSite;
  /** Extra search terms, ANDed with the service. */
  query?: string;
  /** Clock override for a deterministic search window (tests). */
  now?: () => number;
}

/**
 * Short id for titles, branches, and logs. Datadog ids are time-based UUIDs
 * whose first two groups are the low 48 bits of a 100 ns clock; the later
 * groups are nearly the same for every issue.
 */
function displayIdOf(id: string): string {
  const uuid = /^([0-9a-f]{8}-[0-9a-f]{4})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(id);
  const short = uuid?.[1] ?? createHash("sha256").update(id).digest("hex").slice(0, 12);
  return `datadog-${short.toLowerCase()}`;
}

function bounded(value: string, maxLength: number): string {
  const line = singleLineText(value);
  const chars = Array.from(line);
  return chars.length <= maxLength ? line : `${chars.slice(0, maxLength - 1).join("")}…`;
}

function parseIssue(raw: unknown, occurrenceCount: number): DatadogIssue | null {
  const parsed = issueSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { id, attributes } = parsed.data;
  const regressedAt = Date.parse(attributes.regression?.regressed_at ?? "");
  const errorType = attributes.error_type.trim();
  const errorMessage = attributes.error_message.trim();
  return {
    externalId: id,
    displayId: displayIdOf(id),
    title: bounded([errorType, errorMessage].filter(Boolean).join(": "), MAX_TITLE_LENGTH),
    occurrenceCount,
    projectSlug: attributes.service || undefined,
    errorType,
    errorMessage,
    filePath: attributes.file_path.trim(),
    functionName: attributes.function_name.trim(),
    service: attributes.service,
    platform: attributes.platform,
    languages: attributes.languages,
    firstSeen: attributes.first_seen,
    lastSeen: attributes.last_seen,
    firstSeenVersion: attributes.first_seen_version,
    lastSeenVersion: attributes.last_seen_version,
    regressedAt: Number.isFinite(regressedAt) ? regressedAt : null,
  };
}

/** Join search results with their `included` issues. */
function parseSearchResponse(body: unknown): DatadogIssue[] {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw new SourceFetchError("unreadable", "Datadog returned an unexpected search response");
  }
  const included = new Map<string, unknown>();
  for (const entry of envelope.data.included ?? []) {
    const issue = issueSchema.safeParse(entry);
    if (issue.success) included.set(issue.data.id, entry);
  }
  const issues = envelope.data.data.flatMap((entry) => {
    const result = resultSchema.safeParse(entry);
    if (!result.success) return [];
    const { attributes, relationships } = result.data;
    const issue = parseIssue(included.get(relationships.issue.data.id), attributes.total_count);
    return issue ? [issue] : [];
  });
  // Results that all fail to parse mean a changed API, not a quiet service.
  if (envelope.data.data.length > 0 && issues.length === 0) {
    throw new SourceFetchError(
      "unreadable",
      "Datadog returned search results without readable issue details",
    );
  }
  return issues;
}

/** One line per stack frame of the first sample that has any, top of the stack first. */
function parseStackFrames(body: unknown): string[] {
  const details = detailsSchema.safeParse(body);
  if (!details.success) {
    throw new SourceFetchError("unreadable", "Datadog returned an unexpected issue response");
  }
  for (const entry of details.data.included ?? []) {
    const sample = sampleSchema.safeParse(entry);
    if (!sample.success) continue;
    const frames = sample.data.attributes.error_stack.frames.flatMap((frame) => {
      const file = frame.git_file_location?.filepath ?? "";
      const line = frame.git_file_location?.first_line;
      const location = file && line ? `${file}:${line}` : file;
      const suffix = location && !frame.text.includes(location) ? `(${location})` : "";
      const rendered = bounded(`${frame.text} ${suffix}`, MAX_FACT_LENGTH);
      return rendered ? [rendered] : [];
    });
    if (frames.length > 0) return frames;
  }
  return [];
}

/** Datadog documents `X-RateLimit-Reset` as the seconds left in the current period. */
function datadogRetryAfterMs(response: Response): number | undefined {
  const retryAfter = parseRetryAfterMs(response);
  if (retryAfter !== undefined || response.status !== 429) return retryAfter;
  const reset = response.headers.get("x-ratelimit-reset")?.trim();
  return reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : undefined;
}

export class DatadogClient implements ErrorMonitorProvider<DatadogIssue> {
  readonly providerName = "datadog";
  private readonly requester: SourceRequester;
  private readonly baseUrl: string;
  private readonly searchQuery: string;
  private readonly now: () => number;
  /** Issues without a known location, by id, and when to look at their stack trace again. */
  private readonly unlocated = new Map<string, number>();

  constructor(options: DatadogClientOptions) {
    this.baseUrl = `https://api.${options.site ?? DEFAULT_DATADOG_SITE}/api/v2/error-tracking/issues`;
    this.searchQuery = buildDatadogQuery(options.service, options.query);
    this.now = options.now ?? Date.now;
    this.requester = new SourceRequester({
      ...options,
      vendor: "Datadog",
      authToken: async () => options.accessToken,
      describeAuthFailure: (status) =>
        status === 401
          ? "Datadog rejected the access token (HTTP 401)"
          : "The Datadog access token has no error_tracking_read permission (HTTP 403)",
      retryAfterMs: datadogRetryAfterMs,
    });
  }

  /** Open issues of the service seen in the last {@link DATADOG_WINDOW_DAYS} days, most frequent first. */
  async fetchIssues(): Promise<DatadogIssue[]> {
    const to = this.now();
    for (const [id, recheckAt] of this.unlocated) if (recheckAt <= to) this.unlocated.delete(id);
    const body = await this.requester.requestJson(`${this.baseUrl}/search?include=issue`, {
      method: "POST",
      body: JSON.stringify({
        data: {
          type: "search_request",
          attributes: {
            query: this.searchQuery,
            from: to - DATADOG_WINDOW_DAYS * DAY_MS,
            to,
            persona: "ALL",
            states: ["OPEN"],
          },
        },
      }),
    });
    return parseSearchResponse(body);
  }

  /**
   * An issue without a file or function passes here, because only its stack
   * trace, read by {@link buildTaskMarkdown}, can tell whether it has a location.
   */
  validateIssue(issue: DatadogIssue): IssueValidity {
    if (!issue.errorType && !issue.errorMessage) {
      return { valid: false, reason: "no error type or message" };
    }
    if (this.unlocated.has(issue.externalId)) {
      return { valid: false, reason: "no file, function, or stack frame to locate the error" };
    }
    return { valid: true };
  }

  async regressedAt(issue: DatadogIssue): Promise<number | null> {
    return issue.regressedAt;
  }

  /**
   * Render the task, or null when nothing locates the error in the code.
   *
   * @throws {SourceFetchError} `rate-limited`, so the acquirer waits instead of
   *   running the issue without its stack trace
   */
  async buildTaskMarkdown(issue: DatadogIssue, regressedAt?: number): Promise<string | null> {
    let frames: string[] = [];
    let recheckMs = UNLOCATED_RECHECK_MS;
    try {
      const id = encodeURIComponent(issue.externalId);
      frames = parseStackFrames(
        await this.requester.requestJson(`${this.baseUrl}/${id}?include=samples`),
      );
    } catch (error) {
      if (error instanceof SourceFetchError && error.status === "rate-limited") throw error;
      recheckMs = FAILED_LOOKUP_RECHECK_MS;
      console.warn(
        `⚠️  could not read the stack trace of ${issue.displayId}: ${(error as Error).message}`,
      );
    }
    if (!issue.filePath && !issue.functionName && frames.length === 0) {
      this.unlocated.set(issue.externalId, this.now() + recheckMs);
      return null;
    }
    return errorMonitorTaskMarkdown({
      displayId: issue.displayId,
      title: issue.title,
      source: "datadog issue",
      facts: issueFacts(issue, frames),
      regressedAt,
      referenceNote: [
        "In commit messages and your summary, do not put a closing keyword (fix, fixes,",
        "close, resolve, and similar) in front of the Datadog issue ID: the issue stays",
        "open until the fix ships.",
      ],
    });
  }
}

function issueFacts(issue: DatadogIssue, frames: string[]): string[] {
  const seen = (at: number | null, version: string) =>
    at === null ? "" : `${new Date(at).toISOString()}${version ? ` (version ${version})` : ""}`;
  const facts: Array<[label: string, value: string, maxLength?: number]> = [
    ["Exception type", issue.errorType],
    ["Exception message", issue.errorMessage, MAX_MESSAGE_LENGTH],
    ["Datadog issue ID", issue.externalId],
    ["Service", issue.service],
    [`Events in the last ${DATADOG_WINDOW_DAYS} days`, String(issue.occurrenceCount)],
    ["First seen", seen(issue.firstSeen, issue.firstSeenVersion)],
    ["Last seen", seen(issue.lastSeen, issue.lastSeenVersion)],
    ["Platform", issue.platform],
    ["Languages", issue.languages.join(", ")],
    ["File", issue.filePath],
    ["Function", issue.functionName],
  ];
  const lines = facts
    .filter(([, value]) => value)
    .map(([label, value, max]) => `- **${label}**: ${bounded(value, max ?? MAX_FACT_LENGTH)}`);
  if (frames.length === 0) return lines;
  const omitted = frames.length - MAX_STACK_FRAMES;
  return [
    ...lines,
    "- **Stack trace** (top of the stack first):",
    ...frames.slice(0, MAX_STACK_FRAMES).map((frame) => `  - ${frame}`),
    ...(omitted > 0 ? [`  - … ${omitted} more`] : []),
  ];
}
