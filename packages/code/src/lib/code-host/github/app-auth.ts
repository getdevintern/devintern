import { createSign } from "crypto";
import { readFileSync } from "fs";
import { z } from "zod";

import { Utils } from "../../utils";

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  /** Repeats of a failed request (default: those of `fetchWithRetry`). */
  maxRetries?: number;
}

interface InstallationToken {
  token: string;
  expiresAt: Date;
}

export interface GitHubAppInfo {
  id: number;
  slug: string;
  name: string;
}

/** `GET /repos/{owner}/{repo}/installation`: the App installation covering a repo. */
const installationSchema = z.object({ id: z.number() });

/** `POST /app/installations/{id}/access_tokens`: a short-lived installation token. */
const accessTokenSchema = z.object({ token: z.string(), expires_at: z.string() });

/** `GET /app`: the authenticated App's identity. */
const appInfoSchema = z.object({ id: z.number(), slug: z.string(), name: z.string() });

/** Error body GitHub returns on failed REST calls; only `message` is used. */
const apiErrorSchema = z.object({ message: z.string().optional() });

/**
 * Read the `message` of a failed GitHub API response, if its body has one.
 *
 * @param response - Non-OK response whose body has not been consumed
 */
async function readApiErrorMessage(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => ({ message: "Unknown error" }));
  return apiErrorSchema.safeParse(body).data?.message;
}

/**
 * Throw the standard `GitHub API error (status): ...` error for a failed App
 * API call, keeping the status prefix callers classify errors by.
 *
 * @param response - Non-OK response whose body has not been consumed
 * @param action - What failed, e.g. `Failed to get GitHub App info`
 */
async function throwApiError(response: Response, action: string): Promise<never> {
  const message = await readApiErrorMessage(response);
  throw new Error(
    `GitHub API error (${response.status}): ${action}: ${message || response.statusText}`,
  );
}

interface InstallationCache {
  [key: string]: {
    installationId: number;
    token?: InstallationToken;
  };
}

/**
 * GitHub App authentication handler.
 *
 * GitHub Apps use a two-step authentication process:
 * 1. Generate a JWT signed with the App's private key
 * 2. Exchange the JWT for an installation access token for a specific repository
 *
 * Advanced no-relay installations can create their own GitHub App with these permissions:
 * - Repository permissions:
 *   - Contents: Read and write (to check and push branches)
 *   - Pull requests: Read and write (to create PRs)
 *   - Commit statuses, Checks: Read (when auto-merge or automatic CI fixes are enabled)
 *   - Actions: Read (when automatic CI fixes are enabled; optional Write re-runs failed jobs)
 */
export class GitHubAppAuth {
  private appId: string;
  private privateKey: string;
  private baseUrl: string;
  private maxRetries?: number;
  private cache: InstallationCache = {};
  private appInfoCache?: GitHubAppInfo;

  /**
   * Create a GitHub App auth handler.
   *
   * @param config - App ID and PEM private key
   * @param baseUrl - GitHub API base URL (default `https://api.github.com`)
   */
  constructor(config: GitHubAppConfig, baseUrl = "https://api.github.com") {
    this.appId = config.appId;
    this.privateKey = config.privateKey;
    this.maxRetries = config.maxRetries;
    this.baseUrl = baseUrl;
  }

  /**
   * Load GitHub App configuration from environment variables.
   *
   * @param env - Environment to read (defaults to `process.env`)
   * @param options - Settings that do not come from the environment; `quiet`
   *   leaves out the message about an unreadable private key
   * @returns Configured auth instance, or `null` when env vars are missing
   */
  static fromEnvironment(
    env: Record<string, string | undefined> = process.env,
    { quiet, ...options }: Pick<GitHubAppConfig, "maxRetries"> & { quiet?: boolean } = {},
  ): GitHubAppAuth | null {
    const appId = env.GITHUB_APP_ID;
    if (!appId) {
      return null;
    }

    const privateKey = GitHubAppAuth.loadPrivateKey(env, quiet);
    if (!privateKey) {
      return null;
    }

    return new GitHubAppAuth({ appId, privateKey, ...options });
  }

  /**
   * Load the App private key from file path or base64 env var.
   *
   * @returns PEM private key text, or `null` on failure
   */
  private static loadPrivateKey(
    env: Record<string, string | undefined>,
    quiet = false,
  ): string | null {
    // Try file path first
    const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH;
    if (keyPath) {
      try {
        return readFileSync(keyPath, "utf8");
      } catch (error) {
        if (!quiet)
          console.error(`Failed to read GitHub App private key from ${keyPath}: ${error}`);
        return null;
      }
    }

    // Try base64-encoded key
    const keyBase64 = env.GITHUB_APP_PRIVATE_KEY_BASE64;
    if (keyBase64) {
      try {
        return Buffer.from(keyBase64, "base64").toString("utf8");
      } catch (error) {
        if (!quiet) console.error(`Failed to decode GitHub App private key from base64: ${error}`);
        return null;
      }
    }

    return null;
  }

