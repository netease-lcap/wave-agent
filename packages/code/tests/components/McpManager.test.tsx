import React from "react";
import { render } from "../helpers/inkHarness.js";
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from "vitest";
import {
  McpManager,
  McpManagerProps,
} from "../../src/components/McpManager.js";
import { McpServerStatus, type McpOAuthClearResult } from "wave-agent-sdk";

// The panel really opens the browser and really writes the OSC 52 sequence when
// a flow produces a URL; a unit test must do neither (xdg-open would spawn, and
// the clipboard sequence would land in the test runner's stdout).
const h = vi.hoisted(() => ({
  openBrowser: vi.fn(),
  setClipboardText: vi.fn(async () => true),
}));
vi.mock("../../src/commands/mcp.js", () => ({ openBrowser: h.openBrowser }));
vi.mock("../../src/utils/clipboard.js", () => ({
  setClipboardText: h.setClipboardText,
}));

// Mock server data
const mockServers: McpServerStatus[] = [
  {
    name: "chrome-devtools",
    config: {
      command: "npx",
      args: ["chrome-devtools-mcp@latest"],
    },
    status: "disconnected",
    lastConnected: undefined,
    error: undefined,
    toolCount: 0,
  },
  {
    name: "filesystem",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
    },
    status: "connected",
    lastConnected: Date.now() - 60000, // 1 minute ago
    error: undefined,
    toolCount: 5,
  },
  {
    name: "brave-search",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      env: {
        BRAVE_API_KEY: "test-key",
      },
    },
    status: "error",
    lastConnected: undefined,
    error: "Connection failed",
    toolCount: 0,
  },
];

