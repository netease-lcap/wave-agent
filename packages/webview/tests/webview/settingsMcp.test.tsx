import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  act,
  sendHostMessage,
  fixtures,
  createMockVscode,
} from "./test-utils";
import SettingsPage from "../../src/components/SettingsPage";
import { MCP_OAUTH_WAIT_TIMEOUT_MS } from "../../src/components/SettingsMcpServerRow";
import type { McpServerStatus } from "wave-agent-sdk/dist/types/index.js";

const userServer: McpServerStatus = {
  name: "github",
  config: { command: "npx", args: ["@modelcontextprotocol/server-github"] },
  scope: "user",
  status: "disconnected",
};

const projectServer: McpServerStatus = {
  name: "project-db",
  config: { url: "http://localhost:3400/mcp" },
  scope: "project",
  status: "connected",
  toolCount: 3,
};

const pluginServer: McpServerStatus = {
  name: "plugin-tools",
  config: { command: "echo", args: ["plugin"] },
  scope: "plugin",
  status: "connected",
  toolCount: 1,
};

function renderSettingsPage(
  vscode?: { postMessage: (msg: unknown) => void },
  props?: { onPrefillPrompt?: (prompt: string, openFile?: string) => void },
) {
  const mockVscode =
    vscode ||
    (createMockVscode() as unknown as { postMessage: (msg: unknown) => void });
  render(
    <SettingsPage
      configurationData={null}
      onClose={() => {}}
      userAgentsContent={null}
      projectAgentsContent={null}
      onLoadAgentsContent={() => {}}
      initialNav="mcp"
      vscode={mockVscode}
      workdir="/work/a"
      onPrefillPrompt={props?.onPrefillPrompt}
    />,
  );
  return { vscode: mockVscode };
}

