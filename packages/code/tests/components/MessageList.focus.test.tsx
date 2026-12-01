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

const SEND_USER_FILE = "SendUserFile";
const FOLD_LINE = "· 隐藏 ";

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

/** One settled round: narration, one tool, then the answer. */
const answeredRound = (n: number): Message[] => [
  prompt(`第[${n}]问`),
  assistant(`a${n}`, [
    text(`过程 ${n}`),
    tool("Bash", { compactParams: `Bash cat file${n}.ts` }),
    text(`答案[${n}]`),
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

  it("keeps every paragraph and folds the process between them", async () => {
    const messages = answeredRound(1);

    const focus = render(<MessageList messages={messages} focusView />);
    await focus.settle();
    const focusFrame = focus.lastFrame() ?? "";
    expect(focusFrame).toContain("第[1]问");
    // Both paragraphs are on screen, in order, and the tool between them is the
    // one grey line.
    expect(focusFrame).toContain("过程 1");
    expect(focusFrame).toContain("答案[1]");
    expect(focusFrame).toContain(`${FOLD_LINE}1 条过程`);
    expect(focusFrame.indexOf("过程 1")).toBeLessThan(
      focusFrame.indexOf("答案[1]"),
    );
    expect(focusFrame).not.toContain("Bash cat file1.ts");

    const full = render(<MessageList messages={messages} />);
    await full.settle();
    const fullFrame = full.lastFrame() ?? "";
    expect(fullFrame).toContain("过程 1");
    expect(fullFrame).toContain("Bash cat file1.ts");
    expect(fullFrame).toContain("答案[1]");
    expect(fullFrame).not.toContain(FOLD_LINE);
  });

  it("keeps a delivered file and an error notice outside the fold", async () => {
    const messages = [
      prompt("导出一份报告"),
      assistant("a1", [
        text("我来导出。"),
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
    expect(frame).toContain(`${FOLD_LINE}1 条过程`);
  });

  it("streams the text being written and the state of the open segment", async () => {
    const live = [
      prompt("跑一下测试"),
      assistant("a1", [
        text("先跑一遍", "streaming"),
        tool("Bash", { stage: "running" }),
      ]),
    ];

    const view = render(<MessageList messages={live} focusView isStreaming />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    // The paragraph is in the dynamic zone, with the one-line state under it.
    expect(frame).toContain("先跑一遍");
    expect(frame).toContain("· 正在执行 Bash…");
    // Nothing of the segment itself, and no count line: it is still open.
    expect(frame).not.toContain(FOLD_LINE);
    expect(countOccurrences(frame, "先跑一遍")).toBe(1);

    view.rerender(
      <MessageList
        messages={[
          prompt("跑一下测试"),
          assistant("a1", [text("先跑一遍"), tool("Bash")]),
        ]}
        focusView
      />,
    );
    await view.settle();
    const settled = view.lastFrame() ?? "";
    // The text moved into the history and the running line is gone.
    expect(settled).toContain("先跑一遍");
    expect(settled).toContain(`${FOLD_LINE}1 条过程`);
    expect(settled).not.toContain("正在执行");
    for (const [index, printed] of view.frames.entries()) {
      expect(
        countOccurrences(printed, "先跑一遍"),
        `frame ${index} printed the paragraph twice:\n${printed}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it("settles a round once and keeps every printed row intact afterwards", async () => {
    const live = [
      prompt("第一问"),
      assistant("a1", [
        text("第一段", "streaming"),
        tool("Bash", { stage: "running" }),
      ]),
    ];
    const settled = [
      prompt("第一问"),
      assistant("a1", [text("第一段"), tool("Bash")]),
    ];
    const nextRound = [
      ...settled,
      prompt("第二问"),
      assistant("a2", [
        text("第二段", "streaming"),
        tool("Read", { stage: "running" }),
      ]),
    ];

    const view = render(<MessageList messages={live} focusView isStreaming />);
    await view.settle();
    expect(view.lastFrame()).toContain("第一段");
    expect(view.lastFrame()).not.toContain(FOLD_LINE);

    view.rerender(<MessageList messages={settled} focusView />);
    await view.settle();
    expect(view.lastFrame()).toContain(`${FOLD_LINE}1 条过程`);

    view.rerender(<MessageList messages={nextRound} focusView isStreaming />);
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("第二问");
    expect(frame).toContain("第二段");
    expect(frame).toContain("· 正在执行 Read…");
    // Every row of the settled round is printed exactly once, and the live round
    // appended its own question and kept its paragraph in the dynamic zone.
    expect(countOccurrences(frame, "第一问")).toBe(1);
    expect(countOccurrences(frame, "第一段")).toBe(1);
    expect(countOccurrences(frame, `${FOLD_LINE}1 条过程`)).toBe(1);
    expect(countOccurrences(frame, "第二问")).toBe(1);
    for (const [index, printed] of view.frames.entries()) {
      expect(
        countOccurrences(printed, "第一段"),
        `frame ${index} reprinted the settled paragraph:\n${printed}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it("does not print a reopened paragraph twice", async () => {
    // A text block can reopen (stage "end" → "streaming"): its row is already
    // frozen in the terminal, so the live zone must show only what came after
    // it. The frozen row keeps its place either way.
    const settled = [
      prompt("问一句"),
      assistant("a1", [text("The answer", "end")]),
    ];
    const reopened = [
      prompt("问一句"),
      assistant("a1", [text("The answer is 42", "streaming")]),
    ];
    const refinalized = [
      prompt("问一句"),
      assistant("a1", [text("The answer is 42", "end")]),
    ];

    const view = render(<MessageList messages={settled} focusView />);
    await view.settle();
    view.rerender(<MessageList messages={reopened} focusView isStreaming />);
    await view.settle();
    expect(view.lastFrame()).toContain("is 42");
    view.rerender(<MessageList messages={refinalized} focusView />);
    await view.settle();
    // 已经打印的行走不了，动态区那一截尾巴在块结束时必须落到屏幕上，
    // 否则正文就被永久吞掉了。
    expect(view.lastFrame()).toContain("is 42");

    for (const [index, printed] of view.frames.entries()) {
      expect(
        countOccurrences(printed, "The answer"),
        `frame ${index} reprinted the frozen prefix:\n${printed}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it("does not replay the tail of a paragraph that reopens twice", async () => {
    // 正文块可以重开不止一次：第一次重开补出来的那一截已经在块结束时作为续行
    // 打印出去了，第二次重开必须从**累计已打印的长度**往后切 —— 从首次落行的
    // 长度切会把那一截在动态区再流式渲染一遍。
    const round = (content: string, stage?: "streaming" | "end") => [
      prompt("问一句"),
      assistant("a1", [text(content, stage)]),
    ];

    const view = render(
      <MessageList messages={round("甲甲", "end")} focusView />,
    );
    await view.settle();
    view.rerender(
      <MessageList
        messages={round("甲甲乙乙", "streaming")}
        focusView
        isStreaming
      />,
    );
    await view.settle();
    view.rerender(
      <MessageList messages={round("甲甲乙乙", "end")} focusView />,
    );
    await view.settle();
    // 续行已经落到历史里了。
    expect(view.lastFrame()).toContain("乙乙");

    view.rerender(
      <MessageList
        messages={round("甲甲乙乙丙丙", "streaming")}
        focusView
        isStreaming
      />,
    );
    await view.settle();
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("丙丙");
    expect(countOccurrences(frame, "乙乙")).toBe(1);
  });

  it("adds no explanatory line of its own", async () => {
    const messages = answeredRound(1);

    const focus = render(<MessageList messages={messages} focusView />);
    await focus.settle();
    const frame = focus.lastFrame() ?? "";
    // 屏幕上只有 welcome 和这一轮自己打印的行：怎么切换、当前开没开，
    // 都由 `/focus` 与输入框提示说，渲染层不额外打印说明。
    expect(frame).not.toContain("聚焦视图：");
    expect(frame).not.toContain("/focus");
    expect(frame).toContain("答案[1]");
  });

  it("Ctrl+O still shows the whole process in focus mode", async () => {
    const messages = answeredRound(1);

    const view = render(
      <MessageList messages={messages} focusView isExpanded />,
    );
    await view.settle();
    const frame = view.lastFrame() ?? "";
    // Expanded rows spell the process out: the paragraph, the call, the answer.
    expect(frame).toContain("过程 1");
    expect(frame).toContain("● Bash");
    expect(frame).not.toContain(FOLD_LINE);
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
    expect(frame).not.toContain("过程 1\n");
    expect(frame).toContain("第[6]问");
    expect(frame).toContain("过程 6");
    expect(frame).toContain("答案[6]");
    expect(frame).toContain("第[20]问");
    expect(frame).toContain("答案[20]");
    expect(countOccurrences(frame, `${FOLD_LINE}1 条过程`)).toBe(15);
  });

  it("does not reprint a round that compaction keeps", async () => {
    // 自动压缩把列表换成 [摘要, ...最后几轮]：保留的轮次换到了新位置，
    // 于是「带下标的行 key」会变成新 key，只追加的 <Static> 就会把它们再印一遍。
    const before = [
      ...answeredRound(1),
      ...answeredRound(2),
      ...answeredRound(3),
    ];
    const view = render(<MessageList messages={before} focusView />);
    await view.settle();

    const compacted = [
      message("compact-1", "assistant", [
        { type: "compact", content: "前情摘要" },
      ]),
      ...answeredRound(2),
      ...answeredRound(3),
    ];
    view.rerender(<MessageList messages={compacted} focusView />);
    await view.settle();

    const frame = view.lastFrame() ?? "";
    expect(countOccurrences(frame, "第[2]问")).toBe(1);
    expect(countOccurrences(frame, "答案[2]")).toBe(1);
    expect(countOccurrences(frame, "答案[3]")).toBe(1);
  });
});
