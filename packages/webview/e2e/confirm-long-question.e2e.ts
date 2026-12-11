import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";
import { ASK_USER_QUESTION_TOOL_NAME } from "wave-agent-sdk";

const WORKDIR = "/Users/dev/projects/wave-agent";

/**
 * 题干超长时整张卡按内容长高（ask-user-tool.md「提问卡片高度跟内容、不再固定封顶」
 * 场景 7）：题干完整展开、自己不出滚动条，选项区仍在题干下方，放不下的高度由
 * 消息列表滚动承担。
 *
 * 几何只能在真实浏览器里量：jsdom 不解析外部样式表，max-height / 溢出 /
 * 滚动位置一律量不到。
 *
 * 视口取三档：窄栏（插件端侧栏宽度）、小屏笔记本高度、大窗口。
 */
const VIEWPORTS = [
  { width: 400, height: 600 },
  { width: 900, height: 520 },
  { width: 1400, height: 900 },
];

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 题干此前的封顶高度（桌面 6 行 × 22px，见 ask-user-tool.md 的沿革）。 */
const OLD_CHIP_CAP = 132;
/** 选项区保底一行（桌面一个选项高，见 ConfirmationDialog.css 的 .options-list）。 */
const OPTION_MIN_HEIGHT = 40;

const longQuestion =
  "这一轮我想先确认一件事再动手：" +
  "我们的确认弹窗里题干本身有时候字数很多，".repeat(6) +
  "比如一次要交代背景、约束、期望产出和不要做的事，".repeat(6) +
  "这种时候弹窗里题干会占掉很大一块高度，".repeat(6) +
  "我想知道现在选项区还剩多少空间、能不能正常看到并点选。".repeat(6);

const options = [
  { label: "选项一", description: "第一条描述" },
  { label: "选项二", description: "第二条描述" },
  { label: "选项三", description: "第三条描述" },
  { label: "选项四", description: "第四条描述" },
];

const longQuestions = [
  { question: longQuestion, options, multiSelect: false },
  { question: `第二个问题：${longQuestion}`, options, multiSelect: false },
];

/** 题干 / 选项区的几何快照（全部 getBoundingClientRect + scrollHeight 实量）。 */
async function measure(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const geom = (sel: string) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    };

    const chipEl = document.querySelector(
      ".question-header-chip",
    ) as HTMLElement | null;

    return {
      chip: geom(".question-header-chip"),
      list: geom(".options-list"),
      firstOption: geom(".option-item"),
      body: geom(".confirmation-body"),
      chipText: chipEl?.textContent?.trim() ?? "",
    };
  });
}

async function openDesktop(page: import("@playwright/test").Page) {
  const injector = new MessageInjector(page);
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: WORKDIR,
    recentWorkdirs: [WORKDIR],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await expect(page.getByTestId("desktop-workdir")).toBeVisible();
  await injector.updateMessages([
    MockDataGenerator.createUserMessage("这一轮先确认几件事。", "msg-long-u1"),
    MockDataGenerator.createAssistantMessage(
      "好的，我把问题列出来。".repeat(6),
      "msg-long-a1",
    ),
  ]);
  await expect(page.locator(".message.assistant")).toBeVisible();
  return injector;
}

test.describe("AskUserQuestion long question", () => {
  test("a long question renders in full and scrolls the message list, not itself", async ({
    webviewPage,
  }) => {
    const injector = await openDesktop(webviewPage);
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "long-question-1",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "需要确认",
      toolInput: { questions: longQuestions },
    });
    await webviewPage.waitForSelector(".confirmation-dialog");

    for (const viewport of VIEWPORTS) {
      await webviewPage.setViewportSize(viewport);
      // 窗口尺寸变化会改排版（行数、选项区高度），等布局稳定再量。
      await webviewPage.waitForTimeout(150);
      const m = await measure(webviewPage);
      const label = `${viewport.width}x${viewport.height}`;

      expect(m.chip, label).not.toBeNull();
      expect(m.list, label).not.toBeNull();
      // 题干内容完整
      expect(m.chipText, label).toBe(longQuestion);
      // 不封顶：题干高度超过此前的 6 行上限，且不出题干内滚动条
      expect(m.chip!.clientHeight, label).toBeGreaterThan(OLD_CHIP_CAP);
      expect(m.chip!.scrollHeight, label).toBe(m.chip!.clientHeight);
      // 选项区仍在题干下方、自己也不滚（所有选项一次可见，高度交给列表）
      expect(m.list!.top, label).toBeGreaterThanOrEqual(m.chip!.bottom);
      expect(m.list!.clientHeight, label).toBeGreaterThanOrEqual(
        OPTION_MIN_HEIGHT,
      );
      expect(m.list!.scrollHeight, label).toBe(m.list!.clientHeight);
    }
  });

  test("a tiny viewport puts the overflow on the message list, never an overlapping or empty options area", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize({ width: 400, height: 300 });
    const injector = await openDesktop(webviewPage);
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "long-question-tiny",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "需要确认",
      toolInput: { questions: longQuestions },
    });
    await webviewPage.waitForSelector(".confirmation-dialog");

    const m = await measure(webviewPage);
    // 不重叠：选项区仍在题干下方
    expect(m.list!.top).toBeGreaterThanOrEqual(m.chip!.bottom);
    // 选项区拿到自己需要的高度、不被压扁（不是零高度、也不自建滚动条：
    // 卡片进消息流之后「放不下」由列表承担，卡内各区不再互相截高）。
    expect(m.list!.clientHeight).toBeGreaterThanOrEqual(OPTION_MIN_HEIGHT);
    expect(m.list!.scrollHeight).toBe(m.list!.clientHeight);
    // 放不下的高度由消息列表承担。
    const container = await webviewPage.evaluate(() => {
      const el = document.getElementById("messagesContainer") as HTMLElement;
      return { clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
    });
    expect(container.scrollHeight).toBeGreaterThan(container.clientHeight);
  });

  test("switching questions replaces the question text", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize({ width: 900, height: 520 });
    const injector = await openDesktop(webviewPage);
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "long-question-3",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "需要确认",
      toolInput: { questions: longQuestions },
    });
    await webviewPage.waitForSelector(".confirmation-dialog");

    const before = await measure(webviewPage);
    expect(before.chipText).toBe(longQuestion);

    await webviewPage.getByRole("button", { name: "下一个" }).click();

    const after = await measure(webviewPage);
    expect(after.chipText).not.toBe(before.chipText);
    expect(after.chipText.startsWith("第二个问题")).toBe(true);
  });
});
