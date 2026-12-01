import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { waitForLayoutStable } from "./utils/settle.js";
import type { Message } from "wave-agent-sdk";

/**
 * 流式中「本轮改动条」不抖。
 *
 * 现象：一轮还没结束时，对话流底部的改动条会窜一下再弹回原位（极快）。
 * 来源在虚拟列表内核：滚动区（spacer）比真实内容底矮一帧，浏览器把 scrollTop
 * 夹住，内容整体上移一截、下一帧再补回来。
 *
 * 采样点在**每帧画完之后**（rAF 里排一个 0ms 任务）：在 rAF 里直接量到的是
 * 「布局已变、ResizeObserver 补偿还没跑」的中间态，会把内部时序当成抖动。
 *
 * 断言三件事：
 * 1. 贴底始终成立（scrollHeight - scrollTop - clientHeight <= 1）—— 落后一帧
 *    就是「先欠一截、下一帧再补」的那种抖；
 * 2. 尾部改动条的高没变时，它的位置不动（这一条抓的就是夹取导致的那一下）；
 * 3. 尾部改动条的**底边**不动 —— 卡片自己长高时顶边会上移，那是内容变化，
 *    不是抖动。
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
};

test.setTimeout(120000);

test.describe("流式中改动条抖动", () => {
  test("贴底不落后，尾部改动条不动", async ({ webviewPage }) => {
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
    await injector.startStreaming();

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
        w.__frames.push({
          t: Math.round(performance.now() - t0),
          st: Math.round(c.scrollTop),
          sh: Math.round(c.scrollHeight),
          ch: Math.round(c.clientHeight),
          cards,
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

    let stop = false;
    const pump = (async () => {
      for (let step = 1; step <= 120 && !stop; step++) {
        await injector.updateMessages([...history, ...buildStreaming(step)]);
        await webviewPage.waitForTimeout(60);
      }
    })();
    await webviewPage.waitForTimeout(9000);
    stop = true;
    await pump;
    await injector.endStreaming();

    const frames = await webviewPage.evaluate(
      () => (window as unknown as { __frames: Frame[] }).__frames,
    );
    expect(frames.length).toBeGreaterThan(20);

    let worstGap = 0;
    /** 尾部卡片（同一行、同一高度）的位置变化 —— 夹取造成的抖动只看这一条。 */
    let worstSameHeightMove = 0;
    /** 尾部卡片的底边变化 —— 卡片自己长高时底边应当钉住。 */
    let worstBottomMove = 0;
    /** 换了行 / 换了高度的那一下（内容变化，不算抖动），只用于诊断。 */
    let contentChanges = 0;
    type Tail = { rowKey: string; top: number; h: number };
    let prevTail: Tail | undefined;
    for (const f of frames) {
      worstGap = Math.max(worstGap, f.sh - f.st - f.ch);
      const tail = f.cards[f.cards.length - 1];
      if (tail && prevTail && prevTail.rowKey === tail.rowKey) {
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
