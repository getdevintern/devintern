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

  /** Filesystem of `totalMib` with `freeMib` available and no inode accounting. */
  const sized = (totalMib: number, freeMib: number): DiskStats => ({
    bsize: 4096,
    blocks: totalMib * 256,
    bavail: freeMib * 256,
    files: 0,
    ffree: 0,
  });

  test.each([
    [512, 40, "40 MB free (limit 51 MB)"],
    [1024, 90, "90 MB free (limit 102 MB)"],
    [2048, 190, "190 MB free (limit 205 MB)"],
  ])(
    "a %i MiB filesystem admits when mostly empty and blocks when nearly full",
    (total, low, reason) => {
      expect(diskAdmissionBlockReason("/tmp", sized(total, total))).toBeNull();
      expect(diskAdmissionBlockReason("/tmp", sized(total, total / 2))).toBeNull();
      expect(diskAdmissionBlockReason("/tmp", sized(total, low))).toBe(
        `/tmp is nearly full: ${reason}`,
      );
    },
  );

  test.each([
    [10, 1024],
    [20, 1024],
    [100, 2048],
  ])("a %i GiB filesystem keeps the uncapped threshold of %i MiB", (totalGib, limitMib) => {
    const total = totalGib * 1024;
    expect(diskAdmissionBlockReason("/tmp", sized(total, limitMib))).toBeNull();
    expect(diskAdmissionBlockReason("/tmp", sized(total, limitMib - 1))).toContain("nearly full");
  });

  test("explicit floors are not capped by the filesystem size", () => {
    expect(diskAdmissionBlockReason("/tmp", sized(512, 512), { minFreeBytes: GIB })).toBe(
      "/tmp is nearly full: 512 MB free (limit 1 GB)",
    );
    expect(
      diskAdmissionBlockReason("/tmp", stats(50, 8_000, 8_000), { minFreeInodes: 10_000 }),
    ).toBe("/tmp is nearly out of inodes: 8,000 free (limit 10,000)");
  });

  test("a small inode total admits when mostly free and blocks when nearly used up", () => {
    expect(diskAdmissionBlockReason("/tmp", stats(50, 8_000, 7_900))).toBeNull();
    expect(diskAdmissionBlockReason("/tmp", stats(50, 8_000, 700))).toBe(
      "/tmp is nearly out of inodes: 700 free (limit 800)",
    );
  });

  test("the 10,000 inode floor still applies from 100,000 inodes up", () => {
    expect(diskAdmissionBlockReason("/tmp", stats(50, 100_000, 10_000))).toBeNull();
    expect(diskAdmissionBlockReason("/tmp", stats(50, 200_000, 9_999))).toBe(
      "/tmp is nearly out of inodes: 9,999 free (limit 10,000)",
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

  test("reads every path, including two on a shared filesystem", () => {
    const calls: string[] = [];
    const probeWith = (read: (path: string) => DiskStats) =>
      createHostDiskAdmission({
        statfs: (path) => {
          calls.push(path);
          return read(path);
        },
        paths: () => ["/tmp", "/ws"],
        env: {},
      });
    expect(probeWith((path) => (path === "/ws" ? stats(0.1) : stats(50)))()).toContain(
      "/ws is nearly full",
    );
    expect(calls).toEqual(["/tmp", "/ws"]);

    calls.length = 0;
    expect(probeWith(() => stats(50))()).toBeNull();
    expect(calls).toEqual(["/tmp", "/ws"]);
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
