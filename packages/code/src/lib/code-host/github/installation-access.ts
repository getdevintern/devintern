/**
 * How to fix a GitHub App installation that refuses access to a repository.
 * Shared by `worker doctor` and pull-request creation, so both name the same
 * cause and the same page.
 */

/** What `GET /repos/{slug}` says about the repository owner. */
export type RepoOwnerType = "Organization" | "User" | undefined;

/**
 * App credential that was refused: `sign-in` is a user token of the hosted
 * DevIntern AI App; `installation` is an installation token of the customer's
 * own App, where no GitHub user is involved.
 */
export type GitHubAppCredential = "sign-in" | "installation";

/** Where the owner's App installations are approved and configured. */
export function installationAccessFix(
  slug: string,
  owner: RepoOwnerType,
  credential: GitHubAppCredential,
): { hint: string; url: string } {
  const login = slug.split("/")[0];
  const cause =
    credential === "sign-in"
      ? `The DevIntern AI App installation for ${login} has not approved the App's current permissions, or your GitHub user lacks access to ${slug}`
      : `The GitHub App installation for ${login} has not approved the App's current permissions, or does not include ${slug}`;
  if (owner === "Organization") {
    const url = `https://github.com/organizations/${login}/settings/installations`;
    return { url, hint: `${cause}. An owner of ${login} must approve the permissions at ${url}` };
  }
  const url = "https://github.com/settings/installations";
  return {
    url,
    hint: `${cause}. ${login} must approve the permissions at ${url} (for an organization, an organization owner approves them in its settings)`,
  };
}
