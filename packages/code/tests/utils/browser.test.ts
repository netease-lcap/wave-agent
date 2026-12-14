import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ execFile: vi.fn(async () => {}) }));

vi.mock("wave-agent-sdk", () => ({ execFileAsyncHidden: h.execFile }));

import { openBrowser } from "../../src/utils/browser.js";

// Exactly what an authorization URL looks like: "&" and "?" are part of it, and
// a shell-based launcher truncates it at the first one.
const AUTH_URL =
  "https://as.plane.so/authorize?client_id=wave&state=s1&code_challenge=abc&code_challenge_method=S256";

const originalBrowser = process.env.BROWSER;

beforeEach(() => {
  h.execFile.mockClear();
  delete process.env.BROWSER;
});

afterEach(() => {
  if (originalBrowser === undefined) delete process.env.BROWSER;
  else process.env.BROWSER = originalBrowser;
});

describe("openBrowser", () => {
  it("hands the URL to rundll32 as one argv entry on Windows", () => {
    const platform = vi
      .spyOn(process, "platform", "get")
      .mockReturnValue("win32");
    try {
      openBrowser(AUTH_URL);
    } finally {
      platform.mockRestore();
    }

    // "cmd /c start "" <url>" is a shell command line: the URL arrives cut at
    // "&code_challenge=abc", i.e. a *different* page in the browser.
    expect(h.execFile).toHaveBeenCalledWith("rundll32", [
      "url,OpenURL",
      AUTH_URL,
    ]);
  });

  it("lets $BROWSER win over the platform launcher", () => {
    process.env.BROWSER = "/usr/bin/firefox";

    openBrowser(AUTH_URL);

    expect(h.execFile).toHaveBeenCalledWith("/usr/bin/firefox", [AUTH_URL]);
  });
});
