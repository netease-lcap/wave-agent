import { describe, it, expect } from "vitest";
import type { Message, MessageBlock } from "wave-agent-sdk";
import {
  countRoundEntries,
  projectFocusView,
  type FocusRow,
} from "../../src/utils/focusProjection.js";

const SEND_USER_MESSAGE = "SendUserMessage";
const SEND_USER_FILE = "SendUserFile";

const message = (
  id: string,
  role: "user" | "assistant",
  blocks: MessageBlock[],
): Message => ({ id, role, blocks, timestamp: "2026-01-01T00:00:00.000Z" });

const prompt = (content: string): Message =>
  message(`u-${content}`, "user", [{ type: "text", content }]);

const text = (content: string, stage?: "streaming" | "end"): MessageBlock =>
  stage ? { type: "text", content, stage } : { type: "text", content };

const reasoning = (
  content: string,
  stage?: "streaming" | "end",
): MessageBlock =>
  stage
    ? { type: "reasoning", content, stage }
    : { type: "reasoning", content };

interface ToolOptions {
  stage?: "start" | "streaming" | "running" | "end";
  success?: boolean;
  result?: string;
  data?: unknown;
  error?: string | Error;
}

const tool = (name: string, options: ToolOptions = {}): MessageBlock => ({
  type: "tool",
  name,
  compactParams: `${name} …`,
  stage: options.stage ?? "end",
  ...(options.success === undefined ? {} : { success: options.success }),
  ...(options.result === undefined ? {} : { result: options.result }),
  ...(options.data === undefined ? {} : { data: options.data }),
  ...(options.error === undefined ? {} : { error: options.error }),
});

const assistant = (id: string, blocks: MessageBlock[]): Message =>
  message(id, "assistant", blocks);

const kinds = (rows: FocusRow[]) => rows.map((row) => row.kind);

/** The rows that are a block of the transcript rather than a folded summary. */
const blockRows = (rows: FocusRow[]) =>
  rows.filter((row) =>
    ["question", "answer", "notice", "kept"].includes(row.kind),
  );

