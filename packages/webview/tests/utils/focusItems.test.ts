import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  POLL_TOOL_NAME,
  REPORT_FINDINGS_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message, MessageBlock } from "wave-agent-sdk/types";
import {
  buildFocusItems,
  foldLabel,
  sourceMessageId,
} from "../../src/utils/focusItems";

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

  it("结算后形态与进行中一致：中间叙述仍各自成行，不合并卡", () => {
    // 同一批消息，只是这一轮已经结束：行序列与场景 3 逐行相同。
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

    expect(rows(items)).toEqual(["u1", "a1:b0", "<focus-fold:a1:b1>", "a2:b1"]);
    const fold = foldsOf(items)[0];
    // 卡内只有过程段：跨消息的那几次工具，叙述一段也没被收进来。
    expect(fold.messages.map((message) => message.id)).toEqual([
      "a1:b1",
      "a2:b0",
    ]);
    expect(fold.callCount).toBe(3);
    expect(fold.coveredMessageIndexes).toEqual([1, 2]);
    // a1 首段是卡外叙述、给了它自己的行；卡内那两段合起来在行 2。
    expect(rowIndexByMessageIndex).toEqual([0, 1, 2]);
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

  it("结算后一轮有多段文本时与进行中一致：每两段之间各一张卡", () => {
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
    // 卡的组成也不因结束而变：两张卡都只装过程段。
    expect(
      foldsOf(items).map((fold) => fold.messages.map((message) => message.id)),
    ).toEqual([["a1:b1"], ["a1:b3"]]);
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

    // 叙述甲自成一行；交付卡常驻卡外、把过程段切成两张，末段叙述乙仍在最末。
    expect(rows(items)).toEqual([
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b2",
      "<focus-fold:a1:b3>",
      "a1:b4",
    ]);
    expect(foldsOf(items)[0].messages.map((message) => message.id)).toEqual([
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

    // 与交付卡片同款：清单常驻卡外，把过程段切成两张卡，叙述各自成行。
    expect(rows(items)).toEqual([
      "a1:b0",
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
        tool("t2", "running", { compactParams: "pnpm test" }),
      ]),
    ];
    const { items } = buildFocusItems(messages, true, true);
    const folds = foldsOf(items);

    expect(folds.map((fold) => fold.live)).toEqual([false, true]);
    // 进行态卡头是「这一卡里最后一个已开始执行的调用」的摘要：工具名与参数在同一个
    // 字符串里（spec ui/focus-view.md 场景 3）。
    expect(folds[1].lastToolLabel).toBe("Bash pnpm test");
  });

  it("文本还在流式输出时，最后那张卡仍是进行态", () => {
    const messages = [
      assistant("a1", [text("甲"), tool("t1", "end"), text("乙", "streaming")]),
    ];
    const { items } = buildFocusItems(messages, true, true);
    const fold = foldsOf(items)[0];

    expect(fold.live).toBe(true);
    // 卡里那个工具已经跑完，卡头仍显示它（2026-12-15：跑完不回落）。
    expect(fold.lastToolLabel).toBe("Bash");
  });

  it("参数还在流式写时不出工具名，工具开始执行才一次给全", () => {
    const labelOf = (stage: "start" | "streaming" | "running") =>
      foldsOf(
        buildFocusItems(
          [
            assistant("a1", [
              text("甲"),
              tool("t1", stage, { compactParams: "pnpm test" }),
            ]),
          ],
          true,
          true,
        ).items,
      )[0]?.lastToolLabel;

    // start / streaming 是参数还在传的那几秒：卡头不出只有工具名的那一帧
    // （2026-12-15 报障：参数到了再变宽，同一次调用抖两次）。
    expect(labelOf("start")).toBeUndefined();
    expect(labelOf("streaming")).toBeUndefined();
    expect(labelOf("running")).toBe("Bash pnpm test");
  });

  it("工具跑完之后卡头仍是它，不回落「正在思考」", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end", { compactParams: "pnpm test" }),
        reasoning("再看看"),
      ]),
    ];
    const fold = foldsOf(buildFocusItems(messages, true, true).items)[0];

    expect(fold.live).toBe(true);
    expect(fold.lastToolLabel).toBe("Bash pnpm test");
  });

  it("进行态的调用给了 description 时，卡头只写它，工具名一个字都不出现", () => {
    // 2026-12-08 定案：running 态有这个参数时不拼「Bash · 描述」，也不给 shell
    // 类工具开豁免 —— 工具名在这种文案里不回答任何问题。
    const labelWith = (name: string) =>
      foldsOf(
        buildFocusItems(
          [
            assistant("a1", [
              text("甲"),
              tool("t1", "running", {
                name,
                compactParams: "跑折叠卡相关的 e2e",
                parameters: JSON.stringify({
                  command: "pnpm -F wave-webview run test:e2e",
                  description: "跑折叠卡相关的 e2e",
                }),
              }),
            ]),
          ],
          true,
          true,
        ).items,
      )[0]?.lastToolLabel;

    for (const name of [
      "Bash",
      "PowerShell",
      "Agent",
      "REPL",
      "TaskCreate",
      "TaskUpdate",
    ]) {
      expect(labelWith(name)).toBe("跑折叠卡相关的 e2e");
    }

    // 摘要优先用 `compactParams`（formatter 的产物），所以 `Agent` 自带的
    // 「agent 类型: 」前缀照留 —— 卡头与 formatter 不分叉。
    const agent = foldsOf(
      buildFocusItems(
        [
          assistant("a1", [
            text("甲"),
            tool("t1", "running", {
              name: "Agent",
              compactParams: "Explore: 查 focusItems 的渲染点",
              parameters: JSON.stringify({
                subagent_type: "Explore",
                description: "查 focusItems 的渲染点",
                prompt: "找一下折叠卡卡头是哪段代码拼出来的",
              }),
            }),
          ]),
        ],
        true,
        true,
      ).items,
    )[0];
    expect(agent.lastToolLabel).toBe("Explore: 查 focusItems 的渲染点");
  });

  it("description 是空串 / 纯空白 / 非字符串时当作没有，退回工具名 + compactParams", () => {
    const labelWith = (description: unknown) =>
      foldsOf(
        buildFocusItems(
          [
            assistant("a1", [
              text("甲"),
              tool("t1", "running", {
                compactParams: "pnpm test",
                parameters: JSON.stringify({
                  command: "pnpm test",
                  description,
                }),
              }),
            ]),
          ],
          true,
          true,
        ).items,
      )[0]?.lastToolLabel;

    expect(labelWith("")).toBe("Bash pnpm test");
    expect(labelWith("  \n\t ")).toBe("Bash pnpm test");
    expect(labelWith(42)).toBe("Bash pnpm test");
    expect(labelWith(null)).toBe("Bash pnpm test");
    expect(labelWith(["跑测试"])).toBe("Bash pnpm test");
  });

  it("description 跨行时压成一行再上卡头", () => {
    const fold = foldsOf(
      buildFocusItems(
        [
          assistant("a1", [
            text("甲"),
            tool("t1", "running", {
              name: "TaskCreate",
              compactParams: "",
              parameters: JSON.stringify({
                subject: "把折叠卡文案改成 description",
                description:
                  "有 description 的工具，进行中卡头只显示 description\n第二段：不要再拼工具名",
              }),
            }),
          ]),
        ],
        true,
        true,
      ).items,
    )[0];

    // 卡头恒为一行：连续空白（含换行）压成一个空格。
    expect(fold.lastToolLabel).toBe(
      "有 description 的工具，进行中卡头只显示 description 第二段：不要再拼工具名",
    );
  });

  it("集外工具（MCP）带 description 也不让位：卡头仍是工具名", () => {
    // 2026-12-08 限缩：允许集只放我们自己声明了「description = 给人看的一句话」
    // 的工具。MCP / 插件工具那个字段是它自己 schema 的字段（常常是工单 / 评论
    // 正文），拿它顶掉 mcp__server__tool 等于丢掉「哪个连接器、哪个动作」这个
    // 唯一稳定的身份 —— 集外一律「工具名 + 摘要」。
    const fold = foldsOf(
      buildFocusItems(
        [
          assistant("a1", [
            text("甲"),
            tool("t1", "running", {
              name: "mcp__github__create_issue",
              compactParams: "",
              parameters: JSON.stringify({
                description: "登录接口 500 的工单正文",
              }),
            }),
          ]),
        ],
        true,
        true,
      ).items,
    )[0];

    expect(fold.lastToolLabel).toBe("mcp__github__create_issue");
  });

  it("已经 end 的调用也只写 description（2026-12-08 口径顺延）", () => {
    // 判据从「只 running」放宽成「已经进入执行阶段」（`running` 或 `end`）：
    // 同一次调用跑完之后卡头文案不变，不再把工具名补回来 —— 那条「描述 → 工具名 +
    // 描述」的跳变正是要消掉的东西（2026-12-08 定案）。
    const foldAt = (stage: "running" | "end") =>
      foldsOf(
        buildFocusItems(
          [
            assistant("a1", [
              text("甲"),
              tool("t1", stage, {
                compactParams: "跑折叠卡相关的 e2e",
                parameters: JSON.stringify({
                  command: "pnpm -F wave-webview run test:e2e",
                  description: "跑折叠卡相关的 e2e",
                }),
              }),
            ]),
          ],
          true,
          true,
        ).items,
      )[0];

    const running = foldAt("running");
    const ended = foldAt("end");
    expect(ended.live).toBe(true);
    expect(ended.lastToolLabel).toBe("跑折叠卡相关的 e2e");
    // 逐字不跳变：跑之中与跑完之后读到的是同一个字符串。
    expect(ended.lastToolLabel).toBe(running.lastToolLabel);
  });

  it("start / streaming 的调用不上卡头文案（判据没被顺手放宽到参数还在流的那几秒）", () => {
    // 这两档参数还没收齐（`compactParams` 还没算出来），卡头退回兜底那句；
    // 同一判据放宽到执行阶段时**不能**把它们也带上 —— 否则「先写工具名、参数到了
    // 再补上」那条 2026-12-15 的抖又回来了。
    for (const stage of ["start", "streaming"] as const) {
      const fold = foldsOf(
        buildFocusItems(
          [
            assistant("a1", [
              text("甲"),
              tool("t1", stage, {
                compactParams: "跑折叠卡相关的 e2e",
                parameters: JSON.stringify({
                  command: "pnpm -F wave-webview run test:e2e",
                  description: "跑折叠卡相关的 e2e",
                }),
              }),
            ]),
          ],
          true,
          true,
        ).items,
      )[0];

      expect(fold.lastToolLabel).toBeUndefined();
      expect(foldLabel(fold)).toBe("正在思考");
    }
  });

  it("parameters 不是 JSON（bash 模式的 ! 命令整串就是命令）时当作没有 description", () => {
    const fold = foldsOf(
      buildFocusItems(
        [
          assistant("a1", [
            text("甲"),
            tool("t1", "running", {
              compactParams: "ls -la",
              parameters: "ls -la",
            }),
          ]),
        ],
        true,
        true,
      ).items,
    )[0];

    expect(fold.lastToolLabel).toBe("Bash ls -la");
  });

  it("Poll 不进卡头，卡头留在上一次非 Poll 的调用上", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "end", { compactParams: "pnpm test" }),
        tool("t2", "running", { name: POLL_TOOL_NAME, compactParams: "2" }),
      ]),
    ];
    const fold = foldsOf(buildFocusItems(messages, true, true).items)[0];

    // `Poll` 是 REPL 异步车道的等待（派发出去的脚本还没回来），卡头写「Poll」
    // 等于什么都没说 —— 留在最近一次非 `Poll` 的调用上（2026-12-15）。
    expect(fold.lastToolLabel).toBe("Bash pnpm test");
  });

  it("卡里一次非 Poll 的调用都没有时退回兜底文案", () => {
    const messages = [
      assistant("a1", [
        text("甲"),
        tool("t1", "running", { name: POLL_TOOL_NAME }),
      ]),
    ];
    const fold = foldsOf(buildFocusItems(messages, true, true).items)[0];

    expect(fold.lastToolLabel).toBeUndefined();
    expect(foldLabel(fold)).toBe("正在思考");
  });

  it("Poll 落在后一条消息里时，卡头回落前一条消息的调用", () => {
    // 卡可以跨消息：判据不在单条消息内，而在这张卡的整段过程里。
    const messages = [
      assistant("a0", [tool("t0", "end", { compactParams: "pnpm test" })]),
      assistant("a1", [tool("t1", "running", { name: POLL_TOOL_NAME })]),
    ];
    const fold = foldsOf(buildFocusItems(messages, true, true).items)[0];

    expect(fold.messages).toHaveLength(2);
    expect(fold.lastToolLabel).toBe("Bash pnpm test");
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

  it("一轮被中间叙述切成两张卡时，进行态那张仍按这一轮的起点计时", () => {
    const messages = [
      {
        ...assistant("a1", [tool("t1", "end"), text("甲")]),
        timestamp: "2025-01-01T00:00:00.000Z",
      },
      {
        ...assistant("a2", [tool("t2", "running"), text("乙")]),
        timestamp: "2025-01-01T00:00:30.000Z",
      },
    ];
    const folds = foldsOf(buildFocusItems(messages, true, true).items);

    // 叙述甲把这一轮切成两张卡：前一张已经结算（不带秒数），进行态是后面那张。
    // 秒数仍按**这一轮**的起点算（取本轮第一条助手消息，不是这张卡的第一段）：
    // 它回答「这一轮跑了多久」。
    expect(folds.map((fold) => fold.live)).toEqual([false, true]);
    expect(folds[1].liveStartedAt).toBe(Date.parse("2025-01-01T00:00:00.000Z"));
  });

  it("被后台通知唤醒的一段重新起算：时长只算唤醒之后", () => {
    const messages = [
      {
        ...assistant("a1", [tool("t1", "end"), text("甲乙丙丁")]),
        timestamp: "2025-01-01T00:00:00.000Z",
      },
      {
        ...assistant("a2", [text("戊己"), tool("t2", "running")]),
        timestamp: "2025-01-01T00:10:00.000Z",
      },
    ];

    // 没有分段信息：整轮口径 —— 唤醒前那一段与等待的十分钟空档都算进来
    // （2026-03 之前的行为）。
    const wholeFolds = foldsOf(buildFocusItems(messages, true, true).items);
    const whole = wholeFolds[wholeFolds.length - 1];
    expect(whole.live).toBe(true);
    expect(whole.liveStartedAt).toBe(Date.parse("2025-01-01T00:00:00.000Z"));

    // 段起点落在第二条消息上（唤醒行带 `startsTurn`，它的 timestamp 就是段起点 ——
    // 由 MessageList 从消息流里读出来传进来）：卡还是同一张 —— 通知不切断这一轮
    // 的分组 —— 但时长从唤醒后的第一条助手消息重新起算。
    const segmentFolds = foldsOf(
      buildFocusItems(
        messages,
        true,
        true,
        undefined,
        undefined,
        undefined,
        Date.parse("2025-01-01T00:10:00.000Z"),
      ).items,
    );
    const segment = segmentFolds[segmentFolds.length - 1];
    expect(segment.key).toBe(whole.key);
    expect(segment.liveStartedAt).toBe(Date.parse("2025-01-01T00:10:00.000Z"));
  });

  it("段起点之后还没有助手消息时，上一段的卡保持结算态（不变回进行态）", () => {
    const messages = [
      assistant("a1", [text("甲乙丙丁"), tool("t1", "running")]),
    ];
    const settled = foldsOf(buildFocusItems(messages, true, false).items)[0];
    // 刚被唤醒、模型还没开口：段起点落在唯一那条助手消息之后，段内为空。
    const woken = foldsOf(
      buildFocusItems(
        messages,
        true,
        true,
        undefined,
        undefined,
        undefined,
        Date.parse("2025-01-01T00:00:30.000Z"),
      ).items,
    )[0];

    // 宿主已经推了 `isStreaming`（新一轮开始），但这一段一个字都还没写：上一段
    // 那张卡仍是结算态 —— 先变进行态、等新块落地再变一次，用户看到的就是「已完结
    // 的卡又动了一下」（2026-12-17 报障）。时长同样不显示。
    expect(woken.key).toBe(settled.key);
    expect(woken.live).toBe(false);
    expect(foldLabel(woken)).toBe(foldLabel(settled));
    expect(woken.liveStartedAt).toBeUndefined();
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

  it("压缩进行中：卡里还没有工具时写「正在压缩」，已有工具就让位", () => {
    // spec ui/focus-view.md 场景 3：压缩是两次请求之间插进来的中间请求，卡头还
    // 没有工具时写「正在思考」会让人以为它还在原来那条路上跑。
    const noTool = [user("u1"), assistant("a1", [reasoning("在想")])];
    const compacting = buildFocusItems(
      noTool,
      true,
      true,
      undefined,
      undefined,
      true,
    );
    expect(foldLabel(foldsOf(compacting.items)[0])).toBe("正在压缩");

    const done = buildFocusItems(
      noTool,
      true,
      true,
      undefined,
      undefined,
      false,
    );
    expect(foldLabel(foldsOf(done.items)[0])).toBe("正在思考");

    // 卡里已经有工具跑过：卡头永远显示本卡最后一个工具，压缩不抢（2026-12-15）。
    const withTool = [user("u1"), assistant("a1", [tool("t1", "running")])];
    const holding = buildFocusItems(
      withTool,
      true,
      true,
      undefined,
      undefined,
      true,
    );
    expect(foldLabel(foldsOf(holding.items)[0])).toBe("Bash");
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
    expect(end?.kind === "foldEnd" && end.label).toBe("Bash");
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

  it("轮中压缩（后面还有工具）：叙述把它切成两张卡，压缩块进后面那张", () => {
    const messages = [
      user("u1"),
      assistant("a1", [tool("t1", "end"), text("甲")]),
      assistant("aC", [compact("摘要")]),
      assistant("a2", [tool("t2", "end"), text("答复")]),
    ];
    const { items } = itemsOf(messages);
    const folds = foldsOf(items);

    // 叙述「甲」自成一行、把这一轮的过程切成两半；压缩块后面还有工具（t2），
    // 所以它按过程算、进后面那张卡，不另起一张卡。
    expect(rows(items)).toEqual([
      "u1",
      "<focus-fold:a1:b0>",
      "a1:b1",
      "<focus-fold:aC:b0>",
      "a2:b1",
    ]);
    expect(folds).toHaveLength(2);
    expect(folds[1].messages.map((message) => message.id)).toEqual([
      "aC:b0",
      "a2:b0",
    ]);
    expect(folds.map((fold) => fold.callCount)).toEqual([1, 1]);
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

    // 卡外文本（叙述甲、末段答复）原样不动；卡内的过程段展开后各自成行。
    expect(rows(items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b1",
      "a2:b0",
      // 收起行是这一组的最后一行；卡外那条轮尾答复排在它后面。
      "foldEnd",
      "a2:b1",
    ]);
    // 卡内的片段带 foldKey（渲染层据此区分卡内行 / 卡外行），卡外文本不带。
    expect(items[3].kind === "message" && items[3].foldKey).toBe(
      "focus-fold:a1:b1",
    );
    expect(items[4].kind === "message" && items[4].foldKey).toBe(
      "focus-fold:a1:b1",
    );
    expect(items[1].kind === "message" && items[1].foldKey).toBeUndefined();
    expect(items[2].kind === "fold" && items[2].key).toBe("focus-fold:a1:b1");
    expect(rowIndexByMessageIndex).toEqual([0, 1, 4]);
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

  it("轮结束不重排：行序列与进行中逐行相同，卡的身份与展开态都延续", () => {
    const messages = [
      user("u1"),
      assistant("a1", [text("甲"), tool("t1", "end"), text("乙")]),
    ];
    const expanded = new Set(["focus-fold:a1:b1"]);
    const live = buildFocusItems(messages, true, true, expanded);
    const settled = buildFocusItems(messages, true, false, expanded);

    // 进行中：叙述甲在卡外、卡是展开态（用户刚点开的就是它）。
    expect(rows(live.items)).toEqual([
      "u1",
      "a1:b0",
      "<focus-fold:a1:b1>",
      "a1:b1",
      "foldEnd",
      "a1:b2",
    ]);
    // 结算后一行都不挪（不合并卡、不把叙述收起来），卡的身份也没变 ⇒ 展开态
    // 延续；唯一的变化是这张卡从进行态切成结算态。
    expect(foldsOf(settled.items)[0].key).toBe("focus-fold:a1:b1");
    expect(rows(settled.items)).toEqual(rows(live.items));
    expect(foldsOf(live.items)[0].live).toBe(true);
    expect(foldsOf(settled.items)[0].live).toBe(false);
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

    // 叙述甲、工具段、末段叙述乙各就各位；乙与 error 收尾行同处一行留在卡外。
    expect(rows(items)).toEqual(["a1:b0", "<focus-fold:a1:b1>", "a1:b2"]);
    expect(items[2].kind === "message" && items[2].message.blocks).toEqual([
      text("乙"),
      notice("error", "已中断"),
    ]);
  });

  it("末段正文刚 finalize、下一块还在路上时这一轮仍在进行中", () => {
    // 真机上这一瞬只有几毫秒：正文块被 finalize 成 end，工具块的通知还没到。
    // 只按形状判「已结束」，最后那张卡会当场切结算文案、下一帧又切回进行态。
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

    expect(rows(items)).toEqual(["u1", "a1:b0", "<focus-fold:a1:b1>", "a1:b2"]);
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

describe("sourceMessageId", () => {
  it("把片段 id 还原成转录里的原消息 id", () => {
    expect(sourceMessageId("msg-abc:b0")).toBe("msg-abc");
    expect(sourceMessageId("a1:b12")).toBe("a1");
  });

  it("本来就不是片段 id 就原样返回（完整转录档位走的都是这条）", () => {
    expect(sourceMessageId("msg-abc")).toBe("msg-abc");
    // 消息 id 里本来就带冒号也不是不可能，只认末尾那段 `:b<数字>`。
    expect(sourceMessageId("msg-a:b")).toBe("msg-a:b");
    expect(sourceMessageId("msg-a:b1c")).toBe("msg-a:b1c");
  });
});
