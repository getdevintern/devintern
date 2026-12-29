import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { locateElement, pageCall, readPageState } from "./page-scripts";
import type { LocateRequest, LocateResult } from "./page-scripts";

let window: Window;
let scrolled: string[];

beforeEach(() => {
  window = new Window();
  scrolled = [];
});
afterEach(() => window.close());

/** Set the page's content. happy-dom has no layout: `data-hidden` marks a box of no size. */
function render(html: string): void {
  window.document.body.innerHTML = html;
  for (const element of window.document.querySelectorAll("*")) {
    const size = element.hasAttribute("data-hidden") ? 0 : 20;
    // Defined per element: other test files leave read-only stubs on the prototype.
    Object.defineProperties(element, {
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ x: 0, y: 0, width: size, height: size }),
      },
      scrollIntoView: { configurable: true, value: () => scrolled.push(element.id) },
    });
  }
}

/** Run the serialized call the way the browser does: as source, with page globals only. */
function evaluate<A, R>(fn: (arg: A) => R, arg: A): R {
  const run = new Function(
    "document",
    "getComputedStyle",
    "location",
    `return ${pageCall(fn, arg)}`,
  );
  return run(window.document, window.getComputedStyle.bind(window), window.location) as R;
}
const locate = (request: LocateRequest): LocateResult => evaluate(locateElement, request);

test("click finds a control by its whole label, in the content first", () => {
  render(`
    <nav><button id="nav">Merged</button></nav>
    <main><a href="https://x.example"><button id="link">Merged</button></a>
    <button id="off" disabled>Merged</button><button id="gone" data-hidden>Merged</button>
    <button id="long">Merged elsewhere</button><button id="tab" role="tab">Merged<b>12</b></button>
    <button id="icon" aria-label="Copy branch"></button></main>`);
  expect(locate({ mode: "click", text: "merged" }).found).toBe(true);
  expect(locate({ mode: "click", text: "Merged 12" }).found).toBe(true);
  expect(locate({ mode: "click", text: "Copy branch" }).found).toBe(true);
  expect(scrolled).toEqual(["tab", "tab", "icon"]);
});

test("click on an unknown label lists the visible ones", () => {
  render(`<main><button>Open</button><button data-hidden>No</button>
    <p>Merged</p><button>Merged elsewhere</button></main>`);
  expect(locate({ mode: "click", text: "Merged" })).toEqual({
    found: false,
    available: ["Open", "Merged elsewhere"],
  });
});

test("focus prefers exact text, then headings, over containers and navigation", () => {
  render(`
    <nav><a id="nav">By harness</a></nav>
    <main id="main"><p id="p">See By harness below</p>
    <section id="section"><h2 id="h2">By  Harness</h2></section><h3 id="h3">All by harness rows</h3></main>`);
  expect(locate({ mode: "focus", text: "By harness" }).found).toBe(true);
  expect(locate({ mode: "focus", text: "all by" }).found).toBe(true);
  expect(locate({ mode: "focus", text: "see by" }).found).toBe(true);
  expect(scrolled).toEqual(["h2", "h3", "p"]);
  expect(locate({ mode: "focus", text: "absent" })).toEqual({ found: false, available: [] });
});

test("target text is data, never a selector or code", () => {
  render(`<main><button id="b">x</button></main>`);
  for (const text of [
    "#b",
    "button",
    `"}); document.body.innerHTML = ""; ({"`,
    "${1}",
    "</script>",
  ]) {
    expect(locate({ mode: "click", text }).found).toBe(false);
    expect(locate({ mode: "focus", text }).found).toBe(false);
  }
  expect(window.document.getElementById("b")).not.toBeNull();
});

test("the page state reports an empty app and announced loading", () => {
  render(`<div id="root"></div>`);
  expect(evaluate(readPageState, null).rendered).toBe(false);
  render(`<div id="root"><p aria-busy="true">Loading</p></div>`);
  expect(evaluate(readPageState, null)).toMatchObject({ rendered: true, idle: false });
});
