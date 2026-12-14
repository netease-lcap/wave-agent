import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { initFocus, liveTurn } from "./utils/focusFoldFixtures.js";
import type { Message } from "wave-agent-sdk";

/**
 * 进行态折叠卡头带这一轮的运行时长（真 Chromium）。
 *
 * 规格：docs/specs/ui/focus-view.md 场景 3。时长从这一轮第一条助手消息的
 * `timestamp` 算起（这里让它在 35 秒前），每秒跳一次；结算后卡头换成工具
 * 调用计数，不再带时长。
 */

// 持久默认 `viewMode` 只有远控页从 `setInitialState` 读（其它宿主走
// configurationData 快照），跟 focus-fold-font-size 等一样开这一档。
test.use({ remotePage: true });

const TURN_STARTED_AGO_MS = 35_000;

function timestampAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

/** 这一轮的时间戳现算：用例跑多久都不会把「35 秒前」拖成几分钟。 */
const turnStartedAt = () => ({
  startedAt: timestampAgo(TURN_STARTED_AGO_MS),
  userStartedAt: timestampAgo(TURN_STARTED_AGO_MS + 5_000),
  userText: "帮我看下这个文件",
});

const bashCall = (toolStage: "running" | "end") =>
  ({
    type: "tool",
    stage: toolStage,
    name: "Bash",
    parameters: JSON.stringify({ command: "sleep 100" }),
  }) as unknown as Message["blocks"][number];

function buildLiveTurn(
  toolStage: "running" | "end",
  leadIn = "先看看",
): Message[] {
  return liveTurn([bashCall(toolStage)], { ...turnStartedAt(), leadIn });
}

async function openLiveTurn(injector: MessageInjector, isStreaming: boolean) {
  await initFocus(injector, [bashCall("running")], {
    ...turnStartedAt(),
    streaming: isStreaming,
  });
}

function elapsedSeconds(text: string | null): number | null {
  const match = /(\d+)s/.exec(text ?? "");
  return match ? Number(match[1]) : null;
}

test.describe("focus fold card shows the live turn's elapsed time", () => {
  test("running turn: head carries the elapsed seconds and keeps ticking", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await openLiveTurn(injector, true);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("Bash");

    const first = elapsedSeconds(await head.textContent());
    expect(first).not.toBeNull();
    // 起点是 35 秒前：允许一秒的取整误差。
    expect(first!).toBeGreaterThanOrEqual(34);
    expect(first!).toBeLessThanOrEqual(36);

    // 每秒跳一次（不是静止的「已运行 N 秒」快照）。
    await expect
      .poll(async () => elapsedSeconds(await head.textContent()), {
        timeout: 4000,
      })
      .toBeGreaterThan(first!);

    // 行尾只剩时长：token 估算 2026-12-14 撤掉（spec 场景 3）。
    await expect(head).not.toContainText("tokens");

    // 秒数之外仍然不带进行态计数。
    await expect(head).not.toContainText("次工具调用");
  });

  test("woken by a background notification: the elapsed time restarts", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await openLiveTurn(injector, true);

    // 主 agent 收尾时后台任务完成的通知把它唤醒。宿主 `isStreaming` 全程是 true
    // （轮末注入重启发生在同一次循环里），界面没有边沿可看 —— 段起点是 SDK 打在
    // 通知行上的 `startsTurn`，随消息流一起下来，所以这里只推消息、不动流式信号。
    await injector.updateMessages([
      ...buildLiveTurn("running", "先看看这个文件里都写了什么，再决定要不要改"),
      // 后台任务 / 子代理完成的通知：role=user + isMeta，列表把它整个滤掉。
      {
        id: "n1",
        role: "user",
        isMeta: true,
        startsTurn: true,
        timestamp: timestampAgo(0),
        blocks: [],
      },
      {
        id: "a1",
        role: "assistant",
        timestamp: timestampAgo(0),
        // 唤醒后的第一条助手消息：只有一次还在跑的工具调用，不打断这张卡的分组。
        blocks: [
          {
            type: "tool",
            stage: "running",
            name: "Bash",
            parameters: JSON.stringify({ command: "sleep 100" }),
          },
        ],
      },
    ] as unknown as Message[]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("Bash");

    // 秒数从唤醒那一刻重新起算（不是 35 秒，也不是等待的那段空档）。
    const restarted = elapsedSeconds(await head.textContent());
    expect(restarted).not.toBeNull();
    expect(restarted!).toBeLessThanOrEqual(4);
  });

  test("finished turn: head falls back to the settled counts, no duration", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await openLiveTurn(injector, true);
    await expect(
      webviewPage.getByTestId("focus-fold-head").first(),
    ).toContainText(/\d+s/);

    await injector.endStreaming();

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("1 次工具调用");
    await expect(head).not.toContainText(/\d+s/);
    // 进行态那条工具摘要随结算一起消失，换成活动量计数。
    await expect(head).not.toContainText("tokens");
    await expect(head).not.toContainText("Bash");
  });

  test("woken but not yet writing: the settled head stays settled", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    // 上一段已经跑完：卡是结算态。
    await initFocus(injector, [bashCall("end")], {
      ...turnStartedAt(),
      streaming: false,
    });
    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("1 次工具调用");

    // 后台任务返回：宿主先挂流式（新一轮开始）、模型还没开口。段起点是那条
    // isMeta 通知行上的 `startsTurn`，随消息流下来（列表把它整个滤掉）。
    await injector.updateMessages([
      ...buildLiveTurn("end"),
      {
        id: "n1",
        role: "user",
        isMeta: true,
        startsTurn: true,
        timestamp: timestampAgo(0),
        blocks: [],
      },
    ] as unknown as Message[]);
    await injector.startStreaming();

    // 结算过的卡不再变回进行态：卡头仍是活动量，不带时长、不带工具摘要
    // （2026-12-17 报障：这一秒里卡头先变成「Bash」、一秒后才出现新卡）。
    await expect(head).toContainText("1 次工具调用");
    await expect(head).not.toContainText(/\d+s/);
    await expect(head).not.toContainText("Bash");
  });
});
