import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  McpOAuthService,
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT,
} from "@/utils/mcpOAuth/service.js";
import type { WaveOAuthProvider } from "@/utils/mcpOAuth/provider.js";

// The credential file is a fake disk: these tests are about the callback ladder,
// not about where bytes land (that is store.test.ts).
const h = vi.hoisted(() => {
  const enoent = () => {
    const error = new Error("ENOENT") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    return error;
  };
  return {
    state: {
      disk: null as string | null,
      pending: new Map<string, string>(),
      /** Make the next write fail the way a read-only HOME does. */
      failWrite: false,
    },
    enoent,
  };
});

vi.mock("fs", () => ({
  promises: {
    readFile: vi.fn(async () => {
      if (h.state.disk === null) throw h.enoent();
      return h.state.disk;
    }),
    writeFile: vi.fn(async (path: string, data: string) => {
      if (h.state.failWrite) {
        const error = new Error(
          "EACCES: permission denied, open " + path,
        ) as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      h.state.pending.set(path, data);
    }),
    rename: vi.fn(async (from: string) => {
      const data = h.state.pending.get(from);
      if (data === undefined) throw new Error("missing temp file: " + from);
      h.state.pending.delete(from);
      h.state.disk = data;
    }),
    unlink: vi.fn(async () => {}),
    chmod: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
  },
}));

/**
 * The listener is a real socket in `callbackServer.test.ts`; here it is a
 * bookkeeping fake, so a unit test can see *how many* listeners the service
 * opened and that each one was closed. A port nobody closes is exactly the leak
 * a lost start-up race leaves behind.
 */
interface FakeListener {
  port: number;
  redirectUrl: string;
  running: boolean;
  closed: boolean;
  start: () => Promise<string>;
  close: () => Promise<void>;
}

const listeners = vi.hoisted(() => ({
  created: [] as FakeListener[],
  /** Make the next `start()` fail the way a taken port does. */
  failStart: false,
}));

vi.mock("@/utils/mcpOAuth/callbackServer.js", () => ({
  LoopbackCallbackServer: vi.fn(function () {
    const index = listeners.created.length;
    const server: FakeListener = {
      port: 40000 + index,
      redirectUrl: `http://127.0.0.1:${40000 + index}/callback`,
      running: false,
      closed: false,
      start: async () => {
        if (listeners.failStart) {
          throw new Error(
            `listen EADDRINUSE: address already in use 127.0.0.1:${server.port}`,
          );
        }
        server.running = true;
        return server.redirectUrl;
      },
      close: async () => {
        server.closed = true;
        server.running = false;
      },
    };
    listeners.created.push(server);
    return server;
  }),
}));

const SERVER_URL = "https://mcp.plane.so/http/mcp";
// A closed loopback port: the code exchange fails immediately (no DNS, no
// network) whenever a test reaches that step.
const ISSUER = "http://127.0.0.1:1";
const AUTH_URL =
  ISSUER +
  "/authorize?state=%s&code_challenge=abc&resource=" +
  encodeURIComponent(SERVER_URL);

const createLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

/** Put one authorization "in flight", the way the SDK does on a 401. */
async function pendingFlow(
  service: McpOAuthService,
  state: string,
): Promise<WaveOAuthProvider> {
  const provider = await service.prepare("plane", SERVER_URL);
  if (!provider) throw new Error("no provider");
  await provider.saveDiscoveryState({
    authorizationServerUrl: ISSUER,
    authorizationServerMetadata: {
      issuer: ISSUER,
      authorization_endpoint: ISSUER + "/authorize",
      token_endpoint: ISSUER + "/token",
      response_types_supported: ["code"],
    },
  } as unknown as OAuthDiscoveryState);
  await provider.redirectToAuthorization(
    new URL((AUTH_URL as string).replace("%s", state)),
  );
  return provider;
}

let service: McpOAuthService;

beforeEach(() => {
  h.state.disk = null;
  h.state.pending.clear();
  h.state.failWrite = false;
  listeners.created.length = 0;
  listeners.failStart = false;
  vi.clearAllMocks();
  service = new McpOAuthService({
    storePath: "/fake/wave/mcp-oauth.json",
    logger: createLogger(),
  });
});

afterEach(async () => {
  await service.close();
});

describe("McpOAuthService callback validation", () => {
  it("reports a pending authorization with the URL the user must open", async () => {
    await pendingFlow(service, "state-1");

    expect(service.authState("plane")).toMatchObject({
      pending: true,
      url: expect.stringContaining("state=state-1"),
    });
  });

  it("rejects a callback whose state it never issued (CSRF)", async () => {
    await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({
      code: "code-1",
      state: "state-from-another-flow",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.title).toBe("授权状态不匹配");
    // The flow stays pending: a forged callback must not kill the real one.
    expect(service.authState("plane").pending).toBe(true);
  });

  it("rejects a callback from another issuer (RFC 9207)", async () => {
    await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({
      code: "code-1",
      state: "state-1",
      iss: "https://evil.example",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.title).toBe("授权签发方不匹配");
    expect(service.authState("plane").pending).toBe(false);
    expect(service.authState("plane").error).toContain("evil.example");
  });

  it("accepts a callback that echoes the issuer it was sent to", async () => {
    const provider = await pendingFlow(service, "state-1");
    // No token endpoint is reachable here, so the exchange fails — what matters
    // is that the issuer check passed and the flow moved on to the exchange.
    const outcome = await service.handleCallback({
      code: "code-1",
      state: "state-1",
      iss: ISSUER,
    });

    expect(outcome.title).toBe("授权失败");
    await expect(provider.codeVerifier()).rejects.toThrow();
  });

  it("rejects a callback minted for another redirect URI", async () => {
    await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({
      code: "code-1",
      state: "state-1",
      redirectUri: "http://127.0.0.1:1234/callback",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.title).toBe("回调地址不匹配");
  });

  it("accepts a callback for the redirect URI it actually advertised", async () => {
    const provider = await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({
      code: "code-1",
      state: "state-1",
      redirectUri: String(provider.redirectUrl),
    });

    // Past the check: it reached the exchange, which fails without a reachable
    // token endpoint. That is the difference from the mismatch above.
    expect(outcome.title).toBe("授权失败");
  });

  it("shows the provider error instead of a JSON body", async () => {
    await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({
      state: "state-1",
      error: "access_denied",
      errorDescription: "user cancelled",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.title).toBe("授权未完成");
    expect(outcome.message).toContain("access_denied");
    expect(outcome.message).toContain("user cancelled");
  });

  it("refuses a callback with no code", async () => {
    await pendingFlow(service, "state-1");

    const outcome = await service.handleCallback({ state: "state-1" });

    expect(outcome.ok).toBe(false);
    expect(outcome.title).toBe("回调里没有授权码");
  });

  it("supersedes an older authorization for the same server", async () => {
    const provider = await service.prepare("plane", SERVER_URL);
    if (!provider) throw new Error("no provider");
    await provider.redirectToAuthorization(
      new URL((AUTH_URL as string).replace("%s", "old-state")),
    );
    await provider.redirectToAuthorization(
      new URL((AUTH_URL as string).replace("%s", "new-state")),
    );

    const oldOutcome = await service.handleCallback({
      code: "code-1",
      state: "old-state",
    });
    expect(oldOutcome.title).toBe("授权状态不匹配");

    const newOutcome = await service.handleCallback({
      code: "code-1",
      state: "new-state",
    });
    // Reaches the exchange (and fails without a reachable token endpoint).
    expect(newOutcome.title).toBe("授权失败");
  });

  it("only accepts a pasted value while a flow is pending", async () => {
    await expect(
      service.completeWithPastedValue("plane", "the-code"),
    ).resolves.toEqual({
      ok: false,
      error: "这台服务器当前没有等待完成的授权",
    });

    await pendingFlow(service, "state-1");
    await expect(
      service.completeWithPastedValue("plane", "  "),
    ).resolves.toEqual({
      ok: false,
      error: "没有收到授权码",
    });
  });
});

describe("McpOAuthService logout", () => {
  it("forgets the stored tokens", async () => {
    const provider = await service.prepare("plane", SERVER_URL);
    if (!provider) throw new Error("no provider");
    await provider.saveTokens({ access_token: "a", token_type: "Bearer" });
    expect(h.state.disk).toContain("access_token");

    await service.logout("plane");

    expect(JSON.parse(h.state.disk as string).servers).toEqual({});
  });

  it("forgets every URL the same server name was authorized against", async () => {
    // A changed `url` is a different key, so an earlier login can still sit on
    // disk under the same name. Logout is name-scoped on purpose: leaving it
    // behind would resurrect a login the user believes is gone, the moment the
    // URL moves back (spec ecosystem/mcp.md 场景 20 / 27).
    for (const url of [SERVER_URL, "https://moved.example.com/mcp"]) {
      const provider = await service.prepare("plane", url);
      if (!provider) throw new Error("no provider");
      await provider.saveTokens({ access_token: "a", token_type: "Bearer" });
    }
    expect(
      Object.keys(JSON.parse(h.state.disk as string).servers),
    ).toHaveLength(2);

    await service.logout("plane");

    expect(JSON.parse(h.state.disk as string).servers).toEqual({});
  });
});

describe("McpOAuthService callback listener", () => {
  it("opens one listener for concurrent dials and closes it with the service", async () => {
    // A dial batch runs three servers at once (MCP_CONNECT_BATCH_SIZE), and each
    // of them prepares before it knows whether it needs a login.
    const [first, second] = await Promise.all([
      service.prepare("plane", SERVER_URL),
      service.prepare("github", "https://mcp.github.example.com/mcp"),
    ]);

    expect(listeners.created).toHaveLength(1);
    // Both providers advertise the same port: a second listener would answer on
    // a port nobody hands to the browser, and nothing would ever close it.
    expect(first?.redirectUrl).toBe(listeners.created[0].redirectUrl);
    expect(second?.redirectUrl).toBe(listeners.created[0].redirectUrl);

    await service.close();

    expect(listeners.created.map((server) => server.closed)).toEqual([true]);
  });

  it("does not open a listener for a dial after close()", async () => {
    await service.close();

    await expect(service.prepare("plane", SERVER_URL)).resolves.toBeUndefined();
    expect(listeners.created).toHaveLength(0);
  });
});

describe("McpOAuthService login", () => {
  it("reports an unexpired token as already authorized without a browser", async () => {
    const provider = await service.prepare("plane", SERVER_URL);
    if (!provider) throw new Error("no provider");
    // A server that issues an access token *and no refresh token* used to be
    // sent to the browser on every login, because `auth()` can only refresh or
    // re-authorize. There is nothing to do: the token on disk still works.
    await provider.saveTokens({
      access_token: "access-1",
      token_type: "Bearer",
      expires_in: 3600,
    });
    const onAuthorizationUrl = vi.fn();

    const result = await service.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      onAuthorizationUrl,
      // Without the short-circuit this test would sit inside `auth()` and only
      // fail on the timeout; 1ms keeps that failure fast and unmistakable.
      timeoutMs: 1,
    });

    expect(result).toEqual({ ok: true, alreadyAuthorized: true });
    expect(onAuthorizationUrl).not.toHaveBeenCalled();
    expect(service.authState("plane").pending).toBe(false);
  });
});

/** Discovery already cached, so `auth()` never probes the network. */
const CACHED_DISCOVERY = {
  authorizationServerUrl: ISSUER,
  resourceMetadata: { resource: SERVER_URL },
  authorizationServerMetadata: {
    issuer: ISSUER,
    authorization_endpoint: ISSUER + "/authorize",
    token_endpoint: ISSUER + "/token",
    response_types_supported: ["code"],
  },
} as unknown as OAuthDiscoveryState;

describe("McpOAuthService login", () => {
  /** A service whose `auth()` gets all the way to a redirect without any fetch. */
  async function readyToRedirect() {
    const owned = new McpOAuthService({
      storePath: "/fake/wave/mcp-oauth.json",
      logger: createLogger(),
      flowTimeoutMs: 60_000,
    });
    const provider = await owned.prepare("plane", SERVER_URL);
    if (!provider) throw new Error("no provider");
    await provider.saveClientInformation({ client_id: "dcr-client" });
    await provider.saveDiscoveryState(CACHED_DISCOVERY);
    return { owned, provider };
  }

  it("does not reopen a browser for a token whose expiry nobody recorded", async () => {
    // `expires_in` is only RECOMMENDED (RFC 6749 `5.1), so this shape is legal and
    // common. With no refresh token, the only thing `auth()` can do about that
    // unknown is start a fresh authorization — which opened a browser and blocked
    // the command for its whole window, to replace a token that may well work.
    const { owned, provider } = await readyToRedirect();
    await provider.saveTokens({
      access_token: "access-1",
      token_type: "Bearer",
    });
    const onAuthorizationUrl = vi.fn();

    const result = await owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      onAuthorizationUrl,
      timeoutMs: 20,
    });

    expect(onAuthorizationUrl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, alreadyAuthorized: true });
    // It says what is unknown and how to force a real login, instead of quietly
    // claiming the token is known-good.
    expect(result.note).toContain("没有给出到期时间");
    expect(result.note).toContain("wave mcp logout plane");
    expect(owned.authState("plane").pending).toBe(false);
    await owned.close();
  });

  it("still runs the flow for a token with no recorded expiry that has a refresh token", async () => {
    // A refresh token is the one thing that can settle the unknown cheaply, so this
    // shape must not be short-circuited: `auth()` tries the refresh first and only
    // reaches the browser when the server will not refresh. (The token endpoint
    // here is a closed loopback port, so that is what happens — what matters is
    // that the flow ran instead of answering "already authorized".)
    const { owned, provider } = await readyToRedirect();
    await provider.saveTokens({
      access_token: "access-1",
      token_type: "Bearer",
      refresh_token: "refresh-1",
    });
    const onAuthorizationUrl = vi.fn();

    const result = await owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      onAuthorizationUrl,
      timeoutMs: 20,
    });

    expect(result.alreadyAuthorized).toBeUndefined();
    expect(result.note).toBeUndefined();
    expect(onAuthorizationUrl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("超时");
    await owned.close();
  });

  it("resolves every session waiting on the same server, not only the newest", async () => {
    // A daemon can have two sessions (or a panel and a dial) waiting on one
    // server. A single waiter slot left the earlier promise pending until its own
    // timeout, so that session reported "timed out" for a login that worked.
    const { owned } = await readyToRedirect();
    const options = {
      serverName: "plane",
      serverUrl: SERVER_URL,
      timeoutMs: 2_000,
    };

    const first = owned.login(options);
    await vi.waitFor(() => expect(owned.authState("plane").pending).toBe(true));
    const firstState = new URL(
      owned.authState("plane").url as string,
    ).searchParams.get("state");

    const second = owned.login(options);
    // The second flow supersedes the first, and by the time its URL is on offer
    // it has registered its own waiter too.
    await vi.waitFor(() =>
      expect(
        new URL(owned.authState("plane").url as string).searchParams.get(
          "state",
        ),
      ).not.toBe(firstState),
    );
    const secondState = new URL(
      owned.authState("plane").url as string,
    ).searchParams.get("state") as string;

    // The exchange cannot reach the token endpoint, so both must end on the same
    // answer — promptly, because the callback settled them, not their timers.
    await owned.handleCallback({ code: "code-1", state: secondState });
    const [a, b] = await Promise.all([first, second]);

    expect(a).toEqual(b);
    expect(a.ok).toBe(false);
    expect(String(a.error)).not.toContain("超时");
    await owned.close();
  });

  it("forces a fresh login for the token a server keeps refusing", async () => {
    // The 401 dead end this exists for: the token on disk is unexpired, so the
    // dial answers 401 forever and `login` answered 已经授权 — nothing in this
    // command could get the user past it. `--force` drops the token first, so
    // the flow really runs.
    const { owned, provider } = await readyToRedirect();
    await provider.saveTokens({
      access_token: "access-1",
      token_type: "Bearer",
      expires_in: 3600,
    });
    const onAuthorizationUrl = vi.fn();

    const result = await owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      onAuthorizationUrl,
      timeoutMs: 20,
      force: true,
    });

    expect(result.alreadyAuthorized).toBeUndefined();
    expect(onAuthorizationUrl).toHaveBeenCalledTimes(1);
    // The refused token is gone, not merely bypassed.
    await expect(provider.tokens()).resolves.toBeUndefined();
    await owned.close();
  });
});

