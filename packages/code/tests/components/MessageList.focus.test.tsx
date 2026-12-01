import React from "react";
import { render } from "../helpers/inkHarness.js";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MessageList } from "../../src/components/MessageList.js";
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

const SEND_USER_MESSAGE = "SendUserMessage";
const SEND_USER_FILE = "SendUserFile";
const COUNT_LINE = "· 隐藏 ";

const message = (
  id: string,
  role: "user" | "assistant",
  blocks: MessageBlock[],
): Message => ({ id, role, blocks, timestamp: "2026-01-01T00:00:00.000Z" });

const prompt = (content: string): Message =>
  message(`u-${content}`, "user", [{ type: "text", content }]);

const text = (content: string, stage?: "streaming" | "end"): MessageBlock =>
  stage ? { type: "text", content, stage } : { type: "text", content };

interface ToolOptions {
  stage?: "start" | "streaming" | "running" | "end";
  success?: boolean;
  result?: string;
  compactParams?: string;
}

const tool = (name: string, options: ToolOptions = {}): MessageBlock => ({
  type: "tool",
  name,
  compactParams: options.compactParams ?? `${name} --flag`,
  stage: options.stage ?? "end",
  ...(options.success === undefined ? {} : { success: options.success }),
  ...(options.result === undefined ? {} : { result: options.result }),
});

const assistant = (id: string, blocks: MessageBlock[]): Message =>
  message(id, "assistant", blocks);

/** One settled round: narration, one tool, and the answer body. */
const answeredRound = (n: number): Message[] => [
  prompt(`第[${n}]问`),
  assistant(`a${n}`, [
    text(`过程 ${n}`, "end"),
    tool("Bash", { compactParams: `Bash cat file${n}.ts` }),
    tool(SEND_USER_MESSAGE, { result: `答案[${n}]` }),
  ]),
];

const countOccurrences = (frame: string, needle: string): number =>
  frame.split(needle).length - 1;

