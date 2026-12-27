/**
 * `devintern worker connect linear --api-key --team` in a multi-team
 * workspace, offline.
 *
 * Team `alpha` keeps its Linear key in an `env_file`, team `beta` in a
 * namespaced variable of the shared `.env`. The shell also exports a key no
 * team owns. The Linear fake accepts any key and records which one was sent.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withConnectFixture } from "../../helpers/connect-fixture";
import type { ConnectFixture, ConnectProvider } from "../../helpers/connect-fixture";
import { FAKE_RELAY_WORKER_ID } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { relayStatePath } from "../../helpers/relay-state";
import { FakeLinearTracker } from "../../providers/fake-linear";

const cliTest = test.skipIf(!existsSync(cliPath));

function teamLinear() {
  const key = (owner: string) => `lin_api_e2e_${owner}/${crypto.randomUUID()}+=`;
  const keys = { alpha: key("alpha"), beta: key("beta"), shell: key("shell") };
  const fake = new FakeLinearTracker();
  return {
    keys,
    fake,
    env: { ...fake.environment(), LINEAR_API_KEY: keys.shell },
    // Each generated webhook secret is added once a run has produced it.
    secrets: Object.values(keys),
    unexpectedRequests: fake.unexpectedOperations,
    persistentSources: true,
    stop: () => fake.stop(),
  } satisfies ConnectProvider & Record<string, unknown>;
}

type Fixture = ConnectFixture<ReturnType<typeof teamLinear>>;

/** Write `workspace.toml` with these teams and each team's credential layer. */
function writeTeams(fixture: Fixture, teams: Array<{ name: string; tracker: string }>) {
  const dir = fixture.workspaceDir;
  const files = {
    config: join(dir, "workspace.toml"),
    alpha: join(dir, "env", "alpha.env"),
    shared: join(dir, ".env"),
  };
  mkdirSync(join(dir, "env"), { recursive: true });
  const { keys } = fixture.tracker;
  writeFileSync(files.alpha, `LINEAR_API_KEY=${keys.alpha}\n`, { mode: 0o600 });
  writeFileSync(files.shared, `LINEAR_BETA_API_KEY=${keys.beta}\n`, { mode: 0o600 });
  fixture.credentialFiles.add(files.alpha).add(files.shared);
  writeFileSync(
    files.config,
    [
      "[[repos]]",
      'name = "app"',
      'remote = "https://git.example.invalid/e2e/app.git"',
      ...teams.flatMap(({ name, tracker }) => [
        "",
        "[[teams]]",
        `name = "${name}"`,
        `tracker = "${tracker}"`,
        'task_query = "status=todo"',
        ...(name === "alpha" ? ['env_file = "env/alpha.env"'] : []),
        "",
        "[[routing.rules]]",
        `team = "${name}"`,
        'repo = "app"',
        `labels = ["${name}"]`,
      ]),
      "",
    ].join("\n"),
  );
  return () => Object.values(files).map((path) => readFileSync(path, "utf8"));
}

/** Connect one team and check the single webhook it created with that team's key. */
async function connectTeam(fixture: Fixture, team: "alpha" | "beta", flags: string[]) {
  const before = fixture.tracker.fake.webhooks.requests.length;

  const result = await fixture.connect("linear", "--api-key", ...flags);

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain(`🔗 Connecting linear for team '${team}'.`);
  const registration = fixture.relay.sourceRegistrations.at(-1)!;
  const { ingestUrl } = registration;
  expect(registration).toEqual({
    source: "linear",
    team,
    workerId: FAKE_RELAY_WORKER_ID,
    ingestUrl,
  });
  const secret = fixture.relay.sourceSecret(ingestUrl) ?? "";
  expect(/^[0-9a-f]{64}$/.test(secret)).toBe(true);
  fixture.tracker.secrets.push(secret);
  const created = fixture.tracker.fake.webhooks.requests.slice(before);
  expect(created).toHaveLength(1);
  const { input, authorization } = created[0]!;
  // Compared as booleans, so a failure does not print a key.
  expect(authorization === fixture.tracker.keys[team]).toBe(true);
  expect((input as { url: string }).url).toBe(ingestUrl);
  expect((input as { secret: string }).secret === secret).toBe(true);
  fixture.expectContained(result);
  return ingestUrl;
}

async function ownedOnRelay(fixture: Fixture) {
  const result = await fixture.run(["worker", "status", "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  fixture.expectContained(result);
  const { relay } = JSON.parse(result.stdout) as {
    relay: { workerId: string; owned: unknown[]; conflicts: unknown[] };
  };
  return relay;
}

cliTest(
  "worker connect linear with two Linear teams needs --team and keeps each team's connection apart",
  () =>
    withConnectFixture(teamLinear(), async (fixture) => {
      const snapshot = writeTeams(fixture, [
        { name: "alpha", tracker: "linear" },
        { name: "beta", tracker: "linear" },
      ]);
      const written = snapshot();

      const refused = await fixture.connect("linear", "--api-key");

      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(
        "❌ 2 teams use linear (alpha, beta). Select one with --team <name>.",
      );
      expect(fixture.relay.received).toEqual([]);
      expect(fixture.tracker.fake.operations).toEqual([]);
      expect(fixture.tracker.fake.unauthorizedRequests).toBe(0);
      expect(existsSync(relayStatePath(fixture.workspaceDir))).toBe(false);
      fixture.expectContained(refused);

      const alphaUrl = await connectTeam(fixture, "alpha", ["--team", "alpha"]);

      expect(fixture.storedSources()).toEqual([{ source: "linear", team: "alpha" }]);
      expect(JSON.stringify(fixture.relayState())).not.toContain("beta");
      expect(snapshot()).toEqual(written);

      const betaUrl = await connectTeam(fixture, "beta", ["--team", "beta"]);

      expect(betaUrl).not.toBe(alphaUrl);
      expect(fixture.storedSources()).toEqual([
        { source: "linear", team: "alpha" },
        { source: "linear", team: "beta" },
      ]);
      expect(await ownedOnRelay(fixture)).toMatchObject({
        workerId: FAKE_RELAY_WORKER_ID,
        owned: [
          { kind: "source", key: "linear", team: "alpha" },
          { kind: "source", key: "linear", team: "beta" },
        ],
        conflicts: [],
      });
      expect(snapshot()).toEqual(written);
    }),
  90_000,
);

cliTest(
  "worker connect linear without --team uses the only Linear team's credentials",
  () =>
    withConnectFixture(teamLinear(), async (fixture) => {
      writeTeams(fixture, [
        { name: "alpha", tracker: "linear" },
        { name: "docs", tracker: "markdown" },
      ]);

      await connectTeam(fixture, "alpha", []);

      expect(fixture.storedSources()).toEqual([{ source: "linear", team: "alpha" }]);
      expect((await ownedOnRelay(fixture)).owned).toEqual([
        { kind: "source", key: "linear", team: "alpha" },
      ]);
    }),
  60_000,
);
