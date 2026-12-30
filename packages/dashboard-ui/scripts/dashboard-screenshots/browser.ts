/**
 * Captures one dashboard view with headless Chromium, driven over the DevTools
 * protocol. Every shot gets its own browser and profile: a crashed or hung page
 * cannot affect the next one, and closing it leaves nothing behind.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CdpConnection } from "./cdp";
import type { CdpParams } from "./cdp";
import { locateElement, pageCall, readPageState } from "./page-scripts";
import type { LocateRequest } from "./page-scripts";
import type { Shot } from "./plan";
import { withTimeout } from "./resources";
import type { StepResources } from "./resources";

/** GitHub native attachments cap images at 10 MB. */
export const MAX_PNG_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const LAUNCH_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 15_000;
/** The page must hold still this long to count as rendered. */
const QUIET_MS = 500;
const POLL_MS = 100;
const SCREENSHOT_TIMEOUT_MS = 30_000;
const SHOT_TIMEOUT_MS = 120_000;

export interface CaptureRequest {
  chromium: string;
  /** Origin of the demo server, e.g. `http://127.0.0.1:4410`. */
  baseUrl: string;
  shot: Shot;
  /** Where the PNG is written. */
  path: string;
}

/**
 * Whether the page may make a request: documents only from the demo server, and
 * no writes, so a clicked button can switch a view but never submit anything.
 */
export function isAllowedRequest(
  request: { url: string; method: string; resourceType: string },
  origin: string,
): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.resourceType !== "Document") return true;
  return URL.canParse(request.url) && new URL(request.url).origin === origin;
}

/**
 * The sharpest PNG under the size cap: 2x, else 1x.
 *
 * @param render - Returns the page as PNG bytes at a device scale factor
 */
export async function captureWithinLimit(
  render: (scale: number) => Promise<Uint8Array>,
  maxBytes = MAX_PNG_BYTES,
): Promise<Uint8Array> {
  for (const scale of [2, 1]) {
    const bytes = await render(scale);
    if (!PNG_SIGNATURE.equals(bytes.subarray(0, PNG_SIGNATURE.length))) {
      throw new Error("the browser did not return a PNG");
    }
    if (bytes.length <= maxBytes) return bytes;
  }
  throw new Error(`the screenshot is over ${maxBytes} bytes even at 1x`);
}

