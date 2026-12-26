/**
 * Minimal Sentry API client for the error-watching acquirer.
 *
 * Reads unresolved issues from either the project-scoped endpoint (when a
 * project slug is configured) or the organization-wide endpoint. Works with
 * sentry.io and self-hosted Sentry (SENTRY_BASE_URL).
 */

import type {
  ErrorMonitorIssue,
  ErrorMonitorProvider,
  IssueValidity,
} from "../acquirers/error-monitor";
import { errorMonitorTaskMarkdown } from "../acquirers/error-monitor-task";
import { isTimeoutError, SourceRequester } from "../acquirers/source-request";
import type { SourceRequestTuning } from "../acquirers/source-request";

export const DEFAULT_SENTRY_BASE_URL = "https://sentry.io";
export const SENTRY_ACTION_SUCCEEDED_COMMENT =
  "🤖 DevIntern completed an automated remediation run for this issue. " +
  "If it produced a fix, the issue stays open in Sentry until the fix ships.";
/** Success comment for a run that opened or updated a pull request. */
export function sentryActionPrComment(prUrl: string): string {
  return `🤖 DevIntern opened a fix: ${prUrl}. The issue stays open in Sentry until the fix ships.`;
}
export const SENTRY_ACTION_FAILED_COMMENT =
  "🤖 DevIntern attempted automated remediation, but the run did not complete successfully. " +
  "The issue remains unresolved.";

/**
 * Split a Sentry search query on whitespace while keeping quoted phrases
 * intact, so terms like `message:"foo is:unresolved bar"` stay one term.
 * Quoted substrings are preserved verbatim, including internal whitespace.
 */
function splitQueryTerms(query: string): string[] {
  const terms: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const char of query) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      current += char;
      continue;
    }
    if (!inQuotes && /\s/.test(char)) {
      if (current) {
        terms.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) terms.push(current);
  return terms;
}

/** Compose Sentry search terms so `is:unresolved` appears exactly once. */
function composeUnresolvedQuery(extra?: string): string {
  const composed: string[] = [];
  let sawUnresolved = false;
  for (const term of splitQueryTerms(extra ?? "")) {
    // Only an unquoted standalone term is the resolved/unresolved filter; the
    // same text inside a quoted phrase is part of a message search.
    if (!term.includes('"') && /^is:unresolved$/i.test(term)) {
      if (sawUnresolved) continue;
      sawUnresolved = true;
      composed.push("is:unresolved");
    } else {
      composed.push(term);
    }
  }
  if (!sawUnresolved) composed.unshift("is:unresolved");
  return composed.join(" ");
}

/** Subset of the Sentry issue (group) payload the acquirer needs. */
export interface SentryIssue extends ErrorMonitorIssue {
  id: string;
  shortId: string;
  title: string;
  culprit: string | null;
  level: string | null;
  status: string;
  /** Sentry's substatus, such as `regressed`; null when the server sends none. */
  substatus?: string | null;
  /** Total event count as reported by Sentry (string in the API). */
  count: string;
  firstSeen: string;
  lastSeen: string;
  permalink: string;
  metadata?: {
    type?: string;
    value?: string;
    filename?: string;
    function?: string;
  };
}

export interface SentryClientOptions extends SourceRequestTuning {
  /** An auth token, or a provider asked before every request (integration tokens expire). */
  authToken: string | (() => Promise<string>);
  organization: string;
  /** Project slug; when set, queries are scoped to this project. */
  project?: string;
  baseUrl?: string;
  query?: string;
}

export class SentryClient implements ErrorMonitorProvider<SentryIssue> {
  readonly providerName = "sentry";
  private readonly authToken: () => Promise<string>;
  readonly organization: string;
  readonly project?: string;
  private readonly baseUrl: string;
  private readonly query?: string;
  private readonly requester: SourceRequester;
  /**
   * Regression time per issue id, valid while `lastSeen` is unchanged: a
   * regression is caused by a new event, so a quiet issue needs no new read.
   */
  private readonly regressions = new Map<string, { lastSeen: string; at: number }>();

  constructor(options: SentryClientOptions) {
    const { authToken } = options;
    this.authToken = typeof authToken === "string" ? async () => authToken : authToken;
    this.organization = options.organization;
    this.project = options.project;
    this.baseUrl = (options.baseUrl || DEFAULT_SENTRY_BASE_URL).replace(/\/+$/, "");
    this.query = options.query;
    this.requester = new SourceRequester({
      ...options,
      vendor: "Sentry",
      authToken: this.authToken,
      describeAuthFailure: (status) => `Sentry rejected the auth token (HTTP ${status})`,
    });
  }

  /**
   * Fetch unresolved issues, newest activity first.
   *
   * @param query - Extra Sentry search query terms (ANDed with `is:unresolved`)
   * @returns Parsed issue list
   */
  async fetchUnresolvedIssues(query = this.query): Promise<SentryIssue[]> {
    const params = new URLSearchParams({
      query: composeUnresolvedQuery(query),
      sort: "date",
      statsPeriod: "14d",
      per_page: "100",
    });
    const path = this.project
      ? `/api/0/projects/${encodeURIComponent(this.organization)}/${encodeURIComponent(this.project)}/issues/`
      : `/api/0/organizations/${encodeURIComponent(this.organization)}/issues/`;
    const url = `${this.baseUrl}${path}?${params.toString()}`;

    const body = (await this.requester.requestJson(url)) as Array<Record<string, unknown>>;
    return body.map((raw) => {
      const id = String(raw.id);
      const shortId = String(raw.shortId ?? raw.id);
      const count = String(raw.count ?? "0");
      const rawProject = raw.project as { slug?: unknown } | undefined;
      return {
        externalId: `issue:${id}`,
        displayId: shortId,
        occurrenceCount: Number(count),
        projectSlug: typeof rawProject?.slug === "string" ? rawProject.slug : this.project,
        id,
        shortId,
        title: String(raw.title ?? ""),
        culprit: typeof raw.culprit === "string" ? raw.culprit : null,
        level: typeof raw.level === "string" ? raw.level : null,
        status: String(raw.status ?? ""),
        substatus: typeof raw.substatus === "string" ? raw.substatus : null,
        count,
        firstSeen: String(raw.firstSeen ?? ""),
        lastSeen: String(raw.lastSeen ?? ""),
        permalink: String(raw.permalink ?? ""),
        metadata: (raw.metadata as SentryIssue["metadata"]) ?? undefined,
      };
    });
  }

