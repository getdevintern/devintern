import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  filesArtifactStorageConfig,
  loadFilesArtifactUploader,
} from "../src/lib/artifacts/files-sdk-env";
import type { RunArtifact } from "../src/lib/artifacts/types";
import { loadArtifactUploader } from "../src/lib/artifacts/upload";

const env = {
  DEVINTERN_ARTIFACT_PROVIDER: "r2",
  DEVINTERN_ARTIFACT_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  DEVINTERN_ARTIFACT_BUCKET: "reviews",
  DEVINTERN_ARTIFACT_PUBLIC_BASE_URL: "https://artifacts.example.com/",
  DEVINTERN_ARTIFACT_ACCESS_KEY_ID: "test-key",
  DEVINTERN_ARTIFACT_SECRET_ACCESS_KEY: "test-secret",
};
const artifact: RunArtifact = {
  id: "image-1",
  key: "image",
  runId: null,
  step: "explain",
  iteration: 1,
  name: "shot.png",
  title: "Shot",
  kind: "image",
  mediaType: "image/png",
  size: 3,
  checksum: "unused",
  createdAt: 1,
  available: true,
};
const original = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env))
    if (key.startsWith("DEVINTERN_ARTIFACT_")) delete process.env[key];
  for (const [key, value] of Object.entries(original))
    if (key.startsWith("DEVINTERN_ARTIFACT_")) process.env[key] = value;
});

