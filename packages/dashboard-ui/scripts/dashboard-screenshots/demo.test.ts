import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recordInboxAndPlans } from "./demo";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shots-demo-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("records the inbox and every plan, and skips what the server does not answer", async () => {
  const bodies: Record<string, unknown> = {
    "/api/notifications?limit=200": { notifications: [{ id: 1 }] },
    "/api/plans": { plans: [{ id: "plan_a1" }, { id: 5 }, null] },
    "/api/plans/plan_a1": { id: "plan_a1", tasks: [] },
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const body = bodies[pathname + search];
      return body ? Response.json(body) : new Response("no", { status: 404 });
    },
  });
  try {
    await recordInboxAndPlans(`http://127.0.0.1:${server.port}`, dir);
  } finally {
    server.stop(true);
  }
  const read = (file: string): unknown => JSON.parse(readFileSync(join(dir, "api", file), "utf8"));
  expect(read("notifications.limit-200.json")).toEqual({ notifications: [{ id: 1 }] });
  expect(read("plans.json")).toEqual(bodies["/api/plans"]);
  expect(read("plans/plan_a1.json")).toEqual({ id: "plan_a1", tasks: [] });
  expect(existsSync(join(dir, "api/notifications/mutes.json"))).toBe(false);
});
