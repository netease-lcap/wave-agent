import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "fs";
import { join } from "path";
import { McpManager } from "../../src/managers/mcpManager.js";
import { Container } from "../../src/utils/container.js";

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js");
vi.mock("@modelcontextprotocol/sdk/client/stdio.js");
vi.mock("fs");

const WORKDIR = "/test/workdir";
const PROJECT_CONFIG = join(WORKDIR, ".mcp.json");

/** The config file as the manager will read it back. */
const files = new Map<string, string>();

const writtenConfig = (): { mcpServers: Record<string, unknown> } => {
  const call = vi
    .mocked(fs.writeFile)
    .mock.calls.find(([path]) => path === PROJECT_CONFIG);
  if (!call) throw new Error("the project config was never written");
  return JSON.parse(String(call[1]));
};

const dialOutcome = { ok: true } as Awaited<
  ReturnType<McpManager["connectServer"]>
>;

describe("McpManager — enabling and disabling a server", () => {
  let manager: McpManager;

  beforeEach(() => {
    vi.clearAllMocks();
    files.clear();
    files.set(
      PROJECT_CONFIG,
      JSON.stringify({
        mcpServers: {
          plane: { type: "http", url: "https://plane.example.com/mcp" },
          vault: { command: "vault-mcp", args: ["--root", "/tmp"] },
        },
      }),
    );
    // Reads answer out of the in-memory files; writes land only in the mock, so
    // the assertions see exactly what the manager would have put on disk.
    vi.mocked(fs.readFile).mockImplementation((async (path: string) => {
      const raw = files.get(path);
      if (raw === undefined) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return raw;
    }) as unknown as typeof fs.readFile);
    vi.mocked(fs.writeFile).mockImplementation((async (
      path: string,
      data: string,
    ) => {
      files.set(path, data);
    }) as unknown as typeof fs.writeFile);
    manager = new McpManager(new Container());
  });

  afterEach(async () => {
    await manager.cleanup();
  });

  // `initialize` only fixes the paths; reading them is `loadConfig`'s job
  // (that split is what lets the panel show servers before anything is dialed).
  const setup = async () => {
    await manager.initialize(WORKDIR);
    await manager.loadConfig();
  };

  it("surfaces the flag from the config file on the server status", async () => {
    files.set(
      PROJECT_CONFIG,
      JSON.stringify({
        mcpServers: { plane: { url: "https://plane/mcp", disabled: true } },
      }),
    );
    await setup();

    const server = manager.getServer("plane");
    expect(server?.disabled).toBe(true);
    expect(server?.config.disabled).toBe(true);
    // A disabled server is not dialed, so it keeps the only status it can have.
    expect(server?.status).toBe("disconnected");
  });

  it("writes disabled: true next to the server's own config", async () => {
    await setup();

    const result = await manager.setServerEnabled("plane", false);
    expect(result).toEqual({ ok: true });

    const written = writtenConfig();
    expect(written.mcpServers.plane).toEqual({
      type: "http",
      url: "https://plane.example.com/mcp",
      disabled: true,
    });
    // Other servers keep their entry untouched.
    expect(written.mcpServers.vault).toEqual({
      command: "vault-mcp",
      args: ["--root", "/tmp"],
    });
    expect(manager.getServer("plane")?.disabled).toBe(true);
    expect(manager.getServer("plane")?.status).toBe("disconnected");
  });

  it("deletes the key again on enable and dials", async () => {
    files.set(
      PROJECT_CONFIG,
      JSON.stringify({
        mcpServers: { plane: { url: "https://plane/mcp", disabled: true } },
      }),
    );
    await setup();
    const connect = vi
      .spyOn(manager, "connectServer")
      .mockResolvedValue(dialOutcome);

    const result = await manager.setServerEnabled("plane", true);
    expect(result).toEqual({ ok: true });

    const written = writtenConfig();
    expect(written.mcpServers.plane).toEqual({ url: "https://plane/mcp" });
    expect(connect).toHaveBeenCalledWith("plane", true);
    expect(manager.getServer("plane")?.disabled).toBe(false);
  });

  it("refuses a server it does not know", async () => {
    await setup();

    const result = await manager.setServerEnabled("nope", false);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("nope");
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it("refuses a plugin server, whose switch belongs to the plugin", async () => {
    const pluginManager = new McpManager(new Container(), {
      mcpServers: { shipped: { command: "plugin-mcp", pluginRoot: "/plugin" } },
    });
    await pluginManager.initialize(WORKDIR);
    expect(pluginManager.getServer("shipped")?.scope).toBe("plugin");

    const result = await pluginManager.setServerEnabled("shipped", false);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("插件");
    expect(fs.writeFile).not.toHaveBeenCalled();
    await pluginManager.cleanup();
  });

  it("does not dial a disabled server even for a manual connect", async () => {
    files.set(
      PROJECT_CONFIG,
      JSON.stringify({
        mcpServers: { plane: { url: "https://plane/mcp", disabled: true } },
      }),
    );
    await setup();
    const { Client } = await import(
      "@modelcontextprotocol/sdk/client/index.js"
    );

    const outcome = await manager.connectServer("plane", true);
    expect(outcome).toMatchObject({ ok: false, kind: "skipped" });
    expect(outcome).toHaveProperty("skip", "disabled");
    // Nothing was spawned, so no client was constructed for it.
    expect(vi.mocked(Client)).not.toHaveBeenCalled();
  });

  it("reconnects by dropping the old connection first", async () => {
    await setup();
    const disconnect = vi
      .spyOn(manager, "disconnectServer")
      .mockResolvedValue(true);
    const connect = vi
      .spyOn(manager, "connectServer")
      .mockResolvedValue(dialOutcome);
    // A live connection is the only case where a reconnect has to tear down.
    (
      manager as unknown as { connections: Map<string, unknown> }
    ).connections.set("plane", { close: vi.fn() });

    const outcome = await manager.reconnectServer("plane");
    expect(outcome).toEqual(dialOutcome);
    expect(disconnect).toHaveBeenCalledWith("plane");
    expect(connect).toHaveBeenCalledWith("plane", true);
  });

  it("dials without tearing down a server that is not connected", async () => {
    await setup();
    const disconnect = vi.spyOn(manager, "disconnectServer");
    const connect = vi
      .spyOn(manager, "connectServer")
      .mockResolvedValue(dialOutcome);

    await manager.reconnectServer("plane");
    expect(disconnect).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith("plane", true);
  });
});
