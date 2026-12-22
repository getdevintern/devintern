import { describe, expect, spyOn, test } from "bun:test";

import {
  createTaskSupervisor,
  JobNotStartedError,
  JobWithdrawnError,
  PRIORITY_AGING_MS,
} from "../src/lib/worker/supervisor";
import type { HostCheckoutClass, JobKind } from "../src/lib/worker/supervisor";

describe("TaskSupervisor priority", () => {
  /** Hold the repo's shared base, queue `kinds` behind it, return start order. */
  async function startOrder(kinds: JobKind[]): Promise<string[]> {
    const supervisor = createTaskSupervisor({ maxConcurrency: 4, maxConcurrencyPerRepo: 1 });
    const started: string[] = [];
    const holder = deferred<void>();
    const holding = supervisor.schedule(
      request({
        id: "holder",
        repo: "web",
        kind: "conflict",
        checkoutClass: "shared_base",
        run: () => holder.promise,
      }),
    );
    // Each queued job finishes as soon as it starts, freeing the slot.
    const jobs = kinds.map((kind, index) =>
      supervisor.schedule(
        request({
          id: `${kind}-${index}`,
          repo: "web",
          kind,
          checkoutClass: "shared_base",
          run: async () => {
            started.push(`${kind}-${index}`);
          },
        }),
      ),
    );
    holder.resolve();
    await holding;
    await Promise.all(jobs);
    return started;
  }

  test("short PR work starts before long jobs waiting for the same slot", async () => {
    expect(await startOrder(["automation", "conflict", "auto_merge", "review", "ci_fix"])).toEqual([
      "auto_merge-2",
      "review-3",
      "ci_fix-4",
      "conflict-1",
      "automation-0",
    ]);
  });

  test("jobs of the same priority keep submission order", async () => {
    expect(await startOrder(["automation", "estimation", "automation"])).toEqual([
      "automation-0",
      "estimation-1",
      "automation-2",
    ]);
  });

  test("a job waiting longer than the aging window is promoted", async () => {
    let now = 0;
    // The automation is queued at t=0; the merge check only after the window.
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 4, maxConcurrencyPerRepo: 1 },
      { now: () => now },
    );
    const started: string[] = [];
    const holder = deferred<void>();
    const holding = supervisor.schedule(
      request({
        id: "holder",
        repo: "web",
        kind: "conflict",
        checkoutClass: "shared_base",
        run: () => holder.promise,
      }),
    );
    const automation = supervisor.schedule(
      request({
        id: "automation",
        repo: "web",
        kind: "automation",
        checkoutClass: "shared_base",
        run: async () => {
          started.push("automation");
        },
      }),
    );
    now = PRIORITY_AGING_MS;
    const merge = supervisor.schedule(
      request({
        id: "merge",
        repo: "web",
        kind: "auto_merge",
        checkoutClass: "shared_base",
        run: async () => {
          started.push("merge");
        },
      }),
    );
    holder.resolve();
    await Promise.all([holding, automation, merge]);
    expect(started).toEqual(["automation", "merge"]);
  });

  test("priority never admits a job its slot cannot take", async () => {
    // A merge check on a busy repo must not block an automation on a free one.
    const supervisor = createTaskSupervisor({ maxConcurrency: 4, maxConcurrencyPerRepo: 1 });
    const holder = deferred<void>();
    const started: string[] = [];
    const holding = supervisor.schedule(
      request({
        id: "holder",
        repo: "web",
        checkoutClass: "shared_base",
        run: () => holder.promise,
      }),
    );
    const merge = supervisor.schedule(
      request({
        id: "merge",
        repo: "web",
        kind: "auto_merge",
        checkoutClass: "shared_base",
        run: async () => {
          started.push("merge");
        },
      }),
    );
    const automation = supervisor.schedule(
      request({
        id: "automation",
        repo: "api",
        kind: "automation",
        checkoutClass: "shared_base",
        run: async () => {
          started.push("automation");
        },
      }),
    );
    await automation;
    expect(started).toEqual(["automation"]);
    holder.resolve();
    await Promise.all([holding, merge]);
    expect(started).toEqual(["automation", "merge"]);
  });
});

