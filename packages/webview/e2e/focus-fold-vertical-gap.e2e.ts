import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 聚焦视图里，折叠卡头的**上下缝要一样宽**。
 *
 * 报障（2026-12-04）：截图上卡头夹在两段正文之间，上方那条缝明显比下方紧。
 * 原因是行与行之间的节奏由每个正文行自己的 `padding-top: 10px` 承担
 * （Message.css 的 `.timeline-row`，那是给时间线节点让位的内衬），而卡头不是
 * `.timeline-row`、只有 4px 内衬 —— 于是「正文 → 卡头」约 8px、「卡头 → 正文」约 18px。
 * 修法在 FocusFoldRow.css：卡头的上内衬直接跟正文行同一档（上 10 / 下 0），不再
 * 自带一套上下各 4px —— 这样它两侧的缝和「正文与正文之间」是同一个数，不需要按
 * 行类型另补，轮间留白（用户消息 → 卡头）也跟着回到普通视图那一档。
 *
 * 这里断言的就是卡头两侧的墨迹缝相等（墨迹 = 文字实际占的像素，不是盒子的边，
 * 盒子的边看不见）。用真浏览器量：jsdom 不解析样式表。
 *
 * ⚠️ 加载的是 dist 产物 CSS：改过样式先跑 `pnpm -F wave-webview build`。
 */

function build(): Message[] {
  const ts = (n: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  return [
    {
      id: "u1",
      role: "user",
      timestamp: ts(0),
      blocks: [{ type: "text", content: "跑一下测试。" }],
    },
    // 三段「过程 + 答复」：中间那张卡的上下都挨着正文行，正好是报障的形态。
    ...[1, 2, 3].flatMap((n) => [
      {
        id: "a" + n + "-tool",
        role: "assistant",
        timestamp: ts(n * 2 - 1),
        blocks: [
          {
            type: "tool",
            stage: "end",
            name: "Read",
            parameters: JSON.stringify({ file_path: "/tmp/a" + n + ".ts" }),
            shortResult: "30 lines",
            success: true,
          },
        ],
      },
      {
        id: "a" + n + "-text",
        role: "assistant",
        timestamp: ts(n * 2),
        blocks: [{ type: "text", content: "第 " + n + " 段答复。" }],
      },
    ]),
  ] as unknown as Message[];
}

test.use({
  // 只借远控页把开关挂进「更多」菜单（设置页那一份在别的宿主窗口里）；
  // 手机档的样式在量之前就从 <html> 上摘掉了，见下面。
  remotePage: true,
  viewport: { width: 1440, height: 900 },
});

test("卡头上方与下方的墨迹缝一样宽", async ({ webviewPage }) => {
  // 桌面档的几何（卡头 14/22、正文行 padding-top 10）。data-host 决定档位样式；
  // 远控页标记只用来让「更多」菜单里出现聚焦视图开关（那一页没有设置页），
  // 量之前摘掉，免得手机档的覆写混进来。
  await webviewPage.evaluate(() => {
    document.documentElement.setAttribute("data-host", "desktop");
    document.documentElement.removeAttribute("data-remote-page");
  });

  const injector = new MessageInjector(webviewPage);
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
  });
  // 这一轮必须**还在跑**：结算后中间的叙述会被折进整轮卡、只留末段文本在卡外
  // （spec ui/focus-view.md 场景 2），「卡头上下都挨着正文行」这种形态只存在于
  // 进行中的一轮里。这里量的是卡头自身的内衬节奏，与卡在哪一侧贴着正文无关。
  //
  // 进行态由两个信号共同决定：运行时 isStreaming，以及末条活动消息**看起来还
  // 没写完**（末段文本仍是 streaming、或者还有没结束的工具）。
  const messages = build();
  (
    messages[messages.length - 1].blocks as { stage?: "streaming" | "end" }[]
  )[0].stage = "streaming";
  await injector.updateMessages(messages);
  await injector.startStreaming();

  await webviewPage.getByTestId("more-btn").click();
  await webviewPage.getByTestId("more-menu-focus-view-on").click();
  await expect(webviewPage.getByTestId("focus-fold-head")).toHaveCount(3);

  const gaps = await webviewPage.evaluate(() => {
    const inkOf = (el: Element) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rects = [];
      let node;
      while ((node = walker.nextNode())) {
        if (!(node.textContent ?? "").trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of Array.from(range.getClientRects())) {
          if (r.width > 0 && r.height > 0) rects.push(r);
        }
      }
      if (!rects.length) return null;
      return {
        top: Math.min(...rects.map((r) => r.top)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
      };
    };
    const seq = Array.from(document.querySelectorAll(".virtual-row")).map(
      (row) => {
        const head = row.querySelector('[data-testid="focus-fold-head"]');
        const target = head ?? row.querySelector("[data-message-id]") ?? row;
        return {
          kind: head ? "fold" : "message",
          ink: inkOf(target),
          // 用户消息没有 .timeline-row（那一行的内衬只给助手行），量它的缝会
          // 量到轮间留白那一档，不是这张卡头两侧的节奏。
          assistantRow: row.querySelector(".timeline-row") !== null,
        };
      },
    );
    const out = [];
    for (let i = 1; i < seq.length - 1; i++) {
      const prev = seq[i - 1];
      const cur = seq[i];
      const next = seq[i + 1];
      if (cur.kind !== "fold" || !cur.ink) continue;
      if (!prev.assistantRow || !next.assistantRow) continue;
      if (!prev.ink || !next.ink) continue;
      out.push({
        above: cur.ink.top - prev.ink.bottom,
        below: next.ink.top - cur.ink.bottom,
      });
    }
    return out;
  });

  expect(gaps.length).toBe(2);
  for (const g of gaps) {
    // 亚像素取整会差 1px 以内，不值得为此写死绝对值 —— 判据是「两侧一样宽」。
    expect(Math.abs(g.above - g.below)).toBeLessThanOrEqual(1);
  }
});
