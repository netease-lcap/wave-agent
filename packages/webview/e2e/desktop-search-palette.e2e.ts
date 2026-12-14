import { test, expect } from "./utils/desktopTestHarness.js";
import type { Page } from "@playwright/test";
import { MessageInjector } from "./utils/messageInjector.js";

/**
 * 桌面端搜索面板（spec desktop/desktop-search-palette.md）的接线回归。
 *
 * 单测（tests/webview/desktopSearchPalette.test.tsx）只钉面板自己的键盘与高亮；
 * 这里钉的是**它被接进 DesktopShell 之后**的那一段路：Ctrl+K 能不能唤出、回车
 * 之后发出去的是不是左栏同一个命令（openSettings 带 nav、desktopSelectSession
 * 带 workdir）。
 */

const DIR_A = "/Users/dev/projects/wave-agent";
const DIR_B = "/Users/dev/projects/payments-api";
const SESSION_A = "session-alpha";
const SESSION_B = "session-payments";

/** 一个已建立的分屏 + 两个工作目录下的两个对话。 */
async function setup(webviewPage: Page) {
  const injector = new MessageInjector(webviewPage);
  await webviewPage.setViewportSize({ width: 1280, height: 800 });
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: DIR_A,
    recentWorkdirs: [DIR_A],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", {
    messages: [],
    isStreaming: false,
    sessions: [],
    isAuthenticated: true,
    permissionMode: "default",
    paneId: "pane-1",
    session: { id: SESSION_A },
  });
  await injector.simulateExtensionMessage("desktopPanes", {
    panes: [{ paneId: "pane-1", sessionId: SESSION_A, host: "local", row: 0 }],
    focusedPaneId: "pane-1",
  });
  await injector.simulateExtensionMessage("desktopSessionTree", {
    groups: [
      {
        host: "local",
        workdir: DIR_A,
        sessions: [
          {
            sessionId: SESSION_A,
            title: "重构 agent 循环",
            lastActiveAt: Date.now(),
            hasWorktree: false,
          },
        ],
      },
      {
        host: "local",
        workdir: DIR_B,
        sessions: [
          {
            sessionId: SESSION_B,
            title: "排查支付回调",
            lastActiveAt: Date.now() - 3_600_000,
            hasWorktree: false,
          },
        ],
      },
    ],
  });
  return injector;
}

const palette = (page: Page) => page.getByTestId("desktop-search-palette");
const paletteInput = (page: Page) =>
  page.getByTestId("desktop-search-palette-input");
const row = (page: Page, attr: string, value: string) =>
  page.locator(
    `[data-testid="desktop-search-palette-row"][${attr}="${value}"]`,
  );

/** 整个会话里发出过的某条命令（e2e harness 把所有 webview→host 消息攒在 window.testMessages）。 */
async function posted(page: Page, command: string) {
  const messages = await page.evaluate(() => window.getTestMessages());
  return messages.filter((message) => message.command === command);
}

test("Ctrl+K 唤出面板、输入框拿到焦点，Esc 关闭", async ({ webviewPage }) => {
  await setup(webviewPage);
  await expect(palette(webviewPage)).toHaveCount(0);

  await webviewPage.keyboard.press("Control+k");
  await expect(palette(webviewPage)).toBeVisible();
  await expect(paletteInput(webviewPage)).toBeFocused();

  // 再按一次同一个快捷键也要关上——面板是开关，不是只能 Esc 退。
  await webviewPage.keyboard.press("Control+k");
  await expect(palette(webviewPage)).toHaveCount(0);

  await webviewPage.keyboard.press("Control+k");
  await expect(palette(webviewPage)).toBeVisible();
  await webviewPage.keyboard.press("Escape");
  await expect(palette(webviewPage)).toHaveCount(0);
});

// 桌面端点左栏「设置」同一条路径：设置页整页打开、按 nav 选中「MCP 服务」，
// 并发出 getConfiguration 拉配置（桌面端不发 openSettings —— 那是插件端把设置
// 放到编辑器区时用的，见 ChatApp 的 handleOpenSettings）。判据取用户可见落点，
// 不锚命令名，免得以后改了实现就假红。
// 左栏入口（故事 3 场景 9）：不认快捷键的人靠这颗按钮。它和 ⌘K 是同一个面板，
// 所以这里只钉「点开的就是那个浮层」，不重复默列表的内容。
test("点左栏「搜索」→ 打开同一个面板、输入框拿焦点", async ({
  webviewPage,
}) => {
  await setup(webviewPage);
  await expect(palette(webviewPage)).toHaveCount(0);

  await webviewPage.getByTestId("desktop-sidebar-search").click();
  await expect(palette(webviewPage)).toBeVisible();
  await expect(paletteInput(webviewPage)).toBeFocused();
});

