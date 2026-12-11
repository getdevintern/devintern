import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { hashConfirmationCode, login } from "../src/index";
import type { LoginMethod, SupabaseAuthConfig } from "../src/types";

const METHODS: LoginMethod[] = ["github", "google", "x", "email"];

/** Never contacted: an OAuth address is built locally and the hand-off is faked. */
const config: SupabaseAuthConfig = {
  url: "http://127.0.0.1:1",
  publishableKey: "pk",
  sessionFilePath: "/nonexistent/.auth-session.json",
};

const REMOTE_VARS = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH", "LC_MOSH_CONNECTION"];
const ENV_VARS = [...REMOTE_VARS, "DEVINTERN_NO_BROWSER"];

/** How the sign-in link is presented, and the environment that leads there. */
const HOSTS = [
  { host: "desktop", env: {}, hasBrowser: true, intro: "If the browser does not open" },
  {
    host: "SSH",
    env: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" },
    hasBrowser: false,
    intro: "Remote shell detected",
  },
  {
    host: "headless",
    env: { DEVINTERN_NO_BROWSER: "1" },
    hasBrowser: false,
    intro: "Open this address in a browser",
  },
];

describe.each(HOSTS)("interactive sign-in ($host)", ({ env, hasBrowser, intro }) => {
  const saved = new Map(ENV_VARS.map((name) => [name, process.env[name]]));

  beforeEach(() => {
    for (const name of ENV_VARS) delete process.env[name];
    Object.assign(process.env, env);
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test.each(METHODS)("%s prints the confirmation code that matches its link", async (method) => {
    const status: string[] = [];
    let opened = "";
    await expect(
      login(
        config,
        { method },
        {
          onStatus: (message) => status.push(message),
          // Without a browser, leave `openUrl` unset: setting it skips the headless branch.
          openUrl: hasBrowser
            ? async (url) => {
                opened = url;
              }
            : undefined,
          acceptPastedCallback: false,
          handOff: {
            fetchImpl: (async () =>
              Response.json({ status: "error", error: "stop" })) as unknown as typeof fetch,
          },
        },
      ),
    ).rejects.toThrow("Sign-in was not completed: stop");

    const output = status.join("\n");
    expect(output).toContain(intro);
    const code = /Confirmation code: (\S+)/.exec(output)?.[1] ?? "";
    expect(output).toContain("If the page asks for a code, enter this one.");
    const link = /https?:\/\/\S+/.exec(output)![0];
    if (hasBrowser) expect(opened).toBe(link);
    const redirect = new URL(new URL(link).searchParams.get("redirect_to")!);
    expect(redirect.searchParams.get("confirm")).toBe(
      hashConfirmationCode(redirect.searchParams.get("id")!, code),
    );
  });
});