describe("McpOAuthService pending flow lifecycle", () => {
  it("drops a pending flow once the server is connected anyway", async () => {
    // The credentials work, so an authorization this process still believes is
    // pending was completed elsewhere (`wave mcp login` in another process) or is
    // obsolete — keeping it paints a live connection as "needs authorization".
    await pendingFlow(service, "state-1");
    expect(service.authState("plane").pending).toBe(true);

    service.clearPending("plane");

    expect(service.authState("plane").pending).toBe(false);
    await expect(
      service.completeWithPastedValue("plane", "the-code"),
    ).resolves.toMatchObject({
      ok: false,
      error: "这台服务器当前没有等待完成的授权",
    });
  });

  it("ends the flow when the callback carries no code", async () => {
    // Leaving it pending kept a dead URL on offer and made the login wait out the
    // full window for a callback that was already complete.
    const failures: string[] = [];
    const owned = new McpOAuthService({
      storePath: "/fake/wave/mcp-oauth.json",
      logger: createLogger(),
      onAuthorizationFailed: (_serverName, error) => failures.push(error),
    });
    await pendingFlow(owned, "state-1");

    const outcome = await owned.handleCallback({ state: "state-1" });

    expect(outcome.title).toBe("回调里没有授权码");
    expect(failures).toHaveLength(1);
    expect(owned.authState("plane").pending).toBe(false);
    await owned.close();
  });
});

