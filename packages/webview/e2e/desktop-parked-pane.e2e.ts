import { test, expect } from "./utils/desktopTestHarness.js";
import type { Page } from "@playwright/test";
import { MessageInjector } from "./utils/messageInjector.js";

const DIR_A = "/Users/dev/projects/wave-agent";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/**
 * 让位收起的分屏（spec `desktop/desktop-split-pane.md`「窗口变窄时分屏让位」）。
 *
 * 宿主靠 `desktopPanes.panes[].parked` 把「被布局收起来」告诉渲染端，渲染端不渲染
 * 它、也不给它留位置；宿主放回来时再补推一次会话快照。这两件事只能在真实布局里
 * 量：jsdom 没有几何，「不占位置」在那里恒真。
 */
test.describe("Desktop pane parking", () => {
  async function setup(webviewPage: Page) {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1280, height: 720 });
    await injector.simulateExtensionMessage("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A],
    });
    await injector.waitForChatAppReady();
    await injector.simulateExtensionMessage("setInitialState", initialState);
    return injector;
  }

  test("parked 的分屏不渲染也不占位置，宿主放回来后原样出现", async ({
    webviewPage,
  }) => {
    const injector = await setup(webviewPage);
    const rows = webviewPage.getByTestId("desktop-pane-rows");

    // 窗口变窄：宿主把右边的分屏收起来（会话、比例、所在行都还在宿主手里）。
    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [
        { paneId: "pane-1", sessionId: "sess-a1", width: 1, row: 0 },
        {
          paneId: "pane-2",
          sessionId: "sess-a2",
          width: 1,
          row: 0,
          parked: true,
        },
      ],
      focusedPaneId: "pane-1",
    });
    await injector.simulateExtensionMessage("setInitialState", {
      ...initialState,
      paneId: "pane-1",
    });

    await expect(webviewPage.getByTestId("desktop-pane-pane-1")).toBeVisible();
    await expect(webviewPage.getByTestId("desktop-pane-pane-2")).toHaveCount(0);
    // 收起后剩下的分屏铺满整行：它没有为看不见的那个留出位置。
    const rowsWidth = (await rows.boundingBox())!.width;
    const alone = (await webviewPage
      .getByTestId("desktop-pane-pane-1")
      .boundingBox())!;
    expect(alone.width).toBeGreaterThan(rowsWidth * 0.95);

    // 窗口变宽：宿主去掉 parked，两个分屏一人一半。
    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [
        { paneId: "pane-1", sessionId: "sess-a1", width: 0.5, row: 0 },
        { paneId: "pane-2", sessionId: "sess-a2", width: 0.5, row: 0 },
      ],
      focusedPaneId: "pane-1",
    });
    await injector.simulateExtensionMessage("setInitialState", {
      ...initialState,
      paneId: "pane-2",
    });

    await expect(webviewPage.getByTestId("desktop-pane-pane-2")).toBeVisible();
    const first = (await webviewPage
      .getByTestId("desktop-pane-pane-1")
      .boundingBox())!;
    const second = (await webviewPage
      .getByTestId("desktop-pane-pane-2")
      .boundingBox())!;
    expect(first.width).toBeGreaterThan(rowsWidth * 0.45);
    expect(first.width).toBeLessThan(rowsWidth * 0.55);
    expect(second.width).toBeGreaterThan(rowsWidth * 0.45);
    expect(second.width).toBeLessThan(rowsWidth * 0.55);
    // 放回来的分屏在右边（顺序原样，没有跳到前面）。
    expect(second.x).toBeGreaterThan(first.x);
  });

  test("只收起整行里的分屏时，行高与行数跟着可见布局走", async ({
    webviewPage,
  }) => {
    const injector = await setup(webviewPage);

    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [
        { paneId: "pane-1", sessionId: "sess-a1", width: 1, row: 0 },
        { paneId: "pane-2", sessionId: "sess-a2", width: 1, row: 1 },
      ],
      rowHeights: [0.5, 0.5],
      focusedPaneId: "pane-1",
    });
    await expect(webviewPage.getByTestId("desktop-pane-pane-2")).toBeVisible();
    await expect(
      webviewPage.getByTestId("desktop-row-separator"),
    ).toBeVisible();

    // 高度不足两行：宿主把底行收起来，行高比例也一起收回（界面只剩一行）。
    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [
        { paneId: "pane-1", sessionId: "sess-a1", width: 1, row: 0 },
        {
          paneId: "pane-2",
          sessionId: "sess-a2",
          width: 1,
          row: 1,
          parked: true,
        },
      ],
      focusedPaneId: "pane-1",
    });
    await expect(webviewPage.getByTestId("desktop-pane-pane-2")).toHaveCount(0);
    await expect(webviewPage.getByTestId("desktop-row-separator")).toHaveCount(
      0,
    );

    // 变高后放回来：两行与行分隔都回来。
    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [
        { paneId: "pane-1", sessionId: "sess-a1", width: 1, row: 0 },
        { paneId: "pane-2", sessionId: "sess-a2", width: 1, row: 1 },
      ],
      rowHeights: [0.5, 0.5],
      focusedPaneId: "pane-1",
    });
    await expect(webviewPage.getByTestId("desktop-pane-pane-2")).toBeVisible();
    await expect(
      webviewPage.getByTestId("desktop-row-separator"),
    ).toBeVisible();
  });
});
