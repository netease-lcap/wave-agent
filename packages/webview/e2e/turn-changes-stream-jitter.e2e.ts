import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { waitForLayoutStable } from "./utils/settle.js";
import type { Message } from "wave-agent-sdk";

/**
 * 「本轮改动条」在轮末插入时不抖。
 *
 * 现象：改动条落进列表末尾的那一下，对话流会窜一下再弹回原位（极快）。
 * 来源在虚拟列表内核：滚动区（spacer）比真实内容底矮一帧，浏览器把 scrollTop
 * 夹住，内容整体上移一截、下一帧再补回来。
 *
 * 采样点在**每帧画完之后**（rAF 里排一个 0ms 任务）：在 rAF 里直接量到的是
 * 「布局已变、ResizeObserver 补偿还没跑」的中间态，会把内部时序当成抖动。
 *
 * 取样：先流式推 60 步（这期间改动条整条不出现，spec「时机」），再 endStreaming
 * —— 卡片就在这一刻插入列表末尾，抖动只可能出在这次落位上。断言四件事：
 * 1. 贴底始终成立（scrollHeight - scrollTop - clientHeight <= 1）—— 落后一帧
 *    就是「先欠一截、下一帧再补」的那种抖；
 * 2. 卡片出现之后，同一行、同一高度的位置不动（这一条抓的就是夹取导致的那一下）；
 * 3. 卡片的**底边**不动；
 * 4. 而且卡片必须真的被量到过 —— 一张都没量到时上面三条恒为 0，等于什么都没测。
 */

const DIR = "/Users/dev/projects/wave-agent";
const PARA =
  "这里是一段用于撑高行高的中文正文，长度接近真实回答里的一段话，它会在桌面列宽下折成好几行。";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

let seq = 0;
const ts = () => new Date(Date.UTC(2026, 0, 1) + seq++ * 1000).toISOString();

function editBlock(i: number) {
  const filePath = "/tmp/file" + i + ".ts";
  return {
    id: "blk-" + i,
    type: "tool",
    stage: "end",
    name: "Edit",
    parameters: JSON.stringify({ file_path: filePath }),
    data: { filePath, linesAdded: 12 + i, linesRemoved: 3 },
    shortResult: "updated",
    success: true,
  };
}

function historyMessages(turns: number): Message[] {
  const out: Message[] = [];
  for (let t = 0; t < turns; t++) {
    out.push({
      id: "u" + t,
      role: "user",
      timestamp: ts(),
      blocks: [{ type: "text", content: "第 " + t + " 个问题" }],
    } as unknown as Message);
    out.push({
      id: "a" + t,
      role: "assistant",
      timestamp: ts(),
      blocks: [
        {
          type: "text",
          content: Array.from({ length: 2 }, () => PARA).join("\n\n"),
        },
        editBlock(t),
      ],
    } as unknown as Message);
  }
  return out;
}

/**
 * 本轮单调增长：当前轮消息只加长、工具块只追加，id 全程稳定（真实流式形状）。
 * 每 5 步换一轮，让「改动条搬到新行」也走到。
 */
function buildStreaming(step: number): Message[] {
  const round = Math.min(23, Math.floor(step / 5));
  const messages: Message[] = [];
  for (let r = 0; r < round; r++) {
    messages.push({
      id: "r" + r,
      role: "assistant",
      timestamp: ts(),
      blocks: [
        { type: "text", content: "第 " + r + " 轮：" + PARA },
        editBlock(100 + r * 5),
        editBlock(101 + r * 5),
      ],
    } as unknown as Message);
  }
  const inner = step % 5;
  const tailBlocks: unknown[] = [
    {
      type: "text",
      content:
        "正在生成：" +
        Array.from({ length: 1 + inner }, () => PARA).join("\n\n"),
    },
  ];
  for (let e = 0; e <= inner; e++)
    tailBlocks.push(editBlock(900 + round * 10 + e));
  messages.push({
    id: "r" + round,
    role: "assistant",
    timestamp: ts(),
    blocks: tailBlocks,
  } as unknown as Message);
  return messages;
}

type Frame = {
  t: number;
  st: number;
  sh: number;
  ch: number;
  cards: { rowKey: string; top: number; h: number }[];
  /** 本轮那一条（`turn-changes-tail` 行里的卡片）：轮末才出现，历史轮没有它。 */
  tail: { top: number; h: number } | null;
  /** 这一刻宿主是否在推「这一轮正在跑」（容器上的 `streaming` class）。 */
  streaming: boolean;
};

test.setTimeout(120000);

