import { describe, it, expect, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";
import {
  renderChatApp,
  screen,
  sendCommand,
  sendHostMessage,
  fixtures,
  createMockVscode,
} from "./test-utils";
import { ChatApp } from "../../src/components/ChatApp";

// The message list (and thus the compaction hint) only renders once the
// conversation has at least one message; an empty conversation shows the
// welcome view instead. paneId tags the message for desktop split-view
// instances, which ignore untagged session-scoped commands.
function addUserMessage(paneId?: string) {
  sendCommand("updateMessages", {
    messages: [
      {
        id: "msg_user_1",
        role: "user",
        timestamp: "2024-01-01T00:00:00.000Z",
        blocks: [{ type: "text", content: "/compact" }],
      },
    ],
    ...(paneId ? { paneId } : {}),
  });
}

describe("Compaction hint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the temporary block in the reasoning-block shape while compacting and drops it on completion", () => {
    renderChatApp();
    addUserMessage();

    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();

    sendCommand("compactionStateChange", { isCompacting: true });

    const hint = screen.getByTestId("compaction-hint");
    expect(hint).toHaveTextContent("正在压缩对话");
    // 与思考块「生成中」同款的一行：圆点 + 标题，没有闪烁光标、
    // 没有折叠箭头、不是 button（生成中的思考块也不是）。
    expect(hint.querySelector(".reasoning-dot.compact-dot")).not.toBeNull();
    // 与真实压缩块同构：包着一层 .timeline-row（节点进 gutter、竖线由它画），
    // 这一段的收口也落在这一行上 —— 缺了这层，临时块会比真实块右缩 12px、
    // 也没有时间线（几何口径见 e2e compaction-hint-visible）。
    const row = hint.querySelector(".timeline-row.timeline-row--last");
    expect(row).not.toBeNull();
    // run 类挂在**虚拟行**上：临时块是列表里的一行，时间线的起收由 timelineRuns
    // 按「它也是一颗点」算出来，不是块自己写死的。这一轮只有它一颗点（用户消息
    // 不算点），所以判成 single —— 孤点不画竖线，与真实行同一套口径；连着上一条
    // 助手活动的 multi-dot 情形由 e2e compaction-hint-visible 覆盖。
    const virtualRow = hint.closest(".virtual-row");
    expect(virtualRow).not.toBeNull();
    expect(virtualRow?.classList.contains("timeline-run--single")).toBe(true);
    // 块内那颗 dot 在真实渲染里由 .timeline-row .reasoning-dot 隐藏，露出来的
    // 是 gutter 里那颗（样式不参与单测，所以这里只锁结构）。
    expect(row?.querySelector(".reasoning-title")).toHaveTextContent(
      "正在压缩对话",
    );
    expect(hint.querySelector(".reasoning-title")).toHaveTextContent(
      "正在压缩对话",
    );
    expect(hint.querySelector(".reasoning-chevron")).toBeNull();
    expect(hint.querySelector("button")).toBeNull();
    expect(hint.textContent).not.toContain("▋");

    sendCommand("compactionStateChange", { isCompacting: false });

    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();
  });

  it("drops the temporary block as soon as the real compact block is appended", () => {
    // spec message-compact 场景 5：SDK 的顺序是**先** append 真实摘要块、隔一段
    // （PostCompact hooks）才把 isCompacting 置 false —— 这段窗口里不得同时出现
    // 「正在压缩对话」和「对话已压缩」两行。
    renderChatApp();
    addUserMessage();

    sendCommand("compactionStateChange", { isCompacting: true });
    expect(screen.getByTestId("compaction-hint")).toBeInTheDocument();

    sendCommand("appendMessage", {
      message: {
        id: "msg_compact_1",
        role: "assistant",
        timestamp: "2024-01-01T00:00:10.000Z",
        blocks: [{ type: "compact", content: "对话摘要" }],
      },
    });

    // isCompacting 还没回落，临时块已经让位，真实块已经就位。
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();
    expect(screen.getByText("对话已压缩")).toBeInTheDocument();
  });

  it("does not add a system message to the list when compaction state changes", () => {
    renderChatApp();
    addUserMessage();

    sendCommand("compactionStateChange", { isCompacting: true });
    sendCommand("compactionStateChange", { isCompacting: false });

    const container = screen.getByTestId("messages-container");
    expect(container.querySelectorAll(".message")).toHaveLength(1);
  });

  it("shows the streaming tail after the hint and clears it on completion", () => {
    renderChatApp();
    addUserMessage();

    sendCommand("compactionStateChange", { isCompacting: true });
    // No streamed text yet — no tail
    expect(
      screen.queryByTestId("compaction-hint-tail"),
    ).not.toBeInTheDocument();

    // Short text shows verbatim, newlines flattened to "\n"
    sendCommand("compactionContentUpdate", {
      content: "line1\nline2",
    });
    expect(screen.getByTestId("compaction-hint-tail").textContent).toBe(
      "line1\\nline2",
    );

    // Longer than 30 characters: only the last 30 behind an ellipsis
    const longContent = "a".repeat(40) + "TAIL";
    sendCommand("compactionContentUpdate", { content: longContent });
    expect(screen.getByTestId("compaction-hint-tail").textContent).toBe(
      `…${"a".repeat(26)}TAIL`,
    );

    sendCommand("compactionStateChange", { isCompacting: false });
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();
  });

  it("appends compactionContentUpdate deltas instead of replacing the tail", () => {
    // 规格 message-compact「手动压缩与压缩状态内联提示」场景 4：载荷是纯增量片段，
    // 消费端负责拼接（此前每次重发累积全文，尾部被整体替换）。
    renderChatApp();
    addUserMessage();

    sendCommand("compactionStateChange", { isCompacting: true });
    sendCommand("compactionContentUpdate", { content: "第一段" });
    sendCommand("compactionContentUpdate", { content: "第二段" });

    expect(screen.getByTestId("compaction-hint-tail").textContent).toBe(
      "第一段第二段",
    );
  });

  it("restores the hint from setInitialState when switching back to a still-compacting session", () => {
    // spec message-compact「手动压缩与压缩状态内联提示」场景 9：桌面端并行会话
    // 允许压缩中切换；切回的会话若仍在压缩，宿主的 setInitialState 带
    // isCompacting，webview 必须据此恢复提示（不得被 reducer 的 ?? false 吞掉）。
    renderChatApp();
    const messages = [
      {
        id: "msg_user_1",
        role: "user" as const,
        timestamp: "2024-01-01T00:00:00.000Z",
        blocks: [{ type: "text" as const, content: "hello" }],
      },
    ];

    // Switch away: the activated session is not compacting — no hint.
    sendHostMessage(
      fixtures.setInitialState({ messages, isCompacting: false }),
    );
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();

    // Switch back: the host replays the still-compacting session's state.
    sendHostMessage(fixtures.setInitialState({ messages, isCompacting: true }));
    expect(screen.getByTestId("compaction-hint")).toHaveTextContent(
      "正在压缩对话",
    );

    // Compaction completes while this session is shown — hint clears.
    sendHostMessage(
      fixtures.setInitialState({ messages, isCompacting: false }),
    );
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();
  });

  it("ignores compaction state tagged for a different pane (desktop split-view)", () => {
    const mockVscode = createMockVscode();
    render(
      <ChatApp
        vscode={mockVscode}
        host={{ type: "desktop" } as never}
        paneId="pane-a"
      />,
    );
    sendCommand("authStatusResponse", { isAuthenticated: true });
    addUserMessage("pane-a");

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            command: "compactionStateChange",
            isCompacting: true,
            paneId: "pane-b",
          },
        }),
      );
    });
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            command: "compactionStateChange",
            isCompacting: true,
            paneId: "pane-a",
          },
        }),
      );
    });
    expect(screen.getByTestId("compaction-hint")).toBeInTheDocument();
  });
});
