import type { JiraIssue } from "../../types/jira";
import type { Task } from "../../types/task-tracker";
import { GitHubAppAuth } from "./github/app-auth";
import { BitbucketPRClient } from "./bitbucket/pr-client";
import { GitHubPRClient } from "./github/pr-client";
import { GitLabMRClient } from "./gitlab/mr-client";
import { withPublishableApproval } from "./approved-plan-section";
import type { ApprovedPlanSectionInput } from "./approved-plan-section";
import { buildPrBody, stackedOnFromDescription } from "./pr-body";
import type { PrBodyInput } from "./pr-body";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "./provider";
import type { ChangeRequestIdentity, CodeHostRepository } from "./provider";
import {
  cancelledPrResult,
  isTransientPrFailure,
  parsePrLabels,
  pullRequestTitle,
  resolveGitLabCodeHostConfig,
} from "./shared";
import type { PRInfo, PRResult, RepositoryVisibility } from "./shared";
import { CONFIDENTIAL_SUMMARY, isConfidentialTask } from "../task/confidential";
import type { ConfidentialSignals } from "../task/confidential";
import { isTryTask } from "../task/try-task";
import type { StackPrSnapshot } from "../dependencies/stack-maintainer";
import { GitHubReauthRequiredError, explicitGitHubToken } from "@devintern/task-trackers";
import type { GitHubAuth } from "@devintern/task-trackers";
import { resolveGitHubAuthForApi } from "./github/auth";
import { resolvePrAttribution } from "../config/license-scope";

export class PRManager {
  private githubClient?: GitHubPRClient;
  private githubOAuth?: Extract<GitHubAuth, { kind: "oauth" }>;
  private githubAppAuth?: GitHubAppAuth;

  /**
   * Initialize GitHub auth from environment: token, then OAuth connection, then App.
   *
   * @param env - Credentials to read (the App is always read from the process env)
   */
  constructor(private readonly env: Record<string, string | undefined> = process.env) {
    const auth = resolveGitHubAuthForApi(env);
    if (auth?.kind === "token") {
      // A sign-in token injected into this run is not a GITHUB_TOKEN the user set.
      const credential = explicitGitHubToken(env) ? "token" : "sign-in";
      this.githubClient = new GitHubPRClient(
        auth.token,
        undefined,
        undefined,
        undefined,
        credential,
      );
    } else if (auth) {
      this.githubOAuth = auth;
    } else {
      // Try GitHub App authentication
      const appAuth = GitHubAppAuth.fromEnvironment();
      if (appAuth) {
        this.githubAppAuth = appAuth;
        console.log("🔑 Using GitHub App authentication for PR creation");
      }
    }
  }

  /**
   * Detect VCS platform and repository slug from `git remote get-url origin`.
   *
   * @returns GitHub or Bitbucket metadata, or `unknown` when detection fails
   */
  async detectRepository(): Promise<
    | (CodeHostRepository & { platform: CodeHostRepository["provider"] })
    | { platform: "unknown"; repository: string }
  > {
    try {
      // Get remote URL
      const { spawn } = await import("child_process");
      const git = spawn("git", ["remote", "get-url", "origin"]);

      let output = "";
      git.stdout.on("data", (data) => {
        output += data.toString();
      });

      return new Promise((resolve) => {
        git.on("close", () => {
          const remoteUrl = output.trim();

          resolve(this.parseRemote(remoteUrl));
        });
      });
    } catch {
      return { platform: "unknown", repository: "" };
    }
  }

  /** Platform and repository slug of a remote URL. */
  private parseRemote(remoteUrl: string) {
    const parsed = parseGitRemoteUrl(remoteUrl, {
      gitlabBaseUrl: this.env.GITLAB_CODE_HOST_URL,
      gitlabHostAliases: parseGitLabHostAliases(this.env.GITLAB_CODE_HOST_ALIASES),
    });
    if (parsed) return { ...parsed, platform: parsed.provider };
    return { platform: "unknown" as const, repository: "" };
  }

