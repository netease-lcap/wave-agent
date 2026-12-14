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
vi.mock("../../src/utils/browser.js", () => ({ openBrowser: h.openBrowser }));
vi.mock("../../src/utils/clipboard.js", () => ({
  setClipboardText: h.setClipboardText,
}));

const AUTH_URL = "https://auth.example.com/authorize?client_id=abc&state=xyz";
const CALLBACK_URL = "http://127.0.0.1:45123/callback?code=xyz789&state=abc";

/** A stdio server, connected, with a tool list. */
const stdioServer: McpServerStatus = {
  name: "filesystem",
  scope: "project",
  config: { command: "npx", args: ["-y", "fs-mcp", "/tmp"] },
  status: "connected",
  toolCount: 2,
  tools: [
    {
      name: "read_file",
      description: "Read a file from disk",
      inputSchema: { type: "object" },
    },
    {
      name: "write_file",
      description: "Write a file to disk",
      inputSchema: { type: "object" },
    },
  ],
  lastConnected: new Date("2026-01-01T12:00:00Z").getTime(),
};

/** A remote server that never logged in: 「需要授权」, no tools yet. */
const remoteNeedsAuth: McpServerStatus = {
  name: "vault",
  scope: "user",
  config: { url: "https://vault.example.com/mcp" },
  originalUrl: "https://vault.example.com/mcp",
  status: "error",
  auth: { state: "required", url: AUTH_URL },
};

/** A remote server that is in and answering. */
const remoteConnected: McpServerStatus = {
  name: "vault",
  scope: "user",
  config: { url: "https://vault.example.com/mcp" },
  originalUrl: "https://vault.example.com/mcp",
  status: "connected",
  toolCount: 1,
  tools: [
    {
      name: "get_secret",
      description: "Read a secret",
      inputSchema: { type: "object" },
    },
  ],
};

/** Switched off in its config file. */
const disabledServer: McpServerStatus = {
  name: "legacy",
  scope: "user",
  config: { command: "legacy-mcp" },
  status: "disconnected",
  disabled: true,
};

type Mocks = {
  props: McpManagerProps;
  onCancel: Mock<() => void>;
  onConnect: Mock<(serverName: string) => Promise<boolean>>;
  onReconnect: Mock<(serverName: string) => Promise<boolean>>;
  onDisconnect: Mock<(serverName: string) => Promise<boolean>>;
  onSetEnabled: Mock<
    (
      serverName: string,
      enabled: boolean,
    ) => Promise<{ ok: boolean; error?: string }>
  >;
  onAuthorize: Mock<(serverName: string) => Promise<boolean>>;
  onComplete: Mock<(serverName: string, value: string) => Promise<boolean>>;
  onClear: Mock<(serverName: string) => Promise<McpOAuthClearResult>>;
};

const makeMocks = (servers: McpServerStatus[]): Mocks => {
  const mocks: Mocks = {
    onCancel: vi.fn(),
    onConnect: vi.fn(async () => true),
    onReconnect: vi.fn(async () => true),
    onDisconnect: vi.fn(async () => true),
    onSetEnabled: vi.fn(async () => ({ ok: true })),
    onAuthorize: vi.fn(async () => true),
    onComplete: vi.fn(async () => true),
    onClear: vi.fn(async () => ({ ok: true, revoked: true, kept: 0 })),
  } as unknown as Mocks;
  mocks.props = {
    onCancel: mocks.onCancel,
    servers,
    onConnectServer: mocks.onConnect,
    onReconnectServer: mocks.onReconnect,
    onDisconnectServer: mocks.onDisconnect,
    onSetServerEnabled: mocks.onSetEnabled,
    onAuthorizeServer: mocks.onAuthorize,
    onCompleteAuthorization: mocks.onComplete,
    onClearAuthorization: mocks.onClear,
  };
  return mocks;
};

const DOWN = "\u001B[B";
const UP = "\u001B[A";
const ESC = "\u001B";
const ENTER = "\r";