  /** Shared-provider adapter entry point. */
  fetchIssues(): Promise<SentryIssue[]> {
    return this.fetchUnresolvedIssues();
  }

  /**
   * When the issue last regressed, or null when it is not currently regressed.
   *
   * The issue list only says *that* an issue is regressed (`substatus`), and
   * keeps saying so for days, so the time comes from the newest
   * `set_regression` entry in the issue's activity. That costs one extra read,
   * made only for regressed issues.
   */
  async regressedAt(issue: SentryIssue): Promise<number | null> {
    if (issue.substatus !== "regressed") return null;
    const cached = this.regressions.get(issue.id);
    if (cached?.lastSeen === issue.lastSeen) return cached.at;
    const url =
      `${this.baseUrl}/api/0/organizations/${encodeURIComponent(this.organization)}` +
      `/issues/${encodeURIComponent(issue.id)}/`;
    const response = await this.requester.request(url);
    const at = latestRegressionAt(await response.json());
    if (at !== null) this.regressions.set(issue.id, { lastSeen: issue.lastSeen, at });
    return at;
  }

  /** Leave best-effort human-visible feedback without changing issue status. */
  async reportAction(issue: SentryIssue, succeeded: boolean, prUrl?: string): Promise<void> {
    let text = SENTRY_ACTION_FAILED_COMMENT;
    if (succeeded) text = prUrl ? sentryActionPrComment(prUrl) : SENTRY_ACTION_SUCCEEDED_COMMENT;
    const url =
      `${this.baseUrl}/api/0/organizations/${encodeURIComponent(this.organization)}` +
      `/issues/${encodeURIComponent(issue.id)}/comments/`;
    const token = await this.authToken();
    let response: Response;
    try {
      response = await this.requester.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text }),
        // The comment is posted from inside a poll tick, so it needs the same
        // bound as a read: a hung comment must not keep the tick busy forever.
        signal: AbortSignal.timeout(this.requester.requestTimeoutMs),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new Error(
          `Sentry comment request timed out after ${this.requester.requestTimeoutMs}ms for ${url}`,
        );
      }
      throw error;
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Sentry rejected issue-comment access (HTTP ${response.status}); ` +
          "use a user-authenticated token with Issue & Event write access",
      );
    }
    if (!response.ok) {
      throw new Error(`Sentry comment API error (HTTP ${response.status}) for ${url}`);
    }
  }

  /** Sentry-specific actionability check after the shared occurrence gate. */
  validateIssue(issue: SentryIssue): IssueValidity {
    if (!issue.title.trim()) return { valid: false, reason: "missing error title" };
    if (!issue.culprit && !issue.metadata?.type && !issue.metadata?.filename) {
      return { valid: false, reason: "no culprit or exception metadata to locate the error" };
    }
    return { valid: true };
  }

  /** Render a Sentry issue as a local markdown task for the normal pipeline. */
  buildTaskMarkdown(issue: SentryIssue, regressedAt?: number): string {
    const errorLines = [
      `- **Title**: ${issue.title}`,
      `- **Sentry ID**: ${issue.shortId} (${issue.id})`,
      `- **Level**: ${issue.level ?? "error"}`,
      `- **Events**: ${issue.count}`,
      `- **First seen**: ${issue.firstSeen}`,
      `- **Last seen**: ${issue.lastSeen}`,
      `- **Link**: ${issue.permalink}`,
    ];
    if (issue.culprit) errorLines.push(`- **Culprit**: ${issue.culprit}`);
    if (issue.metadata?.type) errorLines.push(`- **Exception type**: ${issue.metadata.type}`);
    if (issue.metadata?.value) errorLines.push(`- **Exception message**: ${issue.metadata.value}`);
    if (issue.metadata?.filename) errorLines.push(`- **File**: ${issue.metadata.filename}`);
    return errorMonitorTaskMarkdown({
      displayId: issue.shortId,
      title: issue.title,
      source: "sentry issue",
      facts: errorLines,
      regressedAt,
      referenceNote: [
        "In commit messages and your summary, do not put a closing keyword (fix, fixes,",
        "close, resolve, and similar) in front of the Sentry ID: Sentry would mark the",
        "issue resolved before the fix ships.",
      ],
    });
  }
}

/** Newest `set_regression` time (epoch ms) in a Sentry issue-details payload. */
function latestRegressionAt(body: unknown): number | null {
  if (typeof body !== "object" || body === null || !("activity" in body)) return null;
  if (!Array.isArray(body.activity)) return null;
  let latest: number | null = null;
  for (const entry of body.activity as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    if (!("type" in entry) || entry.type !== "set_regression") continue;
    if (!("dateCreated" in entry) || typeof entry.dateCreated !== "string") continue;
    const at = Date.parse(entry.dateCreated);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}
