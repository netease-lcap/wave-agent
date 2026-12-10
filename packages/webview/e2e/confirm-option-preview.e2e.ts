import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";
import { ASK_USER_QUESTION_TOOL_NAME } from "wave-agent-sdk";

const WORKDIR = "/Users/dev/projects/wave-agent";

/**
 * AskUserQuestion 选项预览的分栏几何（ask-user-tool.md「选项预览与备注」）。
 *
 * 形态按容器宽 480px 分两档（抄 CC 桌面端的 `@[30rem]` 断点）：「窄档上下堆叠 /
 * 宽档左右并排」「预览面板独立滚动、不裁掉选项行」这两条只能量出来：jsdom 不解析
 * 外部样式表，grid / fr / overflow 一律量不到。单元测试断的是类名、结构与回传
 * 契约，几何断言落在这里。
 *
 * 宽度取两档：桌面大窗口与窄窗口。窄档弹窗容器约 467px，落在 480px 断点以下 ⇒
 * 堆叠档，也是早前「第二个选项被裁掉 33px」那个回归的现场（那一版的错因是按比例
 * 切高度，不是堆叠本身，所以这一档同时守「堆叠 + 不裁行」）。再窄下去是桌面壳
 * 自身布局崩掉（侧栏固定 238px），量的就不是预览的分栏了。
 */
const WIDE = { width: 1400, height: 900 };
const NARROW = { width: 760, height: 600 };

/** 堆叠 / 并排的断点：容器（.question-item）宽 480px = CC 的 30rem。 */
const BREAKPOINT = 480;

/** 选项区保底高度：桌面一个选项高（见 ConfirmationDialog.css 的 .options-list）。 */
const OPTION_MIN_HEIGHT = 40;

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 40 行长预览：超过任何一档视口能给的预览区高度，必定要内部滚动。 */
const LONG_PREVIEW = [
  "### 方案 A",
  "",
  ...Array.from({ length: 40 }, (_, i) => `- 第 ${i + 1} 行说明`),
].join("\n");

const SHORT_PREVIEW = [
  "### 方案 B",
  "",
  "```",
  "+--------+",
  "| 两栏 |",
  "+--------+",
  "```",
].join("\n");

const previewQuestions = [
  {
    question: "选哪个版式？",
    options: [
      { label: "方案 A", description: "纵向列表", preview: LONG_PREVIEW },
      { label: "方案 B", description: "两栏并排", preview: SHORT_PREVIEW },
    ],
    multiSelect: false,
  },
];

/**
 * 没包代码围栏的 ASCII 版式稿：三行、每行都有前导空格。
 * markdown 默认把单换行当软换行、把连续空格折叠 —— 那这块就会渲染成**一行**。
 * 用渲染后的行数（段落高度 ÷ 行高）验「预览按等宽排版、保留换行与缩进」。
 */
const ASCII_PREVIEW = [
  "  +--------+   +--------+",
  "  | 左栏   |   | 右栏   |",
  "  +--------+   +--------+",
].join("\n");

const asciiQuestions = [
  {
    question: "哪种对齐？",
    options: [
      { label: "等宽对齐", description: "保留缩进", preview: ASCII_PREVIEW },
      { label: "普通排版", description: "折叠空白", preview: "只有一行" },
    ],
    multiSelect: false,
  },
];

/**
 * 超宽 ASCII 稿：70 列，宽于并排档预览面板可用宽度（414px ÷ 约 7.2px ≈ 57 列）。
 * 段落里 `pre-wrap` 会把它每行折成两行（8 行 → 16 个视觉行）、框线直接断开；
 * 现在按 CC 口径 `white-space: pre`，超宽部分由预览面板横向滚。
 */
const WIDE_ASCII = [
  "+--------------------------------------------------------------+",
  "|  Wave Agent                                    [登录]  [设置] |",
  "+-----------------+--------------------------------------------+",
  "|  会话列表        |  聊天区                                     |",
  "|  - 今天          |  用户：帮我看看这个页面                       |",
  "|  - 昨天          |  AI：好的，我先读一下代码                     |",
  "|                 |                                            |",
  "+-----------------+--------------------------------------------+",
].join("\n");

