import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  McpManager,
  expandEnvVars,
  resolveMcpConfig,
} from "../../src/managers/mcpManager.js";
import { Container } from "../../src/utils/container.js";
import {
  clearGlobalLogger,
  setGlobalLogger,
} from "../../src/utils/globalLogger.js";
import { createMockLogger } from "../utils/mockLogger.js";
import type { McpServerConfig } from "../../src/types/index.js";
import type { ToolContext } from "../../src/tools/types.js";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Mock interfaces
interface MockClient {
  connect: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  getInstructions: ReturnType<typeof vi.fn>;
}

interface MockTransport {
  close: ReturnType<typeof vi.fn>;
  onerror: null;
  onclose: null;
  stderr: import("node:stream").Stream | null;
}

/** What a mocked server says about itself in `initialize`. */
const SERVER_INSTRUCTIONS = "Use lookup before mutate.";

// Mock the MCP SDK
vi.mock("@modelcontextprotocol/sdk/client/index.js");
vi.mock("@modelcontextprotocol/sdk/client/stdio.js");
vi.mock("@modelcontextprotocol/sdk/client/sse.js");
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js");
vi.mock("fs");
// The dial gives every http/sse server an OAuth provider, and the real one opens
// a loopback listener — a socket in a unit suite. `undefined` means "no listener
// available", which is the option shape these tests already assert on exactly;
// the authorization paths themselves are covered by
// `tests/managers/mcpManager.authRequired.test.ts` and the mcpOAuth suites.
vi.mock("../../src/utils/mcpOAuth/index.js", () => ({
  McpOAuthService: vi.fn(function () {
    return {
      prepare: vi.fn(async () => undefined),
      authState: vi.fn(() => ({ pending: false })),
      close: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
      completeWithPastedValue: vi.fn(async () => ({ ok: false })),
      clearPending: vi.fn(),
    };
  }),
  mcpOAuthStorePath: () => "/fake/mcp-oauth.json",
  // The two status strings the manager writes when a dial is refused; this suite
  // only needs them to exist (the copy has its own suite).
  MCP_OAUTH_AUTH_REQUIRED_TEXT: "需要授权",
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT: "本机无法启动 OAuth 回调端口",
}));

