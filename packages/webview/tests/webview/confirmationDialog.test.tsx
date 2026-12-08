import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatAppInTurn,
  screen,
  fireEvent,
  act,
  sendCommand,
  waitFor,
  pinScrollBoxHeight,
} from "./test-utils";
import {
  EDIT_TOOL_NAME,
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  WRITE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
} from "wave-agent-sdk/constants";

describe("Confirmation Dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 「更多允许选项」下拉（spec ui/confirm-ui.md「确认操作面板按钮布局」场景 4）：
  // 放宽档（跳过权限确认 / 允许本会话编辑某目录 / 不再询问 / 自动接受后续修改）只在
  // 菜单展开时才挂进 DOM，所以断言它们之前先点开 ▾；没有放宽档的卡不渲染这颗键。
  const openMoreMenu = () => {
    const toggle = screen.getByTestId("confirmation-more-toggle");
    fireEvent.click(toggle);
  };

  it("should show compact confirmation dialog for ExitPlanMode without inline plan preview", async () => {
    renderChatAppInTurn();

    const planContent = "## Test Plan\n- Step 1\n- Step 2";

    // Simulate a confirmation request for ExitPlanMode tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_plan_confirmation",
        toolName: EXIT_PLAN_MODE_TOOL_NAME,
        confirmationType: "计划待确认",
        planContent: planContent,
      });
    });

    // Verify confirmation dialog is visible
    const confirmationDialog = document.querySelector(".confirmation-dialog");
    expect(confirmationDialog).toBeInTheDocument();

    // The plan is carried by each host (JB editor tab / VSCE preview panel / desktop Plan
    // panel), never rendered inline inside the shared confirmation dialog (确认框变小).
    expect(
      document.querySelector(".plan-content-preview"),
    ).not.toBeInTheDocument();

    // Verify buttons
    const applyBtn = document.querySelector(".confirmation-btn-apply");
    expect(applyBtn).toHaveTextContent("批准并继续");
    // 放宽档在「更多允许选项」菜单里（spec「确认操作面板按钮布局」场景 4）
    openMoreMenu();
    expect(
      screen.getByRole("menuitem", { name: "批准并自动接受后续修改" }),
    ).toBeInTheDocument();
  });

  it("should show confirmation dialog for code modification tools", async () => {
    renderChatAppInTurn();

    // Simulate a confirmation request for Edit tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation_123",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "test.ts",
          old_string: "old",
          new_string: "new",
        },
      });
    });

    // Verify confirmation dialog is visible
    const confirmationDialog = document.querySelector(".confirmation-dialog");
    expect(confirmationDialog).toBeInTheDocument();

    // Verify dialog content
    const title = document.querySelector(".confirmation-title");
    expect(title).toHaveTextContent("代码修改待确认");

    // Verify buttons are present
    const applyBtn = document.querySelector(".confirmation-btn-apply");
    expect(applyBtn).toHaveTextContent("批准并继续");
    // 否决是操作条最左那颗「拒绝」；审批卡不再有右上角关闭键（卡长在消息流里，
    // 那颗叉读起来是「删除这条消息」，CC 桌面端审批卡同样是操作条里的 Deny）。
    const rejectBtn = document.querySelector(".confirmation-btn-reject");
    expect(rejectBtn).toHaveTextContent("拒绝");
    expect(document.querySelector(".confirmation-close-btn")).toBeNull();

    // 卡片在流里、输入框常驻可用（spec ui/confirm-ui.md「确认卡长在消息流里」
    // 场景 3）：确认期间还能继续打字、继续排队。
    expect(screen.queryByTestId("message-input")).toBeVisible();
  });

  it("should show confirmation dialog for command execution tools", async () => {
    renderChatAppInTurn();

    // Simulate a confirmation request for Bash tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation_456",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "rm -rf temp/" },
      });
    });

    // Verify confirmation dialog content for bash command
    const title = document.querySelector(".confirmation-title");
    expect(title).toHaveTextContent("命令执行待确认");
  });

  it("keeps focus where it was when the dialog opens (no focus steal)", async () => {
    renderChatAppInTurn();

    // renderChatAppInTurn() focuses the message input on mount; record it as the
    // pre-dialog focus. (Don't compare against body — the input, not body, is
    // the active element before the dialog opens.)
    const initialFocus = document.activeElement;

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "focus_check",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "npm install" },
      });
    });

    // Opening the dialog deliberately does NOT move focus (spec「确认弹窗
    // 焦点圈」场景 1：焦点保持原位) — the user may be typing when it pops
    // up, in this pane or a sibling one.
    expect(document.activeElement).toBe(initialFocus);

    // DOM order matches the visual left-to-right order: [拒绝] [批准并继续] [▾]
    // （spec「确认操作面板按钮布局」场景 1/2）。允许侧的其余档位收在 ▾ 的菜单
    // 里，所以这一行只有这三颗；安全侧的否决最先可达、批准类收尾，与 CC
    // 桌面端审批卡（Deny / Allow once + More allow options ▾）同序。
    const actionBar = document.querySelector(".confirmation-actions")!;
    const buttons = Array.from(
      actionBar.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
    );
    expect(buttons[0]).toHaveClass("confirmation-btn-reject");
    expect(buttons[0]).toHaveTextContent("拒绝");
    const primary = buttons[1]!;
    expect(primary).toHaveClass("confirmation-btn-apply");
    expect(primary).toHaveTextContent("批准并继续");
    const moreToggle = buttons[2]!;
    expect(moreToggle).toHaveAttribute("aria-haspopup", "menu");
    expect(moreToggle).toHaveAttribute("aria-label", "更多允许选项");
    expect(buttons).toHaveLength(3);
  });

  it("should send approval response when clicking apply button", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    // Simulate confirmation request
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation_789",
        toolName: WRITE_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "new_file.ts",
          content: 'console.log("hello");',
        },
      });
    });

    // Click apply button
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    // Verify confirmation dialog is hidden
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    // Verify input is visible again
    expect(screen.getByTestId("message-input")).toBeVisible();

    // Verify approval message was sent to extension
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_confirmation_789",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: undefined,
      },
    });
  });

  it("should send rejection response when pressing Escape", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    // Simulate confirmation request
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation_reject",
        toolName: "SomeOtherTool",
        confirmationType: "操作待确认",
        toolInput: {},
      });
    });

    // 焦点在卡片上按 Esc = 拒绝（spec「确认卡的焦点与快捷键」场景 4）。
    // 卡片是非模态的，键从卡内冒泡才算 —— 焦点在输入框里按 Esc 是中断本轮，
    // 那条由输入框自己处理（见 askUserQuestion 的「输入框 Esc」用例）。
    await act(async () => {
      fireEvent.keyDown(document.querySelector(".confirmation-dialog")!, {
        key: "Escape",
      });
    });

    // Verify confirmation dialog is hidden
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    // Verify input is visible again
    expect(screen.getByTestId("message-input")).toBeVisible();

    // Verify rejection message was sent to extension
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_confirmation_reject",
      approved: false,
    });
  });

  it("should send rejection response when clicking the reject button", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation_close_btn",
        toolName: "SomeOtherTool",
        confirmationType: "操作待确认",
        toolInput: {},
      });
    });

    await act(async () => {
      fireEvent.click(
        document.querySelector('[data-testid="confirmation-dismiss"]')!,
      );
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_confirmation_close_btn",
      approved: false,
    });
  });

  it("should handle multiple confirmation requests sequentially", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    // First confirmation request
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "confirmation_1",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: { file_path: "file1.ts" },
      });
    });

    // Verify first confirmation is visible
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "代码修改待确认",
    );

    // Approve first confirmation
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    // Verify dialog is hidden
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    // Second confirmation request
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "confirmation_2",
        toolName: "SomeOtherTool",
        confirmationType: "操作待确认",
        toolInput: {},
      });
    });

    // Verify second confirmation is visible with correct content
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "操作待确认",
    );

    // Reject second confirmation via Esc key
    await act(async () => {
      fireEvent.keyDown(
        document.querySelector(".confirmation-dialog") || document.body,
        { key: "Escape" },
      );
    });

    // Verify both responses were sent
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "confirmation_1",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: undefined,
      },
    });
    expect(sentMessages[1]).toEqual({
      command: "confirmationResponse",
      confirmationId: "confirmation_2",
      approved: false,
    });
  });

  it("should handle multiple simultaneous confirmation requests in a queue", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    // Send first confirmation request
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "conf_1",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: { file_path: "file1.ts" },
      });
    });

    // Verify first confirmation is visible
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "代码修改待确认",
    );

    // Send second confirmation request while first is still showing
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "conf_2",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "ls" },
      });
    });

    // Still should show first confirmation
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "代码修改待确认",
    );

    // Approve first confirmation
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    // Verify second confirmation is now visible
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "命令执行待确认",
    );

    // Approve second confirmation
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    // Verify dialog is hidden and input is visible
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("message-input")).toBeVisible();

    // Verify both responses were sent
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "conf_1",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: undefined,
      },
    });
    expect(sentMessages[1]).toEqual({
      command: "confirmationResponse",
      confirmationId: "conf_2",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: undefined,
      },
    });
  });

  it("should handle confirmation for different tool types correctly", async () => {
    renderChatAppInTurn();

    const toolTests = [
      { toolName: EDIT_TOOL_NAME, expectedType: "代码修改待确认" },
      { toolName: WRITE_TOOL_NAME, expectedType: "代码修改待确认" },
      { toolName: BASH_TOOL_NAME, expectedType: "命令执行待确认" },
      { toolName: "SomeOtherTool", expectedType: "操作待确认" },
    ];

    for (const { toolName, expectedType } of toolTests) {
      // Show confirmation
      await act(async () => {
        sendCommand("showConfirmation", {
          confirmationId: `test_${toolName}`,
          toolName: toolName,
          confirmationType: expectedType,
          toolInput: {},
        });
      });

      // Verify correct confirmation type
      expect(document.querySelector(".confirmation-title")).toHaveTextContent(
        expectedType,
      );

      // Dismiss the dialog
      await act(async () => {
        fireEvent.click(
          document.querySelector(".confirmation-btn-apply") as HTMLElement,
        );
      });
      expect(
        document.querySelector(".confirmation-dialog"),
      ).not.toBeInTheDocument();
    }
  });

  it("keeps the input usable while the confirmation is shown", async () => {
    renderChatAppInTurn();

    // Verify input is initially visible
    expect(screen.getByTestId("message-input")).toBeVisible();

    // Show confirmation
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_input_hidden",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {},
      });
    });

    // 输入框照常可见可用（spec「确认卡长在消息流里」场景 3）：卡片进流之后它
    // 不再被顶替，发出去的消息进排队。
    expect(screen.queryByTestId("message-input")).toBeVisible();

    // Verify confirmation dialog is visible
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();

    // Approve confirmation
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    // Verify input becomes visible again
    expect(screen.getByTestId("message-input")).toBeVisible();
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
  });

  it("should show auto-confirm button for MCP tools with correct text", async () => {
    const { vscode } = renderChatAppInTurn();

    // Simulate confirmation request for MCP tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_mcp_confirmation",
        toolName: "mcp__fetch__web_fetch",
        confirmationType: "操作待确认",
        toolInput: { url: "https://example.com" },
      });
    });

    const confirmationDialog = document.querySelector(".confirmation-dialog");
    expect(confirmationDialog).toBeInTheDocument();

    // Verify apply button shows "批准并继续"
    expect(document.querySelector(".confirmation-btn-apply")).toHaveTextContent(
      "批准并继续",
    );

    // 放宽档收在「更多允许选项」菜单里：收起时不在 DOM，点开 ▾ 才是菜单项
    expect(
      screen.queryByText("是，且不再询问：mcp__fetch__web_fetch"),
    ).not.toBeInTheDocument();
    openMoreMenu();
    const autoBtn = screen.getByRole("menuitem", {
      name: "是，且不再询问：mcp__fetch__web_fetch",
    });

    // Click auto-confirm and verify decision
    vscode.postMessage.mockClear();
    await act(async () => {
      fireEvent.click(autoBtn as HTMLElement);
    });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_mcp_confirmation",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionRule: "mcp__fetch__web_fetch",
      },
    });
  });

  it("should send allow decision for MCP tools when clicking apply", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    // Simulate confirmation request for MCP tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_mcp_apply",
        toolName: "mcp__tavily__search",
        confirmationType: "操作待确认",
        toolInput: { query: "test query" },
      });
    });

    // Click apply button
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_mcp_apply",
      approved: true,
      decision: {
        behavior: "allow",
      },
    });
  });

  it("should show file path for write and edit tool confirmations", async () => {
    renderChatAppInTurn();

    // Test Write tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_write_file_path",
        toolName: WRITE_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "src/utils/helper.ts",
          content: "export const x = 1;",
        },
      });
    });

    const confirmationDialog = document.querySelector(".confirmation-dialog");
    expect(confirmationDialog).toBeInTheDocument();
    expect(document.querySelector(".confirmation-file-path")).toHaveTextContent(
      "src/utils/helper.ts",
    );

    // Approve to dismiss
    await act(async () => {
      fireEvent.click(
        document.querySelector(".confirmation-btn-apply") as HTMLElement,
      );
    });
    expect(confirmationDialog).not.toBeInTheDocument();

    // Test Edit tool
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_edit_file_path",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "src/components/App.tsx",
          old_string: "old",
          new_string: "new",
        },
      });
    });

    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-file-path")).toHaveTextContent(
      "src/components/App.tsx",
    );
  });

  it("should show the real diff when a Write overwrites an existing file", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_write_old_content",
        toolName: WRITE_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "src/utils/helper.ts",
          content: "export const x = 2;",
        },
        // SDK 在弹卡前读了被覆盖文件的原文：这张卡按真实差异渲染，不是整份新增。
        oldContent: "export const x = 1;",
      });
    });

    const removed = document.querySelector(".diff-line-removed");
    expect(removed).toBeInTheDocument();
    expect(removed).toHaveTextContent("export const x = 1;");
    expect(document.querySelector(".diff-line-added")).toHaveTextContent(
      "export const x = 2;",
    );
  });

  it("should fall back to an all-added diff when a Write has no oldContent", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_write_new_file",
        toolName: WRITE_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "src/utils/new.ts",
          content: "export const y = 1;",
        },
      });
    });

    expect(
      document.querySelector(".diff-line-removed"),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".diff-line-added")).toHaveTextContent(
      "export const y = 1;",
    );
  });

  it("should show bypass button for Bash tool and send bypassPermissions decision", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_bash_bypass",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "ls -la" },
      });
    });

    openMoreMenu();
    const bypassBtn = screen.queryByRole("menuitem", {
      name: "是，并跳过权限确认",
    });
    expect(bypassBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(bypassBtn as HTMLElement);
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_bash_bypass",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: "bypassPermissions",
      },
    });
  });

  it("should show bypass button for ExitPlanMode and send bypassPermissions decision", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_exit_plan_bypass",
        toolName: EXIT_PLAN_MODE_TOOL_NAME,
        confirmationType: "计划待确认",
        planContent: "## Test Plan\n- Step 1",
      });
    });

    openMoreMenu();
    const bypassBtn = screen.queryByRole("menuitem", {
      name: "是，并跳过权限确认",
    });
    expect(bypassBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(bypassBtn as HTMLElement);
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_exit_plan_bypass",
      approved: true,
      decision: {
        behavior: "allow",
        newPermissionMode: "bypassPermissions",
      },
    });
  });

  // PS 会话的确认卡：同一套卡片、同一个「不再询问」按钮，但写回去的规则必须
  // 是 `PowerShell(...)`——`Bash(Get-ChildItem*)` 在 PS 会话里永远不匹配，等于
  // 让用户点了个不生效的「不再询问」。
  it("suggests a PowerShell(...) rule for a PowerShell confirmation", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_ps_rule",
        toolName: POWERSHELL_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "Get-ChildItem -Recurse -Filter *.ts" },
        suggestedPrefix: "Get-ChildItem",
      });
    });

    // The command line is rendered by the shared shell branch.
    expect(document.querySelector(".confirmation-command")).toHaveTextContent(
      "Get-ChildItem -Recurse -Filter *.ts",
    );

    openMoreMenu();
    const autoButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => b.textContent?.includes("不再询问：Get-ChildItem"))!;
    expect(autoButton).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(autoButton);
    });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sentMessages.find(
      (m) => m.command === "confirmationResponse",
    );
    expect(response.decision.newPermissionRule).toBe(
      "PowerShell(Get-ChildItem)",
    );
  });

  it("should show bypass button even when persistent option is hidden", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_bash_bypass_dangerous",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "rm -rf temp/" },
        hidePersistentOption: true,
      });
    });

    // Auto ("don't ask again") button hidden, bypass button still visible
    expect(
      screen.queryByText("是，且在此工作目录下不再询问此命令"),
    ).not.toBeInTheDocument();
    openMoreMenu();
    expect(
      screen.getByRole("menuitem", { name: "是，并跳过权限确认" }),
    ).toBeInTheDocument();
  });

  it("should not show bypass button for non-Bash tools", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_edit_no_bypass",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "test.ts",
          old_string: "old",
          new_string: "new",
        },
      });
    });

    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(screen.queryByText("是，并跳过权限确认")).not.toBeInTheDocument();
  });

  it("should offer adding an out-of-Safe-Zone directory to the session Safe Zone", async () => {
    const { vscode } = renderChatAppInTurn();
    vscode.postMessage.mockClear();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_edit_add_dir",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "/other/project/test.ts",
          old_string: "old",
          new_string: "new",
        },
        hidePersistentOption: true,
        outsideSafeZoneDirectory: "/other/project",
      });
    });

    // The auto-accept button is hidden out-of-zone, but the add-directory option
    // names the target's last path segment.
    expect(screen.queryByText("是，且自动接受修改")).not.toBeInTheDocument();
    openMoreMenu();
    const addDirBtn = screen.getByRole("menuitem", {
      name: "是，且允许本会话编辑 project/",
    });

    await act(async () => {
      fireEvent.click(addDirBtn as HTMLElement);
    });

    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toEqual({
      command: "confirmationResponse",
      confirmationId: "test_edit_add_dir",
      approved: true,
      decision: {
        behavior: "allow",
        newAdditionalDirectory: "/other/project",
      },
    });
  });

  it("should not offer the add-directory option when the target is inside the Safe Zone", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_edit_inside_zone",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "test.ts",
          old_string: "old",
          new_string: "new",
        },
      });
    });

    expect(screen.queryByText(/是，且允许本会话编辑/)).not.toBeInTheDocument();
  });

  it("should not offer the add-directory option for Bash even if the host sends it", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_bash_add_dir",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "ls /other/project" },
        hidePersistentOption: true,
        outsideSafeZoneDirectory: "/other/project",
      });
    });

    expect(screen.queryByText(/是，且允许本会话编辑/)).not.toBeInTheDocument();
  });

  it("should not show bypass button for Bash tool in plan mode", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_bash_plan_no_bypass",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "ls -la" },
        permissionMode: "plan",
      });
    });

    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(screen.queryByText("是，并跳过权限确认")).not.toBeInTheDocument();
  });

  it("should still show bypass button for ExitPlanMode in plan mode", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_exit_plan_mode_bypass",
        toolName: EXIT_PLAN_MODE_TOOL_NAME,
        confirmationType: "计划待确认",
        planContent: "## Test Plan\n- Step 1",
        permissionMode: "plan",
      });
    });

    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    openMoreMenu();
    expect(
      screen.getByRole("menuitem", { name: "是，并跳过权限确认" }),
    ).toBeInTheDocument();
  });
});

