/**
 * 保活结束后的反悔入口（spec desktop-keep-awake.md 故事 4 场景 5-7）：
 * host 推来一条 keepAwakeEnded 提示，两个按钮分别把「总开关」与「电池项」关掉，
 * X 只收起不改设置。
 *
 * 阈值、睡过不邀功、非自然结束不弹这些判定都在主进程（src/main/keepAwake.ts 的
 * stopBlocker），由 packages/desktop/tests/keepAwake.test.ts 覆盖；这里只验
 * webview 收到之后怎么呈现、点下去发出什么。
 */

import { describe, it, expect, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import { screen, within } from "@testing-library/react";
import { act, fireEvent, sendCommand } from "./test-utils";
import {
  bootDesktop,
  bootDesktopInSession,
  FIRST_USER_MESSAGE,
  lastSent,
  renderDesktopApp,
  resetHostTier,
  resetPanelState,
} from "./desktopHarness";

const DIR = "/Users/dev/projects/wave-agent";
const SESSION_ID = "session-keep-awake";

afterEach(() => {
  resetHostTier();
  resetPanelState();
  localStorage.clear();
});

/**
 * 起一个分屏，并把当前会话钉到 SESSION_ID。
 *
 * 必须让会话真的开始（带一条用户消息）：新对话页的顶栏是 absolute 浮层
 * （.chat-container--welcome > .chat-header，z-index 5），会把提示条盖住、
 * 点不到。真实场景里提示条只出现在跑过长任务的会话上，那里一定有消息。
 */
function setup() {
  const result = renderDesktopApp();
  bootDesktopInSession({ workdir: DIR });
  sendCommand("updateCurrentSession", {
    session: {
      id: SESSION_ID,
      title: "长任务",
      lastActiveAt: Date.now(),
    },
  });
  return result;
}

/** 在会话区敲一条 `/config`：整页设置页顶替会话区，pane 卸载、会话行不可见。 */
async function openSettingsViaConfig() {
  const input = await screen.findByTestId("message-input");
  input.focus();
  await act(async () => {
    input.textContent = "/config";
    const range = document.createRange();
    range.selectNodeContents(input);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.input(input, { data: "/config", inputType: "insertText" });
  });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("管理 CodeWave IDE 的界面、模型和基础行为。");
}

describe("保活结束提示条（spec desktop-keep-awake 故事 4）", () => {
  it("收到 keepAwakeEnded 后显示提示，带上保持的分钟数", () => {
    setup();
    sendCommand("keepAwakeEnded", { minutes: 12, sessionId: SESSION_ID });

    const banner = screen.getByTestId("keep-awake-banner");
    expect(banner.textContent).toContain("12 分钟");
    expect(banner.textContent).toContain("现在可以正常休眠了");
  });

  it("「不要再保持」关闭总开关并收起提示", async () => {
    const { vscode } = setup();
    sendCommand("keepAwakeEnded", { minutes: 12, sessionId: SESSION_ID });

    await userEvent.click(
      within(screen.getByTestId("keep-awake-banner")).getByRole("button", {
        name: "不要再保持",
      }),
    );

    // postToHost 会补上 paneId，所以只钉载荷里真正有意义的那一键。
    expect(lastSent(vscode, "setKeepAwakeSettings")).toMatchObject({
      command: "setKeepAwakeSettings",
      enabled: false,
    });
    expect(screen.queryByTestId("keep-awake-banner")).not.toBeInTheDocument();
  });

  it("「仅插电时保持」只关电池项", async () => {
    const { vscode } = setup();
    sendCommand("keepAwakeEnded", { minutes: 12, sessionId: SESSION_ID });

    await userEvent.click(
      within(screen.getByTestId("keep-awake-banner")).getByRole("button", {
        name: "仅插电时保持",
      }),
    );

    expect(lastSent(vscode, "setKeepAwakeSettings")).toMatchObject({
      command: "setKeepAwakeSettings",
      onBattery: false,
    });
  });

  it("关闭按钮不改任何设置，只收起提示", async () => {
    const { vscode } = setup();
    sendCommand("keepAwakeEnded", { minutes: 12, sessionId: SESSION_ID });

    await userEvent.click(
      within(screen.getByTestId("keep-awake-banner")).getByRole("button", {
        name: "关闭",
      }),
    );

    expect(lastSent(vscode, "setKeepAwakeSettings")).toBeUndefined();
    expect(screen.queryByTestId("keep-awake-banner")).not.toBeInTheDocument();
  });

  it("提示属于别的会话时不显示（不能让另一个分屏替它邀功）", () => {
    setup();
    sendCommand("keepAwakeEnded", {
      minutes: 12,
      sessionId: "another-session",
    });

    expect(screen.queryByTestId("keep-awake-banner")).not.toBeInTheDocument();
  });

  it("新对话页不显示（那一页的顶栏是浮层，会把提示条盖住）", () => {
    renderDesktopApp();
    bootDesktop({ workdir: DIR });
    sendCommand("keepAwakeEnded", { minutes: 30 });

    expect(screen.queryByTestId("keep-awake-banner")).not.toBeInTheDocument();
  });

  it("分屏时只在提示所属的那个分屏里显示一次", () => {
    renderDesktopApp();
    bootDesktopInSession({ workdir: DIR });
    sendCommand("desktopPanes", {
      panes: [
        {
          paneId: "pane-1",
          sessionId: "session-a",
          row: 0,
          host: "local",
          width: 600,
        },
        {
          paneId: "pane-2",
          sessionId: "session-b",
          row: 0,
          host: "local",
          width: 600,
        },
      ],
      focusedPaneId: "pane-1",
    });
    const seed = (paneId: string, sessionId: string) =>
      sendCommand("setInitialState", {
        messages: [FIRST_USER_MESSAGE],
        paneId,
        session: { id: sessionId, title: sessionId, lastActiveAt: Date.now() },
      });
    seed("pane-1", "session-a");
    seed("pane-2", "session-b");

    // 不带 sessionId：每块 pane 都「对得上」，只能让聚焦的那块持有。
    sendCommand("keepAwakeEnded", { minutes: 12 });

    // 同一句邀功不能在两个分屏里各弹一条（故事 4 场景 1）。
    expect(screen.getAllByTestId("keep-awake-banner")).toHaveLength(1);
  });

  it("设置页占满窗口时提示条不丢：root 用浮层代持", async () => {
    setup();
    await openSettingsViaConfig();

    sendCommand("keepAwakeEnded", { minutes: 12, sessionId: SESSION_ID });

    // 换个界面不该把这句邀功吃掉（故事 4 场景 1），所以它必须浮在设置页之上。
    expect(
      screen
        .getByTestId("keep-awake-banner")
        .closest(".keep-awake-banner-layer"),
    ).not.toBeNull();
  });

  it("host 没带 sessionId 时照常显示（会话已不在列表里也能告知）", () => {
    setup();
    sendCommand("keepAwakeEnded", { minutes: 30 });

    expect(screen.getByTestId("keep-awake-banner").textContent).toContain(
      "30 分钟",
    );
  });
});