  /**
   * Create a pull request for a completed task implementation.
   *
   * @param task - Source task (generic Task or JiraIssue)
   * @param sourceBranch - Head/feature branch name
   * @param targetBranch - Base branch (default `main`)
   * @param implementationSummary - Optional summary appended to PR body
   * @param options - PR metadata: `labels` (defaults to the comma-separated
   *   `PR_LABELS` environment variable), `targetBranchExplicit` (whether the
   *   user supplied --pr-target-branch), `requestedTargetBranch` (original
   *   explicit target before Git fallback resolution), `artifactComment`
   *   (explicitly selected run artifacts published separately from the PR body),
   *   `openReviewFindings` (auto-review findings left open, shown in the body),
   *   `approvedPlan` (the plan a person approved on the ticket, shown in the body),
   *   and `isCancelled` (asked right before each create request)
   */
  async createPullRequest(
    task: Task | JiraIssue,
    sourceBranch: string,
    targetBranch = "main",
    implementationSummary?: string,
    options: {
      labels?: string[];
      targetBranchExplicit?: boolean;
      requestedTargetBranch?: string;
      artifactComment?: string;
      openReviewFindings?: string;
      approvedPlan?: ApprovedPlanSectionInput;
      isCancelled?: () => boolean;
    } = {},
  ): Promise<PRResult> {
    const labels = options.labels ?? parsePrLabels(process.env.PR_LABELS);
    const targetBranchExplicit = options.targetBranchExplicit ?? true;
    const requestedTargetBranch = options.requestedTargetBranch;
    const repoInfo = await this.detectRepository();

    if (repoInfo.platform === "unknown") {
      return {
        success: false,
        unsupportedPlatform: true,
        message: "Could not detect repository platform (GitHub, GitLab, or Bitbucket)",
      };
    }

    const taskKey = (task as Task).key || (task as JiraIssue).key;
    const taskSummary = (task as Task).summary || (task as JiraIssue).fields?.summary || "Unknown";

    const confidential = isConfidentialTask(task as ConfidentialSignals);
    // Artifacts quote the ticket, so a confidential task publishes none.
    const artifactComment = confidential ? undefined : options.artifactComment;

    const approvedPlan =
      options.approvedPlan && !confidential
        ? await withPublishableApproval(
            options.approvedPlan,
            repoInfo,
            () => this.getRepositoryVisibility(),
            this.env,
          )
        : undefined;

    const prInfo: PRInfo = {
      title: this.createPRTitle(task, taskKey, taskSummary),
      body: this.createPRBody(task, implementationSummary, {
        openReviewFindings: options.openReviewFindings,
        approvedPlan,
      }),
      sourceBranch,
      artifactComment,
      targetBranch:
        repoInfo.platform === "gitlab"
          ? targetBranchExplicit
            ? (requestedTargetBranch ?? targetBranch)
            : ""
          : targetBranch,
      repository: repoInfo.repository,
      ...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
      ...(labels.length > 0 ? { labels } : {}),
    };

    // A transient network blip between push and PR creation used to leave the
    // branch pushed but no PR and the ticket stuck In Progress (e.g. DNS
    // failures surfacing as "Was there a typo in the url or port?"). Retry
    // transport-level failures with backoff; idempotency for duplicate creates
    // is handled by each provider client's exact existing-change lookup.
    const maxAttempts = 3;
    let result: PRResult = {
      success: false,
      message: "PR creation was not attempted",
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      result = await this.dispatchCreatePullRequest(prInfo, repoInfo);
      if (result.success && artifactComment && repoInfo.platform === "bitbucket") {
        result.artifactPublication = {
          status: "skipped",
          message: `Artifact comments are not supported for ${repoInfo.platform} yet`,
        };
        result.warnings = [...(result.warnings ?? []), result.artifactPublication.message!];
      }
      if (result.success || result.cancelled) return result;
      // Stopped while the request was being retried: not a failure to report.
      if (!result.permanent && options.isCancelled?.()) return cancelledPrResult();
      if (!isTransientPrFailure(result.message)) return result;
      if (attempt < maxAttempts) {
        const delayMs = 2000 * 2 ** (attempt - 1);
        console.warn(
          `⚠️  Transient failure creating PR (${result.message}); retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return result;
  }

  /**
   * Find an open pull request for a branch, so an agent-created PR can be
   * adopted (labeled and registered) even when its run failed.
   *
   * Provider support: GitHub today. GitLab and Bitbucket already adopt an
   * existing change request when a duplicate create is attempted; failure-path
   * adoption for them is a follow-up.
   *
   * @param sourceBranch - Head/feature branch name
   * @returns Provider-neutral identity, or `undefined` when no PR exists or the
   *   repository platform is unsupported
   */
  async findOpenChangeRequest(sourceBranch: string): Promise<ChangeRequestIdentity | undefined> {
    const repoInfo = await this.detectRepository();
    if (repoInfo.platform !== "github") return undefined;
    const client = await this.githubClientFor(repoInfo.repository);
    if (!client) return undefined;
    return client.findOpenChangeRequest(repoInfo.repository, sourceBranch);
  }

  /**
   * State of the change request(s) for a branch.
   *
   * @param sourceBranch - Head/feature branch name
   * @returns `"open"`, `"closed"` (closed or merged), `"none"` (the branch has
   *   no PR), or `undefined` when the state cannot be checked: unsupported
   *   platform, no credentials, or a failed lookup
   */
  async getChangeRequestState(
    sourceBranch: string,
  ): Promise<"open" | "closed" | "none" | undefined> {
    const repoInfo = await this.detectRepository();
    if (repoInfo.platform !== "github") return undefined;
    const client = await this.githubClientFor(repoInfo.repository);
    if (!client) return undefined;
    try {
      return await client.getChangeRequestState(repoInfo.repository, sourceBranch);
    } catch (error) {
      console.warn(
        `⚠️  Could not check the PR state of '${sourceBranch}': ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  /**
   * Whether this checkout's repository is visible to everyone.
   *
   * @param remoteUrl - Check this remote instead of the checkout's `origin`
   * @returns `undefined` when it cannot be checked: unsupported platform, no
   *   credentials, or a failed lookup
   */
  async getRepositoryVisibility(remoteUrl?: string): Promise<RepositoryVisibility | undefined> {
    const repoInfo =
      remoteUrl === undefined ? await this.detectRepository() : this.parseRemote(remoteUrl);
    try {
      if (repoInfo.platform === "github") {
        const client = await this.githubClientFor(repoInfo.repository);
        return await client?.getRepositoryVisibility(repoInfo.repository);
      }
      if (repoInfo.platform === "bitbucket") {
        const token = this.env.BITBUCKET_TOKEN;
        if (!token || !repoInfo.workspace) return undefined;
        const client = new BitbucketPRClient(token, repoInfo.workspace);
        return await client.getRepositoryVisibility(repoInfo.repository);
      }
      if (repoInfo.platform === "gitlab") {
        const config = resolveGitLabCodeHostConfig(repoInfo.instanceUrl ?? "", this.env);
        if (!config.ok) return undefined;
        const client = new GitLabMRClient(config.token, config.instanceUrl, {
          caFile: config.caFile,
          proxy: config.proxy,
        });
        return await client.getRepositoryVisibility(repoInfo.repository);
      }
    } catch (error) {
      console.warn(`⚠️  Could not check repository visibility: ${(error as Error).message}`);
    }
    return undefined;
  }

  /** Whether the remote is a GitLab `internal` project; `false` when it cannot be told. */
  async isInternalRepository(remoteUrl: string): Promise<boolean> {
    const repoInfo = this.parseRemote(remoteUrl);
    if (repoInfo.platform !== "gitlab") return false;
    const config = resolveGitLabCodeHostConfig(repoInfo.instanceUrl ?? "", this.env);
    if (!config.ok) return false;
    const client = new GitLabMRClient(config.token, config.instanceUrl, {
      caFile: config.caFile,
      proxy: config.proxy,
    });
    return client.isInternalProject(repoInfo.repository);
  }

  /**
   * Live state of pull request `prNumber` in this checkout's repository.
   * GitHub only; other hosts, missing credentials, and failed lookups read as
   * unknown (`undefined`), so callers can fall back to git evidence.
   */
  async getPullRequestSnapshot(prNumber: number): Promise<StackPrSnapshot | null | undefined> {
    const repoInfo = await this.detectRepository();
    if (repoInfo.platform !== "github") return undefined;
    const client = await this.githubClientFor(repoInfo.repository);
    if (!client) return undefined;
    try {
      return await client.getPullRequestSnapshot(repoInfo.repository, prNumber);
    } catch (error) {
      console.warn(`⚠️  Could not check PR #${prNumber}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * Apply labels to an existing change request (best-effort).
   *
   * @param identity - Change request returned by {@link findOpenChangeRequest}
   * @param labels - Label names to apply
   */
  async applyLabelsToChangeRequest(
    identity: ChangeRequestIdentity,
    labels: string[],
  ): Promise<void> {
    if (identity.provider !== "github" || labels.length === 0) return;
    const client = await this.githubClientFor(identity.projectPath);
    if (!client) return;
    await client.applyLabelsToChangeRequest(identity.projectPath, identity.number, labels);
  }

  /**
   * Resolve a GitHub client with the token this manager is configured to use.
   *
   * @param repository - `owner/repo` slug (App tokens are scoped per repo)
   * @returns A client, or `undefined` when GitHub is not configured
   */
  private async githubClientFor(repository: string): Promise<GitHubPRClient | undefined> {
    if (this.githubClient) return this.githubClient;
    if (!this.githubOAuth && !this.githubAppAuth) return undefined;
    try {
      if (this.githubOAuth) return new GitHubPRClient(await this.githubOAuth.getToken());
      if (!this.githubAppAuth) return undefined;
      const [owner, repo] = repository.split("/");
      if (!owner || !repo) return undefined;
      const token = await this.githubAppAuth.getTokenForRepository(owner, repo);
      return new GitHubPRClient(token);
    } catch (error) {
      console.warn(
        `⚠️  Could not resolve a GitHub token for ${repository}: ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  /**
   * Dispatch PR creation to the platform-specific client.
   *
   * @param prInfo - Assembled PR metadata
   * @param repoInfo - Detected platform and repository slug
   */
  private async dispatchCreatePullRequest(
    prInfo: PRInfo,
    repoInfo: {
      platform: "github" | "gitlab" | "bitbucket" | "unknown";
      repository: string;
      workspace?: string;
      instanceUrl?: string;
    },
  ): Promise<PRResult> {
    if (repoInfo.platform === "github") {
      // Use existing client with personal token
      if (this.githubClient) {
        return await this.githubClient.createPullRequest(prInfo);
      }

      // The token is resolved per call: user tokens expire.
      if (this.githubOAuth) {
        try {
          const { getToken, reportRejected } = this.githubOAuth;
          const token = await getToken();
          const client = new GitHubPRClient(
            token,
            undefined,
            undefined,
            () => reportRejected(token),
            "sign-in",
          );
          return await client.createPullRequest(prInfo);
        } catch (error) {
          return {
            success: false,
            ...(error instanceof GitHubReauthRequiredError ? { permanent: true } : {}),
            message: (error as Error).message,
          };
        }
      }

      // Use GitHub App authentication
      if (this.githubAppAuth) {
        try {
          const [owner, repo] = repoInfo.repository.split("/");
          const token = await this.githubAppAuth.getTokenForRepository(owner, repo);
          const app = prInfo.artifactComment
            ? await this.githubAppAuth.getAppInfo().catch(() => undefined)
            : undefined;
          const client = new GitHubPRClient(
            token,
            undefined,
            app ? `${app.slug}[bot]` : undefined,
            undefined,
            "installation",
          );
          return await client.createPullRequest(prInfo);
        } catch (error) {
          return {
            success: false,
            message: `GitHub App authentication failed: ${(error as Error).message}`,
          };
        }
      }

      return {
        success: false,
        permanent: true,
        failureCode: "github_not_configured",
        message:
          "GitHub client not configured. Please set GITHUB_TOKEN or configure GitHub App (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY_PATH).",
      };
    }

    if (repoInfo.platform === "bitbucket") {
      // Create Bitbucket client dynamically with detected workspace
      const bitbucketToken = process.env.BITBUCKET_TOKEN;

      if (!bitbucketToken) {
        return {
          success: false,
          permanent: true,
          message:
            "Bitbucket client not configured. Please set BITBUCKET_TOKEN environment variable.",
        };
      }

      if (!repoInfo.workspace) {
        return {
          success: false,
          permanent: true,
          message: "Could not detect Bitbucket workspace from git remote URL.",
        };
      }

      const bitbucketClient = new BitbucketPRClient(bitbucketToken, repoInfo.workspace);
      return await bitbucketClient.createPullRequest(prInfo);
    }

    if (repoInfo.platform === "gitlab") {
      try {
        const config = resolveGitLabCodeHostConfig(repoInfo.instanceUrl ?? "");
        if (!config.ok) return { success: false, permanent: true, message: config.message };

        console.warn(`⚠️  Experimental GitLab code-host support enabled for ${config.instanceUrl}`);
        const client = new GitLabMRClient(config.token, config.instanceUrl, {
          caFile: config.caFile,
          proxy: config.proxy,
        });
        return await client.createPullRequest(prInfo);
      } catch (error) {
        return {
          success: false,
          permanent: true,
          message: `GitLab code-host configuration failed: ${(error as Error).message}`,
        };
      }
    }

    // This shouldn't be reached since we handle unknown platform at the start
    return {
      success: false,
      unsupportedPlatform: true,
      message: "Unsupported repository platform.",
    };
  }

  /** `[KEY] title`, or the title alone for a try task, whose key is internal. */
  private createPRTitle(task: Task | JiraIssue, taskKey: string, taskSummary: string): string {
    if (isConfidentialTask(task as ConfidentialSignals)) {
      return pullRequestTitle(taskKey, CONFIDENTIAL_SUMMARY);
    }
    return isTryTask(task as Task) ? taskSummary : pullRequestTitle(taskKey, taskSummary);
  }

  /** Build the structured PR body template from task metadata and the summary. */
  private createPRBody(
    task: Task | JiraIssue,
    implementationSummary?: string,
    extra: Pick<PrBodyInput, "openReviewFindings" | "approvedPlan"> = {},
  ): string {
    const key = (task as Task).key || (task as JiraIssue).key;
    const summary = (task as Task).summary || (task as JiraIssue).fields?.summary || "Unknown";

    return buildPrBody({
      taskKey: key,
      taskSummary: summary,
      omitKeyFromWhy: isTryTask(task as Task),
      implementationSummary,
      stackedOn: stackedOnFromDescription((task as Task).description),
      ...extra,
      attribution: resolvePrAttribution(),
      confidential: isConfidentialTask(task as ConfidentialSignals),
    });
  }
}
