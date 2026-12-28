import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  classifyLevel,
  extractTaskKey,
  parseTimestampPrefix,
  readWorkerLogs,
  redactSecrets,
  stripAnsi,
} from "../src/lib/observability/worker-logs";

describe("worker log parsing", () => {
  test("stripAnsi removes color/cursor codes and carriage returns", () => {
    expect(stripAnsi("\x1b[31m❌ Failed\x1b[0m\r\nnext")).toBe("❌ Failed\nnext");
    // Bracketed text without a real escape prefix must survive.
    expect(stripAnsi("[plain] [0m [info]")).toBe("[plain] [0m [info]");
  });

  test("parseTimestampPrefix reads ISO prefixes and rejects bare dates/none", () => {
    const zulu = parseTimestampPrefix("2026-08-27T12:34:56.789Z hello world");
    expect(zulu?.timestampMs).toBe(Date.parse("2026-08-27T12:34:56.789Z"));
    expect(zulu?.rest).toBe("hello world");

    const offset = parseTimestampPrefix("2026-08-27 12:34:56 +0200 boot");
    expect(offset?.rest).toBe("boot");
    expect(offset?.timestampMs).toBe(Date.parse("2026-08-27T12:34:56+02:00"));

    // Bare dates are not trusted as timestamps.
    expect(parseTimestampPrefix("2026-08-27 something happened")).toBeNull();
    expect(parseTimestampPrefix("plain line")).toBeNull();
  });

  test("classifyLevel prefers explicit markers over the stream default", () => {
    expect(classifyLevel("out", "❌ boom")).toBe("error");
    expect(classifyLevel("err", "⚠️  careful")).toBe("warn");
    expect(classifyLevel("out", "ALL CAPS ERROR TEXT")).toBe("error");
    expect(classifyLevel("err", "console.error output")).toBe("error");
    expect(classifyLevel("out", "polling jira")).toBe("info");
    expect(classifyLevel("out", "Error: request failed")).toBe("error");
    expect(classifyLevel("out", "it ended with an error.")).toBe("info");
    expect(classifyLevel("out", "[WARN] slow poll")).toBe("warn");
    expect(
      classifyLevel(
        "out",
        "🏗️  [fleet] /home/u/.devintern/error-fixes/sentry-demo-DEMO-1.md → demo (/w/demo/error-fixes-demo-1)",
      ),
    ).toBe("info");
    expect(classifyLevel("out", "[error-monitor] polling sentry")).toBe("info");
    expect(classifyLevel("out", "editing src/error.ts and warn-banner.tsx")).toBe("info");
  });

  test("classifyLevel ignores severity words in free text", () => {
    const merged =
      "[auto-merge https://github.com/acme/api/pull/12] 🔀 Merged: agent review: " +
      "Only the error text for blank-body HTTP failures changes";
    expect(classifyLevel("out", merged)).toBe("info");
    expect(
      classifyLevel(
        "out",
        "🔀 [poll:auto-merge] acme/api#12 merged: agent review: ... and the unknown-task error.",
      ),
    ).toBe("info");
    expect(
      classifyLevel(
        "out",
        "📌 [errors:sentry:demo] demo DEMO-1M picked up (9 occurrences): Error: Linear API error (403):",
      ),
    ).toBe("info");
    const unreadable =
      "⚠️  [errors:sentry:demo] source is unreadable: Sentry API error (HTTP 500) for https://sentry.io/...";
    expect(classifyLevel("out", unreadable)).toBe("warn");
    expect(classifyLevel("err", unreadable)).toBe("warn");
    const failed = "❌ Agent failed to complete successfully: exited with code 1";
    expect(classifyLevel("out", failed)).toBe("error");
    expect(classifyLevel("err", failed)).toBe("error");
  });

  test("classifyLevel reads a severity word that opens the message", () => {
    expect(classifyLevel("out", "ERROR something")).toBe("error");
    expect(classifyLevel("out", "[poll:jira] Error: request failed")).toBe("error");
    expect(classifyLevel("out", "[ERROR] request failed")).toBe("error");
    expect(classifyLevel("out", "2026-12-28T10:00:00Z Error: request failed")).toBe("error");
    expect(classifyLevel("out", "2026-12-28T10:00:00Z [jira] Warning: slow")).toBe("warn");
    expect(classifyLevel("err", "Warning: slow")).toBe("warn");
    expect(classifyLevel("err", "retrying after a warning")).toBe("error");
    expect(classifyLevel("out", "Errors: 0")).toBe("info");
  });

  test("extractTaskKey skips stop-listed prefixes", () => {
    expect(extractTaskKey("processed SHA-256 then DEV-99 ok")).toBe("DEV-99");
    expect(extractTaskKey("CVE-2024-1234 alone")).toBeNull();
    expect(extractTaskKey("nothing to see")).toBeNull();
  });

  test("redactSecrets masks credential assignments and token shapes", () => {
    expect(redactSecrets("starting with GITHUB_TOKEN=ghp_abcdef0123456789 done")).toBe(
      "starting with GITHUB_TOKEN=[redacted] done",
    );
    expect(redactSecrets("raw github ghp_abcdef0123456789012 stays masked")).toBe(
      "raw github [redacted] stays masked",
    );
    expect(redactSecrets("Bearer eyJhbGciOiJIUzI1Ni.x.y")).toBe("Bearer [redacted]");
    // Unrelated assignments survive untouched.
    expect(redactSecrets("WORKER_POLL_INTERVAL=30")).toBe("WORKER_POLL_INTERVAL=30");
  });

  test("does not mistake ordinary words containing 'pat' for secret keys", () => {
    expect(redactSecrets("nono: path_not_granted: /home/user/.local/share/mise")).toBe(
      "nono: path_not_granted: /home/user/.local/share/mise",
    );
    expect(redactSecrets("path: /home/user/.local/share/mise")).toBe(
      "path: /home/user/.local/share/mise",
    );
    expect(redactSecrets("patch: failed to apply")).toBe("patch: failed to apply");
    expect(redactSecrets("compatible: yes")).toBe("compatible: yes");
  });

  test("redacts token-shaped 'pat' keys", () => {
    expect(redactSecrets("pat: abc123")).toBe("pat: [redacted]");
    expect(redactSecrets("GITHUB_PAT=abc123")).toBe("GITHUB_PAT=[redacted]");
    expect(redactSecrets("github_pat_abc123: abc123")).toBe("github_pat_abc123: [redacted]");
    // `pat` embedded in a camelCase or all-caps key is still a credential.
    expect(redactSecrets("clientPat=abc123")).toBe("clientPat=[redacted]");
    expect(redactSecrets("userPat: abc123")).toBe("userPat: [redacted]");
    expect(redactSecrets("MYPAT=abc123")).toBe("MYPAT=[redacted]");
  });

  test("redacts YAML/JSON assignments and quoted or spaced values", () => {
    expect(redactSecrets('"api_key": "sk-abcdefghijklmnopqrstuvwxyz123456"')).toBe(
      '"api_key": [redacted]',
    );
    expect(redactSecrets("database_password: hunter2")).toBe("database_password: [redacted]");
    expect(redactSecrets('secret: "p@ss word"')).toBe("secret: [redacted]");
    expect(redactSecrets("access-key = 'abc def'")).toBe("access-key = [redacted]");
  });

  test("redacts multi-line PEM private-key blocks", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA1234567890abcdefghijklmnopqrstuvwxyz",
      "abcdefghijklmnopqrstuvwxyz0987654321",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const output = redactSecrets(`before\n${pem}\nafter`);
    expect(output).toContain("[redacted private key]");
    expect(output).not.toContain("MIIEowIBAAKCAQEA");
    expect(output).toContain("before");
    expect(output).toContain("after");
  });
});