describe("AskUserQuestion Other input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const showAskUser = (questions: unknown[]) => {
    act(() => {
      sendCommand("showConfirmation", {
        confirmationId: "ask-user-other",
        toolName: ASK_USER_QUESTION_TOOL_NAME,
        confirmationType: "需要确认",
        toolInput: { questions },
      });
    });
  };

  const singleQuestion = [
    {
      question: "单选：选哪个方案？",
      options: [{ label: "方案 A" }, { label: "方案 B" }],
      multiSelect: false,
    },
  ];

  const waitForDialog = () =>
    waitFor(() => {
      expect(
        document.querySelector(".confirmation-dialog"),
      ).toBeInTheDocument();
    });

  it("should not show the other textarea until Other is selected", async () => {
    renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Selecting a normal option keeps the textarea hidden
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Selecting Other reveals the textarea
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
  });

  it("shows a grey 输入自定义回答... hint before Other is selected, replaced by the textarea after", async () => {
    renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    // Not selected: grey hint visible (option-description style), no textarea
    const hint = document.querySelector(".other-option .option-description");
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveTextContent("输入自定义回答...");
    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Select Other: hint is replaced by the textarea
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(
      document.querySelector(".other-option .option-description"),
    ).not.toBeInTheDocument();
  });

  it("multi-select: shows the hint before checking Other and replaces it after", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "多选：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    expect(
      document.querySelector(".other-option .option-description"),
    ).toHaveTextContent("输入自定义回答...");

    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(
      document.querySelector(".other-option .option-description"),
    ).not.toBeInTheDocument();
  });

  it("should submit the typed custom answer for single-select", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "自定义答案" },
      });
    });

    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.click(document.querySelector(".confirmation-btn-apply")!);
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const message = JSON.parse(response.decision.message).answers;
    expect(message["单选：选哪个方案？"]).toBe("自定义答案");
  });

  it("should keep typed content when switching away from Other and back", async () => {
    renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    // Select Other and type
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "自定义答案" },
      });
    });

    // Switch back to 方案 A -> textarea hides
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    await waitFor(() => {
      expect(
        document.querySelector(".other-text-input"),
      ).not.toBeInTheDocument();
    });

    // Select Other again -> content is restored
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(
      (document.querySelector(".other-text-input") as HTMLTextAreaElement)
        .value,
    ).toBe("自定义答案");
  });

  it("should not let focusing elements change the selected answer", async () => {
    renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    // Select 方案 A
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    expect(
      document.querySelector('.option-item[data-option-index="0"]')?.className,
    ).toContain("selected");

    // The textarea must not exist (Other not selected), so it can never
    // swallow the answer when focus passes over it.
    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Focusing the Other label itself does not change the answer
    act(() => {
      fireEvent.focus(document.querySelector(".other-option")!);
    });
    expect(
      document.querySelector('.option-item[data-option-index="0"]')?.className,
    ).toContain("selected");
    expect(document.querySelector(".other-option")?.className).not.toContain(
      "selected",
    );
  });

  it("multi-select: shows textarea on checking Other and keeps content", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "多选：哪些模块？",
        options: [{ label: "客户档案" }, { label: "合同管理" }],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Check Other -> textarea appears
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "数据看板" },
      });
    });

    // Uncheck Other -> textarea hides, content kept
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(
        document.querySelector(".other-text-input"),
      ).not.toBeInTheDocument();
    });

    // Re-check Other -> content restored
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(
      (document.querySelector(".other-text-input") as HTMLTextAreaElement)
        .value,
    ).toBe("数据看板");
  });

  it("multi-select: does not submit the other text when Other is unchecked", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser([
      {
        question: "多选：哪些模块？",
        options: [{ label: "客户档案" }, { label: "合同管理" }],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    // Select 客户档案
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="checkbox"]',
        )!,
      );
    });
    // Check Other and type
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "数据看板" },
      });
    });
    // Uncheck Other again -> typed content must not be submitted
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(
        document.querySelector(".other-text-input"),
      ).not.toBeInTheDocument();
    });

    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.click(document.querySelector(".confirmation-btn-apply")!);
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const message = JSON.parse(response.decision.message).answers;
    expect(message["多选：哪些模块？"]).toEqual(["客户档案"]);
  });

  it("multi-select: submits both options and the custom answer", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser([
      {
        question: "多选：哪些模块？",
        options: [{ label: "客户档案" }, { label: "合同管理" }],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="checkbox"]',
        )!,
      );
    });
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "数据看板" },
      });
    });

    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.click(document.querySelector(".confirmation-btn-apply")!);
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const message = JSON.parse(response.decision.message).answers;
    expect(message["多选：哪些模块？"]).toEqual(["客户档案", "数据看板"]);
  });

  it("multi-question: answering q1 enables 下一个 without other input interference", async () => {
    renderChatAppInTurn();
    showAskUser([
      ...singleQuestion,
      {
        question: "第二个问题：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: false,
      },
    ]);
    await waitForDialog();

    // q1: select 方案 A
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });

    // 下一个 must be enabled (answer intact) and the textarea must not exist
    const nextBtn = document.querySelector(
      ".confirmation-btn-secondary",
    ) as HTMLButtonElement;
    expect(nextBtn).toBeInTheDocument();
    expect(nextBtn.disabled).toBe(false);
    expect(document.querySelector(".other-text-input")).not.toBeInTheDocument();

    // Navigate to q2
    act(() => {
      fireEvent.click(nextBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第二个问题",
      );
    });
  });

  it("carousel navigation: fixed 上一个/下一个/提交回答, questions wrap around", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser([
      ...singleQuestion,
      {
        question: "第二个问题：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: false,
      },
      {
        question: "第三个问题：确认发布？",
        options: [{ label: "是" }, { label: "否" }],
        multiSelect: false,
      },
    ]);
    await waitForDialog();

    const navButtonLabels = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          ".question-navigation .confirmation-btn",
        ),
      ).map((b) => b.textContent!.trim());
    const navHint = () =>
      document.querySelector("[data-testid='question-navigation-hint']");

    // Q1: the carousel shows all three buttons — DOM/visual order is
    // 上一个 → 下一个 → 提交回答 (primary last). 提交恒可点（未答只给「还有 N
    // 题未答」提示，ask-user-tool.md「多问题循环轮播」场景 7）；上一个/下一个
    // always enabled regardless of answer state.
    expect(navButtonLabels()).toEqual(["上一个", "下一个", "提交回答⏎"]);
    expect(navHint()).toHaveTextContent("还有 3 题未答");
    const nextBtn = document.querySelector(
      '.question-navigation .confirmation-btn-secondary[aria-label="下一个"]',
    ) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    const prevBtn = document.querySelector(
      '.question-navigation .confirmation-btn-secondary[aria-label="上一个"]',
    ) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(false);
    const submitBtn = document.querySelector(
      ".question-navigation .confirmation-btn-apply",
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    // 提交恒可点，所以 ⏎ 提示恒在。
    expect(
      document.querySelector(".question-navigation .btn-enter-hint"),
    ).toBeInTheDocument();

    // Answer Q1 -> 提交 still clickable (Q2/Q3 unanswered, hint follows); click
    // into Q2
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    expect(navHint()).toHaveTextContent("还有 2 题未答");
    act(() => {
      fireEvent.click(nextBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第二个问题",
      );
    });

    // Q2 (middle question): the same fixed three buttons — both nav buttons
    // enabled (上一个 always lets you revisit previous answers), 提交 still
    // clickable with the unanswered hint.
    expect(navButtonLabels()).toEqual(["上一个", "下一个", "提交回答⏎"]);
    expect(navHint()).toHaveTextContent("还有 2 题未答");
    expect(prevBtn.disabled).toBe(false);
    const nextBtn2 = document.querySelector(
      '.question-navigation .confirmation-btn-secondary[aria-label="下一个"]',
    ) as HTMLButtonElement;
    expect(nextBtn2.disabled).toBe(false);

    // 上一个 works even though Q2 is unanswered; Q1 answer kept
    act(() => {
      fireEvent.click(prevBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "单选：选哪个方案？",
      );
    });
    expect(
      document.querySelector('.option-item[data-option-index="0"] input')!,
    ).toBeChecked();

    // Wrap-around: on Q1 the 上一个 button jumps to the LAST question.
    act(() => {
      fireEvent.click(prevBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第三个问题",
      );
    });

    // And 下一个 on the last question wraps back to Q1.
    act(() => {
      fireEvent.click(nextBtn2);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "单选：选哪个方案？",
      );
    });

    // Arrow keys cycle the carousel too (← back to the last question, → back).
    // 卡进消息流后 ← / → 只在焦点落卡内时生效（非模态：输入框里按箭头是移光标，
    // 不能把题目翻过去），所以这些按键派发到卡片根节点，而不是 window。
    const dialogEl = document.querySelector<HTMLElement>(
      ".confirmation-dialog",
    )!;
    act(() => {
      fireEvent.keyDown(dialogEl, { key: "ArrowLeft" });
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第三个问题",
      );
    });
    act(() => {
      fireEvent.keyDown(dialogEl, { key: "ArrowRight" });
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "单选：选哪个方案？",
      );
    });

    // Clickable segmented progress: segment 1 is done (Q1 answered), others
    // not; clicking a segment jumps straight to that question.
    const segs = document.querySelectorAll<HTMLButtonElement>(
      ".question-progress-seg",
    );
    expect(segs.length).toBe(3);
    expect(segs[0]).toHaveClass("done");
    expect(segs[1]).not.toHaveClass("done");
    act(() => {
      fireEvent.click(segs[2]);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第三个问题",
      );
    });

    // Q3 (last question): same fixed buttons — 提交 clickable, hint still says
    // how many are unanswered
    expect(navButtonLabels()).toEqual(["上一个", "下一个", "提交回答⏎"]);
    expect(submitBtn.disabled).toBe(false);
    expect(navHint()).toHaveTextContent("还有 2 题未答");

    // Jump back to Q2 via the progress bar, answer it, then return to Q3.
    act(() => {
      fireEvent.click(segs[1]);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第二个问题",
      );
    });
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    expect(navHint()).toHaveTextContent("还有 1 题未答"); // Q3 still unanswered
    act(() => {
      fireEvent.click(segs[2]);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第三个问题",
      );
    });

    // Answer Q3 -> all answered, hint disappears; clicking submits all answers
    // at once
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    expect(submitBtn.disabled).toBe(false);
    expect(
      document.querySelector(".question-navigation .btn-enter-hint"),
    ).toBeInTheDocument();
    expect(navHint()).toBeNull();
    // Every answered segment is marked done.
    expect(
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(".question-progress-seg"),
      ).every((s) => s.classList.contains("done")),
    ).toBe(true);
    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.click(submitBtn);
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const message = JSON.parse(response.decision.message).answers;
    expect(message["单选：选哪个方案？"]).toBe("方案 A");
    expect(message["第二个问题：选择语言？"]).toBe("TypeScript");
    expect(message["第三个问题：确认发布？"]).toBe("是");
  });

  it("carousel: Enter inside the Other textarea submits even with questions left unanswered", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser([
      ...singleQuestion,
      {
        question: "第二个问题：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: false,
      },
      {
        question: "第三个问题：确认发布？",
        options: [{ label: "是" }, { label: "否" }],
        multiSelect: false,
      },
    ]);
    await waitForDialog();

    // Answer Q1, then jump to Q3 via the progress bar, leaving Q2 unanswered.
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    act(() => {
      fireEvent.click(
        document.querySelectorAll<HTMLButtonElement>(
          ".question-progress-seg",
        )[2],
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第三个问题",
      );
    });
    // Pick Other on Q3 and type a custom answer.
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    act(() => {
      fireEvent.change(document.querySelector(".other-text-input")!, {
        target: { value: "自定义发布" },
      });
    });

    // Enter 与「提交回答」等价：Q2 未答也照常提交，未答的题在载荷里整条省略
    // （ask-user-tool.md「多问题循环轮播」场景 8 / 10）。
    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.keyDown(document.querySelector(".other-text-input")!, {
        key: "Enter",
      });
    });
    await waitFor(() => {
      expect(
        document.querySelector(".confirmation-dialog"),
      ).not.toBeInTheDocument();
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const message = JSON.parse(response.decision.message).answers;
    expect(message["单选：选哪个方案？"]).toBe("方案 A");
    expect(message["第三个问题：确认发布？"]).toBe("自定义发布");
    expect("第二个问题：选择语言？" in message).toBe(false);
  });

  it("should focus the other textarea when Other is selected (mouse or Space)", async () => {
    renderChatAppInTurn();
    showAskUser(singleQuestion);
    await waitForDialog();

    // Mouse: clicking the Other radio reveals and focuses the textarea
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(document.activeElement).toHaveClass("other-text-input");

    // Switch back to a normal option: textarea hides again
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    await waitFor(() => {
      expect(
        document.querySelector(".other-text-input"),
      ).not.toBeInTheDocument();
    });

    // Keyboard: selecting Other with Space focuses the textarea
    act(() => {
      fireEvent.keyDown(document.querySelector(".other-option")!, {
        key: " ",
      });
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(document.activeElement).toHaveClass("other-text-input");
  });

  it("multi-select: checking Other focuses the textarea", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "多选：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="checkbox"]')!,
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".other-text-input")).toBeInTheDocument();
    });
    expect(document.activeElement).toHaveClass("other-text-input");
  });

  it("should not steal focus when switching to a question that already has Other selected", async () => {
    renderChatAppInTurn();
    showAskUser([
      ...singleQuestion,
      {
        question: "第二个问题：选择语言？",
        options: [{ label: "TypeScript" }, { label: "Python" }],
        multiSelect: false,
      },
    ]);
    await waitForDialog();

    // q1: answer with a normal option so navigation is enabled
    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });

    // Go to q2 and select Other -> textarea focuses
    act(() => {
      fireEvent.click(document.querySelector(".confirmation-btn-secondary")!);
    });
    act(() => {
      fireEvent.click(
        document.querySelector('.other-option input[type="radio"]')!,
      );
    });
    await waitFor(() => {
      expect(document.activeElement).toHaveClass("other-text-input");
    });

    // Simulate a real user: go back to q1, then forward to q2 again.
    // Focus must not jump into the textarea.
    const prevBtn = document.querySelector(
      '.question-navigation .confirmation-btn-secondary[aria-label="上一个"]',
    ) as HTMLButtonElement;
    act(() => {
      fireEvent.click(prevBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "单选：选哪个方案？",
      );
    });
    const nextBtn = document.querySelector(
      '.question-navigation .confirmation-btn-secondary[aria-label="下一个"]',
    ) as HTMLButtonElement;
    act(() => {
      fireEvent.click(nextBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "第二个问题",
      );
    });
    expect(document.activeElement).not.toHaveClass("other-text-input");
  });

  describe("AskUserQuestion option group roving + modal focus trap", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    const showAskUser = (questions: unknown[]) => {
      act(() => {
        sendCommand("showConfirmation", {
          confirmationId: "ask-user-roving",
          toolName: ASK_USER_QUESTION_TOOL_NAME,
          confirmationType: "需要确认",
          toolInput: { questions },
        });
      });
    };

    const twoOptionQuestion = [
      {
        question: "选哪个方案？",
        options: [{ label: "方案 A" }, { label: "方案 B" }],
        multiSelect: false,
      },
    ];

    const optionLabels = () =>
      Array.from(document.querySelectorAll<HTMLElement>(".option-item"));

    it("opens without taking focus; every option is a Tab stop", async () => {
      renderChatAppInTurn();
      // Opening the dialog deliberately does NOT put focus inside it (spec
      // 「确认弹窗焦点圈」场景 1)：the user may be typing when it pops up and
      // reaches the options with Tab or a click. Where focus lands instead is
      // not asserted: a real browser leaves focus on <body> after this
      // re-render, and the only thing the spec forbids is the dialog taking it.
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      expect(
        document
          .querySelector(".confirmation-dialog")!
          .contains(document.activeElement),
      ).toBe(false);
      // Every option still holds its own Tab stop (plain Tab traversal,
      // matching Claude's IDE/desktop AskUserQuestion).
      const labels = optionLabels();
      expect(labels.filter((l) => l.tabIndex === 0).length).toBe(labels.length);
    });

    it("Arrow keys do not move focus between options; Tab does", async () => {
      renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      const labels = optionLabels();
      // Opening doesn't move focus, so simulate the keyboard user Tabbing into
      // the dialog first (a dispatched keydown performs no default focus move).
      act(() => {
        labels[0].focus();
      });
      expect(document.activeElement).toBe(labels[0]);
      // Arrow keys are not option navigation: focus stays put (matching CC).
      for (const key of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]) {
        act(() => {
          fireEvent.keyDown(labels[0], { key });
        });
        expect(document.activeElement).toBe(labels[0]);
      }
      // Tab steps through the option labels in DOM order (the "Other" item is
      // in the sequence). A dispatched keydown never performs the browser's own
      // Tab focus move, so step manually.
      const other = document.querySelector<HTMLElement>(".other-option")!;
      expect(optionLabels().map((l) => l.dataset.optionIndex)).toEqual([
        "0",
        "1",
        "other",
      ]);
      act(() => {
        labels[1].focus();
      });
      expect(document.activeElement).toBe(labels[1]);
      act(() => {
        other.focus();
      });
      expect(document.activeElement).toBe(other);
    });

    it("Space selects the focused option; selection survives focus moves", async () => {
      renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      const labels = optionLabels();
      // Space selects the focused option (单选=替换为该选项).
      act(() => {
        fireEvent.keyDown(labels[0], { key: " " });
      });
      expect(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      ).toBeChecked();
      // Moving focus away and back keeps the selection.
      act(() => {
        labels[1].focus();
      });
      expect(document.activeElement).toBe(labels[1]);
      expect(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      ).toBeChecked();
      act(() => {
        labels[0].focus();
      });
      expect(document.activeElement).toBe(labels[0]);
      expect(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      ).toBeChecked();
    });

    it("Enter on an option submits even while unanswered (no select)", async () => {
      const { vscode } = renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      const labels = optionLabels();
      expect(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      ).not.toBeChecked();
      vscode.postMessage.mockClear();
      // Enter 与「提交回答」等价：未答也提交（整条省略），但它不负责选中
      // 选项（ask-user-tool.md「多问题循环轮播」场景 10）。
      act(() => {
        fireEvent.keyDown(labels[0], { key: "Enter" });
      });
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).not.toBeInTheDocument();
      });
      const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
      const response = sent.find((m) => m.command === "confirmationResponse");
      expect(response).toBeDefined();
      expect(JSON.parse(response.decision.message).answers).toEqual({});
    });

    it("Enter on an option submits once the single question is answered (does not change selection)", async () => {
      const { vscode } = renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      const labels = optionLabels();
      // 空格选中「方案 A」，焦点移到「方案 B」后按 Enter：不应改选中项，
      // 而应提交当前答案（Enter 仅用于提交）。
      act(() => {
        fireEvent.keyDown(labels[0], { key: " " });
      });
      expect(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      ).toBeChecked();
      act(() => {
        labels[1].focus();
      });
      vscode.postMessage.mockClear();
      act(() => {
        fireEvent.keyDown(labels[1], { key: "Enter" });
      });
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).not.toBeInTheDocument();
      });
      const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
      const response = sent.find((m) => m.command === "confirmationResponse");
      expect(response).toBeDefined();
      expect(response.decision.behavior).toBe("allow");
      const message = JSON.parse(response.decision.message).answers;
      expect(message["选哪个方案？"]).toBe("方案 A");
    });

    it("multi-question: Enter on an option submits the answered questions and omits the rest", async () => {
      const { vscode } = renderChatAppInTurn();
      showAskUser([
        {
          question: "Q1",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
        },
        {
          question: "Q2",
          options: [{ label: "C" }, { label: "D" }],
          multiSelect: false,
        },
      ]);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });

      // 答完 Q1 后，在 Q1 选项上按 Enter：Q2 未答 → 无动作。
      act(() => {
        fireEvent.click(
          document.querySelector(
            '.option-item[data-option-index="0"] input[type="radio"]',
          )!,
        );
      });
      const q1FirstOption = document.querySelector<HTMLElement>(
        '.option-item[data-option-index="0"]',
      )!;
      vscode.postMessage.mockClear();
      act(() => {
        fireEvent.keyDown(q1FirstOption, { key: "Enter" });
      });
      // Q2 未答不再拦截提交：Enter 与「提交回答」等价，未答的题整条省略。
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).not.toBeInTheDocument();
      });
      const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
      const response = sent.find((m) => m.command === "confirmationResponse");
      expect(response).toBeDefined();
      const message = JSON.parse(response.decision.message).answers;
      expect(message["Q1"]).toBe("A");
      expect("Q2" in message).toBe(false);
    });

    it("keeps the card tab order but does not trap Tab (non-modal)", async () => {
      renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      const dialog = document.querySelector(".confirmation-dialog")!;
      // With the question unanswered the enabled focusables are the collapse
      // toggle, the three option labels, the submit button (now always
      // clickable) and the close button.
      const enabled = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.tabIndex !== -1);
      const first = enabled[0];
      const last = enabled[enabled.length - 1];
      expect(enabled.length).toBe(6);

      // 卡住在消息流里、输入框一直可用 ⇒ 非模态：Tab 在两端都不再被拦，
      // 焦点照浏览器的顺序走出卡片进下一块（输入框）。`fireEvent` 返回 false
      // 表示默认行为被 `preventDefault()` 吃掉，所以这里断言没被拦。
      last.focus();
      let notPrevented = true;
      act(() => {
        notPrevented = fireEvent.keyDown(last, { key: "Tab" });
      });
      expect(notPrevented).toBe(true);
      expect(document.activeElement).toBe(last);
      first.focus();
      act(() => {
        notPrevented = fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
      });
      expect(notPrevented).toBe(true);
      expect(document.activeElement).toBe(first);
    });

    it("returns focus to the pre-dialog element on dismiss", async () => {
      renderChatAppInTurn();
      const input = document.querySelector<HTMLElement>(
        '[data-testid="message-input"]',
      )!;
      act(() => {
        input.focus();
      });
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });
      // Opening never takes focus into the dialog. Where it goes in the
      // meantime is the browser's business (it drops to <body>); what the
      // user gets back is the input they were typing in, restored on dismiss.
      const dialogEl = document.querySelector(".confirmation-dialog")!;
      expect(dialogEl.contains(document.activeElement)).toBe(false);
      act(() => {
        fireEvent.click(document.querySelector(".confirmation-close-btn")!);
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(input);
      });
    });

    it("switching to the next question moves focus to its option group (never drops to body)", async () => {
      renderChatAppInTurn();
      showAskUser([
        {
          question: "Q1",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
        },
        {
          question: "Q2",
          options: [{ label: "C" }, { label: "D" }],
          multiSelect: false,
        },
      ]);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });

      // Answer Q1 (the "下一个" button becomes enabled).
      act(() => {
        fireEvent.click(
          document.querySelector(
            '.option-item[data-option-index="0"] input[type="radio"]',
          )!,
        );
      });
      // Click "下一个": the nav button the user is on becomes disabled on the
      // unanswered Q2, which would drop focus to body — focus must instead
      // land on Q2's roving option so the user can keep answering.
      act(() => {
        fireEvent.click(
          document.querySelector(
            ".question-navigation .confirmation-btn-secondary",
          )!,
        );
      });
      await waitFor(() => {
        expect(
          document.querySelector(".question-header-chip"),
        ).toHaveTextContent("Q2");
      });
      expect(document.activeElement).toHaveClass("option-item");
      expect(document.activeElement?.textContent).toContain("C");
    });

    it("Arrow keys inside the Other textarea edit text, not roving navigation", async () => {
      renderChatAppInTurn();
      showAskUser(twoOptionQuestion);
      await waitFor(() => {
        expect(
          document.querySelector(".confirmation-dialog"),
        ).toBeInTheDocument();
      });

      // Select "Other" (Space) so the textarea appears and is focused.
      const other = document.querySelector<HTMLElement>(".other-option")!;
      act(() => {
        fireEvent.keyDown(other, { key: " " });
      });
      await waitFor(() => {
        expect(document.querySelector(".other-text-input")).toBeInTheDocument();
      });
      const textarea =
        document.querySelector<HTMLTextAreaElement>(".other-text-input")!;
      expect(document.activeElement).toBe(textarea);

      // Keys while typing must keep text-editing semantics (caret movement),
      // not trigger any dialog-level shortcut.
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
        act(() => {
          fireEvent.keyDown(textarea, { key });
        });
        expect(document.activeElement).toBe(textarea);
      }
      // Space typed inside the textarea must not toggle the "Other" option.
      act(() => {
        fireEvent.keyDown(textarea, { key: " " });
      });
      expect(document.activeElement).toBe(textarea);
      expect(other).toHaveClass("selected");
      // Every option remains a Tab stop.
      expect(other.tabIndex).toBe(0);
    });
  });
});