describe("McpManager — the list", () => {
  let mocks: Mocks;

  beforeEach(() => {
    h.openBrowser.mockClear();
    h.setClipboardText.mockClear();
    mocks = makeMocks([stdioServer, remoteNeedsAuth, disabledServer]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("groups servers by scope, in Claude Code's order", () => {
    const { lastFrame } = render(<McpManager {...mocks.props} />);
    const output = lastFrame() ?? "";

    expect(output).toContain("Manage MCP servers");
    expect(output).toContain("3 servers");
    const project = output.indexOf("Project MCPs");
    const user = output.indexOf("User MCPs");
    expect(project).toBeGreaterThanOrEqual(0);
    expect(user).toBeGreaterThan(project);
  });

  it("uses Claude Code's status words and glyphs", () => {
    const { lastFrame } = render(<McpManager {...mocks.props} />);
    const output = lastFrame();

    expect(output).toContain("✓ filesystem · connected");
    expect(output).toContain("▲ vault · needs authentication");
    expect(output).toContain("○ legacy · disabled");
  });

  it("starts on the first row and moves with the arrows", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);
    expect(lastFrame()).toContain("▶ 1. ✓ filesystem");

    // Order is project scope first, then name within a scope.
    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame()).toContain("▶ 2. ○ legacy"));

    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame()).toContain("▶ 3. ▲ vault"));

    stdin.write(UP);
    await vi.waitFor(() => expect(lastFrame()).toContain("▶ 2. ○ legacy"));
  });

  it("opens the detail page on Enter", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("filesystem MCP Server"),
    );
  });

  it("opens the nth row with the nth digit, like Claude Code's select", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write("3");
    await vi.waitFor(() => expect(lastFrame()).toContain("vault MCP Server"));
  });

  it("closes the panel on Esc", async () => {
    const { stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ESC);
    await vi.waitFor(() => expect(mocks.onCancel).toHaveBeenCalled());
  });

  it("points at the debug log when a server failed", () => {
    const failed: McpServerStatus = {
      name: "broker",
      config: { url: "https://broker.example.com/mcp" },
      status: "error",
      error: "boom",
    };
    const { lastFrame } = render(<McpManager {...makeMocks([failed]).props} />);

    expect(lastFrame()).toContain("※ Run wave --debug to see error logs");
  });

  it("does nothing on its own when it opens", () => {
    render(<McpManager {...mocks.props} />);

    expect(mocks.onConnect).not.toHaveBeenCalled();
    expect(mocks.onReconnect).not.toHaveBeenCalled();
    expect(mocks.onSetEnabled).not.toHaveBeenCalled();
  });

  it("says what to do when nothing is configured", () => {
    const { lastFrame } = render(<McpManager {...makeMocks([]).props} />);
    const output = lastFrame();

    expect(output).toContain("No MCP servers configured.");
    expect(output).toContain(".mcp.json");
    expect(output).toContain("Press Escape to close");
  });
});

