import { z } from "zod";
import { upsertArtifactComment } from "./artifact-comment";
import { Utils } from "../../utils";
import { classifyGitHubAuthError } from "./github-errors";
import { installationAccessFix } from "./installation-access";
import type { GitHubAppCredential } from "./installation-access";
import { listOf } from "./response-schemas";
import { githubTokenGrantHint } from "@devintern/task-trackers";
import { PRClient } from "../base-client";
import { cancelledPrResult, prNumberFromUrl } from "../shared";
import type { PRInfo, PRResult, RepositoryVisibility } from "../shared";
import type { ChangeRequestIdentity, OpenChangeRequest } from "../provider";
import { parseStackPr } from "../../dependencies/stack-pr-snapshot";
import type { GitHubPrPayload } from "../../dependencies/stack-pr-snapshot";
import type { StackPrSnapshot } from "../../dependencies/stack-maintainer";

/** Error body GitHub returns for a rejected request; only `message` is read. */
const githubErrorSchema = z.object({ message: z.string().optional() });

/** The fields of a created pull request that the run records. */
const createdPullSchema = z.object({
  number: z.number().optional().catch(undefined),
  html_url: z.string().optional().catch(undefined),
});

/** Open pull requests listed for a head branch; only their URLs are read. */
const pullUrlsSchema = listOf(z.object({ html_url: z.string().min(1) }));

const repositorySchema = z.object({ private: z.boolean() });

/** Refs matching a branch prefix; a malformed entry fails the lookup rather than reading as absent. */
const matchingRefsSchema = z.array(
  z.object({ ref: z.string(), object: z.object({ sha: z.string().min(1) }) }),
);

/** Open pull requests for a head branch, where "none" must be a confirmed answer. */
const openPullsSchema = z.array(
  z.object({ number: z.number(), html_url: z.string().min(1), created_at: z.iso.datetime() }),
);

/** Pull requests listed for a head branch, as far as the state lookup reads them. */
const pullStatesSchema = z.array(
  z.object({ state: z.unknown().optional() }).catch({ state: undefined }),
);

/** The fields `parseStackPr` validates, lifted out of a single-PR payload. */
const stackPrPayloadSchema = z.object({
  state: z.unknown().optional(),
  merged: z.unknown().optional(),
  merged_at: z.unknown().optional(),
  html_url: z.unknown().optional(),
  head: z
    .object({ ref: z.unknown().optional(), sha: z.unknown().optional() })
    .optional()
    .catch(undefined),
  base: z.object({ ref: z.unknown().optional() }).optional().catch(undefined),
}) satisfies z.ZodType<GitHubPrPayload>;

/** A pull request GitHub reports as created, reduced to what the run uses. */
interface CreatedPull {
  number?: number;
  htmlUrl?: string;
}

/** The `message` of a GitHub error body, or `undefined` when it has none. */
function parseGitHubErrorMessage(body: unknown): string | undefined {
  const parsed = githubErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.message : undefined;
}

/** Parse the create-pull-request response; unknown shapes yield no fields. */
function parseCreatedPull(body: unknown): CreatedPull {
  const parsed = createdPullSchema.safeParse(body);
  if (!parsed.success) return {};
  return { number: parsed.data.number, htmlUrl: parsed.data.html_url };
}

/** What to grant when GitHub denies `credential` a pull request on `repository`. */
function prDeniedFix(repository: string, credential: "token" | GitHubAppCredential): string {
  if (credential === "token") {
    return `${githubTokenGrantHint(repository)} (Pull requests: Read and write)`;
  }
  // The owner type is unknown here; the hint then covers users and organizations.
  const { hint } = installationAccessFix(repository, undefined, credential);
  return `The App needs Pull requests: Read and write. ${hint}`;
}

