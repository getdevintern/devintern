/**
 * A real Git `pre-commit` hook for a worker fixture, switched on and off by a
 * sentinel file so a test controls which commits it rejects.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerFixture } from "./worker";

/** Recognizable rejection line the hook prints to stderr. */
export const HOOK_REJECTION = "E2E pre-commit hook rejected the commit";

export interface SentinelHook {
  /** Remove the sentinel so later commits pass the hook. */
  release(): void;
  /** Whether the hook currently rejects commits. */
  rejecting(): boolean;
}

/**
 * Install a `pre-commit` hook that rejects every commit while a sentinel file
 * exists. The worker fixture sets no `core.hooksPath` (and ignores global Git
 * config), so this adds one through `GIT_CONFIG_*`. Call it after
 * `worker.prepare()` (seeding must not hit the hook) and before `start()`.
 */
export function installSentinelHook(worker: WorkerFixture): SentinelHook {
  const hooksDir = join(worker.root, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const sentinel = join(worker.root, "hook-reject-sentinel");
  writeFileSync(sentinel, "reject\n");
  writeFileSync(
    join(hooksDir, "pre-commit"),
    [
      "#!/bin/sh",
      `if [ -e "${sentinel}" ]; then`,
      `  echo '${HOOK_REJECTION}' >&2`,
      "  exit 1",
      "fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  if (worker.env.GIT_CONFIG_COUNT !== undefined) {
    throw new Error("Worker fixture already sets GIT_CONFIG_COUNT");
  }
  worker.env.GIT_CONFIG_COUNT = "1";
  worker.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
  worker.env.GIT_CONFIG_VALUE_0 = hooksDir;
  return {
    release: () => rmSync(sentinel, { force: true }),
    rejecting: () => existsSync(sentinel),
  };
}
