/** The GitHub token for reading one repository, or why there is none. */

import { GitHubReauthRequiredError } from "@devintern/task-trackers";

import { ChangeDiffHostError } from "../change-diff";
import { GitHubAppAuth } from "./app-auth";
import { resolveGitHubAuthForApi } from "./auth";

/** Why something cannot be read with this configuration, in words for a person. */
export interface Unavailable {
  reason: string;
}

/**
 * `GITHUB_TOKEN`, else the stored OAuth connection, else the GitHub App.
 *
 * @param repo - `owner/repo`
 * @throws {ChangeDiffHostError} When a configured credential yields no token
 */
export async function gitHubRepoToken(
  env: Record<string, string | undefined>,
  repo: string,
): Promise<string | Unavailable> {
  const auth = resolveGitHubAuthForApi(env);
  if (auth?.kind === "token") return auth.token;
  if (auth) {
    try {
      return await auth.getToken();
    } catch (error) {
      if (error instanceof GitHubReauthRequiredError) return { reason: error.message };
      throw new ChangeDiffHostError("Could not get a GitHub token for this repository.");
    }
  }
  const app = GitHubAppAuth.fromEnvironment(env);
  const [owner, name] = repo.split("/");
  if (!app || !owner || !name) {
    return { reason: "No GitHub token or GitHub App is configured for this repository." };
  }
  try {
    return await app.getTokenForRepository(owner, name);
  } catch {
    throw new ChangeDiffHostError("GitHub App authentication failed for this repository.");
  }
}
