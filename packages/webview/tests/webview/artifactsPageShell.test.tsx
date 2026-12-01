/**
 * 创作集整页与桌面壳的接线（spec desktop/desktop-artifacts.md 场景 1/9）：
 * 侧边栏入口 → 整页替换会话区（侧栏保留、当前对话不销毁）、入口高亮、返回
 * 回到会话视图、再次点击入口关闭、与插件市场/活动看板互斥。
 */

import { describe, it, expect } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import React from "react";
import { DesktopApp } from "../../src/components/DesktopApp";
import { createMockVscode, sendCommand } from "./test-utils";

/** 已登录企业账号的账户快照（宿主 webview-ready 时就推这一份）。 */
const signedInAccount = {
  isAuthenticated: true,
  credential: { kind: "sso" },
  user: { id: "user-1", email: "alice@example.com" },
};

/** 只配了自定义网关、没登录企业账号（创作集入口同样不出现，场景 14）。 */
const gatewayOnlyAccount = {
  isAuthenticated: false,
  credential: { kind: "gateway", gateway: { host: "api.example.com" } },
  user: null,
};

/**
 * 启动到桌面壳就绪。`account === null` 表示宿主还没推账户快照——那是握手前
 * 的一瞬，创作集入口同样不出现（场景 14）。
 */
function renderReady(
  account: Record<string, unknown> | null = signedInAccount,
) {
  const vscode = createMockVscode();
  render(<DesktopApp vscode={vscode} />);
  sendCommand("desktopWorkdirState", {
    workdir: "/work/a",
    recentWorkdirs: ["/work/a"],
  });
  sendCommand("setInitialState", { messages: [] });
  if (account) sendCommand("desktopAccountInfo", account);
  sendCommand("desktopSessionTree", {
    groups: [
      {
        host: "local",
        workdir: "/work/a",
        sessions: [
          {
            sessionId: "s1",
            title: "chat one",
            lastActiveAt: Date.now(),
            hasWorktree: false,
          },
        ],
      },
    ],
  });
  sendCommand("desktopPanes", {
    panes: [{ paneId: "pane-1", sessionId: "s1", host: "local", row: 0 }],
    focusedPaneId: "pane-1",
  });
  return vscode;
}

describe("创作集整页（侧边栏入口）", () => {
  it("点入口打开整页：侧栏保留、当前对话仍选中，返回后回到会话视图", () => {
    renderReady();
    const entry = screen.getByTestId("desktop-artifacts");

    fireEvent.click(entry);
    expect(screen.getByTestId("artifacts-page")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
    expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    expect(entry).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("desktop-session-item-s1").className).toContain(
      "desktop-session-item--current",
    );

    fireEvent.click(screen.getByTestId("artifacts-back"));
    expect(screen.queryByTestId("artifacts-page")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-container")).toBeInTheDocument();
    expect(entry).not.toHaveAttribute("aria-pressed", "true");
  });

  it("再次点击入口关闭整页（开关语义）", () => {
    renderReady();
    const entry = screen.getByTestId("desktop-artifacts");

    fireEvent.click(entry);
    expect(screen.getByTestId("artifacts-page")).toBeInTheDocument();
    fireEvent.click(entry);
    expect(screen.queryByTestId("artifacts-page")).not.toBeInTheDocument();
  });

  it("打开创作集只拉一次列表：切会话不重新拉取（场景 9）", async () => {
    const vscode = renderReady();
    fireEvent.click(screen.getByTestId("desktop-artifacts"));

    const listCalls = () =>
      vscode.postMessage.mock.calls.filter(
        ([msg]) => msg.command === "desktopArtifactsList",
      ).length;
    expect(listCalls()).toBe(1);

    await act(async () => {
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              {
                sessionId: "s1",
                title: "chat one",
                lastActiveAt: Date.now(),
                hasWorktree: false,
              },
              {
                sessionId: "s2",
                title: "chat two",
                lastActiveAt: Date.now(),
                hasWorktree: false,
              },
            ],
          },
        ],
      });
    });

    // 页面保持打开（整页与当前会话无关），也不因快照更新重拉
    expect(screen.getByTestId("artifacts-page")).toBeInTheDocument();
    expect(listCalls()).toBe(1);
  });

  it("选模板 → 请求宿主把提示词预填进当前会话", () => {
    const vscode = renderReady();
    fireEvent.click(screen.getByTestId("desktop-artifacts"));
    fireEvent.click(screen.getByTestId("artifacts-new"));
    fireEvent.click(screen.getByTestId("artifacts-template-game"));

    expect(vscode.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "desktopArtifactsNewFromTemplate",
        prompt: expect.stringContaining("帮我做一个网页小游戏"),
      }),
    );
    // 模板正文后面固定带发布节奏收尾（spec「模板新建直达对话页」场景 3）。
    const sent = vscode.postMessage.mock.calls.find(
      ([msg]) => msg.command === "desktopArtifactsNewFromTemplate",
    )?.[0] as { prompt: string };
    expect(
      sent.prompt.endsWith(
        "先在本地做好；每次生成结束后，都给我「继续调整」和「发布为创作（artifact）」两个选项让我选：选「继续调整」就按我的意见改，选「发布为创作（artifact）」才发布，不要自己直接发布。",
      ),
    ).toBe(true);
    // 选完模板回到会话视图；提示词由宿主预填进当前会话的输入框（不新开会话）。
    expect(screen.queryByTestId("artifacts-page")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-container")).toBeInTheDocument();
  });
});

describe("创作集入口跟随登录态（场景 14）", () => {
  it("未登录企业账号时侧栏没有入口，其它入口与会话列表照旧", () => {
    renderReady({
      isAuthenticated: false,
      credential: { kind: "none" },
      user: null,
    });
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();
    // 少的是那一个入口，不是整行：插件市场与会话行照旧在。
    expect(screen.getByTestId("desktop-plugin-market")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-session-item-s1")).toBeInTheDocument();
  });

  it("只配了自定义网关、没登录企业账号时同样没有入口", () => {
    renderReady(gatewayOnlyAccount);
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();
  });

  it("宿主还没推账户快照时不出现（不闪一个点不开的入口）", () => {
    renderReady(null);
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();
  });

  it("登录后出现；退出登录后立刻消失，正开着的整页回到会话视图", async () => {
    renderReady({
      isAuthenticated: false,
      credential: { kind: "none" },
      user: null,
    });
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();

    await act(async () => {
      sendCommand("desktopAccountInfo", signedInAccount);
    });
    fireEvent.click(screen.getByTestId("desktop-artifacts"));
    expect(screen.getByTestId("artifacts-page")).toBeInTheDocument();

    // 退出登录的确定性信号：入口与整页在同一帧收回，不等宿主随后推的账户快照。
    await act(async () => {
      sendCommand("logoutResponse", { success: true });
    });
    expect(screen.queryByTestId("artifacts-page")).not.toBeInTheDocument();
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-container")).toBeInTheDocument();
  });

  it("账户快照改判为未登录（token 失效 / 换账号）也收回整页", async () => {
    renderReady();
    fireEvent.click(screen.getByTestId("desktop-artifacts"));
    expect(screen.getByTestId("artifacts-page")).toBeInTheDocument();

    await act(async () => {
      sendCommand("desktopAccountInfo", {
        isAuthenticated: false,
        credential: { kind: "none" },
        user: null,
      });
    });
    expect(screen.queryByTestId("artifacts-page")).not.toBeInTheDocument();
    expect(screen.queryByTestId("desktop-artifacts")).not.toBeInTheDocument();
  });
});
