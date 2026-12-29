import { readFileSync } from "fs";
import { Utils } from "../../utils";
import { PRClient } from "../base-client";
import { normalizeCodeHostUrl } from "../provider";
import { cancelledPrResult, VALIDATED_GITLAB_VERSION } from "../shared";
import { z } from "zod";
import type { OpenChangeRequest } from "../provider";
import { GitLabApi } from "./api";
import { upsertArtifactNote } from "./artifact-note";
import {
  bodyParser,
  createdMergeRequestSchema,
  errorDetailOf,
  labelSchema,
  listOf,
  pageOf,
  projectSchema,
  versionSchema,
} from "./response-schemas";
import type { GitLabCreatedMergeRequest, GitLabProject } from "./response-schemas";
import type { PRInfo, PRResult, RepositoryVisibility } from "../shared";

/** A branch, as far as the head lookup reads it. */
const branchHeadSchema = z.object({ commit: z.object({ id: z.string().min(1) }) });

/** Open merge requests for a branch, where "none" must be a confirmed answer. */
const openMergeRequestsSchema = z.array(
  z.object({
    iid: z.number(),
    web_url: z.string().min(1),
    source_branch: z.string(),
    source_project_id: z.number(),
    created_at: z.iso.datetime({ offset: true }),
  }),
);

interface GitLabClientOptions {
  caFile?: string;
  proxy?: string;
}

/** A failure that re-running the ticket cannot fix. */
class PermanentMergeRequestError extends Error {}

/** Experimental GitLab.com and GitLab Self-Managed merge-request creator. */
export class GitLabMRClient extends PRClient {
  private apiUrl: string;
  private ca?: string;
  private proxy?: string;
  private caFile?: string;

  constructor(
    token: string,
    instanceUrl = "https://gitlab.com",
    options: GitLabClientOptions = {},
  ) {
    const normalized = normalizeCodeHostUrl(instanceUrl);
    super(token, normalized);
    this.apiUrl = `${normalized}/api/v4`;
    this.proxy = options.proxy;
    this.caFile = options.caFile;
    if (options.caFile) {
      this.ca = readFileSync(options.caFile, "utf8");
    }
  }

  /** Visibility of a project (`internal` counts as private), or `undefined` when unknown. */
  async getRepositoryVisibility(projectPath: string): Promise<RepositoryVisibility | undefined> {
    const { visibility } = await this.resolveProject(projectPath);
    if (!visibility) return undefined;
    return visibility === "public" ? "public" : "private";
  }

  /** Whether the project is visible to signed-in users only (`internal`). */
  async isInternalProject(projectPath: string): Promise<boolean> {
    return (await this.resolveProject(projectPath)).visibility === "internal";
  }

  /**
   * Commit a branch points at.
   *
   * @returns The SHA, or `null` when the project has no such branch
   * @throws When the lookup fails, including a project the token cannot see
   */
  async getBranchHead(projectPath: string, branch: string): Promise<string | null> {
    // Resolved first: a 404 on the branch then means the branch is absent.
    const project = await this.resolveProject(projectPath);
    const response = await this.request(
      `/projects/${project.id}/repository/branches/${encodeURIComponent(branch)}`,
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`branch lookup failed: ${await this.errorMessage(response)}`);
    return branchHeadSchema.parse(await response.json()).commit.id;
  }

  /**
   * The open merge request from a branch of this project, whatever its target.
   *
   * @returns The merge request, or `null` when GitLab confirms there is none
   * @throws When the lookup fails
   */
  async getOpenChangeRequest(
    projectPath: string,
    sourceBranch: string,
  ): Promise<OpenChangeRequest | null> {
    const project = await this.resolveProject(projectPath);
    const params = new URLSearchParams({
      state: "opened",
      source_branch: sourceBranch,
      scope: "all",
      per_page: "100",
    });
    const response = await this.request(`/projects/${project.id}/merge_requests?${params}`);
    if (!response.ok) {
      throw new Error(`merge request lookup failed: ${await this.errorMessage(response)}`);
    }
    const found = openMergeRequestsSchema
      .parse(await response.json())
      .find((mr) => mr.source_project_id === project.id && mr.source_branch === sourceBranch);
    if (!found) return null;
    return {
      change: {
        provider: "gitlab",
        instanceUrl: this.baseUrl,
        projectId: String(project.id),
        projectPath: project.path_with_namespace,
        number: found.iid,
        webUrl: found.web_url,
      },
      createdAt: Date.parse(found.created_at),
    };
  }