export class GitHubPRClient extends PRClient {
  /**
   * @param token - GitHub personal access token or installation token
   * @param baseUrl - GitHub API base URL
   * @param authorLogin - Login that owns the artifact comment
   * @param onUnauthorized - Called when GitHub rejects the token on PR creation
   * @param credential - What `token` is, so a denied PR creation names the right fix
   */
  constructor(
    token: string,
    baseUrl = "https://api.github.com",
    private authorLogin?: string,
    private onUnauthorized?: () => Promise<void>,
    private credential: "token" | GitHubAppCredential = "token",
  ) {
    super(token, baseUrl);
  }

  /** Visibility of `owner/repo`, or `undefined` when GitHub does not say. */
  async getRepositoryVisibility(repository: string): Promise<RepositoryVisibility | undefined> {
    const response = await Utils.fetchWithRetry(`${this.baseUrl}/repos/${repository}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "devintern",
      },
    });
    if (!response.ok) return undefined;
    const body = repositorySchema.safeParse(await response.json()).data;
    if (!body) return undefined;
    return body.private ? "private" : "public";
  }

  /** @inheritdoc PRClient.createPullRequest */
  async createPullRequest(prInfo: PRInfo): Promise<PRResult> {
    try {
      const [owner, repo] = prInfo.repository.split("/");
      const url = `${this.baseUrl}/repos/${owner}/${repo}/pulls`;

      if (prInfo.isCancelled?.()) return cancelledPrResult();
      const response = await Utils.fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/vnd.github.v3+json",
            "Content-Type": "application/json",
            "User-Agent": "devintern",
          },
          body: JSON.stringify({
            title: prInfo.title,
            body: prInfo.body,
            head: prInfo.sourceBranch,
            base: prInfo.targetBranch,
            draft: false,
          }),
        },
        { shouldRetry: () => !prInfo.isCancelled?.() },
      );

      if (!response.ok) {
        if (response.status === 401) await this.onUnauthorized?.();
        const errorMessage = parseGitHubErrorMessage(
          await response.json().catch(() => ({ message: "Unknown error" })),
        );

        // Idempotency: if the create request reached GitHub but the response
        // was lost and retried, GitHub rejects the duplicate with 422. Treat a
        // PR that already exists for this branch as success so the run can
        // proceed to status transitions instead of leaving the ticket stuck.
        if (response.status === 422) {
          const existingUrl = await this.findExistingPrUrl(owner, repo, prInfo.sourceBranch);
          if (existingUrl) {
            const number = prNumberFromUrl(existingUrl);
            await this.applyLabels(owner, repo, prNumberFromUrl(existingUrl), prInfo.labels);
            return {
              success: true,
              ...(await this.publishArtifacts(prInfo, number)),
              url: existingUrl,
              message: `Pull request already exists: ${existingUrl}`,
              ...(number
                ? {
                    changeRequest: {
                      provider: "github" as const,
                      instanceUrl: "https://github.com",
                      projectPath: prInfo.repository,
                      number,
                      webUrl: existingUrl,
                    },
                  }
                : {}),
            };
          }
        }

        // 400/404/422 are validation errors (no commits between branches, bad
        // base, unknown repo) that a re-run cannot fix. 401/403/429/5xx stay
        // retryable: they cover expired tokens and rate limits.
        const permanent = [400, 404, 422].includes(response.status);
        // A 403 credential denial ("Resource not accessible by ...") fails the
        // same way every time: say what to grant instead of leaving it retryable.
        const message = errorMessage || response.statusText;
        if (
          response.status === 403 &&
          classifyGitHubAuthError(`GitHub API error (403): ${message}`) === "missing-permission"
        ) {
          return {
            success: false,
            permanent: true,
            message:
              `GitHub PR creation failed: ${message}. ` +
              prDeniedFix(prInfo.repository, this.credential),
          };
        }
        return {
          success: false,
          ...(permanent ? { permanent: true } : {}),
          message: `GitHub PR creation failed: ${message}`,
        };
      }

      const created = parseCreatedPull(await response.json());
      await this.applyLabels(owner, repo, created.number, prInfo.labels);
      return {
        success: true,
        ...(await this.publishArtifacts(prInfo, created.number)),
        url: created.htmlUrl,
        message: `Pull request created successfully: ${created.htmlUrl}`,
        ...(created.number && created.htmlUrl
          ? {
              changeRequest: {
                provider: "github" as const,
                instanceUrl: "https://github.com",
                projectPath: prInfo.repository,
                number: created.number,
                webUrl: created.htmlUrl,
              },
            }
          : {}),
      };
    } catch (error) {
      return {
        success: false,
        message: `GitHub PR creation failed: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Label a PR (PRs are issues in the GitHub API). Best-effort: labeling is
   * decoration on top of a successful create, so failures warn but never
   * fail the run.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - PR number
   * @param labels - Label names to apply
   */
  private async publishArtifacts(info: PRInfo, number?: number): Promise<Partial<PRResult>> {
    if (!info.artifactComment || !number) return {};
    const artifactPublication = await upsertArtifactComment({
      token: this.token,
      baseUrl: this.baseUrl,
      repository: info.repository,
      number,
      body: info.artifactComment,
      authorLogin: this.authorLogin,
    });
    return {
      artifactPublication,
      ...(artifactPublication.status === "failed"
        ? { warnings: [artifactPublication.message ?? "Artifact publication failed"] }
        : {}),
    };
  }

  private async applyLabels(
    owner: string,
    repo: string,
    prNumber: number | undefined,
    labels?: string[],
  ): Promise<void> {
    if (!labels || labels.length === 0 || !prNumber) return;

    try {
      const url = `${this.baseUrl}/repos/${owner}/${repo}/issues/${prNumber}/labels`;
      const response = await Utils.fetchWithRetry(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github.v3+json",
          "Content-Type": "application/json",
          "User-Agent": "devintern",
        },
        body: JSON.stringify({ labels }),
      });
      if (!response.ok) {
        console.warn(
          `⚠️  Could not label PR #${prNumber}: ${response.status} ${response.statusText}`,
        );
      }
    } catch (error) {
      console.warn(`⚠️  Could not label PR #${prNumber}: ${(error as Error).message}`);
    }
  }

