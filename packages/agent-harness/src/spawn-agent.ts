/**
 * Shared agent-spawn entry point: compose sandbox wrapping with the
 * process-group reaper.
 *
 * Callers resolve the harness and build args as before, then call
 * {@link spawnAgent} instead of `spawnReapable` directly. Every run gets a
 * private temp directory (see `run-temp-dir.ts`); with a sandbox, the
 * invocation is also rewritten by the provider first.
 */

import { spawnSync } from "child_process";
import type { ChildProcess, SpawnOptions } from "child_process";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import { StringDecoder } from "string_decoder";
import { spawnInAgentCgroup } from "./agent-cgroup.js";
import type { AgentTaskEvents, TaskEventSupport } from "./limit-types.js";
import { resolveOutputBaseDir } from "./private-dir.js";
import { spawnReapable } from "./process-reaper.js";
import { createRunTempDir } from "./run-temp-dir.js";
import type { RunTempDir } from "./run-temp-dir.js";
import { followTaskEvents, taskEventSupport } from "./task-events/decode-child.js";
import type { DecodedRun } from "./task-events/decode-child.js";
import type { AgentHarness } from "./types.js";
import {
  defaultMuseCredentialPath,
  museCredentialPath,
  resolveHomeDir,
} from "./sandbox/harness-state.js";
import type { ResolvedSandbox, SandboxPolicy } from "./sandbox/types.js";

export interface SpawnAgentOptions {
  /** Resolved agent executable path. */
  resolvedPath: string;
  /** Agent argv (flags + prompt), excluding the executable. */
  args: readonly string[];
  /** Standard spawn options (stdio, cwd, env) — passed through unchanged. */
  spawnOptions?: SpawnOptions;
  /** Result of `resolveSandbox()`; null/undefined spawns directly. */
  sandbox?: ResolvedSandbox | null;
  /** Policy overrides merged into the default policy (extra writable paths etc.). */
  policy?: Partial<SandboxPolicy>;
  /**
   * Optional durable output sink. When set, every stdout/stderr chunk is
   * forwarded to the sink as it arrives, and {@link AgentOutputSink.close} is
   * called exactly once when the process exits or fails to spawn. The caller
   * owns the sink's destination (file, buffer, …); the harness only forwards
   * events so no execution path can silently skip persistence.
   */
  sink?: AgentOutputSink;
  /**
   * Collect this harness's typed events when it has them (see
   * `AgentHarness.taskEvents`), from its event output or its session log. The
   * child's `stdout` and `stderr`, and so the sink, still carry plain text; the events come back as
   * {@link SpawnedAgent.run}. `AGENT_HARNESS_PLAIN_OUTPUT` turns this off.
   */
  taskEvents?: Pick<AgentHarness, "name" | "taskEvents">;
}

/** Terminal outcome of a spawned agent process, as seen by the sink. */
export interface AgentRunOutcome {
  /** Process exit code, or -1 when the process never produced one. */
  exitCode: number;
  /** Signal that terminated the process, when it was killed. */
  signal: NodeJS.Signals | null;
  /** Spawn failure message (e.g. ENOENT); absent on a normal exit. */
  error?: string;
  /** Typed events of a run with event output, for usage-limit classification. */
  events?: AgentTaskEvents;
}

/**
 * Receives an agent process's output and terminal outcome. Implementations
 * must tolerate repeated or concurrent calls and must never throw into the
 * spawn/stream path.
 */
export interface AgentOutputSink {
  /** A stdout chunk as emitted by the CLI. */
  stdout(chunk: string): void;
  /** A stderr chunk as emitted by the CLI. */
  stderr(chunk: string): void;
  /** Called once when the process exits or fails to spawn. */
  close(outcome: AgentRunOutcome): void;
}

export interface SpawnedAgent {
  child: ChildProcess;
  /**
   * Remove the run's private temp directory and tear down sandbox resources
   * that outlive the child (microVMs). Callers must call this after the child
   * exits, when it fails to spawn, and on timeout/kill paths (after
   * `reapTree`). The directory is removed synchronously, so it is gone even
   * when the caller exits without awaiting the rest.
   */
  cleanup: () => Promise<void>;
  /** Present when the run uses {@link SpawnAgentOptions.taskEvents}. */
  run?: DecodedRun;
}

/**
 * Common-dir subdirectories a linked worktree writes when it stages, commits,
 * stashes, or resolves conflicts: new objects, branch refs, reflogs, and the
 * rerere cache. Everything else in the common dir (`config`, `hooks`, `info`,
 * `packed-refs`) is shared repository state the agent must not need.
 */
