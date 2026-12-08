import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";

/** The shape wave mcp login hands the service, as the command calls it. */
type LoginOptions = {
  serverName?: string;
  serverUrl?: string;
  timeoutMs?: number;
  onAuthorizationUrl?: (url: string) => void;
};

/** What that call answers, as the command reads it. */
type LoginResult = {
  ok: boolean;
  alreadyAuthorized?: boolean;
  note?: string;
  error?: string;
};

/** What a clear answers, as `wave mcp logout` reads it. */
type ClearResult = {
  ok: boolean;
  revoked: boolean;
  kept: number;
  note?: string;
  error?: string;
};

const h = vi.hoisted(() => ({
  execFile: vi.fn(async () => {}),
  // Typed with its argument so a case can supply its own onAuthorizationUrl.
  login: vi.fn<(options?: LoginOptions) => Promise<LoginResult>>(async () => ({
    ok: true,
  })),
  // Answers how many entries the store could not attribute and kept.
  logout: vi.fn(async () => 0),
  // What `wave mcp logout` now goes through: revocation first, deletion second.
  // `revoked` is the authorization server's confirmation, not our intent.
  clear: vi.fn<
    (name?: string, url?: string, oauth?: unknown) => Promise<ClearResult>
  >(async () => ({ ok: true, revoked: true, kept: 0 })),
  close: vi.fn(async () => {}),
  completeWithPastedValue: vi.fn(async () => ({ ok: true })),
  readFile: vi.fn(),
  /** The `line` handler the command wired up, so a case can pipe input in. */
  lineHandlers: [] as Array<(line: string) => void>,
}));

vi.mock("wave-agent-sdk", () => ({
  execFileAsyncHidden: h.execFile,
  loadMergedWaveConfig: () => ({ env: {} }),
  resolveMcpServerConfig: (server: unknown) => server,
  McpOAuthService: vi.fn(function () {
    return {
      login: h.login,
      logout: h.logout,
      clear: h.clear,
      close: h.close,
      completeWithPastedValue: h.completeWithPastedValue,
    };
  }),
}));

vi.mock("node:fs/promises", () => ({ readFile: h.readFile }));

// The command wires a paste-back reader to stdin. A unit test has no terminal,
// so the interface is a bookkeeping fake that hands the `line` handler back —
// what a piped driver does (write the callback URL on start-up) is exactly what
// one case has to reproduce.
vi.mock("node:readline", () => ({
  default: {
    createInterface: () => ({
      on: (event: string, handler: (line: string) => void) => {
        if (event === "line") h.lineHandlers.push(handler);
      },
      close: () => {},
    }),
  },
}));

import {
  mcpLoginCommand,
  mcpLogoutCommand,
  openBrowser,
} from "../../src/commands/mcp.js";

const WORKDIR = resolve("/fake/project");
const SERVER_URL = "https://mcp.plane.so/http/mcp";
// Exactly what an authorization URL looks like: "&" and "?" are part of it, and
// a shell-based launcher truncates it at the first one.
const AUTH_URL =
  "https://as.plane.so/authorize?client_id=wave&state=s1&code_challenge=abc&code_challenge_method=S256";
/** What the browser lands on, i.e. what a piped driver writes in. */
const REDIRECT_URL = "http://127.0.0.1:53682/callback?code=code-1&state=s1";

const stderrSpy = vi
  .spyOn(process.stderr, "write")
  .mockImplementation((() => true) as unknown as typeof process.stderr.write);
const stdoutSpy = vi
  .spyOn(process.stdout, "write")
  .mockImplementation((() => true) as unknown as typeof process.stdout.write);
const exitSpy = vi
  .spyOn(process, "exit")
  .mockImplementation((() => {}) as unknown as typeof process.exit);

const originalBrowser = process.env.BROWSER;

beforeEach(() => {
  h.execFile.mockClear();
  h.login.mockClear();
  h.completeWithPastedValue.mockClear();
  h.lineHandlers.length = 0;
  delete process.env.BROWSER;
  h.readFile.mockImplementation(async (path: string) => {
    if (path === join(WORKDIR, ".mcp.json")) {
      return JSON.stringify({ mcpServers: { plane: { url: SERVER_URL } } });
    }
    const error = new Error("ENOENT") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    throw error;
  });
});

