/**
 * The three OAuth actions a panel can trigger on one server (spec
 * ecosystem/mcp.md 场景 26): finish a login with a pasted value, re-authorize
 * when the stored token is being refused, and clear the grant.
 *
 * The transport and the OAuth service are both mocked: what is under test here
 * is the manager's orchestration — that the token is dropped *before* dialing
 * again, that a removed server leaves no credential behind, and that the result
 * of a clear is passed through instead of being dressed up.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolve } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { promises as fs } from "fs";

const { mockService, mockLogger } = vi.hoisted(() => ({
  // Every method the manager calls; each case decides what they answer.
  mockService: {
    prepare: vi.fn(),
    authState: vi.fn(),
    close: vi.fn(),
    logout: vi.fn(),
    clearPending: vi.fn(),
    completeWithPastedValue: vi.fn(),
    forgetTokens: vi.fn(),
    clear: vi.fn(),
  },
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../src/utils/mcpOAuth/index.js", () => ({
  McpOAuthService: vi.fn(function () {
    return mockService;
  }),
  mcpOAuthStorePath: () => "/fake/mcp-oauth.json",
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT: "本机无法启动 OAuth 回调端口",
  MCP_OAUTH_AUTH_REQUIRED_TEXT: "需要授权：打开授权页面完成登录后会自动连接",
}));

vi.mock("../../src/utils/globalLogger.js", () => ({ logger: mockLogger }));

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

/** What a real dial sees on a 401 (see `classifyMcpFailure`). */
const unauthorized = () => {
  const error = new Error(
    "Streamable HTTP error: Error POSTing to endpoint: unauthorized",
  ) as Error & { code: number };
  error.code = 401;
  return error;
};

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

