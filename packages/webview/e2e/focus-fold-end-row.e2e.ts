import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { waitForLayoutStable } from "./utils/settle.js";
import type { Message } from "wave-agent-sdk";

/**
 * 展开的卡末尾那条「收起」行（spec ui/focus-view.md 场景 4）。
 *
 * 长卡展开后能铺出好几屏，卡头被滚出视口，没有这一行就只能滚回顶部再点一次。
 * 判据三条：
 *
 * 1. 它只属于**展开态**：收起时列表里没有它。
 * 2. 它是这一组在列表里的**最后一行** —— 横排在全部卡内行之后、卡外答复之前
 *    （它不是卡的一部分，是虚拟列表里独立的一行，跟着滚、跟着被窗口化）。
 * 3. 点它收起这一组，并且焦点落回**同一张卡的卡头**：被点的那颗按钮下一帧就
 *    没了，焦点不能掉到 body（参考实现 Claude Code VS Code 扩展 2.1.333 同款）。
 */

const PARA =
  "这里是一段用来撑高卡内行高的中文正文，长度接近真实回答里的一段话，它会在常规列宽下折成好几行。";

/** 一轮：思考 + 六次工具调用 + 轮尾答复（卡内六条活动，够长到把卡头挤出视口）。 */
function turn(): Message[] {
  const ts = (n: number) =>
    new Date(Date.UTC(2026, 0, 1) + n * 60000).toISOString();
  const toolBlock = (i: number) => ({
    type: "tool" as const,
    stage: "end" as const,
    name: "Read",
    parameters: JSON.stringify({ file_path: "/tmp/f" + i + ".ts" }),
    shortResult: PARA,
    success: true,
  });
  return [
    {
      id: "u1",
      role: "user",
      timestamp: ts(0),
      blocks: [{ type: "text", content: "帮我把这几个文件都读一遍" }],
    } as unknown as Message,
    {
      id: "a1",
      role: "assistant",
      timestamp: ts(1),
      blocks: [
        { type: "reasoning", content: "先挨个读一遍，再统一回答。" },
        ...Array.from({ length: 6 }, (_, i) => toolBlock(i)),
        { type: "text", content: "六个文件都读完了，结论如下。" },
      ],
    } as unknown as Message,
  ];
}

test.describe("折叠卡末尾的收起行", () => {
  test.use({ viewport: { width: 760, height: 640 } });

  test("展开后卡末多一行「收起」：点它收起这一组，焦点回到卡头", async ({
    webviewPage,
  }) => {
    test.setTimeout(120000);
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
      viewMode: "focus",
    });
    // 视图开关随配置下发（setInitialState 里那一份不驱动视图模式）。
    await injector.simulateExtensionMessage("configurationResponse", {
      configurationData: { viewMode: "focus" },
    });
    await injector.updateMessages(turn());
    await injector.endStreaming();
    await waitForLayoutStable(webviewPage, { minWaitMs: 400 });

    const heads = webviewPage.locator('[data-testid="focus-fold-head"]');
    await expect(heads).toHaveCount(1);
    // 收起态：列表里没有这一行。
    await expect(
      webviewPage.locator('[data-testid="focus-fold-end"]'),
    ).toHaveCount(0);

    await heads.first().click();
    await expect(webviewPage.locator("[data-in-fold]").first()).toBeVisible();

    // 长卡：收起行在视口外，虚拟列表根本不挂它 —— 先滚到底（这正是这一行要
    // 解决的场景：卡头早被滚出视口）。
    await webviewPage.evaluate(() => {
      const c = document.getElementById("messagesContainer")!;
      c.scrollTop = c.scrollHeight;
    });
    await waitForLayoutStable(webviewPage, { minWaitMs: 300 });
    const end = webviewPage.locator('[data-testid="focus-fold-end"]');
    await expect(end).toHaveCount(1);
    // 读屏听得出收的是哪一组：文案与卡头同源（focusItems 的 foldLabel）。
    await expect(
      webviewPage.locator('[data-testid="focus-fold-end-head"]'),
    ).toHaveAttribute("aria-label", /^收起 .+/);

    // 缩进：这一行排在卡内行之后，文案左缘要跟卡内块的正文对齐 —— 卡内行是
    // 时间线行（正文右移到节点之后），「收起」本身没有节点，不跟着右移就会比
    // 上面每一行都更靠左。内衬两边取同一个变量，这里量的是实际渲染结果。
    const align = await webviewPage.evaluate(() => {
      const inner = document.querySelector("[data-in-fold]");
      const row = (
        inner?.classList.contains("timeline-row")
          ? inner
          : inner?.querySelector(".timeline-row")
      ) as HTMLElement | null;
      const label = document.querySelector(
        '[data-testid="focus-fold-end-head"] .focus-fold-label',
      ) as HTMLElement | null;
      if (!row || !label) return null;
      const rect = row.getBoundingClientRect();
      return {
        innerTextLeft:
          rect.left + parseFloat(getComputedStyle(row).paddingLeft),
        labelLeft: label.getBoundingClientRect().left,
      };
    });
    expect(align).not.toBeNull();
    expect(
      Math.abs(align!.labelLeft - align!.innerTextLeft),
    ).toBeLessThanOrEqual(1);

    // 位置：这一组在列表里的最后一行 —— 卡内每一行都在它前面。
    const order = await webviewPage.evaluate(() => {
      const indexOf = (el: Element | null) =>
        el ? Number((el as HTMLElement).dataset.index) : -1;
      const endRow = document.querySelector('[data-testid="focus-fold-end"]');
      const inner = Array.from(document.querySelectorAll("[data-in-fold]")).map(
        (el) => indexOf(el.closest("[data-virtual-key]")),
      );
      const headRow = document
        .querySelector('[data-testid="focus-fold-head"]')
        ?.closest("[data-virtual-key]");
      return {
        end: indexOf(endRow?.closest("[data-virtual-key]") ?? null),
        head: indexOf(headRow ?? null),
        inner,
      };
    });
    // 窗口里只挂了卡内末尾那几行（前几行已被滚出去），判据是「每一条卡内行
    // 都排在收起行之前」而不是条数。
    expect(order.inner.length).toBeGreaterThan(0);
    expect(order.end).toBeGreaterThan(order.head);
    for (const idx of order.inner) expect(order.end).toBeGreaterThan(idx);

    // 点它：收起这一组，并且焦点要落回同一张卡的卡头。
    await webviewPage.locator('[data-testid="focus-fold-end-head"]').click();
    await expect(webviewPage.locator("[data-in-fold]")).toHaveCount(0);
    await expect(
      webviewPage.locator('[data-testid="focus-fold-head"]'),
    ).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(() =>
        webviewPage.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          return (
            active?.getAttribute("data-testid") === "focus-fold-head" &&
            active.getAttribute("aria-expanded") === "false"
          );
        }),
      )
      .toBe(true);
  });
});
