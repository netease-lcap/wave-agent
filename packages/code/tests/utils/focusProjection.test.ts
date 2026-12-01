import { describe, it, expect } from "vitest";
import type { Message, MessageBlock } from "wave-agent-sdk";
import {
  projectFocusView,
  type FocusRow,
} from "../../src/utils/focusProjection.js";

const SEND_USER_FILE = "SendUserFile";
const ASK_USER_QUESTION = "AskUserQuestion";
const EXIT_PLAN_MODE = "ExitPlanMode";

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
  error?: string | Error;
}

const tool = (name: string, options: ToolOptions = {}): MessageBlock => ({
  type: "tool",
  name,
  compactParams: `${name} …`,
  stage: options.stage ?? "end",
  ...(options.success === undefined ? {} : { success: options.success }),
  ...(options.result === undefined ? {} : { result: options.result }),
  ...(options.error === undefined ? {} : { error: options.error }),
});

const assistant = (id: string, blocks: MessageBlock[]): Message =>
  message(id, "assistant", blocks);

const kinds = (rows: FocusRow[]) => rows.map((row) => row.kind);

const folds = (rows: FocusRow[]) =>
  rows.flatMap((row) => (row.kind === "fold" ? [row.count] : []));

/** Rows that stand for a block of the transcript rather than for a count. */
const residentRows = (rows: FocusRow[]) =>
  rows.filter((row) => row.kind !== "fold").length;

/**
 * How many rows the full (non-focus) view prints for these messages.
 *
 * This is the definition the folded count has to add up to: a block the full
 * view renders is either still on screen in focus mode or covered by the count.
 */
const fullViewRows = (messages: Message[]): number =>
  messages.reduce(
    (total, m) =>
      total +
      m.blocks.filter((block) => {
        switch (block.type) {
          case "text":
          case "reasoning":
            return block.content.trim() !== "";
          case "file_history":
          case "task_notification":
            return false;
          default:
            return true;
        }
      }).length,
    0,
  );

