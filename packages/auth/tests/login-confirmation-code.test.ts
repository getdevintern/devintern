import { describe, expect, test } from "bun:test";

import { hashConfirmationCode, login } from "../src/index";
import type { LoginMethod, SupabaseAuthConfig } from "../src/types";

const METHODS: LoginMethod[] = ["github", "google", "x", "email"];

/** Never contacted: an OAuth address is built locally and the hand-off is faked. */
const config: SupabaseAuthConfig = {
  url: "http://127.0.0.1:1",
  publishableKey: "pk",
  sessionFilePath: "/nonexistent/.auth-session.json",
};

describe("interactive sign-in", () => {
  test.each(METHODS)("%s prints the confirmation code that matches its link", async (method) => {
    const status: string[] = [];
    let opened = "";
    await expect(
      login(
        config,
        { method },
        {
          onStatus: (message) => status.push(message),
          openUrl: async (url) => {
            opened = url;
          },
          handOff: {
            fetchImpl: (async () =>
              Response.json({ status: "error", error: "stop" })) as unknown as typeof fetch,
          },
        },
      ),
    ).rejects.toThrow("Sign-in was not completed: stop");

    const output = status.join("\n");
    const code = /Confirmation code: (\S+)/.exec(output)?.[1] ?? "";
    expect(output).toContain("If the page asks for a code, enter this one.");
    const link = /https?:\/\/\S+/.exec(output)![0];
    const redirect = new URL(new URL(opened || link).searchParams.get("redirect_to")!);
    expect(redirect.searchParams.get("confirm")).toBe(
      hashConfirmationCode(redirect.searchParams.get("id")!, code),
    );
  });
});
