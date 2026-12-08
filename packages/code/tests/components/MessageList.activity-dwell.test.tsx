import React from "react";
import { render } from "../helpers/inkHarness.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MessageList } from "../../src/components/MessageList.js";
import { projectFocusView } from "../../src/utils/focusProjection.js";
import { useTasks } from "../../src/hooks/useTasks.js";
import { ChatContextType, useChat } from "../../src/contexts/useChat.js";
import type { Message, MessageBlock } from "wave-agent-sdk";

vi.mock("ink", async () => {
  const actual = await vi.importActual("ink");
  return {
    ...actual,
    useInput: vi.fn(),
  };
});

vi.mock("../../src/hooks/useTasks.js", () => ({
  useTasks: vi.fn(),
}));

vi.mock("../../src/contexts/useChat.js", () => ({
  useChat: vi.fn(),
}));

const message = (
  id: string,
  role: "user" | "assistant",
  blocks: MessageBlock[],
): Message => ({ id, role, blocks, timestamp: "2026-01-01T00:00:00.000Z" });

const prompt = (content: string): Message =>
  message(`u-${content}`, "user", [{ type: "text", content }]);

const assistant = (id: string, blocks: MessageBlock[]): Message =>
  message(id, "assistant", blocks);

const tool = (
  name: string,
  stage: "running" | "end" = "end",
): MessageBlock => ({
  type: "tool",
  name,
  compactParams: `${name} --flag`,
  stage,
});

/** 一段已经写完的正文：它落屏就把这一段封口，那行才回落到兜底那句。 */
const text = (content: string): MessageBlock => ({ type: "text", content });

/** One running turn: a prompt and the assistant message still being written. */
const running = (blocks: MessageBlock[]): Message[] => [
  prompt("跑一下测试"),
  assistant("a1", blocks),
];

const FocusList = ({
  messages,
  isStreaming = false,
}: {
  messages: Message[];
  isStreaming?: boolean;
}) => (
  <MessageList
    messages={messages}
    // 扫光不进断言：关掉之后这条文案是纯粹的一段文字。
    prefersReducedMotion
    focusProjection={projectFocusView({ messages, isStreaming })}
  />
);

/**
 * 进行态文案的最小时长（spec ui/focus-view.md 场景 5）：几十毫秒就执行完的
 * 这一段封口时，那行不该在工具名与 `Thinking` 之间闪一下。
 *
 * 只 fake 计时器与 Date —— `queueMicrotask` 要留给 ink 的渲染 flush
 * （`inkHarness` 的 `settle()` 就等它）。
 */
describe("MessageList · 进行态文案的最小时长", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.mocked(useTasks).mockReturnValue([]);
    vi.mocked(useChat).mockReturnValue({
      isTaskListVisible: true,
    } as unknown as ChatContextType);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const frame = (view: ReturnType<typeof render>) => view.lastFrame() ?? "";

  it("holds the name for the minimum dwell when the segment closes right away", async () => {
    const view = render(
      <FocusList messages={running([tool("Read", "running")])} isStreaming />,
    );
    await view.settle();
    expect(frame(view)).toContain("● Read");

    // 40ms 后正文落屏：这一段封口、目标是兜底的 Thinking，但不该立刻换。
    vi.advanceTimersByTime(40);
    view.rerender(
      <FocusList
        messages={running([tool("Read"), text("查完了")])}
        isStreaming
      />,
    );
    // 排好的那次回落还不能跑（没挂满），这里把它放出来也只是空跑一次。
    vi.advanceTimersByTime(0);
    await view.settle();
    expect(frame(view)).toContain("● Read");

    vi.advanceTimersByTime(100);
    await view.settle();
    expect(frame(view)).toContain("● Read");

    // 从工具名上屏算满 650ms 才回落到兜底那句。
    vi.advanceTimersByTime(550);
    await view.settle();
    expect(frame(view)).toContain("● Thinking");
  });

  it("switches to a new call immediately", async () => {
    const view = render(
      <FocusList messages={running([tool("Read", "running")])} isStreaming />,
    );
    await view.settle();
    expect(frame(view)).toContain("● Read");

    // 进入新的进行态不排队：这一行就是本段最后一个已开始执行的调用。
    view.rerender(
      <FocusList
        messages={running([tool("Read"), tool("Grep", "running")])}
        isStreaming
      />,
    );
    await view.settle();
    expect(frame(view)).toContain("● Grep");
  });

  it("keeps naming a finished call: no fallback between two calls", async () => {
    const view = render(
      <FocusList messages={running([tool("Read", "running")])} isStreaming />,
    );
    await view.settle();

    // 40ms 后 Read 就结束了：这一行仍然写着它，不回落（spec 场景 2）。
    vi.advanceTimersByTime(40);
    view.rerender(<FocusList messages={running([tool("Read")])} isStreaming />);
    vi.advanceTimersByTime(0);
    await view.settle();
    expect(frame(view)).toContain("● Read");

    // 挂再久也不回落：换成兜底那句的时机是「这一段封口」，不是工具结束。
    vi.advanceTimersByTime(2000);
    await view.settle();
    expect(frame(view)).toContain("● Read");
    expect(frame(view)).not.toContain("● Thinking");

    // 下一把工具开跑才换，而且立即换、不排队。
    view.rerender(
      <FocusList
        messages={running([tool("Read"), tool("Grep", "running")])}
        isStreaming
      />,
    );
    await view.settle();
    expect(frame(view)).toContain("● Grep");
  });

  it("falls back at once once the label has already been up long enough", async () => {
    const view = render(
      <FocusList messages={running([tool("Read", "running")])} isStreaming />,
    );
    await view.settle();

    vi.advanceTimersByTime(700);
    // 正文落屏封了这一段：已经挂够时长，只需让排好的那一次回调跑起来。
    view.rerender(
      <FocusList
        messages={running([tool("Read"), text("查完了")])}
        isStreaming
      />,
    );
    vi.advanceTimersByTime(0);
    await view.settle();
    expect(frame(view)).toContain("● Thinking");
  });

  it("drops the line the moment the round settles", async () => {
    const view = render(
      <FocusList messages={running([tool("Read", "running")])} isStreaming />,
    );
    await view.settle();
    expect(frame(view)).toContain("● Read");

    // 这一轮结束：行整条消失、换成摘要行，不等最小时长。
    view.rerender(<FocusList messages={running([tool("Read")])} />);
    await view.settle();
    expect(frame(view)).not.toContain("● Read");
    expect(frame(view)).toContain("● 1 tool call");
  });
});
