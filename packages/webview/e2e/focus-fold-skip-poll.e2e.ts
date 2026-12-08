import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 进行态折叠卡头跳过 `Poll`（真 Chromium）。
 *
 * 规格：docs/specs/ui/focus-view.md 场景 3。`Poll` 是 REPL 异步车道的等待
 * （派发出去的脚本还没回来），写「Poll」等于什么都没说 —— 这时卡头留在本卡最近
 * 一次非 `Poll` 的调用上；一次非 `Poll` 调用都没有时退回「正在思考」。
 */

test.use({ remotePage: true });

const NOW = new Date().toISOString();

function liveTurn(lastBlocks: Message["blocks"]): Message[] {
  return [
    {
      id: "u0",
      role: "user",
      timestamp: NOW,
      blocks: [{ type: "text", content: "跑一下" }],
    },
    {
      id: "a0",
      role: "assistant",
      timestamp: NOW,
      blocks: [{ type: "text", content: "先看看" }, ...(lastBlocks ?? [])],
    },
  ] as unknown as Message[];
}

async function initFocus(injector: MessageInjector, blocks: Message["blocks"]) {
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
    viewMode: "focus",
  });
  await injector.updateMessages(liveTurn(blocks));
  await injector.startStreaming();
}

test.describe("focus fold card skips the Poll call", () => {
  test("a running Poll keeps the last call that did something", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "end",
        name: "Bash",
        compactParams: "pnpm test",
      },
      { type: "tool", stage: "running", name: "Poll", compactParams: "2" },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("Bash");
    await expect(head).toContainText("pnpm test");
    await expect(head).not.toContainText("Poll");
  });

  test("a card whose only call is Poll falls back to 正在思考", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      { type: "tool", stage: "running", name: "Poll", compactParams: "2" },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("正在思考");
    await expect(head).not.toContainText("Poll");
  });
});
