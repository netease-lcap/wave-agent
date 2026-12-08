import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { ToolManager } from "@/managers/toolManager.js";
import { McpManager } from "@/managers/mcpManager.js";
import { Container } from "@/utils/container.js";

vi.mock("@/services/artifactAvailability.js", () => ({
  isArtifactEnabled: vi.fn().mockReturnValue(false),
}));

// 本文件断言的是「权限规则把某个工具从 `tools[]` 里筛掉」。七个核心工具默认进池、
// 本来就不在 `tools[]`，那是另一条判定，所以这里把二级开关钉成关，让用例仍然
// 只看权限这一层（池的形态由 toolManager.repl.test.ts 覆盖）。
vi.mock("@/services/replAvailability.js", () => ({
  REPL_DEFAULT_ENABLED: true,
  REPL_CORE_TOOLS_DEFAULT_ENABLED: true,
  isReplEnabled: () => true,
  isReplCoreToolsEnabled: () => false,
  getNonDeferrableBuiltins: () => new Set<string>(),
}));

import { isArtifactEnabled } from "@/services/artifactAvailability.js";

describe("ToolManager tool filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  const mockMcpManager = {
    isMcpTool: vi.fn().mockReturnValue(false),
    executeMcpToolByRegistry: vi.fn(),
    getAllConnectedTools: vi.fn().mockReturnValue([]),
    getMcpToolsConfig: vi.fn().mockReturnValue([]),
    getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
    getMcpToolPlugins: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;

  const createContainer = () => {
    const container = new Container();
    container.register("PermissionManager", {
      isToolDenied: vi.fn().mockReturnValue(false),
      getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
      takePermissionDecision: vi.fn().mockReturnValue(undefined),
    });
    container.register("TaskManager", {} as unknown as Record<string, unknown>);
    container.register(
      "ReversionManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register(
      "BackgroundTaskManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register(
      "ForegroundTaskManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register("LspManager", {} as unknown as Record<string, unknown>);
    container.register("McpManager", mockMcpManager);
    return container;
  };

  it("should enable all tools when tools is undefined", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).toContain("Bash");
    expect(tools).toContain("Read");
    expect(tools).toContain("Write");
  });

  it("should enable only specified tools", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
      tools: ["Bash", "Read"],
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).toContain("Bash");
    expect(tools).toContain("Read");
    expect(tools).not.toContain("Write");
  });

  it("should be case-insensitive when filtering tools", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
      tools: ["bash", "READ"],
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).toContain("Bash");
    expect(tools).toContain("Read");
    expect(tools).not.toContain("Write");
  });

  it("should disable all tools when tools is an empty array", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
      tools: [],
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).toHaveLength(0);
  });

  it("should disable tools listed in disallowedTools and keep the rest", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
      disallowedTools: ["Edit", "Write"],
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).not.toContain("Edit");
    expect(tools).not.toContain("Write");
    expect(tools).toContain("Read");
    expect(tools).toContain("Bash");
  });

  it("should let disallowedTools win over a tool listed in tools", () => {
    const toolManager = new ToolManager({
      container: createContainer(),
      tools: ["Read", "Write"],
      disallowedTools: ["write"],
    });
    toolManager.initializeBuiltInTools();
    const tools = toolManager.list().map((t) => t.name);
    expect(tools).toContain("Read");
    expect(tools).not.toContain("Write");
  });

  it("should filter out tools that are explicitly denied by name in PermissionManager", () => {
    const container = createContainer();
    const mockPermissionManager = {
      isToolDenied: vi.fn().mockImplementation((name) => name === "Bash"),
      getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
    };
    container.register("PermissionManager", mockPermissionManager);

    const toolManager = new ToolManager({
      container,
    });
    toolManager.initializeBuiltInTools();

    const tools = toolManager.list().map((t) => t.name);
    expect(tools).not.toContain("Bash");
    expect(tools).toContain("Read");
    expect(tools).toContain("Write");

    const toolsConfig = toolManager.getToolsConfig();
    const toolNames = toolsConfig.map((t) => t.function.name);
    expect(toolNames).not.toContain("Bash");
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("Write");
  });
});

describe("ToolManager feature-gated tools (Artifact)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createContainer = () => {
    const container = new Container();
    container.register("PermissionManager", {
      isToolDenied: vi.fn().mockReturnValue(false),
      getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
      takePermissionDecision: vi.fn().mockReturnValue(undefined),
    });
    container.register("TaskManager", {} as unknown as Record<string, unknown>);
    container.register(
      "ReversionManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register(
      "BackgroundTaskManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register(
      "ForegroundTaskManager",
      {} as unknown as Record<string, unknown>,
    );
    container.register("LspManager", {} as unknown as Record<string, unknown>);
    container.register("McpManager", {
      isMcpTool: vi.fn().mockReturnValue(false),
      executeMcpToolByRegistry: vi.fn(),
      getAllConnectedTools: vi.fn().mockReturnValue([]),
      getMcpToolsConfig: vi.fn().mockReturnValue([]),
      getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
      getMcpToolPlugins: vi.fn().mockReturnValue([]),
    } as unknown as McpManager);
    return container;
  };

  it("should not register Artifact while enableArtifact is off", () => {
    (isArtifactEnabled as Mock).mockReturnValue(false);
    const toolManager = new ToolManager({ container: createContainer() });
    toolManager.initializeBuiltInTools();
    expect(toolManager.list().map((t) => t.name)).not.toContain("Artifact");
  });

  it("should register Artifact after reloadFeatureGatedTools when enableArtifact turns on", () => {
    const toolManager = new ToolManager({ container: createContainer() });
    toolManager.initializeBuiltInTools();
    expect(toolManager.list().map((t) => t.name)).not.toContain("Artifact");

    (isArtifactEnabled as Mock).mockReturnValue(true);
    toolManager.reloadFeatureGatedTools();
    expect(toolManager.list().map((t) => t.name)).toContain("Artifact");
  });

  it("should unregister Artifact after reloadFeatureGatedTools when enableArtifact turns off", () => {
    (isArtifactEnabled as Mock).mockReturnValue(true);
    const toolManager = new ToolManager({ container: createContainer() });
    toolManager.initializeBuiltInTools();
    expect(toolManager.list().map((t) => t.name)).toContain("Artifact");

    (isArtifactEnabled as Mock).mockReturnValue(false);
    toolManager.reloadFeatureGatedTools();
    expect(toolManager.list().map((t) => t.name)).not.toContain("Artifact");
  });
});