describe("TaskSupervisor withdrawal", () => {
  const limits = { maxConcurrency: 1, maxConcurrencyPerRepo: 1 };

  /** A supervisor whose only slot is held until `release()`. */
  function busy() {
    const supervisor = createTaskSupervisor(limits);
    const gate = deferred<void>();
    const holding = supervisor.schedule(
      request({ id: "holder", repo: "web", run: () => gate.promise }),
    );
    const release = async () => {
      gate.resolve();
      await holding;
    };
    return { supervisor, release };
  }

  test("aborting a queued job removes it, rejects it, and frees its id", async () => {
    const { supervisor, release } = busy();
    const controller = new AbortController();
    let started = 0;
    const job = request({
      id: "queued",
      repo: "web",
      run: async () => {
        started++;
      },
    });
    const withdrawn = supervisor.schedule({ ...job, signal: controller.signal });
    expect(supervisor.queuedCount()).toBe(1);

    controller.abort();

    const error = await withdrawn.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(JobWithdrawnError);
    expect(error).not.toBeInstanceOf(JobNotStartedError);
    expect(supervisor.queuedCount()).toBe(0);
    const again = supervisor.schedule(job);
    await release();
    await again;
    expect(started).toBe(1);
  });

  test("an already-aborted signal never starts the job, even with a free slot", async () => {
    const supervisor = createTaskSupervisor(limits);
    let started = false;
    const scheduled = supervisor.schedule({
      ...request({
        id: "aborted",
        repo: "web",
        run: async () => {
          started = true;
        },
      }),
      signal: AbortSignal.abort(),
    });

    await expect(scheduled).rejects.toBeInstanceOf(JobWithdrawnError);
    expect(started).toBe(false);
    expect(supervisor.inFlightCount()).toBe(0);
  });

  test("abort racing admission settles exactly once, whichever side wins", async () => {
    for (const abortFirst of [true, false]) {
      const { supervisor, release } = busy();
      const controller = new AbortController();
      let started = 0;
      let settled = 0;
      const outcome = supervisor
        .schedule({
          ...request({
            id: "racer",
            repo: "web",
            run: async () => {
              started++;
              return "ran";
            },
          }),
          signal: controller.signal,
        })
        .then(
          (value) => value,
          (error: unknown) => (error as Error).name,
        )
        .finally(() => settled++);

      // Releasing the holder admits the racer one microtask later.
      if (abortFirst) controller.abort();
      const released = release();
      if (!abortFirst) {
        while (started === 0) await Promise.resolve();
        controller.abort();
      }
      await released;

      expect(await outcome).toBe(abortFirst ? "JobWithdrawnError" : "ran");
      expect(started).toBe(abortFirst ? 0 : 1);
      expect(settled).toBe(1);
      expect(supervisor.stats()).toMatchObject({ running: 0, queued: 0 });
    }
  });

  test("the listener is removed once the job starts and a later abort leaves it running", async () => {
    const { supervisor, release } = busy();
    const controller = new AbortController();
    const removed = spyOn(controller.signal, "removeEventListener");
    const gate = deferred<void>();
    let jobSignal: AbortSignal | undefined;
    const running = supervisor.schedule({
      ...request({
        id: "started",
        repo: "web",
        run: (signal) => {
          jobSignal = signal;
          return gate.promise;
        },
      }),
      signal: controller.signal,
    });
    expect(removed).not.toHaveBeenCalled();
    await release();
    expect(removed).toHaveBeenCalledTimes(1);

    controller.abort();
    expect(jobSignal?.aborted).toBe(false);
    expect(supervisor.inFlightCount()).toBe(1);
    gate.resolve();
    await running;
  });

  test("an admission hold removes the listener of the jobs it rejects", async () => {
    const { supervisor, release } = busy();
    const controller = new AbortController();
    const removed = spyOn(controller.signal, "removeEventListener");
    const held = supervisor.schedule({
      ...request({ id: "held", repo: "web", run: async () => {} }),
      signal: controller.signal,
    });
    supervisor.holdAdmissions();

    await expect(held).rejects.toBeInstanceOf(JobNotStartedError);
    expect(removed).toHaveBeenCalledTimes(1);
    await release();
  });

  test("withdrawing the only job the daily cap holds reports the release", async () => {
    const reports: (string | null)[] = [];
    const supervisor = createTaskSupervisor(limits, {
      dailyCap: () => "cap reached",
      onDailyCapChange: (reason) => reports.push(reason),
    });
    const controller = new AbortController();
    const held = supervisor.schedule({
      ...request({ id: "capped", repo: "web", run: async () => {} }),
      signal: controller.signal,
    });
    controller.abort();

    await expect(held).rejects.toBeInstanceOf(JobWithdrawnError);
    expect(reports).toEqual(["cap reached", null]);
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function request<T>(options: {
  id: string;
  repo?: string;
  kind?: JobKind;
  checkoutClass?: HostCheckoutClass;
  run: (signal: AbortSignal) => Promise<T>;
}) {
  return {
    id: options.id,
    source: "test",
    repo: options.repo,
    kind: options.kind ?? ("task" as const),
    checkoutClass: options.checkoutClass ?? ("task_worktree" as const),
    run: options.run,
  };
}

describe("TaskSupervisor", () => {
  test("admits four repositories concurrently when the global cap is four", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 4, maxConcurrencyPerRepo: 1 });
    const gate = deferred<void>();
    const started: string[] = [];
    const jobs = ["a", "b", "c", "d"].map((repo) =>
      supervisor.schedule(
        request({
          id: repo,
          repo,
          run: async () => {
            started.push(repo);
            await gate.promise;
          },
        }),
      ),
    );

    await Promise.resolve();
    expect(started).toEqual(["a", "b", "c", "d"]);
    gate.resolve();
    await Promise.all(jobs);
  });

  test("a global cap of one preserves submission order", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
    const started: string[] = [];
    const jobs = gates.map((gate, index) =>
      supervisor.schedule(
        request({
          id: `serial-${index}`,
          repo: `repo-${index}`,
          run: async () => {
            started.push(`serial-${index}`);
            await gate.promise;
          },
        }),
      ),
    );

    await Promise.resolve();
    expect(started).toEqual(["serial-0"]);
    gates[0]!.resolve();
    await jobs[0];
    expect(started).toEqual(["serial-0", "serial-1"]);
    gates[1]!.resolve();
    await jobs[1];
    expect(started).toEqual(["serial-0", "serial-1", "serial-2"]);
    gates[2]!.resolve();
    await jobs[2];
  });

  test("enforces global and per-repository task limits", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 1 });
    const first = deferred<void>();
    const second = deferred<void>();
    const started: string[] = [];

    const a1 = supervisor.schedule(
      request({
        id: "a1",
        repo: "a",
        run: async () => {
          started.push("a1");
          await first.promise;
        },
      }),
    );
    const a2 = supervisor.schedule(
      request({
        id: "a2",
        repo: "a",
        run: async () => {
          started.push("a2");
        },
      }),
    );
    const b1 = supervisor.schedule(
      request({
        id: "b1",
        repo: "b",
        run: async () => {
          started.push("b1");
          await second.promise;
        },
      }),
    );

    await Promise.resolve();
    expect(started).toEqual(["a1", "b1"]);
    second.resolve();
    await b1;
    expect(started).toEqual(["a1", "b1"]);
    first.resolve();
    await Promise.all([a1, a2]);
    expect(started).toEqual(["a1", "b1", "a2"]);
  });

  test("serializes shared base jobs but lets a task worktree overlap", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 3, maxConcurrencyPerRepo: 2 });
    const baseGate = deferred<void>();
    const started: string[] = [];

    const base1 = supervisor.schedule(
      request({
        id: "base1",
        repo: "repo",
        checkoutClass: "shared_base",
        run: async () => {
          started.push("base1");
          await baseGate.promise;
        },
      }),
    );
    const base2 = supervisor.schedule(
      request({
        id: "base2",
        repo: "repo",
        checkoutClass: "shared_base",
        run: async () => started.push("base2"),
      }),
    );
    const task = supervisor.schedule(
      request({
        id: "task",
        repo: "repo",
        run: async () => started.push("task"),
      }),
    );

    await task;
    expect(started).toEqual(["base1", "task"]);
    baseGate.resolve();
    await Promise.all([base1, base2]);
    expect(started).toEqual(["base1", "task", "base2"]);
  });

  test("drain rejects queued jobs and aborts running work after the grace period", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const running = supervisor.schedule(
      request({
        id: "running",
        repo: "repo",
        run: (signal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
      }),
    );
    const queued = supervisor.schedule(
      request({ id: "queued", repo: "repo", run: async () => undefined }),
    );
    const queuedOutcome = queued.catch((error: unknown) => error);

    await supervisor.drain({ graceMs: 0 });

    expect(await queuedOutcome).toBeInstanceOf(JobNotStartedError);
    await expect(running).resolves.toBeUndefined();
    await expect(
      supervisor.schedule(request({ id: "late", repo: "repo", run: async () => undefined })),
    ).rejects.toBeInstanceOf(JobNotStartedError);
  });

  test("reports running, queued, and available capacity", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
    const jobs = gates.map((gate, index) =>
      supervisor.schedule(
        request({
          id: `stat-${index}`,
          repo: `repo-${index}`,
          run: async () => {
            await gate.promise;
          },
        }),
      ),
    );

    await Promise.resolve();
    expect(supervisor.stats()).toEqual({
      running: 2,
      queued: 1,
      maxConcurrency: 2,
      available: 0,
    });

    gates[0]!.resolve();
    await jobs[0];
    expect(supervisor.stats()).toEqual({
      running: 2,
      queued: 0,
      maxConcurrency: 2,
      available: 0,
    });

    gates[1]!.resolve();
    gates[2]!.resolve();
    await Promise.all(jobs);
    expect(supervisor.stats()).toEqual({
      running: 0,
      queued: 0,
      maxConcurrency: 2,
      available: 2,
    });
  });

  test("limit increases admit queued work and decreases do not cancel running work", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const gates = [deferred<void>(), deferred<void>()];
    const started: string[] = [];
    const jobs = gates.map((gate, index) =>
      supervisor.schedule(
        request({
          id: `job-${index}`,
          repo: `repo-${index}`,
          run: async () => {
            started.push(`job-${index}`);
            await gate.promise;
          },
        }),
      ),
    );

    await Promise.resolve();
    expect(started).toEqual(["job-0"]);
    supervisor.updateLimits({ maxConcurrency: 2, maxConcurrencyPerRepo: 1 });
    await Promise.resolve();
    expect(started).toEqual(["job-0", "job-1"]);
    supervisor.updateLimits({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    gates.forEach((gate) => gate.resolve());
    await Promise.all(jobs);
  });

  test("inFlightCount reports running jobs only", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    expect(supervisor.inFlightCount()).toBe(0);
    const gate = deferred<void>();
    const job = supervisor.schedule(
      request({
        id: "running",
        repo: "repo",
        run: async () => {
          await gate.promise;
        },
      }),
    );
    await Promise.resolve();
    expect(supervisor.inFlightCount()).toBe(1);
    gate.resolve();
    await job;
    expect(supervisor.inFlightCount()).toBe(0);
  });

  test("queuedCount reports admitted-but-unstarted jobs and drops them on hold", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const gate = deferred<void>();
    const running = supervisor.schedule(
      request({
        id: "running",
        repo: "repo",
        run: async () => {
          await gate.promise;
        },
      }),
    );
    await Promise.resolve();
    expect(supervisor.queuedCount()).toBe(0);

    const queued = supervisor.schedule(
      request({ id: "queued", repo: "repo-2", run: async () => undefined }),
    );
    await Promise.resolve();
    expect(supervisor.queuedCount()).toBe(1);

    supervisor.holdAdmissions();
    await expect(queued).rejects.toBeInstanceOf(JobNotStartedError);
    // The hold emptied the queue, so idle detection sees an idle supervisor.
    expect(supervisor.queuedCount()).toBe(0);

    supervisor.resume();
    gate.resolve();
    await running;
    expect(supervisor.queuedCount()).toBe(0);
  });

  test("holdAdmissions rejects new work without interrupting running jobs, and resume re-admits", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const gate = deferred<void>();
    let finished = false;
    const running = supervisor.schedule(
      request({
        id: "running",
        repo: "repo",
        run: async () => {
          await gate.promise;
          finished = true;
        },
      }),
    );
    await Promise.resolve();

    supervisor.holdAdmissions();

    await expect(
      supervisor.schedule(request({ id: "held", repo: "repo", run: async () => undefined })),
    ).rejects.toBeInstanceOf(JobNotStartedError);

    gate.resolve();
    await running;
    // The held-period job kept running to completion; nothing was aborted.
    expect(finished).toBe(true);

    // admissions are still closed while the running job was in flight
    await expect(
      supervisor.schedule(request({ id: "still-held", repo: "repo", run: async () => undefined })),
    ).rejects.toBeInstanceOf(JobNotStartedError);

    supervisor.resume();
    const admitted = await supervisor.schedule(
      request({ id: "after-resume", repo: "repo", run: async () => "ran" }),
    );
    expect(admitted).toBe("ran");
  });

  test("admissionsBlocked follows hold, resume, and drain", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    expect(supervisor.admissionsBlocked()).toBe(false);
    supervisor.holdAdmissions();
    expect(supervisor.admissionsBlocked()).toBe(true);
    expect(supervisor.isDraining()).toBe(false);
    supervisor.resume();
    expect(supervisor.admissionsBlocked()).toBe(false);
    await supervisor.drain();
    expect(supervisor.admissionsBlocked()).toBe(true);
    supervisor.resume();
    expect(supervisor.admissionsBlocked()).toBe(true);
  });

  test("resume cannot lift a shutdown drain", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    await supervisor.drain();
    supervisor.resume();
    await expect(
      supervisor.schedule(request({ id: "post-drain", repo: "repo", run: async () => "ran" })),
    ).rejects.toBeInstanceOf(JobNotStartedError);
  });

  test("an update hold finishing mid-drain does not re-admit work (SIGTERM race)", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const running = supervisor.schedule(
      request({
        id: "running",
        repo: "repo",
        run: (signal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
      }),
    );
    await Promise.resolve();

    // The idle self-update holds admissions for its check...
    supervisor.holdAdmissions();
    await expect(
      supervisor.schedule(request({ id: "held", repo: "repo", run: async () => "ran" })),
    ).rejects.toBeInstanceOf(JobNotStartedError);

    // ...and SIGTERM arrives while the check is still awaiting the
    // registry/install, starting the shutdown drain.
    await supervisor.drain({ graceMs: 0 });

    // The updater's tick later completes and releases its hold — the
    // shutdown drain must stay closed so no work is admitted mid-drain.
    supervisor.resume();
    await expect(
      supervisor.schedule(request({ id: "late", repo: "repo", run: async () => "ran" })),
    ).rejects.toBeInstanceOf(JobNotStartedError);

    await expect(running).resolves.toBeUndefined();
    supervisor.resume();
    // The drain remains terminal even after a subsequent resume.
    await expect(
      supervisor.schedule(request({ id: "still-closed", repo: "repo", run: async () => "ran" })),
    ).rejects.toBeInstanceOf(JobNotStartedError);
  });
});
