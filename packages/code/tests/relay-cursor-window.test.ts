import { describe, expect, test } from "bun:test";

import { RelayCursorWindow } from "../src/lib/relay/cursor-window";

describe("RelayCursorWindow", () => {
  test("commits only past envelopes whose predecessors have settled", () => {
    const window = new RelayCursorWindow();
    window.start(10);
    window.start(11);
    window.start(12);

    expect(window.settle(11)).toBeUndefined();
    expect(window.settle(10)).toBe(11);
    expect(window.settle(12)).toBe(12);
    expect(window.get(12)).toBeUndefined();
  });

  test("a retrying envelope pins the commit point until it settles", () => {
    const window = new RelayCursorWindow();
    window.start(1);
    window.start(2);
    window.retry(1);

    expect(window.settle(2)).toBeUndefined();
    expect(window.get(1)).toBe("retry");
    expect(window.get(2)).toBe("done");

    // Redelivery restarts it in place, ahead of the settled envelope.
    window.start(1);
    expect(window.get(1)).toBe("running");
    expect(window.settle(1)).toBe(2);
  });
});
