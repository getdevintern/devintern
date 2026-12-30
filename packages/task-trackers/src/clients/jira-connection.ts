/**
 * Connection to one Jira Cloud site: resolves client config into the site and
 * API origins, builds the Authorization header (HTTP Basic or OAuth bearer
 * against the Atlassian gateway), and performs authenticated REST requests and
 * site-pinned attachment fetches.
 *
 * Extracted from `./jira.ts` so the client holds Jira operations and this module
 * holds how they reach the site.
 */

import { fetchWithRetry } from "@devintern/utils";
import { sanitizeDomain } from "../config/load-tracker-config.ts";
import { fetchWithPinnedAuth } from "./fetch-with-pinned-auth.ts";

export type JiraClientConfig =
  | {
      domain: string;
      email: string;
      apiToken: string;
      defaultProjectKey: string;
      verbose?: boolean;
    }
  | {
      baseUrl: string;
      email: string;
      apiToken: string;
      defaultProjectKey?: string;
      verbose?: boolean;
    }
  | {
      /** OAuth 2.0 (3LO): bearer token against the `api.atlassian.com` gateway. */
      getAccessToken: () => Promise<string>;
      cloudId: string;
      /** Site URL, used for browse links (not for API calls). */
      siteUrl: string;
      defaultProjectKey?: string;
      verbose?: boolean;
    };

type OAuthJiraConfig = Extract<JiraClientConfig, { getAccessToken: unknown }>;
type BasicJiraConfig = Extract<JiraClientConfig, { baseUrl: string }>;

/** Gateway Jira Cloud OAuth tokens are valid on. */
const ATLASSIAN_API_GATEWAY = "https://api.atlassian.com/ex/jira";

/**
 * A failed Jira REST API response.
 *
 * A 404 means the issue (or project) does not exist or the configured account
 * cannot see it: a wrong key or missing permission on the user's side, not a
 * DevIntern defect, so it opts out of error tracking.
 */
class JiraApiError extends Error {
  readonly status: number;
  readonly reportToErrorTracking: boolean;

  constructor(status: number, statusText: string, body: string) {
    super(`JIRA API Error: ${status} ${statusText} - ${body}`);
    this.name = "JiraApiError";
    this.status = status;
    this.reportToErrorTracking = status !== 404;
  }
}

/** Normalize a `domain` config (as `@devintern/pm` passes it) into a `baseUrl` config. */
function toBasicConfig(config: Exclude<JiraClientConfig, OAuthJiraConfig>): BasicJiraConfig {
  if (!("domain" in config)) return config;
  return {
    baseUrl: `https://${sanitizeDomain(config.domain)}`,
    email: config.email,
    apiToken: config.apiToken,
    defaultProjectKey: config.defaultProjectKey,
    verbose: config.verbose,
  };
}

export class JiraConnection {
  /** Site origin URL (e.g. `https://company.atlassian.net`), used for browse links. */
  readonly siteUrl: string;
  /** Origin that API paths are appended to: the site (basic) or the OAuth gateway. */
  readonly requestBase: string;
  /** REST v3 root under {@link requestBase}. */
  readonly apiBaseUrl: string;
  verbose: boolean;
  private readonly email: string = "";
  private readonly apiToken: string = "";
  private readonly getAccessToken?: () => Promise<string>;

  /**
   * @throws When an OAuth config has no cloud ID or a basic config has an empty API token
   */
  constructor(config: JiraClientConfig) {
    this.verbose = config.verbose ?? false;

    if ("getAccessToken" in config) {
      if (!config.cloudId) throw new Error("cloudId is required for Jira OAuth");
      this.siteUrl = config.siteUrl.replace(/\/$/, "");
      this.requestBase = `${ATLASSIAN_API_GATEWAY}/${encodeURIComponent(config.cloudId)}`;
      this.apiBaseUrl = `${this.requestBase}/rest/api/3`;
      this.getAccessToken = config.getAccessToken;
      return;
    }

    const basic = toBasicConfig(config);
    this.siteUrl = basic.baseUrl.replace(/\/$/, "");
    this.requestBase = this.siteUrl;
    this.apiBaseUrl = `${this.siteUrl}/rest/api/3`;
    this.email = basic.email;
    this.apiToken = basic.apiToken;

    if (!this.apiToken || this.apiToken.length === 0) {
      throw new Error("API token is required");
    }
  }

