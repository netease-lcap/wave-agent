import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  REPORT_FINDINGS_TOOL_NAME,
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

/** 一次 `ReportFindings` 调用：`/code-review` 的清单，成功时留在卡外。 */
const findings = (
  id: string,
  stage: "running" | "end" = "end",
  extra: Record<string, unknown> = {},
): MessageBlock =>
  ({
    type: "tool",
    id,
    name: REPORT_FINDINGS_TOOL_NAME,
    stage,
    data: { count: 2, findings: [] },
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
    const { items, rowIndexByMessageIndex } = buildFocusItems(
      messages,
      false,
      false,
    );

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
    ]);
    expect(rowIndexByMessageIndex).toEqual([0, 1, 2]);
  });

  it("进行中按文本块切分：两段文本之间的工具收成一张卡，文本各自成行", () => {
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
    const { items, rowIndexByMessageIndex } = buildFocusItems(
      messages,
      true,
      true,
    );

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
  });

  it("结算后中间的叙述一起进整轮卡，只留最后一段文本", () => {
    // 同一批消息，只是这一轮已经结束：a1 开头那段叙述也折进卡。
    const messages = [
      user("u1"),
      assistant("a1", [
        text("我先看一下"),
        tool("t1", "end"),
        tool("t2", "end"),
      ]),
      assistant("a2", [tool("t3", "end"), text("改好了")]),
    ];
    const { items, rowIndexByMessageIndex } = buildFocusItems(
      messages,
      true,
      false,
    );

    expect(rows(items)).toEqual(["u1", "<focus-fold:a1:b1>", "a2:b1"]);
    const fold = foldsOf(items)[0];
    // 卡内按原始顺序：被折的叙述 → 两次工具 → 跨到 a2 的那次工具。
    expect(fold.messages.map((message) => message.id)).toEqual([
      "a1:b0",
      "a1:b1",
      "a2:b0",
    ]);
    expect(fold.callCount).toBe(3);
    expect(fold.coveredMessageIndexes).toEqual([1, 2]);
    // 整轮都在卡里，唯一卡外的行是末段文本。
    expect(rowIndexByMessageIndex).toEqual([0, 1, 1]);
  });

  it("进行中一轮有多段文本时，每两段之间各一张卡，原始顺序不变", () => {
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
    const { items } = buildFocusItems(messages, true, true);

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

  it("结算后同一轮合成一张卡：中间两段叙述都收进去，只留末段", () => {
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
    const fold = foldsOf(items)[0];

    expect(rows(items)).toEqual(["u1", "<focus-fold:a1:b1>", "a1:b4"]);
    expect(foldsOf(items)).toHaveLength(1);
    // 卡内的原始顺序：叙述甲 → 工具 → 叙述乙 → 工具。
    expect(fold.messages.map((message) => message.id)).toEqual([
      "a1:b0",
      "a1:b1",
      "a1:b2",
      "a1:b3",
    ]);
    expect(fold.callCount).toBe(2);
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

    // 叙述甲折进第一张卡；交付卡与末段叙述乙仍在卡外，把整轮卡切成两张。
    expect(rows(items)).toEqual([
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
      "a1:b4",
    ]);
    expect(foldsOf(items)[0].messages.map((message) => message.id)).toEqual([
      "a1:b0",
      "a1:b1",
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

  it("成功的发现清单留在卡外，并把过程段切成两张卡", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        findings("f1", "end"),
        tool("t2", "end"),
        text("乙"),
      ]),
    ];
    const { items } = itemsOf(messages);

    // 与交付卡片同款：清单常驻卡外，把整轮卡切成两张，末段叙述仍在最末。
    expect(rows(items)).toEqual([
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
      "a1:b4",
    ]);
    // 报告那次调用不进任何卡的计数。
    expect(foldsOf(items).map((fold) => fold.callCount)).toEqual([1, 1]);
  });

  it("还在跑或失败的发现清单留在卡里，并计入失败", () => {
    const messages = [
      assistant("a1", [
        text("开始"),
        findings("f1", "running"),
        findings("f2", "end", { error: "报告失败" }),
      ]),
    ];
    const { items } = itemsOf(messages);
    const fold = foldsOf(items)[0];

    expect(rows(items)).toEqual(["a1:b0", "<focus-fold:a1:b1>"]);
    expect(fold.callCount).toBe(2);
    expect(fold.errorCount).toBe(1);
  });

  it("一条发现都没报的清单也算成功，照样留在卡外", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        findings("f0", "end", { data: { count: 0, findings: [] } }),
      ]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["a1:b0", "<focus-fold:a1:b1>", "a1:b2"]);
    expect(foldsOf(items)[0].callCount).toBe(1);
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

  it("进行态卡带上这一轮开始的时刻，结算卡不带", () => {
    const live = [
      assistant("a1", [text("甲"), tool("t1", "end"), tool("t2", "running")]),
    ];
    expect(
      foldsOf(buildFocusItems(live, true, true).items)[0].liveStartedAt,
    ).toBe(Date.parse("2025-01-01T00:00:00.000Z"));

    const ended = [assistant("a1", [text("甲"), tool("t1", "end")])];
    expect(
      foldsOf(buildFocusItems(ended, true, false).items)[0].liveStartedAt,
    ).toBeUndefined();
  });

  it("轮首消息的 timestamp 解析不出来时不带开始时刻（界面就不显示秒数）", () => {
    const messages = [
      {
        ...assistant("a1", [text("甲"), tool("t1", "running")]),
        timestamp: "not-a-date",
      },
    ];
    expect(
      foldsOf(buildFocusItems(messages, true, true).items)[0].liveStartedAt,
    ).toBeUndefined();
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
      // 压缩临时块也是卡内的一行，收起行排在它之后（它就是这一组的收尾）。
      "foldEnd",
    ]);
    expect(foldsOf(items)[0].live).toBe(true);
  });

  it("展开态在卡末多一条收起行，收起态没有", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), tool("t2", "end")]),
    ];
    const collapsed = buildFocusItems(messages, true, false);
    expect(collapsed.items.some((item) => item.kind === "foldEnd")).toBe(false);

    const expanded = new Set(["focus-fold:a1:b0"]);
    const { items } = buildFocusItems(messages, true, false, expanded);
    const end = items[items.length - 1];
    // 卡头 → 卡内两条活动 → 收起行：它就是这张卡在列表里的最后一行。
    expect(end.kind).toBe("foldEnd");
    expect(end.kind === "foldEnd" && end.key).toBe(
      "focus-fold-end:focus-fold:a1:b0",
    );
    expect(end.kind === "foldEnd" && end.foldKey).toBe("focus-fold:a1:b0");
    // aria-label 要用卡头那条文案（两边同源，见 focusItems 的 foldLabel）。
    expect(end.kind === "foldEnd" && end.label).toBe("2 次工具调用");
  });

  it("进行中展开的卡：收起行读的是进行态那条文案", () => {
    const messages = [user("u1"), assistant("a1", [tool("t1", "running")])];
    const expanded = new Set(["focus-fold:a1:b0"]);
    const { items } = buildFocusItems(messages, true, true, expanded);
    const end = items.find((item) => item.kind === "foldEnd");
    expect(end?.kind === "foldEnd" && end.label).toBe("正在执行 Bash");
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

  it("结算轮只有压缩块：不出卡，压缩块自成一行", () => {
    const messages = [assistant("a1", [compact("摘要")])];
    const { items } = itemsOf(messages);

    // 折起来一行也没省（卡头只会剩下兜底「过程」），跟「只有文本的一轮」同理。
    expect(foldsOf(items)).toHaveLength(0);
    expect(rows(items)).toEqual(["a1:b0"]);
  });

  it("结算轮里压缩块留在卡外，工具那一段照常进卡", () => {
    const messages = [
      assistant("a1", [tool("t1", "end"), compact("摘要"), text("答复")]),
    ];
    const { items } = itemsOf(messages);

    expect(rows(items)).toEqual(["<focus-fold:a1:b0>", "a1:b1"]);
  });

  it("轮中压缩（后面还有工具）：整轮仍是一张卡，计数不拆半", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), text("甲")]),
      assistant("aC", [compact("摘要")]),
      assistant("a2", [tool("t2", "end"), text("答复")]),
    ];
    const { items } = itemsOf(messages);

    // 压缩块算过程 ⇒ 它是卡内的一段、不是卡边界：卡头计数是这一轮真实的 2 次。
    expect(rows(items)).toEqual(["u1", "<focus-fold:a1:b0>", "a2:b1"]);
    expect(foldsOf(items)).toHaveLength(1);
    expect(foldsOf(items)[0].callCount).toBe(2);
  });

  it("压缩落在轮尾：自成一行留卡外，不进上面那张卡", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), text("甲")]),
      assistant("aC", [compact("摘要")]),
    ];
    const { items } = itemsOf(messages);

    // 它后面没有过程块（压缩就是这一轮最后一件事）：留在卡外才看得见。
    expect(rows(items)).toEqual(["u1", "<focus-fold:a1:b0>", "a1:b1", "aC:b0"]);
    expect(foldsOf(items)[0].callCount).toBe(1);
  });

  it("轮中压缩刚落地：压缩块不占行，下一块到了直接进卡（不闪一行）", () => {
    // 自动压缩发生在两次请求之间，落地的这一帧它后面还没有过程块。按形状判会先
    // 自成一行、等模型下一块到了又被吸进卡 —— 真机上就是「压缩块闪一下就没了」
    // （2026-12-09 报障）。这一轮还在跑时它先不占行。
    const landed = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), compact("摘要")]),
    ];
    expect(rows(buildFocusItems(landed, true, true).items)).toEqual([
      "u1",
      "<focus-fold:a1:b0>",
    ]);

    // 下一块（思考）到达：进的是同一张卡，行序列一个字都不变。
    const continued = [...landed, assistant("a2", [reasoning("想想")])];
    expect(rows(buildFocusItems(continued, true, true).items)).toEqual([
      "u1",
      "<focus-fold:a1:b0>",
    ]);
  });

  it("轮首自动压缩、模型还没出块：什么都不加（更不占一行）", () => {
    const messages = [user("u1"), assistant("aC", [compact("摘要")])];
    expect(rows(buildFocusItems(messages, true, true).items)).toEqual(["u1"]);

    // 这一轮后续调了工具 ⇒ 压缩块随这一轮进卡，结算后同样没有独立行。
    const continued = [...messages, assistant("a2", [tool("t1", "end")])];
    expect(rows(itemsOf(continued).items)).toEqual([
      "u1",
      "<focus-fold:aC:b0>",
    ]);
  });

  it("轮中压缩后这一轮就此结束：结算那一帧才落地成行", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), compact("摘要")]),
    ];
    expect(rows(itemsOf(messages).items)).toEqual([
      "u1",
      "<focus-fold:a1:b0>",
      "a1:b1",
    ]);
  });

  it("压缩块的身份跨「进行中 → 结算」不变：用户展开的卡不被收回", () => {
    const messages = [
      user("u1"),
      assistant("a2", [compact("摘要")]),
      assistant("a3", [tool("t1", "end"), text("答复")]),
    ];
    const keyOf = (isStreaming: boolean) =>
      foldsOf(buildFocusItems(messages, true, isStreaming).items)[0].key;

    expect(keyOf(true)).toBe("focus-fold:a2:b0");
    expect(keyOf(false)).toBe(keyOf(true));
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
    const { items, rowIndexByMessageIndex } = buildFocusItems(
      messages,
      true,
      false,
      expanded,
    );

    // 结算态：a1 的叙述「我先看一下」被折进卡，展开后按原始顺序成行。
    expect(rows(items)).toEqual([
      "u1",
      "<focus-fold:a1:b1>",
      "a1:b0",
      "a1:b1",
      "a2:b0",
      // 收起行是这一组的最后一行；卡外那条轮尾答复排在它后面（a2 的工具段
      // 与 a1 相邻、并进了同一张卡）。
      "foldEnd",
      "a2:b1",
    ]);
    // 卡内的片段（叙述与过程）都带 foldKey（渲染层据此区分卡内行 / 卡外行）。
    expect(items[2].kind === "message" && items[2].foldKey).toBe(
      "focus-fold:a1:b1",
    );
    expect(items[3].kind === "message" && items[3].foldKey).toBe(
      "focus-fold:a1:b1",
    );
    expect(items[1].kind === "fold" && items[1].key).toBe("focus-fold:a1:b1");
    expect(rowIndexByMessageIndex).toEqual([0, 2, 4]);
    // a1 的最后一条可见片段是卡内那行（展开后才有自己的行）。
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

  it("轮结束塌缩时卡的身份不变：刚展开的卡不会被收回去", () => {
    // 进行中第一张卡从工具那段开头（叙述在卡外），结算后它前面多出被折的
    // 叙述、并进同一张卡 —— 身份仍取那段过程，展开态跟着延续。
    const messages = [
      user("u1"),
      assistant("a1", [text("甲"), tool("t1", "end"), text("乙")]),
    ];
    const expanded = new Set(["focus-fold:a1:b1"]);
    const live = buildFocusItems(messages, true, true, expanded);
    const settled = buildFocusItems(messages, true, false, expanded);

    expect(foldsOf(live.items)[0].key).toBe("focus-fold:a1:b1");
    // 进行中：叙述甲在卡外、卡是展开态（用户刚点开的就是它）。
    expect(rows(live.items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b1",
      "foldEnd",
      "a1:b2",
    ]);
    // 结算后叙述甲并进同一张卡，身份没变 ⇒ 仍是展开态，甲按原文就地成行。
    expect(foldsOf(settled.items)[0].key).toBe("focus-fold:a1:b1");
    expect(rows(settled.items)).toEqual([
      "u1",
      "<focus-fold:a1:b1>",
      "a1:b0",
      "a1:b1",
      "foldEnd",
      "a1:b2",
    ]);
  });

  it("一轮没有过程块时不折叙述：不凭空多一张只有叙述的卡", () => {
    // 中间只有一次成功交付，也没有工具与思考 —— 没什么可折的。
    const messages = [
      assistant("a1", [text("一"), delivery("d1", "end"), text("二")]),
    ];
    const { items } = itemsOf(messages);

    // 三块都是「结果」，相邻合成一段、同处一行。
    expect(rows(items)).toEqual(["a1:b0"]);
    expect(items[0].kind === "message" && items[0].message.blocks).toEqual([
      text("一"),
      delivery("d1", "end"),
      text("二"),
    ]);
    expect(foldsOf(items)).toHaveLength(0);
  });

  it("结算轮以 error 通知行收尾时，末段叙述仍留在卡外", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        text("乙"),
        notice("error", "已中断"),
      ]),
    ];
    const { items } = buildFocusItems(messages, true, false);

    // 叙述甲进卡；末段叙述乙与 error 收尾行同处一行留在卡外。
    expect(rows(items)).toEqual(["<focus-fold:a1:b1>", "a1:b2"]);
    expect(items[1].kind === "message" && items[1].message.blocks).toEqual([
      text("乙"),
      notice("error", "已中断"),
    ]);
  });

  it("末段正文刚 finalize、下一块还在路上时这一轮仍在进行中，不塌缩", () => {
    // 真机上这一瞬只有几毫秒：正文块被 finalize 成 end，工具块的通知还没到。
    // 只按形状判「已结束」会把这轮整片叙述折进卡，下一帧又展开 —— 列表「闪一下」。
    const messages = [
      user("u1"),
      assistant("a1", [text("甲"), tool("t1", "end")]),
      assistant("a2", [text("乙", "end")]),
    ];
    const { items } = buildFocusItems(messages, true, true);

    expect(rows(items)).toEqual(["u1", "a1:b0", "<focus-fold:a1:b1>", "a2:b0"]);
    // 卡没进结算态的样式，末段叙述也没被折进去。
    expect(foldsOf(items)[0].live).toBe(true);
  });

  it("思考块刚结束、工具块还在路上时，最后一张卡仍是进行态", () => {
    const messages = [
      user("u1"),
      assistant("a1", [text("甲"), tool("t1", "end")]),
      assistant("a2", [reasoning("想一下")]),
    ];
    const { items } = buildFocusItems(messages, true, true);

    // 与前面那张卡相邻、中间没有正文，所以合进同一张卡。
    expect(rows(items)).toEqual(["u1", "a1:b0", "<focus-fold:a1:b1>"]);
    expect(foldsOf(items)[0].messages.map((message) => message.id)).toEqual([
      "a1:b1",
      "a2:b0",
    ]);
    expect(foldsOf(items)[0].live).toBe(true);
  });

  it("回合以 error 通知行收尾时，运行时信号还亮着也按已结束处理", () => {
    // 中断后要等 saveSession / Stop hooks 跑完才落 isStreaming=false；
    // error 收尾行是唯一能提前证伪「还在跑」的形状。
    const messages = [
      user("u1"),
      assistant("a1", [
        text("甲"),
        tool("t1", "end"),
        text("乙"),
        notice("error", "已中断"),
      ]),
    ];
    const { items } = buildFocusItems(messages, true, true);

    expect(rows(items)).toEqual(["u1", "<focus-fold:a1:b1>", "a1:b2"]);
    expect(foldsOf(items)[0].live).toBe(false);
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
