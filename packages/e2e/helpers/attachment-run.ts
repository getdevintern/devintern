import { expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeUploadHost } from "../providers/fake-linear-uploads";
import { FixtureWorkspace } from "./fixture-workspace";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";

const PRELOAD = join(import.meta.dir, "fetch-routes-preload.cjs");

/** Signed storage a download redirects to; served by `AttachmentRun.foreign`. */
export const FOREIGN = "https://storage.e2e.invalid";

/** The parts of a tracker fake a run needs. */
interface TrackerFake {
  environment(): Record<string, string>;
  readonly unexpectedRequests: readonly string[];
  stop(): void;
}

export interface AttachmentRun {
  /** The tracker's own download host. */
  uploads: FakeUploadHost;
  /** Every other host: it must never see the credential. */
  foreign: FakeUploadHost;
}

export interface AttachmentRunResult {
  /** File name to content, for everything saved in the attachment directory. */
  saved: Record<string, string>;
  /** Prompt the agent received. */
  prompt: string;
  /** Path of a saved file as the prompt names it. */
  local(name: string): string;
  /** Attachment warnings printed by the CLI. */
  warnings: string[];
}

/**
 * Run the built CLI once on a ticket with attachments and check what holds for
 * every tracker: the run succeeds, the agent is called once, no secret is
 * printed or saved, and no request leaves the fakes.
 *
 * @param options.credential - `Authorization` value the tracker's host expects.
 * @param options.secrets - Raw secrets that must not leak.
 * @param options.seed - Creates the ticket and its files; returns its key.
 * @param options.routes - `[prefix, target]` pairs for the download hosts.
 */
export async function runWithAttachments(options: {
  tracker: TrackerFake;
  credential: string;
  secrets: string[];
  seed: (hosts: AttachmentRun) => Promise<string>;
  routes: (hosts: AttachmentRun) => Array<[prefix: string, target: string]>;
  env?: Record<string, string>;
  check: (result: AttachmentRunResult, hosts: AttachmentRun) => void;
}): Promise<void> {
  const { tracker, credential, secrets } = options;
  const run = new FixtureWorkspace();
  const hosts = {
    uploads: new FakeUploadHost(credential),
    foreign: new FakeUploadHost(credential),
  };
  const proxy = await startRecordingProxy();
  try {
    const key = await options.seed(hosts);
    const remote = join(run.root, "remote.git");
    const promptFile = join(run.root, "agent-prompt.txt");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "test-token", {
      ...tracker.environment(),
      ...options.env,
      ...proxyEnvironment(proxy.url),
      E2E_AGENT_PROMPT_FILE: promptFile,
      E2E_FETCH_ROUTES: JSON.stringify([...options.routes(hosts), [FOREIGN, hosts.foreign.url]]),
    });

    const result = await run.runTask({ taskRef: key, bunArgs: ["--preload", PRELOAD] });
    const output = `${result.stdout}\n${result.stderr}`;
    for (const secret of secrets) expect(output.includes(secret), "secret in output").toBe(false);
    expect(result.exitCode, output).toBe(0);
    expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
    expect(proxy.requests()).toEqual([]);
    expect(tracker.unexpectedRequests).toEqual([]);

    const files = readdirSync(run.root, { recursive: true, encoding: "utf8" }).filter((path) =>
      statSync(join(run.root, path), { throwIfNoEntry: false })?.isFile(),
    );
    const leaking = files.filter((path) => {
      const content = readFileSync(join(run.root, path));
      return secrets.some((secret) => content.includes(secret));
    });
    expect(leaking).toEqual([]);
    // A traversing name stays inside the attachment directory.
    expect(files.filter((path) => path.endsWith("escape.txt"))).toHaveLength(1);

    const directory = join(run.env.DEVINTERN_OUTPUT_DIR!, key.toLowerCase(), "attachments");
    options.check(
      {
        saved: Object.fromEntries(
          readdirSync(directory).map((name) => [name, readFileSync(join(directory, name), "utf8")]),
        ),
        prompt: readFileSync(promptFile, "utf8"),
        local: (name) => join(directory, name),
        warnings: output.split("\n").filter((line) => /Could not .*attachment/.test(line)),
      },
      hosts,
    );
  } finally {
    await proxy.close();
    hosts.uploads.stop();
    hosts.foreign.stop();
    tracker.stop();
    run.dispose();
  }
}
