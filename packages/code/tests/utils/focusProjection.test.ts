import { describe, it, expect } from "vitest";
import type { Message, MessageBlock } from "wave-agent-sdk";
import {
  projectFocusView,
  type FocusRow,
} from "../../src/utils/focusProjection.js";

const SEND_USER_FILE = "SendUserFile";
const POLL = "Poll";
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
  parameters?: string;
  compactParams?: string;
}

const tool = (name: string, options: ToolOptions = {}): MessageBlock => ({
  type: "tool",
  name,
  // The formatters never repeat the tool name (`Bash` + `pnpm test`), so the
  // live row reads "tool name + params".
  compactParams: options.compactParams ?? "…",
  stage: options.stage ?? "end",
  ...(options.parameters === undefined
    ? {}
    : { parameters: options.parameters }),
  ...(options.success === undefined ? {} : { success: options.success }),
  ...(options.result === undefined ? {} : { result: options.result }),
  ...(options.error === undefined ? {} : { error: options.error }),
});

const assistant = (id: string, blocks: MessageBlock[]): Message =>
  message(id, "assistant", blocks);

/**
 * What `bashModeManager` hangs on the user's own message: the command is the
 * block's parameters (a bare string, not JSON), and the output lands on that
 * same block once, when the command ends.
 */
const bashModeBlock = (
  stage: "end" | "running",
  result?: string,
): MessageBlock => ({
  type: "tool",
  name: "Bash",
  parameters: "ls -la",
  stage,
  ...(result === undefined
    ? {}
    : { result, shortResult: result, success: true }),
});

const kinds = (rows: FocusRow[]) => rows.map((row) => row.kind);

