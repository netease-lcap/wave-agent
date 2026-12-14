import { test, expect } from "./utils/desktopTestHarness.js";
import type { Page } from "@playwright/test";
import { MessageInjector } from "./utils/messageInjector.js";

/**
 * 侧栏分组标题行尾的「新建对话」（spec `docs/specs/desktop/desktop-sessions.md`
 * 「侧栏分组标题上直接新建对话」）。
 *
 * 只有真实布局能量出场景 1 的判据：这颗按钮「悬停前不可见但已占住位置」——
 * 出现时目录名、省略号位置、展开箭头与主机标签都不得位移。jsdom 没有几何，那里
 * `toHaveStyle("opacity: 0")` 恒真，位移为 0 也恒真，所以这条守在 e2e。
 */

const DIR_A = "/Users/dev/projects/wave-agent";
const DIR_B = "/home/dev/projects/wave-docs";
const REMOTE = "wsl:Ubuntu-24.04";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

const treeSession = (sessionId: string, title: string) => ({
  sessionId,
  title,
  lastActiveAt: Date.now(),
  hasWorktree: false,
  running: false,
  waitingConfirmation: false,
});

const groupTestId = (host: string, workdir: string) =>
  `desktop-session-group-${host}:${workdir}`;

async function setup(webviewPage: Page) {
  const injector = new MessageInjector(webviewPage);
  await webviewPage.setViewportSize({ width: 1280, height: 800 });
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: DIR_A,
    recentWorkdirs: [DIR_A, DIR_B],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await injector.simulateExtensionMessage("desktopSessionTree", {
    groups: [
      {
        host: "local",
        workdir: DIR_A,
        sessions: [treeSession("s1", "会话一"), treeSession("s2", "会话二")],
      },
      {
        // 远端分组：主机标识（「 · 主机名」+ 终端图标）也在这行里，它同样不许
        // 被这颗按钮挤动。
        host: REMOTE,
        hostLabel: "Ubuntu-24.04 (WSL)",
        workdir: DIR_B,
        sessions: [treeSession("s3", "会话三")],
      },
    ],
  });
  return injector;
}

/** 组头一行里肉眼可见的几件东西的几何（目录名 / 展开箭头 / 主机标识 / 终端图标）。 */
async function headerGeometry(
  webviewPage: Page,
  host: string,
  workdir: string,
) {
  const group = webviewPage.getByTestId(groupTestId(host, workdir));
  const box = async (selector: string) => {
    const value = await group.locator(selector).boundingBox();
    expect(value, `${selector} 应当渲染出来`).not.toBeNull();
    return value;
  };
  return {
    name: await box(".desktop-session-group-name"),
    host: await box(".desktop-session-group-host"),
    hostIcon: await box(".desktop-session-group-host-icon"),
    chevron: await box(".desktop-session-group-chevron"),
  };
}

test.describe("Sidebar group header → new conversation", () => {
  test("悬停出按钮时不挤动目录名、箭头与主机标签", async ({ webviewPage }) => {
    await setup(webviewPage);
    const entry = webviewPage.getByTestId(
      `desktop-session-group-new-${REMOTE}:${DIR_B}`,
    );
    const titlebar = webviewPage
      .getByTestId(groupTestId(REMOTE, DIR_B))
      .locator(".desktop-session-group-titlebar");

    await expect(entry).toHaveCount(1);
    // 悬停前：不可见，但盒子已经占住位置。
    await expect(entry).toHaveCSS("opacity", "0");
    const before = await headerGeometry(webviewPage, REMOTE, DIR_B);

    await titlebar.hover();
    await expect(entry).toHaveCSS("opacity", "1");

    // 出现后这几件东西的盒子与悬停前逐项相同（位置和宽度都不许动）。
    expect(await headerGeometry(webviewPage, REMOTE, DIR_B)).toEqual(before);
  });

  test("行盒不撑出列表，悬停加号时图标一起提亮", async ({ webviewPage }) => {
    await setup(webviewPage);
    // 行容器是 <div>（不是 <button>），width:100% + 左右内衬必须收在 border-box
    // 里，否则整行比列表宽 16px：会话列表常驻横向滚动条、行尾按钮右缘被裁。
    await expect
      .poll(() =>
        webviewPage.evaluate(() => {
          const tree = document.querySelector(
            ".desktop-session-tree",
          ) as HTMLElement;
          return tree.scrollWidth - tree.clientWidth;
        }),
      )
      .toBe(0);

    // hover 底色在 titlebar 上，提亮家族也必须在 titlebar 上——否则鼠标停在「+」
    // 时整行只有图标停在静止档，出现「亮底 + 灰图标」的半高亮态。
    const group = webviewPage.getByTestId(groupTestId(REMOTE, DIR_B));
    const idle = await group
      .locator(".desktop-session-group-header svg")
      .first()
      .evaluate((node) => getComputedStyle(node).color);
    await webviewPage
      .getByTestId(`desktop-session-group-new-${REMOTE}:${DIR_B}`)
      .hover();
    await expect
      .poll(() =>
        group
          .locator(".desktop-session-group-header svg")
          .first()
          .evaluate((node) => getComputedStyle(node).color),
      )
      .not.toBe(idle);
  });

  test("点下去就在该分组的主机与目录起新会话", async ({ webviewPage }) => {
    const injector = await setup(webviewPage);
    const entry = webviewPage.getByTestId(
      `desktop-session-group-new-${REMOTE}:${DIR_B}`,
    );
    await injector.clearMessageLog();
    await entry.click();

    // 与「在目录选择器里选中该目录」同一条通路：host 必须一起带出去，
    // 否则远端分组的新会话会落到本机同名目录上（场景 6）。
    await expect
      .poll(async () =>
        (await injector.getMessagesSentToExtension()).filter(
          (message) => message.command === "desktopSelectRecentWorkdir",
        ),
      )
      .toContainEqual(
        expect.objectContaining({
          command: "desktopSelectRecentWorkdir",
          path: DIR_B,
          host: REMOTE,
        }),
      );
  });
});
