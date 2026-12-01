import { describe, it, expect, beforeEach } from "vitest";
import {
  renderChatApp,
  render,
  screen,
  within,
  fireEvent,
  sendCommand,
  fireInput,
  waitFor,
  createMockVscode,
} from "./test-utils";
import { ChatApp } from "../../src/components/ChatApp";

/**
 * Helper: set contenteditable text and fire input event
 */
async function typeMessage(text: string) {
  const input = screen.getByTestId("message-input");
  input.textContent = text;
  Object.defineProperty(input, "innerText", {
    value: text,
    configurable: true,
    writable: true,
  });
  await fireInput(input, { inputType: "insertText" });
}

/**
 * Type body text while keeping the read-only edit chip in place (mirrors the real
 * editing flow where the chip precedes the editable body). Replaces only the body
 * text node so `.queued-edit-chip` stays in the DOM and edit mode is preserved.
 */
async function typeEditBody(text: string) {
  const input = screen.getByTestId("message-input");
  const chip = input.querySelector(".queued-edit-chip");
  // Keep the chip, replace everything after it with a single space + body node.
  while (input.lastChild && input.lastChild !== chip) {
    input.removeChild(input.lastChild);
  }
  input.appendChild(document.createTextNode(" "));
  input.appendChild(document.createTextNode(text));
  Object.defineProperty(input, "innerText", {
    value: `编辑队列消息 ${text}`,
    configurable: true,
    writable: true,
  });
  await fireInput(input, { inputType: "insertText" });
}

/**
 * 在输入框现有内容之后追加文字（等价于用户把光标放到末尾继续打字）。
 * 与 `typeEditBody` 不同，它不依赖 chip 是否存在——编辑态被自动退出之后，
 * 用户就是接着往框里打字的。
 */
async function appendToInput(text: string) {
  const input = screen.getByTestId("message-input");
  input.appendChild(document.createTextNode(text));
  await fireInput(input, { inputType: "insertText" });
}

function itemText(id: string): string {
  const item = screen.getByTestId(`queued-item-${id}`);
  return item.querySelector(".queued-item-text")?.textContent ?? "";
}

function clickHeader() {
  const header = screen
    .getByTestId("queued-message-list")
    .querySelector(".queued-message-list-header") as HTMLElement;
  fireEvent.click(header);
}

