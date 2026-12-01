/**
 * `devintern worker doctor` with `AGENT_SANDBOX=native` on a Linux host whose
 * bubblewrap cannot create namespaces (Ubuntu 23.10+ AppArmor userns
 * restriction): the sandbox row must fail with the probe's reason and fix,
 * the same as `devintern sandbox`
 * (`packages/agent-harness/src/sandbox/bwrap-probe.ts`).
 */

import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const builtCli = existsSync(cliPath);

function stubBwrap(dir: string, script: string): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "bwrap");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

test.skipIf(!builtCli || process.platform !== "linux")(
  "worker doctor fails the native sandbox when bwrap cannot create namespaces",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-doctor-native-sandbox-" });
    try {
      await worker.prepare();
      const blocked = join(worker.root, "bin-blocked");
      stubBwrap(
        blocked,
        '#!/bin/sh\necho "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2\nexit 1\n',
      );
      const working = join(worker.root, "bin-working");
      stubBwrap(working, "#!/bin/sh\nexit 0\n");
      const run = (bin: string) =>
        worker.runCli(["worker", "doctor", "--offline"], {
          env: {
            AGENT_SANDBOX: "native",
            PATH: [bin, process.env.PATH ?? ""].join(delimiter),
          },
        });

      const failing = await run(blocked);
      expect(failing.exitCode).toBe(1);
      expect(failing.stdout).toContain("❌ Agent sandbox");
      expect(failing.stdout).toContain("Failed RTM_NEWADDR: Operation not permitted");
      expect(failing.stdout).toContain(
        "Ubuntu's AppArmor blocks unprivileged user namespaces for bwrap; " +
          "install the system bubblewrap package and load its AppArmor profile",
      );

      // With a working bwrap the probe passes. The fixture's deterministic agent
      // is not a real claude-code CLI, so the harness preflight may still fail;
      // only the namespace failure must be gone.
      const passing = await run(working);
      expect(passing.stdout).not.toContain("RTM_NEWADDR");
      expect(passing.stdout).not.toContain("AppArmor");
    } finally {
      await worker.dispose();
    }
  },
  60_000,
);
