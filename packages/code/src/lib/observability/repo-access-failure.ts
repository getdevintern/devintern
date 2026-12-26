/**
 * Wording of a failed GitHub repository access probe in `worker doctor`. A
 * configured `GITHUB_TOKEN` is fixed by granting the token more access; a
 * "Sign in with GitHub" token is fixed on the DevIntern AI App's installation.
 * Git over SSH uses neither, so its failures are fixed on the SSH side.
 */

import {
  explicitGitHubToken,
  githubTokenGrantHint,
  resolveGitHubAuth,
} from "@devintern/task-trackers";

import { resolveWorkspaceDir } from "@devintern/workspace";

import { GITHUB_APP_INSTALL_URL } from "../code-host/github/app-setup";
import { installationAccessFix } from "../code-host/github/installation-access";
import type { RepoOwnerType } from "../code-host/github/installation-access";
import { commandFlags } from "./github-credential-check";

type Env = Record<string, string | undefined>;

/**
 * Present on a failure whose fix is never the token settings page: one of a
 * sign-in token, or of git over SSH with any credential.
 */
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

/** Failure wording for the credential a repository was probed with. */
export interface RepoFailureWording {
  apiRejected(status: number): RepoAccessFailure;
  /** Git was refused over HTTPS. */
  gitRefused(gitReason: string, userHelper: boolean, owner: RepoOwnerType): RepoAccessFailure;
  /** Git was refused over SSH, where the probed credential plays no part. */
  sshRefused(gitReason: string): RepoAccessFailure;
  pushDenied(cause: string, owner: RepoOwnerType): RepoAccessFailure;
  prDenied(githubReason: string, owner: RepoOwnerType): RepoAccessFailure;
}

const SSH_HOST_KEY_FAILURE = /host key verification failed/i;

/** The connection failed before GitHub could judge a key. */
const SSH_CONNECTION_FAILURE =
  /timed out|connect to host|could not resolve hostname|connection (refused|reset|closed)|network is unreachable|no route to host/i;

/** Fix for git over SSH, by what ssh reported. */
function sshFixHint(slug: string, gitReason: string): string {
  const lead =
    "This remote uses SSH, so git needs an SSH key and does not use the GitHub sign-in or GITHUB_TOKEN";
  // A changed remote is applied to the existing clone (`RepoManager.ensureBareClone`).
  const useHttps =
    `change this repository's \`remote\` in workspace.toml to https://github.com/${slug}.git, ` +
    "so DevIntern uses the GitHub sign-in or GITHUB_TOKEN (an existing clone is kept, and a running worker needs no restart)";
  if (SSH_HOST_KEY_FAILURE.test(gitReason)) {
    return (
      `${lead}. github.com's host key is not trusted yet for the user that runs the worker: ` +
      "run `ssh -T git@github.com` as that user and accept the key once its fingerprint matches the ones GitHub publishes. " +
      `Or ${useHttps}`
    );
  }
  if (SSH_CONNECTION_FAILURE.test(gitReason)) {
    return (
      `${lead}. The SSH connection failed: check that this host can reach github.com over SSH ` +
      `(\`ssh -T git@github.com\` tests it). Or ${useHttps}`
    );
  }
  return (
    `${lead}. Give the user that runs the worker an SSH key with access to ${slug} ` +
    `(\`ssh -T git@github.com\` tests it and must not ask for a passphrase). Or ${useHttps}`
  );
}

/** @param who - The credential the API check used */
function sshRefusedFailure(who: string, slug: string, gitReason: string): RepoAccessFailure {
  return {
    ok: false,
    reason: `${who} can read ${slug} through the API, but git cannot clone it (${gitReason})`,
    signInFix: { hint: sshFixHint(slug, gitReason) },
  };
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
    sshRefused: (gitReason) => sshRefusedFailure("GITHUB_TOKEN", slug, gitReason),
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
      return { ok: false, reason, signInFix: installationAccessFix(slug, owner, "sign-in") };
    },
    sshRefused: (gitReason) => sshRefusedFailure(who, slug, gitReason),
    pushDenied: (cause, owner) => ({
      ok: false,
      reason: `${who} can read ${slug} but cannot push branches or open pull requests${cause}`,
      signInFix: installationAccessFix(slug, owner, "sign-in"),
    }),
    prDenied: (githubReason, owner) => ({
      ok: false,
      reason: `${who} can push to ${slug} but cannot open pull requests (GitHub: ${githubReason})`,
      signInFix: installationAccessFix(slug, owner, "sign-in"),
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