describe("AskUserQuestion 选项区折叠", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const showAskUser = (
    questions: unknown[],
    confirmationId = "ask-collapse",
  ) => {
    act(() => {
      sendCommand("showConfirmation", {
        confirmationId,
        toolName: ASK_USER_QUESTION_TOOL_NAME,
        confirmationType: "需要确认",
        toolInput: { questions },
      });
    });
  };

  const questions = [
    {
      question: "Q1 选哪个？",
      options: [{ label: "方案 A" }, { label: "方案 B" }],
      multiSelect: false,
    },
    {
      question: "Q2 选择语言？",
      options: [{ label: "TypeScript" }, { label: "Python" }],
      multiSelect: false,
    },
  ];

  const waitForDialog = () =>
    waitFor(() => {
      expect(
        document.querySelector(".confirmation-dialog"),
      ).toBeInTheDocument();
    });

  const toggle = () =>
    screen.getByTestId("confirmation-collapse-toggle") as HTMLButtonElement;

  const dialogEl = () => document.querySelector(".confirmation-dialog")!;

  const navLabels = () =>
    Array.from(
      document.querySelectorAll(".question-navigation .confirmation-btn"),
    ).map((b) => b.textContent!.trim());

  // 折叠的像素级结果（选项区真的被收掉、弹窗变矮、消息列表拿回空间）属于视觉
  // 回归，交给 e2e/confirm-collapse.e2e.ts；这里锁的是更稳的那套契约：状态类 +
  // aria + DOM 归属 + 交互后果。
  it("folds the option area, keeping the question chip, progress bar and nav bar", async () => {
    renderChatAppInTurn();
    showAskUser(questions);
    await waitForDialog();

    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(toggle()).toHaveAccessibleName("折叠选项");
    const list = document.querySelector(".options-list");
    expect(list).toBeInTheDocument();

    act(() => {
      fireEvent.click(toggle());
    });

    expect(dialogEl()).toHaveClass("is-options-collapsed");
    // 收起 ≠ 卸载：列表节点留在 DOM 上，滚动位置由组件显式保存/回填。
    expect(document.querySelector(".options-list")).toBe(list);
    // 上下文（题干、题号进度）与底部三按钮留在原位。
    expect(screen.getByTestId("question-progress-bar")).toBeInTheDocument();
    expect(document.querySelector(".question-header-chip")).toHaveTextContent(
      "Q1 选哪个？",
    );
    expect(navLabels()).toEqual(["上一个", "下一个", "提交回答⏎"]);
    // 折叠键自身转为「展开」语义。
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveAccessibleName("展开选项");

    act(() => {
      fireEvent.click(toggle());
    });
    expect(dialogEl()).not.toHaveClass("is-options-collapsed");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps answers, Other text, current question and list scroll offset across a fold", async () => {
    // 列表得真的溢出，scrollTop 才留得住：内容放得下时浏览器会把它夹回 0。
    // 高度在挂载前就由样式表给（组件挂载后立刻读/写滚动位置）。
    const restore = pinScrollBoxHeight(".options-list", 100);
    try {
      renderChatAppInTurn();
      // Q2 多给几项，选项列表才能长出 100px 的视口。
      showAskUser([
        questions[0],
        {
          question: "Q2 选择语言？",
          options: Array.from({ length: 8 }, (_, i) => ({
            label: `语言 ${i}`,
          })),
          multiSelect: false,
        },
      ]);
      await waitForDialog();

      // Q1：选中「其他」并输入自定义答案。
      act(() => {
        fireEvent.click(
          document.querySelector(
            '.option-item[data-option-index="other"] input',
          )!,
        );
      });
      const otherInput = (await waitFor(() => {
        const el =
          document.querySelector<HTMLTextAreaElement>(".other-text-input");
        expect(el).toBeInTheDocument();
        return el!;
      })) as HTMLTextAreaElement;
      act(() => {
        fireEvent.change(otherInput, { target: { value: "自定义回答" } });
      });

      // 切到 Q2（当前题号 = 1），并给选项列表一个滚动位置。
      act(() => {
        fireEvent.click(
          document.querySelector(
            '.question-navigation [aria-label="下一个"]',
          ) as HTMLElement,
        );
      });
      const list = document.querySelector<HTMLElement>(".options-list")!;
      list.scrollTop = 120;

      act(() => {
        fireEvent.click(toggle());
      });
      act(() => {
        fireEvent.click(toggle());
      });

      // 当前题号仍在 Q2。
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "Q2 选择语言？",
      );
      // 列表滚动位置回填（display:none 会丢掉它）。
      expect(
        document.querySelector<HTMLElement>(".options-list")!.scrollTop,
      ).toBe(120);
      // Q1 的「其他」输入内容仍在（切回 Q1 验证）。
      act(() => {
        fireEvent.click(
          document.querySelector(
            '.question-navigation [aria-label="上一个"]',
          ) as HTMLElement,
        );
      });
      expect(
        document.querySelector<HTMLTextAreaElement>(".other-text-input")!.value,
      ).toBe("自定义回答");
    } finally {
      restore();
    }
  });

  it("drops the folded options from the Tab cycle", async () => {
    renderChatAppInTurn();
    showAskUser([questions[0]]);
    await waitForDialog();

    act(() => {
      fireEvent.click(toggle());
    });

    // 选项标签降为 tabIndex=-1 —— display:none 之外的第二道保险：折叠后它们
    // 既不占位也不在 Tab 顺序里（卡不再自建焦点圈，顺序就是浏览器的顺序）。
    for (const el of document.querySelectorAll(".option-item")) {
      expect((el as HTMLElement).tabIndex).toBe(-1);
    }

    // 折叠也不改变非模态语义：关闭键上按 Tab 照样不被拦。
    const close = document.querySelector<HTMLElement>(
      ".confirmation-close-btn",
    )!;
    close.focus();
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(close, { key: "Tab" });
    });
    expect(notPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
  });

  it("renders the collapse toggle only for AskUserQuestion", async () => {
    renderChatAppInTurn();
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "bash-collapse",
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command: "pnpm test" },
      });
    });
    await waitForDialog();
    expect(screen.queryByTestId("confirmation-collapse-toggle")).toBeNull();
    // 审批卡头部不再有叉：否决是操作条最左那颗「拒绝」。
    expect(document.querySelector(".confirmation-close-btn")).toBeNull();
    expect(screen.getByTestId("confirmation-dismiss")).toHaveTextContent(
      "拒绝",
    );
  });

  it("resets a folded dialog back to expanded when the next queued confirmation shows", async () => {
    renderChatAppInTurn();
    showAskUser([questions[0]], "ask-collapse-1");
    await waitForDialog();

    // 答完唯一一题后收起，再从折叠态提交（提交按钮不在被收起的区域内）。
    act(() => {
      fireEvent.click(
        document.querySelector('.option-item[data-option-index="0"] input')!,
      );
    });
    act(() => {
      fireEvent.click(toggle());
    });
    expect(dialogEl()).toHaveClass("is-options-collapsed");
    act(() => {
      fireEvent.click(
        document.querySelector(
          ".question-navigation .confirmation-btn-apply",
        ) as HTMLElement,
      );
    });

    // 队列里的下一个确认（新 confirmationId → ChatApp 换 key 重挂载）总是展开态。
    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "ask-collapse-2",
        toolName: ASK_USER_QUESTION_TOOL_NAME,
        confirmationType: "需要确认",
        toolInput: {
          questions: [
            {
              question: "Q9 队列里的下一题？",
              options: [{ label: "确定" }],
              multiSelect: false,
            },
          ],
        },
      });
    });
    await waitFor(() => {
      expect(document.querySelector(".question-header-chip")).toHaveTextContent(
        "Q9 队列里的下一题？",
      );
    });
    expect(dialogEl()).not.toHaveClass("is-options-collapsed");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });
});

