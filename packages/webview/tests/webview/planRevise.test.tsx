/**
 * 计划卡的「修改…」（spec ui/confirm-ui.md「计划模式审批」场景 4-9）：
 * 否决侧有两条路 —— `拒绝` 一键中止，`修改…` 点开写意见、提交时把意见随 deny
 * 交回模型让它照着重写计划（CC 计划卡同款：`Reject` / `Revise…` / `What should
 * change?` / `Back` / `Revise`）。工具卡没有这一颗（场景 9）。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatAppInTurn,
  screen,
  fireEvent,
  act,
  sendCommand,
} from "./test-utils";
import {
  BASH_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from "wave-agent-sdk/constants";

const showPlan = () => {
  act(() => {
    sendCommand("showConfirmation", {
      confirmationId: "plan-revise",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## Test Plan\n- Step 1",
    });
  });
};

const showBash = () => {
  act(() => {
    sendCommand("showConfirmation", {
      confirmationId: "bash-revise",
      toolName: BASH_TOOL_NAME,
      confirmationType: "命令执行待确认",
      toolInput: { command: "pnpm install" },
    });
  });
};

const reviseToggle = () => screen.getByTestId("confirmation-revise-toggle");
const reviseInput = () =>
  document.querySelector<HTMLTextAreaElement>(
    ".confirmation-revise-textarea",
  ) as HTMLTextAreaElement | null;
const reviseSubmit = () => screen.getByTestId("confirmation-revise-submit");
const sentMessages = (vscode: {
  postMessage: { mock: { calls: unknown[][] } };
}) => vscode.postMessage.mock.calls.map((c) => c[0]);

describe("计划卡的「修改…」", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("操作条是 [拒绝] [修改…] [批准并继续] [▾]（DOM = 视觉 = Tab 顺序）", async () => {
    renderChatAppInTurn();
    showPlan();

    const bar = document.querySelector(".confirmation-actions")!;
    const buttons = Array.from(
      bar.querySelectorAll<HTMLButtonElement>("button"),
    );
    expect(buttons.map((b) => b.textContent)).toEqual([
      "拒绝",
      "修改…",
      "批准并继续",
      "",
    ]);
    expect(buttons[0]).toHaveClass("confirmation-btn-reject");
    expect(reviseToggle()).toHaveClass("confirmation-btn-secondary");
    expect(buttons[2]).toHaveClass("confirmation-btn-apply");
    expect(buttons[3]).toHaveAttribute("aria-haspopup", "menu");
  });

  it("点「修改…」只展开意见框、不作任何答复；操作条换成 [返回] [修改]", async () => {
    const { vscode } = renderChatAppInTurn();
    showPlan();
    vscode.postMessage.mockClear();

    expect(reviseInput()).toBeNull();
    await act(async () => {
      fireEvent.click(reviseToggle());
    });

    expect(sentMessages(vscode)).toHaveLength(0);
    expect(reviseInput()).not.toBeNull();
    expect(screen.getByPlaceholderText("要怎么改？（发给模型）")).toBe(
      reviseInput(),
    );
    // 光标直接落在意见框里（用户下一步只剩打字）。
    expect(document.activeElement).toBe(reviseInput());
    // 批准与拒绝在第二步里暂时收起。
    expect(document.querySelector(".confirmation-btn-apply")).toBeNull();
    expect(document.querySelector(".confirmation-btn-reject")).toBe(
      reviseSubmit(),
    );
    expect(screen.getByTestId("confirmation-revise-back")).toHaveTextContent(
      "返回",
    );
  });

  it("意见为空时「修改」禁用，写了内容才可点（场景 6）", async () => {
    renderChatAppInTurn();
    showPlan();
    await act(async () => {
      fireEvent.click(reviseToggle());
    });

    expect(reviseSubmit()).toBeDisabled();
    await act(async () => {
      fireEvent.change(reviseInput()!, { target: { value: "   " } });
    });
    expect(reviseSubmit()).toBeDisabled();
    await act(async () => {
      fireEvent.change(reviseInput()!, { target: { value: "先补监控" } });
    });
    expect(reviseSubmit()).toBeEnabled();
  });

  it("写意见后点「修改」→ deny + message（本轮继续，模型照着重写）", async () => {
    const { vscode } = renderChatAppInTurn();
    showPlan();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(reviseToggle());
    });
    await act(async () => {
      fireEvent.change(reviseInput()!, {
        target: { value: "第二阶段先别接缓存，先补慢查询日志" },
      });
    });
    await act(async () => {
      fireEvent.click(reviseSubmit());
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    expect(sentMessages(vscode)).toEqual([
      {
        command: "confirmationResponse",
        confirmationId: "plan-revise",
        approved: true,
        decision: {
          behavior: "deny",
          message: "第二阶段先别接缓存，先补慢查询日志",
        },
      },
    ]);
  });

  it("意见框里按 Enter 提交，Shift+Enter 换行不提交", async () => {
    const { vscode } = renderChatAppInTurn();
    showPlan();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(reviseToggle());
    });
    await act(async () => {
      fireEvent.change(reviseInput()!, { target: { value: "方向不对" } });
    });
    await act(async () => {
      fireEvent.keyDown(reviseInput()!, { key: "Enter", shiftKey: true });
    });
    expect(sentMessages(vscode)).toHaveLength(0);

    await act(async () => {
      fireEvent.keyDown(reviseInput()!, { key: "Enter" });
    });
    expect(sentMessages(vscode)).toEqual([
      {
        command: "confirmationResponse",
        confirmationId: "plan-revise",
        approved: true,
        decision: { behavior: "deny", message: "方向不对" },
      },
    ]);
  });

  it("「返回」退回第一步：不答复、卡片仍待确认、焦点回到「修改…」", async () => {
    const { vscode } = renderChatAppInTurn();
    showPlan();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(reviseToggle());
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirmation-revise-back"));
    });

    expect(sentMessages(vscode)).toHaveLength(0);
    expect(reviseInput()).toBeNull();
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.activeElement).toBe(reviseToggle());
  });

  it("意见框开着时按 Esc 只退回第一步，不构成拒绝（场景 8）", async () => {
    const { vscode } = renderChatAppInTurn();
    showPlan();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(reviseToggle());
    });
    await act(async () => {
      fireEvent.keyDown(reviseInput()!, { key: "Escape" });
    });

    expect(sentMessages(vscode)).toHaveLength(0);
    expect(reviseInput()).toBeNull();
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();

    // 退回之后再按 Esc 才落到「Esc = 拒绝」（中止本轮）。
    await act(async () => {
      fireEvent.keyDown(reviseToggle(), { key: "Escape" });
    });
    expect(sentMessages(vscode)).toEqual([
      {
        command: "confirmationResponse",
        confirmationId: "plan-revise",
        approved: false,
      },
    ]);
  });

  it("工具卡没有「修改…」：否决只有「拒绝」，点下即中止（场景 9）", async () => {
    const { vscode } = renderChatAppInTurn();
    showBash();
    vscode.postMessage.mockClear();

    expect(screen.queryByTestId("confirmation-revise-toggle")).toBeNull();
    const reject = document.querySelector<HTMLButtonElement>(
      '[data-testid="confirmation-dismiss"]',
    )!;
    expect(reject).toHaveTextContent("拒绝");
    await act(async () => {
      fireEvent.click(reject);
    });

    expect(reviseInput()).toBeNull();
    expect(sentMessages(vscode)).toEqual([
      {
        command: "confirmationResponse",
        confirmationId: "bash-revise",
        approved: false,
      },
    ]);
  });
});
