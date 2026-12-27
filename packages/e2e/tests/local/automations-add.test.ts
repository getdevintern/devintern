/**
 * `devintern automations add <pack>` writes the user's `workspace.toml` and
 * `prompts/<id>.md`: what it creates, and that every refusal leaves both files
 * exactly as they were. `automations list` and `show` are compared with the
 * bundled catalog and with the installed files.
 *
 * Production behavior under test: `packages/code/src/lib/automation/cli.ts`
 * and `install.ts`; documented in `docs/code/automation-packs.md`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerFixtureOptions } from "../../helpers/worker";

const builtCli = existsSync(cliPath);
const PACK = "dependency-security";
const CATALOG = join(dirname(cliPath), "catalog");

interface PackManifest {
  id: string;
  name: string;
  description: string;
  schedule: { cron: string };
  openPr: boolean;
  allowNoChanges: boolean;
}

function readManifest(id: string): PackManifest {
  const path = join(CATALOG, "packs", id, "pack.json");
  return JSON.parse(readFileSync(path, "utf8")) as PackManifest;
}

function bundledPrompt(id: string): string {
  return readFileSync(join(CATALOG, "packs", id, "prompt.md"), "utf8").trimEnd();
}

class AddFixture {
  readonly promptsDir: string;
  readonly configPath: string;

  constructor(readonly worker: WorkerFixture) {
    this.promptsDir = join(worker.workspaceDir, "prompts");
    this.configPath = join(worker.workspaceDir, "workspace.toml");
  }

  /** `devintern automations <args>`, which must succeed. */
  run(...args: string[]): Promise<string> {
    return checkedCommand(
      [process.execPath, cliPath, "automations", ...args],
      this.worker.workspaceDir,
      this.worker.env,
    );
  }

  config(): string {
    return readFileSync(this.configPath, "utf8");
  }

  promptPath(id: string): string {
    return join(this.promptsDir, `${id}.md`);
  }

  /** The `[[automations]]` entries as the user's file has them. */
  entries(): Array<Record<string, unknown>> {
    const parsed = Bun.TOML.parse(this.config()) as { automations?: Record<string, unknown>[] };
    return parsed.automations ?? [];
  }

  /** Exact bytes of everything `add` may write. */
  files(): Record<string, string> {
    const prompts = existsSync(this.promptsDir) ? readdirSync(this.promptsDir).sort() : [];
    const paths = [this.configPath, ...prompts.map((name) => join(this.promptsDir, name))];
    return Object.fromEntries(paths.map((path) => [path, readFileSync(path).toString("base64")]));
  }

  /** `automations add` must exit 1, say why on stderr, and change no file. */
  async expectRefused(args: string[], ...reasons: string[]): Promise<void> {
    const before = this.files();
    const refused = await this.worker.runCli(["automations", "add", ...args]);
    expect(refused.exitCode, `${args.join(" ")}\n${refused.stdout}`).toBe(1);
    expect(refused.stdout).toBe("");
    for (const reason of reasons) expect(refused.stderr).toContain(reason);
    expect(this.files()).toEqual(before);
  }
}

/** A prepared workspace; no worker is started, `add` only needs the files. */
async function withWorkspace(
  options: WorkerFixtureOptions,
  body: (fixture: AddFixture) => Promise<void>,
): Promise<void> {
  const proxy = await startRecordingProxy();
  try {
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-automations-add-",
      ...options,
      env: proxyEnvironment(proxy.url),
    });
    try {
      await worker.prepare();
      await body(new AddFixture(worker));
      expect(proxy.requests()).toEqual([]);
    } finally {
      await worker.dispose();
    }
  } finally {
    await proxy.close();
  }
}

test.skipIf(!builtCli)(
  "automations add writes one entry and its prompt file, as list and show describe them",
  async () => {
    await withWorkspace({}, async (fixture) => {
      const original = fixture.config();
      const manifest = readManifest(PACK);

      const added = await fixture.run("add", PACK);
      expect(added).toContain(`Installed "${PACK}" into ${fixture.configPath}`);
      expect(added).toContain(`Prompt: ${fixture.promptPath(PACK)}`);
      // Appended: what the user had stays in front, byte for byte.
      expect(fixture.config().startsWith(original)).toBe(true);
      const entry = {
        id: PACK,
        enabled: true,
        cron: manifest.schedule.cron,
        open_pr: manifest.openPr,
        allow_no_changes: manifest.allowNoChanges,
        prompt_file: `prompts/${PACK}.md`,
      };
      expect(fixture.entries()).toEqual([entry]);
      expect(readFileSync(fixture.promptPath(PACK), "utf8")).toBe(`${bundledPrompt(PACK)}\n`);

      const installed = fixture.files();
      expect(await fixture.run("add", PACK)).toContain(
        `Automation "${PACK}" is already installed; unchanged.`,
      );
      expect(fixture.files()).toEqual(installed);

      await fixture.run("add", PACK, "--id", "nightly-deps", "--disabled");
      expect(fixture.entries()).toEqual([
        entry,
        {
          ...entry,
          id: "nightly-deps",
          enabled: false,
          prompt_file: "prompts/nightly-deps.md",
        },
      ]);
      expect(readFileSync(fixture.promptPath("nightly-deps"), "utf8")).toBe(
        readFileSync(fixture.promptPath(PACK), "utf8"),
      );

      // `show` prints the settings and the prompt that were installed.
      const show = await fixture.run("show", PACK);
      expect(show).toContain(`${manifest.name} (${PACK})\n  ${manifest.description}`);
      expect(show).toContain(`schedule: cron ${entry.cron}\n`);
      expect(show).toContain(`opens PR: ${entry.open_pr ? "yes" : "no"}\n`);
      expect(show).toContain(
        `no-change run succeeds: ${entry.allow_no_changes ? "yes" : "no"}\n\n`,
      );
      expect(show.endsWith(readFileSync(fixture.promptPath(PACK), "utf8").trimEnd())).toBe(true);

      // `list` names exactly the bundled packs, with their schedules.
      const index = JSON.parse(readFileSync(join(CATALOG, "catalog.json"), "utf8")) as {
        packs: string[];
      };
      const list = (await fixture.run("list")).split("\n");
      const rows = list.filter((line) => /^\S/.test(line));
      expect(rows.map((row) => row.split(/\s+/)[0]!)).toEqual(index.packs);
      for (const [position, id] of index.packs.entries()) {
        const pack = readManifest(id);
        expect(rows[position]).toContain(`cron ${pack.schedule.cron}`);
        expect(rows[position]).toContain(pack.openPr ? "opens PR" : "no PR");
        expect(list.map((line) => line.trim())).toContain(pack.description);
      }
    });
  },
  120_000,
);