describe("projectFocusView", () => {
  it("folds one round into its question, its answer and one count line", () => {
    const messages = [
      prompt("把标题改成 A"),
      assistant("a1", [
        reasoning("先找一下标题在哪"),
        tool("Read"),
        tool("Edit"),
        tool(SEND_USER_MESSAGE, { result: "标题已改成 A" }),
      ]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "answer", "hidden"]);
    // Every row carries the round's last message index: that is what keeps a
    // round atomic under the message-count truncation.
    expect(rows.map((row) => row.messageIndex)).toEqual([1, 1, 1]);
    expect(rows[0]).toMatchObject({ kind: "question" });
    expect(rows[1]).toMatchObject({
      kind: "answer",
      content: "标题已改成 A",
    });
    // Reasoning + Read + Edit: one entry each. A tool call and its result are
    // a single row in the full view, so they are a single entry here.
    expect(rows[2]).toMatchObject({ kind: "hidden", count: 3 });
  });

  it("keeps the prompt whole: its text and its images are both the question", () => {
    const messages = [
      message("u1", "user", [
        text("看这张图"),
        { type: "image", imageUrls: ["/tmp/shot.png"] },
      ]),
      assistant("a1", [tool(SEND_USER_MESSAGE, { result: "看到了" })]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "question", "answer"]);
    // Nothing was folded away, so there is no count line.
    expect(rows.some((row) => row.kind === "hidden")).toBe(false);
  });

  it("reads the answer from the tool result, or from its structured data", () => {
    const fromData = projectFocusView({
      messages: [
        prompt("问一句"),
        assistant("a1", [
          tool(SEND_USER_MESSAGE, { data: { message: "来自 data.message" } }),
        ]),
      ],
      isStreaming: false,
    });
    expect(fromData.find((row) => row.kind === "answer")).toMatchObject({
      content: "来自 data.message",
    });

    const resultWins = projectFocusView({
      messages: [
        prompt("问一句"),
        assistant("a1", [
          tool(SEND_USER_MESSAGE, {
            result: "来自 result",
            data: { message: "来自 data.message" },
          }),
        ]),
      ],
      isStreaming: false,
    });
    expect(resultWins.find((row) => row.kind === "answer")).toMatchObject({
      content: "来自 result",
    });
  });

  it("prints no answer for a round that never delivered one", () => {
    const messages = [
      prompt("解释一下这个报错"),
      assistant("a1", [text("我先读日志"), tool("Read"), text("日志里是 OOM")]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    // Prose is not an answer: the display layer does not pick a paragraph to
    // stand in for a conclusion the model never handed over.
    expect(kinds(rows)).toEqual(["question", "hidden"]);
    expect(rows[1]).toMatchObject({ kind: "hidden", count: 3 });
  });

  it("ignores a failed SendUserMessage and prints no answer", () => {
    const messages = [
      prompt("问一句"),
      assistant("a1", [
        text("这轮的结论"),
        tool(SEND_USER_MESSAGE, { success: false, error: "render failed" }),
      ]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    expect(rows.some((row) => row.kind === "answer")).toBe(false);
    // The failed call and the text nobody saw are both process, and both are
    // counted rather than printed.
    expect(rows.find((row) => row.kind === "hidden")).toMatchObject({
      count: 2,
    });
  });

  it("leaves a round that delivered nothing blank below its question", () => {
    const silent = projectFocusView({
      messages: [prompt("问一句"), assistant("a1", [tool("Bash")])],
      isStreaming: false,
    });
    // No fallback content and no line of our own: this is what CC's brief-only
    // filter does with a turn that forgot the tool.
    expect(kinds(silent)).toEqual(["question", "hidden"]);
    expect(silent[1]).toMatchObject({ kind: "hidden", count: 1 });

    // An abort and an ordinary failure leave the same record behind (an error
    // on the tool block), and neither one earns a line here either.
    const failed = projectFocusView({
      messages: [
        prompt("问一句"),
        assistant("a1", [tool("Bash", { success: false, error: "exit 1" })]),
      ],
      isStreaming: false,
    });
    expect(kinds(failed)).toEqual(["question", "hidden"]);
  });

  it("keeps a delivered file, an answered question and an error notice", () => {
    const messages = [
      prompt("导出一份报告"),
      assistant("a1", [
        tool("Bash"),
        tool(SEND_USER_FILE, { result: "已发送 report.md" }),
        tool("AskUserQuestion", { result: "用户选了 A" }),
        { type: "notice", level: "error", content: "API 报错：429" },
      ]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual([
      "question",
      "kept",
      "kept",
      "notice",
      "hidden",
    ]);
    // Only Bash folded away: what is still on the user's screen stays.
    expect(rows[4]).toMatchObject({ kind: "hidden", count: 1 });
  });

  it("prints nothing but the question while the round is live", () => {
    const messages = [
      prompt("跑一下测试"),
      assistant("a1", [
        text("先跑一遍", "streaming"),
        tool("Bash", { stage: "running" }),
        reasoning("琢磨中", "streaming"),
      ]),
    ];

    const rows = projectFocusView({ messages, isStreaming: true });

    // Nothing that is still moving may reach the append-only zone, and the
    // live turn is `LoadingIndicator`'s job — the projection adds no line of
    // its own.
    expect(kinds(rows)).toEqual(["question"]);
  });

  it("prints an answer that was handed over before the round settled", () => {
    const messages = [
      prompt("分两步说"),
      assistant("a1", [
        tool(SEND_USER_MESSAGE, { result: "先给你第一段" }),
        text("还在写剩下的", "streaming"),
      ]),
    ];

    const rows = projectFocusView({ messages, isStreaming: true });

    expect(kinds(rows)).toEqual(["question", "answer"]);
    expect(rows[1]).toMatchObject({ content: "先给你第一段" });
  });

  it("keeps an unfinished delivery out of the printed rows", () => {
    const messages = [
      prompt("导出"),
      assistant("a1", [
        tool(SEND_USER_FILE, { stage: "running", result: "已发送" }),
      ]),
    ];

    // A file that is still uploading has no settled result yet; printing it
    // would freeze a row that can never be corrected.
    const rows = projectFocusView({ messages, isStreaming: true });

    expect(kinds(rows)).toEqual(["question"]);
  });

  it("appends the settled round without touching the rows already printed", () => {
    const firstRound = [
      prompt("第一问"),
      assistant("a1", [
        tool("Bash"),
        tool(SEND_USER_MESSAGE, { result: "第一答" }),
      ]),
    ];
    const settled = projectFocusView({
      messages: firstRound,
      isStreaming: false,
    });

    const nextRound = [
      prompt("第二问"),
      assistant("a2", [text("在写", "streaming")]),
    ];
    const later = projectFocusView({
      messages: [...firstRound, ...nextRound],
      isStreaming: true,
    });

    // <Static> only ever appends, so the settled rows must stay the exact
    // prefix of the next projection.
    expect(later.slice(0, settled.length)).toEqual(settled);
    expect(kinds(later.slice(settled.length))).toEqual(["question"]);
  });

  it("prints no count line for a round that has no question of its own", () => {
    // A compaction summary opens the transcript as an assistant message, so
    // the first round has no user message in it: there is nothing to fold it
    // under, and printing a note or a count there would read as noise.
    const messages = [
      assistant("c1", [{ type: "compact", content: "前面的对话摘要" }]),
      prompt("问一句"),
      assistant("a1", [tool(SEND_USER_MESSAGE, { result: "答一句" })]),
    ];

    const rows = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "answer"]);
  });
});

describe("countRoundEntries", () => {
  const fixtures: { name: string; round: Message[] }[] = [
    {
      name: "reasoning, tools and a SendUserMessage answer",
      round: [
        prompt("把标题改成 A"),
        assistant("a1", [
          reasoning("想"),
          tool("Read"),
          tool(SEND_USER_MESSAGE, { result: "改好了" }),
        ]),
      ],
    },
    {
      name: "a plain-text answer and a blank text block",
      round: [
        prompt("问"),
        assistant("a1", [text("  "), text("回答"), tool("Grep")]),
      ],
    },
    {
      name: "a delivered file and an error notice",
      round: [
        prompt("导出"),
        assistant("a1", [
          tool("Bash"),
          tool(SEND_USER_FILE),
          { type: "notice", level: "error", content: "429" },
        ]),
      ],
    },
  ];

  it.each(fixtures)("adds up for $name", ({ round }) => {
    const { visible, hidden } = countRoundEntries(round);
    const rows = projectFocusView({ messages: round, isStreaming: false });
    const printed = blockRows(rows).length;
    const countRow = rows.find((row) => row.kind === "hidden");
    const claimed = countRow && countRow.kind === "hidden" ? countRow.count : 0;

    // Every row the full view prints is either still on screen in focus mode or
    // covered by the count line - never both, never neither.
    expect(printed + hidden).toBe(visible);
    expect(claimed).toBe(hidden);
  });

  it("does not count what the full view never printed", () => {
    const { visible, hidden } = countRoundEntries([
      message("u1", "user", [text("问")]),
      message("a1", "assistant", [{ type: "file_history", snapshots: [] }]),
    ]);

    // A file-history block has no terminal row, so it is neither shown nor
    // counted.
    expect({ visible, hidden }).toEqual({ visible: 1, hidden: 0 });
  });
});
