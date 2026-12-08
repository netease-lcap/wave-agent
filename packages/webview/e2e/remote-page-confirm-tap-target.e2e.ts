import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";
import { ASK_USER_QUESTION_TOOL_NAME, type Message } from "wave-agent-sdk";
import type { Page } from "@playwright/test";

/**
 * 提问弹窗右上角两枚图标（折叠选项 / 关闭）在手机档要「按手指给足」（spec
 * remote-web.md 场景 27 第三族，整屏约束是场景 14 那条）。
 *
 * 这两枚按钮绝对定位在卡片右上角，放大后会往下压住第一道内容、往左压住标题 ——
 * 几何只能在真实浏览器里量：jsdom 不解析样式表，也没有 40px 的命中盒。数值口径
 * 见 remote-page.css 手机档。
 *
 * 原先这条住在 `demo/web-end.demo.ts`（出图管道），但 demo 只该截图、不写断言，
 * 而这条没有任何截图，唯一产出就是这些断言，所以整条搬到这里。
 */

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
});

/** 远控页宿主身份（harness 造的是插件端页面，这两样要自己补）。 */
async function bootstrap(webviewPage: Page) {
  await webviewPage.evaluate(() => {
    Object.assign(window, { waveRemotePage: true });
    document.documentElement.dataset.remotePage = "1";
    document.documentElement.dataset.theme = "dark";
  });
}

const conversation: Message[] = [
  MockDataGenerator.createUserMessage(
    "登录页在小屏幕上按钮错位了，先看看是什么原因",
    "msg-web-u1",
  ),
  MockDataGenerator.createAssistantMessage(
    "登录表单在 375px 下用的是两列布局，容器宽度不够导致按钮被挤出。我先改成断点内单列。",
    "msg-web-a1",
  ),
];

test("提问弹窗右上角两枚图标按手指给足", async ({ webviewPage }) => {
  const injector = new MessageInjector(webviewPage);
  await bootstrap(webviewPage);
  await injector.simulateExtensionMessage("setInitialState", {
    messages: [],
    isStreaming: false,
    sessions: [],
    isAuthenticated: true,
    permissionMode: "default",
    workdir: "/Users/dev/projects/wave-agent",
  });
  await injector.waitForChatAppReady();
  await injector.updateMessages(conversation);
  await injector.simulateExtensionMessage("showConfirmation", {
    confirmationId: "web-confirm-ask",
    toolName: ASK_USER_QUESTION_TOOL_NAME,
    confirmationType: "需要确认",
    toolInput: {
      questions: [
        {
          question: "登录页的断点定在哪一档？",
          options: [
            { label: "375", description: "按 iPhone SE 起" },
            { label: "480", description: "覆盖主流小屏" },
          ],
          multiSelect: false,
        },
      ],
    },
  });
  await expect(webviewPage.locator(".confirmation-dialog")).toBeVisible();
  await expect(
    webviewPage.getByTestId("confirmation-collapse-toggle"),
  ).toBeVisible();

  const geom = await webviewPage.evaluate(() => {
    const box = (sel: string) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        w: r.width,
        h: r.height,
      };
    };
    const glyph = (sel: string) =>
      document.querySelector(sel)?.getBoundingClientRect().width ?? 0;
    return {
      collapse: box(".confirmation-collapse-btn"),
      close: box(".confirmation-close-btn"),
      title: box(".confirmation-title"),
      row: box(".confirmation-header-top"),
      next: box(".ask-user-questions") ?? box(".confirmation-command"),
      chevronGlyph: glyph(".confirmation-collapse-chevron"),
      closeGlyph: glyph(".confirmation-close-btn-icon"),
      gap: getComputedStyle(
        document.querySelector(".confirmation-header-actions")!,
      ).gap,
      scroll: document.documentElement.scrollHeight,
      viewport: document.documentElement.clientHeight,
    };
  });

  // 一枚按钮 40×40，字形 20，两枚之间 8。
  expect([geom.collapse!.w, geom.collapse!.h]).toEqual([40, 40]);
  expect([geom.close!.w, geom.close!.h]).toEqual([40, 40]);
  expect(geom.chevronGlyph).toBe(20);
  expect(geom.closeGlyph).toBe(20);
  expect(geom.gap).toBe("8px");
  // 两枚之间真的有 8px 空档（不是热区相贴）。
  expect(geom.close!.left - geom.collapse!.right).toBe(8);
  // 让位：标题行装得下按钮，标题本身不伸到按钮组底下。
  expect(geom.row!.h).toBe(40);
  expect(geom.title!.right).toBeLessThan(geom.collapse!.left);
  // 不放大的竖向溢出：按钮组不越过标题行去压第一道内容。
  expect(geom.collapse!.bottom).toBeLessThanOrEqual(geom.row!.bottom);
  expect(geom.next!.top).toBeGreaterThanOrEqual(geom.row!.bottom);
  // 场景 14 的整屏约束仍成立。
  expect(geom.scroll).toBe(geom.viewport);
});
