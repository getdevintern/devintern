/**
 * Sentry auto-fix from a deep workspace path. The error-monitor task key is the
 * absolute path of the brief file, so a deep workspace sanitises to well over
 * the 255-byte filename limit. `taskWorktreePrefix`
 * (`packages/code/src/lib/workspace/repo-manager.ts`) must keep the worktree
 * directory name short, or `git worktree add` fails with "File name too long".
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeSentryServer } from "../../providers/fake-sentry";

const MAX_WORKTREE_PREFIX_CHARS = 100;
/** Nested directory names that push the sanitised brief path past 255 bytes. */
const DEEP_SEGMENTS = Array.from(
  { length: 6 },
  (_, i) => `deep-workspace-segment-${i}-${"x".repeat(24)}`,
);

function monitorConfig(baseUrl: string): string {
  return [
    "[[error_monitors]]",
    'id = "sentry"',
    'provider = "sentry"',
    'repo = "fixture"',
    'organization = "e2e-org"',
    'project = "e2e-project"',
    `base_url = "${baseUrl}"`,
    "poll_interval = 1",
    "min_occurrences = 1",
    "max_per_tick = 2",
    "comment_on_action = false",
  ].join("\n");
}

test.skipIf(!existsSync(cliPath))(
  "a Sentry auto-fix from a deep workspace gets a short, distinct task worktree name",
  async () => {
    const outer = mkdtempSync(join(tmpdir(), "devintern-e2e-sentry-deep-"));
    const root = join(outer, ...DEEP_SEGMENTS);
    mkdirSync(root, { recursive: true });
    const sentry = new FakeSentryServer({
      issues: [
        { id: "7001", shortId: "E2E-7001", title: "First deep-path failure" },
        { id: "7002", shortId: "E2E-7002", title: "Second deep-path failure" },
      ],
    });
    const worker = new WorkerFixture({
      root,
      maxConcurrency: 1,
      workspaceTomlExtra: monitorConfig(sentry.url),
    });
    worker.env.SENTRY_AUTH_TOKEN = `sentry-e2e-${crypto.randomUUID()}`;
    try {
      const diagnostics = () =>
        [
          `runs: ${JSON.stringify(worker.runRecords())}`,
          `worktrees: ${JSON.stringify(worker.taskWorktrees())}`,
          worker.tail(),
        ].join("\n");
      await worker.prepare();
      worker.start();
      await worker.waitForReady();

      const succeeded = await worker.waitFor(
        "both error-monitor runs to succeed",
        () => {
          const runs = worker.runRecords().filter((record) => record.origin === "error_monitor");
          return runs.length === 2 && runs.every((run) => run.status === "succeeded")
            ? runs
            : undefined;
        },
        90_000,
      );
      expect(new Set(succeeded.map((run) => run.task_key)).size, diagnostics()).toBe(2);

      // The brief path alone is far beyond the 255-byte filename limit.
      for (const run of succeeded) {
        const briefPath = join(worker.workspaceDir, "error-fixes", `${run.task_key}.md`);
        expect(briefPath.replace(/[^a-z0-9._-]+/gi, "-").length).toBeGreaterThan(300);
      }

      // The task worktree is removed once its run settles, so read each path
      // from the worker's own "[fleet] <key> -> <repo> (<path>)" log line.
      const worktreeRoot = join(worker.workspaceDir, "worktrees", worker.repoName);
      const names = [...worker.logs.matchAll(/\[fleet\] \S+ → \S+ \((\S+)\)/g)]
        .map((m) => m[1]!)
        .filter((path) => path.startsWith(`${worktreeRoot}/`))
        .map((path) => path.slice(worktreeRoot.length + 1));
      expect(names, diagnostics()).toHaveLength(2);
      expect(new Set(names).size, diagnostics()).toBe(2);
      for (const name of names) {
        expect(Buffer.byteLength(name), diagnostics()).toBeLessThanOrEqual(255);
        // `<tail of the safe brief path>-<hash>-<ms>-<uuid>`.
        const match = /^(.*)-([0-9a-f]{10})-\d+-[0-9a-f-]{36}$/.exec(name);
        expect(match, diagnostics()).not.toBeNull();
        const prefixLength = match![1]!.length + 1 + match![2]!.length;
        expect(prefixLength, diagnostics()).toBeLessThanOrEqual(MAX_WORKTREE_PREFIX_CHARS);
        // The kept tail ends with the brief file's name.
        expect(match![1]!.endsWith(".md"), diagnostics()).toBe(true);
        expect(match![1]!, diagnostics()).toMatch(/e2e-700[12]\.md$/);
      }
    } finally {
      try {
        await sentry.cleanup();
      } finally {
        try {
          await worker.dispose();
        } finally {
          rmSync(outer, { recursive: true, force: true });
        }
      }
    }
  },
  180_000,
);
