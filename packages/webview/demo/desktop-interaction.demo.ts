import { test } from "../e2e/utils/desktopTestHarness.js";
import { seedSidebarSessions } from "./sidebarSeed.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { MockDataGenerator } from "../e2e/fixtures/mockData.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

/**
 * Desktop interaction refinements (spec desktop-right-panel.md「右侧面板 · 一级 Tab 栏
 * 与实例语义」): screenshots for the multi-instance preview tabs (outer tab model) and
 * the fullscreen conversation column. The shared webview bundle must be rebuilt
 * first (node esbuild.config.mjs) or these shots capture the old UI.
 *
 * 侧边栏收起/展开与文件拖拽浮层的行为断言不在这里 —— 它们没有截图，由
 * `tests/webview/desktopApp.test.tsx` 与 `tests/webview/desktopDragUpload.test.tsx`
 * 在 jsdom 里覆盖。
 */
const DIR_A = "/Users/dev/projects/wave-agent";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

test.describe("Desktop interaction refinements", () => {
  test("multi-tab preview: a second localhost link opens another tab", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1100, height: 680 });
    await injector.simulateExtensionMessage("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A],
    });
    await injector.waitForChatAppReady();
    await seedSidebarSessions(injector, DIR_A, [
      { sessionId: "s-in-4", title: "搭建订单管理页原型", running: true },
      { sessionId: "s-in-5", title: "修复登录页样式问题", hasWorktree: true },
      { sessionId: "s-in-6", title: "排查构建产物样式丢失" },
    ]);
    await injector.simulateExtensionMessage("setInitialState", initialState);

    await injector.updateMessages([
      MockDataGenerator.createUserMessage(
        "帮我做一个订单管理页面的原型，先跑起来看看效果",
        "msg-u1",
      ),
      MockDataGenerator.createAssistantMessage(
        "已用 Vite 创建原型并启动开发服务器：主列表在 [http://localhost:5173](http://localhost:5173)，登录页在 [http://localhost:5173/login](http://localhost:5173/login)。点击可在右侧分别预览。",
        "msg-a1",
      ),
    ]);

    // First localhost link → the preview pane opens with one tab (tab 化：一级
    // tab 栏在面板顶部，跨所有面板类型）。
    const firstLink = webviewPage.locator('a[href="http://localhost:5173"]');
    await firstLink.waitFor({ state: "visible" });
    await firstLink.click();
    await webviewPage.getByTestId("preview-pane").waitFor({ state: "visible" });

    // Second localhost link → a second tab, selected.
    const secondLink = webviewPage.locator(
      'a[href="http://localhost:5173/login"]',
    );
    await secondLink.click();
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-preview-tabs.webp",
    );

    // Fullscreen (spec 预览面板全屏): the pane fills the content area and the
    // conversation column is hidden; Esc restores the layout. Preview guests
    // live in the keep-alive layer (spec desktop-right-panel.md「preview guest 跨会话
    // 保活」) — the shown one carries data-parked="false", the parked ones are
    // invisible but still mounted.
    await webviewPage.getByTestId("panel-fullscreen").click();
    // 对话列缩成底部居中的浮动对话框（需求八，spec desktop-preview.md 场景 8）。
    await webviewPage
      .locator(".desktop-chat-main")
      .waitFor({ state: "visible" });
    await webviewPage
      .locator(
        '.preview-guest[data-parked="false"] [data-testid="preview-pane"]',
      )
      .waitFor({ state: "visible" });
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-preview-fullscreen.webp",
    );
    await webviewPage.keyboard.press("Escape");
    await webviewPage
      .locator(".desktop-chat-main")
      .waitFor({ state: "visible" });
  });
});
