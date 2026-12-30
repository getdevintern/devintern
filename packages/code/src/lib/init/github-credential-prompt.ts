/**
 * The GitHub Issues part of `worker init`'s credential questions: "Sign in
 * with GitHub" or a token. The sign-in itself is injected
 * (`worker-init-github-signin.ts`), so `wizard.ts` can use this without an
 * import cycle.
 */

/**
 * Offers "Sign in with GitHub" and runs it when chosen. Resolves to `oauth`
 * when the workspace signs in with GitHub, `token` when the token questions
 * should be asked, or `paste` when they should be asked without offering the
 * GitHub CLI token (a revoked sign-in must not turn into another account).
 */
export type GitHubWizardConnect = () => Promise<GitHubCredentialChoice>;

/** `later`: the sign-in was skipped and GitHub access is left for after setup. */
export type GitHubCredentialChoice = "oauth" | "token" | "paste" | "later";

/** Whether GitHub signs in, now or after setup, so no token is asked for or checked. */
export function usesGitHubSignIn(choice: GitHubCredentialChoice): boolean {
  return choice === "oauth" || choice === "later";
}

/**
 * Ask how to connect GitHub Issues. With the sign-in as the credential (now or
 * after setup) only the repository is left to ask.
 *
 * @param askRest - Asks what is left without a token
 * @returns `oauth` or `later` when nothing else needs asking, else how to ask for the token
 */
export async function askGitHubCredential(
  github: GitHubWizardConnect,
  askRest: () => Promise<void>,
): Promise<GitHubCredentialChoice> {
  if (process.env.GITHUB_TOKEN) return "token";
  const choice = await github();
  if (usesGitHubSignIn(choice)) await askRest();
  return choice;
}