const LINKED_WORKTREE_COMMON_SUBDIRS = ["objects", "refs", "logs", "rr-cache"] as const;

/**
 * Absolute git administrative directories for `workingDir`, when it is inside
 * a repository. A linked worktree (fleet worktrees, the review worktrees under
 * `/tmp`) keeps its index under `<common>/worktrees/<id>` and its refs and
 * objects in the source repo's common dir, outside the worktree itself, so
 * `git add`/`commit` there fail under confinement unless those are granted.
 *
 * For a linked worktree only the per-worktree git dir and the common-dir
 * subdirectories commits need are returned, never the common dir itself. The
 * common dir is shared by every worktree of the repo: granting it lets a
 * confined agent rewrite the shared `config` and `hooks/` that the worker's
 * own git commands then run with, and a bubblewrap sandbox handed it as a
 * writable root masks `<common>/config.lock` with an empty read-only
 * placeholder file on the host, which fails every other worktree's config
 * write for as long as the sandboxed command runs. Only existing paths are
 * returned so no sandbox has to create a placeholder for them either.
 *
 * Claude Code's own sandbox still grants and masks a linked worktree's common
 * dir by itself, so worker-side git must not depend on shared config writes
 * while agents run (see `review-worktree.ts` in `@getdevintern/code`).
 *
 * @param workingDir - The directory the agent operates in.
 * @returns Existing absolute git dir paths (empty when `workingDir` is not a repo).
 */
export function gitAdminPaths(workingDir: string): string[] {
  if (!existsSync(workingDir)) return [];
  const rev = (flag: string): string | undefined => {
    const result = spawnSync("git", ["-C", workingDir, "rev-parse", flag], {
      encoding: "utf8",
      stdio: "pipe",
    });
    if (result.error || result.status !== 0) return undefined;
    const value = result.stdout.trim();
    if (!value) return undefined;
    const absolute = isAbsolute(value) ? value : resolve(workingDir, value);
    return existsSync(absolute) ? absolute : undefined;
  };
  const gitDir = rev("--absolute-git-dir");
  const commonDir = rev("--git-common-dir");
  if (!commonDir || commonDir === gitDir) return gitDir ? [gitDir] : [];

  const commonSubdirs = LINKED_WORKTREE_COMMON_SUBDIRS.map((name) => join(commonDir, name)).filter(
    (p) => existsSync(p),
  );
  return [...new Set([...(gitDir ? [gitDir] : []), ...commonSubdirs])];
}

/**
 * Build the default sandbox policy for an agent run.
 *
 * Write access covers the working directory, the task output dir, the run's
 * private temp directory (the whole OS tmpdir when no `tempDir` is given),
 * and the Playwright/Puppeteer browser caches so agents that launch a
 * browser for testing or research keep working under filesystem confinement.
 * The working dir's git administrative directories are included so `git
 * add`/`commit` work in a linked worktree. Network stays open: agents need
 * LLM APIs, git push, and package registries.
 *
 * Env tuning: `AGENT_SANDBOX_WRITABLE_PATHS` (colon-separated) adds writable
 * paths; `AGENT_SANDBOX_ALLOWED_DOMAINS` (comma-separated) switches the
 * network policy to a domain allowlist (enforced by nono's proxy filter and
 * Docker's per-sandbox rules).
 *
 * @param workingDir - The directory the agent operates in.
 * @param tempDir - The run's private temp directory. The shared temp directory
 *   is then read-only (prompt files and hook output are handed over there),
 *   except for the per-user tree on macOS.
 * @returns The default policy; callers may extend it via `SpawnAgentOptions.policy`.
 */
export function buildDefaultSandboxPolicy(workingDir: string, tempDir?: string): SandboxPolicy {
  const home = resolveHomeDir();
  const browserCaches =
    process.platform === "darwin"
      ? [join(home, "Library", "Caches", "ms-playwright")]
      : [join(home, ".cache", "ms-playwright"), join(home, ".cache", "puppeteer")];

  const extraWritable = (process.env.AGENT_SANDBOX_WRITABLE_PATHS ?? "")
    .split(":")
    .map((p) => p.trim())
    .filter(Boolean);
  const allowedDomains = (process.env.AGENT_SANDBOX_ALLOWED_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);

  // On macOS the per-user temp AND cache trees live side by side under
  // /var/folders/<xx>/<hash>/ (T and C). tmpdir() alone (…/T) is too narrow:
  // agents also write the sibling cache dir — claude-code's auth check fails
  // as "not logged in" without it (verified under a kernel sandbox) — so grant
  // the parent user dir, which is still scoped to this user. Run temp
  // directories are created outside it (see `runTempParent`).
  const darwin = process.platform === "darwin";
  const tempScope = darwin ? dirname(tmpdir()) : tmpdir();

  return {
    writablePaths: [
      workingDir,
      resolveOutputBaseDir(),
      ...(tempDir ? [tempDir] : []),
      ...(!tempDir || darwin ? [tempScope] : []),
      ...browserCaches,
      ...extraWritable,
      ...gitAdminPaths(workingDir),
    ],
    ...(tempDir ? { tempDir, readablePaths: [tempScope] } : {}),
    network: allowedDomains.length > 0 ? { allowedDomains } : "open",
    workingDir,
  };
}

