/**
 * 「更多允许选项」下拉（spec ui/confirm-ui.md「确认操作面板按钮布局」场景 1 / 4 / 5）：
 * 允许侧的变体档位收进主按钮右侧的 ▾ 菜单里，操作条只留一次「批准并继续」。
 * 这里钉的是这颗下拉本身的行为 —— 展开后的清单、选一项即答复、收起不算拒绝、
 * 键盘可达；「哪些卡有放宽档」由 confirmationDialog.test.tsx 逐条覆盖。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatAppInTurn,
  screen,
  fireEvent,
  act,
  sendCommand,
} from "./test-utils";
import { BASH_TOOL_NAME, EDIT_TOOL_NAME } from "wave-agent-sdk/constants";

const showBash = () => {
  act(() => {
    sendCommand("showConfirmation", {
      confirmationId: "bash-more-menu",
      toolName: BASH_TOOL_NAME,
      confirmationType: "命令执行待确认",
      toolInput: { command: "pnpm install" },
    });
  });
};

const toggle = () => screen.getByTestId("confirmation-more-toggle");

describe("「更多允许选项」下拉", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("点 ▾ 展开菜单，逐项列出当前卡可用的放宽档；再点一次收起", async () => {
    renderChatAppInTurn();
    showBash();

    // 收起态：菜单项不在 DOM 里（放宽档不占操作条的位置）。
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      fireEvent.click(toggle());
    });

    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["是，并跳过权限确认", "是，且在此工作目录下不再询问此命令"]);

    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
  });

  it("选菜单里的档位即按该档答复，并收起菜单", async () => {
    const { vscode } = renderChatAppInTurn();
    showBash();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(toggle());
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "是，并跳过权限确认" }),
      );
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    const sent = vscode.postMessage.mock.calls.map((call) => call[0]);
    expect(sent).toEqual([
      {
        command: "confirmationResponse",
        confirmationId: "bash-more-menu",
        approved: true,
        decision: {
          behavior: "allow",
          newPermissionMode: "bypassPermissions",
        },
      },
    ]);
  });

  it("菜单里按 Esc 只收菜单，不构成拒绝（再按 Esc 才落到拒绝）", async () => {
    const { vscode } = renderChatAppInTurn();
    showBash();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(toggle());
    });
    await act(async () => {
      fireEvent.keyDown(
        screen.getByRole("menuitem", { name: "是，并跳过权限确认" }),
        { key: "Escape" },
      );
    });

    // 菜单收起、卡片还在、什么都没答回去。
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(vscode.postMessage).not.toHaveBeenCalled();

    // 焦点回到 ▾：菜单收起后不给用户留一个丢在 body 上的焦点。
    expect(document.activeElement).toBe(toggle());

    // 菜单已收起，这一次 Esc 才落到「Esc = 拒绝」。
    await act(async () => {
      fireEvent.keyDown(
        document.querySelector(".confirmation-dialog") as HTMLElement,
        { key: "Escape" },
      );
    });
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    const sent = vscode.postMessage.mock.calls.map((call) => call[0]);
    expect(sent[0]).toMatchObject({
      command: "confirmationResponse",
      confirmationId: "bash-more-menu",
      approved: false,
    });
  });

  it("点菜单以外的区域只收菜单，不构成拒绝", async () => {
    const { vscode } = renderChatAppInTurn();
    showBash();
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(toggle());
    });
    // useClickOutside 的监听器是延迟一帧注册的（避开打开菜单的那次 mousedown），
    // 先让那个 timer 跑完，再点外面。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });

    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(vscode.postMessage).not.toHaveBeenCalled();
  });

  it("键盘：展开后焦点进第一项，↑/↓ 在菜单项之间循环，Tab 收起菜单并回到 ▾", async () => {
    renderChatAppInTurn();
    showBash();

    await act(async () => {
      fireEvent.click(toggle());
    });
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);

    await act(async () => {
      fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(items[1]);

    await act(async () => {
      fireEvent.keyDown(items[1]!, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(items[0]);

    await act(async () => {
      fireEvent.keyDown(items[0]!, { key: "ArrowUp" });
    });
    expect(document.activeElement).toBe(items[1]);

    await act(async () => {
      fireEvent.keyDown(items[1]!, { key: "Tab" });
    });
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(toggle());
  });

  it("一张放宽档都没有的卡不渲染 ▾（hidePersistentOption 下没有「不再询问」档）", async () => {
    renderChatAppInTurn();
    act(() => {
      sendCommand("showConfirmation", {
        confirmationId: "edit-more-menu-empty",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "test.ts",
          old_string: "old",
          new_string: "new",
        },
        hidePersistentOption: true,
      });
    });

    // 安全区内的 Edit 只剩下「批准并继续」：既没有「不再询问」，也没有
    // 越界写入那档，▾ 整颗不渲染（spec 场景 4）。
    expect(
      document.querySelector('[data-testid="confirmation-more-toggle"]'),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector(".confirmation-btn-apply"),
    ).toBeInTheDocument();
  });
  it("菜单挂在 body 上，不在卡片里（否则被输入区压住）", async () => {
    renderChatAppInTurn();
    showBash();

    await act(async () => {
      fireEvent.click(toggle());
    });

    const menu = screen.getByRole("menu");
    // 卡片自己是 stacking context（`container-type`），菜单留在卡内就只跟卡内
    // 元素比层级，而排在消息列之后的输入区后画 —— 实测菜单下半截被输入框盖住。
    // 断「不在卡里」是因为真正的判据（绘制顺序）量不了，结构上也只有这一条路。
    expect(menu.closest(".confirmation-dialog")).toBeNull();
    expect(document.body.contains(menu)).toBe(true);
  });
});
