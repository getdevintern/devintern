/**
 * Fake `t3` CLI for T3 Code thread result reports.
 *
 * Writes an executable script into a directory the test owns. The script
 * records every call (argv, stdin, the `T3CODE_*` variables it saw) to a JSONL
 * file and answers `thread show <id> --json` from `<dir>/threads/<id>.json`,
 * which the test controls with {@link FakeT3Cli.setThread}. It is reachable
 * only through the `T3CODE_CLI_PATH` the test hands to `worker add`; it is
 * never placed on `PATH`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One recorded call of the fake CLI. */
export interface FakeT3Invocation {
  argv: string[];
  /** Standard input the call received (the report message for `send`). */
  stdin: string;
  /** Every `T3CODE_*` variable the call saw. */
  t3Env: Record<string, string>;
}

/** What `thread show` prints for one thread. */
export type FakeT3Thread =
  | { pendingRequestCount: number; archived: boolean }
  /** No thread document: the CLI prints `{}` and exits 0. */
  | "not-found";

// The script runs under the same Bun that runs the tests (absolute shebang).
function scriptSource(dir: string): string {
  return `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = ${JSON.stringify(dir)};
const argv = process.argv.slice(2);
const t3Env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.startsWith("T3CODE_")),
);
const isSend = argv[0] === "thread" && argv[1] === "send";
const stdin = isSend ? await Bun.stdin.text() : "";
appendFileSync(join(dir, "invocations.jsonl"), JSON.stringify({ argv, stdin, t3Env }) + "\\n");

if (argv[0] === "thread" && argv[1] === "show" && argv[3] === "--json") {
  const file = join(dir, "threads", argv[2] + ".json");
  if (!existsSync(file)) {
    console.error("thread not found");
    process.exit(1);
  }
  process.stdout.write(readFileSync(file, "utf8"));
  process.exit(0);
}
if (isSend && argv[3] === "-") process.exit(0);
console.error("unexpected fake t3 call: " + argv.join(" "));
process.exit(2);
`;
}

/** An executable fake `t3` and its control files, all under one directory. */
export class FakeT3Cli {
  /** Absolute path for `T3CODE_CLI_PATH`. */
  readonly path: string;
  private readonly invocationsFile: string;

  constructor(readonly dir: string) {
    mkdirSync(join(dir, "threads"), { recursive: true });
    this.path = join(dir, "t3");
    this.invocationsFile = join(dir, "invocations.jsonl");
    writeFileSync(this.path, scriptSource(dir));
    chmodSync(this.path, 0o700);
  }

  /** Set what `thread show <id> --json` answers; replaces any earlier state. */
  setThread(threadId: string, thread: FakeT3Thread): void {
    const document = thread === "not-found" ? {} : { thread };
    writeFileSync(join(this.dir, "threads", `${threadId}.json`), JSON.stringify(document));
  }

  /** Every call so far, oldest first. */
  invocations(): FakeT3Invocation[] {
    if (!existsSync(this.invocationsFile)) return [];
    return readFileSync(this.invocationsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeT3Invocation);
  }

  /** Calls of one subcommand (`show` or `send`). */
  calls(subcommand: "show" | "send"): FakeT3Invocation[] {
    return this.invocations().filter((call) => call.argv[1] === subcommand);
  }

  /** Remove the directory; safe to call twice. */
  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
