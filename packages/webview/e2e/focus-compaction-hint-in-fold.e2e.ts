import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 聚焦视图下，压缩进行中的临时块折进正在跑的那一轮（spec ui/focus-view.md
 * 「压缩块与通知行」）。
 *
 * 口径：压缩块按过程折叠 —— 它跟工具块一样属于这一轮，卡外不多一行。还没落地
 * 的临时块（「正在压缩对话」）同理：收起态只看得到进行态的卡头，展开这一轮才在
 * 卡内末尾看到它，而且它得跟卡内活动行走同一套几何（节点同一条竖线、标题同一
 * 条左基准线、线在自己身上收口）—— 真实摘要块落地时就地替换它，横纵都不跳。
 *
 * jsdom 用例只断言「它在卡内」（tests/webview/focusView.test.tsx），像素与
 * 伪元素样式只有真 Chromium 能验，所以这一层放在 e2e。
 */

function conversation(): Message[] {
  return [
    {
      id: "u1",
      role: "user",
      timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      blocks: [{ type: "text", content: "第一问：这个文件里有什么？" }],
    },
    {
      id: "a1",
      role: "assistant",
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 1)).toISOString(),
      blocks: [
        {
          type: "tool",
          id: "t1",
          name: "Read",
          stage: "end",
          parameters: JSON.stringify({ file_path: "/tmp/a.ts" }),
          shortResult: "30 lines",
          success: true,
        },
      ],
    } as unknown as Message,
  ];
}

test.describe("聚焦视图：压缩进行中的临时块", () => {
  test.use({ remotePage: true, viewport: { width: 390, height: 844 } });

  test("折进正在跑的那一轮：收起态不占卡外一行，展开后在卡内末尾且几何同款", async ({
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
    });
    await injector.updateMessages(conversation());
    await webviewPage.waitForTimeout(800);

    // 打开聚焦视图（这一端唯一的入口在「更多」菜单里）。
    await webviewPage.getByTestId("more-btn").click();
    await webviewPage.waitForTimeout(150);
    await webviewPage.getByTestId("more-menu-focus-view-on").click();
    await webviewPage.waitForTimeout(600);
    await expect(webviewPage.getByTestId("focus-fold")).toHaveCount(1);

    // 这一轮还在跑（宿主推的真信号），压缩在两次请求之间开始。
    await injector.startStreaming();
    await injector.simulateExtensionMessage("compactionStateChange", {
      isCompacting: true,
    });
    await webviewPage.waitForTimeout(400);

    // 收起态：卡外没有「正在压缩对话」那一行。
    await expect(webviewPage.getByTestId("compaction-hint")).toHaveCount(0);

    // 展开这一轮：临时块出现在卡内。
    await webviewPage.getByTestId("focus-fold-head").click();
    await expect(
      webviewPage.locator('[data-in-fold] [data-testid="compaction-hint"]'),
    ).toHaveCount(1);
    await expect(webviewPage.getByTestId("compaction-hint")).toHaveText(
      /正在压缩对话/,
    );

    // 几何：与上面那条卡内活动行同一条竖线、同一条左基准线，线在本行收口。
    const geometry = await webviewPage.evaluate(() => {
      const hint = document.querySelector(
        '[data-in-fold] [data-testid="compaction-hint"]',
      ) as HTMLElement;
      const row = hint.querySelector(".timeline-row") as HTMLElement;
      const rr = row.getBoundingClientRect();
      const before = getComputedStyle(row, "::before");
      const after = getComputedStyle(row, "::after");
      const title = row.querySelector(".reasoning-title") as HTMLElement;
      const cardRows = Array.from(
        document.querySelectorAll("[data-in-fold]"),
      ) as HTMLElement[];
      const prev = cardRows[cardRows.length - 2];
      const prevRow = prev.querySelector(".timeline-row") as HTMLElement;
      const pbefore = getComputedStyle(prevRow, "::before");
      const pafter = getComputedStyle(prevRow, "::after");
      const pr = prevRow.getBoundingClientRect();
      // 卡内正文的左基准线 = 行左缘 + 给节点让出的左内衬（两种宿主档同一个
      // 来源，所以这里不写死 20px）。
      const prevLeft =
        pr.left + parseFloat(getComputedStyle(prevRow).paddingLeft);
      return {
        rowCount: cardRows.length,
        dotDisplay: before.display,
        lineDisplay: after.display,
        lineHeight: after.height,
        dotCenterX:
          rr.left + parseFloat(before.left) + parseFloat(before.width) / 2,
        prevDotCenterX:
          pr.left + parseFloat(pbefore.left) + parseFloat(pbefore.width) / 2,
        titleLeft: title.getBoundingClientRect().left,
        prevLeft,
        prevLineDisplay: pafter.display,
      };
    });
    expect(geometry.rowCount).toBe(2);
    // 卡内行要画节点与竖线（卡外那套「不画」的规则不能漏进来）。
    expect(geometry.dotDisplay).not.toBe("none");
    expect(geometry.lineDisplay).not.toBe("none");
    // 收口在本行（这一轮卡内它是最末一条活动）：高度是节点中心那一档，
    // base 18px / 桌面端 21px。
    expect(["18px", "21px"]).toContain(geometry.lineHeight);
    expect(geometry.dotCenterX).toBeCloseTo(geometry.prevDotCenterX, 0);
    expect(geometry.titleLeft).toBeCloseTo(geometry.prevLeft, 0);
    expect(geometry.prevLineDisplay).not.toBe("none");
  });
});