/** The browser's DevTools URL, which Chromium writes to its profile once it listens. */
async function devToolsUrl(profile: string, exited: () => boolean): Promise<string> {
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const [port, path] = existsSync(portFile) ? readFileSync(portFile, "utf8").split("\n") : [];
    if (port && path) return `ws://127.0.0.1:${port}${path}`;
    if (exited()) throw new Error("Chromium exited before it was ready");
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Chromium did not open DevTools within ${LAUNCH_TIMEOUT_MS} ms`);
}

/** One tab, confined to the demo server. */
class Page {
  /** Requests the page is waiting for. */
  private readonly inFlight = new Set<unknown>();

  private constructor(
    private readonly cdp: CdpConnection,
    private readonly sessionId: string,
    private readonly origin: string,
  ) {}

  static async open(cdp: CdpConnection, origin: string): Promise<Page> {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(cdp, String(sessionId), origin);
    page.watchRequests();
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    return page;
  }

  async resize(shot: Shot, scale: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: shot.width,
      height: shot.height,
      deviceScaleFactor: scale,
      mobile: false,
    });
  }

  async navigate(url: string): Promise<void> {
    const { errorText } = await this.send("Page.navigate", { url });
    if (errorText) throw new Error(`could not open the dashboard: ${String(errorText)}`);
    await this.settle();
  }

  /** Wait until the page has rendered, finished loading, and stopped changing. */
  async settle(): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let rendered = false;
    let signature = "";
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      const state = await this.evaluate(readPageState, null);
      rendered = state.rendered;
      const busy = !state.rendered || !state.idle || this.inFlight.size > 0;
      if (busy || state.signature !== signature) quietSince = Date.now();
      signature = state.signature;
      if (Date.now() - quietSince >= QUIET_MS) return;
      await Bun.sleep(POLL_MS);
    }
    // A view that keeps updating is still worth a picture; an empty one is not.
    if (!rendered) throw new Error(`the page did not render within ${SETTLE_TIMEOUT_MS} ms`);
  }

  async click(text: string): Promise<void> {
    const { x, y } = await this.locate({ mode: "click", text });
    // Real mouse events: Radix tabs react to the press, not to `element.click()`.
    const at = { x, y, button: "left", clickCount: 1 };
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
    // Leave no hover style or tooltip in the picture.
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    await this.settle();
  }

  async focus(text: string): Promise<void> {
    await this.locate({ mode: "focus", text });
  }

  async screenshot(shot: Shot): Promise<Uint8Array> {
    const origin = await this.evaluate(() => location.origin, null);
    if (origin !== this.origin) throw new Error("the page left the demo server");
    return captureWithinLimit(async (scale) => {
      await this.resize(shot, scale);
      const { data } = await this.send(
        "Page.captureScreenshot",
        { format: "png" },
        SCREENSHOT_TIMEOUT_MS,
      );
      return Buffer.from(String(data), "base64");
    });
  }

  /** Scroll to an element, let content revealed by the scroll load, and re-measure. */
  private async locate(request: LocateRequest): Promise<{ x: number; y: number }> {
    await this.evaluate(locateElement, request);
    await this.settle();
    const result = await this.evaluate(locateElement, request);
    if (result.found) return result;
    if (request.mode === "focus") {
      throw new Error(`focus: no visible text matches ${JSON.stringify(request.text)}`);
    }
    throw new Error(
      `click: no tab, toggle or button is labelled ${JSON.stringify(request.text)}; ` +
        `the page has: ${result.available.join(", ") || "none"}`,
    );
  }

  private async evaluate<A, R>(fn: (arg: A) => R, arg: A): Promise<R> {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression: pageCall(fn, arg),
      returnByValue: true,
    });
    if (exceptionDetails) {
      const { description } = result as { description?: string };
      throw new Error(`page script failed: ${description?.split("\n")[0] ?? "unknown error"}`);
    }
    return (result as { value: R }).value;
  }

  private send(method: string, params?: CdpParams, timeoutMs?: number): Promise<CdpParams> {
    return this.cdp.send(method, params, this.sessionId, timeoutMs);
  }

  private watchRequests(): void {
    this.cdp.on("Network.requestWillBeSent", ({ requestId, type }) => {
      if (type !== "EventSource") this.inFlight.add(requestId);
    });
    for (const event of ["Network.loadingFinished", "Network.loadingFailed"]) {
      this.cdp.on(event, ({ requestId }) => this.inFlight.delete(requestId));
    }
    this.cdp.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
      const { url, method } = request as { url: string; method: string };
      const allowed = isAllowedRequest(
        { url, method, resourceType: String(resourceType) },
        this.origin,
      );
      const answer = allowed
        ? this.send("Fetch.continueRequest", { requestId })
        : this.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      // The page may have dropped the request, or the browser may be closing.
      answer.catch(() => undefined);
    });
  }
}

/** Capture one shot to a PNG file; throws with a reason the agent can act on. */
export async function captureShot(
  request: CaptureRequest,
  resources: StepResources,
): Promise<void> {
  const { chromium, baseUrl, shot, path } = request;
  const profile = resources.tempDir("devintern-shots-profile-");
  const browser = resources.spawn(
    [
      chromium,
      "--headless=new",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { log: join(profile, "chromium.log") },
  );
  let cdp: CdpConnection | undefined;
  const capture = async (): Promise<void> => {
    cdp = await CdpConnection.connect(
      await devToolsUrl(profile, () => browser.exitCode !== null || browser.signalCode !== null),
    );
    const page = await Page.open(cdp, new URL(baseUrl).origin);
    await page.resize(shot, 1);
    await page.navigate(`${baseUrl}/${shot.route}`);
    if (shot.click) await page.click(shot.click);
    if (shot.focus) await page.focus(shot.focus);
    writeFileSync(path, await page.screenshot(shot));
  };
  try {
    await withTimeout(capture(), SHOT_TIMEOUT_MS, `capturing ${shot.route}`);
  } finally {
    cdp?.close();
    await resources.stop(browser);
    resources.removeDir(profile);
  }
}