describe("SettingsPage MCP 服务选项卡视图（用户/项目/插件 Tab）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("挂载时请求 getMcpServers + getMcpConfigPaths，并展示三个 Tab", async () => {
    const { vscode } = renderSettingsPage();

    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "getMcpServers",
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "getMcpConfigPaths",
    });

    sendHostMessage(
      fixtures.mcpServersResponse([userServer, projectServer, pluginServer]),
    );
    sendHostMessage(
      fixtures.mcpConfigPathsResponse("~/.wave/mcp.json", "/work/a/.mcp.json"),
    );

    expect(await screen.findByText("用户级 MCP")).toBeInTheDocument();
    expect(screen.getByText("项目级 MCP")).toBeInTheDocument();
    expect(screen.getByText("插件 MCP")).toBeInTheDocument();

    // 默认选中用户级 Tab：展示用户级服务器（command + args 拼接）
    expect(screen.getByText("github")).toBeInTheDocument();
    expect(
      screen.getByText("npx @modelcontextprotocol/server-github"),
    ).toBeInTheDocument();
  });

  it("项目级 Tab 平铺展示（+ 新增 MCP 服务）", async () => {
    renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([userServer, projectServer, pluginServer]),
    );
    sendHostMessage(
      fixtures.mcpConfigPathsResponse("~/.wave/mcp.json", "/work/a/.mcp.json"),
    );

    await act(async () => {
      fireEvent.click(await screen.findByText("项目级 MCP"));
    });
    expect(await screen.findByText("project-db")).toBeInTheDocument();
    expect(screen.getByText("http://localhost:3400/mcp")).toBeInTheDocument();
    // 单项目模型：平铺展示（无项目卡片名）+ 新增按钮
    expect(screen.queryByText("a")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /新增 MCP 服务/ }),
    ).toBeInTheDocument();
  });

  it("插件 MCP Tab 只读（无编辑/删除/新增）", async () => {
    renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([userServer, projectServer, pluginServer]),
    );

    await act(async () => {
      fireEvent.click(await screen.findByText("插件 MCP"));
    });
    expect(await screen.findByText("plugin-tools")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /删除/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /编辑/ }),
    ).not.toBeInTheDocument();
  });

  // 第二行是宿主实际要连的地址（spec ecosystem/mcp.md 设置页场景 6/7）。插件
  // 声明的 `${WAVE_PM_BASE_URL:-https://…}/mcp` 曾经被原样画成第二行，而同一个
  // 会话早已连上展开后的地址、工具也能用——用户看到只会以为配置写错了。
  const pluginUrlServer = (
    rawUrl: string,
    resolvedUrl: string,
    missingEnvVars?: string[],
  ): McpServerStatus => ({
    name: "wave-pm",
    rawConfig: { url: rawUrl },
    config: { url: resolvedUrl },
    scope: "plugin",
    status: "connected",
    toolCount: 9,
    missingEnvVars,
  });

  it("MCP 行展示展开后的地址（变量未设 → 用默认值），不是配置原文", async () => {
    renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([
        pluginUrlServer(
          "${WAVE_PM_BASE_URL:-https://wave-pm.example.com}/mcp",
          "https://wave-pm.example.com/mcp",
        ),
      ]),
    );

    await act(async () => {
      fireEvent.click(await screen.findByText("插件 MCP"));
    });

    expect(
      await screen.findByText("https://wave-pm.example.com/mcp"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "${WAVE_PM_BASE_URL:-https://wave-pm.example.com}/mcp",
      ),
    ).not.toBeInTheDocument();
    // 展开成功：不需要解释那一行。
    expect(screen.queryByText(/缺少环境变量/)).not.toBeInTheDocument();
  });

  it("MCP 行展示展开后的地址（变量已设 → 用设的值）", async () => {
    renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([
        pluginUrlServer(
          "${WAVE_PM_BASE_URL}/mcp",
          "https://wave-pm.codewave-test.163yun.com/mcp",
        ),
      ]),
    );

    await act(async () => {
      fireEvent.click(await screen.findByText("插件 MCP"));
    });

    expect(
      await screen.findByText("https://wave-pm.codewave-test.163yun.com/mcp"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("${WAVE_PM_BASE_URL}/mcp"),
    ).not.toBeInTheDocument();
  });

  it("变量缺失且无默认值时：地址保留原文，并有一行解释为什么", async () => {
    renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([
        pluginUrlServer("${WAVE_PM_BASE_URL}/mcp", "${WAVE_PM_BASE_URL}/mcp", [
          "WAVE_PM_BASE_URL",
        ]),
      ]),
    );

    await act(async () => {
      fireEvent.click(await screen.findByText("插件 MCP"));
    });

    // The placeholder is kept on purpose (never ""): it is what the host dialed.
    expect(
      await screen.findByText("${WAVE_PM_BASE_URL}/mcp"),
    ).toBeInTheDocument();
    // …but it never stands alone: name the variable and say where it goes.
    expect(
      screen.getByText(
        "缺少环境变量：WAVE_PM_BASE_URL（占位符未展开，可在 settings.json 的 env 里补上）",
      ),
    ).toBeInTheDocument();
  });

  it("「连接」→ connectMcpServer RPC；已连接显示「断开」", async () => {
    const { vscode } = renderSettingsPage();
    sendHostMessage(
      fixtures.mcpServersResponse([userServer, projectServer, pluginServer]),
    );

    const connectBtn = await screen.findByRole("button", { name: "连接" });
    await act(async () => {
      fireEvent.click(connectBtn);
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "connectMcpServer",
      serverName: "github",
    });

    // 已连接的服务器显示「断开」
    await act(async () => {
      fireEvent.click(screen.getByText("项目级 MCP"));
    });
    const disconnectBtn = await screen.findByRole("button", { name: "断开" });
    await act(async () => {
      fireEvent.click(disconnectBtn);
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "disconnectMcpServer",
      serverName: "project-db",
    });
  });

  it("「新增用户级 MCP 服务」→ onPrefillPrompt 预填提示词", async () => {
    const onPrefillPrompt = vi.fn();
    renderSettingsPage(undefined, { onPrefillPrompt });
    sendHostMessage(fixtures.mcpServersResponse([userServer]));

    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /新增用户级 MCP 服务/ }),
      );
    });

    expect(onPrefillPrompt).toHaveBeenCalledWith(
      expect.stringContaining("帮我配个用户级 MCP 服务器"),
    );
  });

  it("「编辑」→ 预填编辑提示词 + 附配置文件路径（桌面文件面板/IDE 打开用）", async () => {
    const onPrefillPrompt = vi.fn();
    const { vscode } = renderSettingsPage(undefined, { onPrefillPrompt });
    sendHostMessage(fixtures.mcpServersResponse([userServer, projectServer]));
    sendHostMessage(
      fixtures.mcpConfigPathsResponse("~/.wave/mcp.json", "/work/a/.mcp.json"),
    );

    // 用户级服务器 → 用户配置文件路径；视图不再自行发 openFile（由 host 据端侧
    // 决定打开去向：desktop 右侧文件面板 / IDE 自身编辑器）
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /编辑/ }));
    });
    expect(onPrefillPrompt).toHaveBeenCalledWith(
      expect.stringContaining("帮我编辑 MCP 服务器github"),
      "~/.wave/mcp.json",
    );
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "openFile" }),
    );

    // 项目级服务器 → 项目配置文件路径
    onPrefillPrompt.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByText("项目级 MCP"));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /编辑/ }));
    });
    expect(onPrefillPrompt).toHaveBeenCalledWith(
      expect.stringContaining("帮我编辑 MCP 服务器project-db"),
      "/work/a/.mcp.json",
    );
  });

  it("「编辑」host 未回带 mcpConfigPaths 时不传路径（不自造 `~`/相对路径）", async () => {
    // 宿主打开文件按 OS 绝对路径处理、无法展开 `~`：webview 自造 ~ 路径会让桌面
    // 右侧文件面板报「文件不存在：~/.wave/mcp.json」。
    const onPrefillPrompt = vi.fn();
    renderSettingsPage(undefined, { onPrefillPrompt });
    sendHostMessage(fixtures.mcpServersResponse([userServer]));

    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /编辑/ }));
    });

    expect(onPrefillPrompt).toHaveBeenCalledWith(
      expect.stringContaining("帮我编辑 MCP 服务器github"),
      undefined,
    );
  });

  it("「删除」→ 二次确认 → removeMcpServer RPC（含 scope）", async () => {
    const { vscode } = renderSettingsPage();
    sendHostMessage(fixtures.mcpServersResponse([userServer]));
    sendHostMessage(
      fixtures.mcpConfigPathsResponse("~/.wave/mcp.json", "/work/a/.mcp.json"),
    );

    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /删除/ }));
    });

    expect(
      await screen.findByText("删除 MCP 服务「github」"),
    ).toBeInTheDocument();

    // 取消不删除
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-dialog-cancel"));
    });
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "removeMcpServer" }),
    );

    // 再次打开并确认
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /删除/ }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId("confirm-dialog-confirm"));
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "removeMcpServer",
      scope: "user",
      serverName: "github",
    });
  });

  it("shows an empty state with a config-path hint", async () => {
    renderSettingsPage();
    sendHostMessage(fixtures.mcpServersResponse([]));
    expect(await screen.findByText("用户级 MCP暂无内容")).toBeInTheDocument();
    expect(
      screen.getByText("用户级配置存于 ~/.wave/mcp.json，全局可用"),
    ).toBeInTheDocument();
  });

  // Lazy dial (spec ecosystem/mcp.md 场景 10): a server nobody dialed still has
  // a tool list to show — from the local snapshot — and must say it is cached
  // instead of passing it off as a live connection.
  it("未拨号时用缓存快照展示工具数并标明来源", async () => {
    const cachedServer: McpServerStatus = {
      name: "weather",
      config: { command: "uvx", args: ["mcp-weather"] },
      scope: "user",
      status: "disconnected",
      toolsFromCache: [{ name: "get_forecast" }, { name: "get_alerts" }],
      toolsCachedAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
    };
    renderSettingsPage();
    sendHostMessage(fixtures.mcpServersResponse([cachedServer]));

    expect(await screen.findByText("weather")).toBeInTheDocument();
    expect(screen.getByText("2 tools")).toBeInTheDocument();
    expect(screen.getByText(/工具来自缓存/)).toBeInTheDocument();
    expect(screen.getByText(/上次连接/)).toBeInTheDocument();
    // Still disconnected — no "断开" affordance pretending it is live.
    expect(
      screen.queryByRole("button", { name: "断开" }),
    ).not.toBeInTheDocument();
  });

  // Needs authorization (spec ecosystem/mcp.md 场景 26): the dial was refused and
  // the SDK handed out an authorization URL, so the row must offer the one action
  // that helps and must not describe it as a failure.
  it("需要授权时显示「去授权」入口并交出授权地址", async () => {
    const authServer: McpServerStatus = {
      name: "plane",
      config: { url: "https://mcp.plane.so/http/mcp" },
      scope: "user",
      status: "error",
      error: "需要授权：打开授权页面完成登录后会自动连接",
      auth: {
        state: "required",
        url: "https://as.example.com/authorize?client_id=wave&state=abc",
      },
    };
    const brokenServer: McpServerStatus = {
      name: "broken",
      config: { url: "https://down.example.com/mcp" },
      scope: "user",
      status: "error",
      error: "连接被拒绝",
    };
    const { vscode } = renderSettingsPage();
    sendHostMessage(fixtures.mcpServersResponse([authServer, brokenServer]));

    expect(await screen.findByText("plane")).toBeInTheDocument();
    // 一句话，四处同一个来源（spec ecosystem/mcp.md 场景 28）：设置页这一行与
    // CLI 面板、侧栏「待授权」、工具报错说的是同一句。
    expect(
      screen.getByText("需要授权：打开授权页面完成登录后会自动连接"),
    ).toBeInTheDocument();
    // The error line is replaced, not duplicated in failure red.
    expect(
      screen.queryByText("需要授权：打开授权页面完成登录后会自动连接", {
        selector: ".mcp-server-error",
      }),
    ).not.toBeInTheDocument();

    // D6：域名第一次出现必须先问。授权地址来自服务器自己的配置（.mcp.json 可能
    // 是别人的仓库），不问就打开等于把浏览器标签页交给一个没人挑过的域。
    const authorize = screen.getByRole("button", { name: "去授权" });
    await act(async () => {
      fireEvent.click(authorize);
    });
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "openExternal" }),
    );
    expect(
      screen.getByText("打开 as.example.com 完成 plane 的授权？"),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "打开授权页面" }));
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "openExternal",
      url: "https://as.example.com/authorize?client_id=wave&state=abc",
    });
    // 同一域名再点一次不再问：确认过的域记在这条会话里。
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "去授权" }));
    });
    expect(
      screen.queryByText("打开 as.example.com 完成 plane 的授权？"),
    ).not.toBeInTheDocument();

    // A failure without an authorization URL keeps the plain error rendering and
    // offers no "authorize" entry.
    expect(screen.getByText("连接被拒绝")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "去授权" })).toHaveLength(1);
  });

  // 「本机开不出回调端口」不是服务器故障，也不是点一下就能好（spec ecosystem/mcp.md
  // 场景 18）：中性行说明下一步，且不给一个点了会以同样方式失败的「去授权」。
  it("本机无法完成授权时用中性行说明下一步，不给「去授权」", async () => {
    const unavailable =
      "本机无法启动 OAuth 回调端口（端口被占用，或被安全策略禁止监听），这台机器完成不了登录——不是服务器的问题。可以在 MCP 配置里用 oauth.callbackPort 指定一个可监听的端口，或改用静态 Authorization 头 / 预签发令牌。";
    const blockedServer: McpServerStatus = {
      name: "plane-blocked",
      config: { type: "http", url: "https://mcp.plane.so/http/mcp" },
      scope: "user",
      status: "error",
      error: unavailable,
      auth: { state: "unavailable", error: unavailable },
    };
    renderSettingsPage();
    sendHostMessage(fixtures.mcpServersResponse([blockedServer]));

    const line = await screen.findByText(/本机无法启动 OAuth 回调端口/);
    // 中性那一档（与「需要授权」同一行样式），不是红色错误行。
    expect(line.closest(".mcp-server-auth")).not.toBeNull();
    expect(line.closest(".mcp-server-error")).toBeNull();
    // 状态点也跟着换档：服务器没坏，是这台机器开不出回调端口，红色 ✗ 会把它
    // 说成故障（.mcp-status-auth 是「等一等 / 需要你」的提示色）。
    const icon = screen.getByTitle("本机无法完成授权");
    expect(icon.className).toContain("mcp-status-auth");
    expect(icon.className).not.toContain("mcp-status-error");
    expect(
      screen.queryByRole("button", { name: /去授权/ }),
    ).not.toBeInTheDocument();
  });

  // 授权交互的其余几条（spec ecosystem/mcp.md 场景 28）：重新授权解死锁、粘贴
  // 回调、清除授权、5 分钟转粘贴 —— 与 Claude Code 桌面端对齐的那一段。
  describe("授权交互", () => {
    const failedServer: McpServerStatus = {
      name: "plane",
      config: { url: "https://mcp.plane.so/http/mcp" },
      scope: "user",
      status: "error",
      auth: { state: "failed", error: "授权服务器拒绝了这次登录" },
    };

    it("授权失败时展开粘贴框，并给「重新授权」", async () => {
      const { vscode } = renderSettingsPage();
      sendHostMessage(fixtures.mcpServersResponse([failedServer]));

      expect(await screen.findByText("plane")).toBeInTheDocument();
      // 失败原因与粘贴框一起出现：唯一还能救回这次登录的就是浏览器手里那个 code。
      expect(
        screen.getByText("授权失败：授权服务器拒绝了这次登录"),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("粘贴授权回调地址")).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
      });
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "mcpReauthorize",
        serverName: "plane",
      });
    });

    it("粘贴回调地址交给宿主完成授权，非法值就地报错", async () => {
      const { vscode } = renderSettingsPage();
      sendHostMessage(fixtures.mcpServersResponse([failedServer]));

      const input = await screen.findByLabelText("粘贴授权回调地址");
      await act(async () => {
        fireEvent.change(input, { target: { value: "随便写点什么" } });
        fireEvent.click(screen.getByRole("button", { name: "完成授权" }));
      });
      // 失败态把这条校验理由接在「授权失败：」后面，所以按片段匹配。
      expect(screen.getByText(/这看起来不是一个地址/)).toBeInTheDocument();
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "mcpCompleteAuth" }),
      );

      const callback = "http://127.0.0.1:45123/callback?code=xyz789&state=abc";
      await act(async () => {
        fireEvent.change(input, { target: { value: callback } });
        fireEvent.click(screen.getByRole("button", { name: "完成授权" }));
      });
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "mcpCompleteAuth",
        serverName: "plane",
        value: callback,
      });
    });

    it("清除授权先确认，再交给宿主撤销并删除", async () => {
      const connected: McpServerStatus = {
        ...failedServer,
        status: "connected",
        toolCount: 4,
        auth: undefined,
      };
      const { vscode } = renderSettingsPage();
      sendHostMessage(fixtures.mcpServersResponse([connected]));

      await act(async () => {
        fireEvent.click(
          await screen.findByRole("button", { name: "清除授权" }),
        );
      });
      expect(
        screen.getByText("清除 MCP 服务「plane」的授权"),
      ).toBeInTheDocument();
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "mcpClearAuth" }),
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "确认清除" }));
      });
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "mcpClearAuth",
        serverName: "plane",
      });
    });

    it("等待超时后转成粘贴回调", async () => {
      vi.useFakeTimers();
      try {
        const pending: McpServerStatus = {
          ...failedServer,
          auth: {
            state: "required",
            url: "https://as.example.com/authorize?client_id=wave&state=abc",
          },
        };
        renderSettingsPage();
        sendHostMessage(fixtures.mcpServersResponse([pending]));

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "去授权" }));
        });
        // D6 的确认框另有用例覆盖，这里只把它点过去。
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "打开授权页面" }));
        });
        expect(
          screen.getByText("已打开浏览器，等待授权完成…"),
        ).toBeInTheDocument();

        await act(async () => {
          vi.advanceTimersByTime(MCP_OAUTH_WAIT_TIMEOUT_MS + 1000);
        });
        // 与 CC 桌面端同一句：请把浏览器最后停在的那条地址贴回来。
        expect(
          screen.getByText(/浏览器没有把 plane 的授权结果送回来/),
        ).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
