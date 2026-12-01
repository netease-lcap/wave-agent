import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";

/**
 * Regression e2e (real browser, desktop mode) — 对话信息栏「设置」卡里那两个就地
 * 编辑控件（模型 / 权限模式）的尺寸。
 *
 * 出处：卡里那两颗与输入框底栏共用同一份组件实现，尺寸却该是「一行里的值」那一档
 * （12px / 20px 行高，见 styles/sessionRailCards/settings.css）。底栏那套桌面档
 * （`[data-host="desktop"] .permission-mode-select` 14px / 32px 高 / 112px 宽，
 * host-desktop.css）在打包产物里**晚于**卡片样式加载、特异性又同分（都是 0,2,0），
 * 于是卡里那颗拿到了底栏尺寸 —— 用户 2026-12 走查：「设置卡里的权限下拉字号太大，
 * 非常不和谐」，实测 14px / 32px / 内衬 0 / 内容居中，把一行 13px 的行撑到 32 高。
 *
 * jsdom 里量不到（没有层叠），只有真浏览器能守住，所以放在 e2e。
 */

const DIR_A = "/Users/dev/projects/wave-agent";
const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "bypassPermissions",
};

test("rail 设置卡里的两个下拉与行同档，不吃底栏尺寸", async ({
  webviewPage,
}) => {
  await webviewPage.setViewportSize({ width: 1600, height: 900 });
  const injector = new MessageInjector(webviewPage);
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: DIR_A,
    recentWorkdirs: [DIR_A],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await injector.simulateExtensionMessage("desktopPanes", {
    panes: [{ paneId: "p1", sessionId: "s1", host: "local", row: 0 }],
    focusedPaneId: "p1",
  });
  await injector.simulateExtensionMessage("desktopSessionTree", {
    groups: [
      {
        workdir: DIR_A,
        sessions: [
          {
            sessionId: "s1",
            title: "s1",
            lastActiveAt: Date.now(),
            hasWorktree: false,
            running: false,
            waitingConfirmation: false,
          },
        ],
      },
    ],
  });
  await injector.simulateExtensionMessage("setInitialState", {
    ...initialState,
    paneId: "p1",
    session: { id: "s1" },
  });
  await injector.simulateExtensionMessage("updateMessages", {
    paneId: "p1",
    messages: [
      MockDataGenerator.createUserMessage("看看这个 bug", "u-p1"),
      MockDataGenerator.createAssistantMessage("我先读一下代码。", "a-s1"),
    ],
  });
  await injector.simulateExtensionMessage("configuredModels", {
    models: [{ name: "deepseek-flash", supportsVision: false }],
    currentModel: "deepseek-flash",
  });

  // 这一列默认收起（偏好默认关），顶栏那颗 ⓘ 是唯一入口。
  await webviewPage.getByTestId("rail-toggle-btn").click();
  await expect(webviewPage.getByTestId("session-rail")).toBeVisible();

  const geometry = (selector: string) =>
    webviewPage.locator(selector).evaluate((el) => {
      const cs = getComputedStyle(el as HTMLElement);
      const rect = (el as HTMLElement).getBoundingClientRect();
      return {
        fontSize: cs.fontSize,
        height: Math.round(rect.height),
        padding: cs.padding,
        justifyContent: cs.justifyContent,
      };
    });

  const permission = await geometry(
    '[data-testid="settings-row-1"] .permission-mode-select',
  );
  const model = await geometry(
    '[data-testid="settings-row-0"] .model-picker-trigger',
  );

  for (const control of [permission, model]) {
    // 12px = 卡里「值」那一列的字号档；20px 行高 + 上下 1px 透明描边 = 22。
    expect(control.fontSize).toBe("12px");
    expect(control.height).toBeLessThanOrEqual(24);
    expect(control.padding).toBe("0px 4px");
    expect(control.justifyContent).toBe("flex-start");
  }
});