// 别处答掉了这条审批（手机远控页 / 另一个宿主窗口）：宿主推 hideConfirmation，
// 页面只摘那一张卡。见 spec ui/confirm-ui.md「同一条审批只有一份，谁答都算数」。
describe("hideConfirmation", () => {
  function showBash(confirmationId: string, command: string) {
    return act(async () => {
      sendCommand("showConfirmation", {
        confirmationId,
        toolName: BASH_TOOL_NAME,
        confirmationType: "命令执行待确认",
        toolInput: { command },
      });
    });
  }

  it("drops only that card, and the next queued one takes its place", async () => {
    renderChatAppInTurn();
    await showBash("conf-a", "ls");
    await showBash("conf-b", "pwd");

    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "命令执行待确认",
    );

    await act(async () => {
      sendCommand("hideConfirmation", { confirmationId: "conf-a" });
    });
    // 队列里还剩一条：卡还在，只是换成了下一条。
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
    expect(document.querySelector(".confirmation-title")).toHaveTextContent(
      "命令执行待确认",
    );

    await act(async () => {
      sendCommand("hideConfirmation", { confirmationId: "conf-b" });
    });
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
  });

  it("ignores an id that is not in the queue (self-answered card)", async () => {
    renderChatAppInTurn();
    await showBash("conf-a", "ls");

    // 本端自己点的批准/拒绝已经摘过这张卡，通知随后才到 —— 幂等、不误伤。
    await act(async () => {
      sendCommand("hideConfirmation", { confirmationId: "conf-unknown" });
    });
    expect(document.querySelector(".confirmation-dialog")).toBeInTheDocument();
  });
});

