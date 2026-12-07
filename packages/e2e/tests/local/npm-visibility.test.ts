import { afterEach, expect, test } from "bun:test";
import {
  NPM_NOT_VISIBLE_MARKER,
  NpmNotVisibleError,
  parsePackument,
  registryFetchPackument,
  waitForNpmVersion,
} from "../../helpers/npm-visibility";
import type { ProbeTarball } from "../../helpers/npm-visibility";

const PACKAGE = "@getdevintern/code";

/** A clock that only moves when the code under test sleeps. */
function fakeClock() {
  let time = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
    elapsed: () => time - 1_000_000,
  };
}

/**
 * A fake npm registry serving the abbreviated package document. The new
 * version is listed once `visibleAfterMs` of fake time has passed; before
 * that the document only has the previous release.
 */
function fakeRegistry(clock: ReturnType<typeof fakeClock>, visibleAfterMs: number) {
  const requests: { path: string; accept: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ path: url.pathname, accept: request.headers.get("accept") });
      if (url.pathname !== "/@getdevintern%2fcode") return new Response("{}", { status: 404 });
      const published = clock.elapsed() >= visibleAfterMs;
      return Response.json({
        name: PACKAGE,
        "dist-tags": { latest: published ? "2.30.0" : "2.29.0" },
        versions: { "2.29.0": {}, ...(published ? { "2.30.0": {} } : {}) },
      });
    },
  });
  servers.push(server);
  return { fetchPackument: registryFetchPackument(server.url.origin), requests };
}

const okTarball: ProbeTarball = async () => 200;

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("waits with backoff until a fresh version is listed and logs how long it took", async () => {
  const clock = fakeClock();
  const registry = fakeRegistry(clock, 4 * 60_000);
  const logs: string[] = [];

  const result = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
  });

  expect(result.version).toBe("2.30.0");
  // 10 s, 20 s, 40 s, then capped at 60 s: visible on the check after 4 minutes.
  expect(clock.sleeps).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  expect(result.waitedMs).toBe(250_000);
  expect(result.attempts).toBe(7);
  expect(registry.requests[0]).toEqual({
    path: "/@getdevintern%2fcode",
    accept: "application/vnd.npm.install-v1+json",
  });
  expect(logs[0]).toContain("not listed yet (latest is 2.29.0)");
  expect(logs.at(-1)).toBe(`${PACKAGE}@2.30.0 is visible on npm after 4m 10s`);
});

test("an already visible version resolves without waiting", async () => {
  const clock = fakeClock();
  const registry = fakeRegistry(clock, 0);
  const logs: string[] = [];

  const result = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
  });

  expect(result).toEqual({ version: "2.30.0", waitedMs: 0, attempts: 1 });
  expect(clock.sleeps).toEqual([]);
  expect(logs).toEqual([]);
});

test("gives up after the timeout with a not-visible-on-npm error", async () => {
  const clock = fakeClock();
  const registry = fakeRegistry(clock, Number.POSITIVE_INFINITY);

  const error = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(NpmNotVisibleError);
  expect((error as Error).message).toBe(
    `${PACKAGE}@2.30.0 is not visible on npm after 15 minutes ` +
      "(last check: not listed yet (latest is 2.29.0)); the publish may still be propagating",
  );
  expect((error as NpmNotVisibleError).lastStatus).toBe("not listed yet (latest is 2.29.0)");
  // The last pause is trimmed so the wait ends at the deadline, not past it.
  expect(clock.elapsed()).toBe(15 * 60_000);
});

test("registry errors while waiting are retried", async () => {
  const clock = fakeClock();
  let calls = 0;
  const logs: string[] = [];

  const result = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: async () => {
      calls++;
      if (calls === 1) throw new Error("npm registry: HTTP 503 for @getdevintern/code");
      if (calls === 2) return undefined;
      return { distTags: { latest: "2.30.0" }, versions: new Set(["2.30.0"]) };
    },
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
  });

  expect(result.version).toBe("2.30.0");
  expect(logs[0]).toContain("HTTP 503");
  expect(logs[1]).toContain("package not found");
});

/** A real registry server that always answers with `status`. */
function failingRegistry(status: number) {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return new Response("nope", { status });
    },
  });
  servers.push(server);
  return { fetchPackument: registryFetchPackument(server.url.origin), requests: () => requests };
}

test("a registry that only ever errors is not reported as a propagation delay", async () => {
  const clock = fakeClock();
  const registry = failingRegistry(500);

  const error = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(NpmNotVisibleError);
  expect((error as Error).message).toBe(
    `Could not check ${PACKAGE}@2.30.0 on the npm registry for 15 minutes; ` +
      `last error: npm registry: HTTP 500 for ${PACKAGE}`,
  );
  expect(clock.elapsed()).toBe(15 * 60_000);
});

