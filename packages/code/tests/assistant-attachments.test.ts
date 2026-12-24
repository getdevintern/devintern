import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { attachmentNote, parseMessageFiles } from "../src/lib/assistant/message-files";
import { pageChatDeniedPaths } from "../src/lib/assistant/turn-policy";
import { parseChatRequest } from "../src/lib/assistant/ui-message";
import { injectedAttachmentsDir } from "../src/lib/state/injected-task-files";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { MAX_INJECTED_ATTACHMENTS } from "../src/lib/workspace/attachment-files";
import { chatUploadsDir, saveMessageUploads } from "../src/lib/workspace/chat-uploads";
import { enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { updateInjectedTask } from "../src/lib/workspace/task-update";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-chat-uploads-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

const dataUrl = (text: string) => `data:text/markdown;base64,${btoa(text)}`;

function chatBody(parts: unknown[]) {
  return { id: "chat1", messages: [{ id: "msg1", role: "user", parts }] };
}

describe("assistant message files", () => {
  test("stores a reference, not the bytes, and tells the agent where to read", () => {
    const parsed = parseChatRequest(
      chatBody([
        { type: "text", text: "Plan this" },
        {
          type: "file",
          mediaType: "text/markdown",
          filename: "../My Spec.md",
          url: dataUrl("# A"),
        },
      ]),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const { message, uploads = [] } = parsed.value;
    expect(message.parts[1]).toEqual({
      type: "file",
      mediaType: "text/markdown",
      filename: "My_Spec.md",
      url: "attachment:msg1/My_Spec.md",
    });

    saveMessageUploads(workspaceDir, "chat1", "msg1", uploads);
    const path = join(chatUploadsDir(workspaceDir, "chat1"), "msg1", "My_Spec.md");
    expect(readFileSync(path, "utf8")).toBe("# A");
    expect(attachmentNote(workspaceDir, "chat1", message)).toContain(`- ${path}`);

    // A retry re-sends the stored reference: nothing to write again.
    const resent = parseChatRequest(chatBody(message.parts));
    expect(resent.ok && resent.value.uploads).toBeFalsy();
    expect(resent.ok && resent.value.message.parts).toEqual(message.parts);
  });

  test("refuses other URLs and too many files", () => {
    const file = { type: "file", filename: "a.txt", url: dataUrl("a") };
    expect(parseMessageFiles("msg1", [{ ...file, url: "file:///etc/passwd" }]).ok).toBe(false);
    expect(parseMessageFiles("msg1", [{ ...file, url: "attachment:other/a.txt" }]).ok).toBe(false);
    expect(
      parseMessageFiles(
        "msg1",
        Array.from({ length: MAX_INJECTED_ATTACHMENTS + 1 }, () => file),
      ).ok,
    ).toBe(false);
  });

  test("a page chat reads its own uploads and no other chat's", () => {
    for (const chat of ["mine", "other"]) {
      saveMessageUploads(workspaceDir, chat, "m", [{ name: "a.txt", data: Buffer.from("a") }]);
    }
    const denied = pageChatDeniedPaths({
      workspaceDir,
      chatDir: join(workspaceDir, "assistant", "chats", "mine"),
      uploadsDir: chatUploadsDir(workspaceDir, "mine"),
      claudeDir: join(workspaceDir, "claude"),
    });
    expect(denied).toContain(chatUploadsDir(workspaceDir, "other"));
    expect(denied).not.toContain(chatUploadsDir(workspaceDir, "mine"));
  });
});

describe("tasks naming a chat upload", () => {
  function enqueue(body: string) {
    const store = new InjectedTaskStore(join(workspaceDir, "queue.db"));
    try {
      return enqueueInjectedTask(store, workspaceDir, { repo: "web", title: "Build it", body })
        .task;
    } finally {
      store.close();
    }
  }

  test("gets its own copy and points at it", () => {
    saveMessageUploads(workspaceDir, "chat1", "msg1", [
      { name: "spec.md", data: Buffer.from("# Spec") },
    ]);
    const upload = join(chatUploadsDir(workspaceDir, "chat1"), "msg1", "spec.md");
    const task = enqueue(`Follow ${upload}. Again: \`${upload}\``);
    const copy = join(injectedAttachmentsDir(task.taskFile), "spec.md");

    expect(readFileSync(copy, "utf8")).toBe("# Spec");
    const prompt = readFileSync(task.taskFile, "utf8");
    expect(prompt).toContain(`Follow ${copy}. Again: \`${copy}\``);
    expect(prompt).toContain("## Attachments");
    expect(prompt).not.toContain(upload);
  });

  test("an edited body keeps the attached files and copies newly named uploads", () => {
    saveMessageUploads(workspaceDir, "chat1", "msg1", [
      { name: "spec.md", data: Buffer.from("# Spec") },
    ]);
    saveMessageUploads(workspaceDir, "chat1", "msg2", [
      { name: "spec.md", data: Buffer.from("# Newer") },
    ]);
    const first = join(chatUploadsDir(workspaceDir, "chat1"), "msg1", "spec.md");
    const second = join(chatUploadsDir(workspaceDir, "chat1"), "msg2", "spec.md");
    const store = new InjectedTaskStore(join(workspaceDir, "queue.db"));
    try {
      const { task } = enqueueInjectedTask(store, workspaceDir, {
        repo: "web",
        title: "Build it",
        body: `Read ${first}`,
        attachments: [{ name: "shot.png", data: Buffer.from("png") }],
      });
      const dir = injectedAttachmentsDir(task.taskFile);
      const edit = (body: string) =>
        updateInjectedTask(store, task.taskKey, { body }, { actor: "cli" }).task!.body;

      // A rebuilt body (the plan supervisor's) still names the upload.
      const rebuilt = edit(`Read ${first} v2`);
      expect(rebuilt).toStartWith(`Read ${join(dir, "spec.md")} v2\n\n## Attachments`);
      expect(rebuilt).toContain(`- \`${join(dir, "shot.png")}\` (image)`);
      expect(readdirSync(dir).sort()).toEqual(["shot.png", "spec.md"]);

      // An edit of the stored body, plus another upload with the same name.
      const extended = edit(`${rebuilt}\nAlso ${second}`);
      expect(extended).toContain(`Also ${join(dir, "spec-2.md")}`);
      expect(extended.match(/## Attachments/g)).toHaveLength(1);
      expect(extended.match(/^- `/gm)).toHaveLength(3);
      expect(readFileSync(join(dir, "spec.md"), "utf8")).toBe("# Spec");
      expect(readFileSync(join(dir, "spec-2.md"), "utf8")).toBe("# Newer");
      expect(readFileSync(task.taskFile, "utf8")).toContain(extended.trimEnd());
    } finally {
      store.close();
    }
  });

  test("never copies a link or a path that leaves the uploads", () => {
    saveMessageUploads(workspaceDir, "chat1", "msg1", [{ name: "a.txt", data: Buffer.from("a") }]);
    const dir = join(chatUploadsDir(workspaceDir, "chat1"), "msg1");
    writeFileSync(join(workspaceDir, ".env"), "SECRET=1");
    symlinkSync(join(workspaceDir, ".env"), join(dir, "link.txt"));
    const task = enqueue(`${join(dir, "link.txt")} ${dir}/../../../../.env`);

    expect(existsSync(injectedAttachmentsDir(task.taskFile))).toBe(false);
  });
});
