import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatAppInTurn,
  waitFor,
  fireEvent,
  act,
  sendCommand,
} from "./test-utils";
import { BASH_TOOL_NAME } from "wave-agent-sdk/constants";
import { MockDataGenerator } from "../fixtures/mockData";

describe("Bash Permission Fix", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should send correct permission rule without double asterisk", async () => {
    // 卡住在消息流里（流尾），空转录只有欢迎页、没有列表可挂。
    const { vscode } = renderChatAppInTurn();

    // Set initial state
    act(() => {
      sendCommand("setInitialState", {
        messages: [
          MockDataGenerator.createUserMessage("跑一下测试", "seed-user"),
        ],
        isStreaming: false,
        sessions: [],
        permissionMode: "default",
      });
    });

    // Show Bash confirmation with suggestedPrefix
    const suggestedPrefix = "npm run dev";
    act(() => {
      sendCommand("showConfirmation", {
        confirmationId: "bash-confirm-123",
        toolName: BASH_TOOL_NAME,
        confirmationType: "Bash 命令执行确认",
        toolInput: {
          command: "npm run dev:watch",
        },
        suggestedPrefix: suggestedPrefix,
      });
    });

    // Wait for confirmation dialog
    await waitFor(() => {
      expect(
        document.querySelector(".confirmation-dialog"),
      ).toBeInTheDocument();
    });

    // 放宽档（「是，且不再询问：<前缀>」）平铺在操作条里（spec「确认操作面板按钮布局」
    // 场景 4），不需要先点开任何菜单。
    const autoButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".confirmation-btn-auto"),
    ).find((b) => b.textContent?.includes(`不再询问：${suggestedPrefix}`))!;
    expect(autoButton).toBeInTheDocument();
    expect(autoButton).toHaveTextContent(`不再询问：${suggestedPrefix}`);

    // Clear previous messages
    vscode.postMessage.mockClear();

    await act(async () => {
      fireEvent.click(autoButton);
    });

    // Check the message sent back to extension
    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const response = sentMessages.find(
      (m) => m.command === "confirmationResponse",
    );
    expect(response).toBeDefined();
    expect(response.decision.newPermissionRule).toBe(
      `Bash(${suggestedPrefix})`,
    );
    // It should NOT contain ':*'
    expect(response.decision.newPermissionRule).not.toContain(":*");
  });
});
