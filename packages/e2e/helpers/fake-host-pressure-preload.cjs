// Bun `--preload` for the worker daemon: fakes the host signals the worker's
// admission gates read, so a test can hold and release new jobs on demand.
//
//   /proc/meminfo           -> MemTotal / MemAvailable   (host-memory.ts)
//   /proc/pressure/memory   -> PSI `some avg10`          (host-memory.ts)
//   fs.statfsSync(<path>)   -> blocks / bavail / inodes  (host-disk.ts)
//
// The state comes from the JSON file named by E2E_HOST_PRESSURE_FILE and is
// re-read on every call, so the test flips it while the worker runs:
//
//   { "memAvailableKb": 8388608, "psiSomeAvg10": 0,
//     "disk": { "bavail": 20000000, "ffree": 9000000 },
//     "workspaceDisk": { "bavail": 20000000, "ffree": 9000000 } }
//
// Every field is optional and defaults to a healthy host (16 GiB RAM with half
// available, no pressure, a 100 GB filesystem with 80 GB and 9M inodes free). A
// missing or unreadable file means healthy. The bundled CLI imports
// `readFileSync` and `statfsSync` from "fs"; Bun's ESM bindings for builtins
// follow this CommonJS object (see fake-cgroup-preload.cjs), so patching it
// reaches them. Only the memory files, the filesystem named by
// E2E_FAKE_DISK_PATH (the worker's temp directory, state in "disk"), and, when
// set, the one named by E2E_FAKE_WORKSPACE_DISK_PATH (the workspace directory,
// state in "workspaceDisk") are faked; every other path passes through
// unchanged. Only processes started with `--preload` load this.
const fs = require("node:fs");
const path = require("node:path");

const controlPath = process.env.E2E_HOST_PRESSURE_FILE;
if (controlPath === undefined) {
  throw new Error("fake-host-pressure-preload needs E2E_HOST_PRESSURE_FILE");
}
const fakeDiskPath = process.env.E2E_FAKE_DISK_PATH;
if (fakeDiskPath === undefined) {
  throw new Error("fake-host-pressure-preload needs E2E_FAKE_DISK_PATH");
}

const fakeDisks = [[fakeDiskPath, "disk"]];
if (process.env.E2E_FAKE_WORKSPACE_DISK_PATH !== undefined) {
  fakeDisks.push([process.env.E2E_FAKE_WORKSPACE_DISK_PATH, "workspaceDisk"]);
}

const MEM_TOTAL_KB = 16 * 1024 * 1024;
const BLOCK_SIZE = 4096;
const BLOCKS = 25_000_000;
const INODES = 10_000_000;

const realReadFileSync = fs.readFileSync;
const realStatfsSync = fs.statfsSync;

function control() {
  try {
    return JSON.parse(realReadFileSync.call(fs, controlPath, "utf8"));
  } catch {
    return {};
  }
}

fs.readFileSync = function (file, ...rest) {
  if (file === "/proc/meminfo") {
    const available = control().memAvailableKb ?? MEM_TOTAL_KB / 2;
    return `MemTotal:       ${MEM_TOTAL_KB} kB\nMemFree:        ${available} kB\nMemAvailable:   ${available} kB\n`;
  }
  if (file === "/proc/pressure/memory") {
    const some = control().psiSomeAvg10 ?? 0;
    return `some avg10=${some.toFixed(2)} avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
  }
  return realReadFileSync.call(this, file, ...rest);
};

fs.statfsSync = function (file, ...rest) {
  const faked =
    typeof file === "string" &&
    fakeDisks.find(([fakePath]) => path.resolve(file) === path.resolve(fakePath));
  if (faked) {
    const disk = control()[faked[1]] ?? {};
    return {
      type: 0,
      bsize: BLOCK_SIZE,
      blocks: BLOCKS,
      bfree: disk.bavail ?? 20_000_000,
      bavail: disk.bavail ?? 20_000_000,
      files: INODES,
      ffree: disk.ffree ?? 9_000_000,
    };
  }
  return realStatfsSync.call(this, file, ...rest);
};
