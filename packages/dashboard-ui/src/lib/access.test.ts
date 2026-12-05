import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueuedWork } from "@/components/overview/QueuedWork";
import { SidebarHelp } from "@/components/SidebarHelp";
import {
  accessAllows,
  AccessProvider,
  callerLabel,
  fetchAccessMe,
  parseAccessMe,
  READ_ONLY_HINT,
} from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import type { QueuedWorkItem } from "@/lib/api";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const READER: AccessMe = {
  caller: { kind: "tailscale", login: "alice@example.com", name: "Alice" },
  level: "read",
};

test("parses /api/access/me and rejects other shapes", () => {
  expect(parseAccessMe({ caller: { kind: "local" }, level: "admin" })).toEqual({
    caller: { kind: "local" },
    level: "admin",
    pageChatLevel: "admin",
  });
  expect(
    parseAccessMe({
      caller: { kind: "token", tokenId: "abc", label: "ci", level: "act" },
      level: "act",
    }),
  ).toEqual({
    caller: { kind: "token", tokenId: "abc", label: "ci", level: "act" },
    level: "act",
    pageChatLevel: "admin",
  });
  expect(
    parseAccessMe({ caller: { kind: "local" }, level: "act", pageChatLevel: "act" })?.pageChatLevel,
  ).toBe("act");
  expect(
    parseAccessMe({ caller: { kind: "remote-anonymous", origin: "x" }, level: null })?.level,
  ).toBe(null);
  expect(parseAccessMe({ caller: { kind: "root" }, level: "admin" })).toBeNull();
  expect(parseAccessMe("nope")).toBeNull();
});

test("fetchAccessMe is null when the server does not answer it", async () => {
  globalThis.fetch = (async () =>
    new Response("not found", { status: 404 })) as unknown as typeof fetch;
  expect(await fetchAccessMe()).toBeNull();
});

test("levels gate controls; an unknown caller is allowed (the server still checks)", () => {
  expect(accessAllows(null, "admin")).toBe(true);
  expect(accessAllows(READER, "read")).toBe(true);
  expect(accessAllows(READER, "act")).toBe(false);
  expect(accessAllows({ ...READER, level: null }, "read")).toBe(false);
  expect(accessAllows({ caller: { kind: "local" }, level: "admin" }, "act")).toBe(true);
});

test("identity labels", () => {
  expect(callerLabel({ kind: "local" })).toBe("this machine");
  expect(callerLabel(READER.caller)).toBe("alice@example.com");
  expect(callerLabel({ kind: "token", tokenId: "a", label: "ci", level: "read" })).toBe(
    "token: ci",
  );
});

const adHoc: QueuedWorkItem = {
  id: "ad-hoc:1",
  kind: "ad-hoc",
  title: "Fix the flaky test",
  taskKey: "local-fix-the-flaky-test",
  actor: "dashboard:alice@example.com",
  createdAt: 0,
};

function withAccess(me: AccessMe | null, element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(AccessProvider, { value: me }, element));
}

test("controls above the caller's level are disabled with the read-only hint", () => {
  const queue = createElement(QueuedWork, { items: [adHoc], total: 1, now: 0 });
  const readOnly = withAccess(READER, queue);
  expect(readOnly).toContain("Cancel task");
  expect(readOnly).toContain("disabled");
  expect(readOnly).toContain(READ_ONLY_HINT.slice(0, 30));
  const owner = withAccess({ caller: { kind: "local" }, level: "admin" }, queue);
  expect(owner).not.toContain(READ_ONLY_HINT.slice(0, 30));
});

test("the sidebar footer shows who this device is", () => {
  expect(withAccess(READER, createElement(SidebarHelp))).toContain("alice@example.com · read");
  expect(
    withAccess({ caller: { kind: "local" }, level: "admin" }, createElement(SidebarHelp)),
  ).toContain("this machine");
});
