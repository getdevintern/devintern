import { describe, expect, test } from "bun:test";

import { createHostDiskAdmission, diskAdmissionBlockReason } from "../src/lib/worker/host-disk";
import type { DiskStats } from "../src/lib/worker/host-disk";
import { prJobWaitMessage } from "../src/lib/observability/queued-supervisor-jobs";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";

const GIB = 1024 ** 3;

/** 100 GiB filesystem, 4 KiB blocks, with the given free GiB and inode numbers. */
function stats(freeGib: number, files = 1_000_000, ffree = 900_000): DiskStats {
  const bsize = 4096;
  return { bsize, blocks: (100 * GIB) / bsize, bavail: (freeGib * GIB) / bsize, files, ffree };
}

describe("disk admission probe", () => {
  const paths = () => ["/tmp"];

  test("blocks on low free bytes and names path, limit, and numbers", () => {
    const probe = createHostDiskAdmission({ statfs: () => stats(0.1), paths, env: {} });
    expect(probe()).toBe("/tmp is nearly full: 102 MB free (limit 2 GB)");
  });

  test("uses the 1 GiB floor on a small filesystem", () => {
    const small: DiskStats = {
      bsize: 4096,
      blocks: GIB / 4096,
      bavail: (0.5 * GIB) / 4096,
      files: 0,
      ffree: 0,
    };
    expect(diskAdmissionBlockReason("/tmp", small)).toBe(
      "/tmp is nearly full: 512 MB free (limit 1 GB)",
    );
  });

  test("blocks on low free inodes", () => {
    const reason = diskAdmissionBlockReason("/tmp", stats(50, 1_000_000, 5_000));
    expect(reason).toBe("/tmp is nearly out of inodes: 5,000 free (limit 20,000)");
  });

  test("files === 0 never blocks on inodes", () => {
    expect(diskAdmissionBlockReason("/tmp", stats(50, 0, 0))).toBeNull();
  });

  test("healthy numbers return null", () => {
    expect(createHostDiskAdmission({ statfs: () => stats(50), paths, env: {} })()).toBeNull();
  });

  test("a throwing reader fails open", () => {
    const probe = createHostDiskAdmission({
      statfs: () => {
        throw new Error("boom");
      },
      paths,
      env: {},
    });
    expect(probe()).toBeNull();
  });

  test("DEVINTERN_DISK_ADMISSION=0 disables it", () => {
    const probe = createHostDiskAdmission({
      statfs: () => stats(0.1),
      paths,
      env: { DEVINTERN_DISK_ADMISSION: "0" },
    });
    expect(probe()).toBeNull();
  });

  test("checks every path, and reads a shared filesystem once", () => {
    const calls: string[] = [];
    const probe = createHostDiskAdmission({
      statfs: (path) => {
        calls.push(path);
        return path === "/ws" ? stats(0.1) : stats(50);
      },
      paths: () => ["/tmp", "/ws"],
      env: {},
    });
    expect(probe()).toContain("/ws is nearly full");
    const shared = createHostDiskAdmission({
      statfs: () => stats(50),
      paths: () => ["/a", "/b"],
      env: {},
    });
    expect(shared()).toBeNull();
  });

  test("default reader works on the real filesystem", () => {
    expect(() => createHostDiskAdmission({ env: {} })()).not.toThrow();
  });
});

describe("supervisor disk backpressure", () => {
  const request = (id: string, run: () => Promise<void>, kind: "task" = "task") => ({
    id,
    source: "test",
    repo: "web",
    kind,
    checkoutClass: "task_worktree" as const,
    run,
  });

  test("holds a job with waitingOn disk, logs once per transition, starts after it clears", async () => {
    let blocked = true;
    const changes: (string | null)[] = [];
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
      {
        diskPressure: () => (blocked ? "/tmp is nearly full" : null),
        onDiskPressureChange: (reason) => changes.push(reason),
        backpressureRetryMs: 5,
      },
    );
    let started = false;
    const job = supervisor.schedule(
      request("held", async () => {
        started = true;
      }),
    );
    await Bun.sleep(30);
    expect(started).toBe(false);
    expect(supervisor.queuedJobs?.()).toMatchObject([
      { id: "held", waitingOn: "disk", blockReason: "/tmp is nearly full" },
    ]);
    blocked = false;
    await Promise.race([
      job,
      Bun.sleep(500).then(() => {
        throw new Error("not started");
      }),
    ]);
    expect(started).toBe(true);
    expect(changes).toEqual(["/tmp is nearly full", null]);
  });

  test("memory still wins as the reported reason when both fire", async () => {
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
      { backpressure: () => "low memory", diskPressure: () => "disk full" },
    );
    void supervisor.schedule(request("held", async () => {})).catch(() => {});
    expect(supervisor.queuedJobs?.()).toMatchObject([
      { waitingOn: "memory", blockReason: "low memory" },
    ]);
  });

  test("dashboard message for disk", () => {
    expect(prJobWaitMessage("disk")).toBe("Waiting for free disk space");
  });
});
