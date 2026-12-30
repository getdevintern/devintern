/**
 * Fixtures and a happy-dom harness for the assistant drawer's tests.
 */

import { Window } from "happy-dom";
import { act } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import type { UIMessage } from "ai";

export const CONFIG_INPUT = {
  proposalId: "cfg-1",
  rationale: "Adds a weekly dependency update for web.",
  diff: '--- a/workspace.toml\n+++ b/workspace.toml\n@@ -1,2 +1,3 @@\n [[repos]]\n-name = "old"\n+name = "web"',
  baseHash: "sha256:abc",
};

export const TASK_INPUT = {
  proposalId: "task-1",
  rationale: "The ticket was skipped by routing.",
  repo: "backend",
  title: "Fix flaky retry test",
  body: "It fails once in twenty runs.",
};

export const RUN_INPUT = {
  proposalId: "run-1",
  rationale: "Run the sweep now.",
  automationId: "nightly-flaky-tests",
};

/** One conversation with every part type the drawer renders. */
export const FIXTURE_MESSAGES: UIMessage[] = [
  {
    id: "u1",
    role: "user",
    metadata: { context: { kind: "run", runId: 42 }, contextPrefix: "[Context: run 42]" },
    parts: [{ type: "text", text: "Why did this run fail?" }],
  },
  {
    id: "a1",
    role: "assistant",
    parts: [
      { type: "step-start" },
      { type: "reasoning", text: "Check the workspace first.", state: "done" },
      { type: "text", text: "Here is **what I found**.", state: "done" },
      {
        type: "dynamic-tool",
        toolName: "mcp__devintern__get_run",
        toolCallId: "call-1",
        state: "output-available",
        input: { runId: 42, include: "logs" },
        output: { status: "failed" },
        providerExecuted: true,
      },
      {
        type: "dynamic-tool",
        toolName: "mcp__devintern__list_repos",
        toolCallId: "call-2",
        state: "output-error",
        input: {},
        errorText: "boom",
        providerExecuted: true,
      },
      {
        type: "tool-proposeConfigChange",
        toolCallId: "call-3",
        state: "input-available",
        input: CONFIG_INPUT,
      },
      {
        type: "tool-proposeTask",
        toolCallId: "call-4",
        state: "input-available",
        input: TASK_INPUT,
      },
      {
        type: "tool-proposeRunAutomation",
        toolCallId: "call-5",
        state: "input-available",
        input: RUN_INPUT,
      },
      {
        type: "tool-proposeTask",
        toolCallId: "call-6",
        state: "input-streaming",
        input: { proposalId: "task-2" },
      },
    ],
  } as UIMessage,
];

const DOM_GLOBALS = [
  "MutationObserver",
  "NodeFilter",
  "Element",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLFormElement",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "KeyboardEvent",
  "PointerEvent",
  "MouseEvent",
  "InputEvent",
  "ResizeObserver",
  "IntersectionObserver",
  "HTMLElement",
  "Node",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
  "navigator",
  // The diff view renders into a custom element with its own styles.
  "Document",
  "customElements",
  "ShadowRoot",
  "CSSStyleSheet",
  "SVGElement",
  "HTMLStyleElement",
  "HTMLTemplateElement",
  "HTMLPreElement",
] as const;

export interface FetchCall {
  url: string;
  method: string;
  body?: unknown;
}

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

export async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A happy-dom page with a React root and a routed fetch stub. */
export class AssistantHarness {
  window: Window;
  container: HTMLElement;
  root: Root;
  calls: FetchCall[] = [];
  private readonly realFetch = globalThis.fetch;
  private readonly saved = new Map<string, PropertyDescriptor | undefined>();

  constructor(handler: Handler) {
    this.window = new Window({ url: "http://localhost:4400/" });
    const globals = globalThis as Record<string, unknown>;
    globals.document = this.window.document;
    globals.window = this.window;
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    for (const name of DOM_GLOBALS) {
      this.saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: (this.window as unknown as Record<string, unknown>)[name],
      });
    }
    this.container = this.window.document.createElement("div") as unknown as HTMLElement;
    this.window.document.body.appendChild(this.container as never);
    this.root = createRoot(this.container);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      this.calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
      return handler(url, init);
    }) as typeof fetch;
  }

  writes(): FetchCall[] {
    return this.calls.filter((call) => call.method !== "GET");
  }

  async render(element: ReactElement): Promise<void> {
    await act(async () => {
      this.root.render(element);
      await flush();
    });
  }

  get body(): HTMLElement {
    return this.window.document.body as unknown as HTMLElement;
  }

  async click(element: Element | null | undefined): Promise<void> {
    if (!element) throw new Error("element to click not found");
    await act(async () => {
      element.dispatchEvent(
        new this.window.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      );
      await flush();
    });
  }

  /**
   * Type into a controlled input or textarea. React DOM is first loaded
   * without a `window` (see `test-setup`), so it uses its legacy input-event
   * polyfill: focus the field, change the value, then fire a keyup.
   */
  async type(element: Element | null | undefined, value: string): Promise<void> {
    if (!element) throw new Error("field not found");
    const legacy = element as unknown as Record<string, unknown>;
    legacy.attachEvent ??= () => {};
    legacy.detachEvent ??= () => {};
    const fire = (type: string) =>
      element.dispatchEvent(new this.window.Event(type, { bubbles: true }) as unknown as Event);
    await act(async () => {
      fire("focusin");
      const proto = Object.getPrototypeOf(element) as object;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
      fire("input");
      fire("keyup");
      fire("focusout");
      await flush();
    });
  }

  async settle(rounds = 10): Promise<void> {
    await act(async () => {
      await flush(rounds);
    });
  }

  /**
   * Settle until `done` holds. For work that takes real time, such as loading
   * the lazy drawer, where a fixed number of ticks is not always enough.
   */
  async waitFor(done: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the page");
      await this.settle();
    }
  }

  button(label: string | RegExp, scope: ParentNode = this.body): HTMLButtonElement | null {
    const match = [...scope.querySelectorAll("button")].find((el) => {
      const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
      return typeof label === "string" ? name === label : label.test(name);
    });
    return (match as HTMLButtonElement | undefined) ?? null;
  }

  async close(): Promise<void> {
    await act(async () => {
      this.root.unmount();
      await flush();
    });
    globalThis.fetch = this.realFetch;
    for (const [name, descriptor] of this.saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    const globals = globalThis as Record<string, unknown>;
    delete globals.document;
    delete globals.window;
    await this.window.happyDOM.close();
  }
}
