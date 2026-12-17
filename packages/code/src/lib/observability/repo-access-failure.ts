/**
 * Wording of a failed GitHub repository access probe in `worker doctor`. A
 * configured `GITHUB_TOKEN` is fixed by granting the token more access; a
 * "Sign in with GitHub" token is fixed on the DevIntern AI App's installation.
 */

import {
  explicitGitHubToken,
  githubTokenGrantHint,
  resolveGitHubAuth,
} from "@devintern/task-trackers";

import { resolveWorkspaceDir } from "@devintern/workspace";

import { GITHUB_APP_INSTALL_URL } from "../code-host/github/app-setup";
import { commandFlags } from "./github-credential-check";

type Env = Record<string, string | undefined>;

/** Present on a failure of a sign-in token, whose fix is never the token settings page. */
export interface SignInRepoFix {
  hint: string;
  /** Page a person opens to fix it; absent when the fix is not on github.com. */
  url?: string;
}

/** A failed repository access probe. */
export interface RepoAccessFailure {
  ok: false;
  reason: string;
  signInFix?: SignInRepoFix;
}

/** What `GET /repos/{slug}` says about the repository owner. */
export type RepoOwnerType = "Organization" | "User" | undefined;

/** Failure wording for the credential a repository was probed with. */
export interface RepoFailureWording {
  apiRejected(status: number): RepoAccessFailure;
  gitRefused(gitReason: string, userHelper: boolean, owner: RepoOwnerType): RepoAccessFailure;
  pushDenied(cause: string, owner: RepoOwnerType): RepoAccessFailure;
  prDenied(githubReason: string, owner: RepoOwnerType): RepoAccessFailure;
}

function configuredTokenWording(slug: string): RepoFailureWording {
  return {
    apiRejected: (status) => ({
      ok: false,
      reason: `GitHub API ${status} for ${slug}${
        status === 404 ? " (missing or not visible to GITHUB_TOKEN)" : ""
      }`,
    }),
    gitRefused: (gitReason, userHelper) => {
      const fix = userHelper
        ? "A git credential helper configured for github.com takes precedence over GITHUB_TOKEN: sign it in again (for example `gh auth login`), or remove it so DevIntern uses GITHUB_TOKEN"
        : `Git used GITHUB_TOKEN and was refused. ${githubTokenGrantHint(slug)}`;
      return {
        ok: false,
        reason: `GITHUB_TOKEN can read ${slug} through the API, but git cannot clone it (${gitReason}). ${fix}`,
      };
    },
    pushDenied: (cause) => ({
      ok: false,
      reason: `GITHUB_TOKEN can read ${slug} but cannot push branches or open pull requests${cause}`,
    }),
    prDenied: (githubReason) => ({
      ok: false,
      reason:
        `GITHUB_TOKEN can push to ${slug} but cannot open pull requests (GitHub: ${githubReason}). ` +
        `Grant Pull requests: Read and write. ${githubTokenGrantHint(slug)}`,
    }),
  };
}

/** Where the owner's App installations are approved and configured. */
function installationSettings(slug: string, owner: RepoOwnerType): SignInRepoFix {
  const login = slug.split("/")[0];
  if (owner === "Organization") {
    const url = `https://github.com/organizations/${login}/settings/installations`;
    return {
      url,
      hint: `The DevIntern AI App installation for ${login} has not approved the App's current permissions, or your GitHub user lacks access to ${slug}. An owner of ${login} must approve the permissions at ${url}`,
    };
  }
  const url = "https://github.com/settings/installations";
  return {
    url,
    hint: `The DevIntern AI App installation for ${login} has not approved the App's current permissions, or your GitHub user lacks access to ${slug}. ${login} must approve the permissions at ${url} (for an organization, an organization owner approves them in its settings)`,
  };
}

/** @param flags - ` --team …` / ` --workspace …` of the stored connection that was probed */
function signInWording(slug: string, login: string | undefined, flags: string): RepoFailureWording {
  const who = `the GitHub sign-in (DevIntern AI${login ? `, ${login}` : ""})`;
  return {
    apiRejected: (status) => {
      if (status === 404) {
        return {
          ok: false,
          reason: `GitHub API 404 for ${slug} (missing or not visible to ${who})`,
          signInFix: {
            url: GITHUB_APP_INSTALL_URL,
            hint: `The DevIntern AI App is not installed on ${slug}. Install it, or add the repository to the installation, at ${GITHUB_APP_INSTALL_URL} (and check the remote URL)`,
          },
        };
      }
      return {
        ok: false,
        reason: `GitHub API ${status} for ${slug} with ${who}`,
        signInFix: {
          hint:
            status === 401
              ? `Run \`devintern worker connect github --reauthorize${flags}\` to sign in again`
              : `Check the remote URL and that ${who} can read ${slug}`,
        },
      };
    },
    gitRefused: (gitReason, userHelper, owner) => {
      const reason = `${who} can read ${slug} through the API, but git cannot clone it (${gitReason})`;
      if (userHelper) {
        return {
          ok: false,
          reason,
          signInFix: {
            hint: "A git credential helper configured for github.com takes precedence over the GitHub sign-in: sign it in again (for example `gh auth login`), or remove it so DevIntern uses the GitHub sign-in",
          },
        };
      }
      return { ok: false, reason, signInFix: installationSettings(slug, owner) };
    },
    pushDenied: (cause, owner) => ({
      ok: false,
      reason: `${who} can read ${slug} but cannot push branches or open pull requests${cause}`,
      signInFix: installationSettings(slug, owner),
    }),
    prDenied: (githubReason, owner) => ({
      ok: false,
      reason: `${who} can push to ${slug} but cannot open pull requests (GitHub: ${githubReason})`,
      signInFix: installationSettings(slug, owner),
    }),
  };
}

/**
 * Wording for the credential in `env`, the environment the probe ran with
 * (after `githubTokenEnv`). A token DevIntern injected from the stored
 * connection is not an explicit `GITHUB_TOKEN`.
 */
export function repoFailureWording(slug: string, env: Env): RepoFailureWording {
  if (explicitGitHubToken(env)) return configuredTokenWording(slug);
  // Read after token resolution, which backfills the login.
  const auth = resolveGitHubAuth(env);
  if (auth?.kind !== "oauth") return signInWording(slug, undefined, "");
  const { workspaceDir = resolveWorkspaceDir(), team } = auth.scope;
  return signInWording(slug, auth.credential.login, commandFlags(workspaceDir, team));
}
