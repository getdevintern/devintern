/**
 * Dashboard access tokens: the `dashboard_access_tokens` table in the
 * workspace `queue.db`.
 *
 * A token is `dvi_<id>_<secret>`: `id` is a public lookup key, `secret` is 32
 * random bytes (base64url). Only `sha256(salt || secret)` with a per-token
 * random salt is stored, so the database never holds a usable token; the
 * value is shown once, by `devintern worker access token create`.
 * Verification compares digests with `timingSafeEqual` and hashes a dummy
 * when the id is unknown, so timing does not reveal which ids exist.
 */

import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { existsSync } from "fs";

import { isDashboardAccessLevel } from "../observability/dashboard-access";
import type { DashboardAccessLevel } from "../observability/dashboard-access";
import { configureSqliteConnection } from "./sqlite";
import { prepareQueueDbDirectory } from "./webhook-queue";

const TOKEN_PREFIX = "dvi";
const SECRET_BYTES = 32;
const SALT_BYTES = 16;
/** `last_used_at` is refreshed at most this often per token. */
const LAST_USED_RESOLUTION_MS = 60_000;
/** Upper bound on a label, so list output stays one line. */
export const MAX_ACCESS_TOKEN_LABEL_CHARS = 100;

/** A stored token, without its secret material. */
export interface AccessToken {
  id: string;
  label: string;
  level: DashboardAccessLevel;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

/** A newly created token: the only time the plaintext value exists. */
export interface CreatedAccessToken extends AccessToken {
  token: string;
}

/** Why {@link AccessTokenStore.verify} refused a token. */
export type AccessTokenRejection = "invalid" | "expired" | "revoked";

export type AccessTokenVerification =
  | { ok: true; token: AccessToken }
  | { ok: false; reason: AccessTokenRejection };

/** Create the token table (idempotent). */
export function initAccessTokenSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS dashboard_access_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      level TEXT NOT NULL,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      revoked_at INTEGER
    )
  `);
}

function digest(salt: string, secret: string): Buffer {
  return createHash("sha256").update(salt).update(":").update(secret).digest();
}

/** Split `dvi_<id>_<secret>`; null when the shape is wrong. */
export function parseAccessToken(value: string): { id: string; secret: string } | null {
  const match = /^dvi_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/.exec(value);
  return match ? { id: match[1], secret: match[2] } : null;
}

interface TokenRow {
  id: string;
  label: string;
  level: string;
  salt: string;
  hash: string;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

function toToken(row: TokenRow): AccessToken {
  if (!isDashboardAccessLevel(row.level)) {
    throw new Error(`access token ${row.id} has an unknown level "${row.level}"`);
  }
  return {
    id: row.id,
    label: row.label,
    level: row.level,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

/** Token status at `now`. */
export function accessTokenStatus(
  token: AccessToken,
  now: number,
): "active" | "expired" | "revoked" {
  if (token.revokedAt !== null) return "revoked";
  if (token.expiresAt !== null && token.expiresAt <= now) return "expired";
  return "active";
}

/** Constant-time digest comparison (`timingSafeEqual`, length-checked first). */
export function digestsMatch(expected: Buffer, actual: Buffer): boolean {
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Options for {@link AccessTokenStore}. */
export interface AccessTokenStoreOptions {
  readonly?: boolean;
  now?: () => number;
  /** Digest comparison (tests observe it); defaults to {@link digestsMatch}. */
  compare?: (expected: Buffer, actual: Buffer) => boolean;
}

const DUMMY_SALT = randomBytes(SALT_BYTES).toString("hex");
const DUMMY_HASH = digest(DUMMY_SALT, "x".repeat(43));

/**
 * Store over the workspace DB. Writable stores create the table; the
 * dashboard verifies through a read-only connection and opens a writable one
 * only to record use, so a dashboard GET never creates the database.
 */
export class AccessTokenStore {
  private readonly db: Database;

  constructor(
    dbPath: string,
    private readonly options: AccessTokenStoreOptions = {},
  ) {
    if (options.readonly) {
      this.db = new Database(dbPath, { readonly: true });
      configureSqliteConnection(this.db, { readonly: true });
    } else {
      prepareQueueDbDirectory(dbPath);
      this.db = new Database(dbPath);
      configureSqliteConnection(this.db);
      initAccessTokenSchema(this.db);
    }
  }

  /** Open a read-only store, or null when the DB or table does not exist yet. */
  static openForVerify(
    dbPath: string,
    options: Omit<AccessTokenStoreOptions, "readonly"> = {},
  ): AccessTokenStore | null {
    if (!existsSync(dbPath)) return null;
    const store = new AccessTokenStore(dbPath, { ...options, readonly: true });
    if (!store.hasTable()) {
      store.close();
      return null;
    }
    return store;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private hasTable(): boolean {
    return (
      this.db
        .query("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("dashboard_access_tokens") !== null
    );
  }

  /** Create a token; the returned value is the only copy of its secret. */
  create(input: {
    label: string;
    level: DashboardAccessLevel;
    expiresAt?: number | null;
  }): CreatedAccessToken {
    const id = randomBytes(6).toString("hex");
    const secret = randomBytes(SECRET_BYTES).toString("base64url");
    const salt = randomBytes(SALT_BYTES).toString("hex");
    const createdAt = this.now();
    const expiresAt = input.expiresAt ?? null;
    this.db.run(
      `INSERT INTO dashboard_access_tokens (id, label, level, salt, hash, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.label,
        input.level,
        salt,
        digest(salt, secret).toString("hex"),
        createdAt,
        expiresAt,
      ],
    );
    return {
      id,
      label: input.label,
      level: input.level,
      createdAt,
      lastUsedAt: null,
      expiresAt,
      revokedAt: null,
      token: `${TOKEN_PREFIX}_${id}_${secret}`,
    };
  }

  /** Every token, newest first. */
  list(): AccessToken[] {
    return this.db
      .query<TokenRow, []>("SELECT * FROM dashboard_access_tokens ORDER BY created_at DESC, id")
      .all()
      .map(toToken);
  }

  /** Revoke one token; null when the id is unknown. */
  revoke(id: string): { token: AccessToken; alreadyRevoked: boolean } | null {
    const row = this.findRow(id);
    if (!row) return null;
    if (row.revoked_at !== null) return { token: toToken(row), alreadyRevoked: true };
    const revokedAt = this.now();
    this.db.run("UPDATE dashboard_access_tokens SET revoked_at = ? WHERE id = ?", [revokedAt, id]);
    return { token: { ...toToken(row), revokedAt }, alreadyRevoked: false };
  }

  /**
   * Check a presented token. The digest comparison is constant-time and runs
   * even for unknown ids; expiry and revocation are reported only after the
   * secret matched.
   */
  verify(value: string): AccessTokenVerification {
    const parsed = parseAccessToken(value);
    const row = parsed ? this.findRow(parsed.id) : null;
    const expected = row ? Buffer.from(row.hash, "hex") : DUMMY_HASH;
    const actual = digest(row ? row.salt : DUMMY_SALT, parsed ? parsed.secret : value);
    const matches = (this.options.compare ?? digestsMatch)(expected, actual);
    if (!row || !matches) return { ok: false, reason: "invalid" };
    const token = toToken(row);
    const status = accessTokenStatus(token, this.now());
    if (status !== "active") return { ok: false, reason: status };
    return { ok: true, token };
  }

  /** Whether a token's `last_used_at` is stale enough to refresh. */
  needsUseRecorded(token: AccessToken): boolean {
    return token.lastUsedAt === null || this.now() - token.lastUsedAt >= LAST_USED_RESOLUTION_MS;
  }

  /** Record a successful use. */
  recordUse(id: string): void {
    this.db.run("UPDATE dashboard_access_tokens SET last_used_at = ? WHERE id = ?", [
      this.now(),
      id,
    ]);
  }

  private findRow(id: string): TokenRow | null {
    return this.db
      .query<TokenRow, [string]>("SELECT * FROM dashboard_access_tokens WHERE id = ?")
      .get(id);
  }

  close(): void {
    this.db.close();
  }
}
