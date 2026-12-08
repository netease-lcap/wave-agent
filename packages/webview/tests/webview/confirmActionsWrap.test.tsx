/**
 * 确认操作栏的宽度行为（spec ui/confirm-ui.md「确认操作面板按钮布局」场景 1 / 9）：
 * 允许侧收成「主按钮 + ▾」一个单元之后，操作条在宽档与窄档（460）都只有一行、右
 * 对齐、标签完整可读 —— 折行只留作极端窄的兜底，不再是 bash 卡的常态。
 *
 * 迁移自 `e2e/confirm-actions-wrap.e2e.ts`：布局是算出来的，本套件跑在真
 * Chromium 里，窗口宽度用 `page.viewport` 直接给。
 */

import { describe, it, expect } from "vitest";
import { page } from "vitest/browser";
import { renderChatApp, sendCommand } from "./test-utils";
import { BASH_TOOL_NAME } from "wave-agent-sdk/constants";

interface BtnBox {
  label: string;
  left: number;
  right: number;
  top: number;
  center: number;
  height: number;
  clipped: boolean;
}

const COMMAND = "pnpm -F @nebula/payment-service test -- --coverage";
const DESCRIPTION = "运行支付服务测试套件并生成覆盖率报告";

/**
 * ChatApp 初始化之后才会渲染输入区（确认框也在里面）——加载动画扫过之前它不出现，
 * 所以两种宽度都先把初始状态发完，和真宿主的流程一致。
 */
function openBashConfirmation(first: boolean) {
  renderChatApp();
  sendCommand("setInitialState", {
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
  });
  // 待确认卡住在消息流的最后一行（spec ui/confirm-ui.md），所以列表里得先有
  // 一条消息 —— 空列表走的是欢迎页，没有 MessageList，卡片无处可挂。
  sendCommand("updateMessages", {
    messages: [
      {
        id: "msg_wrap_user",
        role: "user",
        timestamp: "2025-07-09T10:29:00.000Z",
        blocks: [{ type: "text", content: "跑一下测试" }],
      },
    ],
  });
  if (first) {
    sendCommand("updateMessages", {
      messages: [
        {
          id: "msg_wrap_user",
          role: "user",
          timestamp: "2025-07-09T10:29:00.000Z",
          blocks: [{ type: "text", content: "跑一下测试" }],
        },
        {
          id: "msg_wrap_bash",
          role: "assistant",
          timestamp: "2025-07-09T10:30:00.000Z",
          blocks: [
            {
              type: "tool",
              name: BASH_TOOL_NAME,
              stage: "running",
              parameters: JSON.stringify({
                command: COMMAND,
                description: DESCRIPTION,
              }),
            },
          ],
        },
      ],
    });
  }
  sendCommand("showConfirmation", {
    confirmationId: `bash-wrap-${first ? "700" : "460"}`,
    confirmationType: "Bash 命令执行确认",
    toolName: BASH_TOOL_NAME,
    toolInput: { command: COMMAND, description: DESCRIPTION },
  });
}

/** 操作条上的全部按键：三颗 .confirmation-btn + 主按钮右侧的 ▾。 */
function measureBar(): BtnBox[] {
  const bar = document.querySelector(".confirmation-actions");
  if (!bar) throw new Error("action bar not found");
  return Array.from(
    bar.querySelectorAll(".confirmation-btn, .confirmation-more-btn"),
  ).map((button) => {
    const rect = button.getBoundingClientRect();
    const span = button.querySelector(".btn-text");
    return {
      label: span?.textContent ?? "更多允许选项",
      left: rect.left,
      right: rect.right,
      top: rect.top,
      center: rect.top + rect.height / 2,
      height: rect.height,
      clipped: span ? span.scrollWidth > span.clientWidth + 1 : false,
    };
  });
}

function expectSingleRightAlignedRow(boxes: BtnBox[]) {
  // 操作条永远单行（spec 场景 9）：按中线分组。
  const centers = boxes.map((box) => Math.round(box.center));
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  // 右对齐：最右那颗就是右边缘（▾ 收尾，主按钮的右下角让给它）。
  const maxRight = Math.max(...boxes.map((box) => box.right));
  expect(Math.abs(boxes[boxes.length - 1]!.right - maxRight)).toBeLessThan(2);
  // 标签完整可读（不被省略号截断）。
  for (const box of boxes) expect(box.clipped, box.label).toBe(false);
}

describe("确认操作栏宽度行为", () => {
  it("宽对话框下是单行：拒绝 / 批准并继续 / ▾", async () => {
    await page.viewport(1000, 800);
    openBashConfirmation(true);
    const boxes = measureBar();
    expect(boxes.map((box) => box.label)).toEqual([
      "拒绝",
      "批准并继续",
      "更多允许选项",
    ]);
    expectSingleRightAlignedRow(boxes);
    // 放宽档全在 ▾ 的菜单里，操作条上没有第二类「是…」按钮。
    expect(
      document.querySelectorAll(".confirmation-actions .confirmation-btn-auto")
        .length,
    ).toBe(0);
  });

  it("窄宽度（460）下也不折行、不截断", async () => {
    await page.viewport(460, 700);
    openBashConfirmation(false);
    const boxes = measureBar();
    expect(boxes).toHaveLength(3);
    expectSingleRightAlignedRow(boxes);
  });
});
