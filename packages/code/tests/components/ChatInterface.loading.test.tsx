import React from "react";
import { render } from "../helpers/inkHarness.js";
import { describe, it, expect, vi } from "vitest";
import { ChatInterface } from "../../src/components/ChatInterface.js";
import {
  ChatContextType,
  useChat as useChatActual,
} from "../../src/contexts/useChat.js";
import { useInputManager } from "../../src/hooks/useInputManager.js";
import { useTasks } from "../../src/hooks/useTasks.js";

vi.mock("../../src/contexts/useChat.js", () => ({
  useChat: vi.fn(),
}));

const useChat = vi.mocked(useChatActual);

/** 状态行行首那颗雪花：动效在跑（2026-12「把雪花换成动画」），落在屏幕上的是
 *  哪一帧不确定，所以断言只钉「标记 + 后面的文案」，不钉具体字形。 */
const MARK = "[·✢✳✶✻✽*]";

vi.mock("../../src/hooks/useInputManager.js", () => ({
  useInputManager: vi.fn(),
}));

vi.mock("../../src/hooks/useTasks.js", () => ({
  useTasks: vi.fn(),
}));

describe("ChatInterface Loading State", () => {
  const mockChatContext = {
    sessionId: "test-session",
    messages: [],
    queuedMessages: [],
    isLoading: false,
    isCommandRunning: false,
    userInputHistory: [],
    isCompacting: false,
    isExpanded: false,
    isConfirmationVisible: false,
    remountKey: 0,
    requestRemount: vi.fn(),
    latestTotalTokens: 0,
    mcpServers: [],
    slashCommands: [],
    hasSlashCommand: vi.fn(),
    isTaskListVisible: true,
    setIsBtwActive: vi.fn(),
    getModelConfig: vi.fn().mockReturnValue({
      model: "test-model",
      fastModel: "test-fast-model",
    }),
    getGatewayConfig: vi.fn().mockReturnValue({
      apiKey: undefined,
      baseURL: undefined,
    }),
    // 插件 MODS 的三个面：没有插件在画时的空形态（ModSurface 会读它们）。
    modPanes: [],
    modFocusPaneId: null,
    modStatuses: [],
    modToasts: [],
    setModFocusPaneId: vi.fn(),
    renderModPanel: vi.fn(),
    renderModBand: vi.fn().mockResolvedValue([]),
    sendModPanelEvent: vi.fn(),
    reportModPaneView: vi.fn(),
    // InputBox 每 300ms 节流问一次输入框那行提示；mock 里缺它会在定时器触发时
    // 抛 renderModPromptHint is not a function（整套跑得慢时必现）。
    renderModPromptHint: vi.fn().mockResolvedValue(""),
  } as unknown as ChatContextType;

  const mockInputManager = {
    isManagerReady: true,
    showRewindManager: false,
    btwState: { question: "", isLoading: false },
    setPermissionMode: vi.fn(),
    setAllowBypassInCycle: vi.fn(),
  };

  it("should show loading indicator when isLoading is true", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      // 行尾那枚 tokens 数的是「这一轮已经流出多少」（spec ui/focus-view.md
      // 场景 3），从消息里派生，不再读 latestTotalTokens。
      messages: [
        {
          id: "a1",
          role: "assistant",
          blocks: [{ type: "text", content: "你好", stage: "streaming" }],
          timestamp: "2026-01-01T00:00:01.000Z",
        },
      ],
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).toMatch(
      new RegExp(`${MARK} Working \\| 2 tokens \\| Esc to abort`),
    );
  });

  it("keeps counting across the requests of one turn", () => {
    // 一轮里模型会被请求多次：调完工具是一次新请求、新开一条 assistant 消息，
    // 中途还会插进 isMeta 的注入行。这枚数字是**本轮**累计 —— 第二次响应接着
    // 涨，不归零（2026-12-07 用户报「改成实时增长之后总是过一会儿就清零」）。
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "跑一下测试" }],
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            { type: "text", content: "先跑一遍", stage: "end" },
            {
              type: "tool",
              name: "Bash",
              compactParams: "Bash pnpm test",
              stage: "end",
              result: "all green",
            },
          ],
          timestamp: "2026-01-01T00:00:01.000Z",
        },
        {
          id: "m1",
          role: "user",
          isMeta: true,
          blocks: [{ type: "text", content: "记忆注入" }],
          timestamp: "2026-01-01T00:00:02.000Z",
        },
        {
          id: "a2",
          role: "assistant",
          blocks: [{ type: "text", content: "然后再看", stage: "streaming" }],
          timestamp: "2026-01-01T00:00:03.000Z",
        },
      ],
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    // 4（第一次响应）+ 4（工具跑完后的第二次响应）；工具结果与注入行不算。
    expect(output).toMatch(
      new RegExp(`${MARK} Working \\| 8 tokens \\| Esc to abort`),
    );
  });

  it("restarts the count after a background notification woke a new turn", () => {
    // 主 agent 收尾时子代理完成的通知把它唤醒：这是**新的一轮**（spec
    // core/background-task-notification.md 场景 9），数字从 0 重新涨。通知行
    // 本身也是 isMeta，与轮中注入的记忆 / 技能列表同形 —— 唯一的区别是 SDK 给
    // 它打了 `startsTurn`（轮末 drain 会在同一次循环里再跑一轮，isLoading 全程
    // 都是 true，没有边沿可看）。所以整段 loading 一直为 true，切段只认这个标。
    const beforeWake = [
      {
        id: "u1",
        role: "user",
        blocks: [{ type: "text", content: "跑一下测试" }],
        timestamp: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "a1",
        role: "assistant",
        blocks: [{ type: "text", content: "先跑一遍", stage: "end" }],
        timestamp: "2026-01-01T00:00:01.000Z",
      },
    ];
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      messages: beforeWake,
    } as unknown as ChatContextType);
    const view = render(<ChatInterface />);
    expect(view.lastFrame()).toMatch(
      new RegExp(`${MARK} Working \\| 4 tokens \\| Esc to abort`),
    );

    // 被通知唤醒：通知行（startsTurn）+ 唤醒后新的响应。数字只算唤醒之后的 2。
    // 注意 loading 一直是 true —— 场景 9 就是这条路径，没有下降沿。
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      messages: [
        ...beforeWake,
        {
          id: "n1",
          role: "user",
          isMeta: true,
          startsTurn: true,
          blocks: [],
          timestamp: "2026-01-01T00:00:20.000Z",
        },
        {
          id: "a2",
          role: "assistant",
          blocks: [{ type: "text", content: "醒了", stage: "streaming" }],
          timestamp: "2026-01-01T00:10:00.000Z",
        },
      ],
    } as unknown as ChatContextType);
    view.rerender(<ChatInterface />);
    expect(view.lastFrame()).toMatch(
      new RegExp(`${MARK} Working \\| 2 tokens \\| Esc to abort`),
    );
  });

  it("should not show loading indicator when isLoading is false", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: false,
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).not.toContain("to abort");
  });

  it("should not show loading indicator when confirmation is visible", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      isConfirmationVisible: true,
      confirmingTool: { name: "test_tool", input: {} },
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).not.toContain("to abort");
    expect(output).toContain("Tool: test_tool");
  });

  it("should show command running message when isCommandRunning is true", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isCommandRunning: true,
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).toMatch(new RegExp(`${MARK} Command is running\\.\\.\\.`));
  });

  it("names the running call in the state line in focus view", async () => {
    const messages = [
      {
        id: "u1",
        role: "user",
        blocks: [{ type: "text", content: "跑一下测试" }],
        timestamp: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "a1",
        role: "assistant",
        blocks: [
          { type: "text", content: "先跑一遍" },
          {
            type: "tool",
            name: "Bash",
            compactParams: "Bash pnpm test",
            stage: "running",
          },
        ],
        timestamp: "2026-01-01T00:00:01.000Z",
      },
    ] as unknown as ChatContextType["messages"];

    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      messages,
      focusView: true,
      isLoading: true,
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const view = render(<ChatInterface />);
    const running = view.lastFrame() ?? "";
    // Focus view: what the segment is about is a row in the message list,
    // without a mark of its own. The state line below carries the constant
    // label `Working` plus the tokens and the abort hint, so neither of those
    // moves while the turn runs.
    expect(running).toContain("● Bash");
    expect(running).not.toMatch(new RegExp(`${MARK} Running`));
    expect(running).toMatch(
      new RegExp(`${MARK} Working \\| 4 tokens \\| Esc to abort`),
    );
    expect(running.split("Working").length - 1).toBe(1);

    // The call is done and the model is reasoning again: the list's row keeps
    // naming that call instead of falling back (spec ui/focus-view.md 场景 2,
    // 2026-12-15) — and the tokens/abort row below does not move at all.
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      messages: [
        messages[0],
        {
          ...messages[1],
          blocks: [
            { type: "reasoning", content: "琢磨中", stage: "streaming" },
          ],
        },
      ],
      focusView: true,
      isLoading: true,
    } as unknown as ChatContextType);
    view.rerender(<ChatInterface />);
    // 只有正文落屏封了这一段，这行才会回落到兜底那句；工具跑完不算
    // （spec ui/focus-view.md 场景 2，2026-12-15）。
    await vi.waitFor(
      () => {
        expect(view.lastFrame() ?? "").not.toContain("Thinking");
      },
      { timeout: 3000 },
    );
    const thinking = view.lastFrame() ?? "";
    expect(thinking).toContain("● Bash");
    expect(thinking).not.toMatch(new RegExp(`${MARK} Bash`));
    expect(thinking).toMatch(
      new RegExp(`${MARK} Working \\| 3 tokens \\| Esc to abort`),
    );

    // An automatic compaction in between: the compaction takes the state row
    // over (no tokens, no abort hint), and the list's activity row steps aside
    // with it — one row on screen, saying the one thing that is happening.
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      messages: [
        messages[0],
        {
          ...messages[1],
          blocks: [
            { type: "reasoning", content: "琢磨中", stage: "streaming" },
          ],
        },
      ],
      focusView: true,
      isLoading: true,
      isCompacting: true,
    } as unknown as ChatContextType);
    view.rerender(<ChatInterface />);
    const compacting = view.lastFrame() ?? "";
    expect(compacting).toMatch(new RegExp(`${MARK} Compacting`));
    expect(compacting).not.toContain("Thinking");
    expect(compacting).not.toContain("Working");
    expect(compacting.split("Compacting").length - 1).toBe(1);
  });

  it("should show compacting message when isCompacting is true", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isCompacting: true,
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).toMatch(new RegExp(`${MARK} Compacting`));
  });

  it("should not show thinking when isCompacting is true", () => {
    vi.mocked(useChat).mockReturnValue({
      ...mockChatContext,
      isLoading: true,
      isCompacting: true,
    } as unknown as ChatContextType);
    vi.mocked(useInputManager).mockReturnValue(
      mockInputManager as unknown as ReturnType<typeof useInputManager>,
    );
    vi.mocked(useTasks).mockReturnValue(
      [] as unknown as ReturnType<typeof useTasks>,
    );

    const { lastFrame } = render(<ChatInterface />);
    const output = lastFrame();

    expect(output).toMatch(new RegExp(`${MARK} Compacting`));
    // A compaction owns the row: neither the token count nor the abort hint.
    expect(output).not.toContain("to abort");
  });
});
