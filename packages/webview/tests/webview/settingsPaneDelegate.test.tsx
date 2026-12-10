import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
  within,
  sendHostMessage,
  fixtures,
  createMockVscode,
} from "./test-utils";
import React from "react";
import { ChatApp, prunePanelGroupCache } from "../../src/components/ChatApp";
import type { VsCodeApi } from "../../src/types";

// Desktop host props，与 model-status-login-commands.test.tsx 的 desktop 用例保持一致。
function desktopHost(
  panes: Array<{ paneId: string }> = [{ paneId: "pane-1" }],
) {
  return {
    type: "desktop",
    host: "local",
    hosts: ["local"],
    recentWorkdirs: [],
    workdir: "/work/a",
    sessionTree: [],
    panes,
    focusedPaneId: "pane-1",
    onSelectWorkdir: () => {},
    onSelectRecentWorkdir: () => {},
    onRemoveRecentWorkdir: () => {},
    onSelectHost: () => {},
    onSaveSshConnection: () => {},
    onDeleteSshConnection: () => {},
    onSelectRemotePath: () => {},
    onListRemoteDir: () => {},
    onSelectSession: () => {},
    onDeleteSession: () => {},
    onOpenPane: () => {},
  } as unknown as React.ComponentProps<typeof ChatApp>["host"];
}

async function typeAndSend(text: string) {
  const input = screen.getByTestId("message-input");
  input.focus();
  await act(async () => {
    input.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(input);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.input(input, { data: text, inputType: "insertText" });
  });
  fireEvent.keyDown(input, { key: "Enter" });
}

// Split view 下每个 pane 有自己的输入框——用 within(pane 容器) 定位目标 pane。
function paneInput(paneId: string): HTMLElement {
  return within(screen.getByTestId(`desktop-pane-${paneId}`)).getByTestId(
    "message-input",
  );
}

async function typeInPane(paneId: string, text: string) {
  const input = paneInput(paneId);
  input.focus();
  await act(async () => {
    input.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(input);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.input(input, { data: text, inputType: "insertText" });
  });
  fireEvent.keyDown(input, { key: "Enter" });
}

// spec agent-config.md 场景 5：桌面端 pane 布局（单 pane 或多 pane，desktopPanes
// 推送后）下，任一对话输入 /config、/agents、/skills、/mcp 必须打开设置页并选中
// 对应选项卡。根因回归：pane-scoped ChatApp 的渲染分支只输出 chatContainer，设置
// 视图由根实例的 DesktopShell 渲染——命令必须委托根实例，否则 settingsOpen 变成
// 孤儿 state，输入命令「没反应」（新对话时 desktopPanes 尚未推送、webview 走单
// pane 布局所以正常，发过消息后失效）。
describe("desktop pane 布局斜杠命令打开设置页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("/config 委托根实例（nav undefined），本实例不渲染设置页", async () => {
    const onOpenSettingsFromPane = vi.fn();
    const mockVscode = createMockVscode();
    render(
      <ChatApp
        vscode={mockVscode as unknown as VsCodeApi}
        host={desktopHost()}
        paneId="pane-1"
        onOpenSettingsFromPane={onOpenSettingsFromPane}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    await act(async () => {
      await typeAndSend("/config");
    });

    await waitFor(() => {
      expect(onOpenSettingsFromPane).toHaveBeenCalledTimes(1);
    });
    // 第二个实参是「带着哪台 MCP 服务器进来」（可从连接器卡那一行带过来）。
    expect(onOpenSettingsFromPane).toHaveBeenCalledWith(undefined, undefined);
    // 本实例不渲染设置视图（由根实例 DesktopShell 渲染），也不走 IDE 的 openSettings
    expect(
      screen.queryByText("管理 CodeWave IDE 的界面、模型和基础行为。"),
    ).not.toBeInTheDocument();
    expect(mockVscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "openSettings" }),
    );
  });

  it.each([
    ["/agents", "subagents"],
    ["/skills", "skills"],
    ["/mcp", "mcp"],
    // 记忆的编辑面就是设置页「记忆」视图（导航 key 仍是 personalization）。
    ["/memory", "personalization"],
  ])("%s 委托根实例并携带 nav=%s", async (command, nav) => {
    const onOpenSettingsFromPane = vi.fn();
    render(
      <ChatApp
        vscode={createMockVscode() as unknown as VsCodeApi}
        host={desktopHost()}
        paneId="pane-1"
        onOpenSettingsFromPane={onOpenSettingsFromPane}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    await act(async () => {
      await typeAndSend(command);
    });

    await waitFor(() => {
      expect(onOpenSettingsFromPane).toHaveBeenCalledWith(nav, undefined);
    });
  });

  it("完整链路：pane 内 /config 委托根实例后设置页全页渲染", async () => {
    // 顶层 ChatApp（无 paneId）渲染 DesktopShell；pane-scoped ChatApp 收到
    // onOpenSettingsFromPane=根实例 handleOpenSettings。输入 /config 后设置页
    // 由根实例渲染，取代 pane 视图。
    const mockVscode = createMockVscode();
    render(
      <ChatApp
        vscode={mockVscode as unknown as VsCodeApi}
        host={desktopHost()}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    await act(async () => {
      await typeAndSend("/config");
    });

    // 设置页「全局设置」选项卡激活（导航项 is-active 且内容区可见）
    expect(
      await screen.findByText("管理 CodeWave IDE 的界面、模型和基础行为。"),
    ).toBeInTheDocument();
    const navItem = screen.getByRole("button", { name: /全局设置/ });
    expect(navItem).toHaveClass("is-active");
  });
});

