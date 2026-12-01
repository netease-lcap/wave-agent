import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { waitForLayoutStable } from "./utils/settle.js";
import type { Message } from "wave-agent-sdk";

/**
 * 流式中收起折叠卡，上方内容不许跳。
 *
 * 针对的是「点卡的卡头收起时整屏上下抖一下」：收起让卡头那一行的
 * `padding-bottom` 从 0 变成轮末留白（29），如果这块留白混在行的实测高度里，
 * 账本要等 ResizeObserver 下一帧才追上 —— 中间那一帧 spacer 比真实内容少 29px，
 * 浏览器把 `scrollTop` 夹到这个偏小的 max 上并画出去，下一帧钉底再拉回来。
 * 逐帧采样能抓到「行整体位移 29 再回位」。判据是**被点那张卡的卡头以及它上方
 * 的行，在屏幕上不许动**（位移 ≤ 1px）：
 *
 * - 展开/收起的语义就是「卡头原地不动、卡内内容往下长」。卡头之下的行本来就该
 *   整体挪一段（实测一次 56px），所以它们不参与判定。
 * - 采样的那一秒里**内容必须静止**：还在流式追加的话，钉底跟随每帧都会把上面的
 *   行推走，那是跟随、不是抖动，混在一起就分不清了。所以先长出一截尾巴再停下
 *   追加（`isStreaming` 仍为真，最后一张卡还是进行态的卡）。
 *
 * 这条判据同时盖住两类回归：账本算错让上方的行挪位（`pads` 混进实测高度那次），
 * 以及卡头一点就有人去动视口（钉底跟随 / 夹取 / 程序性落位 —— 屏幕上看到的就是
 * 「整屏抖一下」）。
 */

const PARA =
  "这里是一段用于撑高行高的中文正文，长度接近真实回答里的一段话，它会在手机列宽下折成好几行，而估算器并不知道列宽是多少。";

function buildTurns(turns: number): Message[] {
  const out: Message[] = [];
  let n = 0;
  const ts = () => new Date(Date.UTC(2026, 0, 1) + n++ * 60000).toISOString();
  for (let t = 0; t < turns; t++) {
    out.push({
      id: "u" + t,
      role: "user",
      timestamp: ts(),
      blocks: [
        { type: "text", content: "第 " + t + " 个问题：帮我看下这个文件" },
      ],
    } as unknown as Message);
    out.push({
      id: "a" + t + "-1",
      role: "assistant",
      timestamp: ts(),
      blocks: [
        { type: "reasoning", content: "先看看这个文件。" },
        {
          type: "text",
          content: Array.from({ length: 3 }, () => PARA).join("\n\n"),
        },
        {
          type: "tool",
          stage: "end",
          name: "Read",
          parameters: JSON.stringify({ file_path: "/tmp/a.ts" }),
          shortResult: "30 lines",
          success: true,
        },
      ],
    } as unknown as Message);
    out.push({
      id: "a" + t + "-2",
      role: "assistant",
      timestamp: ts(),
      blocks: [
        {
          type: "text",
          content:
            "回答 " +
            t +
            "：\n\n" +
            Array.from({ length: 2 }, () => PARA).join("\n\n"),
        },
      ],
    } as unknown as Message);
  }
  return out;
}

/** 正在生成的那一轮：第 i 步追加一条活动，模拟流式增长。 */
function streamingTail(step: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < step; i++) {
    out.push({
      id: "s" + i,
      role: "assistant",
      timestamp: new Date(Date.UTC(2026, 1, 1) + i * 1000).toISOString(),
      blocks: [
        {
          type: "text",
          content: Array.from({ length: 2 }, () => PARA).join("\n\n"),
        },
        {
          type: "tool",
          stage: "end",
          name: "Read",
          parameters: JSON.stringify({ file_path: "/tmp/b" + i + ".ts" }),
          shortResult: "30 lines",
          success: true,
        },
      ],
    } as unknown as Message);
  }
  return out;
}

type Frame = {
  t: number;
  st: number;
  sh: number;
  /** 被点那张卡的卡头行的视口位置（不在视口内时为 null）。 */
  head: number | null;
  rows: Record<string, number>;
};