const wideAsciiQuestions = [
  {
    question: "哪张线框图更接近？",
    options: [
      { label: "无围栏", description: "段落里的 ASCII", preview: WIDE_ASCII },
      {
        label: "围栏",
        description: "代码块里的 ASCII",
        preview: ["```", WIDE_ASCII, "```"].join("\n"),
      },
    ],
    multiSelect: false,
  },
];

type Geom = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
} | null;

/** 选项列 / 预览面板的几何快照（全部 getBoundingClientRect + 实量滚动量）。 */
async function measure(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const geom = (sel: string): Geom => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        width: r.width,
        height: r.height,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    };

    const list = geom(".options-list");
    const preview = geom("[data-testid='option-preview']");
    const firstOption = geom(".option-item");
    const previewEl = document.querySelector(
      "[data-testid='option-preview']",
    ) as HTMLElement | null;
    const listEl = document.querySelector(".options-list") as HTMLElement;
    const listBox = listEl.getBoundingClientRect();
    // 每个选项行是否**完整**落在列表盒内（早前堆叠档下第二个选项被裁掉半行，
    // 几何上就是 row.bottom 越过 list.bottom 33px）。容差给 1px：选项行高与
    // 容器高度都是分数，最近一像素的取整不算裁切（这一档没有滚动条）。
    const optionsFullyVisible = [
      ...document.querySelectorAll(".option-item"),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom <= listBox.bottom + 1 && r.top >= listBox.top - 1;
    });

    // 预览能不能滚到末尾：滚到底后看 scrollTop 是否真的前进了。
    let reachBottom = false;
    if (previewEl) {
      previewEl.scrollTop = previewEl.scrollHeight;
      reachBottom =
        previewEl.scrollTop + previewEl.clientHeight >=
        previewEl.scrollHeight - 1;
      previewEl.scrollTop = 0;
    }

    return {
      list,
      preview,
      firstOption,
      optionsFullyVisible,
      // 断点量的容器：.question-item（= 卡片内宽，CSS 里 container-type 挂它）
      container: geom(".question-item"),
      card: geom(".confirmation-dialog-inner"),
      actions: geom(".question-navigation"),
      reachBottom,
      previewText: previewEl?.textContent ?? "",
      otherVisible: !!document.querySelector(".other-option"),
    };
  });
}

async function openPreviewQuestion(
  page: import("@playwright/test").Page,
  confirmationId: string,
  questions: typeof previewQuestions = previewQuestions,
) {
  const injector = new MessageInjector(page);
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: WORKDIR,
    recentWorkdirs: [WORKDIR],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await expect(page.getByTestId("desktop-workdir")).toBeVisible();
  await injector.updateMessages([
    MockDataGenerator.createUserMessage(
      "这两个版式你更想要哪个？",
      "msg-pv-u1",
    ),
    MockDataGenerator.createAssistantMessage(
      "我把两种版式都画出来了，你对着看。",
      "msg-pv-a1",
    ),
  ]);
  await expect(page.locator(".message.assistant")).toBeVisible();

  await injector.simulateExtensionMessage("showConfirmation", {
    confirmationId,
    toolName: ASK_USER_QUESTION_TOOL_NAME,
    confirmationType: "需要确认",
    toolInput: { questions },
  });
  await page.waitForSelector(".confirmation-dialog");
  return injector;
}

