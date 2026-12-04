import type { Page } from "@playwright/test";
import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 思考块默认展开、不计时（真 Chromium，量真几何）。
 *
 * 规格：docs/specs/core/stream-content-updates.md「思考块默认展开、不计时」。
 * 生成中就渲染正文，标题只写「思考」——没有秒数、没有流式尾部；生成中没有
 * 折叠入口（头部是惰性的 div），结束后头部才变成按钮。头部恒定 18px：结束时
 * 只多一颗折叠箭头，头部自身高度不变，用真实 `getBoundingClientRect` 量。
 */

const LONG_REASONING =
  "用户问的是悲观锁在高并发下的性能问题，需要从锁竞争、事务持有时间、死锁三个角度展开，然后逐条对照乐观锁的代价与实际收益。";

function reasoningMessage(): Message {
  return {
    id: "reason-msg",
    role: "assistant",
    timestamp: "2026-01-01T00:00:00.000Z",
    blocks: [
      {
        type: "reasoning",
        content: LONG_REASONING,
        stage: "streaming",
        startTime: Date.now(),
      },
    ],
  } as Message;
}

async function initWithStreamingReasoning(
  injector: MessageInjector,
  page: Page,
) {
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
  });
  await injector.updateMessages([reasoningMessage()]);
  await injector.startStreaming();
  await page.waitForSelector(".reasoning-header");
}

function headerHeight(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector(".reasoning-header") as HTMLElement;
    return el.getBoundingClientRect().height;
  });
}

test.describe("reasoning block is expanded by default and shows no timer", () => {
  test("streaming: body visible, plain 思考 title, no expand affordance", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initWithStreamingReasoning(injector, webviewPage);

    // 默认展开：正文已经挂在 DOM 上，且不是尾部那 30 个字符。
    await expect(webviewPage.locator(".reasoning-content")).toContainText(
      "悲观锁",
    );
    await expect(webviewPage.locator(".reasoning-tail")).toHaveCount(0);
    await expect(webviewPage.locator(".reasoning-title")).toHaveText("思考");

    // 生成中没有折叠入口：不是按钮、没有箭头、没有 aria-expanded。
    const header = webviewPage.locator(".reasoning-header");
    expect(
      await header.evaluate((el) => ({
        tag: el.tagName,
        aria: el.getAttribute("aria-expanded"),
      })),
    ).toEqual({ tag: "DIV", aria: null });
    await expect(webviewPage.locator(".reasoning-chevron")).toHaveCount(0);

    // 点它也不收起。
    await header.click();
    await expect(webviewPage.locator(".reasoning-content")).toContainText(
      "悲观锁",
    );
  });

  test("finishing: still expanded, chevron appears, header height unchanged", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initWithStreamingReasoning(injector, webviewPage);
    const streamingHeight = await headerHeight(webviewPage);

    await injector.simulateExtensionMessage("updateStreamingReasoning", {
      messageId: "reason-msg",
      chunk: "",
      stage: "end",
    });

    // 结束后正文保持展开，标题仍然不带耗时（「思考 (用时 Ns)」已作废）。
    await expect(webviewPage.locator(".reasoning-title")).toHaveText("思考");
    await expect(webviewPage.locator(".reasoning-content")).toContainText(
      "悲观锁",
    );
    await expect(webviewPage.locator(".reasoning-chevron")).toHaveCount(1);
    await expect(webviewPage.locator(".reasoning-header")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    // 头部自身高度不变：只多一颗箭头，不换行、不撑高。
    expect(
      Math.abs((await headerHeight(webviewPage)) - streamingHeight),
    ).toBeLessThan(0.5);

    // 结束后可以收起成一行「思考」，再点展开。
    const header = webviewPage.locator(".reasoning-header");
    await header.click();
    await expect(webviewPage.locator(".reasoning-content")).toHaveCount(0);
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await header.click();
    await expect(webviewPage.locator(".reasoning-content")).toContainText(
      "悲观锁",
    );
  });
});