describe("McpOAuthService failure reporting", () => {
  it("tells the owner when the authorization server rejects the flow", async () => {
    const failures: Array<{ serverName: string; error: string }> = [];
    const owned = new McpOAuthService({
      storePath: "/fake/wave/mcp-oauth.json",
      logger: createLogger(),
      onAuthorizationFailed: (serverName, error) =>
        failures.push({ serverName, error }),
    });
    await pendingFlow(owned, "state-1");

    const outcome = await owned.handleCallback({
      state: "state-1",
      error: "access_denied",
      errorDescription: "user cancelled",
    });

    expect(outcome.ok).toBe(false);
    // The status has to move from "waiting for you" to "the login did not work":
    // otherwise a dead URL keeps being offered as if it were still good.
    expect(failures).toHaveLength(1);
    expect(failures[0].serverName).toBe("plane");
    expect(failures[0].error).toContain("access_denied");
    expect(owned.authState("plane")).toMatchObject({
      pending: false,
      error: expect.stringContaining("access_denied"),
    });

    await owned.close();
  });
});

// The one authorization failure that is neither the server's nor a Wave bug:
// this machine cannot open a loopback port. It must be a state of its own with
// copy the user can act on, otherwise a 401 gets reported as "the server refused
// us" and the user goes looking in the wrong place (spec ecosystem/mcp.md 场景 18).
describe("McpOAuthService without a callback port", () => {
  it("records that authorization is impossible here, in actionable copy", async () => {
    listeners.failStart = true;

    await expect(service.prepare("plane", SERVER_URL)).resolves.toBeUndefined();

    const state = service.authState("plane");
    expect(state).toMatchObject({ pending: false, unavailable: true });
    expect(state.error).toBe(MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT);
    // Names the machine and clears the server…
    expect(state.error).toContain("本机无法启动 OAuth 回调端口");
    expect(state.error).toContain("不是服务器的问题");
    // …and says what to do about it.
    expect(state.error).toContain("oauth.callbackPort");
    expect(state.error).toContain("Authorization");
    // An environment limit must not read like a defect in Wave itself.
    expect(state.error).not.toContain("内部错误");
  });

  it("clears the state once a listener does open (the normal path is unchanged)", async () => {
    listeners.failStart = true;
    await service.prepare("plane", SERVER_URL);
    expect(service.authState("plane").unavailable).toBe(true);

    listeners.failStart = false;
    await expect(service.prepare("plane", SERVER_URL)).resolves.toBeDefined();

    const state = service.authState("plane");
    expect(state).toMatchObject({ pending: false, unavailable: false });
    expect(state.error).toBeUndefined();
  });

  it("explains the same cause from login() instead of inventing a second one", async () => {
    listeners.failStart = true;

    const result = await service.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
    });

    expect(result).toEqual({
      ok: false,
      error: MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT,
    });
  });
});

