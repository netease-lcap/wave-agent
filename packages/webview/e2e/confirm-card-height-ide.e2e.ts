import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { ASK_USER_QUESTION_TOOL_NAME } from "wave-agent-sdk";

/**
 * 提问卡在插件端（VS Code / JetBrains 共用 ChatApp）也跟内容长高
 * （ask-user-tool.md「提问卡片高度跟内容、不再固定封顶」场景 2 / 4，
 * confirm-ui.md「确认卡长在消息流里」）。
 *
 * 卡片进消息流之后就不再有「弹窗可视高度」这个概念 —— 限制它的是列表本身：
 * 卡片跟着内容长，超高就由消息列表滚过去，卡内各区（选项区、按钮栏）不再
 * 互相截高。这条只能在真实浏览器里量（jsdom 不解析外部样式表）。
 */
const VIEWPORT = { width: 400, height: 600 };

const questions = [
  {
    question: "这一轮先做哪几件事？",
    options: Array.from({ length: 8 }, (_, i) => ({
      label: `候选项 ${i + 1}`,
      description: `第 ${i + 1} 件事的说明，够长能让选项行折行`,
    })),
    multiSelect: true,
  },
];

test("an over-long question card grows past the pane and is read by scrolling the list", async ({
  webviewPage,
}) => {
  await webviewPage.setViewportSize(VIEWPORT);
  const injector = new MessageInjector(webviewPage);
  await injector.simulateExtensionMessage("setInitialState", {
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
  });
  // 会话里得有内容：欢迎页那一档没有消息列表，卡片无处可挂；真实场景里提问卡
  // 是在一轮对话中弹出来的。
  await injector.updateMessages([
    {
      id: "msg-ide-h-u1",
      role: "user",
      timestamp: "2025-07-09T10:30:00.000Z",
      blocks: [{ type: "text", content: "这一轮先确认几件事。" }],
    },
  ]);
  await injector.simulateExtensionMessage("showConfirmation", {
    confirmationId: "ide-card-height",
    toolName: ASK_USER_QUESTION_TOOL_NAME,
    confirmationType: "需要确认",
    toolInput: { questions },
  });
  await webviewPage.waitForSelector(".confirmation-dialog");
  await webviewPage.waitForTimeout(150);

  const m = await webviewPage.evaluate(() => {
    const box = (sel: string) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        height: r.height,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      };
    };
    const container = document.getElementById(
      "messagesContainer",
    ) as HTMLElement;
    return {
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      card: box(".confirmation-dialog-inner"),
      list: box(".options-list"),
      container: {
        clientHeight: container.clientHeight,
        scrollHeight: container.scrollHeight,
      },
    };
  });

  expect(m.card).not.toBeNull();
  // 不封顶：卡片比面板还高（放开之前的收缩链会把它夹进面板高度里）。
  expect(m.card!.height).toBeGreaterThan(m.viewportHeight);
  // 卡内不滚：整张卡是列表里的一段内容，自己不自建滚动条。
  expect(m.card!.scrollHeight).toBe(m.card!.clientHeight);
  // 选项区也不截高：它不负责滚，八个选项都在这一屏内容里。
  expect(m.list!.clientHeight).toBeGreaterThan(0);
  expect(m.list!.scrollHeight).toBe(m.list!.clientHeight);
  // 放不下的高度由消息列表承担。
  expect(m.container.scrollHeight).toBeGreaterThan(m.container.clientHeight);
  // 横向不出面板（宽度仍受列表那一列约束）。
  expect(m.card!.right).toBeLessThanOrEqual(m.viewportWidth + 1);
  expect(m.card!.left).toBeGreaterThanOrEqual(-1);

  // 滚到底：底部三按钮进视口，够得着（卡片再高也不会有「够不着的按钮」）。
  await webviewPage.evaluate(() => {
    const container = document.getElementById(
      "messagesContainer",
    ) as HTMLElement;
    container.scrollTop = container.scrollHeight;
  });
  await expect(
    webviewPage.getByRole("button", { name: /提交回答/ }),
  ).toBeInViewport({ ratio: 1 });
});
