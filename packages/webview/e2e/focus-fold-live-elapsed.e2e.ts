import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 进行态折叠卡头带这一轮的运行时长（真 Chromium）。
 *
 * 规格：docs/specs/ui/focus-view.md 场景 3。时长从这张卡第一段活动所属消息的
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

function buildLiveTurn(
  toolStage: "running" | "end",
  leadIn = "先看看",
): Message[] {
  return [
    {
      id: "u0",
      role: "user",
      timestamp: timestampAgo(TURN_STARTED_AGO_MS + 5_000),
      blocks: [{ type: "text", content: "帮我看下这个文件" }],
    },
    {
      id: "a0",
      role: "assistant",
      timestamp: timestampAgo(TURN_STARTED_AGO_MS),
      blocks: [
        { type: "text", content: leadIn },
        {
          type: "tool",
          stage: toolStage,
          name: "Bash",
          parameters: JSON.stringify({ command: "sleep 100" }),
        },
      ],
    },
  ] as unknown as Message[];
}

async function initFocus(injector: MessageInjector, isStreaming: boolean) {
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
    viewMode: "focus",
  });
  await injector.updateMessages(buildLiveTurn("running"));
  if (isStreaming) await injector.startStreaming();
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
    await initFocus(injector, true);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("正在执行 Bash");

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

    // 行尾还有这一轮已流出的 token 估算（spec 场景 3）：正文「先看看」3 个
    // CJK = 3，工具入参 `{"command":"sleep 100"}` 23 个字符按 2 字符/token
    // 估 12，合计 15。
    await expect(head).toContainText("15 tokens");

    // 实时增长：它随这一轮流出的内容往上走，不是一次算死的快照。
    const tokens = (text: string | null) =>
      Number(/(\d[\d.,]*[KM]?) tokens/.exec(text ?? "")?.[1] ?? "0");
    const before = tokens(await head.textContent());
    await injector.updateMessages(
      buildLiveTurn("running", "先看看这个文件里都写了什么，再决定要不要改"),
    );
    await expect
      .poll(async () => tokens(await head.textContent()), { timeout: 4000 })
      .toBeGreaterThan(before);

    // 秒数之外仍然不带进行态计数。
    await expect(head).not.toContainText("次工具调用");
  });

  test("finished turn: head falls back to the settled counts, no duration", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, true);
    await expect(
      webviewPage.getByTestId("focus-fold-head").first(),
    ).toContainText(/\d+s/);

    await injector.endStreaming();

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("1 次工具调用");
    await expect(head).not.toContainText(/\d+s/);
    // 纯估算只属于进行态：结算后不显示、也不订正成真实用量。
    await expect(head).not.toContainText("tokens");
    await expect(head).not.toContainText("正在执行");
  });
});
