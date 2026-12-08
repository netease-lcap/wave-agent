import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatApp,
  renderChatAppInTurn,
  screen,
  fireEvent,
  act,
  sendCommand,
} from "./test-utils";
import { MockDataGenerator } from "../fixtures/mockData";
import { EDIT_TOOL_NAME } from "wave-agent-sdk/constants";

// Switching to a side-by-side pane fires `focusInput`. When a confirm/rewind
// dialog is open in that pane its primary action should receive focus rather
// than the message input: the card is what the user has to answer, and the
// keyboard should work on it immediately after the switch. (A rewind modal
// still covers the input; a tool confirmation no longer hides it — the card
// lives in the message flow now — but focus still belongs to the card.)
describe("focusInput with an open dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function blurActive() {
    (document.activeElement as HTMLElement | null)?.blur();
  }

  it("focuses the message input when no dialog is open", () => {
    renderChatApp();

    blurActive();
    act(() => {
      sendCommand("focusInput");
    });

    expect(document.activeElement).toBe(screen.getByTestId("message-input"));
  });

  it("focuses the confirmation dialog primary button when a tool confirmation is open", async () => {
    renderChatAppInTurn();

    await act(async () => {
      sendCommand("showConfirmation", {
        confirmationId: "test_confirmation",
        toolName: EDIT_TOOL_NAME,
        confirmationType: "代码修改待确认",
        toolInput: {
          file_path: "test.ts",
          old_string: "old",
          new_string: "new",
        },
      });
    });

    const applyBtn = document.querySelector(
      ".confirmation-btn-apply",
    ) as HTMLElement;
    expect(applyBtn).not.toBeNull();
    // 卡进消息流之后输入框照旧可用（非模态），焦点只是优先给了待答的卡。
    expect(screen.getByTestId("message-input")).toBeVisible();

    blurActive();
    act(() => {
      sendCommand("focusInput");
    });

    expect(document.activeElement).toBe(applyBtn);
  });

  it("focuses the rewind confirm button when the rewind modal is open", async () => {
    renderChatApp();

    const messages = [
      MockDataGenerator.createUserMessage("Message 1", "msg-1"),
      MockDataGenerator.createAssistantMessage("Response 1", "msg-2"),
    ];
    act(() => {
      sendCommand("updateMessages", { messages });
    });

    // Open the rewind confirmation modal.
    await act(async () => {
      fireEvent.click(
        document.querySelector(
          '[data-testid="rewind-to-message"]',
        ) as HTMLElement,
      );
    });
    expect(screen.getByTestId("confirm-dialog-overlay")).toBeInTheDocument();

    const confirmBtn = screen.getByTestId("confirm-dialog-confirm");
    blurActive();
    act(() => {
      sendCommand("focusInput");
    });

    expect(document.activeElement).toBe(confirmBtn);
  });
});