describe("projectFocusView", () => {
  it("keeps every text block and folds each process segment between them", () => {
    const messages = [
      prompt("把标题改成 A"),
      assistant("a1", [
        text("我先找一下标题在哪。"),
        tool("Read"),
        tool("Edit"),
      ]),
      assistant("a2", [text("改好了，跑一遍测试。"), tool("Bash")]),
      assistant("a3", [text("测试全绿。")]),
    ];

    const { rows, live } = projectFocusView({ messages, isStreaming: false });

    // Original order, one grey line per segment, prose untouched.
    expect(kinds(rows)).toEqual([
      "question",
      "text",
      "fold",
      "text",
      "fold",
      "text",
    ]);
    expect(rows[1]).toMatchObject({
      kind: "text",
      content: "我先找一下标题在哪。",
    });
    expect(rows[3]).toMatchObject({
      kind: "text",
      content: "改好了，跑一遍测试。",
    });
    expect(rows[5]).toMatchObject({ kind: "text", content: "测试全绿。" });
    // Read+Edit, then Bash: one entry per folded block.
    expect(folds(rows)).toEqual([2, 1]);
    // Every row carries the round's LAST message index: that is what keeps a
    // round atomic under the message-count truncation.
    expect(rows.map((row) => row.messageIndex)).toEqual([3, 3, 3, 3, 3, 3]);
    expect(live).toEqual({});
  });

  it("prints no fold line for a round that called no tools and thought nothing", () => {
    const messages = [
      prompt("问一句"),
      assistant("a1", [text("第一段")]),
      assistant("a2", [text("第二段")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "text", "text"]);
    expect(folds(rows)).toEqual([]);
  });

  it("leaves a blank thinking block out of the split and out of the count", () => {
    const messages = [
      prompt("问一句"),
      assistant("a1", [text("第一段"), reasoning("   "), text("第二段")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    // Nothing to fold, so nothing to count: the two paragraphs sit next to each
    // other.
    expect(kinds(rows)).toEqual(["question", "text", "text"]);
  });

  it("keeps a delivered file and a plan, and folds the question tool away", () => {
    const messages = [
      prompt("导出一份报告"),
      assistant("a1", [
        tool("Bash"),
        tool(SEND_USER_FILE, { result: "已发送 report.md" }),
        tool(ASK_USER_QUESTION, { result: "用户选了 A" }),
        tool(EXIT_PLAN_MODE, { result: "计划已批准" }),
        { type: "notice", level: "error", content: "API 报错：429" },
      ]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    // The delivery and the plan split the process around them; the question tool
    // is process, like any other call, and the error notice stays outside.
    expect(kinds(rows)).toEqual([
      "question",
      "fold",
      "kept",
      "fold",
      "kept",
      "notice",
    ]);
    expect(folds(rows)).toEqual([1, 1]);
    expect(rows[2]).toMatchObject({ kind: "kept" });
    expect(rows[4]).toMatchObject({ kind: "kept" });
    expect(rows[5]).toMatchObject({ kind: "notice" });
  });

  it("treats a failed delivery as process", () => {
    const { rows } = projectFocusView({
      messages: [
        prompt("导出"),
        assistant("a1", [
          tool(SEND_USER_FILE, { success: false, error: "upload failed" }),
        ]),
        assistant("a2", [text("没发出去。")]),
      ],
      isStreaming: false,
    });

    // Nothing reached the user, so it is process like any other call.
    expect(kinds(rows)).toEqual(["question", "fold", "text"]);
    expect(folds(rows)).toEqual([1]);
  });

  it("holds an unfinished delivery back until it has a file to show", () => {
    const { rows, live } = projectFocusView({
      messages: [
        prompt("导出"),
        assistant("a1", [tool(SEND_USER_FILE, { stage: "running" })]),
      ],
      isStreaming: true,
    });

    // Printing it now would freeze a row the upload has not earned yet; until
    // it lands it is process, and the open segment is what the live zone shows.
    expect(kinds(rows)).toEqual(["question"]);
    expect(live.status).toBe("正在执行 SendUserFile…");
  });

  it("counts a compaction block as one entry of its segment", () => {
    const messages = [
      prompt("继续"),
      assistant("a1", [tool("Bash")]),
      assistant("a2", [{ type: "compact", content: "前面的对话摘要" }]),
      assistant("a3", [text("接着干。")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "fold", "text"]);
    expect(folds(rows)).toEqual([2]);
  });

  it("still folds a round that has no question of its own", () => {
    // A restored window can open on an assistant message (the prompt above it is
    // out of the window). Its prose is worth reading and its process still has
    // to be folded, so it keeps both.
    const messages = [
      assistant("c1", [text("继续之前我说到哪了。"), tool("Read")]),
      prompt("接着来"),
      assistant("a1", [text("好。")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["text", "fold", "question", "text"]);
    expect(folds(rows)).toEqual([1]);
  });

  it("adds up: what focus keeps plus what it counts is what the full view prints", () => {
    const fixtures: { name: string; messages: Message[] }[] = [
      {
        name: "prose, thinking and tools",
        messages: [
          prompt("把标题改成 A"),
          assistant("a1", [
            reasoning("想"),
            tool("Read"),
            text("找到了"),
            tool("Grep"),
            tool("Edit"),
          ]),
          assistant("a2", [
            { type: "notice", level: "error", content: "429" },
            text("查完了"),
          ]),
        ],
      },
      {
        name: "one tool running many times",
        messages: [
          prompt("跑"),
          assistant("a1", [
            tool("Bash"),
            tool("Bash"),
            tool("Bash"),
            text("跑完了"),
          ]),
        ],
      },
      {
        name: "a delivery and a blank thinking block",
        messages: [
          prompt("导出"),
          assistant("a1", [
            reasoning("  "),
            tool("Bash"),
            tool(SEND_USER_FILE),
            text("给你了"),
          ]),
        ],
      },
    ];

    for (const { name, messages } of fixtures) {
      const { rows } = projectFocusView({ messages, isStreaming: false });
      const counted = folds(rows).reduce((sum, count) => sum + count, 0);
      expect(
        residentRows(rows) + counted,
        `${name}: focus rows plus folded entries must equal the full view`,
      ).toBe(fullViewRows(messages));
    }
  });

  it("reports one count per segment and never names the tools", () => {
    const messages = [
      prompt("跑"),
      assistant("a1", [tool("Bash"), tool("Bash"), tool("Bash")]),
      assistant("a2", [text("跑完了")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });
    const [fold] = rows.filter((row) => row.kind === "fold");

    // One segment, one number: this period does not break the count down by
    // tool name.
    expect(fold).toEqual({
      kind: "fold",
      key: expect.any(String),
      messageIndex: 2,
      count: 3,
    });
  });

  it("hands the round that is still running to the live zone", () => {
    const live = [
      prompt("跑一下测试"),
      assistant("a1", [
        text("先跑一遍", "streaming"),
        tool("Bash", { stage: "running" }),
      ]),
    ];

    const whileRunning = projectFocusView({
      messages: live,
      isStreaming: true,
    });

    // Nothing that is still moving reaches the append-only zone: the question is
    // all this round has printed so far.
    expect(kinds(whileRunning.rows)).toEqual(["question"]);
    expect(whileRunning.live).toEqual({
      text: { key: expect.any(String), content: "先跑一遍" },
      status: "正在执行 Bash…",
    });

    const settled = projectFocusView({
      messages: [
        prompt("跑一下测试"),
        assistant("a1", [text("先跑一遍"), tool("Bash")]),
      ],
      isStreaming: false,
    });

    // Once the round settles the text becomes a row and the live zone empties.
    expect(kinds(settled.rows)).toEqual(["question", "text", "fold"]);
    expect(settled.live).toEqual({});
  });

  it("leaves the thinking state to LoadingIndicator when no tool runs", () => {
    const { rows, live } = projectFocusView({
      messages: [
        prompt("想想"),
        assistant("a1", [reasoning("琢磨中", "streaming")]),
      ],
      isStreaming: true,
    });

    // The turn's "✻ Thinking | tokens | Esc to abort" line already says it, so
    // the live zone adds nothing and the segment is not printed while open.
    expect(kinds(rows)).toEqual(["question"]);
    expect(live).toEqual({});
  });

  it("folds a segment that a later text block already closed, while the round runs", () => {
    const { rows, live } = projectFocusView({
      messages: [
        prompt("接着说"),
        assistant("a1", [
          text("我查一下。"),
          tool("Read"),
          text("查到了。", "streaming"),
        ]),
      ],
      isStreaming: true,
    });

    // The finished paragraph and the segment behind it are final, so they are
    // printed; only the trailing segment (here: none) is left to the live zone.
    expect(kinds(rows)).toEqual(["question", "text", "fold"]);
    expect(folds(rows)).toEqual([1]);
    expect(live.text?.content).toBe("查到了。");
  });

  it("leaves the trailing segment of a running round open", () => {
    const { rows, live } = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash"), tool("Read", { stage: "running" })]),
      ],
      isStreaming: true,
    });

    // The count would still grow, and a printed count cannot be rewritten.
    expect(kinds(rows)).toEqual(["question"]);
    expect(live.status).toBe("正在执行 Read…");
  });

  it("keeps the settled rows as the prefix of the next projection", () => {
    const firstRound = [
      prompt("第一问"),
      assistant("a1", [text("第一段"), tool("Bash")]),
    ];
    const first = projectFocusView({
      messages: firstRound,
      isStreaming: false,
    });

    const later = projectFocusView({
      messages: [
        ...firstRound,
        prompt("第二问"),
        assistant("a2", [text("在写", "streaming")]),
      ],
      isStreaming: true,
    });

    // <Static> only ever appends, so the settled rows must stay the exact
    // prefix of the next projection.
    expect(later.rows.slice(0, first.rows.length)).toEqual(first.rows);
    expect(kinds(later.rows.slice(first.rows.length))).toEqual(["question"]);
    expect(later.live.text?.content).toBe("在写");
  });

  it("anchors each round's rows on that round's last message", () => {
    const messages = [
      prompt("第一问"),
      assistant("a1", [text("第一段")]),
      assistant("a2", [tool("Bash")]),
      prompt("第二问"),
      assistant("a3", [text("第二段")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    // Round one runs over messages 0..2, round two over 3..4.
    expect(rows.map((row) => row.messageIndex)).toEqual([2, 2, 2, 4, 4]);
  });
});
