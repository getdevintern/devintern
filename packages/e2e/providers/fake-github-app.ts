/**
 * A customer-owned GitHub App for the offline GitHub fakes.
 *
 * Set it as {@link FakeGitHubPulls.app} on any pull-request fake. It then
 * answers the three App endpoints, and decides which credential each endpoint
 * accepts, as GitHub does:
 *
 * - `GET /app`, `GET /repos/:owner/:repo/installation` and
 *   `POST /app/installations/:id/access_tokens` accept only an App JWT: RS256,
 *   signed with this App's key, `iss` the App id, `iat` not in the future, and
 *   `exp` in the future by at most 10 minutes.
 * - Every other endpoint accepts only an installation token issued here. A
 *   personal token or a JWT answers 401.
 *
 * The RSA key pair is generated per instance and every exchange issues a new
 * token. {@link calls} records which kind of credential each request carried,
 * never its value.
 */

import { generateKeyPairSync, randomInt, verify } from "node:crypto";

/** GitHub rejects a JWT that expires more than 10 minutes from now. */
const MAX_JWT_LIFETIME_SECONDS = 10 * 60;
const INSTALLATION_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
/** A full line of the PEM body: long enough to identify the key anywhere. */
const PEM_BODY_LINE = /^[A-Za-z0-9+/]{64}$/;

interface AppJwtClaims {
  iss: string | number;
  iat: number;
  exp: number;
}

interface AppCall {
  method: string;
  path: string;
  credential: "app-jwt" | "installation-token" | "other";
}

export class FakeGitHubApp {
  readonly id = randomInt(100_000, 1_000_000);
  readonly slug = "e2e-review-app";
  readonly installationId = randomInt(1_000_000, 10_000_000);
  /** PEM private key, PKCS#1 like the file GitHub lets the owner download. */
  readonly privateKey: string;
  /** Whether the App is installed on the repository; otherwise the lookup answers 404. */
  installed = true;
  /** Every request the fake received, including those it refused. */
  readonly calls: AppCall[] = [];
  /** Claims of every JWT accepted, in request order. */
  readonly acceptedClaims: AppJwtClaims[] = [];
  private readonly publicKey: string;
  private readonly issuedTokens: string[] = [];
  private readonly seenJwts = new Set<string>();

  constructor() {
    const pair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
  }

  /** Login of the App's bot user. */
  get botLogin(): string {
    return `${this.slug}[bot]`;
  }

  /** The private key as `GITHUB_APP_PRIVATE_KEY_BASE64` carries it. */
  get privateKeyBase64(): string {
    return Buffer.from(this.privateKey).toString("base64");
  }

  /** `METHOD path` of the requests that carried this kind of credential. */
  callsWith(credential: AppCall["credential"]): string[] {
    return this.calls
      .filter((call) => call.credential === credential)
      .map((call) => `${call.method} ${call.path}`);
  }

  /** Credentials that must not leak: the key in both forms, and every JWT and issued token. */
  secrets(): string[] {
    return [
      ...this.privateKey.split("\n").filter((line) => PEM_BODY_LINE.test(line)),
      this.privateKeyBase64,
      ...this.seenJwts,
      ...this.issuedTokens,
    ];
  }

  /**
   * Answer an App endpoint, or refuse a request with the wrong credential.
   * `undefined` means the request carries a valid installation token and the
   * repository fake should answer it.
   */
  answer(request: Request, repository: string): Response | undefined {
    const { method } = request;
    const path = new URL(request.url).pathname;
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    const isJwt = bearer.split(".").length === 3;
    const isInstallationToken = this.issuedTokens.includes(bearer);
    if (isJwt) this.seenJwts.add(bearer);
    this.calls.push({
      method,
      path,
      credential: isJwt ? "app-jwt" : isInstallationToken ? "installation-token" : "other",
    });

    const lookup = `/repos/${repository}/installation`;
    if (path !== "/app" && !path.startsWith("/app/") && path !== lookup) {
      return isInstallationToken ? undefined : unauthorized("Bad credentials");
    }
    const claims = this.verifyJwt(bearer);
    if (typeof claims === "string") return unauthorized(claims);
    this.acceptedClaims.push(claims);

    if (method === "GET" && path === "/app") {
      return Response.json({ id: this.id, slug: this.slug, name: "E2E Review App" });
    }
    if (method === "GET" && path === lookup && this.installed) {
      return Response.json({ id: this.installationId, app_id: this.id, app_slug: this.slug });
    }
    const exchange = `/app/installations/${this.installationId}/access_tokens`;
    if (method === "POST" && path === exchange && this.installed) return this.issueToken();
    return Response.json({ message: "Not Found" }, { status: 404 });
  }

  private issueToken(): Response {
    const token = `ghs_e2e_${crypto.randomUUID().replace(/-/g, "")}`;
    this.issuedTokens.push(token);
    const expiresAt = new Date(Date.now() + INSTALLATION_TOKEN_LIFETIME_MS);
    return Response.json({ token, expires_at: expiresAt.toISOString() }, { status: 201 });
  }

  /** The claims of a valid App JWT, or why it is refused. */
  private verifyJwt(jwt: string): AppJwtClaims | string {
    const [header = "", payload = "", signature = ""] = jwt.split(".");
    let claims: AppJwtClaims;
    try {
      const { alg } = decodeSegment(header) as { alg?: unknown };
      const signed = Buffer.from(`${header}.${payload}`);
      const valid = verify(
        "RSA-SHA256",
        signed,
        this.publicKey,
        Buffer.from(signature, "base64url"),
      );
      if (alg !== "RS256" || !valid) return "A JSON web token could not be decoded";
      claims = decodeSegment(payload) as AppJwtClaims;
    } catch {
      return "A JSON web token could not be decoded";
    }
    const now = Math.floor(Date.now() / 1000);
    if (String(claims.iss) !== String(this.id)) return "'Issuer' claim ('iss') is not this App";
    if (!(claims.iat <= now)) return "'Issued at' claim ('iat') must be in the past";
    if (!(claims.exp > now)) return "'Expiration time' claim ('exp') must be in the future";
    if (claims.exp > now + MAX_JWT_LIFETIME_SECONDS) {
      return "'Expiration time' claim ('exp') is too far in the future";
    }
    return claims;
  }
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function unauthorized(message: string): Response {
  return Response.json({ message }, { status: 401 });
}