  /** How requests authenticate, for verbose diagnostics. */
  describeAuth(): string {
    return this.getAccessToken ? "🔐 Auth: OAuth" : `👤 JIRA Email: ${this.email}`;
  }

  /**
   * Build the Authorization header for JIRA API calls: a bearer token in OAuth
   * mode (refreshed by the accessor when due), HTTP Basic otherwise.
   */
  async authHeader(): Promise<string> {
    if (this.getAccessToken) return `Bearer ${await this.getAccessToken()}`;
    if (this.apiToken.includes(":")) {
      return `Basic ${Buffer.from(this.apiToken).toString("base64")}`;
    } else {
      return `Basic ${Buffer.from(`${this.email}:${this.apiToken}`).toString("base64")}`;
    }
  }

  /**
   * Perform an authenticated JIRA REST API request.
   *
   * @param method - HTTP method
   * @param url - API path (appended to the request base)
   * @param body - Optional JSON request body
   * @returns Parsed JSON body, or `null` for 204 responses
   * @throws When the API returns an error or JSON parsing fails
   */
  async request(method: string, url: string, body?: unknown): Promise<unknown> {
    const fullUrl = `${this.requestBase}${url}`;
    const authHeader = await this.authHeader();
    if (this.verbose) {
      console.log(`🌐 JIRA API Call: ${method} ${fullUrl}`);
    }

    const response = await fetchWithRetry(
      fullUrl,
      {
        method: method,
        body: body ? Buffer.from(JSON.stringify(body), "utf-8") : undefined,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: authHeader,
        },
      },
      { verbose: this.verbose },
    );

    if (!response.ok) {
      const errorText = await response.text();
      if (this.verbose) {
        console.log(`❌ JIRA API Error: ${response.status} ${response.statusText}`);
        console.log(`   Error details: ${errorText}`);
      }
      throw new JiraApiError(response.status, response.statusText, errorText);
    }

    if (response.status === 204) {
      if (this.verbose) {
        console.log(`📄 Received 204 No Content response for ${url}`);
      }
      return null;
    }

    return this.parseJson(response, url);
  }

  private async parseJson(response: Response, url: string): Promise<unknown> {
    try {
      const jsonResponse: unknown = await response.json();
      if (this.verbose) {
        console.log(`📄 Successfully parsed JSON response for ${url}`);
      }
      return jsonResponse;
    } catch (jsonError) {
      if (this.verbose) {
        console.error(`❌ Failed to parse JSON response for ${url}: ${jsonError}`);
      }
      throw new Error(`Failed to parse JSON response: ${jsonError}`);
    }
  }

  /**
   * In OAuth mode, point a site URL (`https://acme.atlassian.net/rest/...`)
   * at the gateway, where the bearer token is valid. Other URLs pass through.
   */
  private toApiUrl(url: string): string {
    if (this.getAccessToken && url.startsWith(`${this.siteUrl}/`)) {
      return `${this.requestBase}${url.slice(this.siteUrl.length)}`;
    }
    return url;
  }

  /**
   * Fetch an attachment URL. These can come from user-written content, so
   * credentials only go to the configured site, or in OAuth mode to this
   * site's path on the gateway; redirects elsewhere (the media CDN) are
   * followed without them.
   *
   * @param signal - Aborts the request and its retries.
   * @throws When the URL is not on the Jira site.
   */
  async fetchFromSite(url: string, signal?: AbortSignal): Promise<Response> {
    const base = new URL(this.requestBase);
    // The gateway origin is shared by every Jira site, so OAuth also pins the cloud ID path.
    const isTrusted = (target: URL) =>
      target.origin === base.origin &&
      (!this.getAccessToken || target.pathname.startsWith(`${base.pathname}/`));
    const apiUrl = this.toApiUrl(url);
    if (!isTrusted(new URL(apiUrl))) {
      throw new Error("Refusing to download an attachment from outside the Jira site");
    }
    return fetchWithPinnedAuth(
      apiUrl,
      { Authorization: await this.authHeader() },
      isTrusted,
      (target, init) =>
        fetchWithRetry(target, { ...init, signal }, { shouldRetry: () => !signal?.aborted }),
    );
  }
}