describe("Message Queue Features", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should show the count "消息队列 (N)" in the header', () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [
        { id: "q1", content: "Queued 1" },
        { id: "q2", content: "Queued 2" },
        { id: "q3", content: "Queued 3" },
      ],
    });

    const queuePanel = screen.getByTestId("queued-message-list");
    expect(queuePanel).toHaveTextContent("消息队列 (3)");
  });

  it("should default to collapsed showing only the first item, and expand to show all on header click", () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [
        { id: "q1", content: "Queued 1" },
        { id: "q2", content: "Queued 2" },
      ],
    });

    // Collapsed by default: only first item, chevron SVG not rotated (no `expanded`)
    expect(screen.getByTestId("queued-item-q1")).toBeInTheDocument();
    expect(screen.queryByTestId("queued-item-q2")).not.toBeInTheDocument();
    const collapsedChevron = screen
      .getByTestId("queued-message-list")
      .querySelector(".queued-chevron");
    expect(collapsedChevron).toBeTruthy();
    expect(collapsedChevron?.classList.contains("expanded")).toBe(false);

    // Expand: both items, chevron SVG rotated (`expanded`)
    clickHeader();
    expect(screen.getByTestId("queued-item-q1")).toBeInTheDocument();
    expect(screen.getByTestId("queued-item-q2")).toBeInTheDocument();
    expect(
      screen
        .getByTestId("queued-message-list")
        .querySelector(".queued-chevron.expanded"),
    ).toBeTruthy();

    // Collapse again
    clickHeader();
    expect(screen.queryByTestId("queued-item-q2")).not.toBeInTheDocument();
  });

  it("should delete a queued message by id via deleteQueuedMessageById", () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Queued 1" }] });

    fireEvent.click(screen.getByTestId("queued-delete-q1"));

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const deleteMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "deleteQueuedMessageById",
    );
    expect(deleteMsg).toBeDefined();
    expect(deleteMsg.id).toBe("q1");

    // Optimistic removal empties the queue and hides the panel
    expect(screen.queryByTestId("queued-message-list")).not.toBeInTheDocument();
  });

  it("should force-send a queued message and remove it when clicking the inline ↑ send button", () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [{ id: "q1", content: "Send me now" }],
    });

    const sendBtn = screen.getByTestId("queued-send-q1");
    expect(sendBtn).toHaveAttribute("aria-label", "立即发送");

    vscode.postMessage.mockClear();
    fireEvent.click(sendBtn);

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);

    // force-send: sendMessage carries the item's text with force:true
    const sendMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "sendMessage",
    );
    expect(sendMsg).toBeDefined();
    expect(sendMsg.text).toBe("Send me now");
    expect(sendMsg.force).toBe(true);

    // followed by removing it from the queue by id
    const deleteMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "deleteQueuedMessageById",
    );
    expect(deleteMsg).toBeDefined();
    expect(deleteMsg.id).toBe("q1");

    // Optimistic removal empties the queue and hides the panel
    expect(screen.queryByTestId("queued-message-list")).not.toBeInTheDocument();
  });

  it("should enter editing mode and insert the inline chip + body into the input when clicking edit", async () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [{ id: "q1", content: "Editable text" }],
    });

    const input = screen.getByTestId("message-input");

    // No inline edit chip before clicking edit
    expect(input.querySelector(".queued-edit-chip")).toBeNull();

    fireEvent.click(screen.getByTestId("queued-edit-q1"));

    // The read-only inline chip "编辑队列消息" appears inside the input,
    // and the queued item is marked as editing.
    await waitFor(() => {
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull();
    });
    const chip = input.querySelector(".queued-edit-chip") as HTMLElement;
    expect(chip).toHaveTextContent("编辑队列消息");
    expect(chip.getAttribute("data-queued-edit-chip")).toBe("true");
    expect(chip.contentEditable).toBe("false");
    expect(screen.getByTestId("queued-item-q1").className).toMatch(/editing/);

    // The edited content is loaded into the input body alongside the chip
    await waitFor(() => {
      expect(input.textContent).toContain("Editable text");
    });
  });

  it("should exit editing mode when the inline chip is removed from the input", async () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [{ id: "q1", content: "Editable text" }],
    });

    const input = screen.getByTestId("message-input");
    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull(),
    );
    expect(screen.getByTestId("queued-item-q1").className).toMatch(/editing/);

    // Simulate the user deleting the read-only chip (e.g. via backspace):
    // remove it from the DOM and fire an input event. handleInput detects the
    // missing chip and calls onCancelQueuedEdit, clearing editing state.
    const chip = input.querySelector(".queued-edit-chip") as HTMLElement;
    chip.remove();
    Object.defineProperty(input, "innerText", {
      value: "Editable text",
      configurable: true,
      writable: true,
    });
    await fireInput(input, { inputType: "deleteContentBackward" });

    await waitFor(() => {
      expect(screen.getByTestId("queued-item-q1").className).not.toMatch(
        /editing/,
      );
    });
  });

  it("should submit the edit via updateQueuedMessage when sending in editing mode", async () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(
        screen.getByTestId("message-input").querySelector(".queued-edit-chip"),
      ).not.toBeNull(),
    );

    vscode.postMessage.mockClear();
    await typeEditBody("New text");
    // While streaming the send button is not rendered; the edit is submitted
    // by pressing Enter in the input.
    fireEvent.keyDown(screen.getByTestId("message-input"), { key: "Enter" });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const updateMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "updateQueuedMessage",
    );
    expect(updateMsg).toBeDefined();
    expect(updateMsg.id).toBe("q1");
    expect(updateMsg.text).toBe("New text");

    // Editing mode is cleared after submit
    await waitFor(() => {
      expect(
        screen.getByTestId("message-input").querySelector(".queued-edit-chip"),
      ).toBeNull();
    });
  });

  it("should show a banner and exit editing when receiving updateQueuedMessageMissing", async () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(
        screen.getByTestId("message-input").querySelector(".queued-edit-chip"),
      ).not.toBeNull(),
    );

    sendCommand("updateQueuedMessageMissing");

    // Banner appears with the expected copy
    await waitFor(() => {
      expect(screen.getByTestId("queue-edit-warning")).toBeInTheDocument();
    });
    expect(screen.getByTestId("queue-edit-warning")).toHaveTextContent(
      "编辑的队列消息已不存在！",
    );

    // Editing mode is cleared
    expect(
      screen.queryByText("q1", { selector: ".queued-item.editing" }),
    ).not.toBeInTheDocument();
  });

  it("should exit editing when a queue update no longer contains the edited message", async () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    const input = screen.getByTestId("message-input");
    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull(),
    );
    expect(screen.getByTestId("queued-item-q1").className).toMatch(/editing/);

    // 队列消息被 SDK 自己派发出去（本轮结束 → 宿主推一份不含它的队列）。
    sendCommand("updateQueue", { queue: [] });

    // 编辑态自愈：id 已不在队列里，chip 随之消失，输入框回到普通发送态。
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).toBeNull(),
    );
    // 原文已经随那条队列消息发走了，输入框不保留重复副本。
    expect(input.textContent).toBe("");
  });

  it("should send a new message (never updateQueuedMessage) after the edited queue message is dispatched", async () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    const input = screen.getByTestId("message-input");
    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull(),
    );

    // 编辑中途那条队列消息自己派发出去了。
    sendCommand("updateQueue", { queue: [] });
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).toBeNull(),
    );

    // 用户接着在输入框里写新内容，然后回车。
    await appendToInput("接着写的新内容");

    vscode.postMessage.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    // 幽灵编辑态会让回车走 updateQueuedMessage（发不出去还清空输入框）。
    expect(
      sentMessages.find(
        (m: Record<string, unknown>) => m.command === "updateQueuedMessage",
      ),
    ).toBeUndefined();

    const sendMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "sendMessage",
    );
    expect(sendMsg).toBeDefined();
    expect(sendMsg.text).toBe("接着写的新内容");
  });

  it("should keep the whole body when the user rewrote it before the queue drained", async () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    const input = screen.getByTestId("message-input");
    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull(),
    );

    // 用户把原文整段改掉，随后队列消息被派发出去。
    await typeEditBody("Rewritten body");
    sendCommand("updateQueue", { queue: [] });
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).toBeNull(),
    );

    // 改过的正文不是原文的前缀：整份留着（宁可重复也不丢字）。
    expect(input.textContent).toBe(" Rewritten body");

    vscode.postMessage.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });

    const sendMsg = vscode.postMessage.mock.calls
      .map((c) => c[0])
      .find((m: Record<string, unknown>) => m.command === "sendMessage");
    expect(sendMsg).toBeDefined();
    expect(sendMsg.text).toBe("Rewritten body");
  });

  it("should keep the text typed before the queue drained instead of swallowing it", async () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Old text" }] });

    const input = screen.getByTestId("message-input");
    fireEvent.click(screen.getByTestId("queued-edit-q1"));
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).not.toBeNull(),
    );

    // 用户在编辑框里续写，随后队列消息被派发出去。
    await appendToInput(" plus more");
    sendCommand("updateQueue", { queue: [] });
    await waitFor(() =>
      expect(input.querySelector(".queued-edit-chip")).toBeNull(),
    );

    // 续写的字还在，已经发走的原文不再重复出现。
    expect(input.textContent).toBe(" plus more");

    vscode.postMessage.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const sendMsg = sentMessages.find(
      (m: Record<string, unknown>) => m.command === "sendMessage",
    );
    expect(sendMsg).toBeDefined();
    expect(sendMsg.text).toBe("plus more");
    expect(
      sentMessages.find(
        (m: Record<string, unknown>) => m.command === "updateQueuedMessage",
      ),
    ).toBeUndefined();
  });

  it("abort should NOT clear the queue", () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Queued 1" }] });

    const queuePanel = screen.getByTestId("queued-message-list");
    expect(queuePanel).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("abort-btn"));

    expect(queuePanel).toBeInTheDocument();
    expect(itemText("q1")).toBe("Queued 1");
  });

  it("new message should prioritize over queue when not streaming", async () => {
    const { vscode } = renderChatApp();

    sendCommand("updateQueue", { queue: [{ id: "q1", content: "Queued 1" }] });

    vscode.postMessage.mockClear();
    await typeMessage("New Message");
    fireEvent.click(screen.getByTestId("send-btn"));

    const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
    const sendMsg = sentMessages.find(
      (m: Record<string, unknown>) =>
        m.command === "sendMessage" && m.text === "New Message",
    );
    expect(sendMsg).toBeDefined();
  });

  it("editing a queued message should not leak the edit chip into sibling panes", async () => {
    // Simulate a split-view layout: two ChatApp instances sharing the same window.
    // Both panes receive the same queued message. Clicking edit in pane A must only
    // insert the "编辑队列消息" chip into pane A's input — pane B's input must stay
    // untouched. (Previously loadQueuedEditContent used window.postMessage, which is
    // received by every pane's MessageInput listener.)
    const containerA = document.createElement("div");
    const containerB = document.createElement("div");
    document.body.append(containerA, containerB);
    render(<ChatApp vscode={createMockVscode()} />, { container: containerA });
    render(<ChatApp vscode={createMockVscode()} />, { container: containerB });

    sendCommand("authStatusResponse", { isAuthenticated: true });
    sendCommand("startStreaming");
    sendCommand("updateQueue", {
      queue: [{ id: "q1", content: "Editable text" }],
    });

    const inputA = within(containerA).getByTestId("message-input");
    const inputB = within(containerB).getByTestId("message-input");
    expect(inputA.querySelector(".queued-edit-chip")).toBeNull();
    expect(inputB.querySelector(".queued-edit-chip")).toBeNull();

    // Click edit in pane A only.
    fireEvent.click(within(containerA).getByTestId("queued-edit-q1"));

    // Pane A enters edit mode (chip + body loaded)...
    await waitFor(() => {
      expect(inputA.querySelector(".queued-edit-chip")).not.toBeNull();
    });
    expect(inputA.textContent).toContain("Editable text");

    // ...but pane B's input must remain untouched.
    expect(inputB.querySelector(".queued-edit-chip")).toBeNull();
  });
});