  /** @inheritdoc PRClient.createPullRequest */
  async createPullRequest(prInfo: PRInfo): Promise<PRResult> {
    const warnings: string[] = [];
    try {
      await this.checkVersion(warnings);
      const project = await this.resolveProject(prInfo.repository);
      const targetBranch = prInfo.targetBranch || project.default_branch;
      // Stays unset until someone fixes the project or the token's access to it.
      if (!targetBranch) {
        return {
          success: false,
          permanent: true,
          message: `GitLab project ${project.path_with_namespace} has no default branch`,
          warnings,
        };
      }

      await this.requireBranch(project.id, prInfo.sourceBranch, "source");
      await this.requireBranch(project.id, targetBranch, "target");
      const labels = await this.filterExistingLabels(project.id, prInfo.labels ?? [], warnings);

      if (prInfo.isCancelled?.()) return cancelledPrResult();
      const response = await this.request(
        `/projects/${project.id}/merge_requests`,
        {
          method: "POST",
          body: JSON.stringify({
            title: prInfo.title,
            description: prInfo.body,
            source_branch: prInfo.sourceBranch,
            target_branch: targetBranch,
            remove_source_branch: false,
            ...(labels.length > 0 ? { labels: labels.join(",") } : {}),
          }),
        },
        { shouldRetry: () => !prInfo.isCancelled?.() },
      );

      if (!response.ok) {
        if ([400, 409, 422].includes(response.status)) {
          const existing = await this.findExistingMergeRequest(
            project.id,
            prInfo.sourceBranch,
            targetBranch,
          );
          if (existing) {
            await this.addLabels(project.id, existing, labels, warnings);
            return {
              ...this.successResult(project, existing, true, warnings),
              ...(await this.publishArtifacts(prInfo, project, existing, warnings)),
            };
          }
        }
        // Validation errors and an unknown project fail the same way on every
        // run. 409 is GitLab's "a merge request for this branch already exists":
        // finding none above may be a race with its creation or closing, so it
        // stays retryable, as do 401/403/429/5xx (tokens, rate limits, outages).
        const permanent = [400, 404, 422].includes(response.status);
        return {
          success: false,
          ...(permanent ? { permanent: true } : {}),
          message: `GitLab MR creation failed: ${await this.errorMessage(response)}`,
          warnings,
        };
      }

      const mergeRequest = bodyParser(
        createdMergeRequestSchema,
        "merge request creation",
      )(await response.json());
      return {
        ...this.successResult(project, mergeRequest, false, warnings),
        ...(await this.publishArtifacts(prInfo, project, mergeRequest, warnings)),
      };
    } catch (error) {
      return {
        success: false,
        ...(error instanceof PermanentMergeRequestError ? { permanent: true } : {}),
        message: `GitLab MR creation failed: ${(error as Error).message}`,
        warnings,
      };
    }
  }

  /** Managed artifact note; failures stay advisory and never undo MR creation. */
  private async publishArtifacts(
    prInfo: PRInfo,
    project: GitLabProject,
    mergeRequest: GitLabCreatedMergeRequest,
    warnings: string[],
  ): Promise<Partial<PRResult>> {
    if (!prInfo.artifactComment) return {};
    if (mergeRequest.iid === undefined) {
      this.warn(warnings, "GitLab returned no merge request IID; artifacts were not published");
      return {};
    }
    const artifactPublication = await upsertArtifactNote({
      api: new GitLabApi({
        token: this.token,
        instanceUrl: this.baseUrl,
        caFile: this.caFile,
        proxy: this.proxy,
      }),
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      webUrl: mergeRequest.web_url,
      body: prInfo.artifactComment,
    });
    if (artifactPublication.status === "failed")
      this.warn(warnings, artifactPublication.message ?? "Artifact publication failed");
    return { artifactPublication };
  }

  private async request(
    path: string,
    init: RequestInit = {},
    retry?: { shouldRetry?: () => boolean },
  ): Promise<Response> {
    const requestInit = {
      ...init,
      headers: {
        "PRIVATE-TOKEN": this.token,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...init.headers,
      },
      ...(this.ca ? { tls: { ca: this.ca } } : {}),
      ...(this.proxy ? { proxy: this.proxy } : {}),
    } as RequestInit;
    return await Utils.fetchWithRetry(`${this.apiUrl}${path}`, requestInit, retry);
  }

  private async resolveProject(projectPath: string): Promise<GitLabProject> {
    const response = await this.request(`/projects/${encodeURIComponent(projectPath)}`);
    if (!response.ok) {
      const message = `project lookup failed: ${await this.errorMessage(response)}`;
      // GitLab answers 404 for a project that is absent or hidden from the token.
      if (response.status === 404) throw new PermanentMergeRequestError(message);
      throw new Error(message);
    }
    return bodyParser(projectSchema, "project lookup")(await response.json());
  }

  private async requireBranch(
    projectId: number,
    branch: string,
    role: "source" | "target",
  ): Promise<void> {
    const response = await this.request(
      `/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`,
    );
    if (!response.ok) {
      const message = `${role} branch '${branch}' was not found or is inaccessible`;
      // A missing target needs a person. A missing source does not: the re-run
      // pushes a branch of its own.
      if (role === "target" && response.status === 404) {
        throw new PermanentMergeRequestError(message);
      }
      throw new Error(message);
    }
  }

