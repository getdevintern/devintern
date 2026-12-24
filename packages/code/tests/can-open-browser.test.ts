import { describe, expect, test } from "bun:test";

import { canOpenBrowser } from "@devintern/auth";

describe("canOpenBrowser", () => {
  test("Linux needs a display and no SSH session", () => {
    expect(canOpenBrowser({}, "linux")).toBe(false);
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(canOpenBrowser({ WAYLAND_DISPLAY: "wayland-1" }, "linux")).toBe(true);
    expect(canOpenBrowser({ DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" }, "linux")).toBe(false);
  });

  test("WSL can open a browser without display variables", () => {
    expect(canOpenBrowser({ WSL_DISTRO_NAME: "Ubuntu" }, "linux")).toBe(true);
    expect(canOpenBrowser({ WSL_INTEROP: "/run/WSL/1_interop" }, "linux")).toBe(true);
    expect(canOpenBrowser({ WSL_DISTRO_NAME: "Ubuntu", SSH_TTY: "/dev/pts/1" }, "linux")).toBe(
      false,
    );
  });

  test("macOS and Windows open a browser unless the session is remote", () => {
    expect(canOpenBrowser({}, "darwin")).toBe(true);
    expect(canOpenBrowser({}, "win32")).toBe(true);
    expect(canOpenBrowser({ SSH_TTY: "/dev/pts/1" }, "darwin")).toBe(false);
  });

  test("DEVINTERN_NO_BROWSER turns it off everywhere", () => {
    expect(canOpenBrowser({ DEVINTERN_NO_BROWSER: "1", DISPLAY: ":0" }, "linux")).toBe(false);
    expect(canOpenBrowser({ DEVINTERN_NO_BROWSER: "1" }, "darwin")).toBe(false);
  });
});