describe("McpManager", () => {
  let mcpManager: McpManager;

  const mockConfig = {
    mcpServers: {
      "test-server": {
        command: "npx",
        args: ["test-mcp-server"],
        env: { TEST_VAR: "value" },
      },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock console.error to prevent stderr output in tests
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Initialize mcpManager with test directory
    const container = new Container();
    mcpManager = new McpManager(container);
    mcpManager.initialize("/test/workdir");
  });

  afterEach(async () => {
    await mcpManager.cleanup();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should accept logger parameter", () => {
      const container = new Container();
      const manager = new McpManager(container);
      expect(manager).toBeInstanceOf(McpManager);
    });

    it("should work without logger parameter", () => {
      const container = new Container();
      const manager = new McpManager(container);
      expect(manager).toBeInstanceOf(McpManager);
    });

    it("should accept callbacks parameter", () => {
      const mockCallback = vi.fn();
      const container = new Container();
      const manager = new McpManager(container, {
        callbacks: { onMcpServersChange: mockCallback },
      });
      expect(manager).toBeInstanceOf(McpManager);
    });
  });

  describe("loadConfig", () => {
    it("should load configuration from .mcp.json", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));

      const config = await mcpManager.loadConfig();

      expect(config).toEqual(mockConfig);
      expect(fs.readFile).toHaveBeenCalledWith(
        expect.stringContaining(".mcp.json"),
        "utf-8",
      );
    });

    it("should return null if config file doesn't exist", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));

      const config = await mcpManager.loadConfig();

      expect(config).toBeNull();
    });

    it("should initialize server status after loading config", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));

      await mcpManager.loadConfig();
      const servers = mcpManager.getAllServers();

      expect(servers).toHaveLength(1);
      expect(servers[0]).toMatchObject({
        name: "test-server",
        config: mockConfig.mcpServers["test-server"],
        status: "disconnected",
      });
    });

    it("should merge workspace config with existing plugin config", async () => {
      const { promises: fs } = await import("fs");

      // Simulate plugin server added before loadConfig
      const pluginServerConfig: McpServerConfig = {
        command: "plugin-mcp",
        pluginRoot: "/path/to/plugin",
      };
      mcpManager.addServer("plugin-server", pluginServerConfig);

      // Workspace config has a different server
      const workspaceConfig = {
        mcpServers: {
          "workspace-server": {
            command: "workspace-mcp",
          },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(workspaceConfig));

      await mcpManager.loadConfig();
      const config = mcpManager.getConfig();

      expect(config).not.toBeNull();
      expect(config?.mcpServers).toHaveProperty("plugin-server");
      expect(config?.mcpServers).toHaveProperty("workspace-server");
      expect(Object.keys(config!.mcpServers)).toHaveLength(2);
    });

    it("should load user-level servers from ~/.wave/mcp.json when project has none", async () => {
      const { promises: fs } = await import("fs");

      const userConfig = {
        mcpServers: {
          "user-server": { command: "user-mcp" },
        },
      };
      // 项目 .mcp.json 不存在（ENOENT），仅用户级 ~/.wave/mcp.json 存在
      vi.mocked(fs.readFile).mockImplementation(async (path) => {
        if (String(path).includes(".mcp.json")) {
          const err = new Error("not found") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return JSON.stringify(userConfig);
      });

      await mcpManager.loadConfig();
      const config = mcpManager.getConfig();

      expect(config?.mcpServers).toHaveProperty("user-server");
      // 用户级路径为 ~/.wave/mcp.json
      expect(fs.readFile).toHaveBeenCalledWith(
        expect.stringContaining(".wave"),
        "utf-8",
      );
    });

    it("should let project .mcp.json override user-level same-named server", async () => {
      const { promises: fs } = await import("fs");

      const userConfig = {
        mcpServers: {
          "shared-server": { command: "user-mcp", args: ["--user"] },
        },
      };
      const projectConfig = {
        mcpServers: {
          "shared-server": { command: "project-mcp" },
          "project-only": { command: "project-only-mcp" },
        },
      };
      vi.mocked(fs.readFile).mockImplementation(async (path) => {
        // 用户级 = ~/.wave/mcp.json；项目级 = <workdir>/.mcp.json
        if (String(path).includes(".mcp.json")) {
          return JSON.stringify(projectConfig);
        }
        return JSON.stringify(userConfig);
      });

      await mcpManager.loadConfig();
      const config = mcpManager.getConfig();

      expect(config?.mcpServers["shared-server"]).toEqual({
        command: "project-mcp",
      });
      expect(config?.mcpServers["project-only"]).toBeDefined();
      expect(Object.keys(config!.mcpServers)).toHaveLength(2);
    });

    it("should preserve plugin server status when merging", async () => {
      const { promises: fs } = await import("fs");

      // Add plugin server and set it to connected
      const pluginServerConfig: McpServerConfig = {
        command: "plugin-mcp",
        pluginRoot: "/path/to/plugin",
      };
      mcpManager.addServer("plugin-server", pluginServerConfig);
      mcpManager.updateServerStatus("plugin-server", {
        status: "connected",
        toolCount: 3,
      });

      const workspaceConfig = {
        mcpServers: {
          "workspace-server": { command: "workspace-mcp" },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(workspaceConfig));

      await mcpManager.loadConfig();

      const pluginServer = mcpManager.getServer("plugin-server");
      expect(pluginServer?.status).toBe("connected");
      expect(pluginServer?.toolCount).toBe(3);
    });

    it("should let workspace server override plugin server with same name", async () => {
      const { promises: fs } = await import("fs");

      // Add a plugin server named "shared-server"
      const pluginServerConfig: McpServerConfig = {
        command: "plugin-mcp",
        pluginRoot: "/path/to/plugin",
      };
      mcpManager.addServer("shared-server", pluginServerConfig);

      // Workspace config has a server with the same name but different config
      const workspaceConfig = {
        mcpServers: {
          "shared-server": {
            command: "workspace-mcp",
            args: ["--verbose"],
          },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(workspaceConfig));

      await mcpManager.loadConfig();
      const config = mcpManager.getConfig();

      // Workspace config should override
      expect(config?.mcpServers["shared-server"]).toEqual({
        command: "workspace-mcp",
        args: ["--verbose"],
      });
    });

    it("should append new workspace servers to existing config", async () => {
      const { promises: fs } = await import("fs");

      // Start with existing config
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            "server-a": { command: "cmd-a" },
          },
        }),
      );
      await mcpManager.loadConfig();

      // Second loadConfig with additional server
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            "server-b": { command: "cmd-b" },
          },
        }),
      );
      await mcpManager.loadConfig();

      const config = mcpManager.getConfig();
      expect(config?.mcpServers).toHaveProperty("server-a");
      expect(config?.mcpServers).toHaveProperty("server-b");
      expect(Object.keys(config!.mcpServers)).toHaveLength(2);
    });
  });

  describe("saveConfig", () => {
    it("should save configuration to .mcp.json", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.writeFile).mockResolvedValue(undefined);

      const result = await mcpManager.saveConfig(mockConfig);

      expect(result).toBe(true);
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining(".mcp.json"),
        JSON.stringify(mockConfig, null, 2),
      );
    });

    it("should return false if save fails", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.writeFile).mockRejectedValue(new Error("Write error"));

      const result = await mcpManager.saveConfig(mockConfig);

      expect(result).toBe(false);
    });
  });

  describe("initialize with autoConnect", () => {
    let mockClient: MockClient;
    let mockTransport: MockTransport;

    beforeEach(() => {
      mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        callTool: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(SERVER_INSTRUCTIONS),
      };

      mockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
        stderr: null,
      };

      vi.mocked(Client).mockImplementation(function () {
        return mockClient as never;
      });
      vi.mocked(StdioClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
    });

    it("should load config and start background connections when autoConnect is true", async () => {
      const { promises: fs } = await import("fs");
      const configWithServers = {
        mcpServers: {
          "auto-server": { command: "auto-mcp" },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify(configWithServers),
      );

      const container = new Container();
      const manager = new McpManager(container);
      await manager.initialize("/test/workdir", true);

      await vi.waitFor(() => {
        expect(StdioClientTransport).toHaveBeenCalled();
      });

      const config = manager.getConfig();
      expect(config?.mcpServers).toHaveProperty("auto-server");

      await manager.cleanup();
    });

    it("should merge plugin servers with workspace config during autoConnect init", async () => {
      const { promises: fs } = await import("fs");
      const container = new Container();
      const manager = new McpManager(container);

      // Simulate plugin server added before initialize
      manager.initialize("/test/workdir");
      const pluginServerConfig: McpServerConfig = {
        command: "plugin-mcp",
        pluginRoot: "/path/to/plugin",
      };
      manager.addServer("plugin-server", pluginServerConfig);

      // Workspace config
      const workspaceConfig = {
        mcpServers: {
          "workspace-server": { command: "workspace-mcp" },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(workspaceConfig));

      await manager.initialize("/test/workdir", true);

      await vi.waitFor(() => {
        expect(StdioClientTransport).toHaveBeenCalled();
      });

      const config = manager.getConfig();
      expect(config?.mcpServers).toHaveProperty("plugin-server");
      expect(config?.mcpServers).toHaveProperty("workspace-server");

      await manager.cleanup();
    });
  });

  describe("constructor mcpServers option", () => {
    it("should register constructor-provided servers before file load", async () => {
      const container = new Container();
      const manager = new McpManager(container, {
        mcpServers: {
          "constructor-server": { command: "constructor-mcp" },
        },
      });
      await manager.initialize("/test/workdir", false);

      // Server should be registered even without loading .mcp.json
      const servers = manager.getAllServers();
      expect(servers).toHaveLength(1);
      expect(servers[0].name).toBe("constructor-server");
      expect(servers[0].config.command).toBe("constructor-mcp");

      await manager.cleanup();
    });

    it("should have constructor servers available before loadConfig runs", async () => {
      const { promises: fs } = await import("fs");
      const container = new Container();
      const manager = new McpManager(container, {
        mcpServers: {
          "ctor-server": { command: "ctor-mcp" },
        },
      });
      await manager.initialize("/test/workdir", false);

      // Verify constructor server is registered
      expect(manager.getServer("ctor-server")).toBeDefined();

      // Now load .mcp.json
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            "file-server": { command: "file-mcp" },
          },
        }),
      );
      await manager.loadConfig();

      // Both servers should be present
      expect(manager.getServer("ctor-server")).toBeDefined();
      expect(manager.getServer("file-server")).toBeDefined();

      const config = manager.getConfig();
      expect(config?.mcpServers).toHaveProperty("ctor-server");
      expect(config?.mcpServers).toHaveProperty("file-server");

      await manager.cleanup();
    });

    it("should let constructor-provided servers override .mcp.json for same-named servers", async () => {
      const { promises: fs } = await import("fs");
      const container = new Container();
      const manager = new McpManager(container, {
        mcpServers: {
          "shared-server": { command: "ctor-command", args: ["--ctor"] },
        },
      });
      await manager.initialize("/test/workdir", false);

      // .mcp.json has a server with the same name but different config
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            "shared-server": { command: "file-command", args: ["--file"] },
          },
        }),
      );
      await manager.loadConfig();

      // Constructor config should win for same-named server
      const config = manager.getConfig();
      expect(config?.mcpServers["shared-server"]).toEqual({
        command: "ctor-command",
        args: ["--ctor"],
      });

      await manager.cleanup();
    });
  });

  describe("server management", () => {
    beforeEach(async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));
      await mcpManager.loadConfig();
    });

    it("should add a new server", () => {
      const newConfig: McpServerConfig = {
        command: "npx",
        args: ["new-server"],
      };

      const result = mcpManager.addServer("new-server", newConfig);

      expect(result).toBe(true);
      const server = mcpManager.getServer("new-server");
      expect(server).toMatchObject({
        name: "new-server",
        config: newConfig,
        status: "disconnected",
      });
    });

    // 展示层画的是 `config`（宿主展开过的副本），而 `${VAR}` 展不开时会原样留在
    // 里面——`missingEnvVars` 就是那行地址仍读作 `${VAR}` 的解释
    // （spec ecosystem/mcp.md「`${VAR}` 的展开时机」②③）。
    it("resolves the copy panels show and names what it could not fill", () => {
      delete process.env.WAVE_TEST_UNSET;
      delete process.env.WAVE_TEST_SET;

      mcpManager.addServer("remote-defaulted", {
        url: "${WAVE_TEST_UNSET:-https://defaulted.example.com}/mcp",
      });
      const defaulted = mcpManager.getServer("remote-defaulted");
      expect(defaulted?.config.url).toBe("https://defaulted.example.com/mcp");
      expect(defaulted?.rawConfig?.url).toBe(
        "${WAVE_TEST_UNSET:-https://defaulted.example.com}/mcp",
      );
      // A default counts as resolved: nothing reports as missing.
      expect(defaulted?.missingEnvVars).toBeUndefined();

      process.env.WAVE_TEST_SET = "https://set.example.com";
      mcpManager.addServer("remote-set", {
        url: "${WAVE_TEST_SET}/mcp",
      });
      expect(mcpManager.getServer("remote-set")?.config.url).toBe(
        "https://set.example.com/mcp",
      );
      expect(
        mcpManager.getServer("remote-set")?.missingEnvVars,
      ).toBeUndefined();

      // No variable, no default: the placeholder stays (never ""), and the name
      // is reported so the panel can say why the address still reads ${...}.
      mcpManager.addServer("remote-missing", {
        url: "https://missing.example.com/${WAVE_TEST_UNSET}/mcp",
      });
      const missingServer = mcpManager.getServer("remote-missing");
      expect(missingServer?.config.url).toBe(
        "https://missing.example.com/${WAVE_TEST_UNSET}/mcp",
      );
      expect(missingServer?.missingEnvVars).toEqual(["WAVE_TEST_UNSET"]);
    });

    it("should not add duplicate server", () => {
      const result = mcpManager.addServer(
        "test-server",
        mockConfig.mcpServers["test-server"],
      );

      expect(result).toBe(false);
    });

    it("should remove a server", () => {
      const result = mcpManager.removeServer("test-server");

      expect(result).toBe(true);
      const server = mcpManager.getServer("test-server");
      expect(server).toBeUndefined();
    });

    // 插件变更的就地重载（docs/specs/ecosystem/plugin.md「插件变更的就地重载」
    // 场景 3 / 12）：插件来源的服务器按 pluginRoot 整批摘掉，其它来源不受影响。
    it("should remove only the servers of the given plugin root", () => {
      mcpManager.addServer("plugin-a-server", {
        command: "a",
        pluginRoot: "/plugin/a",
      } as McpServerConfig);
      mcpManager.addServer("plugin-b-server", {
        command: "b",
        pluginRoot: "/plugin/b",
      } as McpServerConfig);

      const removed = mcpManager.removeServersForPlugin("/plugin/a");

      expect(removed).toBe(1);
      expect(mcpManager.getServer("plugin-a-server")).toBeUndefined();
      expect(mcpManager.getServer("plugin-b-server")).toBeDefined();
      expect(mcpManager.getServer("test-server")).toBeDefined();
    });

    it("should report 0 when no server belongs to that plugin root", () => {
      expect(mcpManager.removeServersForPlugin("/plugin/unknown")).toBe(0);
    });

    it("should update server status", () => {
      mcpManager.updateServerStatus("test-server", {
        status: "connected",
        toolCount: 5,
      });

      const server = mcpManager.getServer("test-server");
      expect(server?.status).toBe("connected");
      expect(server?.toolCount).toBe(5);
    });
  });

  describe("user-level config (~/.wave/mcp.json)", () => {
    // Project config path ends with ".mcp.json"; user config path ends with
    // ".wave/mcp.json". readFile mock distinguishes by the leading dot.
    const isProjectPath = (p: string) => p.endsWith(".mcp.json");

    it("should merge user-level config with project-level, project taking precedence", async () => {
      const { promises: fs } = await import("fs");

      // Project config defines shared-server + project-server
      const projectConfig = {
        mcpServers: {
          "shared-server": { command: "project-shared" },
          "project-server": { command: "project-only" },
        },
      };
      // User config defines shared-server + user-server
      const userConfig = {
        mcpServers: {
          "shared-server": { command: "user-shared" },
          "user-server": { command: "user-only" },
        },
      };

      vi.mocked(fs.readFile).mockImplementation(async (filePath: unknown) => {
        if (isProjectPath(String(filePath))) {
          return JSON.stringify(projectConfig);
        }
        return JSON.stringify(userConfig);
      });

      await mcpManager.loadConfig();
      const config = mcpManager.getConfig();

      expect(config?.mcpServers["shared-server"].command).toBe(
        "project-shared",
      );
      expect(config?.mcpServers["project-server"]).toBeDefined();
      expect(config?.mcpServers["user-server"]).toBeDefined();
    });

    it("should mark server scope as user/project/plugin", async () => {
      const { promises: fs } = await import("fs");

      const projectConfig = {
        mcpServers: {
          "project-server": { command: "p" },
        },
      };
      const userConfig = {
        mcpServers: {
          "user-server": { command: "u" },
        },
      };

      vi.mocked(fs.readFile).mockImplementation(async (filePath: unknown) => {
        if (isProjectPath(String(filePath))) {
          return JSON.stringify(projectConfig);
        }
        return JSON.stringify(userConfig);
      });

      mcpManager.addServer("plugin-server", {
        command: "plg",
        pluginRoot: "/path/to/plugin",
      });

      await mcpManager.loadConfig();

      expect(mcpManager.getServer("user-server")?.scope).toBe("user");
      expect(mcpManager.getServer("project-server")?.scope).toBe("project");
      expect(mcpManager.getServer("plugin-server")?.scope).toBe("plugin");
    });

    it("should expose user and project config paths", async () => {
      expect(mcpManager.getUserConfigPath()).toContain(".wave");
      expect(mcpManager.getUserConfigPath()).toContain("mcp.json");
      expect(mcpManager.getProjectConfigPath()).toContain(".mcp.json");
    });
  });

  describe("removeServerFromConfig", () => {
    beforeEach(async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.writeFile).mockReset();
      vi.mocked(fs.rm).mockReset();
      vi.mocked(fs.rm).mockResolvedValue(undefined);
      const twoServerConfig = {
        mcpServers: {
          "test-server": { command: "test" },
          "other-server": { command: "other" },
        },
      };
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(twoServerConfig));
      await mcpManager.loadConfig();
    });

    it("should remove server from project config file", async () => {
      const { promises: fs } = await import("fs");

      const result = await mcpManager.removeServerFromConfig(
        "project",
        "test-server",
      );

      expect(result).toBe(true);
      expect(fs.writeFile).toHaveBeenCalled();
      expect(mcpManager.getServer("test-server")).toBeUndefined();
      expect(mcpManager.getServer("other-server")).toBeDefined();
    });

    it("should return false when server not in config file", async () => {
      const result = await mcpManager.removeServerFromConfig(
        "project",
        "missing-server",
      );

      expect(result).toBe(false);
    });
  });

  describe("connectServer", () => {
    let mockClient: MockClient;
    let mockTransport: MockTransport;

    beforeEach(async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));
      await mcpManager.loadConfig();

      mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: "test_tool",
              description: "A test tool",
              inputSchema: { type: "object" },
            },
          ],
        }),
        callTool: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(SERVER_INSTRUCTIONS),
      };

      mockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
        stderr: null,
      };

      vi.mocked(Client).mockImplementation(function () {
        return mockClient as never;
      });
      vi.mocked(StdioClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
      vi.mocked(SSEClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
      vi.mocked(StreamableHTTPClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
    });

    it("should connect to MCP server successfully via stdio", async () => {
      const result = await mcpManager.connectServer("test-server");

      expect(result.ok).toBe(true);
      expect(Client).toHaveBeenCalledWith(
        { name: "wave-code", version: "1.0.0" },
        { capabilities: {} },
      );
      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: "npx",
        args: ["test-mcp-server"],
        env: {
          ...process.env,
          TEST_VAR: "value",
        },
        cwd: "/test/workdir",
        stderr: "pipe",
      });
      expect(mockClient.connect).toHaveBeenCalledWith(mockTransport);

      const server = mcpManager.getServer("test-server");
      expect(server?.status).toBe("connected");
      expect(server?.toolCount).toBe(1);
      // The server's own usage notes ride along with the handshake.
      expect(server?.instructions).toBe(SERVER_INSTRUCTIONS);
    });

    it("should connect to MCP server successfully via SSE", async () => {
      const sseConfig = {
        mcpServers: {
          "sse-server": {
            type: "sse",
            url: "https://example.com/sse",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(sseConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("sse-server");

      expect(result.ok).toBe(true);
      expect(SSEClientTransport).toHaveBeenCalledWith(
        new URL("https://example.com/sse"),
        expect.objectContaining({
          requestInit: { headers: undefined },
        }),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockTransport);

      const server = mcpManager.getServer("sse-server");
      expect(server?.status).toBe("connected");
      expect(server?.instructions).toBe(SERVER_INSTRUCTIONS);
    });

    it("should connect to MCP server successfully via Streamable HTTP", async () => {
      const streamableConfig = {
        mcpServers: {
          "streamable-server": {
            type: "http",
            url: "https://example.com/streamable",
            headers: { Authorization: "Bearer test-token" },
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify(streamableConfig),
      );
      await mcpManager.loadConfig();

      vi.mocked(StreamableHTTPClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });

      const result = await mcpManager.connectServer("streamable-server");

      expect(result.ok).toBe(true);
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        new URL("https://example.com/streamable"),
        {
          requestInit: {
            headers: { Authorization: "Bearer test-token" },
          },
        },
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockTransport);

      const server = mcpManager.getServer("streamable-server");
      expect(server?.status).toBe("connected");
      expect(server?.instructions).toBe(SERVER_INSTRUCTIONS);
    });

    it("should not fallback to SSE when type is 'http'", async () => {
      const config = {
        mcpServers: {
          "http-server": {
            type: "http",
            url: "https://example.com/http",
            headers: { "X-Custom": "value" },
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(config));
      await mcpManager.loadConfig();

      // Make client.connect fail for Streamable HTTP
      mockClient.connect.mockRejectedValueOnce(
        new Error("Streamable HTTP failed"),
      );

      const result = await mcpManager.connectServer("http-server");

      // Should fail entirely, NOT fall back to SSE
      expect(result.ok).toBe(false);
      expect(StreamableHTTPClientTransport).toHaveBeenCalled();
      expect(SSEClientTransport).not.toHaveBeenCalled();

      const server = mcpManager.getServer("http-server");
      expect(server?.status).toBe("error");
    });

    it("should throw error if neither command nor url is provided", async () => {
      const invalidConfig = {
        mcpServers: {
          "invalid-server": {},
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(invalidConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("invalid-server");

      expect(result.ok).toBe(false);
      const server = mcpManager.getServer("invalid-server");
      expect(server?.status).toBe("error");
      expect(server?.error).toContain("must include either 'command' or 'url'");
    });

    it("should reject unknown type value", async () => {
      const invalidConfig = {
        mcpServers: {
          "bad-type-server": {
            type: "websocket",
            url: "https://example.com/ws",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(invalidConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("bad-type-server");

      expect(result.ok).toBe(false);
      const server = mcpManager.getServer("bad-type-server");
      expect(server?.status).toBe("error");
      expect(server?.error).toContain('unknown type "websocket"');
    });

    it("should default URL-based server to Streamable HTTP when type is not specified", async () => {
      const config = {
        mcpServers: {
          "default-http-server": {
            url: "https://example.com/default",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(config));
      await mcpManager.loadConfig();

      vi.mocked(StreamableHTTPClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });

      const result = await mcpManager.connectServer("default-http-server");

      expect(result.ok).toBe(true);
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        new URL("https://example.com/default"),
        {
          requestInit: { headers: undefined },
        },
      );
      expect(SSEClientTransport).not.toHaveBeenCalled();
    });

    it("should reject http type without url", async () => {
      const invalidConfig = {
        mcpServers: {
          "http-no-url": {
            type: "http",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(invalidConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("http-no-url");

      expect(result.ok).toBe(false);
      const server = mcpManager.getServer("http-no-url");
      expect(server?.status).toBe("error");
      expect(server?.error).toContain("requires a 'url'");
    });

    it("should reject sse type without url", async () => {
      const invalidConfig = {
        mcpServers: {
          "sse-no-url": {
            type: "sse",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(invalidConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("sse-no-url");

      expect(result.ok).toBe(false);
      const server = mcpManager.getServer("sse-no-url");
      expect(server?.status).toBe("error");
      expect(server?.error).toContain("requires a 'url'");
    });

    it("should connect with explicit type 'stdio'", async () => {
      const stdioConfig = {
        mcpServers: {
          "explicit-stdio": {
            type: "stdio",
            command: "npx",
            args: ["explicit-stdio-server"],
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(stdioConfig));
      await mcpManager.loadConfig();

      const result = await mcpManager.connectServer("explicit-stdio");

      expect(result.ok).toBe(true);
      expect(StdioClientTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "npx",
          args: ["explicit-stdio-server"],
        }),
      );
    });

    it("should handle connection failure", async () => {
      mockClient.connect.mockRejectedValue(new Error("Connection failed"));

      const result = await mcpManager.connectServer("test-server");

      expect(result.ok).toBe(false);
      const server = mcpManager.getServer("test-server");
      expect(server?.status).toBe("error");
      expect(server?.error).toBe("Connection failed");
    });

    it("should return true if already connected", async () => {
      // First connection
      await mcpManager.connectServer("test-server");
      vi.clearAllMocks();

      // Second connection attempt
      const result = await mcpManager.connectServer("test-server");

      expect(result.ok).toBe(true);
      expect(Client).not.toHaveBeenCalled();
    });

    it("should return false for non-existent server", async () => {
      const result = await mcpManager.connectServer("non-existent");

      expect(result.ok).toBe(false);
    });

    it("should inject WAVE_PLUGIN_ROOT into env for plugin-owned stdio servers", async () => {
      const pluginConfig = {
        mcpServers: {
          "plugin-server": {
            command: "npx",
            args: ["plugin-mcp"],
            pluginRoot: "/path/to/plugin",
          },
        },
      };
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(pluginConfig));
      await mcpManager.loadConfig();

      await mcpManager.connectServer("plugin-server");

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: "npx",
        args: ["plugin-mcp"],
        env: {
          ...process.env,
          WAVE_PLUGIN_ROOT: "/path/to/plugin",
          CLAUDE_PLUGIN_ROOT: "/path/to/plugin",
        },
        cwd: "/test/workdir",
        stderr: "pipe",
      });
    });

    it("should substitute ${WAVE_PLUGIN_ROOT} in command for plugin-owned stdio servers", async () => {
      const pluginConfig: McpServerConfig = {
        command: "${WAVE_PLUGIN_ROOT}/bin/mcp-server",
        args: ["--config", "${WAVE_PLUGIN_ROOT}/config.json"],
        pluginRoot: "/path/to/plugin",
      };
      mcpManager.addServer("plugin-server", pluginConfig);

      await mcpManager.connectServer("plugin-server");

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: "/path/to/plugin/bin/mcp-server",
        args: ["--config", "/path/to/plugin/config.json"],
        env: {
          ...process.env,
          WAVE_PLUGIN_ROOT: "/path/to/plugin",
          CLAUDE_PLUGIN_ROOT: "/path/to/plugin",
        },
        cwd: "/test/workdir",
        stderr: "pipe",
      });
    });

    it("should substitute ${WAVE_PLUGIN_ROOT} in env values for plugin-owned stdio servers", async () => {
      const pluginConfig: McpServerConfig = {
        command: "npx",
        args: ["plugin-mcp"],
        env: {
          CONFIG_PATH: "${WAVE_PLUGIN_ROOT}/config/server.json",
          OTHER_VAR: "static-value",
        },
        pluginRoot: "/path/to/plugin",
      };
      mcpManager.addServer("plugin-server", pluginConfig);

      await mcpManager.connectServer("plugin-server");

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: "npx",
        args: ["plugin-mcp"],
        env: {
          ...process.env,
          WAVE_PLUGIN_ROOT: "/path/to/plugin",
          CLAUDE_PLUGIN_ROOT: "/path/to/plugin",
          CONFIG_PATH: "/path/to/plugin/config/server.json",
          OTHER_VAR: "static-value",
        },
        cwd: "/test/workdir",
        stderr: "pipe",
      });
    });

    it("should not substitute ${WAVE_PLUGIN_ROOT} for non-plugin stdio servers", async () => {
      const nonPluginConfig: McpServerConfig = {
        command: "${WAVE_PLUGIN_ROOT}/bin/mcp-server",
        args: ["${WAVE_PLUGIN_ROOT}/arg"],
      };
      mcpManager.addServer("non-plugin-server", nonPluginConfig);

      await mcpManager.connectServer("non-plugin-server");

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: "${WAVE_PLUGIN_ROOT}/bin/mcp-server",
        args: ["${WAVE_PLUGIN_ROOT}/arg"],
        env: {
          ...process.env,
        },
        cwd: "/test/workdir",
        stderr: "pipe",
      });
    });
  });

  describe("env expansion at dial time", () => {
    let mockClient: MockClient;
    let mockTransport: MockTransport;

    beforeEach(() => {
      delete process.env.WAVE_TEST_DIAL_TOKEN;
      delete process.env.WAVE_TEST_DIAL_BASE;

      mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        callTool: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(undefined),
      };
      mockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
        stderr: null,
      };
      vi.mocked(Client).mockImplementation(function () {
        return mockClient as never;
      });
      vi.mocked(StreamableHTTPClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
      vi.mocked(SSEClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
      vi.mocked(StdioClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
    });

    /** A manager whose snapshot is what settings.json `env` holds right now. */
    const makeManager = (snapshot: () => Record<string, string>) => {
      const container = new Container();
      container.register("ConfigurationService", {
        getMergedEnv: () => ({ ...process.env, ...snapshot() }),
      });
      return new McpManager(container);
    };

    it("should resolve ${VAR} against the snapshot as it stands when dialing", async () => {
      // Settings.json env is loaded *after* plugins register their servers, so
      // at addServer time the snapshot is empty — the 401 regression.
      let snapshot: Record<string, string> = {};
      const manager = makeManager(() => snapshot);
      manager.addServer("wave-pm", {
        type: "http",
        url: "${WAVE_TEST_DIAL_BASE:-http://127.0.0.1:1}/mcp",
        headers: { Authorization: "Bearer ${WAVE_TEST_DIAL_TOKEN}" },
      });

      expect(manager.getServer("wave-pm")?.config.headers).toEqual({
        Authorization: "Bearer ${WAVE_TEST_DIAL_TOKEN}",
      });

      snapshot = {
        WAVE_TEST_DIAL_BASE: "https://wave-pm.example.com",
        WAVE_TEST_DIAL_TOKEN: "tok-123",
      };

      const result = await manager.connectServer("wave-pm");

      expect(result.ok).toBe(true);
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        new URL("https://wave-pm.example.com/mcp"),
        {
          requestInit: {
            headers: { Authorization: "Bearer tok-123" },
          },
        },
      );
      await manager.cleanup();
    });

    it("should keep the placeholder and warn when the variable is never set", async () => {
      const logger = createMockLogger();
      setGlobalLogger(logger);
      const manager = makeManager(() => ({}));
      manager.addServer("needs-token", {
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer ${WAVE_TEST_DIAL_TOKEN}" },
      });

      try {
        const result = await manager.connectServer("needs-token");

        expect(result.ok).toBe(true);
        // Not "Bearer ": the placeholder survives, so the config and the log
        // both say which variable was never read.
        expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
          new URL("https://example.com/mcp"),
          {
            requestInit: {
              headers: {
                Authorization: "Bearer ${WAVE_TEST_DIAL_TOKEN}",
              },
            },
          },
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("WAVE_TEST_DIAL_TOKEN"),
        );
      } finally {
        clearGlobalLogger();
        await manager.cleanup();
      }
    });

    it("should re-resolve servers read from .mcp.json the same way", async () => {
      delete process.env.WAVE_USER_TOKEN;
      delete process.env.WAVE_PROJECT_TOKEN;
      const { promises: fs } = await import("fs");
      let snapshot: Record<string, string> = {};
      const manager = makeManager(() => snapshot);
      // User-level (`~/.wave/mcp.json`) and project-level (`.mcp.json`) both go
      // through loadConfig, so both have to survive the same re-resolution.
      vi.mocked(fs.readFile).mockImplementation(async (file: unknown) => {
        const which = String(file).endsWith(path.join(".wave", "mcp.json"))
          ? "WAVE_USER_TOKEN"
          : "WAVE_PROJECT_TOKEN";
        return JSON.stringify({
          mcpServers: {
            [which]: {
              type: "http",
              url: "${WAVE_TEST_DIAL_BASE}/mcp",
              headers: { Authorization: "Bearer ${" + which + "}" },
            },
          },
        });
      });
      await manager.initialize("/test/workdir");
      await manager.loadConfig();

      expect(manager.getServer("WAVE_USER_TOKEN")?.config.headers).toEqual({
        Authorization: "Bearer ${WAVE_USER_TOKEN}",
      });
      expect(manager.getServer("WAVE_PROJECT_TOKEN")?.config.headers).toEqual({
        Authorization: "Bearer ${WAVE_PROJECT_TOKEN}",
      });

      snapshot = {
        WAVE_TEST_DIAL_BASE: "https://files.example.com",
        WAVE_USER_TOKEN: "user-tok",
        WAVE_PROJECT_TOKEN: "project-tok",
      };

      expect((await manager.connectServer("WAVE_USER_TOKEN")).ok).toBe(true);
      expect((await manager.connectServer("WAVE_PROJECT_TOKEN")).ok).toBe(true);

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        new URL("https://files.example.com/mcp"),
        { requestInit: { headers: { Authorization: "Bearer user-tok" } } },
      );
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        new URL("https://files.example.com/mcp"),
        { requestInit: { headers: { Authorization: "Bearer project-tok" } } },
      );
      await manager.cleanup();
    });
  });

  describe("disconnectServer", () => {
    let mockClient: MockClient;
    let mockTransport: MockTransport;

    beforeEach(async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));
      await mcpManager.loadConfig();

      mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        callTool: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(SERVER_INSTRUCTIONS),
      };

      mockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
        stderr: null,
      };

      vi.mocked(Client).mockImplementation(function () {
        return mockClient as never;
      });
      vi.mocked(StdioClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });

      await mcpManager.connectServer("test-server");
    });

    it("should disconnect from MCP server successfully", async () => {
      const result = await mcpManager.disconnectServer("test-server");

      expect(result).toBe(true);
      expect(mockClient.close).toHaveBeenCalled();
      expect(mockTransport.close).toHaveBeenCalled();

      const server = mcpManager.getServer("test-server");
      expect(server?.status).toBe("disconnected");
      expect(server?.toolCount).toBe(0);
    });

    it("should return false for non-connected server", async () => {
      const result = await mcpManager.disconnectServer("non-existent");

      expect(result).toBe(false);
    });

    it("should reconcile a stale connected status when no connection entry exists", async () => {
      // Simulate state drift: status shows "connected" but the live connection
      // is gone (e.g. an unobserved crash already removed it). Disconnect must
      // still push the server back to a terminal state so the UI's
      // "disconnecting" spinner always settles.
      (
        mcpManager as unknown as {
          connections: Map<string, unknown>;
        }
      ).connections.delete("test-server");

      const result = await mcpManager.disconnectServer("test-server");

      expect(result).toBe(false);
      expect(mcpManager.getServer("test-server")?.status).toBe("disconnected");
      expect(mcpManager.getServer("test-server")?.toolCount).toBe(0);
    });
  });

  describe("executeMcpTool", () => {
    let mockClient: MockClient;
    let mockTransport: MockTransport;

    beforeEach(async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig));
      await mcpManager.loadConfig();

      mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn(),
        callTool: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(SERVER_INSTRUCTIONS),
      };

      mockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
        stderr: null,
      };

      vi.mocked(Client).mockImplementation(function () {
        return mockClient as never;
      });
      vi.mocked(StdioClientTransport).mockImplementation(function () {
        return mockTransport as never;
      });
    });

    it("should execute MCP tool successfully", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "test_tool",
            description: "A test tool",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response
      mockClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "Tool execution result" }],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__test_tool",
        {
          param: "value",
        },
      );

      expect(result).toEqual({
        success: true,
        content: "Tool execution result",
        // No structured content declared, so the script's value is the text.
        output: "Tool execution result",
        // 双写：服务端原样回来的 content 块数组同时随结果交出去（落盘时剥图片）。
        data: [{ type: "text", text: "Tool execution result" }],
        serverName: "test-server",
      });

      expect(mockClient.callTool).toHaveBeenCalledWith(
        { name: "test_tool", arguments: { param: "value" } },
        undefined,
        undefined,
      );
    });

    it("forwards the call's abort signal to the server request", async () => {
      // A REPL watchdog cancels a call by aborting the signal in the context.
      // Holding the request open would keep the connection busy on a call
      // nobody is waiting for any more (see beginCall).
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "test_tool",
            description: "A test tool",
            inputSchema: { type: "object" },
          },
        ],
      });
      mockClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "done" }],
      });
      await mcpManager.connectServer("test-server");

      const controller = new AbortController();
      await mcpManager.executeMcpTool(
        "mcp__test-server__test_tool",
        { param: "value" },
        { abortSignal: controller.signal } as ToolContext,
      );

      expect(mockClient.callTool).toHaveBeenCalledWith(
        { name: "test_tool", arguments: { param: "value" } },
        undefined,
        { signal: controller.signal },
      );
    });

    it("should surface structuredContent as the value a script gets", async () => {
      // `structuredContent` is the server's typed result and was dropped on the
      // floor before; the catalog renders the return type from the schema, so the
      // value has to be the object rather than the text it was also sent as.
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "lookup_tool",
            description: "A tool with an output schema",
            inputSchema: { type: "object" },
            outputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          },
        ],
      });

      mockClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: '{"id":"7"}' }],
        structuredContent: { id: "7" },
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__lookup_tool",
        {},
      );

      expect(result).toEqual({
        success: true,
        content: '{"id":"7"}',
        output: { id: "7" },
        data: [{ type: "text", text: '{"id":"7"}' }],
        serverName: "test-server",
      });
    });

    it("should handle tool result with images", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "screenshot_tool",
            description: "A screenshot tool",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with image content
      mockClient.callTool.mockResolvedValue({
        content: [
          { type: "text", text: "Screenshot captured successfully" },
          {
            type: "image",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAI9jU77vwAAAABJRU5ErkJggg==",
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__screenshot_tool",
        {
          action: "capture",
        },
      );

      expect(result).toEqual({
        success: true,
        content: "Screenshot captured successfully",
        output: "Screenshot captured successfully",
        images: [
          {
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAI9jU77vwAAAABJRU5ErkJggg==",
            mediaType: "image/png",
          },
        ],
        data: [
          { type: "text", text: "Screenshot captured successfully" },
          {
            type: "image",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAI9jU77vwAAAABJRU5ErkJggg==",
          },
        ],
        serverName: "test-server",
      });

      expect(mockClient.callTool).toHaveBeenCalledWith(
        { name: "screenshot_tool", arguments: { action: "capture" } },
        undefined,
        undefined,
      );
    });

    it("should use the MCP standard mimeType field when provided", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "jpeg_screenshot_tool",
            description: "A JPEG screenshot tool",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with a mimeType on the image content
      mockClient.callTool.mockResolvedValue({
        content: [
          { type: "text", text: "Screenshot captured" },
          {
            type: "image",
            data: "jpeg_base64_data",
            mimeType: "image/jpeg",
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__jpeg_screenshot_tool",
        {},
      );

      expect(result.images).toEqual([
        { data: "jpeg_base64_data", mediaType: "image/jpeg" },
      ]);
    });

    it("should handle tool result with multiple images", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "multi_screenshot_tool",
            description: "A multi-screenshot tool",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with multiple images
      mockClient.callTool.mockResolvedValue({
        content: [
          { type: "text", text: "Multiple screenshots captured" },
          {
            type: "image",
            data: "image1_base64_data",
          },
          {
            type: "image",
            data: "image2_base64_data",
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__multi_screenshot_tool",
        {
          count: 2,
        },
      );

      expect(result).toEqual({
        success: true,
        content: "Multiple screenshots captured",
        output: "Multiple screenshots captured",
        images: [
          {
            data: "image1_base64_data",
            mediaType: "image/png",
          },
          {
            data: "image2_base64_data",
            mediaType: "image/png",
          },
        ],
        data: [
          { type: "text", text: "Multiple screenshots captured" },
          { type: "image", data: "image1_base64_data" },
          { type: "image", data: "image2_base64_data" },
        ],
        serverName: "test-server",
      });
    });

    it("should handle tool result with mixed content types", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "mixed_content_tool",
            description: "A tool with mixed content types",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with mixed content
      mockClient.callTool.mockResolvedValue({
        content: [
          { type: "text", text: "First text result" },
          {
            type: "image",
            data: "screenshot_data",
          },
          { type: "text", text: "Second text result" },
          {
            type: "resource",
            resource: { uri: "file:///path/to/file.txt" },
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__mixed_content_tool",
        {},
      );

      expect(result).toEqual({
        success: true,
        content:
          "First text result\nSecond text result\n[Resource: file:///path/to/file.txt]",
        // A resource part is textual as far as the script is concerned.
        output:
          "First text result\nSecond text result\n[Resource: file:///path/to/file.txt]",
        images: [
          {
            data: "screenshot_data",
            mediaType: "image/png",
          },
        ],
        data: [
          { type: "text", text: "First text result" },
          { type: "image", data: "screenshot_data" },
          { type: "text", text: "Second text result" },
          { type: "resource", resource: { uri: "file:///path/to/file.txt" } },
        ],
        serverName: "test-server",
      });
    });

    it("should handle tool result with only images (no text)", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "image_only_tool",
            description: "A tool that returns only images",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with only images
      mockClient.callTool.mockResolvedValue({
        content: [
          {
            type: "image",
            data: "only_image_data",
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__image_only_tool",
        {},
      );

      expect(result).toEqual({
        success: true,
        content: "Tool returned 1 image(s).",
        // An image is not something a script composes with, so the value is `null`
        // rather than the display placeholder the user sees.
        output: null,
        images: [
          {
            data: "only_image_data",
            mediaType: "image/png",
          },
        ],
        data: [{ type: "image", data: "only_image_data" }],
        serverName: "test-server",
      });
    });

    it("should handle tool result with unknown content types", async () => {
      // Mock tools list response
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "unknown_content_tool",
            description: "A tool with unknown content types",
            inputSchema: { type: "object" },
          },
        ],
      });

      // Mock tool execution response with unknown content type
      mockClient.callTool.mockResolvedValue({
        content: [
          { type: "text", text: "Known text" },
          {
            type: "unknown_type",
            data: "some_data",
            custom_field: "custom_value",
          },
        ],
      });

      await mcpManager.connectServer("test-server");

      const result = await mcpManager.executeMcpTool(
        "mcp__test-server__unknown_content_tool",
        {},
      );

      expect(result).toEqual({
        success: true,
        content:
          'Known text\n{\n  "type": "unknown_type",\n  "data": "some_data",\n  "custom_field": "custom_value"\n}',
        output:
          'Known text\n{\n  "type": "unknown_type",\n  "data": "some_data",\n  "custom_field": "custom_value"\n}',
        data: [
          { type: "text", text: "Known text" },
          {
            type: "unknown_type",
            data: "some_data",
            custom_field: "custom_value",
          },
        ],
        serverName: "test-server",
      });
    });

    it("should throw error for non-existent tool", async () => {
      mockClient.listTools.mockResolvedValue({ tools: [] });
      await mcpManager.connectServer("test-server");

      await expect(
        mcpManager.executeMcpTool("mcp__test-server__non_existent_tool", {}),
      ).rejects.toThrow(
        "Tool mcp__test-server__non_existent_tool not found on any connected MCP server",
      );
    });

    it("should handle tool execution failure", async () => {
      mockClient.listTools.mockResolvedValue({
        tools: [
          {
            name: "test_tool",
            description: "A test tool",
            inputSchema: { type: "object" },
          },
        ],
      });

      mockClient.callTool.mockRejectedValue(new Error("Tool execution failed"));

      await mcpManager.connectServer("test-server");

      await expect(
        mcpManager.executeMcpTool("mcp__test-server__test_tool", {}),
      ).rejects.toThrow("Tool execution failed: Tool execution failed");
    });
  });

  describe("getAllConnectedTools", () => {
    it("should return empty array when no servers connected", () => {
      const tools = mcpManager.getAllConnectedTools();
      expect(tools).toEqual([]);
    });

    it("should return tools from connected servers only", async () => {
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            server1: { command: "cmd1" },
            server2: { command: "cmd2" },
          },
        }),
      );
      await mcpManager.loadConfig();

      // Manually set server statuses for testing
      mcpManager.updateServerStatus("server1", {
        status: "connected",
        tools: [
          { name: "tool1", description: "Tool 1", inputSchema: {} },
          { name: "tool2", description: "Tool 2", inputSchema: {} },
        ],
      });

      mcpManager.updateServerStatus("server2", {
        status: "disconnected",
        tools: [{ name: "tool3", description: "Tool 3", inputSchema: {} }],
      });

      const tools = mcpManager.getAllConnectedTools();

      expect(tools).toHaveLength(2);
      expect(tools.map((t) => t.name)).toEqual(["tool1", "tool2"]);
    });
  });

  describe("getMcpToolOutputSchemas", () => {
    it("keys each declared output schema by the flattened tool name", async () => {
      // A tool declaration has no field an output schema could ride in, so the
      // catalog asks for it separately — and has to address it the same way the
      // sandbox does, by the flattened name.
      const { promises: fs } = await import("fs");
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({ mcpServers: { server1: { command: "cmd1" } } }),
      );
      await mcpManager.loadConfig();

      const outputSchema = {
        type: "object",
        properties: { id: { type: "string" } },
      };
      mcpManager.updateServerStatus("server1", {
        status: "connected",
        tools: [
          {
            name: "with_schema",
            description: "Declares one",
            inputSchema: {},
            outputSchema,
          },
          {
            name: "without_schema",
            description: "Declares none",
            inputSchema: {},
          },
        ],
      });

      const schemas = mcpManager.getMcpToolOutputSchemas();

      expect([...schemas.keys()]).toEqual(["mcp__server1__with_schema"]);
      expect(schemas.get("mcp__server1__with_schema")).toBe(outputSchema);
    });
  });
});