/** The call count each folded line reports, in row order. */
const foldCalls = (rows: FocusRow[]) =>
  rows.flatMap((row) => (row.kind === "fold" ? [row.toolCalls] : []));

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
    expect(foldCalls(rows)).toEqual([2, 1]);
    // Every row carries the round's LAST message index: that is what keeps a
    // round atomic under the message-count truncation.
    expect(rows.map((row) => row.messageIndex)).toEqual([3, 3, 3, 3, 3, 3]);
    expect(live).toEqual({});
  });

  it("keeps a bash-mode command on the user's own message as a resident row", () => {
    const messages = [
      message("u-bang", "user", [
        text("ls -la"),
        bashModeBlock("end", "a.txt\nb.txt"),
      ]),
    ];

    const { rows, live } = projectFocusView({ messages, isStreaming: false });

    // The command and its output are what the user ran. Folding them away
    // printed neither, so both stay: the echoed command, then the shell block
    // that carries the output.
    expect(kinds(rows)).toEqual(["question", "question"]);
    expect(rows[1]).toMatchObject({
      kind: "question",
      block: { type: "tool" },
    });
    expect(live).toEqual({});
  });

  it("keeps a fork skill's run resident too, whatever the tool is called", () => {
    const messages = [
      message("u-skill", "user", [
        text("/review"),
        tool("review", { result: "done", success: true }),
      ]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    // The rule is "a tool block on the user's message is the user's own doing",
    // not "a block named Bash": a fork skill fails the same way if it folds.
    expect(kinds(rows)).toEqual(["question", "question"]);
    expect(rows[1]).toMatchObject({
      kind: "question",
      block: { type: "tool" },
    });
  });

  it("holds a running bash-mode block back and reports it on the live line", () => {
    const { rows, live } = projectFocusView({
      messages: [
        message("u-bang", "user", [text("ls -la"), bashModeBlock("running")]),
      ],
      isStreaming: true,
    });

    // A row printed now would freeze with no output and no way to correct it,
    // so only the echoed command is on screen; the activity line names it
    // instead of falling back to "Thinking".
    expect(kinds(rows)).toEqual(["question"]);
    expect(live).toEqual({ activity: "Bash", lastTool: "Bash" });
  });

  it("prints no fold line for a round that called no tools and thought nothing", () => {
    const messages = [
      prompt("问一句"),
      assistant("a1", [text("第一段")]),
      assistant("a2", [text("第二段")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "text", "text"]);
    expect(foldCalls(rows)).toEqual([]);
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
    expect(foldCalls(rows)).toEqual([1, 1]);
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
    expect(foldCalls(rows)).toEqual([1]);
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
    expect(live.activity).toBe("SendUserFile …");
  });

  it("folds a compaction block without counting it as a call", () => {
    const messages = [
      prompt("继续"),
      assistant("a1", [tool("Bash")]),
      assistant("a2", [{ type: "compact", content: "前面的对话摘要" }]),
      assistant("a3", [text("接着干。")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    expect(kinds(rows)).toEqual(["question", "fold", "text"]);
    // The line reports calls, like the webview's card header: the compaction in
    // the same segment does not raise the number.
    expect(foldCalls(rows)).toEqual([1]);
    expect(rows[1]).toMatchObject({ failures: 0, hasReasoning: false });
  });

  it("counts failed calls apart from the calls themselves", () => {
    const messages = [
      prompt("跑"),
      assistant("a1", [
        tool("Bash"),
        tool("Bash", { success: false, error: "exit 1" }),
        tool("Read"),
      ]),
      assistant("a2", [text("跑完了")]),
    ];

    const { rows } = projectFocusView({ messages, isStreaming: false });

    // "3 tool calls · 1 failed" once the row is worded (MessageList).
    expect(foldCalls(rows)).toEqual([3]);
    expect(rows[1]).toMatchObject({ failures: 1, hasReasoning: false });
  });

  it("separates a thinking-only segment from a compaction-only one", () => {
    const thinkingOnly = projectFocusView({
      messages: [
        prompt("想"),
        assistant("a1", [reasoning("琢磨"), text("想好了")]),
      ],
      isStreaming: false,
    });
    // These two booleans are what the folded line reads as "Thought process"
    // and, with neither, "Process".
    expect(thinkingOnly.rows[1]).toMatchObject({
      kind: "fold",
      toolCalls: 0,
      hasReasoning: true,
    });

    const compactOnly = projectFocusView({
      messages: [
        prompt("压"),
        assistant("a1", [
          { type: "compact", content: "前面的对话摘要" },
          text("接着干。"),
        ]),
      ],
      isStreaming: false,
    });
    expect(compactOnly.rows[1]).toMatchObject({
      kind: "fold",
      toolCalls: 0,
      hasReasoning: false,
    });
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
    expect(foldCalls(rows)).toEqual([1]);
  });

  it("counts every call it folded, once each", () => {
    const fixtures: {
      name: string;
      messages: Message[];
      /** Calls the folded lines must add up to (deliveries stay outside). */
      calls: number;
    }[] = [
      {
        name: "prose, thinking and tools",
        calls: 3,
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
        calls: 3,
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
        calls: 1,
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

    for (const { name, messages, calls } of fixtures) {
      const { rows } = projectFocusView({ messages, isStreaming: false });
      const counted = foldCalls(rows).reduce((sum, count) => sum + count, 0);
      expect(counted, `${name}: every folded call is reported once`).toBe(
        calls,
      );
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
      toolCalls: 3,
      failures: 0,
      hasReasoning: false,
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
    // all this round has printed so far, and the paragraph that is still being
    // written is not on screen at all (only the state line is).
    expect(kinds(whileRunning.rows)).toEqual(["question"]);
    // `lastTool` rides along so the renderer can hold the resting label for
    // a minimum dwell without comparing rendered strings (spec ui/focus-view.md
    // 场景 5).
    expect(whileRunning.live).toEqual({
      activity: "Bash …",
      lastTool: "Bash",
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

  it("keeps naming what the turn is doing when no tool runs", () => {
    const { rows, live } = projectFocusView({
      messages: [
        prompt("想想"),
        assistant("a1", [reasoning("琢磨中", "streaming")]),
      ],
      isStreaming: true,
    });

    // The open segment is still withheld (its call count would grow), but the
    // live row never goes blank: it names the activity, while the state row
    // below keeps "tokens | Esc to abort" still.
    expect(kinds(rows)).toEqual(["question"]);
    expect(live).toEqual({ activity: "Thinking" });
  });

  it("prints a segment's summary only once the paragraph behind it lands", () => {
    const round = (stage?: "streaming" | "end") => [
      prompt("接着说"),
      assistant("a1", [
        text("我查一下。"),
        tool("Read"),
        text("查到了。", stage),
      ]),
    ];

    const whileWriting = projectFocusView({
      messages: round("streaming"),
      isStreaming: true,
    });

    // The paragraph being written is not a resident row yet — nothing of it is
    // on screen — so the segment in front of it stays open. Closing it here
    // printed the summary a frame before the paragraph it belongs to, and on
    // screen that read as two grey `●` lines: the settled summary above, the
    // live activity line below.
    expect(kinds(whileWriting.rows)).toEqual(["question", "text"]);
    expect(foldCalls(whileWriting.rows)).toEqual([]);
    // The segment is still open, so the line still names its last call — the
    // paragraph that lands below is what takes it away, not the call ending.
    expect(whileWriting.live).toEqual({ activity: "Read …", lastTool: "Read" });

    // The pass in which the paragraph lands prints both, summary first.
    const landed = projectFocusView({
      messages: round("end"),
      isStreaming: true,
    });
    expect(kinds(landed.rows)).toEqual(["question", "text", "fold", "text"]);
    expect(foldCalls(landed.rows)).toEqual([1]);
    // That paragraph closes the segment, so the line starts over empty.
    expect(landed.live).toEqual({ activity: "Thinking" });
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
    expect(live.activity).toBe("Read …");
  });

  it("names a call only once it runs, and keeps naming it after", () => {
    // Parameters still streaming: the call has not started, so there is
    // nothing to name — naming it here would change the label twice per call
    // (bare name first, name once it runs), the width jump the webview's card
    // header was reported for (2026-12-15).
    const starting = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash", { stage: "start" })]),
      ],
      isStreaming: true,
    });
    expect(starting.live).toEqual({ activity: "Thinking" });

    const streaming = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash", { stage: "streaming" })]),
      ],
      isStreaming: true,
    });
    expect(streaming.live).toEqual({ activity: "Thinking" });

    // Executing: named once, with nothing left to add.
    const executing = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash", { stage: "running" })]),
      ],
      isStreaming: true,
    });
    expect(executing.live).toEqual({ activity: "Bash …", lastTool: "Bash" });

    // Done, and the model reasons again: the line keeps the call instead of
    // falling back — the next call, or the paragraph that closes the segment,
    // is what changes it.
    const done = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash"), reasoning("琢磨中", "streaming")]),
      ],
      isStreaming: true,
    });
    expect(done.live).toEqual({ activity: "Bash …", lastTool: "Bash" });

    const next = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash"), tool("Read", { stage: "running" })]),
      ],
      isStreaming: true,
    });
    expect(next.live).toEqual({ activity: "Read …", lastTool: "Read" });
  });

  it("skips Poll: the line stays on the last call that did something", () => {
    // `Poll` waits for a dispatched REPL script: naming it says nothing, so the
    // line keeps the call before it (spec ui/focus-view.md 场景 3).
    const polling = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool("Bash"), tool(POLL, { stage: "running" })]),
      ],
      isStreaming: true,
    });
    expect(polling.live).toEqual({ activity: "Bash …", lastTool: "Bash" });

    // Nothing else started in the segment: back to the fallback word.
    const onlyPoll = projectFocusView({
      messages: [
        prompt("跑"),
        assistant("a1", [tool(POLL, { stage: "running" })]),
      ],
      isStreaming: true,
    });
    expect(onlyPoll.live).toEqual({ activity: "Thinking" });
  });

  it("writes a call's own line when its tool allows the description", () => {
    // Same judgement as the webview's card header (spec ui/focus-view.md 场景 3):
    // the allow-listed tools declare `description` as a one-line summary, so the
    // call names itself and the tool name is dropped. The task tools have no
    // compactParams formatter, so the description is all the line has.
    const described = projectFocusView({
      messages: [
        prompt("记一下"),
        assistant("a1", [
          tool("TaskCreate", {
            stage: "running",
            compactParams: "",
            parameters: JSON.stringify({
              subject: "修标题",
              description: "把标题\n改成 A",
            }),
          }),
        ]),
      ],
      isStreaming: true,
    });
    // Whitespace collapses to one line, like `compactParams`.
    expect(described.live).toEqual({
      activity: "把标题 改成 A",
      lastTool: "TaskCreate",
    });

    // Everything else keeps "tool name + params" and the description takes no
    // part in it — even when the field is called `description` and is long.
    // MCP is the case that matters: that field carries the server's own data.
    const mcp = projectFocusView({
      messages: [
        prompt("查一下"),
        assistant("a1", [
          tool("mcp__jira__search", {
            stage: "running",
            parameters: JSON.stringify({ description: "工单标题：登录页 500" }),
          }),
        ]),
      ],
      isStreaming: true,
    });
    expect(mcp.live).toEqual({
      activity: "mcp__jira__search …",
      lastTool: "mcp__jira__search",
    });

    // Parameters still streaming: the description is there but the call has not
    // started, so the row stays on the fallback word (one wording change per
    // call, not two).
    const streaming = projectFocusView({
      messages: [
        prompt("记一下"),
        assistant("a1", [
          tool("TaskCreate", {
            stage: "streaming",
            compactParams: "",
            parameters: JSON.stringify({ description: "把标题改成 A" }),
          }),
        ]),
      ],
      isStreaming: true,
    });
    expect(streaming.live).toEqual({ activity: "Thinking" });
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
    // The paragraph in flight is not projected anywhere until it ends; the line
    // only says what the turn is doing.
    expect(later.live).toEqual({ activity: "Thinking" });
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