  /**
   * Look up an open pull request for the given head branch.
   *
   * @param repository - `owner/repo` slug
   * @param sourceBranch - Head/feature branch name
   * @returns Provider-neutral identity, or `undefined` when none exists
   */
  async findOpenChangeRequest(
    repository: string,
    sourceBranch: string,
  ): Promise<ChangeRequestIdentity | undefined> {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo) return undefined;
    const url = await this.findExistingPrUrl(owner, repo, sourceBranch);
    const number = prNumberFromUrl(url ?? undefined);
    if (!url || !number) return undefined;
    return {
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: repository,
      number,
      webUrl: url,
    };
  }

  /**
   * Commit a branch points at.
   *
   * @returns The SHA, or `null` when the repository has no such branch
   * @throws When the lookup fails, including a repository the token cannot see
   */
  async getBranchHead(repository: string, branch: string): Promise<string | null> {
    // `matching-refs` answers 200 with an empty list for a missing branch, so a
    // 404 (no access to the repository) is never mistaken for "not pushed".
    const refs = matchingRefsSchema.parse(
      await this.getJson(`/repos/${repository}/git/matching-refs/heads/${branch}`),
    );
    return refs.find((ref) => ref.ref === `refs/heads/${branch}`)?.object.sha ?? null;
  }

  /**
   * Like {@link findOpenChangeRequest}, for callers that must tell "no open
   * pull request" from "could not check".
   *
   * @returns The open pull request, or `null` when GitHub confirms there is none
   * @throws When the lookup fails
   */
  async getOpenChangeRequest(
    repository: string,
    sourceBranch: string,
  ): Promise<OpenChangeRequest | null> {
    const owner = repository.split("/")[0];
    const head = encodeURIComponent(`${owner}:${sourceBranch}`);
    const [pull] = openPullsSchema.parse(
      await this.getJson(`/repos/${repository}/pulls?head=${head}&state=open&per_page=1`),
    );
    if (!pull) return null;
    return {
      change: {
        provider: "github",
        instanceUrl: "https://github.com",
        projectPath: repository,
        number: pull.number,
        webUrl: pull.html_url,
      },
      createdAt: Date.parse(pull.created_at),
    };
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await Utils.fetchWithRetry(`${this.baseUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "devintern",
      },
    });
    if (!response.ok) {
      throw new Error(`GitHub lookup failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  }

  /**
   * State of the pull request(s) whose head is `sourceBranch`.
   *
   * Queries every state (open, closed, merged) so a merged or closed PR is
   * confirmed rather than inferred from "not in the open list".
   *
   * @param repository - `owner/repo` slug
   * @param sourceBranch - Head/feature branch name
   * @returns `"open"` when any PR for the branch is open, `"closed"` when PRs
   *   exist and all are closed or merged, `"none"` when the branch has no PR
   * @throws When the lookup fails (bad credentials, rate limit, server or
   *   network error), so callers can tell "no PR" from "could not check"
   */
  async getChangeRequestState(
    repository: string,
    sourceBranch: string,
  ): Promise<"open" | "closed" | "none"> {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo) throw new Error(`invalid repository slug '${repository}'`);
    const url = `${this.baseUrl}/repos/${owner}/${repo}/pulls?head=${owner}:${sourceBranch}&state=all&per_page=100`;
    const response = await Utils.fetchWithRetry(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "devintern",
      },
    });
    if (!response.ok) {
      throw new Error(`GitHub PR lookup failed: ${response.status} ${response.statusText}`);
    }
    const pulls = pullStatesSchema.safeParse(await response.json());
    if (!pulls.success) throw new Error("GitHub PR lookup returned an unexpected body");
    if (pulls.data.length === 0) return "none";
    return pulls.data.some((pr) => pr.state === "open") ? "open" : "closed";
  }

  /**
   * One pull request's live state (open, merged, or closed), head, and base.
   *
   * @param repository - `owner/repo` slug
   * @param prNumber - Pull request number
   * @returns The snapshot, or `null` when the payload is unusable
   * @throws When the lookup fails (bad credentials, not found, rate limit,
   *   server or network error)
   */
  async getPullRequestSnapshot(
    repository: string,
    prNumber: number,
  ): Promise<StackPrSnapshot | null> {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo) throw new Error(`invalid repository slug '${repository}'`);
    const response = await Utils.fetchWithRetry(
      `${this.baseUrl}/repos/${owner}/${repo}/pulls/${prNumber}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "devintern",
        },
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub PR lookup failed: ${response.status} ${response.statusText}`);
    }
    const data = stackPrPayloadSchema.safeParse(await response.json());
    return data.success ? parseStackPr(prNumber, data.data) : null;
  }

  /**
   * Apply labels to an existing pull request (best-effort, like create).
   *
   * @param repository - `owner/repo` slug
   * @param prNumber - Pull request number
   * @param labels - Label names to apply
   */
  async applyLabelsToChangeRequest(
    repository: string,
    prNumber: number,
    labels: string[],
  ): Promise<void> {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo) return;
    await this.applyLabels(owner, repo, prNumber, labels);
  }

  /**
   * Look up an open PR for the given head branch.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param headBranch - Head/feature branch name
   * @returns The existing PR's html_url, or null when none is found
   */
  private async findExistingPrUrl(
    owner: string,
    repo: string,
    headBranch: string,
  ): Promise<string | null> {
    try {
      const url = `${this.baseUrl}/repos/${owner}/${repo}/pulls?head=${owner}:${headBranch}&state=open&per_page=1`;
      const response = await Utils.fetchWithRetry(url, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "devintern",
        },
      });
      if (!response.ok) return null;
      const pulls = pullUrlsSchema.safeParse(await response.json());
      if (!pulls.success) return null;
      return pulls.data[0]?.html_url ?? null;
    } catch {
      return null;
    }
  }
}