/**
 * Spawn an agent process, optionally wrapped in a sandbox.
 *
 * @param options - Resolved invocation, spawn options, and optional sandbox.
 * @returns The reapable child and a cleanup hook for VM-backed providers.
 */
/** Providers that apply Seatbelt on macOS around the whole process. */
const SEATBELT_WRAPPERS = new Set(["nono"]);

/**
 * Codex's own sandbox mode when it would have to start nested inside an
 * external wrapper (nono) and so must be replaced by it.
 *
 * @returns `"workspace-write"` or `"read-only"`, or undefined when no swap applies.
 */
function codexNestedSandboxMode(
  providerName: string,
  harnessName: string | undefined,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): "workspace-write" | "read-only" | undefined {
  if (harnessName !== "codex") return undefined;
  // In container mode the container is the boundary on every platform; Codex's
  // bwrap cannot create user namespaces under Docker's default seccomp profile.
  const replaced =
    providerName === "container" ||
    (SEATBELT_WRAPPERS.has(providerName) && (platform === "darwin" || platform === "linux"));
  if (!replaced) return undefined;
  const index = args.indexOf("--sandbox");
  const mode = index === -1 ? undefined : args[index + 1];
  return mode === "workspace-write" || mode === "read-only" ? mode : undefined;
}

/**
 * Avoid a nested sandbox the harness cannot start inside an external wrapper.
 *
 * Codex always runs with `--sandbox workspace-write`: Seatbelt on macOS,
 * bubblewrap on Linux. Neither starts inside nono: `sandbox-exec` inside
 * `sandbox-exec` is unsupported, and bwrap cannot set up its user namespace
 * under nono ("setting up uid map: Permission denied"), so every command the
 * agent ran failed. Muse Code also uses Seatbelt on macOS. The outer wrapper
 * already provides the (stronger, whole-process) boundary, so switch the
 * harness's own sandbox off for the wrapped run.
 *
 * Exported for tests; `platform` is injectable for the same reason.
 *
 * @param providerName - The active sandbox provider.
 * @param harnessName - The harness being wrapped.
 * @param args - The harness argv (pre-wrap).
 * @param platform - Defaults to `process.platform`.
 * @returns Possibly adjusted argv (a copy when adjusted).
 */
export function applyNestingGuard(
  providerName: string,
  harnessName: string | undefined,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const codexMode = codexNestedSandboxMode(providerName, harnessName, args, platform);
  if (codexMode) {
    const adjusted = [...args];
    adjusted[args.indexOf("--sandbox") + 1] = "danger-full-access";
    console.log(
      providerName === "container"
        ? `🔒 Disabled codex's own ${codexMode} sandbox: AGENT_SANDBOX=container makes the container the boundary` +
            (codexMode === "read-only" ? " (read-only is not enforced)." : ".")
        : `🔒 Disabled codex's own ${codexMode} sandbox inside ${providerName} (it cannot start nested; ` +
            `the outer sandbox is the enforcement boundary${codexMode === "read-only" ? " and keeps the working directory read-only" : ""}).`,
    );
    return adjusted;
  }
  if (
    harnessName === "muse" &&
    SEATBELT_WRAPPERS.has(providerName) &&
    platform === "darwin" &&
    !args.includes("--disable-sandbox") &&
    !args.includes("--yolo")
  ) {
    console.log(
      `🔒 Disabled Muse Code's own sandbox inside ${providerName} (nested Seatbelt is ` +
        "unsupported on macOS; the outer sandbox is the enforcement boundary).",
    );
    // Muse parses positionals with clap and `buildPromptArgs` emits `--` before
    // a dash-leading prompt. Everything after that marker is prompt text, so a
    // flag appended at the end would be handed to the model instead of parsed
    // as an option. Insert it in the option region: right after `exec`, or
    // immediately before an existing end-of-options marker.
    const marker = args.indexOf("--");
    const insertAt = marker === -1 && args[0] === "exec" ? 1 : marker === -1 ? args.length : marker;
    const adjusted = [...args];
    adjusted.splice(insertAt, 0, "--disable-sandbox");
    return adjusted;
  }
  return args;
}