test.describe("AskUserQuestion option preview", () => {
  test("sits beside the options when wide and stacks under them when narrow, without clipping an option", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(webviewPage, "preview-layout");

    const wide = await measure(webviewPage);
    expect(wide.list).not.toBeNull();
    expect(wide.preview).not.toBeNull();
    // 宽档（容器 ≥480px）：并排 —— 选项列整体在预览面板左侧，两栏都真的占面积
    expect(wide.container!.width).toBeGreaterThanOrEqual(BREAKPOINT);
    expect(wide.list!.right).toBeLessThanOrEqual(wide.preview!.left + 1);
    expect(wide.preview!.width).toBeGreaterThan(0);
    expect(wide.list!.clientHeight).toBeGreaterThanOrEqual(OPTION_MIN_HEIGHT);
    // 预览态也保留「其他」（答案通道），备注输入已移除。
    expect(wide.otherVisible).toBe(true);
    // 预览自己滚（面板高度被容器夹住），不许溢出盖到底部按钮栏上、也不许把
    // 弹窗撑破 —— 长预览按内容高度长出去时，正是这两条先坏。
    expect(wide.preview!.bottom).toBeLessThanOrEqual(wide.actions!.top);
    expect(wide.card!.scrollHeight).toBe(wide.card!.clientHeight);

    await webviewPage.setViewportSize(NARROW);
    // 改窗口尺寸会重排，等布局稳定再量
    await webviewPage.waitForTimeout(150);

    const narrow = await measure(webviewPage);
    expect(narrow.preview).not.toBeNull();
    // 窄档（容器 <480px）：上下堆叠，选项在上、预览在下（CC 桌面端同断点）
    expect(narrow.container!.width).toBeLessThan(BREAKPOINT);
    expect(narrow.preview!.top).toBeGreaterThanOrEqual(narrow.list!.bottom - 1);
    expect(narrow.preview!.width).toBeGreaterThan(0);
    expect(narrow.list!.clientHeight).toBeGreaterThanOrEqual(OPTION_MIN_HEIGHT);
    expect(narrow.preview!.bottom).toBeLessThanOrEqual(narrow.actions!.top);
    expect(narrow.card!.scrollHeight).toBe(narrow.card!.clientHeight);
    // 半行裁切是「按比例切高度」的产物（早前窄档选项区固定拿 45%，第二个选项的
    // 底部越过列表盒 33px，看着像被预览面板盖住）。堆叠档让选项列表走自然高度、
    // 超出 30vh 时在列表内部滚，但每一行都不被裁成半行：两个真实选项一屏内完整
    // 可见，第三行「其他」滚一下就到（预览面板也保留了自己那一份高度）。
    expect(narrow.optionsFullyVisible.slice(0, 2)).toEqual([true, true]);
  });

  test("scrolls the long preview on its own and keeps a whole option visible", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(webviewPage, "preview-scroll");

    const m = await measure(webviewPage);
    // 预览内容超出面板高度 → 真的可滚，且能滚到末尾
    expect(m.preview!.scrollHeight).toBeGreaterThan(m.preview!.clientHeight);
    expect(m.reachBottom).toBe(true);
    // 选项列没被长预览挤掉：仍有完整一行可点
    expect(m.list!.clientHeight).toBeGreaterThanOrEqual(OPTION_MIN_HEIGHT);
    expect(m.firstOption!.height).toBeGreaterThan(0);

    // 滚预览不该带动选项列（两个容器各滚各的）
    const independent = await webviewPage.evaluate(() => {
      const list = document.querySelector(".options-list") as HTMLElement;
      const preview = document.querySelector(
        "[data-testid='option-preview']",
      ) as HTMLElement;
      list.scrollTop = 0;
      preview.scrollTop = 40;
      preview.dispatchEvent(new Event("scroll"));
      return {
        listScrollTop: list.scrollTop,
        previewScrollTop: preview.scrollTop,
      };
    });
    expect(independent.previewScrollTop).toBeGreaterThan(0);
    expect(independent.listScrollTop).toBe(0);
  });

  test("switches the preview on focus or hover, before anything is selected", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(webviewPage, "preview-focus");

    const before = await measure(webviewPage);
    expect(before.previewText).toContain("方案 A");

    await webviewPage.locator('.option-item[data-option-index="1"]').focus();

    await expect
      .poll(async () => (await measure(webviewPage)).previewText)
      .toContain("方案 B");

    // 悬停同样切换（对齐 CC 桌面端：onFocus 与 onMouseEnter 同一个处理函数）
    await webviewPage.locator('.option-item[data-option-index="0"]').hover();
    await expect
      .poll(async () => (await measure(webviewPage)).previewText)
      .toContain("方案 A");

    // 只是焦点/悬停过去，选中状态没变（答案仍是空）
    const checked = await webviewPage.evaluate(
      () =>
        (
          document.querySelector(
            '.option-item[data-option-index="1"] input[type="radio"]',
          ) as HTMLInputElement
        ).checked,
    );
    expect(checked).toBe(false);
  });

  test("keeps the preview's line breaks and indentation, in a monospace box", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(webviewPage, "preview-ascii", asciiQuestions);

    const ascii = await webviewPage.evaluate(() => {
      const pane = document.querySelector(
        "[data-testid='option-preview']",
      ) as HTMLElement;
      const para = pane.querySelector(".option-preview-body p") as HTMLElement;
      const style = getComputedStyle(para);
      return {
        whiteSpace: style.whiteSpace,
        fontFamily: getComputedStyle(pane).fontFamily,
        // 行高与段落高度：换行被保住 ⇒ 3 行；被当软换行折叠 ⇒ 1 行。
        lineHeight: parseFloat(style.lineHeight),
        paraHeight: para.getBoundingClientRect().height,
        text: para.textContent ?? "",
      };
    });

    // 等宽：ASCII 稿的列位置才对得上（比例字体下 +----+ 的角就对不齐了）。
    expect(ascii.fontFamily).toMatch(/mono/i);
    // 换行与缩进保住、且超宽行不折回：三个源行渲染成三个视觉行
    // （`pre` 而不是 `pre-wrap` —— 后者会把超宽行折成两行，见「宽 ASCII 稿」用例）。
    expect(ascii.whiteSpace).toBe("pre");
    expect(ascii.paraHeight).toBeGreaterThan(ascii.lineHeight * 2.5);
    // 前导空格没被吞（缩进还在 ⇒ 三行宽度对得上）。
    expect(ascii.text).toContain("  | 左栏");
  });

  test("keeps a wide ASCII layout on one line and scrolls the panel, not the code block", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(
      webviewPage,
      "preview-wide-ascii",
      wideAsciiQuestions,
    );

    const sourceLines = WIDE_ASCII.split("\n").length;
    const probe = () =>
      webviewPage.evaluate(() => {
        const pane = document.querySelector(
          "[data-testid='option-preview']",
        ) as HTMLElement;
        const body = pane.querySelector(".option-preview-body") as HTMLElement;
        const para = body.querySelector("p");
        const pre = body.querySelector("pre");
        /** 视觉行数：把节点内容摊成矩形、按 top 去重（软换行会让它翻倍）。 */
        const visualLines = (el: Element | null) => {
          if (!el) return 0;
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set(
            [...range.getClientRects()].map((r) => Math.round(r.top)),
          ).size;
        };
        // 面板能不能真的横向滚：滚到最右看 scrollLeft 前进了多少。
        pane.scrollLeft = 0;
        pane.scrollLeft = 9999;
        const paneScrollX = pane.scrollLeft;
        pane.scrollLeft = 0;
        return {
          paneScrollWidth: pane.scrollWidth,
          paneClientWidth: pane.clientWidth,
          paneScrollX,
          paraLines: visualLines(para),
          paraScrollWidth: para?.scrollWidth ?? 0,
          paraClientWidth: para?.clientWidth ?? 0,
          preLines: visualLines(pre),
          preOverflowX: pre ? getComputedStyle(pre).overflowX : null,
        };
      });

    // 无围栏段落：8 行源码就是 8 个视觉行（pre-wrap 下是 16 行、框线断开）。
    const unfenced = await probe();
    expect(unfenced.paraLines).toBe(sourceLines);
    // 内容确实超宽 —— 否则上面那条行数断言什么都没验证到。
    expect(unfenced.paraScrollWidth).toBeGreaterThan(unfenced.paraClientWidth);
    // 超宽部分由面板横向滚，不裁掉。
    expect(unfenced.paneScrollWidth).toBeGreaterThan(unfenced.paneClientWidth);
    expect(unfenced.paneScrollX).toBeGreaterThan(0);

    // 围栏代码块：同样不折行，但**不在块内自滚** —— 横向滚动只有面板这一条轴。
    await webviewPage.locator('.option-item[data-option-index="1"]').focus();
    await expect.poll(async () => (await probe()).preLines).toBe(sourceLines);
    const fenced = await probe();
    expect(fenced.preOverflowX).toBe("visible");
    expect(fenced.paneScrollWidth).toBeGreaterThan(fenced.paneClientWidth);
    expect(fenced.paneScrollX).toBeGreaterThan(0);
  });

  test("sizes the preview panel from the longest preview, so switching options never resizes the card", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(WIDE);
    await openPreviewQuestion(webviewPage, "preview-height");

    /**
     * 预览面板的高度上限：行数（该题最长那条预览）× 18px 行高 + 20px 边框内衬，
     * 再夹视口比例（堆叠 35vh / 并排 40vh）。行数由组件写进 --preview-lines。
     */
    const lines = Number(
      await webviewPage.evaluate(() =>
        getComputedStyle(
          document.querySelector(
            "[data-testid='option-preview']",
          ) as HTMLElement,
        ).getPropertyValue("--preview-lines"),
      ),
    );
    expect(lines).toBeGreaterThan(40);
    const capOf = (viewport: { height: number }, ratio: number) =>
      Math.min(lines * 18 + 20, viewport.height * ratio);

    // 40 行长预览在焦点上：面板停在上限处、内容在面板内滚。
    const longFocus = await measure(webviewPage);
    expect(longFocus.previewText).toContain("方案 A");
    expect(longFocus.preview!.height).toBeLessThanOrEqual(capOf(WIDE, 0.4) + 1);
    expect(longFocus.preview!.scrollHeight).toBeGreaterThan(
      longFocus.preview!.clientHeight,
    );
    // 卡片跟内容走：高度就是「题干 + 选项 + 有上限的面板 + 底部按钮栏」，
    // 不出现卡内滚动（旧封顶 `min(70vh, 560px)` 会把它钉住并让卡内滚起来）。
    expect(longFocus.card!.scrollHeight).toBe(longFocus.card!.clientHeight);
    expect(longFocus.preview!.bottom).toBeLessThanOrEqual(
      longFocus.actions!.top,
    );

    // 焦点切到只有几行的短预览：上限按**整题最长那条**算，所以面板高度不变、
    // 卡片也不变 —— 长 → 短预览不会让整张卡片突然塌下去（spec 场景 2）。
    await webviewPage.locator('.option-item[data-option-index="1"]').focus();
    await expect
      .poll(async () => (await measure(webviewPage)).previewText)
      .toContain("方案 B");
    const shortFocus = await measure(webviewPage);
    expect(shortFocus.preview!.height).toBeCloseTo(
      longFocus.preview!.height,
      0,
    );
    expect(shortFocus.card!.height).toBeCloseTo(longFocus.card!.height, 0);
    expect(shortFocus.preview!.bottom).toBeLessThanOrEqual(
      shortFocus.actions!.top,
    );

    // 堆叠档同一套口径：面板仍被同一上限夹住，换选项高度同样不变，选项一行都不裁。
    await webviewPage.setViewportSize(NARROW);
    await webviewPage.waitForTimeout(150);
    await webviewPage.locator('.option-item[data-option-index="0"]').focus();
    await expect
      .poll(async () => (await measure(webviewPage)).previewText)
      .toContain("方案 A");
    const stackedLong = await measure(webviewPage);
    expect(stackedLong.preview!.height).toBeLessThanOrEqual(
      capOf(NARROW, 0.35) + 1,
    );
    expect(stackedLong.optionsFullyVisible.slice(0, 2)).toEqual([true, true]);
    expect(stackedLong.preview!.bottom).toBeLessThanOrEqual(
      stackedLong.actions!.top,
    );

    await webviewPage.locator('.option-item[data-option-index="1"]').focus();
    await expect
      .poll(async () => (await measure(webviewPage)).previewText)
      .toContain("方案 B");
    const stackedShort = await measure(webviewPage);
    expect(stackedShort.preview!.height).toBeCloseTo(
      stackedLong.preview!.height,
      0,
    );
    expect(stackedShort.optionsFullyVisible.slice(0, 2)).toEqual([true, true]);
    expect(stackedShort.preview!.bottom).toBeLessThanOrEqual(
      stackedShort.actions!.top,
    );
  });
});
