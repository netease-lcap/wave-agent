import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";
import type { Message } from "wave-agent-sdk/types";

/**
 * 窄屏下清单卡的横向几何（spec ui/findings-card.md 场景 5）。
 *
 * 只有真浏览器能量：展开后的 `file:line` 是一颗可点入口、路径又必须读全，所以它
 * 按可用宽度折行而不是省略；判据是「卡片没有横向溢出、这一行没顶出卡片右边界」，
 * 折叠行的压扁标签与分组标题仍走各自的省略口径。jsdom 不排版，量不出这些。
 */
const LONG_FILE =
  "packages/webview/src/components/settings/advanced/PluginMarketplaceSettingsSection.tsx";
const LINE = 128;

const REVIEW = {
  level: "medium",
  count: 1,
  findings: [
    {
      file: LONG_FILE,
      line: LINE,
      summary: "加载成功后没有复位 loading。",
      short_summary: "加载失败后整节停在加载态",
      failure_scenario: "网络断开 → 请求抛错 → 列表一直显示「加载中…」。",
      verdict: "CONFIRMED",
      severity: "important",
      category: "correctness",
    },
  ],
};

const findingsMessage = {
  id: "msg_findings_narrow",
  role: "assistant",
  timestamp: "2026-01-01T00:00:00.000Z",
  blocks: [
    {
      type: "tool",
      name: "ReportFindings",
      parameters: JSON.stringify({ level: "medium" }),
      result: "1 findings reported.",
      stage: "end",
      success: true,
      id: "tool_findings_narrow",
      data: REVIEW,
    },
  ],
} as unknown as Message;

test.describe("清单卡窄屏几何", () => {
  test("320 宽：长路径折行，卡片不横向溢出", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 320, height: 760 });
    await injector.simulateExtensionMessage("setInitialState", {
      messages: [],
      isStreaming: false,
      sessions: [],
      isAuthenticated: true,
      permissionMode: "default",
    });
    await injector.waitForChatAppReady();
    await injector.updateMessages([
      MockDataGenerator.createUserMessage("/code-review medium", "u-narrow"),
      findingsMessage,
    ]);

    await webviewPage.locator(".findings-card").waitFor({ state: "visible" });
    await webviewPage.locator(".finding-row-head").first().click();
    await webviewPage
      .locator(".finding-detail")
      .first()
      .waitFor({ state: "visible" });

    const metrics = await webviewPage.evaluate(() => {
      const card = document.querySelector(".findings-card");
      const location = document.querySelector(".finding-detail-location");
      if (!(card instanceof HTMLElement)) throw new Error("no findings card");
      if (!(location instanceof HTMLElement)) throw new Error("no location");
      const cardBox = card.getBoundingClientRect();
      const locationBox = location.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(location).lineHeight);
      return {
        cardClientWidth: card.clientWidth,
        cardScrollWidth: card.scrollWidth,
        cardRight: cardBox.right,
        locationRight: locationBox.right,
        locationHeight: locationBox.height,
        locationLineHeight: lineHeight,
        locationText: location.textContent,
      };
    });

    // 卡片自己不再有横向溢出（改之前这一格是 670 ≫ 298）。
    expect(metrics.cardScrollWidth).toBeLessThanOrEqual(
      metrics.cardClientWidth + 1,
    );
    // 可点的那一行没顶出卡片右边界。
    expect(metrics.locationRight).toBeLessThanOrEqual(metrics.cardRight + 1);
    // 折行而不是省略：整串还在，且占了两行以上。
    expect(metrics.locationText).toBe(LONG_FILE + ":" + LINE);
    expect(metrics.locationHeight).toBeGreaterThan(
      metrics.locationLineHeight * 1.5,
    );
  });
});