describe("McpOAuthService credential persistence", () => {
  it("holds a dial to the in-memory copy, and fails the login that promised a file", async () => {
    // A read-only HOME must not kill a dial: the session keeps the credential in
    // memory instead of dying inside the authorization flow. `wave mcp login` makes
    // the opposite promise — the token is on disk — so it hears the failure.
    const dialProvider = await service.prepare("plane", SERVER_URL);
    const loginProvider = await service.prepare(
      "plane",
      SERVER_URL,
      undefined,
      { persistStrictly: true },
    );
    if (!dialProvider || !loginProvider) throw new Error("no provider");
    // The persistence policy is part of the provider identity: a login must not
    // inherit a dial's provider, nor the other way round.
    expect(loginProvider).not.toBe(dialProvider);

    h.state.failWrite = true;

    await expect(
      dialProvider.saveTokens({ access_token: "a", token_type: "Bearer" }),
    ).resolves.toBeUndefined();
    // "In memory" has to mean readable, not merely written somewhere: reads go
    // back to the file on every call, so a copy that the next read overwrites is
    // the same as no grant at all — the next request would leave without a token,
    // take a 401, and open yet another authorization.
    await expect(dialProvider.tokens()).resolves.toEqual({
      access_token: "a",
      token_type: "Bearer",
    });
    await expect(
      loginProvider.saveTokens({ access_token: "a", token_type: "Bearer" }),
    ).rejects.toThrow(/无法保存 MCP 授权凭据/);
  });
});