describe("expandEnvVars", () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should replace ${VAR} with env value", () => {
    process.env.TEST_KEY = "secret-value";
    expect(expandEnvVars("prefix-${TEST_KEY}-suffix")).toBe(
      "prefix-secret-value-suffix",
    );
  });

  it("should replace ${VAR:-default} with env value when set", () => {
    process.env.FOO = "bar";
    expect(expandEnvVars("${FOO:-fallback}")).toBe("bar");
  });

  it("should use default when env is not set", () => {
    delete process.env.MISSING_VAR;
    expect(expandEnvVars("${MISSING_VAR:-my-default}")).toBe("my-default");
  });

  it("should keep the placeholder when env is not set and there is no default", () => {
    delete process.env.NO_DEFAULT;
    // Never "": substituting "" turned `Bearer ${TOKEN}` into `Bearer `, a
    // header the server rejects with a 401 that says nothing about the
    // variable never having been read.
    expect(expandEnvVars("${NO_DEFAULT}")).toBe("${NO_DEFAULT}");
  });

  it("should report the names it could not resolve", () => {
    delete process.env.MISSING_ONE;
    delete process.env.MISSING_TWO;
    const missing = new Set<string>();
    const expanded = expandEnvVars(
      "${PRESENT_ONE}/${MISSING_ONE}/${MISSING_TWO:-d}",
      {
        PRESENT_ONE: "v",
      },
      missing,
    );
    expect(expanded).toBe("v/${MISSING_ONE}/d");
    expect([...missing]).toEqual(["MISSING_ONE"]);
  });

  it("should handle multiple vars in one string", () => {
    process.env.A = "hello";
    process.env.B = "world";
    expect(expandEnvVars("${A} ${B}")).toBe("hello world");
  });

  it("should leave non-matching text unchanged", () => {
    expect(expandEnvVars("no vars here")).toBe("no vars here");
  });
});

