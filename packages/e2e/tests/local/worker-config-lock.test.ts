/**
 * A leftover `config.lock` in the worker's shared bare clone, fully offline.
 *
 * An agent sandbox that masks a repository's config creates an empty, read-only
 * `config.lock` as a mount point and can leave it behind. The worker removes it
 * only when it is certainly abandoned (older than the last boot, mounted
 * nowhere). A recent placeholder, or a lock with content or write permission,
 * may be in use and must stay.
 */
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkedCommand, command } from "../../helpers/process";
import { countOccurrences } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerInjectedTask } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Before the last boot of any machine. */
const LONG_AGO = new Date("2001-02-03T04:05:06Z");
const PRUNE_KEY = "maintenance.worktree-prune.auto";
const PRUNE_WARNING = "Could not turn off automatic worktree pruning";
const SETTLE_MS = 120_000;
const TEST_TIMEOUT_MS = 420_000;

cliTest(
  "an abandoned config.lock placeholder is removed, so a task that must rewrite origin succeeds",
  async () => {
    requireReadableMountTables();
    const worker = lockFixture();
    try {
      const clone = await configuredClone(worker);

      // The repository moved: the next task has to write the new origin.
      const moved = join(worker.root, "moved.git");
      await checkedCommand(
        ["git", "clone", "--bare", worker.remote, moved],
        worker.root,
        worker.env,
      );
      const toml = join(worker.workspaceDir, "workspace.toml");
      const config = readFileSync(toml, "utf8");
      expect(countOccurrences(config, `"${worker.remote}"`)).toBe(1);
      writeFileSync(toml, config.replace(`"${worker.remote}"`, `"${moved}"`));

      const lock = await placeLock(worker, clone, { content: "", mode: 0o444, mtime: LONG_AGO });

      const task = await addFileTask(worker, "MOVED");
      worker.start();
      const branch = await expectSucceeded(worker, task);

      expect(existsSync(lock), worker.tail()).toBe(false);
      expect(countOccurrences(worker.logs, `Removed ${lock}`), worker.tail()).toBe(1);
      expect(await git(worker, clone, "remote", "get-url", "origin")).toBe(moved);
      expect(await git(worker, moved, "show", `refs/heads/${branch}:src/stack-moved.ts`)).toContain(
        "MOVED",
      );
      expect(await worker.remoteBranches()).not.toContain(branch);
    } finally {
      await worker.dispose();
    }
  },
  TEST_TIMEOUT_MS,
);

cliTest(
  "a recent config.lock placeholder stays, and two tasks succeed with one warning",
  async () => {
    // Without this the file would stay for another reason than its age.
    requireReadableMountTables();
    const worker = lockFixture();
    try {
      const clone = await configuredClone(worker);
      await git(worker, clone, "config", "--unset", PRUNE_KEY);
      const lock = await placeLock(worker, clone, { content: "", mode: 0o444 });
      const before = snapshot(lock);

      const first = await addFileTask(worker, "RECENTA");
      worker.start();
      await expectSucceeded(worker, first);
      const daemon = worker.daemonPid();
      expect(daemon).toBeDefined();
      await expectSucceeded(worker, await addFileTask(worker, "RECENTB"));
      expect(worker.daemonPid()).toBe(daemon);

      expect(snapshot(lock)).toEqual(before);
      expect(countOccurrences(worker.logs, PRUNE_WARNING), worker.tail()).toBe(1);
      const warning = worker.logs.split("\n").find((line) => line.includes(PRUNE_WARNING));
      expect(warning).toContain(`${lock} is an empty read-only file`);
      expect(warning).toContain("mount point an agent sandbox creates");
      expect(worker.logs).not.toContain(`Removed ${lock}`);
    } finally {
      await worker.dispose();
    }
  },
  TEST_TIMEOUT_MS,
);