  private async filterExistingLabels(
    projectId: number,
    requested: string[],
    warnings: string[],
  ): Promise<string[]> {
    if (requested.length === 0) return [];
    try {
      const existing = new Map<string, string>();
      let page = 1;
      for (let pagesRead = 0; pagesRead < 100; pagesRead++) {
        const response = await this.request(
          `/projects/${projectId}/labels?per_page=100&page=${page}`,
        );
        if (!response.ok) throw new Error(await this.errorMessage(response));
        const labels = bodyParser(pageOf(labelSchema), "project labels")(await response.json());
        for (const label of labels.items) existing.set(label.name.toLowerCase(), label.name);
        const nextPage =
          response.headers.get("x-next-page") ||
          this.nextPageFromLink(response.headers.get("link"));
        if (!nextPage) break;
        const parsed = Number.parseInt(nextPage, 10);
        if (!Number.isInteger(parsed) || parsed <= page) break;
        page = parsed;
      }

      const found: string[] = [];
      const missing: string[] = [];
      for (const label of requested) {
        const canonical = existing.get(label.toLowerCase());
        if (canonical) found.push(canonical);
        else missing.push(label);
      }
      if (missing.length > 0) {
        this.warn(warnings, `GitLab labels do not exist and were skipped: ${missing.join(", ")}`);
      }
      return found;
    } catch (error) {
      this.warn(
        warnings,
        `Could not verify GitLab labels; no labels were applied: ${(error as Error).message}`,
      );
      return [];
    }
  }

  private nextPageFromLink(link: string | null): string | null {
    if (!link) return null;
    const next = link.split(",").find((entry) => /rel="?next"?/i.test(entry));
    const target = next?.match(/<([^>]+)>/)?.[1];
    if (!target) return null;
    try {
      return new URL(target).searchParams.get("page");
    } catch {
      return null;
    }
  }

  private async findExistingMergeRequest(
    projectId: number,
    sourceBranch: string,
    targetBranch: string,
  ): Promise<GitLabCreatedMergeRequest | null> {
    try {
      const params = new URLSearchParams({
        state: "opened",
        source_branch: sourceBranch,
        target_branch: targetBranch,
        scope: "all",
        per_page: "100",
      });
      const response = await this.request(`/projects/${projectId}/merge_requests?${params}`);
      if (!response.ok) return null;
      const mergeRequests = bodyParser(
        listOf(createdMergeRequestSchema),
        "merge request lookup",
      )(await response.json());
      return (
        mergeRequests.find(
          (mergeRequest) =>
            mergeRequest.source_project_id === projectId &&
            mergeRequest.target_project_id === projectId &&
            mergeRequest.source_branch === sourceBranch &&
            mergeRequest.target_branch === targetBranch,
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  private async addLabels(
    projectId: number,
    mergeRequest: GitLabCreatedMergeRequest,
    labels: string[],
    warnings: string[],
  ): Promise<void> {
    const applied = new Set((mergeRequest.labels ?? []).map((label) => label.toLowerCase()));
    const missing = labels.filter((label) => !applied.has(label.toLowerCase()));
    if (missing.length === 0) return;
    if (mergeRequest.iid === undefined) {
      this.warn(warnings, "GitLab returned no merge request IID; labels were not applied");
      return;
    }
    try {
      const response = await this.request(
        `/projects/${projectId}/merge_requests/${mergeRequest.iid}`,
        { method: "PUT", body: JSON.stringify({ add_labels: missing.join(",") }) },
      );
      if (!response.ok) throw new Error(await this.errorMessage(response));
    } catch (error) {
      this.warn(
        warnings,
        `Could not label GitLab MR !${mergeRequest.iid}: ${(error as Error).message}`,
      );
    }
  }

  private async checkVersion(warnings: string[]): Promise<void> {
    if (this.baseUrl === "https://gitlab.com") return;
    try {
      const response = await this.request("/version");
      if (!response.ok) throw new Error(await this.errorMessage(response));
      const data = bodyParser(versionSchema, "/version")(await response.json());
      if (data.version && !data.version.startsWith(`${VALIDATED_GITLAB_VERSION}.`)) {
        this.warn(
          warnings,
          `GitLab ${data.version} is outside the validated ${VALIDATED_GITLAB_VERSION}.x release; continuing best-effort`,
        );
      }
    } catch (error) {
      this.warn(warnings, `Could not verify the GitLab version: ${(error as Error).message}`);
    }
  }

  private successResult(
    project: GitLabProject,
    mergeRequest: GitLabCreatedMergeRequest,
    existing: boolean,
    warnings: string[],
  ): PRResult {
    return {
      success: true,
      url: mergeRequest.web_url ?? undefined,
      message: `Merge request ${existing ? "already exists" : "created successfully"}: ${mergeRequest.web_url}`,
      ...(mergeRequest.iid === undefined
        ? {}
        : {
            changeRequest: {
              provider: "gitlab",
              instanceUrl: this.baseUrl,
              projectId: String(project.id),
              projectPath: project.path_with_namespace,
              number: mergeRequest.iid,
              // The identity requires a string; the IID still identifies the MR.
              webUrl: mergeRequest.web_url ?? "",
            },
          }),
      warnings,
    };
  }

  private async errorMessage(response: Response): Promise<string> {
    const body: unknown = await response.json().catch(() => null);
    return errorDetailOf(body) ?? `${response.status} ${response.statusText}`.trim();
  }

  private warn(warnings: string[], message: string): void {
    warnings.push(message);
    console.warn(`⚠️  ${message}`);
  }
}
