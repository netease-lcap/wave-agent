import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message, MessageBlock } from "wave-agent-sdk/types";
import { buildFocusItems } from "../../src/utils/focusItems";

const user = (id: string): Message => ({
  id,
  role: "user",
  timestamp: "2025-01-01T00:00:00.000Z",
  blocks: [{ type: "text", content: "我" + id }],
});

const assistant = (id: string, blocks: MessageBlock[]): Message => ({
  id,
  role: "assistant",
  timestamp: "2025-01-01T00:00:00.000Z",
  blocks,
});

const text = (content: string, stage?: "streaming" | "end"): MessageBlock => ({
  type: "text",
  content,
  stage,
});

const reasoning = (content: string): MessageBlock => ({
  type: "reasoning",
  content,
});

const compact = (content: string): MessageBlock =>
  ({ type: "compact", content }) as unknown as MessageBlock;

const notice = (level: "info" | "error", content: string): MessageBlock => ({
  type: "notice",
  level,
  content,
});

const tool = (
  id: string,
  stage: "start" | "streaming" | "running" | "end",
  extra: Record<string, unknown> = {},
): MessageBlock =>
  ({
    type: "tool",
    id,
    name: "Bash",
    stage,
    ...extra,
  }) as unknown as MessageBlock;

/** 一次 `SendUserFile` 调用：结果里带一个已落盘的文件。 */
const delivery = (
  id: string,
  stage: "running" | "end" = "end",
  extra: Record<string, unknown> = {},
): MessageBlock =>
  ({
    type: "tool",
    id,
    name: SEND_USER_FILE_TOOL_NAME,
    stage,
    data: {
      attachments: [
        {
          path: join("fake", "project", "report.md"),
          name: "report.md",
          kind: "text",
        },
      ],
    },
    ...extra,
  }) as unknown as MessageBlock;

/** 一次 `AskUserQuestion` 调用：待答时 stage 还没到 end。 */
const question = (
  id: string,
  stage: "streaming" | "end" = "streaming",
): MessageBlock =>
  ({
    type: "tool",
    id,
    name: ASK_USER_QUESTION_TOOL_NAME,
    stage,
    data: { questions: [] },
  }) as unknown as MessageBlock;

/** 打开聚焦视图、没有展开卡、不在流式。 */
const itemsOf = (messages: Message[]) => buildFocusItems(messages, true, false);

/** 行序列的可读投影：消息行给片段 id，卡给 key，其余给 kind。 */
const rows = (items: ReturnType<typeof buildFocusItems>["items"]) =>
  items.map((item) =>
    item.kind === "message"
      ? item.message.id
      : item.kind === "fold"
        ? "<" + item.key + ">"
        : item.kind,
  );

const foldsOf = (items: ReturnType<typeof buildFocusItems>["items"]) =>
  items.filter((item) => item.kind === "fold");