test("搜「mcp」回车 → 打开设置页并选中「MCP 服务」", async ({
  webviewPage,
}) => {
  await setup(webviewPage);
  await webviewPage.keyboard.press("Control+k");
  await paletteInput(webviewPage).fill("mcp");

  const mcpRow = row(webviewPage, "data-action-key", "settings.mcp");
  await expect(mcpRow).toBeVisible();
  await webviewPage.keyboard.press("Enter");
  await expect(palette(webviewPage)).toHaveCount(0);

  await expect(webviewPage.locator(".settings-page")).toBeVisible();
  await expect(
    webviewPage.locator('.settings-nav-item[aria-current="page"]'),
  ).toHaveText("MCP 服务");
  expect(await posted(webviewPage, "getConfiguration")).toHaveLength(1);
});

test("搜目录名命中对话，回车 → desktopSelectSession 带该对话的 workdir", async ({
  webviewPage,
}) => {
  await setup(webviewPage);
  await webviewPage.keyboard.press("Control+k");
  // 标题是「排查支付回调」不含 payments——命中来自它所在目录 payments-api。
  await paletteInput(webviewPage).fill("payments");

  const sessionRow = row(webviewPage, "data-session-id", SESSION_B);
  await expect(sessionRow).toBeVisible();
  await webviewPage.keyboard.press("Enter");
  await expect(palette(webviewPage)).toHaveCount(0);

  const selects = await posted(webviewPage, "desktopSelectSession");
  expect(selects).toHaveLength(1);
  expect(selects[0]).toMatchObject({
    workdir: DIR_B,
    sessionId: SESSION_B,
  });
});

// ── 焦点跳转（spec 故事 4）────────────────────────────────────────────────────
// 这两条钉的是「面板关掉之后焦点到底在哪」：面板卸载时会把焦点还给唤出前的
// 元素，所以搬焦点的执行顺序错了这里会当场红（单测只验落点函数本身）。

test("搜「左栏」回车 → 焦点落到左栏当前对话那一行", async ({ webviewPage }) => {
  await setup(webviewPage);
  await webviewPage.keyboard.press("Control+k");
  await paletteInput(webviewPage).fill("左栏");

  const jumpRow = row(webviewPage, "data-action-key", "focusSidebar");
  await expect(jumpRow).toBeVisible();
  await webviewPage.keyboard.press("Enter");
  await expect(palette(webviewPage)).toHaveCount(0);

  await expect(
    webviewPage.getByTestId(`desktop-session-main-${SESSION_A}`),
  ).toBeFocused();
});

test("跳到左栏之后 ↑/↓ 接着在对话行之间移动", async ({ webviewPage }) => {
  await setup(webviewPage);
  await webviewPage.keyboard.press("Control+k");
  await paletteInput(webviewPage).fill("sidebar");
  await webviewPage.keyboard.press("Enter");
  await expect(
    webviewPage.getByTestId(`desktop-session-main-${SESSION_A}`),
  ).toBeFocused();

  // 用户的原话是「把焦点放到左栏，才能继续用上下键删某个对话」：跳完必须能接着走。
  await webviewPage.keyboard.press("ArrowDown");
  await expect(
    webviewPage.getByTestId(`desktop-session-main-${SESSION_B}`),
  ).toBeFocused();
});

test("搜「输入框」回车 → 焦点落到当前对话的输入框", async ({ webviewPage }) => {
  await setup(webviewPage);
  await webviewPage.keyboard.press("Control+k");
  await paletteInput(webviewPage).fill("输入框");

  const jumpRow = row(webviewPage, "data-action-key", "focusComposer");
  await expect(jumpRow).toBeVisible();
  await webviewPage.keyboard.press("Enter");
  await expect(palette(webviewPage)).toHaveCount(0);

  await expect(webviewPage.getByTestId("message-input")).toBeFocused();
});
