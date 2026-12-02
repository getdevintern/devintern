import { expect, test } from "bun:test";

import { centerHorizontally } from "@/lib/scroll";

function rect(left: number, width: number): DOMRect {
  return {
    left,
    width,
    right: left + width,
    top: 0,
    bottom: 0,
    height: 0,
    x: left,
    y: 0,
  } as DOMRect;
}

function fakeContainer(scrollLeft: number) {
  return {
    scrollLeft,
    scrollWidth: 1000,
    clientWidth: 300,
    getBoundingClientRect: () => rect(0, 300),
  } as unknown as HTMLElement;
}

const child = (left: number, width = 100) =>
  ({ getBoundingClientRect: () => rect(left, width) }) as unknown as Element;

test("scrolls the container so the child is centred", () => {
  const container = fakeContainer(0);
  centerHorizontally(container, child(500));
  // Child centre 550, container centre 150: scroll by 400.
  expect(container.scrollLeft).toBe(400);
});

test("clamps to the scrollable range", () => {
  const start = fakeContainer(100);
  centerHorizontally(start, child(-100));
  expect(start.scrollLeft).toBe(0);
  const end = fakeContainer(600);
  centerHorizontally(end, child(900));
  expect(end.scrollLeft).toBe(700);
});

test("leaves an already centred child alone", () => {
  const container = fakeContainer(250);
  centerHorizontally(container, child(100));
  expect(container.scrollLeft).toBe(250);
});