/**
 * Credential policy for a Muse run whose own sandbox is about to be disabled.
 *
 * Muse's own sandbox refuses to let tool commands read
 * `~/.config/muse/auth.json` (Muse Code 1.4.10+). Disabling that sandbox to
 * avoid nested Seatbelt removes the protection, while the outer wrapper grants
 * broad `$HOME` reads. Hide the stored credential from the whole run and
 * require `META_API_KEY` instead, since Muse can no longer read the file it
 * would have authenticated with.
 *
 * Only nono is handled: other providers do not wrap on macOS (and the
 * microVM providers keep the credential inside the guest).
 *
 * Exported for tests; `platform` and `env` are injectable.
 *
 * @param providerName - The active sandbox provider.
 * @param harnessName - The harness being wrapped.
 * @param args - The harness argv (pre-wrap).
 * @param platform - Defaults to `process.platform`.
 * @param env - Defaults to `process.env`.
 * @returns A deny-read policy, an actionable error, or undefined when no guard applies.
 */
export function museCredentialGuard(
  providerName: string,
  harnessName: string | undefined,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { denyReadPaths: string[] } | { error: string } | undefined {
  if (harnessName !== "muse" || !SEATBELT_WRAPPERS.has(providerName)) {
    return undefined;
  }
  const innerSandboxOff =
    platform === "darwin" || args.includes("--disable-sandbox") || args.includes("--yolo");
  if (!innerSandboxOff) {
    return undefined;
  }
  if (!env.META_API_KEY?.trim()) {
    return {
      error:
        "Muse Code's stored credential cannot be read while its inner sandbox is disabled " +
        `under ${providerName}. Set META_API_KEY for this run, or disable the external ` +
        "sandbox to use the stored credential.",
    };
  }
  return {
    denyReadPaths: [...new Set([museCredentialPath(env), defaultMuseCredentialPath(env)])],
  };
}

export async function spawnAgent(options: SpawnAgentOptions): Promise<SpawnedAgent> {
  const { resolvedPath, sandbox, sink } = options;
  const events = eventRun(options);
  const args = events?.args ?? options.args;
  /** Spawn, decode event output when requested, then attach the sink to the result. */
  const start = (path: string, argv: readonly string[], opts: SpawnOptions) => {
    const child = spawnInAgentCgroup(() => spawnReapable(path, argv, opts));
    const releaseOutput = events || sink ? holdOutput(child) : undefined;
    const run =
      events &&
      followTaskEvents(child, events.support, {
        args: options.args,
        cwd: typeof opts.cwd === "string" ? opts.cwd : process.cwd(),
        env: opts.env ?? process.env,
        now: Date.now,
      });
    attachOutputSink(child, sink, run);
    releaseOutput?.();
    return { child, ...(run ? { run } : {}) };
  };

  let temp: RunTempDir | undefined;
  let releaseSandbox: (() => Promise<void>) | undefined;
  const cleanup = async (): Promise<void> => {
    try {
      temp?.remove();
    } finally {
      const release = releaseSandbox;
      releaseSandbox = undefined;
      await release?.();
    }
  };

  try {
    temp = createRunTempDir();
    const childEnv = { ...(options.spawnOptions?.env ?? process.env), ...temp.env };
    const spawnOptions: SpawnOptions = { ...options.spawnOptions, env: childEnv };
    if (!sandbox) return { ...start(resolvedPath, args, spawnOptions), cleanup };

    const workingDir =
      options.policy?.workingDir ?? (spawnOptions.cwd as string | undefined) ?? process.cwd();
    const defaults = buildDefaultSandboxPolicy(workingDir, temp.path);
    const policy: SandboxPolicy = {
      ...defaults,
      harnessName: sandbox.harnessName,
      ...options.policy,
      // Exactly what gets spawned below (before the provider's overlay), so
      // providers decide overrides against it, not the CLI's own process.env.
      env: childEnv,
      writablePaths: [...defaults.writablePaths, ...(options.policy?.writablePaths ?? [])],
      readablePaths: [...(defaults.readablePaths ?? []), ...(options.policy?.readablePaths ?? [])],
    };

    const credentialGuard = museCredentialGuard(
      sandbox.provider.name,
      policy.harnessName,
      args,
      process.platform,
      childEnv,
    );
    if (credentialGuard && "error" in credentialGuard) {
      throw new Error(credentialGuard.error);
    }
    if (credentialGuard) {
      policy.denyReadPaths = [...(policy.denyReadPaths ?? []), ...credentialGuard.denyReadPaths];
    }

    // Codex's read-only sandbox cannot start inside nono: nono enforces it instead.
    if (codexNestedSandboxMode(sandbox.provider.name, policy.harnessName, args) === "read-only") {
      policy.readOnlyWorkingDir = true;
    }
    const guardedArgs = applyNestingGuard(sandbox.provider.name, policy.harnessName, args);
    const wrapped = await sandbox.provider.wrapCommand(resolvedPath, guardedArgs, policy);
    releaseSandbox = wrapped.cleanup;
    const env = { ...childEnv, ...wrapped.env };

    return { ...start(wrapped.path, wrapped.args, { ...spawnOptions, env }), cleanup };
  } catch (error) {
    // A sandbox that throws before the child exists must still close the sink
    // so the run leaves a usable (header-only) log instead of a dangling fd.
    sink?.close({
      exitCode: -1,
      signal: null,
      error: error instanceof Error ? error.message : String(error),
    });
    await cleanup().catch(() => {});
    throw error;
  }
}

/**
 * Keep a child's output from flowing until the caller of {@link spawnAgent} has
 * had the chance to listen. A `data` listener starts its stream on the next
 * tick, and that tick can run before the caller's `await spawnAgent(...)`
 * continues, so output would reach only the listeners attached here.
 *
 * Call before attaching any listener to the child's streams.
 *
 * @param child - The freshly spawned child; only its output streams are used.
 * @returns Call once the listeners are attached; streams that got one resume
 *   after the current microtasks and ticks.
 */
export function holdOutput(child: Pick<ChildProcess, "stdout" | "stderr">): () => void {
  // Captured now: event decoding replaces the child's stream properties.
  const streams = [child.stdout, child.stderr].filter((stream) => stream !== null);
  for (const stream of streams) stream.pause();
  return () => {
    const listened = streams.filter((stream) => stream.listenerCount("data") > 0);
    for (const stream of streams) {
      // Untouched streams go back to starting when their first listener arrives.
      if (!listened.includes(stream))
        stream.once("newListener", (event) => {
          if (event === "data") setImmediate(() => stream.resume());
        });
    }
    setImmediate(() => {
      for (const stream of listened) stream.resume();
    });
  };
}

/** Event support and argv for this spawn, when it runs with typed event output. */
function eventRun(
  options: SpawnAgentOptions,
): { support: TaskEventSupport; args: readonly string[] } | undefined {
  if (!options.taskEvents) return undefined;
  const support = taskEventSupport(options.taskEvents, options.spawnOptions?.env ?? process.env);
  const args = support?.source === "stdout" ? support.withEventArgs(options.args) : options.args;
  return support && args ? { support, args } : undefined;
}

/**
 * Forward a child's output and terminal outcome to an optional sink. The sink
 * receives the same chunks the caller streams to the terminal; `close` fires
 * exactly once (streams `close` after `error`, and kill paths still emit
 * `close`), so a log always gets its footer.
 */
function attachOutputSink(
  child: ChildProcess,
  sink: AgentOutputSink | undefined,
  run: DecodedRun | undefined,
): void {
  if (!sink) {
    return;
  }
  // Decode incrementally so a multi-byte UTF-8 character split across chunk
  // boundaries is reassembled instead of persisting as U+FFFD.
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  child.stdout?.on("data", (data: Buffer) => {
    const text = stdoutDecoder.write(data);
    if (text) {
      sink.stdout(text);
    }
  });
  child.stderr?.on("data", (data: Buffer) => {
    const text = stderrDecoder.write(data);
    if (text) {
      sink.stderr(text);
    }
  });

  let closed = false;
  const finish = (outcome: AgentRunOutcome): void => {
    if (closed) {
      return;
    }
    closed = true;
    // Flush any trailing bytes held by the decoders before the sink closes.
    const stdoutRest = stdoutDecoder.end();
    if (stdoutRest) {
      sink.stdout(stdoutRest);
    }
    const stderrRest = stderrDecoder.end();
    if (stderrRest) {
      sink.stderr(stderrRest);
    }
    const events = run?.events();
    sink.close(events ? { ...outcome, events } : outcome);
  };
  child.once("error", (error: Error) => {
    finish({ exitCode: -1, signal: null, error: error.message });
  });
  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    finish({ exitCode: code ?? -1, signal });
  });
}