describe("McpManager — the detail menu", () => {
  let mocks: Mocks;

  beforeEach(() => {
    h.openBrowser.mockClear();
    h.setClipboardText.mockClear();
    mocks = makeMocks([stdioServer]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows the fields Claude Code shows", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("filesystem MCP Server"),
    );
    const output = lastFrame();

    expect(output).toContain("Status: ✓ connected");
    expect(output).toContain("Command: npx");
    expect(output).toContain("Args: -y fs-mcp /tmp");
    expect(output).toContain("Tools: 2 tools");
    expect(output).toContain("Last connected:");
  });

  it("shows the declared config, not the resolved one, when both are present", async () => {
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
      <McpManager {...makeMocks([pluginServer]).props} />,
    );

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("plugin-server MCP Server"),
    );
    const output = lastFrame();

    expect(output).toContain("Command: ${WAVE_PLUGIN_ROOT}/bin/server");
    expect(output).toContain("Args: --token ${WAVE_PM_TOKEN}");
    expect(output).not.toContain("resolved-secret");
  });

  it("lists the actions in Claude Code's order and labels", async () => {
    const { lastFrame, stdin } = render(
      <McpManager {...makeMocks([remoteConnected]).props} />,
    );

    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame()).toContain("vault MCP Server"));
    const output = lastFrame();

    expect(output).toContain("Auth: ✓ authenticated");
    expect(output).toContain("1. View tools");
    expect(output).toContain("2. Re-authenticate");
    expect(output).toContain("3. Clear authentication");
    expect(output).toContain("4. Reconnect");
    expect(output).toContain("6. Disable");
  });

  it("returns to the list on Esc instead of closing the panel", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("filesystem MCP Server"),
    );

    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain("▶ 1. ✓ filesystem"));
    expect(mocks.onCancel).not.toHaveBeenCalled();
  });

  it("shows the tool list from the first item", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("filesystem MCP Server"),
    );
    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("filesystem · 2 tools"),
    );
    const output = lastFrame();
    expect(output).toContain("• read_file");
    expect(output).toContain("Read a file from disk");

    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain("1. View tools"));
  });

  it("redials on Reconnect instead of calling connect", async () => {
    const m = makeMocks([remoteConnected]);
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame()).toContain("4. Reconnect"));
    stdin.write(DOWN);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("▶ 2. Re-authenticate"),
    );
    stdin.write(DOWN);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame()).toContain("▶ 4. Reconnect"));
    stdin.write(ENTER);

    await vi.waitFor(() => expect(m.onReconnect).toHaveBeenCalledWith("vault"));
    expect(m.onConnect).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Reconnected to vault."),
    );
  });

  it("says Reconnect cannot help when the redial lands back on a login", async () => {
    const m = makeMocks([remoteConnected]);
    m.onReconnect.mockResolvedValue(false);
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame()).toContain("4. Reconnect"));
    stdin.write("4");

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Failed to reconnect to vault."),
    );
  });

  it("writes the disabled flag through Disable", async () => {
    const m = makeMocks([remoteConnected]);
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame()).toContain("6. Disable"));
    stdin.write("6");

    await vi.waitFor(() =>
      expect(m.onSetEnabled).toHaveBeenCalledWith("vault", false),
    );
    await vi.waitFor(() =>
      expect(lastFrame()).toContain('MCP server "vault" disabled'),
    );
    expect(lastFrame()).toContain("▶ 1. ✓ vault");
  });

  it("re-enables a disabled server from the only item it has", async () => {
    const m = makeMocks([disabledServer]);
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame()).toContain("legacy MCP Server"));
    const output = lastFrame();
    expect(output).toContain("Status: ○ disabled");
    expect(output).toContain("1. Enable");
    expect(output).not.toContain("Authenticate");

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(m.onSetEnabled).toHaveBeenCalledWith("legacy", true),
    );
    await vi.waitFor(() =>
      expect(lastFrame()).toContain('MCP server "legacy" enabled'),
    );
  });

  it("asks before clearing authentication", async () => {
    const m = makeMocks([remoteConnected]);
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("3. Clear authentication"),
    );
    stdin.write("3");
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("清除 MCP 服务「vault」的授权？"),
    );
    expect(m.onClear).not.toHaveBeenCalled();

    stdin.write("y");
    await vi.waitFor(() => expect(m.onClear).toHaveBeenCalledWith("vault"));
  });

  it("does not claim a revocation the server did not confirm", async () => {
    const m = makeMocks([remoteConnected]);
    m.onClear.mockResolvedValueOnce({
      ok: true,
      revoked: false,
      kept: 0,
      note: "已清除 vault 在本机的授权凭据；服务端授权可能仍然有效",
    });
    const { lastFrame, stdin } = render(<McpManager {...m.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("3. Clear authentication"),
    );
    stdin.write("3");
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("清除 MCP 服务「vault」的授权？"),
    );
    stdin.write("y");

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("服务端授权可能仍然有效"),
    );
  });
});

