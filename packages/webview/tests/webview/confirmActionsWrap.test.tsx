/**
 * 确认操作栏的宽度行为（spec ui/confirm-ui.md「确认操作面板按钮布局」场景 1 / 7）：
 * 放宽档平铺在操作条上（不再收进 ▾ 菜单），所以宽档是一行、窄档（460）允许折行——
 * 折行是 2026-12-09 回滚 ▾ 时明确接受的代价，判据是「换行、不截断、行内靠右」。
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

/** 操作条上的全部按键（放宽档平铺，不再有 ▾）。 */
function measureBar(): BtnBox[] {
  const bar = document.querySelector(".confirmation-actions");
  if (!bar) throw new Error("action bar not found");
  return Array.from(bar.querySelectorAll(".confirmation-btn")).map((button) => {
    const rect = button.getBoundingClientRect();
    const span = button.querySelector(".btn-text");
    return {
      label: span?.textContent ?? "",
      left: rect.left,
      right: rect.right,
      top: rect.top,
      center: rect.top + rect.height / 2,
      height: rect.height,
      clipped: span ? span.scrollWidth > span.clientWidth + 1 : false,
    };
  });
}

/**
 * 按垂直中线分组：同一行的按钮中线相同（折行时形成第二组）。
 * 用中线而不是顶边 —— 「提供反馈」是 24px 的静音档，比 32px 的其它按钮矮，
 * 靠 align-items: center 居中之后顶边天然差 4px。
 */
function rowsOf(boxes: BtnBox[]): BtnBox[][] {
  const rows: BtnBox[][] = [];
  for (const box of boxes) {
    const row = rows.find((r) => Math.abs(r[0]!.center - box.center) <= 2);
    if (row) row.push(box);
    else rows.push([box]);
  }
  return rows;
}

describe("确认操作栏宽度行为", () => {
  it("宽对话框下是单行：提供反馈 / 放宽档 / 批准并继续", async () => {
    await page.viewport(1000, 800);
    openBashConfirmation(true);
    const boxes = measureBar();
    expect(boxes.map((box) => box.label)).toEqual([
      "提供反馈",
      "是，并跳过权限确认",
      "是，且在此工作目录下不再询问此命令",
      "批准并继续",
    ]);
    // 宽档仍是一行（spec 场景 1）：所有按钮的垂直中线对齐。
    expect(rowsOf(boxes)).toHaveLength(1);
    // 右对齐：最右那颗就是右边缘。
    const maxRight = Math.max(...boxes.map((box) => box.right));
    expect(Math.abs(boxes[boxes.length - 1]!.right - maxRight)).toBeLessThan(2);
    // 标签完整可读（不被省略号截断）。
    for (const box of boxes) expect(box.clipped, box.label).toBe(false);
    // 操作条上没有 ▾，也没有「拒绝」。
    expect(
      document.querySelector('[data-testid="confirmation-more-toggle"]'),
    ).toBeNull();
    expect(
      document.querySelector(".confirmation-actions .confirmation-btn-reject"),
    ).toBeNull();
  });

  it("窄宽度（460）下折行、每行靠右、标签不截断", async () => {
    await page.viewport(460, 700);
    openBashConfirmation(false);
    const boxes = measureBar();
    expect(boxes).toHaveLength(4);
    // 折行是明确接受的代价（spec 场景 7）：这是与宽档的差别所在。
    const rows = rowsOf(boxes);
    expect(rows.length).toBeGreaterThan(1);
    // 每一行都靠右对齐（flex-wrap + justify-content: flex-end）。
    for (const row of rows) {
      const rowMaxRight = Math.max(...row.map((box) => box.right));
      expect(Math.abs(row[row.length - 1]!.right - rowMaxRight)).toBeLessThan(
        2,
      );
    }
    // 折行不等于截断：四颗按钮的文字仍然完整。
    for (const box of boxes) expect(box.clipped, box.label).toBe(false);
  });
});
