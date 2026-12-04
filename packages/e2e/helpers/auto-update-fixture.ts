/**
 * Idle auto-update fixture: a fake global npm install, a loopback registry
 * that serves the `latest` document, and an `npm` shim that records its argv
 * instead of installing anything.
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cliPath } from "./fixture-workspace";
import { WorkerFixture } from "./worker";
import type { WorkerFixtureOptions } from "./worker";

const preload = resolve(import.meta.dir, "npm-registry-redirect-preload.cjs");

/** Version the fake registry advertises as `latest`. */
export const NEWER_VERSION = "99.0.0";

/** Loopback stand-in for `https://registry.npmjs.org`. */
export class FakeNpmRegistry {
  /** Request paths received, in order. */
  readonly requests: string[] = [];
  private readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      this.requests.push(new URL(request.url).pathname);
      return Response.json({ name: "@getdevintern/code", version: NEWER_VERSION });
    },
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}

/**
 * A worker running from a copy of the built bundle laid out as an npm global
 * install (`<root>/prefix/lib/node_modules/@getdevintern/code`), so install-kind
 * detection is real, with the registry and `npm` faked.
 */
export class AutoUpdateWorker extends WorkerFixture {
  readonly registry = new FakeNpmRegistry();
  private readonly argvLog: string;

  constructor(options: WorkerFixtureOptions & { npmExitCode?: number } = {}) {
    const { npmExitCode, ...rest } = options;
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-auto-update-"));
    const pkgDir = join(root, "prefix/lib/node_modules/@getdevintern/code");
    // A copy, not a symlink: detection follows realpath, which would land in
    // `packages/code` and classify the install as local.
    mkdirSync(pkgDir, { recursive: true });
    cpSync(dirname(cliPath), join(pkgDir, "dist"), { recursive: true });
    super({
      ...rest,
      root,
      daemonEntry: join(pkgDir, "dist/index.js"),
      daemonBunArgs: ["--preload", preload],
      env: { DEVINTERN_SERVICE: "1", ...rest.env },
    });
    this.argvLog = join(root, "npm-argv.log");
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(this.argvLog)}\nexit ${npmExitCode ?? 0}\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    this.env.PATH = `${bin}:${this.env.PATH}`;
    this.env.E2E_NPM_REGISTRY_URL = this.registry.url;
    delete this.env.DEVINTERN_NO_UPDATE;
  }

  /** Argument lines the `npm` shim was called with. */
  npmCalls(): string[] {
    if (!existsSync(this.argvLog)) return [];
    return readFileSync(this.argvLog, "utf8").trim().split("\n").filter(Boolean);
  }

  override async dispose(): Promise<void> {
    try {
      await super.dispose();
    } finally {
      await this.registry.stop();
    }
  }
}