describe("built-in Files SDK storage", () => {
  test("derives Cloudflare endpoint and auto region without code or endpoint settings", () => {
    const config = filesArtifactStorageConfig({
      ...env,
      DEVINTERN_ARTIFACT_REGION: "ignored",
      DEVINTERN_ARTIFACT_ENDPOINT: "https://ignored.example",
    });
    expect(config.endpoint).toBe(
      `https://${env.DEVINTERN_ARTIFACT_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    );
    expect(config.region).toBe("auto");
    expect(config.bucket).toBe("reviews");
    expect(config.accessKeyId).toBe("test-key");
    expect(config.secretAccessKey).toBe("test-secret");
  });

  test("supports AWS S3 and custom S3-compatible endpoints", () => {
    const config = filesArtifactStorageConfig({
      ...env,
      DEVINTERN_ARTIFACT_PROVIDER: "s3",
      DEVINTERN_ARTIFACT_REGION: "eu-west-1",
      DEVINTERN_ARTIFACT_ENDPOINT: "https://storage.example",
    });
    expect(config.endpoint).toBe("https://storage.example");
    expect(config.region).toBe("eu-west-1");
    expect(
      filesArtifactStorageConfig({ ...env, DEVINTERN_ARTIFACT_PROVIDER: "s3" }).endpoint,
    ).toBeUndefined();
  });

  test("rejects incomplete or unknown targets before implementation", () => {
    for (const key of Object.keys(env)) {
      expect(() => loadFilesArtifactUploader({ ...env, [key]: "" })).toThrow(key);
    }
    expect(() => loadFilesArtifactUploader({ ...env, DEVINTERN_ARTIFACT_PROVIDER: "gcs" })).toThrow(
      "r2 or s3",
    );
    expect(() =>
      loadFilesArtifactUploader({ ...env, DEVINTERN_ARTIFACT_ACCOUNT_ID: "not/an/account" }),
    ).toThrow("32-character");
    expect(() =>
      loadFilesArtifactUploader({ ...env, DEVINTERN_ARTIFACT_PUBLIC_BASE_URL: "file:///tmp" }),
    ).toThrow("HTTP(S)");
  });

  test("cache identity follows the target and excludes rotated credentials", () => {
    const first = loadFilesArtifactUploader(env);
    expect(
      loadFilesArtifactUploader({ ...env, DEVINTERN_ARTIFACT_SECRET_ACCESS_KEY: "rotated" }).id,
    ).toBe(first.id);
    for (const changed of [
      { DEVINTERN_ARTIFACT_BUCKET: "other" },
      { DEVINTERN_ARTIFACT_PUBLIC_BASE_URL: "https://new.example/" },
      { DEVINTERN_ARTIFACT_KEY_PREFIX: "other" },
    ]) {
      expect(loadFilesArtifactUploader({ ...env, ...changed }).id).not.toBe(first.id);
    }
    expect(first.id).not.toContain("test-secret");
  });

  test("pipeline resolves the built-in without importing a user module", async () => {
    Object.assign(process.env, env);
    const loaded = await loadArtifactUploader(
      {
        publish: {
          destination: "pr-comment",
          uploader: "files-sdk",
          select: [{ key: "image", presentation: "embed" }],
        },
      },
      "/not-a-project",
    );
    expect(loaded?.id).toStartWith("files-sdk:");
    expect(typeof loaded?.adapter.upload).toBe("function");
  });

  test("addresses the bucket path-style under the configured or provider endpoint", async () => {
    const urls: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: Request) => {
      urls.push(input.url);
      return new Response(null);
    }) as unknown as typeof fetch);
    try {
      const s3 = { ...env, DEVINTERN_ARTIFACT_PROVIDER: "s3" };
      const cases: Array<[Record<string, string>, string]> = [
        [env, `https://${env.DEVINTERN_ARTIFACT_ACCOUNT_ID}.r2.cloudflarestorage.com/reviews/`],
        [
          { ...s3, DEVINTERN_ARTIFACT_REGION: "eu-west-1" },
          "https://s3.eu-west-1.amazonaws.com/reviews/",
        ],
        [
          { ...s3, DEVINTERN_ARTIFACT_ENDPOINT: "https://db.example/storage/v1/s3/" },
          "https://db.example/storage/v1/s3/reviews/",
        ],
        [
          { ...s3, DEVINTERN_ARTIFACT_ENDPOINT: "storage.example:9000" },
          "https://storage.example:9000/reviews/",
        ],
      ];
      for (const [settings, root] of cases) {
        const { url } = await loadFilesArtifactUploader(settings).adapter.upload(
          artifact,
          new Uint8Array([1, 2, 3]),
        );
        const key = url.slice(env.DEVINTERN_ARTIFACT_PUBLIC_BASE_URL.length);
        expect(key).toMatch(/^devintern\/artifacts\/[a-f0-9]{64}\/shot\.png$/);
        expect(urls.splice(0)).toEqual([`${root}${key}`]);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // Bun's native S3 client reads these at process startup, so setting them in
  // this process would not reproduce the leak.
  test("ignores AWS_* and S3_* settings the process started with", async () => {
    const requests: Array<{ method: string; path: string; headers: Headers; bytes: number[] }> = [];
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push({
          method: request.method,
          path: new URL(request.url).pathname,
          headers: request.headers,
          bytes: [...new Uint8Array(await request.arrayBuffer())],
        });
        return new Response(null, { headers: { etag: '"x"' } });
      },
    });
    const module = join(import.meta.dir, "../src/lib/artifacts/files-sdk-env.ts");
    const script = `
      const { loadFilesArtifactUploader } = await import(${JSON.stringify(module)});
      const { url } = await loadFilesArtifactUploader().adapter.upload(
        ${JSON.stringify(artifact)},
        new Uint8Array([1, 2, 3]),
      );
      console.log(url);
    `;
    const ambient = Object.fromEntries(
      ["AWS", "S3"].flatMap((prefix) => [
        [`${prefix}_ACCESS_KEY_ID`, "DECOYID"],
        [`${prefix}_SECRET_ACCESS_KEY`, "DECOYSECRET"],
        [`${prefix}_SESSION_TOKEN`, "DECOYSESSION"],
        [`${prefix}_REGION`, "ap-south-1"],
        [`${prefix}_BUCKET`, "decoy-bucket"],
        [`${prefix}_ENDPOINT`, "http://127.0.0.1:1"],
      ]),
    );
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: {
        ...process.env,
        ...ambient,
        ...env,
        DEVINTERN_ARTIFACT_PROVIDER: "s3",
        DEVINTERN_ARTIFACT_REGION: "eu-west-1",
        DEVINTERN_ARTIFACT_ENDPOINT: `http://127.0.0.1:${server.port}`,
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    for (const { headers } of requests) {
      expect(headers.get("x-amz-security-token")).toBeNull();
      expect(JSON.stringify([...headers])).not.toContain("DECOY");
      expect(headers.get("authorization")).toMatch(
        /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/eu-west-1\/s3\/aws4_request,/,
      );
    }
    const key = stdout.trim().slice(env.DEVINTERN_ARTIFACT_PUBLIC_BASE_URL.length);
    expect(requests[0]).toMatchObject({
      method: "PUT",
      path: `/reviews/${key}`,
      bytes: [1, 2, 3],
    });
    expect(requests[0]!.headers.get("content-type")).toBe("image/png");
  });
});
