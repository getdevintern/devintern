import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantChatFixture } from "../../helpers/assistant-chat";
import type { ChatScript, StoredMessage } from "../../helpers/assistant-chat";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { unixSocketSkipReason } from "../../helpers/unix-socket";
import { cliPath } from "../../helpers/worker";

const builtCli = existsSync(cliPath);
// Every turn that reaches the harness starts the MCP bridge on a Unix socket.
const skipReason = await unixSocketSkipReason();
if (skipReason) console.warn(`Skipping assistant chat turns: ${skipReason}`);
const turns = test.skipIf(!builtCli || skipReason !== undefined);

let fixture: AssistantChatFixture | undefined;
afterEachCleanup(async () => {
  const current = fixture;
  fixture = undefined;
  await current?.dispose();
});

async function start(script: ChatScript): Promise<AssistantChatFixture> {
  fixture = await AssistantChatFixture.start(script);
  return fixture;
}

/** Claude Code's recorded `stream-json` output at a five-hour limit. */
const recordedLimit = JSON.parse(
  readFileSync(
    join(
      import.meta.dir,
      "../../../agent-harness/tests/fixtures/usage-limits/claude-code/five-hour-limit-events.json",
    ),
    "utf8",
  ),
) as { stdout: string; exitCode: number; expect: { resetsAt: string } };

const textOf = (message: StoredMessage) => message.parts.map((part) => part.text ?? "").join("");

/** Poll until `check` holds, with a deadline. */
async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

turns(
  "a chat turn streams, is stored, resumes its session, reconnects and proposes",
  async () => {
    const chat = await start([
      { text: "First answer." },
      { text: "Part one. ", hold: true, rest: "Part two." },
      {
        text: "Proposing. ",
        proposeConfig: ["max_concurrency = 1", "max_concurrency = 2"],
        rest: "Apply the card.",
      },
    ]);

    const first = await chat.send("chat-a", "What is configured?");
    const chunks = await first.finish();
    expect(first.text).toBe("First answer.");
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "start",
      "start-step",
      "text-start",
      "text-delta",
      "text-end",
      "finish-step",
      "finish",
    ]);
    const listed = await chat.json<{ chats: Array<{ id: string; active: boolean }> }>(
      "/api/assistant/chats",
    );
    expect(listed.chats).toMatchObject([{ id: "chat-a", active: false }]);
    expect((await chat.messages("chat-a")).map((m) => [m.role, textOf(m)])).toEqual([
      ["user", "What is configured?"],
      ["assistant", "First answer."],
    ]);

    // The second message resumes the first turn's session; its client drops mid-reply.
    const second = await chat.send("chat-a", "Tell me more.");
    await second.waitForText("Part one.");
    await second.disconnect();
    const [one, two] = chat.entries("turn");
    expect(one!.flags).not.toContain("--resume");
    expect(two!.flags[two!.flags.indexOf("--resume") + 1]).toBe(one!.session);

    const replay = chat.openStream(await chat.reconnect("chat-a"));
    await replay.waitForText("Part one.");
    expect(replay.text).toBe("Part one. ");
    chat.release(1);
    const replayed = await replay.finish();
    expect(replay.text).toBe("Part one. Part two.");
    expect(replayed.at(-1)?.type).toBe("finish");
    expect((await chat.reconnect("chat-a")).status).toBe(204);
    expect(chat.entries("turn")).toHaveLength(2);

    const before = chat.workspaceToml;
    await (await chat.send("chat-a", "Run two tasks at once.")).finish();
    const messages = await chat.messages("chat-a");
    expect(messages).toHaveLength(6);
    const card = messages[5]!.parts.find((part) => part.input?.proposalId);
    expect(card?.type).toStartWith("tool-");
    const proposalId = card!.input!.proposalId!;
    const shown = await chat.cli(["worker", "proposals", "show", proposalId, "--json"]);
    expect(JSON.parse(shown)).toMatchObject({ kind: "workspace_config", status: "pending" });
    expect(chat.workspaceToml).toBe(before);
    // Positive control: applying that proposal is what changes the file.
    const applied = await chat.post(`/api/assistant/proposals/${proposalId}/apply`);
    expect(applied.status).toBe(200);
    expect(chat.workspaceToml).toContain("max_concurrency = 2");
    await chat.assertContained();
  },
  120_000,
);

