/**
 * Pins the hosted relay's `githubUserTokens` answer to "no". Without it, every
 * test that runs `worker doctor` or `worker init` with no GITHUB_TOKEN would
 * ask relay.devintern.com whether to offer "Sign in with GitHub". Tests of
 * that offer use their own relay URL or inject the answer.
 */

import { markGitHubOAuthSupport } from "../../src/lib/relay/github-oauth";
import { DEFAULT_RELAY_URL } from "../../src/lib/relay/state";

markGitHubOAuthSupport(DEFAULT_RELAY_URL, "no");