test("the last registry error is named when the version never showed up", async () => {
  const clock = fakeClock();
  let calls = 0;

  const error = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: async () => {
      calls++;
      if (calls === 1) return { distTags: { latest: "2.29.0" }, versions: new Set(["2.29.0"]) };
      throw new Error("npm registry: HTTP 502 for @getdevintern/code");
    },
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(NpmNotVisibleError);
  expect((error as Error).message).toContain("(last check: npm registry: HTTP 502 for");
});

test.each([401, 403, 400])("HTTP %d fails at once instead of waiting", async (status) => {
  const clock = fakeClock();
  const registry = failingRegistry(status);

  const error = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch((caught: unknown) => caught);

  expect(error).not.toBeInstanceOf(NpmNotVisibleError);
  expect((error as Error).message).toBe(`npm registry: HTTP ${status} for ${PACKAGE}`);
  expect(registry.requests()).toBe(1);
  expect(clock.sleeps).toEqual([]);
});

test.each([429, 408, 503])("HTTP %d is retried", async (status) => {
  const clock = fakeClock();
  const registry = failingRegistry(status);

  await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    timeoutMs: 30_000,
    fetchPackument: registry.fetchPackument,
    probeTarball: okTarball,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch(() => {});

  expect(registry.requests()).toBeGreaterThan(1);
});

test("a dist-tag resolves once and is not waited for", async () => {
  const clock = fakeClock();
  const registry = fakeRegistry(clock, 0);

  expect(
    await waitForNpmVersion({
      packageName: PACKAGE,
      spec: "latest",
      fetchPackument: registry.fetchPackument,
      probeTarball: okTarball,
      sleep: clock.sleep,
      now: clock.now,
    }),
  ).toEqual({ version: "2.30.0", waitedMs: 0, attempts: 1 });

  await expect(
    waitForNpmVersion({
      packageName: PACKAGE,
      spec: "next",
      fetchPackument: registry.fetchPackument,
      probeTarball: okTarball,
      sleep: clock.sleep,
      now: clock.now,
    }),
  ).rejects.toThrow('has no "next" dist-tag');
  expect(clock.sleeps).toEqual([]);
});

test("the not-visible marker matches what the workflow greps for", () => {
  // .github/workflows/onboarding-golden-path.yml greps the suite log for this
  // exact string to report a propagation delay instead of a regression.
  expect(NPM_NOT_VISIBLE_MARKER).toBe("npm-not-visible:");
});

const LISTED = {
  distTags: { latest: "2.30.0" },
  versions: new Set(["2.30.0"]),
  tarballs: new Map([["2.30.0", "https://registry.example/code-2.30.0.tgz"]]),
};

test("a listed version is not visible until its tarball downloads", async () => {
  const clock = fakeClock();
  const logs: string[] = [];
  const probed: string[] = [];
  let probes = 0;

  const result = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: async () => LISTED,
    probeTarball: async (url) => {
      probed.push(url);
      return ++probes <= 3 ? 404 : 200;
    },
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
  });

  expect(result).toMatchObject({ version: "2.30.0", attempts: 4 });
  expect(clock.sleeps).toEqual([10_000, 20_000, 40_000]);
  expect(probed[0]).toBe("https://registry.example/code-2.30.0.tgz");
  expect(logs[0]).toContain("listed, but the tarball is not served yet (HTTP 404)");
  expect(logs.at(-1)).toBe(`${PACKAGE}@2.30.0 is visible on npm after 1m 10s`);
});

test("a tarball that stays 404 until the deadline is reported as not visible", async () => {
  const clock = fakeClock();

  const error = await waitForNpmVersion({
    packageName: PACKAGE,
    spec: "2.30.0",
    fetchPackument: async () => LISTED,
    probeTarball: async () => 404,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  }).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(NpmNotVisibleError);
  expect((error as NpmNotVisibleError).lastStatus).toBe(
    "listed, but the tarball is not served yet (HTTP 404)",
  );
  expect((error as Error).message).toContain("tarball");
  expect(clock.elapsed()).toBe(15 * 60_000);
});

test("a tarball probe failing with a non-retryable status fails at once", async () => {
  const clock = fakeClock();
  await expect(
    waitForNpmVersion({
      packageName: PACKAGE,
      spec: "2.30.0",
      fetchPackument: async () => LISTED,
      probeTarball: async () => 403,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
    }),
  ).rejects.toThrow("HTTP 403");
  expect(clock.sleeps).toEqual([]);
});

test("parsePackument reads dist.tarball per version", () => {
  const parsed = parsePackument({
    versions: { "2.30.0": { dist: { tarball: "https://x/y.tgz" } }, "2.29.0": {} },
  });
  expect(parsed.tarballs?.get("2.30.0")).toBe("https://x/y.tgz");
  expect(parsed.tarballs?.has("2.29.0")).toBe(false);
  expect(parsed.versions.size).toBe(2);
});