describe("McpOAuthService login timeout", () => {
  it("ends the flow it gave up on, so a late callback cannot complete it", async () => {
    const failures: string[] = [];
    const owned = new McpOAuthService({
      storePath: "/fake/wave/mcp-oauth.json",
      logger: createLogger(),
      flowTimeoutMs: 60_000,
      onAuthorizationFailed: (_serverName, error) => failures.push(error),
    });
    // Pre-warmed so `auth()` reaches the redirect without any fetch — and created
    // with the same persistence policy `login()` asks for, so it is the instance
    // the flow is registered on.
    const provider = await owned.prepare("plane", SERVER_URL, undefined, {
      persistStrictly: true,
    });
    if (!provider) throw new Error("no provider");
    await provider.saveClientInformation({ client_id: "dcr-client" });
    await provider.saveDiscoveryState(CACHED_DISCOVERY);

    const login = owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      timeoutMs: 200,
    });
    await vi.waitFor(() => expect(owned.authState("plane").pending).toBe(true));
    const state = new URL(
      owned.authState("plane").url as string,
    ).searchParams.get("state");

    const result = await login;

    expect(result.ok).toBe(false);
    expect(result.error).toContain("超时");
    // The dead URL goes with it: an authorization nobody is waiting for must stop
    // being offered, and a callback that arrives afterwards must not "complete" a
    // login the user already abandoned.
    expect(owned.authState("plane").pending).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("超时");
    await expect(
      owned.handleCallback({ code: "code-1", state: state as string }),
    ).resolves.toMatchObject({ title: "授权状态不匹配" });
    await owned.close();
  });

  it("leaves a newer flow alone when an older login's deadline passes", async () => {
    // Two logins on one server (a panel click and a CLI, or two of either). The
    // short one gives up first — it may only end the flow *it* started. By then
    // the newer login owns a newer flow, and ending that one would revoke a URL
    // somebody still has open in a browser tab.
    const failures: string[] = [];
    const owned = new McpOAuthService({
      storePath: "/fake/wave/mcp-oauth.json",
      logger: createLogger(),
      flowTimeoutMs: 60_000,
      onAuthorizationFailed: (_serverName, error) => failures.push(error),
    });
    const provider = await owned.prepare("plane", SERVER_URL, undefined, {
      persistStrictly: true,
    });
    if (!provider) throw new Error("no provider");
    await provider.saveClientInformation({ client_id: "dcr-client" });
    await provider.saveDiscoveryState(CACHED_DISCOVERY);

    // Each flow's URL, captured as it is issued (no polling: the deadline below
    // is the implementation's, and the polling interval would eat into it).
    const arrivals: Array<(url: string) => void> = [];
    const nextUrl = (): Promise<string> =>
      new Promise((resolve) => arrivals.push(resolve));
    const onAuthorizationUrl = (url: string): void => {
      arrivals.shift()?.(url);
    };
    const stateOf = (url: string): string | null =>
      new URL(url).searchParams.get("state");

    const firstUrl = nextUrl();
    const first = owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      timeoutMs: 300,
      onAuthorizationUrl,
    });
    const firstState = stateOf(await firstUrl);

    const secondUrl = nextUrl();
    const second = owned.login({
      serverName: "plane",
      serverUrl: SERVER_URL,
      timeoutMs: 10_000,
      onAuthorizationUrl,
    });
    const secondState = stateOf(await secondUrl);
    expect(secondState).not.toBe(firstState);

    const abandoned = await first;
    expect(abandoned.error).toContain("超时");
    // The newer flow survives: still pending, still the same URL, and nobody was
    // told it failed.
    expect(failures).toEqual([]);
    expect(owned.authState("plane").pending).toBe(true);
    expect(stateOf(owned.authState("plane").url as string)).toBe(secondState);

    // And it finishes the ordinary way — here the token endpoint is a closed
    // loopback port, so the exchange is what ends it, not a timer.
    const outcome = await owned.handleCallback({
      code: "code-1",
      state: secondState as string,
    });
    expect(outcome.title).toBe("授权失败");
    await expect(second).resolves.toMatchObject({ ok: false });
    await owned.close();
  });
});