test.describe("折叠卡收起不抖动", () => {
  test.use({
    remotePage: true,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });

  test("流式中点最后一张卡的卡头收起，上方内容不跳", async ({
    webviewPage,
  }) => {
    test.setTimeout(180000);
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
    });
    const history = buildTurns(30);
    await injector.updateMessages(history);
    await injector.endStreaming();
    await waitForLayoutStable(webviewPage, { minWaitMs: 400 });
    await webviewPage.getByTestId("more-btn").click();
    // 菜单项出现即可点：Playwright 的 actionability 自己会等它稳定。
    await webviewPage.getByTestId("more-menu-focus-view-on").click();
    await waitForLayoutStable(webviewPage, { minWaitMs: 400 });

    // 进入流式：先长出一截尾巴（列表全程钉底跟着长），再**停下追加**。采样的
    // 那一秒里内容必须静止 —— 还在长的话钉底每帧都会把上面的行推走，那是跟随、
    // 不是抖动，混在一起就分不清了。`isStreaming` 保持为真：最后一张卡仍是进行
    // 态的卡，卡头也停在原地不动。
    await injector.startStreaming();
    for (let step = 1; step <= 20; step++) {
      await injector.updateMessages([...history, ...streamingTail(step)]);
      await webviewPage.waitForTimeout(120);
    }
    await webviewPage.waitForTimeout(600);

    // 最后一张卡（正在生成的那一轮）：先滚进视口中间，再用**真实触控 tap**。
    // `element.click()` 不走触摸事件分支，抓不到手机上走的那条路。
    const lastCardKey = () =>
      webviewPage.evaluate(() => {
        const heads = Array.from(
          document.querySelectorAll('[data-testid="focus-fold-head"]'),
        ) as HTMLElement[];
        const target = heads[heads.length - 1];
        if (!target) return null;
        const c = document.getElementById("messagesContainer")!;
        const r = target.getBoundingClientRect();
        if (r.top < 120 || r.bottom > 640) c.scrollTop += r.top - 360;
        return (
          target
            .closest("[data-virtual-key]")
            ?.getAttribute("data-virtual-key") ?? null
        );
      });
    /**
     * 点开/收起最后一张卡的卡头，走**真实触控 tap**（`element.click()` 不走触摸
     * 事件分支，抓不到手机上那条路）。
     *
     * 每次点之前重新确认「这个点此刻确实落在卡头上」（`elementFromPoint`）：坐标
     * 取到 tap 落地之间隔了一次往返，点空时 `touchstart` 的 target 会是 HTML 根
     * 元素。点完校验状态真的翻过来，没翻就再点一次。这里**不滚动** —— 采样窗口
     * 里任何一次滚动都会污染判据（视口一动，卡头在屏幕上就动了）。
     */
    const tapHead = async (key: string, wantExpanded: boolean) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const aim = await webviewPage.evaluate((k) => {
          const expanded =
            document.querySelectorAll(
              '[data-testid="focus-fold-head"][aria-expanded="true"]',
            ).length > 0;
          const el = document.querySelector(
            '[data-virtual-key="' + k + '"] [data-testid="focus-fold-head"]',
          ) as HTMLElement | null;
          if (!el) return { expanded, x: -1, y: -1, hit: false };
          const r = el.getBoundingClientRect();
          const x = Math.round(r.left + r.width / 2);
          const y = Math.round(r.top + r.height / 2);
          const under = document.elementFromPoint(x, y) as HTMLElement | null;
          return {
            expanded,
            x,
            y,
            hit: !!under && !!under.closest('[data-testid="focus-fold-head"]'),
          };
        }, key);
        if (aim.expanded === wantExpanded) return;
        if (!aim.hit) {
          await webviewPage.waitForTimeout(60);
          continue;
        }
        await webviewPage.touchscreen.tap(aim.x, aim.y);
        await webviewPage.waitForTimeout(250);
      }
      throw new Error("tap 没能把折叠卡头切换到 expanded=" + wantExpanded);
    };

    const card = await lastCardKey();
    expect(card).not.toBeNull();
    await waitForLayoutStable(webviewPage, { minWaitMs: 150, quietFrames: 2 });

    await webviewPage.evaluate((headKey) => {
      const c = document.getElementById("messagesContainer")!;
      const w = window as unknown as { __frames: Frame[] };
      w.__frames = [];
      const t0 = performance.now();
      const tick = () => {
        const rows: Record<string, number> = {};
        for (const r of Array.from(c.querySelectorAll("[data-virtual-key]"))) {
          const rect = r.getBoundingClientRect();
          if (rect.bottom <= 0 || rect.top >= c.clientHeight) continue;
          rows[r.getAttribute("data-virtual-key")!] = Math.round(rect.top);
        }
        const headRow = c.querySelector('[data-virtual-key="' + headKey + '"]');
        const headRect = headRow?.getBoundingClientRect();
        w.__frames.push({
          t: Math.round(performance.now() - t0),
          st: Math.round(c.scrollTop),
          sh: Math.round(c.scrollHeight),
          head: headRect ? Math.round(headRect.top) : null,
          rows,
        });
        if (performance.now() - t0 < 4000) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, card);

    await webviewPage.waitForTimeout(120);

    // 展开
    await tapHead(card!, true);
    await expect(
      webviewPage.locator(
        '[data-testid="focus-fold-head"][aria-expanded="true"]',
      ),
    ).toHaveCount(1);
    await webviewPage.waitForTimeout(900);
    // 收起 —— 这一下以前会整屏下移 29px 再回位
    await tapHead(card!, false);
    await webviewPage.waitForTimeout(1300);

    const frames = await webviewPage.evaluate(
      () => (window as unknown as { __frames: Frame[] }).__frames,
    );
    expect(frames.length).toBeGreaterThan(20);

    /** 卡头在视口里的位置；它滚出视口的那几帧沿用上一次看到的。 */
    let headTop: number | null = null;
    const jumps: string[] = [];
    let worst = 0;
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1];
      const b = frames[i];
      if (a.head !== null) headTop = a.head;
      for (const k of Object.keys(b.rows)) {
        if (!(k in a.rows)) continue;
        // 卡头之下：展开/收起就在它们上方插入/移除卡内那几行，整体挪一段是
        // 应该的；卡头及其上方则一寸都不许动。
        if (headTop !== null && a.rows[k] > headTop) continue;
        const d = b.rows[k] - a.rows[k];
        if (Math.abs(d) <= 1) continue;
        worst = Math.max(worst, Math.abs(d));
        jumps.push(
          "t=" +
            b.t +
            " " +
            k +
            " " +
            a.rows[k] +
            "→" +
            b.rows[k] +
            " | st " +
            a.st +
            "→" +
            b.st +
            " sh " +
            a.sh +
            "→" +
            b.sh,
        );
      }
    }
    expect({ worst, jumps: jumps.slice(0, 8) }).toEqual({
      worst: 0,
      jumps: [],
    });
  });
});