describe("McpManager", () => {
  let mockOnCancel: Mock<() => void>;
  let mockOnConnectServer: Mock<(serverName: string) => Promise<boolean>>;
  let mockOnDisconnectServer: Mock<(serverName: string) => Promise<boolean>>;
  let mockOnAuthorizeServer: Mock<(serverName: string) => Promise<boolean>>;
  let mockOnCompleteAuthorization: Mock<
    (serverName: string, value: string) => Promise<boolean>
  >;
  let mockOnClearAuthorization: Mock<
    (serverName: string) => Promise<McpOAuthClearResult>
  >;
  let defaultProps: McpManagerProps;

  beforeEach(() => {
    mockOnCancel = vi.fn<() => void>();
    mockOnConnectServer = vi
      .fn<(serverName: string) => Promise<boolean>>()
      .mockResolvedValue(true);
    mockOnDisconnectServer = vi
      .fn<(serverName: string) => Promise<boolean>>()
      .mockResolvedValue(true);

    mockOnAuthorizeServer = vi
      .fn<(serverName: string) => Promise<boolean>>()
      .mockResolvedValue(true);
    mockOnCompleteAuthorization = vi
      .fn<(serverName: string, value: string) => Promise<boolean>>()
      .mockResolvedValue(true);
    mockOnClearAuthorization = vi
      .fn<(serverName: string) => Promise<McpOAuthClearResult>>()
      .mockResolvedValue({ ok: true, revoked: false, kept: 0 });

    defaultProps = {
      onCancel: mockOnCancel,
      servers: mockServers,
      onConnectServer: mockOnConnectServer,
      onDisconnectServer: mockOnDisconnectServer,
      onAuthorizeServer: mockOnAuthorizeServer,
      onCompleteAuthorization: mockOnCompleteAuthorization,
      onClearAuthorization: mockOnClearAuthorization,
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("initial loading", () => {
    it("should show initial state without loading", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      expect(output).toContain("Manage MCP servers");
      expect(output).toContain("Select a server to view details");
    });

    it("should not call ensureConfigLoaded on mount (handled by agent)", () => {
      render(<McpManager {...defaultProps} />);

      // These methods should not be called directly by the component anymore
      // as they are handled by the agent
      expect(mockOnConnectServer).not.toHaveBeenCalled();
      expect(mockOnDisconnectServer).not.toHaveBeenCalled();
    });
  });

  describe("no servers configured", () => {
    it("should show no servers message when empty", () => {
      const emptyProps = { ...defaultProps, servers: [] };
      const { lastFrame } = render(<McpManager {...emptyProps} />);
      const output = lastFrame();

      expect(output).toContain("No MCP servers configured");
      expect(output).toContain(
        "Create a .mcp.json file in your project root to add servers",
      );
    });
  });

  describe("server list view", () => {
    it("should display server list with correct information", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // Check header
      expect(output).toContain("Manage MCP servers");
      expect(output).toContain("Select a server to view details");

      // Check server names are present
      expect(output).toContain("chrome-devtools");
      expect(output).toContain("filesystem");
      expect(output).toContain("brave-search");
    });

    it("should show correct commands for selected server", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // Only the first (selected) server's command should be visible in detail
      expect(output).toContain("npx chrome-devtools-mcp@latest");
      // Other servers' commands are not shown in detail in list view
    });

    it("should show navigation instructions", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      expect(output).toContain("↑/↓ to select");
      expect(output).toContain("Enter to view");
      expect(output).toContain("c to connect"); // shown for disconnected server
      expect(output).toContain("Esc to close");
    });

    it("should show disconnect option when connected server is selected", () => {
      // Make filesystem server the first one so it's selected by default
      const reorderedServers = [mockServers[1], mockServers[0], mockServers[2]]; // filesystem first
      const props = { ...defaultProps, servers: reorderedServers };

      const { lastFrame } = render(<McpManager {...props} />);
      const output = lastFrame();

      // Should show disconnect option since first server is connected
      expect(output).toContain("d to disconnect");
    });
  });

  describe("server selection", () => {
    it("should highlight first server by default", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // First server should be selected (indicated by ▶)
      expect(output).toContain("▶ 1. ○ chrome-devtools");
    });

    it("should show last connected time for connected server when selected", () => {
      // Make filesystem server the first one so it's selected by default
      const reorderedServers = [mockServers[1], mockServers[0], mockServers[2]]; // filesystem first
      const props = { ...defaultProps, servers: reorderedServers };

      const { lastFrame } = render(<McpManager {...props} />);
      const output = lastFrame();

      expect(output).toContain("Last connected:");
    });
  });

  describe("status formatting", () => {
    it("should display correct status colors and icons", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // Status icons should be present
      expect(output).toContain("○"); // disconnected
      expect(output).toContain("✓"); // connected
      expect(output).toContain("✗"); // error
    });

    it("should show tool count only for connected servers", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // Only filesystem server should show tool count
      expect(output).toContain("5 tools");
      // Should not show tool count for disconnected servers
      expect(output).not.toContain("0 tools");
    });
  });

  describe("error handling", () => {
    it("should handle ensureConfigLoaded failure gracefully", () => {
      // Create props with error server
      const errorProps = { ...defaultProps };

      const { lastFrame } = render(<McpManager {...errorProps} />);
      const output = lastFrame();

      // Component should still render without crashing
      expect(output).toContain("Manage MCP servers");
    });

    it("should display all server statuses including error", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // All three servers should be visible with their status
      expect(output).toContain("chrome-devtools"); // disconnected
      expect(output).toContain("filesystem"); // connected
      expect(output).toContain("brave-search"); // error
    });
  });

  describe("refresh behavior", () => {
    it("should handle prop changes correctly", () => {
      const { rerender, lastFrame } = render(<McpManager {...defaultProps} />);

      // Update servers
      const updatedServers = [...mockServers];
      updatedServers[0] = {
        ...updatedServers[0],
        status: "connected" as const,
      };

      rerender(<McpManager {...defaultProps} servers={updatedServers} />);

      const output = lastFrame();
      expect(output).toContain("chrome-devtools");
    });
  });

  describe("server with environment variables", () => {
    it("should handle servers with env config", () => {
      const { lastFrame } = render(<McpManager {...defaultProps} />);
      const output = lastFrame();

      // brave-search server has env config, should still be displayed
      expect(output).toContain("brave-search");
    });
  });

  describe("component lifecycle", () => {
    it("should cleanup properly on unmount", () => {
      const { unmount } = render(<McpManager {...defaultProps} />);

      // Component should unmount without errors
      expect(() => unmount()).not.toThrow();
    });
  });

  describe("navigation", () => {
    it("should change selection with arrow keys", async () => {
      const { lastFrame, stdin } = render(<McpManager {...defaultProps} />);

      // Initially first server is selected
      expect(lastFrame()).toContain("▶ 1. ○ chrome-devtools");

      // Press down arrow twice
      stdin.write("\u001B[B");
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 3. ✗ brave-search"),
      );

      // Press down arrow at the end (should stay at last)
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 3. ✗ brave-search"),
      );

      // Press up arrow
      stdin.write("\u001B[A");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 2. ✓ filesystem"),
      );

      // Press up arrow at the beginning (should stay at first)
      stdin.write("\u001B[A");
      stdin.write("\u001B[A");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 1. ○ chrome-devtools"),
      );
    });

    it("should switch to detail view on Enter and back on Escape", async () => {
      const { lastFrame, stdin } = render(<McpManager {...defaultProps} />);

      // Press Enter to view details of first server
      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: chrome-devtools"),
      );
      expect(lastFrame()).toContain("Status: ○ disconnected");

      // Press Escape to go back to list
      stdin.write("\u001B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("Manage MCP servers"),
      );
      expect(lastFrame()).toContain("▶ 1. ○ chrome-devtools");
    });

    it("should call onCancel on Escape in list view", async () => {
      const { stdin } = render(<McpManager {...defaultProps} />);

      // Press Escape in list view
      stdin.write("\u001B");
      await vi.waitFor(() => expect(mockOnCancel).toHaveBeenCalled());
    });
  });

  describe("server actions", () => {
    it("should connect a disconnected server with 'c' key in list view", async () => {
      const { stdin } = render(<McpManager {...defaultProps} />);

      // First server is disconnected
      stdin.write("c");
      await vi.waitFor(() =>
        expect(mockOnConnectServer).toHaveBeenCalledWith("chrome-devtools"),
      );
    });

    it("should disconnect a connected server with 'd' key in list view", async () => {
      const { lastFrame, stdin } = render(<McpManager {...defaultProps} />);

      // Move to second server (connected) and disconnect
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 2. ✓ filesystem"),
      );
      stdin.write("d");
      await vi.waitFor(() =>
        expect(mockOnDisconnectServer).toHaveBeenCalledWith("filesystem"),
      );
    });

    it("should connect/disconnect in detail view", async () => {
      const { lastFrame, stdin } = render(<McpManager {...defaultProps} />);

      // Go to detail view of first server (disconnected) and connect
      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: chrome-devtools"),
      );
      stdin.write("c");
      await vi.waitFor(() =>
        expect(mockOnConnectServer).toHaveBeenCalledWith("chrome-devtools"),
      );

      // Go back, move to second server (connected), go to detail and disconnect
      stdin.write("\u001B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 1. ○ chrome-devtools"),
      );
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 2. ✓ filesystem"),
      );
      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: filesystem"),
      );
      stdin.write("d");
      await vi.waitFor(() =>
        expect(mockOnDisconnectServer).toHaveBeenCalledWith("filesystem"),
      );
    });
  });

  describe("detail view content", () => {
    it("should display all server details", async () => {
      const fullServer: McpServerStatus = {
        name: "full-server",
        config: {
          command: "test-cmd",
          args: ["arg1", "arg2"],
          env: { KEY1: "VAL1", KEY2: "VAL2" },
        },
        status: "connected",
        toolCount: 10,
        capabilities: ["resources", "prompts"],
        lastConnected: new Date("2026-01-01T12:00:00Z").getTime(),
      };

      const { lastFrame, stdin } = render(
        <McpManager {...defaultProps} servers={[fullServer]} />,
      );

      // Go to detail view
      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: full-server"),
      );
      const output = lastFrame();

      expect(output).toContain("Status: ✓ connected");
      expect(output).toContain("Command: test-cmd");
      expect(output).toContain("Args: arg1 arg2");
      expect(output).toContain("Tools: 10 tools");
      expect(output).toContain("Capabilities: resources, prompts");
      expect(output).toContain("Last Connected:");
      expect(output).toContain("Environment Variables:");
      expect(output).toContain("KEY1=VAL1");
      expect(output).toContain("KEY2=VAL2");
    });

    it("should show the declared config, not the resolved one, when both are present", async () => {
      const pluginServer: McpServerStatus = {
        name: "plugin-server",
        config: {
          command: "/plugins/wave-pm/bin/server",
          args: ["--token", "resolved-secret"],
        },
        rawConfig: {
          command: "${WAVE_PLUGIN_ROOT}/bin/server",
          args: ["--token", "${WAVE_PM_TOKEN}"],
        },
        status: "connected",
      };

      const { lastFrame, stdin } = render(
        <McpManager {...defaultProps} servers={[pluginServer]} />,
      );

      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: plugin-server"),
      );
      const output = lastFrame();

      // The declaration is what belongs on screen: it is the user's config and it
      // never holds a resolved secret or depends on when the snapshot was read.
      expect(output).toContain("Command: ${WAVE_PLUGIN_ROOT}/bin/server");
      expect(output).toContain("Args: --token ${WAVE_PM_TOKEN}");
      expect(output).not.toContain("resolved-secret");
    });

    it("should display transport type in detail view", async () => {
      const httpServer: McpServerStatus = {
        name: "http-server",
        config: {
          type: "http",
          url: "https://example.com/mcp",
        },
        originalUrl: "https://example.com/mcp",
        status: "connected",
        toolCount: 3,
      };

      const { lastFrame, stdin } = render(
        <McpManager {...defaultProps} servers={[httpServer]} />,
      );

      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: http-server"),
      );
      const output = lastFrame();
      expect(output).toContain("Type: http");
    });

    it("should display error message in detail view", async () => {
      const { lastFrame, stdin } = render(<McpManager {...defaultProps} />);

      // Move to third server (error)
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 2. ✓ filesystem"),
      );
      stdin.write("\u001B[B");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("▶ 3. ✗ brave-search"),
      );

      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: brave-search"),
      );

      const output = lastFrame();
      expect(output).toContain("Status: ✗ error");
      expect(output).toContain("Error: Connection failed");
    });
  });

  describe("edge cases and status icons", () => {
    it("should handle server with no args or env", async () => {
      const minimalServer: McpServerStatus = {
        name: "minimal",
        config: { command: "min-cmd" },
        status: "disconnected",
      };

      const { lastFrame, stdin } = render(
        <McpManager {...defaultProps} servers={[minimalServer]} />,
      );

      stdin.write("\r");
      await vi.waitFor(() =>
        expect(lastFrame()).toContain("MCP Server Details: minimal"),
      );
      const output = lastFrame();
      expect(output).not.toContain("Args:");
      expect(output).not.toContain("Environment Variables:");
    });

    it("should show connecting status icon", () => {
      const connectingServer: McpServerStatus = {
        name: "connecting-server",
        config: { command: "cmd" },
        status: "connecting",
      };

      const { lastFrame } = render(
        <McpManager {...defaultProps} servers={[connectingServer]} />,
      );

      expect(lastFrame()).toContain("⟳");
    });
  });
});