// Each differs from the abandoned placeholder in one property only.
for (const [label, content, mode] of [
  ["has content", "[core]\n\tbare = true\n", 0o444],
  ["is writable", "", 0o644],
] as const) {
  cliTest(
    `an old config.lock that ${label} belongs to Git and stays unchanged`,
    async () => {
      requireReadableMountTables();
      const worker = lockFixture();
      try {
        const clone = await configuredClone(worker);
        await git(worker, clone, "config", "--unset", PRUNE_KEY);
        const lock = await placeLock(worker, clone, { content, mode, mtime: LONG_AGO });
        const before = snapshot(lock);

        const task = await addFileTask(worker, "GITLOCK");
        worker.start();
        await expectSucceeded(worker, task);

        expect(snapshot(lock)).toEqual(before);
        // The worker did run into the lock, and does not call it a placeholder.
        const warning = worker.logs.split("\n").find((line) => line.includes(PRUNE_WARNING));
        expect(warning, worker.tail()).toContain("could not lock config file");
        expect(worker.logs).not.toContain("is an empty read-only file");
        expect(worker.logs).not.toContain(`Removed ${lock}`);
      } finally {
        await worker.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );
}

/**
 * The mount check compares only `<name>.git/config.lock`, so the repository name
 * is unique: no sandbox elsewhere on this machine can match it.
 */
function lockFixture(): WorkerFixture {
  return new WorkerFixture({
    repos: [`config-lock-${crypto.randomUUID()}`],
    rootPrefix: "devintern-e2e-config-lock-",
  });
}

/** The product keeps every lock when it cannot read a mount table; say so instead of failing oddly. */
function requireReadableMountTables(): void {
  if (process.platform !== "linux") return;
  for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
    try {
      readFileSync(`/proc/${pid}/mountinfo`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // The process exited meanwhile, or is a zombie.
      if (["ENOENT", "ESRCH", "EINVAL"].includes(code)) continue;
      throw new Error(
        `This test needs a readable /proc/*/mountinfo for every process, but /proc/${pid}/mountinfo ` +
          `failed with ${code}. DevIntern then keeps every config.lock by design.`,
        { cause: error },
      );
    }
  }
}

function git(worker: WorkerFixture, gitDir: string, ...args: string[]): Promise<string> {
  return checkedCommand(["git", "--git-dir", gitDir, ...args], worker.root, worker.env);
}

function addFileTask(worker: WorkerFixture, token: string): Promise<WorkerInjectedTask> {
  return worker.addTask({ title: `Add ${token}`, body: `Add a file. E2ESTACKFILE${token}` });
}

/** Wait for the task to succeed and its worktree to go; returns the pushed branch. */
async function expectSucceeded(worker: WorkerFixture, task: WorkerInjectedTask): Promise<string> {
  const { task: settled, runs } = await worker.waitForSettled(task.id, SETTLE_MS);
  const detail = `${settled.message ?? ""}\n${JSON.stringify(runs)}\n${worker.tail()}`;
  expect(settled.status, detail).toBe("done");
  expect(
    runs.map((run) => run.status),
    detail,
  ).toEqual(["succeeded"]);
  await worker.waitFor("the task worktree to be removed", () =>
    worker.taskWorktrees().length === 0 ? true : undefined,
  );
  return `feature/${task.task_key}`;
}

/** Let one task create and configure the shared clone, then stop the worker. */
async function configuredClone(worker: WorkerFixture): Promise<string> {
  await worker.prepare();
  const task = await addFileTask(worker, "SETUP");
  worker.start();
  await expectSucceeded(worker, task);
  await worker.stop();
  const clone = join(worker.workspaceDir, "repos", `${worker.repoName}.git`);
  expect(await git(worker, clone, "config", "--get", PRUNE_KEY)).toBe("0");
  return clone;
}

/** Create `config.lock` in the clone and show that Git really is blocked by it. */
async function placeLock(
  worker: WorkerFixture,
  clone: string,
  options: { content: string; mode: number; mtime?: Date },
): Promise<string> {
  const lock = join(clone, "config.lock");
  writeFileSync(lock, options.content, { flag: "wx" });
  chmodSync(lock, options.mode);
  if (options.mtime) utimesSync(lock, options.mtime, options.mtime);
  const write = await command(
    ["git", "--git-dir", clone, "config", "e2e.probe", "1"],
    worker.root,
    worker.env,
  );
  expect(write.exitCode).not.toBe(0);
  expect(write.stderr).toContain("could not lock config file");
  return lock;
}

function snapshot(path: string) {
  const { ino, mtimeMs, mode } = lstatSync(path);
  return { ino, mtimeMs, mode, content: readFileSync(path, "utf8") };
}
