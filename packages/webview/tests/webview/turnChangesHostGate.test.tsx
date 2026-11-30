import { describe, expect, it } from "vitest";
import { renderChatApp, screen, sendCommand, waitFor } from "./test-utils";

/**
 * 改动条只在桌面端渲染（spec desktop/desktop-session-rail.md「对话流本轮的改动条」
 * 的「仅桌面端」）：插件端（VS Code / JetBrains）的 IDE 自带 diff 视图、远控页看
 * 不到 diff，这两端整条不出现 —— 不占高度、不留空行，也没有撤销入口。
 *
 * 桌面端的正例在 sessionRailDesktop.test.tsx（真桌面端布局里挂在轮末、点一行开
 * 差异面板并聚焦）；这一条钉的是另一头：同一份写文件结果、同一个共享 webview，
 * 换成插件端宿主后什么都不渲染。gate 被拿掉时这条会红。
 */
describe("本轮的改动条 · 宿主判断", () => {
  it("插件端宿主不渲染改动条", async () => {
    renderChatApp();

    sendCommand("updateMessages", {
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "把入口改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: {
                filePath: "src/main.ts",
                linesAdded: 3,
                linesRemoved: 1,
              },
            },
          ],
        },
      ],
    });

    // 先确认这一轮真渲染出来了 —— 否则「没有改动条」是空断言。
    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid="messages-container"] .message')
          .length,
      ).toBe(2);
    });

    expect(screen.queryByTestId("turn-changes")).toBeNull();
    expect(screen.queryByTestId("turn-changes-row")).toBeNull();
  });
});