describe("McpManager — OAuth authorization in the panel", () => {
  const AUTH_URL = "https://auth.example.com/authorize?client_id=abc&state=xyz";
  const CALLBACK_URL = "http://127.0.0.1:45123/callback?code=xyz789&state=abc";

  const authServer: McpServerStatus = {
    name: "vault",
    config: { url: "https://vault.example.com/mcp" },
    originalUrl: "https://vault.example.com/mcp",
    status: "error",
    auth: { state: "required", url: AUTH_URL },
  };

  let props: McpManagerProps;
  let onAuthorize: Mock<(serverName: string) => Promise<boolean>>;
  let onComplete: Mock<(serverName: string, value: string) => Promise<boolean>>;
  let onClear: Mock<(serverName: string) => Promise<McpOAuthClearResult>>;

  beforeEach(() => {
    h.openBrowser.mockClear();
    h.setClipboardText.mockClear();
    onAuthorize = vi.fn(async () => true);
    onComplete = vi.fn(async () => true);
    onClear = vi.fn(async () => ({ ok: true, revoked: true, kept: 0 }));
    props = {
      onCancel: vi.fn(),
      servers: [authServer],
      onConnectServer: vi.fn(async () => true),
      onDisconnectServer: vi.fn(async () => true),
      onAuthorizeServer: onAuthorize,
      onCompleteAuthorization: onComplete,
      onClearAuthorization: onClear,
    };
  });

  it("offers the pending authorization URL instead of sending the user to the terminal", () => {
    const { lastFrame } = render(<McpManager {...props} />);
    const output = lastFrame();

    expect(output).toContain("待授权");
    expect(output).toContain(AUTH_URL);
    // The old copy told the user this panel could not do it; that is no longer
    // true, and the keys below are how it is done.
    expect(output).toContain("a to authorize");
    expect(output).toContain("c to copy link");
    expect(output).toContain("p to paste callback");
    expect(output).toContain("x to clear");
  });

  it("issues a new flow and opens the browser when a is pressed", async () => {
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("a");
    await vi.waitFor(() => expect(onAuthorize).toHaveBeenCalledWith("vault"));
    // A URL was already waiting, so it is the one that gets opened — a
    // re-authorization is only needed when there is nothing to open.
    await vi.waitFor(() =>
      expect(h.openBrowser).toHaveBeenCalledWith(AUTH_URL),
    );
    expect(lastFrame()).toContain("等待");
  });

  it("submits a pasted callback URL to the running flow", async () => {
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("p");
    await vi.waitFor(() => expect(lastFrame()).toContain("URL >"));

    stdin.write(CALLBACK_URL);
    await vi.waitFor(() => expect(lastFrame()).toContain(CALLBACK_URL));
    stdin.write("\r");

    await vi.waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith("vault", CALLBACK_URL),
    );
  });

  it("rejects a paste that carries no authorization code", async () => {
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("p");
    await vi.waitFor(() => expect(lastFrame()).toContain("URL >"));
    stdin.write("just some words");
    await vi.waitFor(() => expect(lastFrame()).toContain("just some words"));
    stdin.write("\r");

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("这看起来不是一个地址"),
    );
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("copies the authorization URL with c", async () => {
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("c");
    await vi.waitFor(() =>
      expect(h.setClipboardText).toHaveBeenCalledWith(AUTH_URL),
    );
    await vi.waitFor(() => expect(lastFrame()).toContain("授权链接已复制"));
  });

  it("asks before clearing and says 撤销 only when the server confirmed it", async () => {
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("x");
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("清除 MCP 服务「vault」的授权？"),
    );
    expect(onClear).not.toHaveBeenCalled();

    stdin.write("y");
    await vi.waitFor(() => expect(onClear).toHaveBeenCalledWith("vault"));
    await vi.waitFor(() => expect(lastFrame()).toContain("撤销了它"));
  });

  it("does not claim a revocation when the server offers no way to revoke", async () => {
    onClear.mockResolvedValueOnce({
      ok: true,
      revoked: false,
      kept: 0,
      note: "已清除 vault 在本机的授权凭据；服务端授权可能仍然有效",
    });
    const { stdin, lastFrame } = render(<McpManager {...props} />);

    stdin.write("x");
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("清除 MCP 服务「vault」的授权？"),
    );
    stdin.write("y");

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("服务端授权可能仍然有效"),
    );
    expect(lastFrame()).not.toContain("撤销了它");
  });

  it("offers clear authentication even when the server is connected", () => {
    const connected: McpServerStatus = {
      ...authServer,
      status: "connected",
      auth: undefined,
      toolCount: 3,
    };
    const { lastFrame } = render(
      <McpManager {...props} servers={[connected]} />,
    );

    expect(lastFrame()).toContain("x to clear");
    expect(lastFrame()).toContain("d to disconnect");
  });

  it("offers nothing OAuth-related for a stdio server", () => {
    const stdioServer: McpServerStatus = {
      name: "shell",
      config: { command: "npx", args: ["-y", "some-mcp"] },
      status: "error",
      error: "Connection failed",
    };
    const { lastFrame } = render(
      <McpManager {...props} servers={[stdioServer]} />,
    );

    expect(lastFrame()).not.toContain("a to authorize");
    expect(lastFrame()).not.toContain("x to clear");
    expect(lastFrame()).toContain("c to connect");
  });
});