describe("MCP OAuth actions on one server", () => {
  let manager: InstanceType<typeof McpManager>;

  async function ready(
    server: Record<string, unknown> = {
      type: "http",
      url: SERVER_URL,
    },
  ) {
    manager = new McpManager(createContainer());
    await manager.initialize(WORKDIR);
    vi.mocked(fs.readFile).mockResolvedValue(
      JSON.stringify({ mcpServers: { plane: server } }),
    );
    await manager.loadConfig();
  }

  /** Get the panel into "waiting for a browser", the state a paste belongs to. */
  async function needsAuthorization() {
    mockService.authState.mockReturnValue({
      pending: true,
      url: AUTHORIZATION_URL,
    });
    wireSdk(vi.fn().mockRejectedValue(unauthorized()));
    await manager.connectPendingServers();
    expect(manager.getServer("plane")?.auth?.state).toBe("required");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.readFile).mockResolvedValue('{"mcpServers":{}}');
    mockService.prepare.mockResolvedValue({});
    mockService.authState.mockReturnValue({ pending: false });
    mockService.close.mockResolvedValue(undefined);
    mockService.forgetTokens.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await manager?.cleanup();
  });

  it("finishes a login with the pasted value and leaves the waiting state", async () => {
    // The paste path is the only way a login survives a browser that cannot
    // reach this process loopback port, so it has to end the flow here too.
    await ready();
    await needsAuthorization();
    mockService.completeWithPastedValue.mockResolvedValue({ ok: true });

    await expect(
      manager.completeAuthorization("plane", "code-1"),
    ).resolves.toEqual({ ok: true });

    expect(mockService.completeWithPastedValue).toHaveBeenCalledWith(
      "plane",
      "code-1",
    );
    // Not left waiting for a browser that already answered.
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });

  it("passes a refused pasted value back with its reason", async () => {
    await ready();
    mockService.completeWithPastedValue.mockResolvedValue({
      ok: false,
      error: "state 不匹配，请重新复制浏览器地址栏里的完整地址",
    });

    await expect(
      manager.completeAuthorization("plane", "code-1"),
    ).resolves.toEqual({
      ok: false,
      error: "state 不匹配，请重新复制浏览器地址栏里的完整地址",
    });
  });

  it("refuses a paste for a server it has never heard of", async () => {
    await ready();

    const result = await manager.completeAuthorization("nope", "code-1");

    expect(result.ok).toBe(false);
    expect(result.error).toContain("找不到 MCP 服务器");
    expect(mockService.completeWithPastedValue).not.toHaveBeenCalled();
  });

  it("drops the refused token before re-authorizing, then dials", async () => {
    // Redialing alone is the dead end this exists for: with a token still on
    // disk the SDK refreshes it and answers "authorized" without a browser, so
    // the server answers 401 again and nothing has changed.
    await ready();
    await needsAuthorization();

    await expect(manager.reauthorizeServer("plane")).resolves.toBe(true);

    expect(mockService.forgetTokens).toHaveBeenCalledWith("plane", SERVER_URL);
    expect(mockService.clearPending).toHaveBeenCalledWith("plane");
    // Order, not just presence: the dial has to see an empty token slot.
    expect(mockService.forgetTokens.mock.invocationCallOrder[0]).toBeLessThan(
      mockService.prepare.mock.invocationCallOrder[
        mockService.prepare.mock.invocationCallOrder.length - 1
      ],
    );
    // A fresh URL is waiting for the user, which is this operation succeeding.
    expect(manager.getServer("plane")?.auth).toMatchObject({
      state: "required",
    });
  });

  it("still dials when the stored token cannot be dropped", async () => {
    // A read-only HOME must not turn "try to log in again" into a different
    // failure: the dial runs, and the panel reports whatever the dial found.
    await ready();
    mockService.forgetTokens.mockRejectedValue(new Error("EACCES"));
    await needsAuthorization();

    await expect(manager.reauthorizeServer("plane")).resolves.toBe(true);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("could not drop the stored token"),
      expect.anything(),
    );
  });

  it("clears the grant and reports exactly what the service achieved", async () => {
    await ready();
    const note =
      "已清除本机凭据；授权服务器没有公布撤销端点，服务端授权可能仍然有效";
    mockService.clear.mockResolvedValue({
      ok: true,
      revoked: false,
      kept: 0,
      note,
    });

    const result = await manager.clearAuthorization("plane");

    expect(mockService.clear).toHaveBeenCalledWith(
      "plane",
      SERVER_URL,
      undefined,
    );
    // Not upgraded to "revoked": the caller prints this verbatim.
    expect(result).toEqual({ ok: true, revoked: false, kept: 0, note });
  });

  it("disconnects a live connection whose credential was just cleared", async () => {
    // Keeping it would show 已连接 next to 已清除授权, and the tools would keep
    // working on the credential the user just removed.
    await ready();
    const client = wireSdk(vi.fn().mockResolvedValue(undefined));
    client.listTools.mockResolvedValue({ tools: [{ name: "echo" }] });
    await manager.connectServer("plane");
    expect(manager.getServer("plane")?.status).toBe("connected");
    mockService.clear.mockResolvedValue({ ok: true, revoked: true, kept: 0 });

    await manager.clearAuthorization("plane");

    expect(manager.getServer("plane")?.status).not.toBe("connected");
    expect(manager.getServer("plane")?.auth).toBeUndefined();
  });

  it("forgets the credentials of a server it removes from the config", async () => {
    // The row that would have offered 清除授权 is the one being deleted, so a
    // grant left behind can never be cleared from the UI again.
    await ready();
    mockService.clear.mockResolvedValue({ ok: true, revoked: true, kept: 0 });

    await expect(
      manager.removeServerFromConfig("project", "plane"),
    ).resolves.toBe(true);

    expect(mockService.clear).toHaveBeenCalledWith(
      "plane",
      SERVER_URL,
      undefined,
    );
    expect(manager.getServer("plane")).toBeUndefined();
  });

  it("removes the server even when its credentials cannot be cleared", async () => {
    // The config is already written: failing here would tell the user "could
    // not delete" about a server that is in fact deleted.
    await ready();
    mockService.clear.mockRejectedValue(new Error("EACCES"));

    await expect(
      manager.removeServerFromConfig("project", "plane"),
    ).resolves.toBe(true);

    expect(manager.getServer("plane")).toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalled();
  });
});
