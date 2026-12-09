/**
 * Jira Cloud dynamic webhooks for an OAuth (3LO) connection: register, list,
 * refresh and delete.
 *
 * API version: `/rest/api/3/webhook`. Atlassian documents the same four
 * operations under `/rest/api/2/webhook` with identical bodies and responses;
 * v3 matches the rest of the OAuth client, so it is used here. Only OAuth 2.0
 * (3LO) and Connect apps may call them, and they need `manage:jira-webhook`.
 * A dynamic webhook expires 30 days after it was registered or refreshed.
 */

/** Events that make the worker look at an issue again. */
export const JIRA_WEBHOOK_EVENTS = [
  "jira:issue_created",
  "jira:issue_updated",
  "comment_created",
] as const;

/** Jira expires a dynamic webhook this long after registering or refreshing it. */
export const JIRA_WEBHOOK_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The relay path Atlassian delivers to (`<relay origin>/ingest/jira-app`). */
export const JIRA_WEBHOOK_INGEST_PATH = "/ingest/jira-app";

/** What the worker remembers about the webhook it registered for a connection. */
export interface JiraWebhookState {
  /** Webhook ids Atlassian assigned. */
  ids: number[];
  /** Project keys the JQL filter covers, upper case and sorted. */
  projectKeys: string[];
  /** Delivery address registered, so a different relay is noticed. */
  url: string;
  /** Epoch milliseconds Atlassian will stop delivering unless it is refreshed. */
  expiresAt: number;
}

/** One webhook as `GET /rest/api/3/webhook` lists it. */
export interface JiraRegisteredWebhook {
  id: number;
  jqlFilter: string;
  events: string[];
  /** Epoch milliseconds; null when Atlassian did not say. */
  expiresAt: number | null;
}

/** An Atlassian webhook call failed. */
export class JiraWebhookError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "JiraWebhookError";
  }
}

const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Upper-case, de-duplicated, sorted project keys; anything that is not a Jira key is dropped. */
export function normalizeProjectKeys(keys: readonly string[]): string[] {
  const valid = keys.map((key) => key.trim()).filter((key) => PROJECT_KEY.test(key));
  return [...new Set(valid.map((key) => key.toUpperCase()))].sort();
}

/** `project IN (A, B)`. Keys are validated, so they cannot carry JQL. */
export function webhookJql(projectKeys: readonly string[]): string {
  const keys = normalizeProjectKeys(projectKeys);
  if (keys.length === 0) throw new Error("A Jira webhook needs at least one project key.");
  return `project IN (${keys.join(", ")})`;
}

/** Whether two key lists name the same projects. */
export function sameProjectKeys(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeProjectKeys(a);
  const right = normalizeProjectKeys(b);
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export interface JiraWebhookClientOptions {
  getAccessToken: () => Promise<string>;
  cloudId: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const GATEWAY = "https://api.atlassian.com/ex/jira";
const PAGE_SIZE = 100;

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const numeric = Number(value);
    if (value.trim() !== "" && Number.isFinite(numeric)) return numeric;
  }
  return null;
}

/** Client for the dynamic webhook endpoints of one Jira Cloud site. */
export class JiraWebhookClient {
  private readonly base: string;

  constructor(private readonly options: JiraWebhookClientOptions) {
    if (!options.cloudId) throw new Error("cloudId is required for Jira webhooks");
    this.base = `${GATEWAY}/${encodeURIComponent(options.cloudId)}/rest/api/3/webhook`;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const token = await this.options.getAccessToken();
    const response = await (this.options.fetchImpl ?? fetch)(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const text = (await response.text().catch(() => "")).slice(0, 300);
      throw new JiraWebhookError(
        response.status,
        `Jira webhook ${method} ${path.split("?")[0] || "/"} failed (HTTP ${response.status})` +
          (text ? `: ${text}` : ""),
      );
    }
    if (response.status === 204) return null;
    return response.json().catch(() => null);
  }

  /**
   * Register one webhook for the projects.
   *
   * @returns The new webhook's id and its expiry (30 days from now)
   * @throws {JiraWebhookError} When Atlassian refuses the registration
   */
  async register(url: string, projectKeys: readonly string[]): Promise<JiraWebhookState> {
    const keys = normalizeProjectKeys(projectKeys);
    const body = await this.call("POST", "", {
      url,
      webhooks: [{ events: [...JIRA_WEBHOOK_EVENTS], jqlFilter: webhookJql(keys) }],
    });
    const results = (body as { webhookRegistrationResult?: unknown } | null)
      ?.webhookRegistrationResult;
    const first = (Array.isArray(results) ? results[0] : null) as {
      createdWebhookId?: unknown;
      errors?: unknown;
    } | null;
    if (typeof first?.createdWebhookId !== "number") {
      const errors = Array.isArray(first?.errors) ? first.errors.join("; ") : "no webhook id";
      throw new JiraWebhookError(422, `Jira did not register the webhook: ${errors}`);
    }
    return {
      ids: [first.createdWebhookId],
      projectKeys: keys,
      url,
      expiresAt: this.now() + JIRA_WEBHOOK_LIFETIME_MS,
    };
  }

  /** Every webhook this app registered on the site. */
  async list(): Promise<JiraRegisteredWebhook[]> {
    const found: JiraRegisteredWebhook[] = [];
    for (let startAt = 0; ; startAt += PAGE_SIZE) {
      const page = (await this.call("GET", `?startAt=${startAt}&maxResults=${PAGE_SIZE}`)) as {
        values?: unknown;
        isLast?: unknown;
      } | null;
      const values = Array.isArray(page?.values) ? page.values : [];
      for (const raw of values as Array<Record<string, unknown>>) {
        if (typeof raw.id !== "number") continue;
        found.push({
          id: raw.id,
          jqlFilter: typeof raw.jqlFilter === "string" ? raw.jqlFilter : "",
          events: Array.isArray(raw.events)
            ? raw.events.filter((event): event is string => typeof event === "string")
            : [],
          expiresAt: parseTime(raw.expirationDate),
        });
      }
      if (page?.isLast !== false || values.length === 0) return found;
    }
  }

  /**
   * Extend webhooks by another 30 days.
   *
   * @returns The new expiry, epoch milliseconds
   */
  async refresh(ids: readonly number[]): Promise<number> {
    const body = (await this.call("PUT", "/refresh", { webhookIds: [...ids] })) as {
      expirationDate?: unknown;
    } | null;
    return parseTime(body?.expirationDate) ?? this.now() + JIRA_WEBHOOK_LIFETIME_MS;
  }

  /** Delete webhooks. A webhook that is already gone is not an error. */
  async delete(ids: readonly number[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      await this.call("DELETE", "", { webhookIds: [...ids] });
    } catch (error) {
      if (error instanceof JiraWebhookError && error.status === 404) return;
      throw error;
    }
  }
}