test.skipIf(!builtCli)(
  "automations add never overwrites an edited entry or an existing prompt file",
  async () => {
    await withWorkspace({}, async (fixture) => {
      await fixture.run("add", PACK);
      const installed = fixture.config();
      const promptPath = fixture.promptPath(PACK);
      const prompt = readFileSync(promptPath, "utf8");
      const entryExists = [
        `Automation id "${PACK}" already exists with different settings.`,
        "Choose another id with --id, or remove the existing entry first.",
      ];

      const cron = `cron = "${readManifest(PACK).schedule.cron}"`;
      for (const [from, to] of [
        [cron, 'cron = "30 5 * * 2"'],
        ["enabled = true", "enabled = false"],
        ["open_pr = true", "open_pr = false"],
      ] as const) {
        const edited = installed.replace(from, to);
        expect(edited).not.toBe(installed);
        writeFileSync(fixture.configPath, edited);
        await fixture.expectRefused([PACK], ...entryExists);
      }
      // Observed (unconfirmed intent): a setting packs do not have, like `model`,
      // is not seen as an edit, so only the untouched files are asserted here.
      writeFileSync(fixture.configPath, `${installed}model = "opus"\n`);
      const withModel = fixture.files();
      await fixture.worker.runCli(["automations", "add", PACK]);
      expect(fixture.files()).toEqual(withModel);

      writeFileSync(fixture.configPath, installed);
      await fixture.expectRefused([PACK, "--disabled"], ...entryExists);

      writeFileSync(promptPath, `${prompt}\nOnly touch packages/api.\n`);
      await fixture.expectRefused([PACK], ...entryExists);
      writeFileSync(promptPath, prompt);
      // Positive control: with the edits undone the same command is accepted.
      expect(await fixture.run("add", PACK)).toContain("already installed; unchanged");

      // A prompt file no entry points at, e.g. one the user wrote by hand.
      const handWritten = fixture.promptPath("docs-drift");
      mkdirSync(dirname(handWritten), { recursive: true });
      writeFileSync(handWritten, "My own notes, no trailing newline");
      await fixture.expectRefused(
        ["docs-drift"],
        `Prompt file ${handWritten} already exists with different content.`,
        "Choose another id with --id, or move the file away first.",
      );
      expect(fixture.entries().map(({ id }) => id)).toEqual([PACK]);

      // The way out that the message names works and keeps the file.
      await fixture.run("add", "docs-drift", "--id", "docs-weekly");
      expect(fixture.entries().map(({ id }) => id)).toEqual([PACK, "docs-weekly"]);
      expect(readFileSync(handWritten, "utf8")).toBe("My own notes, no trailing newline");
    });
  },
  120_000,
);

test.skipIf(!builtCli)(
  "automations add needs a worker repository when the workspace has several",
  async () => {
    const repos = ["fixture", "second", "laptop"];
    const manual = { laptop: "manual_only = true" };
    await withWorkspace({ repos, repoTomlExtra: manual }, async (fixture) => {
      await fixture.expectRefused(
        [PACK],
        "This workspace has multiple repositories; pass --repo <name> (fixture, second).",
      );
      await fixture.expectRefused(
        [PACK, "--repo", "third"],
        'Repo "third" does not match any [[repos]] name (fixture, second).',
      );
      await fixture.expectRefused([PACK, "--repo", "laptop"], 'Repo "laptop" is manual_only');
      await fixture.expectRefused(["no-such-pack", "--repo", "second"], "no-such-pack");
      expect(fixture.entries()).toEqual([]);
      expect(existsSync(fixture.promptsDir)).toBe(false);

      expect(await fixture.run("add", PACK, "--repo", "second")).toContain("Repo: second");
      expect(fixture.entries()).toMatchObject([{ id: PACK, repo: "second" }]);
      // The same pack for another repository needs its own id.
      await fixture.expectRefused(
        [PACK, "--repo", "fixture"],
        `Automation id "${PACK}" already exists with different settings.`,
      );
      await fixture.run("add", PACK, "--repo", "fixture", "--id", "deps-fixture");
      expect(fixture.entries()).toMatchObject([
        { id: PACK, repo: "second" },
        { id: "deps-fixture", repo: "fixture" },
      ]);
    });
  },
  120_000,
);