  /**
   * Generate a JWT for authenticating as the GitHub App (valid ~10 minutes).
   *
   * @returns Signed JWT string
   */
  private generateJWT(): string {
    const now = Math.floor(Date.now() / 1000);

    const header = {
      alg: "RS256",
      typ: "JWT",
    };

    const payload = {
      iat: now - 60, // Issued 60 seconds ago (to handle clock skew)
      exp: now + 10 * 60, // Expires in 10 minutes
      iss: this.appId,
    };

    const encodedHeader = this.base64url(JSON.stringify(header));
    const encodedPayload = this.base64url(JSON.stringify(payload));
    const message = `${encodedHeader}.${encodedPayload}`;

    const signature = createSign("RSA-SHA256").update(message).sign(this.privateKey, "base64url");

    return `${message}.${signature}`;
  }

  /** Base64url-encode a string for JWT header/payload segments. */
  private base64url(str: string): string {
    return Buffer.from(str)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=/g, "");
  }

  /**
   * Call a GitHub App endpoint authenticated with a fresh App JWT.
   *
   * @param method - HTTP method
   * @param path - API path below the base URL, starting with `/`
   */
  private requestAsApp(method: "GET" | "POST", path: string): Promise<Response> {
    const headers = {
      Authorization: `Bearer ${this.generateJWT()}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "devintern",
    };
    return Utils.fetchWithRetry(
      `${this.baseUrl}${path}`,
      { method, headers },
      { maxRetries: this.maxRetries },
    );
  }

  /**
   * Get the App installation ID for a repository.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @returns Numeric installation ID (cached per repo)
   * @throws When the App is not installed on the repository
   */
  async getInstallationId(owner: string, repo: string): Promise<number> {
    const cacheKey = `${owner}/${repo}`;

    // Check cache first
    if (this.cache[cacheKey]?.installationId) {
      return this.cache[cacheKey].installationId;
    }

    const response = await this.requestAsApp("GET", `/repos/${owner}/${repo}/installation`);

    if (!response.ok) {
      if (response.status === 404) {
        throw new Error(
          `GitHub App is not installed on repository ${owner}/${repo}. ` +
            "Install the customer-owned App on that repository and try again.",
        );
      }
      await throwApiError(response, `Failed to get installation for ${owner}/${repo}`);
    }

    const installationId = installationSchema.parse(await response.json()).id;

    // Cache the installation ID
    this.cache[cacheKey] = { installationId };

    return installationId;
  }

  /**
   * Exchange a JWT for an installation access token (valid ~1 hour).
   *
   * @param installationId - GitHub App installation ID
   * @returns Token string and expiration timestamp
   * @throws When token creation fails
   */
  async getInstallationToken(installationId: number): Promise<InstallationToken> {
    const response = await this.requestAsApp(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
    );

    if (!response.ok) {
      await throwApiError(response, "Failed to create installation access token");
    }

    const data = accessTokenSchema.parse(await response.json());

    return {
      token: data.token,
      expiresAt: new Date(data.expires_at),
    };
  }

  /**
   * Fetch GitHub App metadata (id, slug, name) for bot identity.
   *
   * @returns Cached app info on subsequent calls
   * @throws When the `/app` API request fails
   */
  async getAppInfo(): Promise<GitHubAppInfo> {
    // Return cached info if available
    if (this.appInfoCache) {
      return this.appInfoCache;
    }

    const response = await this.requestAsApp("GET", "/app");

    if (!response.ok) {
      await throwApiError(response, "Failed to get GitHub App info");
    }

    const { id, slug, name } = appInfoSchema.parse(await response.json());
    this.appInfoCache = { id, slug, name };

    return this.appInfoCache;
  }

  /**
   * Build the git author identity for commits made by this GitHub App bot.
   *
   * @returns Bot display name and noreply email (`slug[bot]`)
   */
  async getGitAuthor(): Promise<{ name: string; email: string }> {
    const appInfo = await this.getAppInfo();
    return {
      name: `${appInfo.slug}[bot]`,
      email: `${appInfo.id}+${appInfo.slug}[bot]@users.noreply.github.com`,
    };
  }

  /**
   * Get a repository-scoped installation access token (lookup + cache).
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @returns Bearer token for GitHub API calls
   * @throws When installation lookup or token exchange fails
   */
  async getTokenForRepository(owner: string, repo: string): Promise<string> {
    const cacheKey = `${owner}/${repo}`;
    const cached = this.cache[cacheKey];

    // Check if we have a valid cached token (with 5 min buffer)
    if (cached?.token) {
      const bufferMs = 5 * 60 * 1000; // 5 minutes
      if (cached.token.expiresAt.getTime() > Date.now() + bufferMs) {
        return cached.token.token;
      }
    }

    // Get installation ID (may be cached)
    const installationId = await this.getInstallationId(owner, repo);

    // Get fresh token
    const token = await this.getInstallationToken(installationId);

    // Cache the token
    this.cache[cacheKey] = {
      installationId,
      token,
    };

    return token.token;
  }
}