describe("McpManager — the authorization screen", () => {
  let mocks: Mocks;

  beforeEach(() => {
    h.openBrowser.mockClear();
    h.setClipboardText.mockClear();
    mocks = makeMocks([remoteNeedsAuth]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const openAuthScreen = async (stdin: { write: (data: string) => void }) => {
    stdin.write(ENTER);
    stdin.write(ENTER);
  };

  it("starts a flow and opens the browser from Authenticate", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Status: ▲ needs authentication"),
    );
    expect(lastFrame()).toContain("Auth: ✗ not authenticated");
    expect(lastFrame()).toContain("1. Authenticate");

    stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(mocks.onAuthorize).toHaveBeenCalledWith("vault"),
    );
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );
    expect(h.openBrowser).toHaveBeenCalledWith(AUTH_URL);
    expect(lastFrame()).toContain(
      "If your browser doesn't open automatically, copy this URL manually",
    );
    expect(lastFrame()).toContain("URL >");
  });

  it("submits a pasted callback URL to the running flow", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);
    await openAuthScreen(stdin);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );

    stdin.write(CALLBACK_URL);
    await vi.waitFor(() => expect(lastFrame()).toContain(CALLBACK_URL));
    stdin.write(ENTER);

    await vi.waitFor(() =>
      expect(mocks.onComplete).toHaveBeenCalledWith("vault", CALLBACK_URL),
    );
  });

  it("rejects a paste that carries no authorization code", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);
    await openAuthScreen(stdin);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );

    stdin.write("just some words");
    await vi.waitFor(() => expect(lastFrame()).toContain("just some words"));
    stdin.write(ENTER);

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("这看起来不是一个地址"),
    );
    expect(mocks.onComplete).not.toHaveBeenCalled();
  });

  it("copies the URL with c and says so", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);
    await openAuthScreen(stdin);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );

    stdin.write("c");
    await vi.waitFor(() =>
      expect(h.setClipboardText).toHaveBeenCalledWith(AUTH_URL),
    );
    await vi.waitFor(() => expect(lastFrame()).toContain("(Copied!)"));
  });

  it("goes back to the detail menu on Esc without closing the panel", async () => {
    const { lastFrame, stdin } = render(<McpManager {...mocks.props} />);
    await openAuthScreen(stdin);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );

    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain("1. Authenticate"));
    expect(mocks.onCancel).not.toHaveBeenCalled();
  });

  it("reports a finished flow and leaves the authorization screen", async () => {
    const { lastFrame, stdin, rerender } = render(
      <McpManager {...mocks.props} />,
    );
    await openAuthScreen(stdin);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Authenticating with vault…"),
    );

    // The browser reached the loopback port: the same server comes back
    // connected and without a pending authorization.
    rerender(
      <McpManager
        {...mocks.props}
        servers={[{ ...remoteConnected, tools: [] }]}
      />,
    );

    await vi.waitFor(() =>
      expect(lastFrame()).toContain(
        "Authentication successful. Connected to vault.",
      ),
    );
  });
});

describe("McpManager — /mcp arguments", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("switches the named server off and says so", async () => {
    const mocks = makeMocks([remoteConnected]);
    const { lastFrame } = render(
      <McpManager
        {...mocks.props}
        intent={{ action: "disable", target: "vault" }}
      />,
    );

    await vi.waitFor(() =>
      expect(mocks.onSetEnabled).toHaveBeenCalledWith("vault", false),
    );
    await vi.waitFor(() =>
      expect(lastFrame()).toContain('MCP server "vault" disabled'),
    );
  });

  it("reports a name it cannot find instead of doing anything", async () => {
    const mocks = makeMocks([remoteConnected]);
    const { lastFrame } = render(
      <McpManager
        {...mocks.props}
        intent={{ action: "disable", target: "nope" }}
      />,
    );

    await vi.waitFor(() =>
      expect(lastFrame()).toContain('MCP server "nope" not found'),
    );
    expect(mocks.onSetEnabled).not.toHaveBeenCalled();
  });

  it("says when there was nothing to change", async () => {
    const mocks = makeMocks([disabledServer]);
    const { lastFrame } = render(
      <McpManager {...mocks.props} intent={{ action: "disable" }} />,
    );

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("All MCP servers are already disabled"),
    );
    expect(mocks.onSetEnabled).not.toHaveBeenCalled();
  });

  it("counts what one call changed", async () => {
    const mocks = makeMocks([stdioServer, remoteConnected]);
    const { lastFrame } = render(
      <McpManager {...mocks.props} intent={{ action: "disable" }} />,
    );

    await vi.waitFor(() =>
      expect(lastFrame()).toContain("Disabled 2 MCP servers"),
    );
  });

  it("redials the named server for reconnect", async () => {
    const mocks = makeMocks([remoteConnected]);
    render(
      <McpManager
        {...mocks.props}
        intent={{ action: "reconnect", target: "vault" }}
      />,
    );

    await vi.waitFor(() =>
      expect(mocks.onReconnect).toHaveBeenCalledWith("vault"),
    );
  });
});