describe("buildFocusItems", () => {
  it("关闭聚焦视图时一条消息一行，下标翻译是恒等的", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end")]),
      assistant("a2", [text("答复")]),
    ];
    const { items, rowIndexByMessageIndex, lastRowByMessageIndex } =
      buildFocusItems(messages, false, false);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
    ]);
    expect(rowIndexByMessageIndex).toEqual([0, 1, 2]);
    expect(lastRowByMessageIndex).toEqual([0, 1, 2]);
  });

  it("按文本块切分：两段文本之间的工具收成一张卡，文本各自成行", () => {
    // 过程段跨消息：a1 尾巴上的工具与 a2 开头的工具之间没有文本，属同一张卡。
    const messages = [
      user("u1"),
      assistant("a1", [
        text("我先看一下"),
        tool("t1", "end"),
        tool("t2", "end"),
      ]),
      assistant("a2", [tool("t3", "end"), text("改好了")]),
    ];
    const { items, rowIndexByMessageIndex, lastRowByMessageIndex } =
      buildFocusItems(messages, true, false);

    expect(rows(items)).toEqual(["u1", "a1:b0", "<focus-fold:a1:b1>", "a2:b1"]);
    const fold = foldsOf(items)[0];
    expect(fold.messages.map((message) => message.id)).toEqual([
      "a1:b1",
      "a2:b0",
    ]);
    expect(fold.callCount).toBe(3);
    expect(fold.coveredMessageIndexes).toEqual([1, 2]);
    // a1 的末段、a2 的首段都在卡里：两边各自的首/末坐标都指向卡头那一行
    // （a1 首段是卡外文本，所以它的首坐标仍是 1）。
    expect(rowIndexByMessageIndex).toEqual([0, 1, 2]);
    expect(lastRowByMessageIndex).toEqual([0, 2, 3]);
  });

  it("一轮有多段文本时，每两段之间各一张卡，原始顺序不变", () => {
    const messages = [
      user("u1"),
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        text("乙"),
        tool("t2", "end"),
        text("丙"),
      ]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
      "a1:b4",
    ]);
    expect(foldsOf(items).map((fold) => fold.callCount)).toEqual([1, 1]);
  });

  it("整轮没有文本时整轮一张卡（跨消息）", () => {
    const messages = [
      assistant("a1", [tool("t1", "end")]),
      assistant("a2", [tool("t2", "end")]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["<focus-fold:a1:b0>"]);
    expect(foldsOf(items)[0].messages.map((message) => message.id)).toEqual([
      "a1:b0",
      "a2:b0",
    ]);
  });

  it("一轮只有文本时不生成卡", () => {
    const messages = [assistant("a1", [text("一"), text("二")])];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["a1:b0"]);
    expect(foldsOf(items)).toHaveLength(0);
  });

  it("相邻文本块合成一段，不在中间多切一刀", () => {
    const messages = [assistant("a1", [text("一"), text("二")])];
    const { items } = itemsOf(messages);

    expect(items[0].kind === "message" && items[0].message.blocks).toEqual([
      text("一"),
      text("二"),
    ]);
  });

  it("卡头统计工具调用与失败", () => {
    const messages = [
      assistant("a1", [
        text("开始"),
        tool("t1", "end"),
        tool("t2", "end", { error: "失败" }),
      ]),
    ];
    const { items } = itemsOf(messages);
    const fold = foldsOf(items)[0];

    expect(fold.callCount).toBe(2);
    expect(fold.errorCount).toBe(1);
    expect(fold.hasReasoning).toBe(false);
  });

  it("只有思考的过程段：卡头按思考过程算", () => {
    const messages = [
      assistant("a1", [reasoning("想一想"), tool("t1", "end")]),
    ];
    const { items } = itemsOf(messages);
    const fold = foldsOf(items)[0];

    expect(fold.hasReasoning).toBe(true);
    expect(fold.callCount).toBe(1);
  });

  it("成功交付的文件卡片留在卡外，并把过程段切成两张卡", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        delivery("d1", "end"),
        tool("t2", "end"),
        text("乙"),
      ]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual([
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
      "a1:b4",
    ]);
    // 交付那次调用不进任何卡的计数（它已经独立可见）。
    expect(foldsOf(items).map((fold) => fold.callCount)).toEqual([1, 1]);
  });

  it("还在跑或失败的交付留在卡里，并计入失败", () => {
    const messages = [
      assistant("a1", [
        text("开始"),
        delivery("d1", "running"),
        delivery("d2", "end", { error: "写盘失败" }),
      ]),
    ];
    const { items } = itemsOf(messages);
    const fold = foldsOf(items)[0];

    expect(rows(items)).toEqual(["a1:b0", "<focus-fold:a1:b1>"]);
    expect(fold.callCount).toBe(2);
    expect(fold.errorCount).toBe(1);
  });

  it("通知行留在卡外，夹在过程块之间时把卡切开", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        notice("info", "循环第 2 轮"),
        tool("t2", "end"),
      ]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual([
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
    ]);
  });

  it("进行态只落在这一轮最后一张卡上", () => {
    const messages = [
      user("u1"),
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        text("乙"),
        tool("t2", "running"),
      ]),
    ];
    const { items } = buildFocusItems(messages, true, true);
    const folds = foldsOf(items);

    expect(folds.map((fold) => fold.live)).toEqual([false, true]);
    expect(folds[1].runningToolName).toBe("Bash");
  });

  it("文本还在流式输出时，最后那张卡仍是进行态", () => {
    const messages = [
      assistant("a1", [text("甲"), tool("t1", "end"), text("乙", "streaming")]),
    ];
    const { items } = buildFocusItems(messages, true, true);
    const fold = foldsOf(items)[0];

    expect(fold.live).toBe(true);
    expect(fold.runningToolName).toBeUndefined();
  });

  it("中断的那一轮按已结束处理（运行时信号已停）", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        notice("error", "已中断"),
      ]),
    ];
    const { items } = buildFocusItems(messages, true, false);

    expect(foldsOf(items)[0].live).toBe(false);
  });

  it("更早那一轮即使以工具收尾也不冒充进行态", () => {
    const messages = [
      assistant("a1", [text("甲"), tool("t1", "end")]),
      user("u2"),
      assistant("a2", [text("乙", "streaming")]),
    ];
    const { items } = buildFocusItems(messages, true, true);

    expect(foldsOf(items)[0].live).toBe(false);
  });

  it("压缩块按过程进卡，压缩进行中的临时块折进最后一张卡", () => {
    const messages = [
      user("u1"),
      assistant("a1", [text("甲"), compact("摘要"), tool("t1", "running")]),
    ];
    const expanded = new Set(["focus-fold:a1:b1"]);
    const { items } = buildFocusItems(
      messages,
      true,
      true,
      expanded,
      undefined,
      true,
    );

    expect(rows(items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b1",
      "compaction",
    ]);
    expect(foldsOf(items)[0].live).toBe(true);
  });

  it("空闲时手动压缩：没有卡就退回列表末尾一行", () => {
    const messages = [assistant("a1", [text("甲")])];
    const { items } = buildFocusItems(
      messages,
      true,
      false,
      undefined,
      undefined,
      true,
    );

    expect(rows(items)).toEqual(["a1:b0", "compaction"]);
  });

  it("展开的卡把过程段各自放回列表，卡外文本不动", () => {
    const messages = [
      user("u1"),
      assistant("a1", [
        text("我先看一下"),
        tool("t1", "end"),
        tool("t2", "end"),
      ]),
      assistant("a2", [tool("t3", "end"), text("改好了")]),
    ];
    const expanded = new Set(["focus-fold:a1:b1"]);
    const { items, rowIndexByMessageIndex, lastRowByMessageIndex } =
      buildFocusItems(messages, true, false, expanded);

    expect(rows(items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b1",
      "a2:b0",
      "a2:b1",
    ]);
    // 卡内的过程段带 foldKey（渲染层据此区分卡内行 / 卡外行）。
    expect(items[3].kind === "message" && items[3].foldKey).toBe(
      "focus-fold:a1:b1",
    );
    expect(items[2].kind === "fold" && items[2].key).toBe("focus-fold:a1:b1");
    expect(rowIndexByMessageIndex).toEqual([0, 1, 4]);
    // a1 的最后一条可见片段是卡内那行（展开后才有自己的行）。
    expect(lastRowByMessageIndex).toEqual([0, 3, 5]);
  });

  it("卡的 key 取自卡内首块：轮内追加消息不会把用户展开的卡收回去", () => {
    const base = [
      user("u1"),
      assistant("a1", [text("甲"), tool("t1", "running")]),
    ];
    const before = buildFocusItems(base, true, true);
    const after = buildFocusItems(
      [...base, assistant("a2", [tool("t2", "running")])],
      true,
      true,
    );

    expect(foldsOf(before.items)[0].key).toBe("focus-fold:a1:b1");
    expect(foldsOf(after.items)[0].key).toBe("focus-fold:a1:b1");
    // 后一条消息的过程段并进同一张卡，不另起一张。
    expect(foldsOf(after.items)).toHaveLength(1);
  });

  it("消息尾标记落在该消息最后一个结果片段上", () => {
    const messages = [
      assistant("a1", [text("甲"), tool("t1", "running")]),
      assistant("a2", [tool("t2", "running")]),
    ];
    const expanded = new Set(["focus-fold:a1:b1"]);
    const { items } = buildFocusItems(messages, true, true, expanded);
    const tailFlags = items
      .filter((item) => item.kind === "message")
      .map(
        (item) =>
          item.kind === "message" && [
            item.message.id,
            item.messageTail === true,
          ],
      );

    // a1 有结果片段：尾巴是 a1:b0；a2 全在卡里：尾巴退回它最后一段。
    expect(tailFlags).toEqual([
      ["a1:b0", true],
      ["a1:b1", false],
      ["a2:b0", true],
    ]);
  });

  it("空白文本与空白思考既不占行，也不把一段过程切成两段", () => {
    const messages = [
      assistant("a1", [
        text("   "),
        tool("t1", "end"),
        text(""),
        reasoning(""),
        tool("t2", "end"),
      ]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["<focus-fold:a1:b1>"]);
    expect(foldsOf(items)[0].callCount).toBe(2);
  });

  it("提问待答不再需要特例：正文本来就留在卡外", () => {
    const messages = [
      assistant("a1", [text("上面这三个方案你选哪个"), question("q1")]),
    ];
    const { items } = buildFocusItems(messages, true, true);
    const fold = foldsOf(items)[0];

    expect(rows(items)).toEqual(["a1:b0", "<focus-fold:a1:b1>"]);
    expect(fold.live).toBe(true);
    expect(fold.callCount).toBe(1);
  });

  it("连续用户消息各自成行，不会并进上一张卡", () => {
    const messages = [user("u1"), user("u2"), assistant("a1", [text("甲")])];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["u1", "u2", "a1:b0"]);
  });

  it("转录被截断时顶端那行说明仍是第一行，坐标不因此错位", () => {
    const messages = [assistant("a1", [text("甲")])];
    const { items, rowIndexByMessageIndex } = buildFocusItems(
      messages,
      true,
      false,
      undefined,
      "更早的消息无法显示",
    );

    expect(items[0].kind).toBe("notice");
    expect(rowIndexByMessageIndex).toEqual([1]);
  });
});
