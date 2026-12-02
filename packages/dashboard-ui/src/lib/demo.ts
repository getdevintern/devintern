/**
 * Demo snapshot mode: a static build of the dashboard
 * (`VITE_DASHBOARD_DEMO=1`, see `scripts/demo/build-demo.sh`) that reads
 * recorded API responses from `data/` next to `index.html` instead of a live
 * `devintern dashboard` server, so the real UI can be published as a
 * read-only demo.
 *
 * {@link installDemoFetch} routes every `/api/*` fetch to its recording and
 * refuses writes; views hide their actions with {@link isDemoMode}.
 */

import type { RunRecord } from "./api";
import type { NotificationRecord } from "./api-notifications";
import {
  answerDemoNotifications,
  classifyDemoRunDetail,
  classifyDemoRuns,
  demoNotifications,
  filterRecordedRuns,
  isRunDetailUrl,
  isRunListUrl,
  parseSnapshotMeta,
  rebaseTimestamps,
  pruneUnrecordedLineage,
  RUNS_ALL_FILE,
  SNAPSHOT_DATA_DIR,
  snapshotFile,
  withDemoMergedPrs,
  withDemoShipped,
} from "./demo-snapshot";

/** Whether this build serves a recorded snapshot instead of a live server. */
export function isDemoMode(): boolean {
  return import.meta.env.VITE_DASHBOARD_DEMO === "1";
}

/**
 * Whether the assistant drawer talks to the scripted fake backend in
 * `assistant-demo.ts` instead of `/api/assistant/*`: always in the demo build,
 * and in a dev or live build with `VITE_ASSISTANT_DEMO=1`, so the drawer can be
 * developed and reviewed without an assistant backend.
 */
export function isAssistantDemo(): boolean {
  return isDemoMode() || import.meta.env.VITE_ASSISTANT_DEMO === "1";
}

/**
 * Where the demo's call to action leads: `VITE_DASHBOARD_DEMO_CTA_URL` at
 * build time, or the DevIntern pilot page.
 */
export function demoCtaUrl(): string {
  return import.meta.env.VITE_DASHBOARD_DEMO_CTA_URL || "https://devintern.com/start/";
}