turns(
  "stop keeps the partial answer, and a usage limit pauses further messages",
  async () => {
    const chat = await start([
      { text: "Half an answer", hold: true, rest: " never sent." },
      { text: "Working again." },
      // The plain line Claude Code writes without event output (a recorded fixture).
      { text: "", limit: "You've hit your 5-hour limit · resets 10:50pm (Asia/Ho_Chi_Minh)" },
      { text: "Limit cleared." },
      { text: "", recorded: recordedLimit },
    ]);

    const running = await chat.send("chat-b", "Start something long.");
    await running.waitForText("Half an answer");
    const { pid, session } = chat.entries("turn")[0]!;
    expect(alive(pid)).toBe(true);
    const stopped = await chat.post("/api/assistant/chat/chat-b/stop");
    expect(await stopped.json()).toEqual({ stopped: true });
    expect((await running.finish()).at(-1)?.type).toBe("abort");
    await until("the stopped harness to exit", () => !alive(pid));
    expect(textOf((await chat.messages("chat-b"))[1]!)).toBe("Half an answer");

    // The chat's slot is freed once the process is reaped, shortly after it exits.
    await until("the chat to go idle", async () => {
      const { chat: summary } = await chat.json<{ chat: { active: boolean } }>(
        "/api/assistant/chats/chat-b",
      );
      return !summary.active;
    });
    const next = await chat.send("chat-b", "Try again.");
    await next.finish();
    expect(next.text).toBe("Working again.");
    const resumed = chat.entries("turn")[1]!.flags;
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(session);

    const before = Date.now();
    const limited = await (await chat.send("chat-b", "One more.")).finish();
    const error = limited.find((chunk) => chunk.type === "error")?.errorText;
    expect(error).toContain("Claude Code hit its usage limit. The assistant is paused until");
    const { limitedUntil } = await chat.json<{ limitedUntil: number }>("/api/assistant/status");
    expect(limitedUntil).toBeGreaterThan(before);
    const status = JSON.parse(await chat.cli(["worker", "status", "--json"])) as {
      usage: { harnesses: Array<{ name: string; limited: boolean; limitedUntil?: string }> };
    };
    const harness = status.usage.harnesses.find((entry) => entry.name === "claude-code");
    expect(harness?.limited).toBe(true);
    expect(Date.parse(harness!.limitedUntil!)).toBe(limitedUntil);

    const refused = await (await chat.send("chat-c", "Are you there?")).finish();
    expect(refused.find((chunk) => chunk.type === "error")?.errorText).toContain("paused until");
    expect(chat.entries("turn")).toHaveLength(3);
    // Positive control: with the limit cleared the same kind of message starts the harness.
    expect((await chat.post("/api/harnesses/claude-code/clear-limit")).status).toBe(200);
    await (await chat.send("chat-c", "Are you there now?")).finish();
    expect(chat.entries("turn")).toHaveLength(4);

    // The same limit as typed events: the pause ends at the reset the event names.
    const typed = await (await chat.send("chat-c", "And now?")).finish();
    const typedErrors = typed.filter((chunk) => chunk.type === "error");
    expect(typedErrors).toHaveLength(1);
    expect(typedErrors[0]!.errorText).toContain("The assistant is paused until");
    const paused = await chat.json<{ limitedUntil: number }>("/api/assistant/status");
    expect(paused.limitedUntil).toBe(Date.parse(recordedLimit.expect.resetsAt));
    const again = await (await chat.send("chat-d", "Still there?")).finish();
    expect(again.find((chunk) => chunk.type === "error")?.errorText).toContain("paused until");
    expect(chat.entries("turn")).toHaveLength(5);
    await chat.assertContained();
  },
  120_000,
);

turns(
  "an attached file reaches the turn and the delegated run; 11 files are refused",
  async () => {
    const chat = await start([{ text: "Delegating. ", delegate: "fixture", rest: "Queued." }]);
    const spec = `Greet the world. ${crypto.randomUUID()}`;

    await (await chat.send("chat-d", "Do what the spec says.", { "spec.txt": spec })).finish();
    const uploads = join(chat.worker.workspaceDir, "assistant", "uploads", "chat-d");
    const [messageId] = readdirSync(uploads);
    const upload = join(uploads, messageId!, "spec.txt");
    expect(readFileSync(upload, "utf8")).toBe(spec);
    const turn = chat.entries("turn")[0]!;
    expect(turn.prompt).toContain(`- ${upload}`);
    expect(turn.uploadContent).toBe(spec);
    expect((await chat.messages("chat-d"))[0]!.parts.at(-1)?.url).toBe(
      `attachment:${messageId}/spec.txt`,
    );

    await until("the delegated run", () => chat.entries("run-file").length > 0);
    const [copy] = chat.entries("run-file");
    expect(copy!.path).not.toContain("/assistant/uploads/");
    expect(copy!.content).toBe(spec);
    await until("the run to settle", () => chat.worker.injectedRows()[0]?.status === "done");

    const files = Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`f${n}.txt`, "x"]));
    const refused = await chat.sendRaw("chat-e", "Too many.", files);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "attach at most 10 files" });
    expect(chat.entries("turn")).toHaveLength(1);
    expect(existsSync(join(uploads, "..", "chat-e"))).toBe(false);
    await chat.assertContained();
  },
  120_000,
);
