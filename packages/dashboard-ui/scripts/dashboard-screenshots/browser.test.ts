import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureShot, captureWithinLimit, isAllowedRequest } from "./browser";
import { StepResources } from "./resources";

const ORIGIN = "http://127.0.0.1:4410";
const png = (size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  return bytes;
};

test("documents only load from the demo server and nothing is written", () => {
  const allowed = (url: string, method = "GET", resourceType = "Document"): boolean =>
    isAllowedRequest({ url, method, resourceType }, ORIGIN);
  expect(allowed(`${ORIGIN}/#/runs`)).toBe(true);
  expect(allowed(`${ORIGIN}/api/runs`, "GET", "Fetch")).toBe(true);
  expect(allowed("http://127.0.0.1:9999/")).toBe(false);
  expect(allowed(`${ORIGIN}.evil.example/`)).toBe(false);
  expect(allowed("not a url")).toBe(false);
  expect(allowed(`${ORIGIN}/api/tasks`, "POST", "Fetch")).toBe(false);
});

test("an image over the limit is retaken at 1x", async () => {
  const scales: number[] = [];
  const bytes = await captureWithinLimit(async (scale) => {
    scales.push(scale);
    return png(scale * 100);
  }, 150);
  expect(scales).toEqual([2, 1]);
  expect(bytes).toHaveLength(100);
});

test("an image that is too large at 1x or not a PNG is refused", async () => {
  expect(captureWithinLimit(async () => png(200), 150)).rejects.toThrow("even at 1x");
  expect(captureWithinLimit(async () => new Uint8Array(20))).rejects.toThrow(
    "did not return a PNG",
  );
});

test("a browser that fails to start fails the shot and removes its profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shots-browser-test-"));
  const resources = new StepResources();
  let profile = "";
  const tempDir = resources.tempDir.bind(resources);
  resources.tempDir = (prefix) => (profile = tempDir(prefix));
  try {
    const shot = { route: "#/", title: "", reason: "", width: 800, height: 600 };
    const path = join(dir, "a.png");
    await expect(
      captureShot({ chromium: Bun.which("false")!, baseUrl: ORIGIN, shot, path }, resources),
    ).rejects.toThrow("exited before it was ready");
    expect(profile).not.toBe("");
    expect(existsSync(profile)).toBe(false);
  } finally {
    await resources.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