/** Message returned for any request that would change state. */
export const DEMO_READ_ONLY_MESSAGE = "This is a read-only demo; actions are disabled.";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The root-relative API URL of a fetch target, or null when it is not `/api/*`. */
function apiTarget(input: RequestInfo | URL, origin: string): string | null {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  const url = new URL(raw, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/api/")) return null;
  return `${url.pathname}${url.search}`;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  return typeof input === "object" && "method" in input ? input.method.toUpperCase() : "GET";
}

export interface DemoFetchOptions {
  /** The real `fetch`, used to load recordings. */
  fetch: typeof fetch;
  /** Base the `data/` directory resolves against (the page URL). */
  baseUrl: string;
  /** The page's origin; only same-origin `/api/*` requests are routed. */
  origin: string;
  /** Viewer's clock at page load, fixed for the session so ages tick naturally. */
  loadedAt: number;
}

/**
 * A `fetch` replacement that answers `/api/*` GETs from the snapshot and
 * refuses every other method; other URLs pass through untouched.
 *
 * @param options - Real fetch, page base URL and origin, page load time
 */
export function createDemoFetch(options: DemoFetchOptions): typeof fetch {
  const { baseUrl, origin, loadedAt } = options;
  const realFetch = options.fetch;
  const load = async (file: string): Promise<unknown> => {
    const response = await realFetch(new URL(file, baseUrl));
    // Static hosts with an SPA fallback answer a missing file with the HTML
    // shell, so a non-JSON body is "not recorded", not a parse error.
    if (!response.ok) return undefined;
    try {
      return (await response.json()) as unknown;
    } catch {
      return undefined;
    }
  };
  let shift: Promise<number> | undefined;
  const shiftMs = (): Promise<number> => {
    shift ??= load(`${SNAPSHOT_DATA_DIR}/meta.json`).then((meta) => {
      const parsed = parseSnapshotMeta(meta);
      return parsed ? loadedAt - parsed.exportedAt : 0;
    });
    return shift;
  };
  let runs: Promise<RunRecord[]> | undefined;
  const recordedRuns = (): Promise<RunRecord[]> => {
    // Recordings that predate outcome classes get them here, including one
    // DevIntern-side failure, so the banner, badges, and inbox tab have data.
    runs ??= load(RUNS_ALL_FILE).then((body) =>
      classifyDemoRuns(
        body && typeof body === "object" && Array.isArray((body as { runs?: unknown }).runs)
          ? (body as { runs: RunRecord[] }).runs
          : [],
      ),
    );
    return runs;
  };
  const mergedPrsFile =
    snapshotFile("/api/agent-prs?state=merged") ??
    `${SNAPSHOT_DATA_DIR}/api/agent-prs.state-merged.json`;
  let mergedPrs: Promise<{ mergedAt?: number }[]> | undefined;
  const recordedMergedPrs = (): Promise<{ mergedAt?: number }[]> => {
    // Older snapshots predate the stats fields; the merged list is recorded
    // either way, so derive the counts from it.
    mergedPrs ??= load(mergedPrsFile).then((body) => {
      const prs = body && typeof body === "object" ? (body as { prs?: unknown }).prs : undefined;
      return Array.isArray(prs) ? (prs as { mergedAt?: number }[]) : [];
    });
    return mergedPrs;
  };
  let notifications: Promise<NotificationRecord[]> | undefined;
  const fixtureNotifications = (): Promise<NotificationRecord[]> => {
    notifications ??= recordedRuns().then((all) =>
      // Fixture times count back from the viewer's load time; run ids and
      // links come from the recording so they open real run pages.
      demoNotifications(all, loadedAt),
    );
    return notifications;
  };

  const demoFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = apiTarget(input, origin);
    if (target === null) return realFetch(input, init);
    const method = requestMethod(input, init);
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(403, { error: DEMO_READ_ONLY_MESSAGE });
    }
    // Snapshots predate the notification center: answer it from fixtures.
    const notificationBody = target.startsWith("/api/notifications")
      ? answerDemoNotifications(await fixtureNotifications(), target)
      : null;
    if (notificationBody !== null) return jsonResponse(200, notificationBody);
    const delta = await shiftMs();
    if (isRunListUrl(target)) {
      return jsonResponse(
        200,
        rebaseTimestamps(filterRecordedRuns(await recordedRuns(), target), delta),
      );
    }
    const file = snapshotFile(target);
    if (file === null) return jsonResponse(404, { error: "not part of this demo" });
    if (file.endsWith(".bin")) return realFetch(new URL(file, baseUrl), init);
    let body = await load(file);
    if (body === undefined) return jsonResponse(404, { error: "not part of this demo" });
    if (isRunDetailUrl(target)) {
      const all = await recordedRuns();
      const recordedIds = new Set(all.map((run) => run.id));
      body = classifyDemoRunDetail(pruneUnrecordedLineage(body, recordedIds), all);
    }
    if (target.split("?")[0] === "/api/stats") {
      // Count merges at recording time, before the rebase shifts the weeks.
      body = withDemoMergedPrs(body, await recordedMergedPrs(), loadedAt - delta);
      body = withDemoShipped(body, await recordedRuns(), loadedAt - delta);
    }
    return jsonResponse(200, rebaseTimestamps(body, delta));
  };
  return demoFetch as typeof fetch;
}

/** Route this page's `/api/*` fetches to the recorded snapshot. */
export function installDemoFetch(): void {
  window.fetch = createDemoFetch({
    fetch: window.fetch.bind(window),
    baseUrl: document.baseURI,
    origin: window.location.origin,
    loadedAt: Date.now(),
  });
}

/**
 * URL for an API resource loaded by the browser directly (an `<img src>`
 * or download link) rather than through `fetch`: its recorded file in demo
 * mode, the API URL itself otherwise.
 *
 * @param apiUrl - Root-relative API URL
 */
export function apiResourceUrl(apiUrl: string): string {
  if (!isDemoMode()) return apiUrl;
  return snapshotFile(apiUrl) ?? apiUrl;
}