describe("MessageList focus view", () => {
  beforeEach(() => {
    vi.mocked(useTasks).mockReturnValue([]);
    vi.mocked(useChat).mockReturnValue({
      isTaskListVisible: true,
    } as unknown as ChatContextType);
  });

  it("folds a round to question, answer and count, and the full view keeps the process", async () => {
    const messages = answeredRound(1);

    const focus = render(<MessageList messages={messages} focusView />);
    await focus.settle();
    const focusFrame = focus.lastFrame() ?? "";
    expect(focusFrame).toContain("第[1]问");
    expect(focusFrame).toContain("答案[1]");
    expect(focusFrame).toContain(`${COUNT_LINE}2 条过程`);
    // The narration and the tool row are what the count line stands for.
    expect(focusFrame).not.toContain("过程 1");
    expect(focusFrame).not.toContain("Bash cat file1.ts");

    const full = render(<MessageList messages={messages} />);
    await full.settle();
    const fullFrame = full.lastFrame() ?? "";
    expect(fullFrame).toContain("第[1]问");
    expect(fullFrame).toContain("答案[1]");
    expect(fullFrame).toContain("过程 1");
    expect(fullFrame).toContain("Bash cat file1.ts");
    expect(fullFrame).not.toContain(COUNT_LINE);
  });

  it("shows a SendUserMessage history as a plain tool row without --focus", async () => {
    const messages = answeredRound(1);

    const full = render(<MessageList messages={messages} />);
    await full.settle();
    const fullFrame = full.lastFrame() ?? "";
    expect(fullFrame).toContain(SEND_USER_MESSAGE);

    const focus = render(<MessageList messages={messages} focusView />);
    await focus.settle();
    // The call itself is process in focus mode; only its body shows.
    expect(focus.lastFrame()).not.toContain(SEND_USER_MESSAGE);
  });

  it("adds no explanatory line of its own", async () => {
    const messages = answeredRound(1);

    const focus = render(<MessageList messages={messages} focusView />);
    await focus.settle();
    const frame = focus.lastFrame() ?? "";
    // 与 CC 的 brief 模式一致：不额外打印「怎么退出」这类说明行，屏幕上只有
    // welcome 和这一轮自己打印的行。
    expect(frame).not.toContain("聚焦视图：");
    expect(frame).not.toContain("--focus");
    expect(frame).toContain("答案[1]");
  });

  it("keeps a delivered file and an error notice, and folds only the rest", async () => {
    const messages = [
      prompt("导出一份报告"),
      assistant("a1", [
        tool("Bash"),
        tool(SEND_USER_FILE, {
          result: "已发送 report.md",
          compactParams: "SendUserFile report.md",
        }),
        { type: "notice", level: "error", content: "API 报错：429" },
      ]),
    ];

    const view = render(<MessageList messages={messages} focusView />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("SendUserFile report.md");
    expect(frame).toContain("429");
    expect(frame).toContain(`${COUNT_LINE}1 条过程`);
  });

  it("prints no fallback line under a round that delivered nothing", async () => {
    const messages = [
      prompt("解释一下这个报错"),
      assistant("a1", [text("我先读日志"), tool("Read"), text("日志里是 OOM")]),
    ];

    const view = render(<MessageList messages={messages} focusView />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("解释一下这个报错");
    // Neither a paragraph of prose nor a line of our own stands in for the
    // delivery the model never made.
    expect(frame).not.toContain("日志里是 OOM");
    expect(frame).not.toContain("本轮没有产出答复");
    expect(frame).toContain(`${COUNT_LINE}3 条过程`);
  });

  it("prints only the question while the round is still running", async () => {
    const messages = [
      prompt("第二问"),
      assistant("a2", [
        text("准备中", "streaming"),
        tool("Bash", { stage: "running" }),
      ]),
    ];

    const view = render(
      <MessageList messages={messages} focusView isStreaming />,
    );
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("第二问");
    // The narration is still moving, so it is not printed here; the live turn
    // itself is `LoadingIndicator`'s job, not the transcript's.
    expect(frame).not.toContain("准备中");
    expect(frame).not.toContain(COUNT_LINE);
    expect(frame).not.toContain("✻");
  });

  it("settles a round once and keeps every printed row intact afterwards", async () => {
    const live = [
      prompt("第一问"),
      assistant("a1", [tool("Bash", { stage: "running" })]),
    ];
    const settled = [
      prompt("第一问"),
      assistant("a1", [
        tool("Bash"),
        tool(SEND_USER_MESSAGE, { result: "第一答" }),
      ]),
    ];
    const nextRound = [
      ...settled,
      prompt("第二问"),
      assistant("a2", [
        text("还在写", "streaming"),
        tool("Read", { stage: "running" }),
      ]),
    ];

    const view = render(<MessageList messages={live} focusView isStreaming />);
    await view.settle();
    // A live round prints its question and nothing else: no process, no
    // answer, no count line.
    expect(view.lastFrame()).toContain("第一问");
    expect(view.lastFrame()).not.toContain("第一答");
    expect(view.lastFrame()).not.toContain(COUNT_LINE);

    view.rerender(<MessageList messages={settled} focusView />);
    await view.settle();
    expect(view.lastFrame()).toContain("第一答");
    expect(view.lastFrame()).toContain(`${COUNT_LINE}1 条过程`);

    view.rerender(<MessageList messages={nextRound} focusView isStreaming />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("第二问");
    expect(frame).not.toContain("还在写");
    // The settled round is printed once: the live round that follows appends,
    // it never reprints what is already on screen.
    expect(countOccurrences(frame, "第一问")).toBe(1);
    expect(countOccurrences(frame, "第一答")).toBe(1);
    expect(countOccurrences(frame, `${COUNT_LINE}1 条过程`)).toBe(1);
    // The live round appended its question and stopped there.
    expect(countOccurrences(frame, "第二问")).toBe(1);
    for (const [index, printed] of view.frames.entries()) {
      expect(
        countOccurrences(printed, "第一答"),
        `frame ${index} reprinted the settled answer:\n${printed}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it("Ctrl+O still shows the whole process in focus mode", async () => {
    const messages = answeredRound(1);

    const view = render(
      <MessageList messages={messages} focusView isExpanded />,
    );
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("过程 1");
    // Expanded rows spell the call out instead of showing its one-line params.
    expect(frame).toContain("● Bash");
    expect(frame).toContain(SEND_USER_MESSAGE);
    expect(frame).not.toContain(COUNT_LINE);
  });

  it("still cuts on the message count, and never cuts a round in half", async () => {
    const messages = Array.from({ length: 20 }, (_, i) =>
      answeredRound(i + 1),
    ).flat();

    const view = render(<MessageList messages={messages} focusView />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    // 40 messages, 30 kept: the first five rounds are gone as a whole.
    expect(frame).not.toContain("第[1]问");
    expect(frame).not.toContain("答案[1]");
    expect(frame).toContain("第[6]问");
    expect(frame).toContain("答案[6]");
    expect(frame).toContain("第[20]问");
    expect(frame).toContain("答案[20]");
    expect(countOccurrences(frame, `${COUNT_LINE}2 条过程`)).toBe(15);
  });
});
