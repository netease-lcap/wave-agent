import { describe, it, expect } from "vitest";
import { ToolManager } from "../../src/managers/toolManager.js";
import type { McpManager } from "../../src/managers/mcpManager.js";
import { Container } from "../../src/utils/container.js";
import { SEND_USER_MESSAGE_TOOL_NAME } from "../../src/constants/tools.js";

/**
 * `SendUserMessage` 的注册闸（spec `ui/focus-view-cli.md`）：它只在 CLI 聚焦视图
 * 开着时才进工具池。普通会话多一条信道就等于给模型多一个走错的岔路，所以这里验
 * 的是「声明给模型的清单里有没有」，走的是真实的 `ToolManager` → `getToolsConfig()`
 * 路径，而不是常量本身。
 */
interface MakeOptions {
  focusView?: boolean;
  tools?: string[];
  disallowedTools?: string[];
}

function makeToolManager(options: MakeOptions = {}): ToolManager {
  const container = new Container();
  container.register("McpManager", {
    isMcpTool: () => false,
    executeMcpToolByRegistry: () => Promise.resolve(),
    getAllConnectedTools: () => [],
    getToolsConfig: () => [],
    getMcpToolsConfig: () => [],
    getMcpToolPlugins: () => [],
    getMcpToolOutputSchemas: () => ({}),
  } as unknown as McpManager);
  const toolManager = new ToolManager({ container, ...options });
  toolManager.initializeBuiltInTools();
  return toolManager;
}

function declared(toolManager: ToolManager): string[] {
  return toolManager.getToolsConfig().map((tool) => tool.function.name);
}

describe("SendUserMessage is registered only in the CLI focus view", () => {
  it("declares it when the view is on", () => {
    const toolManager = makeToolManager({ focusView: true });
    expect(declared(toolManager)).toContain(SEND_USER_MESSAGE_TOOL_NAME);
    expect(toolManager.list().map((tool) => tool.name)).toContain(
      SEND_USER_MESSAGE_TOOL_NAME,
    );
  });

  it("never declares — nor even registers — it without the view", () => {
    for (const options of [{}, { focusView: false }] as MakeOptions[]) {
      const toolManager = makeToolManager(options);
      expect(declared(toolManager)).not.toContain(SEND_USER_MESSAGE_TOOL_NAME);
      expect(toolManager.list().map((tool) => tool.name)).not.toContain(
        SEND_USER_MESSAGE_TOOL_NAME,
      );
    }
  });

  it("still obeys the --tools whitelist", () => {
    const onlyRead = makeToolManager({ focusView: true, tools: ["Read"] });
    expect(declared(onlyRead)).toContain("Read");
    expect(declared(onlyRead)).not.toContain(SEND_USER_MESSAGE_TOOL_NAME);
    // 反过来：白名单点名它，它就还在（大小写不敏感）。
    const exactly = makeToolManager({
      focusView: true,
      tools: ["sendusermessage"],
    });
    expect(declared(exactly)).toEqual([SEND_USER_MESSAGE_TOOL_NAME]);
  });

  it("still obeys --disallowedTools", () => {
    const toolManager = makeToolManager({
      focusView: true,
      disallowedTools: [SEND_USER_MESSAGE_TOOL_NAME],
    });
    expect(declared(toolManager)).not.toContain(SEND_USER_MESSAGE_TOOL_NAME);
  });
});