describe("McpOAuthService clear", () => {
  const REVOKE = "https://auth.example.com/revoke";

  /** Discovery as the SDK caches it, with the RFC 7009 endpoint when asked. */
  const discovery = (revocationEndpoint?: string) =>
    ({
      authorizationServerUrl: ISSUER,
      resourceMetadata: { resource: SERVER_URL },
      authorizationServerMetadata: {
        issuer: ISSUER,
        authorization_endpoint: ISSUER + "/authorize",
        token_endpoint: ISSUER + "/token",
        response_types_supported: ["code"],
        ...(revocationEndpoint === undefined
          ? {}
          : { revocation_endpoint: revocationEndpoint }),
      },
    }) as unknown as OAuthDiscoveryState;

  /** One server holding a grant, discovered against the given endpoint. */
  async function authorized(revocationEndpoint?: string) {
    const provider = await service.prepare("plane", SERVER_URL);
    if (!provider) throw new Error("no provider");
    await provider.saveClientInformation({ client_id: "dcr-client" });
    await provider.saveDiscoveryState(discovery(revocationEndpoint));
    await provider.saveTokens({
      access_token: "at",
      refresh_token: "rt",
      token_type: "Bearer",
    });
    return provider;
  }

  const okFetch = () =>
    vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          text: async () => "",
        }) as unknown as Response,
    );

  /**
   * The service revokes through the global fetch: there is deliberately no
   * injection point in production code, so a test stubs the global and puts the
   * real one back.
   */
  const withFetch = async <T>(
    fetchImpl: unknown,
    run: () => Promise<T>,
  ): Promise<T> => {
    vi.stubGlobal("fetch", fetchImpl);
    try {
      return await run();
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("revokes on the authorization server before deleting the tokens", async () => {
    // Revocation needs the tokens the deletion is about to remove, so the order
    // is the whole point.
    const provider = await authorized(REVOKE);
    const fetchImpl = okFetch();

    const result = await withFetch(fetchImpl, () =>
      service.clear("plane", SERVER_URL),
    );

    expect(result).toEqual({ ok: true, revoked: true, kept: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(String(url)).toBe(REVOKE);
    const posted = new URLSearchParams(String(init.body));
    expect(posted.get("token")).toBe("rt");
    expect(posted.get("client_id")).toBe("dcr-client");
    // And the local copy is gone afterwards.
    await expect(provider.tokens()).resolves.toBeUndefined();
    expect(h.state.disk).not.toContain("access_token");
  });

  it("clears locally without claiming anything when the server publishes no endpoint", async () => {
    await authorized();
    const fetchImpl = vi.fn();

    const result = await withFetch(fetchImpl, () =>
      service.clear("plane", SERVER_URL),
    );

    expect(result).toMatchObject({ ok: true, revoked: false, kept: 0 });
    expect(result.note).toContain("没有公布撤销端点");
    // The word for it may only appear once the server confirmed it.
    expect(result.note).not.toContain("已撤销");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(h.state.disk).not.toContain("access_token");
  });

  it("reports a refused revocation as refused, and still clears locally", async () => {
    // A 400 is what a server that does not implement RFC 7009 answers: the token
    // may still be live, so the sentence has to say so.
    await authorized(REVOKE);
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: false,
          status: 400,
          text: async () => "unsupported",
        }) as unknown as Response,
    );

    const result = await withFetch(fetchImpl, () =>
      service.clear("plane", SERVER_URL),
    );

    expect(result).toMatchObject({ ok: true, revoked: false });
    expect(result.note).toContain("撤销请求未被授权服务器确认");
    expect(result.note).toContain("HTTP 400");
    expect(result.note).not.toContain("已撤销");
    expect(h.state.disk).not.toContain("access_token");
  });

  it("claims nothing when there was no token to revoke", async () => {
    // Nothing was ever granted here, so "cleared on the server too" would be a
    // sentence about a server we never asked.
    await service.prepare("plane", SERVER_URL);
    const fetchImpl = vi.fn();

    const result = await withFetch(fetchImpl, () =>
      service.clear("plane", SERVER_URL),
    );

    expect(result).toMatchObject({ ok: true, revoked: false, kept: 0 });
    expect(result.note).toContain("本机没有可撤销的令牌");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cannot revoke when the config no longer names the endpoint", async () => {
    await authorized(REVOKE);
    const fetchImpl = vi.fn();

    const result = await withFetch(fetchImpl, () => service.clear("plane"));

    expect(result).toMatchObject({ ok: true, revoked: false });
    expect(result.note).toContain("授权服务器信息已无法读取");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
