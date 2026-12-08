/**
 * How a dial that needs a login is reported (spec ecosystem/mcp.md 场景 26).
 *
 * The transport is mocked, so the OAuth service is mocked too: what is under
 * test here is the manager's *decision* — "needs authorization" vs "credentials
 * refused" — and that the new bucket stays inside the closed telemetry set.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolve } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { promises as fs } from "fs";

const {
  mockReportMcpConnectionFailure,
  mockService,
  serviceOptions,
  unavailableText,
  authRequiredText,
} = vi.hoisted(() => ({
  mockReportMcpConnectionFailure: vi.fn(),
  // Every method the manager calls; each case decides what they answer.
  mockService: {
    prepare: vi.fn(),
    authState: vi.fn(),
    close: vi.fn(),
    logout: vi.fn(),
    clearPending: vi.fn(),
  },
  // The constructor options, so a case can fire the service's callbacks.
  serviceOptions: {
    current: undefined as
      | undefined
      | {
          onAuthorized?: (name: string) => void;
          onAuthorizationFailed?: (name: string, error: string) => void;
        },
  },
  // Stands in for MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT: this suite is about the
  // manager passing the reason through, not the wording itself (that lives in
  // service.test.ts).
  unavailableText:
    "本机无法启动 OAuth 回调端口（端口被占用，或被安全策略禁止监听）——不是服务器的问题。可以用 oauth.callbackPort 指定可监听的端口，或改用静态 Authorization 头 / 预签发令牌。",
  // Stands in for MCP_OAUTH_AUTH_REQUIRED_TEXT: same role, one shared string so
  // the status line, the badge and the tool error cannot drift apart.
  authRequiredText: "需要授权：打开授权页面完成登录后会自动连接",
}));

vi.mock("../../src/utils/mcpOAuth/index.js", () => ({
  McpOAuthService: vi.fn(function (options: unknown) {
    serviceOptions.current = options as {
      onAuthorized?: (name: string) => void;
      onAuthorizationFailed?: (name: string, error: string) => void;
    };
    return mockService;
  }),
  mcpOAuthStorePath: () => "/fake/mcp-oauth.json",
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT: unavailableText,
  // Only the fact that both paths name the same state matters here; the wording
  // itself lives in service.test.ts.
  MCP_OAUTH_AUTH_REQUIRED_TEXT: authRequiredText,
}));

vi.mock("../../src/telemetry/failureEvents.js", () => ({
  reportMcpConnectionFailure: mockReportMcpConnectionFailure,
}));

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js");
vi.mock("@modelcontextprotocol/sdk/client/stdio.js");
vi.mock("@modelcontextprotocol/sdk/client/sse.js");
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js");
vi.mock("fs");

const { McpManager } = await import("../../src/managers/mcpManager.js");
const { Container } = await import("../../src/utils/container.js");

const WORKDIR = resolve("/test/workdir");
const SERVER_URL = "https://mcp.plane.so/http/mcp";
const AUTHORIZATION_URL = "https://as.plane.so/authorize?state=abc123";

function wireSdk(connect: ReturnType<typeof vi.fn>) {
  const client = {
    connect,
    listTools: vi.fn().mockResolvedValue({ tools: [] }),
    callTool: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    getInstructions: vi.fn().mockReturnValue(undefined),
  };
  const transport = {
    close: vi.fn().mockResolvedValue(undefined),
    onerror: null,
    onclose: null,
    stderr: null,
  };
  vi.mocked(Client).mockImplementation(function () {
    return client as never;
  });
  for (const Ctor of [
    StdioClientTransport,
    SSEClientTransport,
    StreamableHTTPClientTransport,
  ]) {
    vi.mocked(Ctor).mockImplementation(function () {
      return transport as never;
    });
  }
  return client;
}

function createContainer(): InstanceType<typeof Container> {
  const container = new Container();
  container.register("SessionWorkdir", WORKDIR);
  container.register("MessageManager", { getSessionId: () => "session-1" });
  return container;
}

describe("MCP server that needs authorization", () => {
  let manager: InstanceType<typeof McpManager>;

  /**
   * What a real dial sees on a 401: `StreamableHTTPClientTransport` raises
   * `new StreamableHTTPError(401, …)`, i.e. a message plus `code = 401` — which
   * is exactly what `classifyMcpFailure` keys on.
   */
  const unauthorized = () => {
    const error = new Error(
      "Streamable HTTP error: Error POSTing to endpoint: unauthorized",
    ) as Error & { code: number };
    error.code = 401;
    return error;
  };

  /** Register one remote server and load it, with the given shape. */
  async function ready(server: Record<string, unknown>) {
    manager = new McpManager(createContainer());
    await manager.initialize(WORKDIR);
    vi.mocked(fs.readFile).mockResolvedValue(
      JSON.stringify({ mcpServers: { plane: server } }),
    );
    await manager.loadConfig();
    mockReportMcpConnectionFailure.mockClear();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockReportMcpConnectionFailure.mockResolvedValue(undefined);
    vi.mocked(fs.readFile).mockResolvedValue('{"mcpServers":{}}');
    mockService.prepare.mockResolvedValue({});
    mockService.authState.mockReturnValue({ pending: false });
    mockService.close.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await manager?.cleanup();
  });

  it("offers the authorization URL and reports that bucket, not a plain auth failure", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));

    // Through the scheduler, not `connectServer` directly: reporting lives on
    // that path.
    await manager.connectPendingServers();

    const server = manager.getServer("plane");
    expect(server?.status).toBe("error");
    expect(server?.auth).toEqual({ state: "required", url: AUTHORIZATION_URL });
    expect(server?.error).toContain("需要授权");

    const report = mockReportMcpConnectionFailure.mock.calls[0][0];
    expect(report).toMatchObject({
      serverName: "plane",
      reason: "auth_required",
    });
    // The URL carries a one-time state value: telemetry gets the reason, never
    // the URL.
    expect(report.message).not.toContain(AUTHORIZATION_URL);
    expect(report.message).not.toContain("state=abc123");
  });

  it("stays a plain auth failure when the credentials themselves were refused", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: false,
      unavailable: false,
      error: "refresh token 已被吊销",
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));

    await manager.connectPendingServers();

    const server = manager.getServer("plane");
    expect(server?.auth).toEqual({
      state: "failed",
      error: "refresh token 已被吊销",
    });
    expect(server?.error).not.toContain("需要授权");
    expect(mockReportMcpConnectionFailure.mock.calls[0][0].reason).toBe("auth");
  });

  // The third bucket (spec ecosystem/mcp.md 场景 18): the server wants a login and
  // this machine cannot run one. It must not be reported as the server refusing
  // credentials, and it must not offer a URL that cannot exist.
  it("reports the machine, not the server, when the callback port never opened", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: false,
      unavailable: true,
      error: unavailableText,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));

    await manager.connectPendingServers();

    const server = manager.getServer("plane");
    expect(server?.status).toBe("error");
    expect(server?.auth).toEqual({
      state: "unavailable",
      error: unavailableText,
    });
    expect(server?.error).toBe(unavailableText);
    expect(server?.error).not.toContain("内部错误");
    expect(server?.error).not.toContain("服务器拒绝了凭据");
    expect(mockReportMcpConnectionFailure.mock.calls[0][0]).toMatchObject({
      serverName: "plane",
      reason: "auth_unavailable",
    });
  });

  it("falls back to the shared copy when the service only flags the state", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: false,
      unavailable: true,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));

    await manager.connectPendingServers();

    expect(manager.getServer("plane")?.error).toBe(unavailableText);
    expect(manager.getServer("plane")?.auth).toEqual({
      state: "unavailable",
      error: unavailableText,
    });
  });

  // The other entry point: the server was connected (a static header carried it),
  // then a mid-session 401 arrives and there is no login to fall back on.
  it("explains a mid-session 401 that cannot end in a login", async () => {
    await ready({ type: "http", url: SERVER_URL });
    const client = wireSdk(vi.fn().mockResolvedValue(undefined));
    client.listTools.mockResolvedValue({ tools: [{ name: "echo" }] });
    await manager.connectServer("plane");
    expect(manager.getServer("plane")?.status).toBe("connected");

    mockService.authState.mockReturnValue({
      pending: false,
      unavailable: true,
      error: unavailableText,
    });
    client.callTool.mockRejectedValue(unauthorized());

    await expect(
      manager.executeMcpTool("mcp__plane__echo", {}),
    ).rejects.toThrow(/这台机器无法启动 OAuth 回调端口/);

    // Never left looking connected: the panel has to show the same state the
    // first-dial path shows.
    const server = manager.getServer("plane");
    expect(server?.status).toBe("error");
    expect(server?.auth).toEqual({
      state: "unavailable",
      error: unavailableText,
    });
  });

  it("leaves a mid-session 401 alone when the port is fine (plain auth failure)", async () => {
    await ready({ type: "http", url: SERVER_URL });
    const client = wireSdk(vi.fn().mockResolvedValue(undefined));
    client.listTools.mockResolvedValue({ tools: [{ name: "echo" }] });
    await manager.connectServer("plane");

    mockService.authState.mockReturnValue({
      pending: false,
      unavailable: false,
    });
    client.callTool.mockRejectedValue(unauthorized());

    await expect(
      manager.executeMcpTool("mcp__plane__echo", {}),
    ).rejects.toThrow(/unauthorized/);
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });

  it("keeps a non-auth failure out of the auth buckets entirely", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND")));

    await manager.connectPendingServers();

    // A pending authorization from an earlier attempt must not turn a DNS
    // failure into "log in": the reason decides.
    expect(manager.getServer("plane")?.auth).toBeUndefined();
    expect(mockReportMcpConnectionFailure.mock.calls[0][0].reason).not.toBe(
      "auth_required",
    );
  });

  it("never asks for authorization on a stdio server", async () => {
    await ready({ command: "npx", args: ["weather-mcp"] });
    wireSdk(vi.fn().mockResolvedValue(undefined));

    await manager.connectServer("plane");

    // The stdio credential model is the config's `env`; nothing else may touch
    // it (spec ecosystem/mcp.md 边界情况).
    expect(mockService.prepare).not.toHaveBeenCalled();
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });

  it("dials again by itself once the authorization completes", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));
    await manager.connectServer("plane");
    expect(manager.getServer("plane")?.status).toBe("error");

    // The dial that follows the callback never answers, so the intermediate
    // state stays observable.
    wireSdk(vi.fn().mockReturnValue(new Promise(() => {})));
    const dialsBefore = vi.mocked(StreamableHTTPClientTransport).mock.calls
      .length;
    serviceOptions.current?.onAuthorized?.("plane");

    // A second dial really started. `connectServer` awaits the provider first,
    // so the transport appears a microtask later than the status change.
    await vi.waitFor(() =>
      expect(vi.mocked(StreamableHTTPClientTransport).mock.calls.length).toBe(
        dialsBefore + 1,
      ),
    );
    // The stale "needs authorization" badge went with it (the manager marks
    // "reconnecting" first and `connectServer` immediately resolves that to
    // "connecting").
    expect(manager.getServer("plane")?.status).toBe("connecting");
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });

  it("marks a failed authorization instead of leaving a dead URL on offer", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));
    await manager.connectServer("plane");

    // The user rejected it, or the code could not be exchanged: the badge has to
    // say "this login did not work" rather than keep offering the dead link.
    serviceOptions.current?.onAuthorizationFailed?.("plane", "access_denied");

    expect(manager.getServer("plane")?.status).toBe("error");
    expect(manager.getServer("plane")?.auth).toMatchObject({
      state: "failed",
      error: "access_denied",
    });
  });

  it("does not re-dial a server the user disconnected on purpose", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));
    await manager.connectServer("plane");
    await manager.disconnectServer("plane");

    wireSdk(vi.fn().mockReturnValue(new Promise(() => {})));
    serviceOptions.current?.onAuthorized?.("plane");

    expect(manager.getServer("plane")?.status).not.toBe("reconnecting");
  });

  // The browser round-trip can finish before the dial that started it has
  // answered (a slow server, a fast user). Scheduling a second dial there opens a
  // second transport for a connection that is already being made.
  it("does not dial again while the dial it authorized is still in flight", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    let finishDial: () => void = () => {};
    wireSdk(
      vi.fn().mockReturnValue(
        new Promise<void>((resolve) => {
          finishDial = () => resolve();
        }),
      ),
    );
    const transports = () =>
      vi.mocked(StreamableHTTPClientTransport).mock.calls.length;
    const dialsBefore = transports();

    void manager.connectPendingServers();
    await vi.waitFor(() => expect(transports()).toBe(dialsBefore + 1));

    // The callback arrives while that dial is still open.
    serviceOptions.current?.onAuthorized?.("plane");
    expect(transports()).toBe(dialsBefore + 1);

    // And when it does answer, the extra request does not turn into a dial
    // either: the server is connected by then.
    finishDial();
    await vi.waitFor(() =>
      expect(manager.getServer("plane")?.status).toBe("connected"),
    );
    expect(transports()).toBe(dialsBefore + 1);
  });

  // The other half of that case: the dial in flight does *not* connect. The
  // attempt it owed has to be made then, or a login that ended well leaves a
  // server nobody is dialing — stuck on the badge, with no URL left to click.
  it("dials again after the in-flight dial fails with the credential it just stored", async () => {
    await ready({ type: "http", url: SERVER_URL });
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    let failDial: (error: Error) => void = () => {};
    wireSdk(
      vi.fn().mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          failDial = reject;
        }),
      ),
    );
    const transports = () =>
      vi.mocked(StreamableHTTPClientTransport).mock.calls.length;
    const dialsBefore = transports();

    void manager.connectPendingServers();
    await vi.waitFor(() => expect(transports()).toBe(dialsBefore + 1));

    // The browser round-trip finishes first; the dial it authorized is open.
    serviceOptions.current?.onAuthorized?.("plane");
    expect(transports()).toBe(dialsBefore + 1);

    // That dial answers 401: whatever it carried is not what the server wants,
    // and the credential the flow just stored has not been tried yet.
    wireSdk(vi.fn().mockReturnValue(new Promise(() => {})));
    failDial(unauthorized());

    await vi.waitFor(() => expect(transports()).toBe(dialsBefore + 2));
    expect(manager.getServer("plane")?.status).toBe("connecting");
  });

  // The mid-session path shares the dial's three buckets, but it has one extra
  // job: the transport that answered 401 is still in `connections`, and a
  // `connectServer` on top of it answers "already connected" without dialing.
  it("re-dials with a fresh transport once a mid-session 401 is authorized", async () => {
    await ready({ type: "http", url: SERVER_URL });
    const client = wireSdk(vi.fn().mockResolvedValue(undefined));
    client.listTools.mockResolvedValue({ tools: [{ name: "echo" }] });
    await manager.connectServer("plane");
    expect(manager.getServer("plane")?.status).toBe("connected");

    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    client.callTool.mockRejectedValue(unauthorized());
    await expect(
      manager.executeMcpTool("mcp__plane__echo", {}),
    ).rejects.toThrow(/需要授权/);

    // The browser flow finishes. Without dropping the stale connection the server
    // stays "reconnecting" forever: its tools keep being announced, and every
    // call answers "not found on any connected MCP server".
    wireSdk(vi.fn().mockReturnValue(new Promise(() => {})));
    const dialsBefore = vi.mocked(StreamableHTTPClientTransport).mock.calls
      .length;
    serviceOptions.current?.onAuthorized?.("plane");

    await vi.waitFor(() =>
      expect(vi.mocked(StreamableHTTPClientTransport).mock.calls.length).toBe(
        dialsBefore + 1,
      ),
    );
    expect(manager.getServer("plane")?.status).toBe("connecting");
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });
});
