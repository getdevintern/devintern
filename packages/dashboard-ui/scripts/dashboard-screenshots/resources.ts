/**
 * Child processes and temp directories owned by one step run, released together
 * on success, failure, timeout, and when the task process exits early.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ManagedProcess = ReturnType<typeof Bun.spawn>;

interface SpawnOptions {
  cwd?: string;
  /** File that receives stdout and stderr; discarded when omitted. */
  log?: string;
}

const KILL_GRACE_MS = 2_000;

/** Reject when `work` takes longer than `timeoutMs`. The work itself is not cancelled. */
export async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export class StepResources {
  private readonly processes = new Set<ManagedProcess>();
  private readonly dirs = new Set<string>();
  /** `process.exit()` skips `finally` blocks, so release synchronously there too. */
  private readonly onExit = (): void => {
    for (const child of this.processes) child.kill("SIGKILL");
    for (const dir of this.dirs) this.remove(dir);
  };

  constructor() {
    process.on("exit", this.onExit);
  }

  tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    this.dirs.add(dir);
    return dir;
  }

  /** Start a long-running process that lives until {@link stop} or {@link dispose}. */
  spawn(cmd: string[], options: SpawnOptions = {}): ManagedProcess {
    const child = Bun.spawn(cmd, {
      cwd: options.cwd,
      stdin: "ignore",
      stdout: options.log ? Bun.file(options.log) : "ignore",
      stderr: options.log ? Bun.file(`${options.log}.err`) : "ignore",
    });
    this.processes.add(child);
    return child;
  }

  /** Run a command to its end; a non-zero exit or a timeout throws with its output's tail. */
  async run(cmd: string[], cwd: string, timeoutMs: number): Promise<void> {
    const child = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    this.processes.add(child);
    const name = cmd.slice(-3).join(" ");
    try {
      const [stdout, stderr, exitCode] = await withTimeout(
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
        timeoutMs,
        `\`${name}\``,
      );
      if (exitCode !== 0) {
        const tail = `${stdout}\n${stderr}`.trim().slice(-1_500);
        throw new Error(`\`${name}\` exited ${exitCode}: ${tail}`);
      }
    } finally {
      await this.stop(child);
    }
  }

  /** Stop a process: SIGTERM, then SIGKILL if it is still there after a grace period. */
  async stop(child: ManagedProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(KILL_GRACE_MS).then(() => false),
      ]);
      if (!exited) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
    this.processes.delete(child);
  }

  /** Remove a temp directory created by {@link tempDir} before the step ends. */
  removeDir(dir: string): void {
    if (this.dirs.delete(dir)) this.remove(dir);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.processes].map((child) => this.stop(child)));
    for (const dir of this.dirs) this.remove(dir);
    this.dirs.clear();
    process.off("exit", this.onExit);
  }

  private remove(dir: string): void {
    try {
      // Chromium's helpers may still be writing for a moment after it exits.
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn(`Could not remove ${dir}: ${(error as Error).message}`);
    }
  }
}