test.describe("轮末插入改动条抖动", () => {
  test("贴底不落后，轮末插入的卡片不动", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1280, height: 720 });

    await injector.simulateExtensionMessage("desktopWorkdirState", {
      workdir: DIR,
      recentWorkdirs: [DIR],
    });
    await injector.waitForChatAppReady();
    await injector.simulateExtensionMessage("setInitialState", initialState);
    await injector.simulateExtensionMessage("desktopPanes", {
      panes: [{ paneId: "pane-1", sessionId: "sess-a1" }],
      focusedPaneId: "pane-1",
    });
    await injector.simulateExtensionMessage("setInitialState", {
      ...initialState,
      paneId: "pane-1",
    });

    const history = historyMessages(12);
    await injector.updateMessages(history);
    await waitForLayoutStable(webviewPage, { minWaitMs: 400 });
    // 这颗窗格有 paneId，带 pane 的消息才会被它接住（`forThisPane`）—— 不带的
    // `startStreaming` 会被丢掉，isStreaming 一直 false，这条用例就成了空测。
    await injector.simulateExtensionMessage("startStreaming", {
      paneId: "pane-1",
    });

    await webviewPage.evaluate(() => {
      const c = document.getElementById("messagesContainer")!;
      const w = window as unknown as { __frames: Frame[] };
      w.__frames = [];
      const t0 = performance.now();
      const sample = () => {
        const cards: { rowKey: string; top: number; h: number }[] = [];
        for (const row of Array.from(
          document.querySelectorAll("[data-virtual-key]"),
        ) as HTMLElement[]) {
          const key = row.getAttribute("data-virtual-key")!;
          for (const card of Array.from(
            row.querySelectorAll('[data-testid="turn-changes"]'),
          ) as HTMLElement[]) {
            const rect = card.getBoundingClientRect();
            cards.push({
              rowKey: key,
              top: Math.round(rect.top),
              h: Math.round(rect.height),
            });
          }
        }
        const tailEl = document.querySelector(
          '[data-testid="turn-changes-tail"] [data-testid="turn-changes"]',
        ) as HTMLElement | null;
        const tailRect = tailEl?.getBoundingClientRect();
        w.__frames.push({
          t: Math.round(performance.now() - t0),
          st: Math.round(c.scrollTop),
          sh: Math.round(c.scrollHeight),
          ch: Math.round(c.clientHeight),
          cards,
          tail: tailRect
            ? {
                top: Math.round(tailRect.top),
                h: Math.round(tailRect.height),
              }
            : null,
          streaming: c.classList.contains("streaming"),
        });
      };
      const tick = () => {
        window.setTimeout(() => {
          sample();
          if (performance.now() - t0 < 9000) requestAnimationFrame(tick);
        }, 0);
      };
      requestAnimationFrame(tick);
    });

    // 流式阶段：改动条整条不出现（spec「时机」），采样里这一段一张卡片都量不到。
    const pump = (async () => {
      for (let step = 1; step <= 60; step++) {
        await injector.updateMessages([...history, ...buildStreaming(step)]);
        await webviewPage.waitForTimeout(60);
      }
    })();
    await pump;
    // 本轮结束：改动条在这一刻才插入列表末尾 —— 抖动只可能出在这次落位上。
    await injector.simulateExtensionMessage("endStreaming", {
      paneId: "pane-1",
    });
    await webviewPage.waitForTimeout(3000);

    const frames = await webviewPage.evaluate(
      () => (window as unknown as { __frames: Frame[] }).__frames,
    );
    expect(frames.length).toBeGreaterThan(20);
    // 本轮的条必须真的被量到：一次都没量到时下面三条恒为 0，等于什么都没测。
    // 只认 `turn-changes-tail`（当前轮那一行）—— 历史轮的条一直在屏上，拿它们
    // 当样本等于永远量到「有卡片」，而真正要看的就是轮末插进来的这一张。
    const framesWithTail = frames.filter((f) => f.tail !== null).length;
    expect(framesWithTail).toBeGreaterThan(10);
    // 这一轮还在跑的那些帧（宿主推着 isStreaming）：本轮的条必须一张都不在。
    const streamingFrames = frames.filter((f) => f.streaming);
    expect(streamingFrames.length).toBeGreaterThan(10);
    expect(streamingFrames.filter((f) => f.tail !== null)).toHaveLength(0);

    let worstGap = 0;
    /** 本轮卡片（同一高度）的位置变化 —— 夹取造成的抖动只看这一条。 */
    let worstSameHeightMove = 0;
    /** 本轮卡片的底边变化。 */
    let worstBottomMove = 0;
    /** 高度变了一次（出现后又被量高/量矮），只用于诊断。 */
    let contentChanges = 0;
    let prevTail: { top: number; h: number } | undefined;
    for (const f of frames) {
      worstGap = Math.max(worstGap, f.sh - f.st - f.ch);
      const tail = f.tail ?? undefined;
      if (tail && prevTail) {
        worstBottomMove = Math.max(
          worstBottomMove,
          Math.abs(tail.top + tail.h - (prevTail.top + prevTail.h)),
        );
        if (prevTail.h === tail.h) {
          worstSameHeightMove = Math.max(
            worstSameHeightMove,
            Math.abs(tail.top - prevTail.top),
          );
        } else {
          contentChanges += 1;
        }
      }
      prevTail = tail;
    }

    console.log(
      "METRICS " +
        JSON.stringify({
          frames: frames.length,
          framesWithTail,
          streamingFrames: streamingFrames.length,
          worstGap,
          worstSameHeightMove,
          worstBottomMove,
          contentChanges,
        }),
    );
    expect(worstGap).toBeLessThanOrEqual(1);
    expect(worstSameHeightMove).toBeLessThanOrEqual(1);
    expect(worstBottomMove).toBeLessThanOrEqual(1);
  });
});
