import { test, expect } from "./utils/desktopTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";
import type { Page } from "@playwright/test";
import { BASH_TOOL_NAME } from "wave-agent-sdk";
import type { Message } from "wave-agent-sdk";

/**
 * 确认卡长在消息流里（spec ui/confirm-ui.md「确认卡长在消息流里，确认期间仍可
 * 继续输入」）。
 *
 * 只有真实浏览器能断这几件事：卡片是不是列表的最后一行、滚动时它跟不跟着走、
 * 待确认期间输入框还在不在。以前那张卡钉在输入区上方（`--approval-dock-floor`
 * 地板 + 卡片封顶 + 输入区收缩链），这些机制一并作废，这里断的就是作废之后的
 * 形状：卡片是流里的一行，列表滚它就滚，输入区高度不再因它变化。
 */
const WORKDIR = "/Users/dev/projects/wave-agent";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

function buildHistory(count: number): Message[] {
  const msgs: Message[] = [];
  for (let i = 0; i < count; i++) {
    msgs.push({
      id: `flow-h-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      timestamp: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
      blocks: [
        {
          type: "text",
          content: `第 ${i} 条：${"一段把列表撑到必须滚动的历史正文。".repeat(6)}`,
        },
      ],
    });
  }
  return msgs;
}

async function setup(page: Page) {
  const injector = new MessageInjector(page);
  await page.setViewportSize({ width: 900, height: 900 });
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: WORKDIR,
    recentWorkdirs: [WORKDIR],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await expect(page.getByTestId("desktop-workdir")).toBeVisible();
  await injector.updateMessages([
    ...buildHistory(60),
    MockDataGenerator.createUserMessage("跑一下测试。", "flow-u-last"),
  ]);
  await waitForBottom(page);
  return injector;
}

function showBashConfirmation(injector: MessageInjector, id: string) {
  return injector.simulateExtensionMessage("showConfirmation", {
    confirmationId: id,
    toolName: BASH_TOOL_NAME,
    confirmationType: "Bash 命令执行确认",
    toolInput: { command: "pnpm test" },
  });
}

const geometry = (page: Page) =>
  page.evaluate(() => {
    const container = document.getElementById(
      "messagesContainer",
    ) as HTMLElement;
    const row = document.querySelector(
      '[data-testid="confirmation-row"]',
    ) as HTMLElement | null;
    const card = document.querySelector(
      ".confirmation-dialog",
    ) as HTMLElement | null;
    const input = document.querySelector(
      ".input-area-container",
    ) as HTMLElement | null;
    const jump = document.querySelector(
      '[data-testid="jump-to-bottom-layer"]',
    ) as HTMLElement | null;
    const column = document.querySelector(".messages-column") as HTMLElement;
    const inputBox = input?.getBoundingClientRect();
    const cardBox = card?.getBoundingClientRect();
    const containerBox = container.getBoundingClientRect();
    return {
      gap: Math.round(
        container.scrollHeight - container.scrollTop - container.clientHeight,
      ),
      inputHeight: inputBox?.height ?? 0,
      cardTop: cardBox?.top ?? null,
      cardBottom: cardBox?.bottom ?? null,
      containerTop: containerBox.top,
      containerBottom: containerBox.bottom,
      // 卡片是流里最后一行：排在它后面的兄弟节点应该是零个。
      isLastRow: !!row && row === column.lastElementChild,
      cardInContainer: !!card && container.contains(card),
      jumpVisible: jump?.dataset.visible === "true",
      dockClass: !!document.querySelector(".input-area-container--confirm"),
      sendVisible: !!document.querySelector("#sendButton"),
      abortVisible: !!document.querySelector("#abortButton"),
    };
  });

const waitForBottom = (page: Page) =>
  page.waitForFunction(
    () => {
      const c = document.getElementById("messagesContainer") as HTMLElement;
      return c.scrollHeight - c.scrollTop - c.clientHeight <= 2;
    },
    undefined,
    { timeout: 3000 },
  );

test.describe("the confirmation card lives in the message flow", () => {
  test("renders as the last row of the list and leaves the input usable", async ({
    webviewPage,
  }) => {
    const injector = await setup(webviewPage);
    const before = await geometry(webviewPage);

    await showBashConfirmation(injector, "flow-bash-1");
    await webviewPage.waitForSelector(".confirmation-dialog");
    // 跟底是平滑滚动：等它真落到（含卡片这一段）列表底再量。
    await waitForBottom(webviewPage);
    const after = await geometry(webviewPage);

    // 卡片在消息流里、是流尾那一行 —— 不是输入区上方那块钉住的确认区。
    expect(after.cardInContainer).toBe(true);
    expect(after.isLastRow).toBe(true);
    expect(after.dockClass).toBe(false);

    // 输入区还在、高度不变（卡片不再挤它），右侧是「发送」而不是「停止」。
    expect(after.inputHeight).toBe(before.inputHeight);
    await expect(webviewPage.getByTestId("message-input")).toBeVisible();
    await expect(webviewPage.getByTestId("message-input")).toBeEnabled();
    expect(after.sendVisible).toBe(true);
    expect(after.abortVisible).toBe(false);

    // 钉底时卡片出现，视口跟着走到底（卡片完整可见）。
    expect(after.gap).toBeLessThanOrEqual(2);
    expect(after.cardBottom!).toBeLessThanOrEqual(after.containerBottom + 1);
  });

  test("scrolling the list carries the card out of view; 回到最新 brings it back", async ({
    webviewPage,
  }) => {
    const injector = await setup(webviewPage);
    await showBashConfirmation(injector, "flow-bash-2");
    await webviewPage.waitForSelector(".confirmation-dialog");
    await webviewPage.waitForTimeout(200);

    // 用真实滚轮上滚离开底部：卡片随列表走出视口。
    const box = await webviewPage.locator("#messagesContainer").boundingBox();
    if (!box) throw new Error("no messages container box");
    await webviewPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i++) {
      await webviewPage.mouse.wheel(0, -400);
      await webviewPage.waitForTimeout(60);
    }
    await webviewPage.waitForTimeout(200);
    const parked = await geometry(webviewPage);
    // 上翻 = 看更早的消息，卡片从**下方**离开视口。
    expect(parked.cardTop!).toBeGreaterThan(parked.containerBottom);
    // 卡片滚出去之后没有另造浮标：入口仍然只有既有的那一个。
    expect(parked.jumpVisible).toBe(true);

    // 层本身高度 0（不占布局），能点的是里面那颗按钮。
    await webviewPage.getByTestId("jump-to-bottom").click();
    await waitForBottom(webviewPage);
    const back = await geometry(webviewPage);
    expect(back.cardTop!).toBeGreaterThanOrEqual(back.containerTop - 1);
    expect(back.jumpVisible).toBe(false);
    // 卡还是那张卡，仍然在流尾（滚动不改状态）。
    await expect(webviewPage.locator(".confirmation-dialog")).toBeVisible();
    expect(back.isLastRow).toBe(true);
  });

  test("a second confirmation follows the bottom only when the reader is at the bottom", async ({
    webviewPage,
  }) => {
    const injector = await setup(webviewPage);
    await showBashConfirmation(injector, "flow-bash-3");
    await webviewPage.waitForSelector(".confirmation-dialog");
    await webviewPage.waitForTimeout(200);

    // 换队列里的下一张卡：仍钉着底 ⇒ 继续跟到底。
    await showBashConfirmation(injector, "flow-bash-4");
    await waitForBottom(webviewPage);
    let m = await geometry(webviewPage);
    expect(m.gap).toBeLessThanOrEqual(2);

    // 上翻读历史时再来一张卡：视口一动不动（别把人从上下文里拽走）。
    const box = await webviewPage.locator("#messagesContainer").boundingBox();
    if (!box) throw new Error("no messages container box");
    await webviewPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 5; i++) {
      await webviewPage.mouse.wheel(0, -400);
      await webviewPage.waitForTimeout(60);
    }
    await webviewPage.waitForTimeout(200);
    const parked = await geometry(webviewPage);
    expect(parked.gap).toBeGreaterThan(200);

    await showBashConfirmation(injector, "flow-bash-5");
    await webviewPage.waitForTimeout(400);
    m = await geometry(webviewPage);
    expect(Math.abs(m.gap - parked.gap)).toBeLessThan(4);
  });
});
