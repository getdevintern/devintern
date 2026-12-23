/**
 * The host-wide slot behind the package `test` script (helpers/suite-slot.ts),
 * with a stub in place of `bun test`. Every case locks its own temp directory,
 * never the real slot that the run executing this file may hold.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import type { SlotOptions } from "../../helpers/suite-slot";

const HELPER = resolve(import.meta.dir, "../../helpers/suite-slot.ts");

/** Records its arguments, then runs until `STUB_RELEASE` exists. */
const STUB = `
import { appendFileSync, existsSync } from "node:fs";
const { STUB_LOG, STUB_ID, STUB_RELEASE, STUB_EXIT } = process.env;
const record = (event) =>
  appendFileSync(STUB_LOG, JSON.stringify({ event, id: STUB_ID, pid: process.pid, args: process.argv.slice(2) }) + "\\n");
record("start");
while (STUB_RELEASE && !existsSync(STUB_RELEASE)) await Bun.sleep(20);
record("end");
process.exit(Number(STUB_EXIT ?? 0));
`;

const RUNNER = `
import { runSuite } from ${JSON.stringify(HELPER)};
process.exit(await runSuite({
  command: [process.execPath, process.env.STUB_PATH],
  args: process.argv.slice(2),
  ...JSON.parse(process.env.SLOT_OPTIONS),
}));
`;

interface StubEvent {
  event: "start" | "end";
  id: string;
  pid: number;
  args: string[];
}

interface RunSettings {
  args?: string[];
  options?: SlotOptions;
  env?: Record<string, string>;
  /** Keep the stub running until `release(id)`. */
  hold?: boolean;
}

let root: string;
let runners: ReturnType<typeof Bun.spawn>[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "e2e-suite-slot-"));
  writeFileSync(join(root, "stub.js"), STUB);
  writeFileSync(join(root, "runner.ts"), RUNNER);
  runners = [];
});

afterEachCleanup(async () => {
  // Orphaned stubs (their runner was killed) exit once released.
  for (const event of events()) release(event.id);
  await Promise.all(runners.map((runner) => runner.exited));
  rmSync(root, { recursive: true, force: true });
});

function events(): StubEvent[] {
  const log = join(root, "stub.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as StubEvent);
}

const timeline = () => events().map((event) => `${event.event} ${event.id}`);

const release = (id: string) => writeFileSync(join(root, `release-${id}`), "");

function start(id: string, settings: RunSettings = {}) {
  const stderr = join(root, `stderr-${id}`);
  const runner = Bun.spawn([process.execPath, join(root, "runner.ts"), ...(settings.args ?? [])], {
    env: {
      ...process.env,
      CI: "",
      DEVINTERN_E2E_SLOT: "",
      STUB_PATH: join(root, "stub.js"),
      STUB_LOG: join(root, "stub.log"),
      STUB_ID: id,
      STUB_RELEASE: settings.hold ? join(root, `release-${id}`) : "",
      SLOT_OPTIONS: JSON.stringify({ dirs: [join(root, "slot")], pollMs: 20, ...settings.options }),
      ...settings.env,
    },
    stderr: Bun.file(stderr),
  });
  runners.push(runner);
  return { runner, stderr: () => (existsSync(stderr) ? readFileSync(stderr, "utf8") : "") };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Condition not met; stub log: ${timeline()}`);
    await Bun.sleep(20);
  }
}

async function startHolder() {
  const holder = start("holder", { hold: true });
  await waitFor(() => timeline().includes("start holder"));
  return holder;
}

describe("offline suite host slot", () => {
  test("two full runs do not overlap, and the queued one says so repeatedly", async () => {
    const holder = await startHolder();
    const queued = start("queued", { options: { noticeMs: 50 } });
    await waitFor(() => queued.stderr().split("queued, not hung").length > 2);
    expect(timeline()).toEqual(["start holder"]);

    release("holder");
    expect(await holder.runner.exited).toBe(0);
    expect(await queued.runner.exited).toBe(0);
    expect(timeline()).toEqual(["start holder", "end holder", "start queued", "end queued"]);
  });

  test("SIGKILL of the holder frees the slot", async () => {
    const holder = await startHolder();
    const queued = start("queued");
    await waitFor(() => queued.stderr().includes("queued, not hung"));

    holder.runner.kill("SIGKILL");
    expect(await queued.runner.exited).toBe(0);
    expect(timeline()).toEqual(["start holder", "start queued", "end queued"]);
    expect(queued.stderr()).not.toContain("warning");
  });

  test("after the bounded wait it runs anyway, with a warning and fewer workers", async () => {
    await startHolder();
    const late = start("late", { options: { waitMs: 200 } });
    expect(await late.runner.exited).toBe(0);
    expect(late.stderr()).toContain("warning: the slot is still taken");
    expect(events().at(-1)?.args).toEqual([
      "tests/local",
      expect.stringMatching(/^--parallel=\d+$/),
      "--timeout=30000",
    ]);
    expect(timeline()).toEqual(["start holder", "start late", "end late"]);
  });

  test("runs that name files or use a filter do not wait", async () => {
    await startHolder();
    const named = ["tests/local/cli.test.ts", "--bail"];
    expect(await start("named", { args: named }).runner.exited).toBe(0);
    // The suite directory is dropped, or bun would still run all of it.
    expect(events().at(-1)?.args).toEqual(["--parallel", "--timeout=30000", ...named]);

    expect(await start("pattern", { args: ["-t", "doctor"] }).runner.exited).toBe(0);
    expect(events().at(-1)?.args).toEqual([
      "tests/local",
      "--parallel",
      "--timeout=30000",
      "-t",
      "doctor",
    ]);
  });

  test("CI and DEVINTERN_E2E_SLOT=off do not wait", async () => {
    await startHolder();
    expect(await start("ci", { env: { CI: "true" } }).runner.exited).toBe(0);
    expect(await start("off", { env: { DEVINTERN_E2E_SLOT: "off" } }).runner.exited).toBe(0);
  });

  test("a flag value is not a file, and arguments and the exit code pass through", async () => {
    const run = start("failing", { args: ["--retry", "2"], env: { STUB_EXIT: "3" } });
    expect(await run.runner.exited).toBe(3);
    expect(events().at(-1)?.args).toEqual([
      "tests/local",
      "--parallel",
      "--timeout=30000",
      "--retry",
      "2",
    ]);
  });

  // Root writes through mode 0400, and Windows has no such mode.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a read-only lock file is passed over for the next directory",
    async () => {
      const readOnly = join(root, "read-only");
      mkdirSync(readOnly, { mode: 0o700 });
      writeFileSync(join(readOnly, "slot.sqlite"), "", { mode: 0o400 });
      const options = { dirs: [readOnly, join(root, "slot")] };

      const holder = start("holder", { hold: true, options });
      await waitFor(() => timeline().includes("start holder"));
      const queued = start("queued", { options });
      await waitFor(() => queued.stderr().includes("queued, not hung"));
      expect(timeline()).toEqual(["start holder"]);

      release("holder");
      expect(await holder.runner.exited).toBe(0);
      expect(await queued.runner.exited).toBe(0);
      expect(timeline()).toEqual(["start holder", "end holder", "start queued", "end queued"]);
    },
  );

  test("runs as before when the lock location is unavailable", async () => {
    const file = join(root, "not-a-directory");
    writeFileSync(file, "");
    const run = start("unlocked", { options: { dirs: [file] } });
    expect(await run.runner.exited).toBe(0);
    expect(run.stderr()).toContain("no usable lock location");
    expect(events().at(-1)?.args).toEqual(["tests/local", "--parallel", "--timeout=30000"]);
  });
});
