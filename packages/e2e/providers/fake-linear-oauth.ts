/**
 * The relay's Linear OAuth actions, as a `FakeRelayOptions.connectActions`
 * handler: `linear-oauth-start`, `-poll`, `-token`, `-refresh`, and
 * `register-linear-app`.
 *
 * Tokens behave like Linear's: the exchange checks the PKCE verifier, every
 * refresh rotates both tokens, and a spent or revoked refresh token answers
 * `400 invalid_grant`. Pair {@link FakeLinearOAuth.bearer} with
 * `FakeLinearOptions.oauthToken` so the GraphQL fake accepts only the current
 * access token.
 */

import { createHash, randomUUID } from "node:crypto";

/** Access token lifetime the relay reports, as Linear does (24 hours). */
export const FAKE_LINEAR_EXPIRES_IN_SECONDS = 86_399;

export interface FakeLinearTokenPair {
  accessToken: string;
  refreshToken: string;
}

type Answer = { status?: number; body: unknown };

const SCOPES = "read write app:assignable app:mentionable";

function newPair(): FakeLinearTokenPair {
  return {
    accessToken: `e2e-linear-access-${randomUUID()}`,
    refreshToken: `e2e-linear-refresh-${randomUUID()}`,
  };
}

export class FakeLinearOAuth {
  /** Every Linear action received, in order, with its full request body. */
  readonly relayActions: Array<Record<string, unknown>> = [];
  /** Every pair ever issued, oldest first; the last one is current. */
  readonly issued: FakeLinearTokenPair[] = [newPair()];
  readonly code = `e2e-linear-code-${randomUUID()}`;

  private approved = false;
  private revoked = false;
  private accessExpired = false;
  private codeChallenge: string | undefined;
  private state: string | undefined;

  get current(): FakeLinearTokenPair {
    return this.issued.at(-1)!;
  }

  /** The access token the GraphQL API accepts now; empty once it expired. */
  bearer = (): string => (this.accessExpired ? "" : this.current.accessToken);

  /** A workspace admin approved the authorization in the browser. */
  approve(): void {
    this.approved = true;
  }

  /** The current access token reached its expiry; only a refresh helps. */
  expireAccessToken(): void {
    this.accessExpired = true;
  }

  /** The admin removed the app: the grant and its tokens stop working. */
  revoke(): void {
    this.revoked = true;
    this.accessExpired = true;
  }

  /** The requests received for one action, oldest first. */
  requests(action: string): Array<Record<string, unknown>> {
    return this.relayActions.filter((body) => body.action === action);
  }

  /** `FakeRelayOptions.connectActions`: the relay's answer to one Linear action. */
  relayAction = (action: string, body: Record<string, unknown>): Answer | undefined => {
    if (!action.startsWith("linear-oauth-") && action !== "register-linear-app") return undefined;
    this.relayActions.push({ ...body, action });
    switch (action) {
      case "linear-oauth-start":
        this.state = String(body.state);
        this.codeChallenge = String(body.codeChallenge);
        return {
          body: {
            authorizeUrl: `https://linear.app/oauth/authorize?client_id=e2e-client&state=${this.state}`,
            clientId: "e2e-linear-client",
            redirectUri: "https://relay.e2e.invalid/v1/linear/callback",
            expiresAt: Date.now() + 900_000,
          },
        };
      case "linear-oauth-poll":
        return {
          body: this.approved ? { status: "authorized", code: this.code } : { status: "pending" },
        };
      case "linear-oauth-token":
        return this.exchange(body);
      case "linear-oauth-refresh":
        return this.refresh(body);
      case "register-linear-app":
        if (body.accessToken !== this.bearer()) {
          return { status: 401, body: { error: "invalid Linear token" } };
        }
        return {
          body: {
            organizationId: "e2e-org",
            registrations: [{ kind: "source", key: "linear", createdAt: 1, lastEventAt: null }],
          },
        };
      default:
        return undefined;
    }
  };

  private exchange(body: Record<string, unknown>): Answer {
    const challenge = createHash("sha256").update(String(body.codeVerifier)).digest("base64url");
    if (!this.approved || body.state !== this.state || challenge !== this.codeChallenge) {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    return this.tokens();
  }

  private refresh(body: Record<string, unknown>): Answer {
    if (this.revoked || body.refreshToken !== this.current.refreshToken) {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    this.issued.push(newPair());
    this.accessExpired = false;
    return this.tokens();
  }

  private tokens(): Answer {
    return {
      body: { ...this.current, expiresIn: FAKE_LINEAR_EXPIRES_IN_SECONDS, scope: SCOPES },
    };
  }
}