describe("worker log tailing", () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `wlogs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("missing capture files degrade to an empty, unavailable result", () => {
    const result = readWorkerLogs({ dirs: [dir], limit: 10 });
    expect(result.available).toBe(false);
    expect(result.entries).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.sources.every((source) => !source.exists)).toBe(true);
  });

  test("reads both streams, strips ANSI, classifies levels, redacts secrets", () => {
    writeFileSync(
      join(dir, "worker.stdout.log"),
      "✅ Connected\n\x1b[36mDEV-1 started\x1b[0m\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "worker.stderr.log"),
      "review failed GITHUB_TOKEN=ghp_secretsecretsecret123\n",
      "utf8",
    );

    const result = readWorkerLogs({ dirs: [dir], limit: 100 });
    expect(result.available).toBe(true);

    const messages = result.entries.map((entry) => entry.message);
    expect(messages).toContain("✅ Connected");
    expect(messages).toContain("DEV-1 started");
    expect(messages.some((message) => message.includes("ghp_"))).toBe(false);
    expect(messages.some((message) => message.includes("[redacted]"))).toBe(true);

    expect(result.entries.find((entry) => entry.message === "DEV-1 started")?.level).toBe("info");
    expect(
      result.entries.find((entry) => entry.stream === "err" && entry.level === "error"),
    ).toBeDefined();

    const keyEntry = result.entries.find((entry) => entry.taskKey !== null);
    expect(keyEntry?.taskKey).toBe("DEV-1");
  });

  test("reads are bounded by a byte window and flagged truncated", () => {
    const padded = Array.from({ length: 40 }, (_, i) => `${"y".repeat(72)} row-${i}`)
      .join("\n")
      .concat("\n");
    writeFileSync(join(dir, "worker.stdout.log"), `${padded}tail marker\n`, "utf8");

    const result = readWorkerLogs({ dirs: [dir], limit: 500, maxBytesPerFile: 256 });
    expect(result.truncated).toBe(true);

    const stdoutSource = result.sources.find((source) => source.stream === "out");
    expect(stdoutSource?.readBytes ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(257);
    expect(result.entries.length).toBeLessThan(5);
    expect(result.entries.at(-1)?.message).toBe("tail marker");
  });

  test("limit keeps only the newest entries while marking truncation", () => {
    writeFileSync(join(dir, "worker.stdout.log"), "first\nsecond\nthird\n", "utf8");
    const result = readWorkerLogs({ dirs: [dir], limit: 2 });
    expect(result.entries.map((entry) => entry.message)).toEqual(["second", "third"]);
    expect(result.entries.map((entry) => entry.index)).toEqual([0, 1]);
    expect(result.truncated).toBe(true);
  });

  test("level filter narrows the returned window server-side", () => {
    writeFileSync(
      join(dir, "worker.stdout.log"),
      "ok line\n⚠️  warn one\nregular\n❌ fatal one\n⚠️  warn two\n",
      "utf8",
    );
    const errors = readWorkerLogs({ dirs: [dir], limit: 100, level: "error" });
    expect(errors.entries.map((entry) => entry.message)).toEqual(["❌ fatal one"]);
    const warns = readWorkerLogs({ dirs: [dir], limit: 100, level: "warn" });
    expect(warns.entries.map((entry) => entry.message)).toEqual(["⚠️  warn one", "⚠️  warn two"]);
    const all = readWorkerLogs({ dirs: [dir], limit: 100 });
    expect(all.entries.length).toBe(5);
  });

  test("applies the level filter before the limit", () => {
    writeFileSync(
      join(dir, "worker.stdout.log"),
      `❌ old failure\n${"polling\n".repeat(5)}`,
      "utf8",
    );
    const errors = readWorkerLogs({ dirs: [dir], limit: 3, level: "error" });
    expect(errors.entries.map((entry) => entry.message)).toEqual(["❌ old failure"]);
    expect(errors.entries.map((entry) => entry.index)).toEqual([0]);
    expect(errors.truncated).toBe(false);
    expect(errors.levelCounts).toEqual({ info: 5, warn: 0, error: 1 });

    const all = readWorkerLogs({ dirs: [dir], limit: 3 });
    expect(all.truncated).toBe(true);
    expect(all.levelCounts).toEqual(errors.levelCounts);
  });

  test("a level filter with more matches than the limit keeps the newest", () => {
    writeFileSync(join(dir, "worker.stdout.log"), "❌ one\nok\n❌ two\n❌ three\n", "utf8");
    const result = readWorkerLogs({ dirs: [dir], limit: 2, level: "error" });
    expect(result.entries.map((entry) => entry.message)).toEqual(["❌ two", "❌ three"]);
    expect(result.truncated).toBe(true);
  });

  test("timestamp-only stderr lines do not count as errors or displace real ones", () => {
    writeFileSync(
      join(dir, "worker.stderr.log"),
      "2026-01-01T00:00:01.000Z ❌ real error\n" +
        "2026-01-01T00:00:02.000Z \n" +
        "2026-01-01T00:00:03.000Z \x1b[31m\x1b[0m\n",
      "utf8",
    );
    const result = readWorkerLogs({ dirs: [dir], limit: 2, level: "error" });
    expect(result.entries.map((entry) => entry.message)).toEqual(["❌ real error"]);
    expect(result.levelCounts).toEqual({ info: 0, warn: 0, error: 1 });
    expect(result.truncated).toBe(false);
  });

  test("timestamp-only stdout lines do not use up the limit or change the order", () => {
    writeFileSync(
      join(dir, "worker.stdout.log"),
      "2026-01-01T00:00:01.000Z out first\n" +
        "2026-01-01T00:00:03.000Z out second\n" +
        "2026-01-01T00:00:04.000Z \n".repeat(5),
      "utf8",
    );
    writeFileSync(
      join(dir, "worker.stderr.log"),
      "2026-01-01T00:00:02.000Z \n2026-01-01T00:00:02.000Z ❌ err between\n",
      "utf8",
    );
    const all = readWorkerLogs({ dirs: [dir], limit: 3 });
    expect(all.entries.map((entry) => entry.message)).toEqual([
      "out first",
      "❌ err between",
      "out second",
    ]);
    expect(all.entries.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(all.levelCounts).toEqual({ info: 2, warn: 0, error: 1 });
    expect(all.truncated).toBe(false);

    const newest = readWorkerLogs({ dirs: [dir], limit: 2 });
    expect(newest.entries.map((entry) => entry.message)).toEqual(["❌ err between", "out second"]);
    expect(newest.truncated).toBe(true);
  });

  test("interleaves streams round-robin when timestamps are absent", () => {
    writeFileSync(join(dir, "worker.stdout.log"), "out a\nout b\n", "utf8");
    writeFileSync(join(dir, "worker.stderr.log"), "err a\nerr b\n", "utf8");
    const result = readWorkerLogs({ dirs: [dir], limit: 100 });
    expect(result.entries.map((entry) => entry.message)).toEqual([
      "out a",
      "err a",
      "out b",
      "err b",
    ]);
  });

  test("sorts truly by timestamp when every line carries one", () => {
    writeFileSync(
      join(dir, "worker.stdout.log"),
      "2026-01-01T00:00:01Z out later\n2026-01-01T00:00:03Z out latest\n",
      "utf8",
    );
    writeFileSync(join(dir, "worker.stderr.log"), "2026-01-01T00:00:02Z err between\n", "utf8");
    const result = readWorkerLogs({ dirs: [dir], limit: 100 });
    expect(result.entries.map((entry) => entry.timestamp)).toEqual([
      Date.parse("2026-01-01T00:00:01Z"),
      Date.parse("2026-01-01T00:00:02Z"),
      Date.parse("2026-01-01T00:00:03Z"),
    ]);
  });

  test("appends are picked up on the next read (tailing)", () => {
    const path = join(dir, "worker.stdout.log");
    writeFileSync(path, "before append\n", "utf8");
    expect(readWorkerLogs({ dirs: [dir] }).entries.map((entry) => entry.message)).toEqual([
      "before append",
    ]);
    appendFileSync(path, "after append\n", "utf8");
    expect(readWorkerLogs({ dirs: [dir] }).entries.map((entry) => entry.message)).toEqual([
      "before append",
      "after append",
    ]);
  });

  test("deduplicates capture files shared by primary and fallback dirs", () => {
    writeFileSync(join(dir, "worker.stdout.log"), "shared line\n", "utf8");
    const result = readWorkerLogs({ dirs: [dir, dir], limit: 100 });
    expect(result.entries.length).toBe(1);
    expect(result.sources.length).toBe(2);
  });

  test("unreadable sources report the error without failing the read", () => {
    // A directory standing in for the capture file fails on read everywhere
    // (EISDIR locally, or on macOS at open), exercising the guarded path.
    mkdirSync(join(dir, "worker.stderr.log"));
    writeFileSync(join(dir, "worker.stdout.log"), "fine\n", "utf8");

    const result = readWorkerLogs({ dirs: [dir], limit: 100 });
    expect(result.available).toBe(true);
    expect(result.entries.map((entry) => entry.message)).toEqual(["fine"]);
    const broken = result.sources.find((source) => source.stream === "err");
    expect(broken?.exists).toBe(true);
    expect(broken?.error).not.toBe("");
  });
});