describe("AskUserQuestion option preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const showAskUser = (questions: unknown[]) => {
    act(() => {
      sendCommand("showConfirmation", {
        confirmationId: "ask-user-preview",
        toolName: ASK_USER_QUESTION_TOOL_NAME,
        confirmationType: "需要确认",
        toolInput: { questions },
      });
    });
  };

  const previewQuestion = [
    {
      question: "选哪个版式？",
      options: [
        {
          label: "方案 A",
          preview: "### 方案 A\n\n```\n+-----+\n| A   |\n+-----+\n```",
        },
        { label: "方案 B", preview: "### 方案 B\n\n两栏布局" },
      ],
      multiSelect: false,
    },
  ];

  const waitForDialog = () =>
    waitFor(() => {
      expect(
        document.querySelector(".confirmation-dialog"),
      ).toBeInTheDocument();
    });

  it("renders a preview panel and drops the Other row", async () => {
    renderChatAppInTurn();
    showAskUser(previewQuestion);
    await waitForDialog();

    expect(
      document.querySelector("[data-testid='option-preview']"),
    ).toBeInTheDocument();
    expect(
      document.querySelector(".question-body.is-preview"),
    ).toBeInTheDocument();
    expect(document.querySelector(".other-option")).not.toBeInTheDocument();
    expect(document.querySelector(".option-notes")).toBeInTheDocument();
    expect(
      document.querySelector("[data-testid='option-preview']"),
    ).toHaveTextContent("方案 A");
  });

  it("follows focus and hover, not selection", async () => {
    renderChatAppInTurn();
    showAskUser(previewQuestion);
    await waitForDialog();

    act(() => {
      fireEvent.focus(
        document.querySelector('.option-item[data-option-index="1"]')!,
      );
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='option-preview']"),
      ).toHaveTextContent("两栏布局");
    });

    // 悬停也切换（对齐 CC 桌面端：onFocus 与 onMouseEnter 是同一个处理函数），
    // 同样不改选中状态。
    act(() => {
      fireEvent.mouseEnter(
        document.querySelector('.option-item[data-option-index="0"]')!,
      );
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='option-preview']"),
      ).toHaveTextContent("方案 A");
    });
    expect(
      document.querySelector(
        '.option-item[data-option-index="0"] input[type="radio"]',
      ),
    ).not.toBeChecked();
  });

  it("shows a placeholder when the focused option has no preview text", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "选哪个版式？",
        options: [{ label: "方案 A", preview: "### A" }, { label: "方案 B" }],
      },
    ]);
    await waitForDialog();

    act(() => {
      fireEvent.focus(
        document.querySelector('.option-item[data-option-index="1"]')!,
      );
    });

    await waitFor(() => {
      expect(
        document.querySelector(".option-preview-empty"),
      ).toBeInTheDocument();
    });
  });

  it("sends the selected preview and the notes back as annotations", async () => {
    const { vscode } = renderChatAppInTurn();
    showAskUser(previewQuestion);
    await waitForDialog();

    act(() => {
      fireEvent.click(
        document.querySelector(
          '.option-item[data-option-index="0"] input[type="radio"]',
        )!,
      );
    });
    act(() => {
      fireEvent.change(
        document.querySelector(".option-notes input, .option-notes textarea")!,
        {
          target: { value: "列宽再宽一点" },
        },
      );
    });

    vscode.postMessage.mockClear();
    act(() => {
      fireEvent.click(document.querySelector(".confirmation-btn-apply")!);
    });

    const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sent.find((m) => m.command === "confirmationResponse");
    expect(response).toBeDefined();
    const payload = JSON.parse(response.decision.message);
    expect(payload.answers["选哪个版式？"]).toBe("方案 A");
    expect(payload.annotations["选哪个版式？"]).toEqual({
      preview: previewQuestion[0].options[0].preview,
      notes: "列宽再宽一点",
    });
  });

  it("stays a plain list when the question is multi-select", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "选哪些模块？",
        options: [
          { label: "模块 A", preview: "### A" },
          { label: "模块 B", preview: "### B" },
        ],
        multiSelect: true,
      },
    ]);
    await waitForDialog();

    expect(
      document.querySelector("[data-testid='option-preview']"),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".other-option")).toBeInTheDocument();
  });

  it("stays a plain list when every preview is blank", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "选哪个？",
        options: [{ label: "A", preview: "   " }, { label: "B" }],
      },
    ]);
    await waitForDialog();

    expect(
      document.querySelector("[data-testid='option-preview']"),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".other-option")).toBeInTheDocument();
  });

  it("decides preview per question instead of per prompt", async () => {
    renderChatAppInTurn();
    showAskUser([
      {
        question: "选哪个版式？",
        options: [{ label: "方案 A", preview: "### 方案 A" }],
      },
      {
        question: "选哪个范围？",
        options: [{ label: "大" }, { label: "小" }],
      },
    ]);
    await waitForDialog();

    expect(
      document.querySelector("[data-testid='option-preview']"),
    ).toBeInTheDocument();
    expect(document.querySelector(".other-option")).not.toBeInTheDocument();

    act(() => {
      fireEvent.click(document.querySelector('[aria-label="下一个"]')!);
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='option-preview']"),
      ).not.toBeInTheDocument();
      expect(document.querySelector(".other-option")).toBeInTheDocument();
    });
  });
});