afterEach(() => {
  if (originalBrowser === undefined) delete process.env.BROWSER;
  else process.env.BROWSER = originalBrowser;
  stderrSpy.mockClear();
  stdoutSpy.mockClear();
  exitSpy.mockClear();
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

describe("mcpLoginCommand", () => {
  it("passes --timeout 0 through as an immediate deadline", async () => {
    await mcpLoginCommand("plane", {
      workdir: WORKDIR,
      noBrowser: true,
      timeoutSeconds: 0,
    });

    // "0" is falsy: a truthiness check would quietly restore the 10-minute
    // default, and this command would never return with --timeout 0.
    expect(h.login).toHaveBeenCalledWith(
      expect.objectContaining({ serverName: "plane", timeoutMs: 0 }),
    );
    expect(h.close).toHaveBeenCalled();
  });

  it("leaves the deadline to the service when --timeout is absent", async () => {
    await mcpLoginCommand("plane", { workdir: WORKDIR, noBrowser: true });

    expect(h.login).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: undefined }),
    );
  });

  it("applies a piped callback URL that arrived before the flow existed", async () => {
    // The documented headless path: bring the browser up elsewhere and pipe the
    // redirect URL in (`… | wave mcp login plane`). A pipe writes as soon as the
    // process starts — long before the authorization URL has been issued — so the
    // line has to be held, not answered with "no authorization is pending".
    const order: string[] = [];
    h.completeWithPastedValue.mockImplementation(async () => {
      order.push("pasted");
      return { ok: true };
    });
    h.login.mockImplementation(async (options) => {
      order.push("piped");
      for (const handler of h.lineHandlers) handler(REDIRECT_URL);
      order.push("url");
      options?.onAuthorizationUrl?.(AUTH_URL);
      await vi.waitFor(() =>
        expect(h.completeWithPastedValue).toHaveBeenCalled(),
      );
      return { ok: true };
    });

    await mcpLoginCommand("plane", { workdir: WORKDIR, noBrowser: true });

    expect(order).toEqual(["piped", "url", "pasted"]);
    expect(h.completeWithPastedValue).toHaveBeenCalledWith(
      "plane",
      REDIRECT_URL,
    );
    // The authorization URL stays alone on stdout: it is the one machine-readable
    // line this command produces.
    expect(stdoutSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      `${AUTH_URL}\n`,
    ]);
    // And nothing complains about the line it was handed: the warning is only for
    // the login that never issued an authorization.
    expect(
      stderrSpy.mock.calls.map((call) => String(call[0])).join(""),
    ).not.toContain("没有被使用");
  });
  it("says so when a piped callback URL never reached a flow", async () => {
    // Nothing was issued to authorize this run (the token on disk was already
    // there), so the line the driver piped in was never applied. Dropping it in
    // silence makes the script believe its callback completed something.
    h.login.mockImplementation(async () => {
      for (const handler of h.lineHandlers) handler(REDIRECT_URL);
      return { ok: true, alreadyAuthorized: true };
    });

    await mcpLoginCommand("plane", { workdir: WORKDIR, noBrowser: true });

    expect(h.completeWithPastedValue).not.toHaveBeenCalled();
    const stderr = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(stderr).toContain("没有被使用");
    expect(stderr).toContain("1 行");
  });

  it("prints the service's caveat rather than claiming a fresh login", async () => {
    // "Already authorized" is not the whole story when the token has no recorded
    // expiry: the service says what is on disk and which step forces a login, and
    // the command must pass that through instead of its own happy line.
    const note =
      "服务器 plane 在本机已有凭据，但授权服务器没有给出到期时间、也没有 refresh token，无法判断它是否仍然有效，所以这次没有重新打开浏览器。如果服务器已经在拒绝它：先执行 wave mcp logout plane，再重新登录。";
    h.login.mockResolvedValue({ ok: true, alreadyAuthorized: true, note });

    await mcpLoginCommand("plane", { workdir: WORKDIR, noBrowser: true });

    const stderr = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(stderr).toContain("没有给出到期时间");
    expect(stderr).toContain("wave mcp logout plane");
    expect(stderr).not.toContain("已有可用的授权，无需登录");
  });
});

describe("mcpLogoutCommand", () => {
  const stderr = () =>
    stderrSpy.mock.calls.map((call) => String(call[0])).join("");
  const stdout = () =>
    stdoutSpy.mock.calls.map((call) => String(call[0])).join("");

  it("says the grant was revoked when the authorization server confirmed it", async () => {
    await mcpLogoutCommand("plane", { workdir: WORKDIR });

    // The endpoint goes with the name: entries written before the store
    // recorded an owner can only be attributed by their key, which needs it. The
    // third argument is the server's own OAuth config (an override client id),
    // which the revocation request needs for the same reason.
    expect(h.clear).toHaveBeenCalledWith("plane", SERVER_URL, undefined);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(stdout()).toContain("已清除服务器 plane 的授权凭据");
    expect(stdout()).toContain("撤销");
  });

  it("does not say 撤销 when only the local copy went away", async () => {
    // No `revocation_endpoint`, or the server refused the call: the grant may
    // still be live, and the one sentence this command may not print is the one
    // claiming it is gone.
    h.clear.mockResolvedValueOnce({
      ok: true,
      revoked: false,
      kept: 0,
      note: "已清除本机凭据；授权服务器没有公布撤销端点，服务端授权可能仍然有效",
    });

    await mcpLogoutCommand("plane", { workdir: WORKDIR });

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(stdout()).toContain("已清除本机凭据");
    expect(stdout()).toContain("服务端授权可能仍然有效");
    // 「撤销」 itself can appear as 「撤销端点」; what must never appear is the
    // claim that the revocation happened.
    expect(stdout()).not.toContain("并已在授权服务器上撤销");
  });

  it("refuses to claim a full clear when an upgrade-era entry was kept", async () => {
    // A row written before entries recorded their server name, pointing at an
    // endpoint the config no longer has, cannot be attributed: the store keeps it
    // and answers how many such rows survived. "Cleared" there leaves a refresh
    // token on disk that the user believes is gone.
    h.clear.mockResolvedValueOnce({ ok: true, revoked: true, kept: 2 });

    await mcpLogoutCommand("plane", { workdir: WORKDIR });

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderr()).toContain("部分清除");
    expect(stderr()).toContain("2 条");
    expect(stdout()).not.toContain("已清除");
  });

  it("fails loudly instead of claiming the token is gone when the write failed", async () => {
    // The store answers a failed write with an error (a read-only home, a full
    // disk). Printing "已清除" here would be a security lie: the refresh token is
    // still on disk and the user walks away believing it is not.
    h.clear.mockRejectedValueOnce(
      new Error(
        "无法保存 MCP 授权凭据：/fake/home/.wave/mcp-oauth.json 写入失败（EACCES: permission denied）",
      ),
    );

    await mcpLogoutCommand("plane", { workdir: WORKDIR });

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderr()).toContain("清除服务器 plane 的授权凭据失败");
    expect(stderr()).toContain("EACCES");
    expect(stdout()).not.toContain("已清除");
  });
});
