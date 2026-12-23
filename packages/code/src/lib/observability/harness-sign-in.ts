/**
 * The sign-in half of the harness check: is an installed agent CLI of the chain
 * signed in, in the environment its task subprocess sees?
 *
 * Only a definite "signed out" changes the check. It is `action` when no entry
 * of the chain is usable, `warn` when another entry can take over, and `warn`
 * when this process may not see the login at all (it runs in a sandbox).
 */

import type { HarnessChainEntry } from "@devintern/agent-harness";

import { SIGN_IN_AGENTS, probeSignIn } from "../agent/agent-sign-in";
import type { SignInAgent, SignInCache, SignInDeps } from "../agent/agent-sign-in";
import type { ReadinessCheck } from "./readiness";

type Env = Record<string, string | undefined>;

export interface HarnessSignInContext {
  deps: SignInDeps;
  /** This process may not see the agent's login, so "signed out" cannot be trusted. */
  loginHidden: boolean;
  cache: SignInCache;
}

export type SignInVerdict = Pick<ReadinessCheck, "status" | "detail" | "hint" | "signedOut">;

function howToSignIn(agent: SignInAgent): string {
  const token =
    agent.name === "claude-code"
      ? ", or run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN in the workspace .env"
      : "";
  return `Sign in as the user the worker runs as: ${agent.signInHow}${token}`;
}

/**
 * @param entries - The installed chain entries, primary first.
 * @returns undefined when no entry is definitely signed out.
 */
export async function signInVerdict(
  entries: readonly HarnessChainEntry[],
  env: Env,
  context: HarnessSignInContext,
): Promise<SignInVerdict | undefined> {
  const signedOut: SignInAgent[] = [];
  for (const entry of entries) {
    const agent = SIGN_IN_AGENTS.find((candidate) => candidate.name === entry.name);
    if (!agent) continue;
    const answer = await probeSignIn(agent, entry.path, env, context.deps, context.cache);
    if (answer === "not-signed-in") signedOut.push(agent);
  }
  const first = signedOut[0];
  if (!first) return undefined;
  const names = signedOut.map((agent) => agent.name).join(", ");
  if (context.loginHidden) {
    return {
      status: "warn",
      detail: `${names}: cannot verify the sign-in from this sandbox (it may hide the login)`,
      hint: "Run `devintern worker doctor` on the host, outside the sandbox, to verify",
    };
  }
  const hint = signedOut.map(howToSignIn).join("; ");
  if (signedOut.length < entries.length) {
    return { status: "warn", detail: `${names}: not signed in; failover cannot use it`, hint };
  }
  return {
    status: "action",
    detail: `${names}: installed but not signed in`,
    hint,
    signedOut: { name: first.name, displayName: first.displayName },
  };
}