describe("resolveMcpConfig", () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should expand env vars in command and args", () => {
    process.env.MCP_CMD = "npx";
    process.env.MCP_ARG = "--verbose";
    const config = {
      mcpServers: {
        s: { command: "${MCP_CMD}", args: ["${MCP_ARG}"] },
      },
    };
    const resolved = resolveMcpConfig(config);
    expect(resolved.mcpServers.s.command).toBe("npx");
    expect(resolved.mcpServers.s.args).toEqual(["--verbose"]);
  });

  it("should expand env vars in env values", () => {
    process.env.SECRET = "my-secret";
    const config = {
      mcpServers: {
        s: { command: "cmd", env: { API_KEY: "${SECRET}" } },
      },
    };
    const resolved = resolveMcpConfig(config);
    expect(resolved.mcpServers.s.env).toEqual({ API_KEY: "my-secret" });
  });

  it("should expand env vars in url", () => {
    process.env.MCP_HOST = "example.com";
    const config = {
      mcpServers: {
        s: { url: "https://${MCP_HOST}/sse" },
      },
    };
    const resolved = resolveMcpConfig(config);
    expect(resolved.mcpServers.s.url).toBe("https://example.com/sse");
  });

  it("should expand env vars in headers values", () => {
    process.env.AUTH_TOKEN = "tok123";
    const config = {
      mcpServers: {
        s: {
          url: "https://example.com",
          headers: { Authorization: "Bearer ${AUTH_TOKEN}" },
        },
      },
    };
    const resolved = resolveMcpConfig(config);
    expect(resolved.mcpServers.s.headers).toEqual({
      Authorization: "Bearer tok123",
    });
  });

  it("should handle defaults in url expansion", () => {
    delete process.env.PORT;
    const config = {
      mcpServers: {
        s: { url: "http://localhost:${PORT:-3000}/sse" },
      },
    };
    const resolved = resolveMcpConfig(config);
    expect(resolved.mcpServers.s.url).toBe("http://localhost:3000/sse");
  });

  it("should not mutate the original config", () => {
    process.env.URL = "https://real.com";
    const config = {
      mcpServers: {
        s: { url: "${URL}" },
      },
    };
    resolveMcpConfig(config);
    expect(config.mcpServers.s.url).toBe("${URL}");
  });
});