// spec ecosystem/plugin.md 场景 3/4 + A-016：桌面端设置页里不再有「插件市场」入口，
// 视图只由侧边栏整页承载，故 /plugin 在桌面端也必须落到整页——且整页由 root 实例的
// DesktopShell 渲染（覆盖 pane 行），pane 内输入的命令同样要委托 root，否则变成孤儿
// state「没反应」（与 /config 同一个坑，见上）。
describe("desktop pane 布局：/plugin 落到插件市场整页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("pane 内 /plugin 委托根实例，不走 IDE 的 openSettings", async () => {
    const onOpenPluginMarketFromPane = vi.fn();
    const mockVscode = createMockVscode();
    render(
      <ChatApp
        vscode={mockVscode as unknown as VsCodeApi}
        host={desktopHost()}
        paneId="pane-1"
        onOpenPluginMarketFromPane={onOpenPluginMarketFromPane}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    await act(async () => {
      await typeAndSend("/plugin");
    });

    await waitFor(() => {
      expect(onOpenPluginMarketFromPane).toHaveBeenCalledTimes(1);
    });
    expect(mockVscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "openSettings" }),
    );
  });

  it("完整链路：pane 内 /plugin 后整页由根实例渲染", async () => {
    render(
      <ChatApp
        vscode={createMockVscode() as unknown as VsCodeApi}
        host={desktopHost()}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    expect(screen.queryByTestId("plugin-market-page")).not.toBeInTheDocument();
    await typeInPane("pane-1", "/plugin");

    expect(await screen.findByTestId("plugin-market-page")).toBeInTheDocument();
    // 整页取代 pane 行；侧边栏保留（spec 场景 1）
    expect(screen.queryByTestId("desktop-pane-pane-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
  });
});

/**
 * 真宿主（desktopHost.pushInitialState / vscode / jetbrains handleWebviewReady）
 * 在 webviewReady 之后的回放顺序：先 `authStatusResponse`（置 initialized、输入区
 * 挂载），再 `setInitialState`（pane 快照：权威状态 + 宿主草稿，desktop 带 paneId）。
 * 预填提示词必须等后者落地才写——在两条消息之间写入会被紧随其后的快照按
 * inputContent 重置成空（见 settingsPrefillReadiness.test.tsx）。
 */
function replayHostSnapshot(paneId = "pane-1") {
  sendHostMessage(fixtures.authStatusResponse());
  sendHostMessage({
    ...fixtures.setInitialState({ messages: [] }),
    paneId,
  } as never);
}

// spec docs/specs/ecosystem/mcp.md「新增/编辑 MCP」：设置页点「+ 新增 MCP 服务」后
// 关闭设置页、把 /settings 提示词预填进 focused 对话输入框。Bug 3466212216530432
// 根因：FR-032 pane 布局下设置页挂在 root 实例（paneId undefined）而输入框在各
// pane-scoped ChatApp——root 的 messageInputRef 恒 null，open 方向委托
// （onOpenSettingsFromPane）已实现、close/prefill 反向缺失 → 提示词被 root 静默
// 丢弃。修复 = root 捕获点击瞬间 focusedPaneId 作 targetPaneId，请求经 DesktopShell
// 下行给匹配 pane 的 ChatApp，输入框就绪后 loadDraft + 回调清除。
describe("desktop pane 布局：设置页「新增/编辑」提示词预填进 focused 对话输入框", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 面板分组缓存是模块级 —— 本 describe 的「编辑」用例会开文件面板，隔离各用例。
    prunePanelGroupCache(new Set());
  });

  const projectMcpServer = {
    name: "project-db",
    config: { url: "http://localhost:3400/mcp" },
    scope: "project",
    status: "connected",
    toolCount: 3,
  };

  it("pane-1（focused）开 MCP 设置点项目级「新增 MCP 服务」→ /settings 提示词写入 pane-1 输入框", async () => {
    render(
      <ChatApp
        vscode={createMockVscode() as unknown as VsCodeApi}
        host={desktopHost([{ paneId: "pane-1" }, { paneId: "pane-2" }])}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    // pane-1（focused）输入 /mcp → 委托 root 打开设置页「MCP 服务」选项卡
    await typeInPane("pane-1", "/mcp");
    // SettingsTabs 的 Tab 是 role="tab"（非 button）
    expect(
      await screen.findByRole("tab", { name: /项目级 MCP/ }),
    ).toBeInTheDocument();

    // 切到项目级 Tab，点「新增 MCP 服务」→ 关设置页并预填项目级 /settings 提示词
    await act(async () => {
      fireEvent.click(await screen.findByRole("tab", { name: /项目级 MCP/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /新增 MCP 服务/ }));
    });

    // 设置页关闭 → pane 行重挂载（ChatApp 状态复位，输入框未就绪）。宿主收到
    // webviewReady 后按 authStatusResponse → setInitialState 回放；预填等在后者之后
    // 写入（此前保持 pending 不清除）。
    replayHostSnapshot();

    await waitFor(() => {
      expect(paneInput("pane-1").textContent ?? "").toMatch(
        /^\/settings 帮我在/,
      );
    });
    // 非目标 pane（pane-2）不受影响
    expect(paneInput("pane-2").textContent ?? "").not.toContain("/settings");
  });

  it("单 pane 布局（启动即单个分屏）回归：新增用户级 MCP 服务 → 提示词写入 pane-1 输入框", async () => {
    render(
      <ChatApp
        vscode={createMockVscode() as unknown as VsCodeApi}
        host={desktopHost()}
      />,
    );
    sendHostMessage(fixtures.authStatusResponse());

    await typeInPane("pane-1", "/mcp");
    const addUserServerBtn = await screen.findByRole("button", {
      name: /新增用户级 MCP 服务/,
    });
    await act(async () => {
      fireEvent.click(addUserServerBtn);
    });

    // 关设置页后 pane-1 chatContainer 重挂载（ChatApp 状态复位，输入框未就绪）。
    // 宿主收到 webviewReady 后按 authStatusResponse → setInitialState 回放，预填等
    // 快照落地后才写入。
    replayHostSnapshot();

    // 关设置页后 pane-1 chatContainer 重挂载 → 提示词写入 pane-1 输入框
    await waitFor(() => {
      expect(paneInput("pane-1").textContent ?? "").toMatch(
        /^\/settings 帮我配个用户级/,
      );
    });
  });

  // 设置页「编辑 MCP」= 预填编辑提示词 + 打开配置文件；桌面端打开去向为右侧
  // 文件面板（只读，read/edit/write 工具路径点击同款），不再跳系统编辑器。
  // openFile 与提示词走同一 prefill 委托下行——pane 布局落到 focused pane 自己
  // 的面板，无 pane 单布局落 root 自己的面板。
  it("pane-1（focused）编辑项目级 MCP → 提示词写入 pane-1 + pane-1 文件面板打开 .mcp.json", async () => {
    // 1200px：文件面板与对话最小宽共存（addTab 空间守卫用真实 rect）。
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1200, right: 1200 } as DOMRect);
    try {
      const vscode = createMockVscode();
      render(
        <ChatApp
          vscode={vscode as unknown as VsCodeApi}
          host={desktopHost([{ paneId: "pane-1" }, { paneId: "pane-2" }])}
        />,
      );
      sendHostMessage(fixtures.authStatusResponse());

      await typeInPane("pane-1", "/mcp");
      sendHostMessage(fixtures.mcpServersResponse([projectMcpServer]));
      sendHostMessage(
        fixtures.mcpConfigPathsResponse(
          "~/.wave/mcp.json",
          "/work/a/.mcp.json",
        ),
      );
      await act(async () => {
        fireEvent.click(await screen.findByRole("tab", { name: /项目级 MCP/ }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
      });

      // 同新增用例：设置页关闭后 pane 行重挂载，回放 snapshot 输入框才就绪
      replayHostSnapshot();

      // 提示词预填进 focused pane-1（编辑模板）；pane-2 不受影响
      await waitFor(() => {
        expect(paneInput("pane-1").textContent ?? "").toContain(
          "帮我编辑 MCP 服务器project-db",
        );
      });
      expect(paneInput("pane-2").textContent ?? "").not.toContain("帮我编辑");
      // 项目级配置文件在 pane-1 自己的右侧文件面板打开（file tab + openFile RPC）
      await waitFor(() => {
        expect(
          within(screen.getByTestId("desktop-pane-pane-1")).getByTestId(
            "file-pane",
          ),
        ).toBeInTheDocument();
      });
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "openFile",
          path: "/work/a/.mcp.json",
          host: "local",
        }),
      );
      // pane-2 未开任何文件面板
      expect(
        within(screen.getByTestId("desktop-pane-pane-2")).queryByTestId(
          "file-pane",
        ),
      ).not.toBeInTheDocument();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("单 pane 布局：编辑用户级 MCP → 提示词写入 pane-1 输入框 + pane-1 文件面板打开 mcp.json", async () => {
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1200, right: 1200 } as DOMRect);
    try {
      const vscode = createMockVscode();
      render(
        <ChatApp
          vscode={vscode as unknown as VsCodeApi}
          host={desktopHost()}
        />,
      );
      sendHostMessage(fixtures.authStatusResponse());

      await typeInPane("pane-1", "/mcp");
      sendHostMessage(
        fixtures.mcpServersResponse([
          {
            name: "github",
            config: {
              command: "npx",
              args: ["@modelcontextprotocol/server-github"],
            },
            scope: "user",
            status: "disconnected",
          },
        ]),
      );
      sendHostMessage(
        fixtures.mcpConfigPathsResponse(
          "~/.wave/mcp.json",
          "/work/a/.mcp.json",
        ),
      );
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name: /编辑/ }));
      });

      // 同新增用例：设置页关闭后 pane-1 chatContainer 重挂载（ChatApp 状态复位，
      // 输入框未就绪），回放 snapshot 后输入框才真正就绪、下行 prefill 才 loadDraft。
      replayHostSnapshot();

      await waitFor(() => {
        expect(paneInput("pane-1").textContent ?? "").toContain(
          "帮我编辑 MCP 服务器github",
        );
      });
      // 单分屏：配置文件在 pane-1 自己的文件面板打开
      await waitFor(() => {
        expect(
          within(screen.getByTestId("desktop-pane-pane-1")).getByTestId(
            "file-pane",
          ),
        ).toBeInTheDocument();
      });
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "openFile",
          path: "~/.wave/mcp.json",
          host: "local",
        }),
      );
    } finally {
      rectSpy.mockRestore();
    }
  });
});
