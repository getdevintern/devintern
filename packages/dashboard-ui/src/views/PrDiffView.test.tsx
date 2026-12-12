/** The diff view's loading, error, unavailable, empty, truncated, and file states. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import type { PrDiffFile, PrDiffResponse } from "@/lib/agent-prs";
import { BIG_FILE_LINES, initiallyOpenFiles } from "@/lib/pr-diff";
import { parseHash, prDiffHash } from "@/lib/routes";
import { AgentPrsTable } from "@/views/AgentPrsView";
import PrDiffView from "@/views/PrDiffView";

const PR_URL = "https://github.com/acme/widgets/pull/42";
const TARGET = { provider: "github", repo: "acme/widgets", number: 42 };
const PATCH = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-one\n+two\n";

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "SVGElement",
  "HTMLStyleElement",
  "HTMLTemplateElement",
  "HTMLPreElement",
  "ShadowRoot",
  "customElements",
  "CSSStyleSheet",
  "ResizeObserver",
  "IntersectionObserver",
  "MutationObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let domWindow: Window;
let root: Root;
let container: HTMLElement;
let requested: string[];

function file(overrides: Partial<PrDiffFile> = {}): PrDiffFile {
  return {
    path: "a.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: PATCH,
    ...overrides,
  };
}

function loaded(files: PrDiffFile[], extra: { totalFiles?: number; moreFiles?: boolean } = {}) {
  return {
    available: true,
    prUrl: PR_URL,
    files,
    totalFiles: files.length,
    moreFiles: false,
    ...extra,
  } satisfies PrDiffResponse;
}

beforeEach(() => {
  domWindow = new Window({ url: "http://localhost/", width: 1280 });
  const source = domWindow as unknown as Record<string, unknown>;
  for (const name of GLOBALS) {
    saved.set(name, globals[name]);
    const value = name === "window" ? domWindow : source[name];
    globals[name] =
      typeof value === "function" && name.endsWith("AnimationFrame")
        ? value.bind(domWindow)
        : value;
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  requested = [];
});

afterEach(async () => {
  await act(async () => root.unmount());
  await domWindow.happyDOM.close();
  for (const [name, value] of saved) {
    if (value === undefined) delete globals[name];
    else globals[name] = value;
  }
  delete globals.IS_REACT_ACT_ENVIRONMENT;
  globalThis.fetch = realFetch;
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function render(...responses: Array<{ status?: number; body: unknown }>): Promise<void> {
  globalThis.fetch = (async (url: string) => {
    const next = responses[Math.min(requested.length, responses.length - 1)]!;
    requested.push(String(url));
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  await act(async () => {
    root.render(createElement(PrDiffView, { target: TARGET }));
    await flush();
  });
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(
      new domWindow.MouseEvent("click", { bubbles: true }) as unknown as Event,
    );
    await flush();
  });
}

const text = (): string => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((el) => el.textContent === label);
const fileHead = (path: string) =>
  container.querySelector(`section[aria-label="${path}"] .prd-file-head`);

test("shows a loading state until the diff arrives", async () => {
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  await act(async () => root.render(createElement(PrDiffView, { target: TARGET })));

  expect(container.querySelector('[aria-label="Loading diff"]')).toBeTruthy();
});

test("a host error shows the message and the PR link, and can be retried", async () => {
  await render(
    { status: 502, body: { error: "GitHub answered 500.", prUrl: PR_URL } },
    { body: loaded([file()]) },
  );

  expect(text()).toContain("Could not load the diff");
  expect(text()).toContain("GitHub answered 500.");
  expect(container.querySelector(`a[href="${PR_URL}"]`)).toBeTruthy();

  await click(button("Retry"));
  expect(text()).toContain("1 changed file");
  expect(requested).toHaveLength(2);
  expect(requested[0]).toBe("/api/agent-prs/diff?provider=github&repo=acme%2Fwidgets&number=42");
});

test("an unavailable diff says why and links to the host", async () => {
  await render({ body: { available: false, prUrl: PR_URL, reason: "No token configured." } });

  expect(text()).toContain("Diff not available");
  expect(text()).toContain("No token configured.");
  expect(container.querySelector(`a[href="${PR_URL}"]`)).toBeTruthy();
});

test("a PR without file changes has an empty state", async () => {
  await render({ body: loaded([]) });

  expect(text()).toContain("No changed files");
});

test("lists files with counts, explains omissions, and flags truncation", async () => {
  await render({
    body: loaded(
      [
        file(),
        file({ path: "logo.png", additions: 0, deletions: 0, patch: undefined, omitted: "binary" }),
        file({
          path: "dump.sql",
          additions: null,
          deletions: null,
          patch: undefined,
          omitted: "too-large",
        }),
      ],
      { totalFiles: 10, moreFiles: true },
    ),
  });

  const list = container.querySelector('[aria-label="Changed files"]')?.textContent;
  expect(list).toContain("a.ts+1−1");
  expect(list).toContain("dump.sqlnot shown+–−–");
  expect(text()).toContain("This diff is truncated.");
  expect(text()).toContain("7 of 10 files are not listed.");
  expect(text()).toContain("1 file is too large to show here.");
  expect(text()).toContain("Binary file, or no text changes.");
});

test("each file renders its own diff and collapses; big files start closed", async () => {
  await render({
    body: loaded([
      file(),
      file({ path: "b.ts", patch: PATCH.replaceAll("a.ts", "b.ts") }),
      file({ path: "big.ts", additions: BIG_FILE_LINES + 1 }),
    ]),
  });
  const diffs = () => container.querySelectorAll("diffs-container").length;

  expect(diffs()).toBe(2);
  expect(fileHead("big.ts")?.getAttribute("aria-expanded")).toBe("false");

  await click(fileHead("a.ts"));
  expect(diffs()).toBe(1);

  await click(fileHead("big.ts"));
  expect(diffs()).toBe(2);
});

test("wide screens offer unified and split", async () => {
  await render({ body: loaded([file()]) });

  expect(button("Unified")).toBeTruthy();
  expect(button("Split")).toBeTruthy();
});

test("narrow screens stay unified, with no toggle", async () => {
  domWindow.happyDOM.setViewport({ width: 400 });
  await render({ body: loaded([file()]) });

  expect(text()).toContain("1 changed file");
  expect(button("Split")).toBeUndefined();
});

test("lockfiles and files past the line budget start collapsed", () => {
  const many = Array.from({ length: 10 }, (_, i) => file({ path: `f${i}`, additions: 300 }));

  expect(initiallyOpenFiles([file({ path: "bun.lock" })]).size).toBe(0);
  expect(initiallyOpenFiles(many).size).toBe(4);
});

test("each listed PR links to its diff page and keeps the host link", () => {
  const html = renderToStaticMarkup(
    createElement(AgentPrsTable, {
      prs: [
        {
          provider: "gitlab",
          instanceUrl: "https://gitlab.example.com",
          repo: "group/sub/app",
          prNumber: 3,
          prUrl: "https://gitlab.example.com/group/sub/app/-/merge_requests/3",
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    }),
  );
  const target = {
    provider: "gitlab",
    repo: "group/sub/app",
    number: 3,
    instance: "https://gitlab.example.com",
  };

  expect(html).toContain(`href="${prDiffHash(target).replaceAll("&", "&amp;")}"`);
  expect(html).toContain('href="https://gitlab.example.com/group/sub/app/-/merge_requests/3"');
  expect(parseHash(prDiffHash(target))).toEqual({ view: "pr-diff", target });
});
