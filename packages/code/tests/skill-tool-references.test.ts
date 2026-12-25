/**
 * The agent skills in `plugins/devintern/skills` name MCP tools and
 * `devintern worker` subcommands in prose, so nothing else fails when a tool is
 * renamed or left out of a profile. These tests keep the skill text in step
 * with what the MCP server and the CLI actually register, and with what the
 * agent sandbox lets a skill's commands write.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import type { McpProfile } from "../src/lib/mcp/profiles";

const SKILLS_DIR = join(import.meta.dir, "..", "..", "..", "plugins", "devintern", "skills");
const WORKER_CLI = join(import.meta.dir, "..", "src", "lib", "worker", "cli.ts");

/** The skill a coding agent follows with `devintern mcp --profile delegate`. */
const DELEGATE_SKILL = "devintern-delegate/SKILL.md";

/** A line may name a `full`-only tool in the delegate skill when it says so. */
const FULL_PROFILE_MARKER = /`full` profile|--profile full/;

async function toolNames(profile: McpProfile): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "skill-refs-"));
  const server = createDevinternMcpServer({ workspaceDir: dir }, profile);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md"))
    .map((path) => join(dir, path))
    .sort();
}

interface Mention {
  file: string;
  line: number;
  text: string;
  name: string;
}

/** Backticked `snake_case` names, with the line they appear on. */
function snakeCaseMentions(): Mention[] {
  const mentions: Mention[] = [];
  for (const path of markdownFiles(SKILLS_DIR)) {
    const file = relative(SKILLS_DIR, path);
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((text, index) => {
        for (const match of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
          mentions.push({ file, line: index + 1, text, name: match[1] });
        }
      });
  }
  return mentions;
}

/** `devintern worker <subcommand>` invocations named in the skills. */
function workerSubcommandMentions(): Array<{ file: string; subcommand: string }> {
  const mentions: Array<{ file: string; subcommand: string }> = [];
  for (const path of markdownFiles(SKILLS_DIR)) {
    const file = relative(SKILLS_DIR, path);
    for (const match of readFileSync(path, "utf8").matchAll(/devintern worker ([a-z][a-z-]*)/g)) {
      mentions.push({ file, subcommand: match[1] });
    }
  }
  return mentions;
}

/** Subcommands `runWorkerCommand` dispatches, read from its source. */
function workerSubcommands(): Set<string> {
  const source = readFileSync(WORKER_CLI, "utf8");
  const names = new Set<string>();
  for (const match of source.matchAll(/subcommand === "([a-z-]+)"/g)) names.add(match[1]);
  const readSet = /const WORKER_READ_SUBCOMMANDS = new Set\(\[([^\]]*)\]\)/.exec(source);
  for (const match of readSet?.[1].matchAll(/"([a-z-]+)"/g) ?? []) names.add(match[1]);
  return names;
}

const where = (mention: Mention) => `${mention.file}:${mention.line} \`${mention.name}\``;

describe("skill references", () => {
  test("every tool-shaped name a skill mentions is a registered MCP tool", async () => {
    const full = new Set(await toolNames("full"));
    // Every tool starts with a verb (get_, list_, propose_, …); a mention that
    // starts with one but is not registered is a renamed or removed tool.
    // Error codes and config keys use other prefixes, so they pass through.
    const verbs = new Set([...full].map((name) => name.split("_")[0]));
    const unknown = snakeCaseMentions()
      .filter((mention) => verbs.has(mention.name.split("_")[0]) && !full.has(mention.name))
      .map(where);
    expect(unknown).toEqual([]);
  });

  test("the delegate skill names only delegate-profile tools, unless a line marks them full", async () => {
    const full = new Set(await toolNames("full"));
    const delegate = new Set(await toolNames("delegate"));
    const unmarked = snakeCaseMentions()
      .filter((mention) => mention.file === DELEGATE_SKILL)
      .filter((mention) => full.has(mention.name) && !delegate.has(mention.name))
      .filter((mention) => !FULL_PROFILE_MARKER.test(mention.text))
      .map(where);
    expect(unmarked).toEqual([]);
  });

  test("every `devintern worker` subcommand a skill mentions exists", () => {
    const known = workerSubcommands();
    expect(known.has("add")).toBe(true);
    expect(known.has("plans")).toBe(true);
    const unknown = workerSubcommandMentions()
      .filter((mention) => !known.has(mention.subcommand))
      .map((mention) => `${mention.file}: devintern worker ${mention.subcommand}`);
    expect([...new Set(unknown)]).toEqual([]);
  });

  test("no skill uses the shared /tmp, which a sandboxed run cannot write", () => {
    const literal = markdownFiles(SKILLS_DIR).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((text, index) =>
          // `${TMPDIR:-/tmp}` and prose naming the bare directory are fine.
          text.includes("/tmp/") ? [`${relative(SKILLS_DIR, path)}:${index + 1} ${text}`] : [],
        ),
    );
    expect(literal).toEqual([]);
  });
});
