/**
 * 紧凑转录（spec ui/compact-transcript.md）：实验开关打开后的消息区渲染档位。
 *
 * 开关是**只读**的实验功能（env `WAVE_EXPERIMENTAL_COMPACT_TRANSCRIPT`），webview
 * 自己不读环境：桌面端 / 插件端随 `configurationResponse` 的 `configurationData`
 * 到达，远控页随 `setInitialState` 到达 —— 两条路都在这里钉住。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderChatApp,
  pinMessageListViewport,
  waitFor,
  act,
  sendCommand,
  fireEvent,
} from "./test-utils";
import { MockDataGenerator } from "../fixtures/mockData";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  BASH_TOOL_NAME,
  REPL_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message } from "wave-agent-sdk";

/** 四类重工具各一条 + 一条普通工具（普通工具只丢结果正文、不折叠）。 */
function conversation(): Message[] {
  return [
    MockDataGenerator.createUserMessage("帮我把构建跑一下再改两个文件"),
    MockDataGenerator.createAssistantMessageWithTool(
      "先跑构建。",
      BASH_TOOL_NAME,
      '{"command": "npm run build"}',
      "build ok",
    ),
    MockDataGenerator.createWriteToolMessage(
      "/repo/src/config.json",
      '{"version": "1.0"}',
    ),
    MockDataGenerator.createEditToolMessage(
      "/repo/src/app.ts",
      "const a = 1;",
      "const a = 2;",
    ),
    MockDataGenerator.createAssistantMessageWithTool(
      "再算一个表达式。",
      REPL_TOOL_NAME,
      '{"code": "1 + 1"}',
      "2",
    ),
    MockDataGenerator.createAssistantMessageWithTool(
      "顺手找一下文件。",
      "Glob",
      '{"pattern": "**/*.ts"}',
      "src/app.ts\nsrc/config.ts",
    ),
  ];
}

/** 开关的到达方式之一：桌面端 / 插件端的 `configurationResponse`。 */
function setCompactViaHost(on: boolean) {
  act(() => {
    sendCommand("configurationResponse", {
      configurationData: on ? { compactTranscript: true } : {},
    });
  });
}

const container = () => document.querySelector(".messages-container");

/** 紧凑档每一行的「行首 + 参数摘要」宿主（每个工具块一个）。 */
const rows = () => [
  ...document.querySelectorAll<HTMLElement>(
    ".tool-block--compact .tool-block-text",
  ),
];

/** 这一行读出来的文字（扫光涂在摘要文字本身上，不再有第二份 aria-hidden 的替身）。 */
const rowText = (node: HTMLElement) => node.textContent ?? "";

describe("紧凑转录（实验开关）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("关着的时候就是现状：圆点、bash 输出、普通工具结果正文都在", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", { messages: conversation() });
    });

    await waitFor(() => {
      expect(document.querySelectorAll(".tool-block").length).toBeGreaterThan(
        0,
      );
    });

    expect(container()?.getAttribute("data-compact-transcript")).toBeNull();
    // 节点圆点在、状态色由它承载（场景 1：关闭 = 现状）。
    expect(
      document.querySelectorAll(".tool-status-dot").length,
    ).toBeGreaterThan(0);
    // bash 的输入输出卡、普通工具的结果正文照旧铺开。
    expect(document.querySelector(".bash-command-output")).toHaveTextContent(
      "build ok",
    );
    const rawResults = [...document.querySelectorAll(".result-raw")].map(
      (node) => node.textContent,
    );
    expect(rawResults.join("\n")).toContain("src/app.ts");
    // 没有任何折叠箭头（四类重工具这时候只有「展开」这一层不存在）。
    expect(document.querySelectorAll(".tool-fold-toggle")).toHaveLength(0);
  });

  it("打开之后：只留工具行 —— 没有圆点、四类工具折叠、普通工具不铺结果", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", { messages: conversation() });
    });
    setCompactViaHost(true);

    await waitFor(() => {
      expect(container()?.getAttribute("data-compact-transcript")).toBe("true");
    });

    // 场景 10：一条圆点都不剩，行首也不染色（状态交给扫光与行尾那个红词）。
    expect(document.querySelectorAll(".tool-status-dot")).toHaveLength(0);
    // 场景 10：行首一律是工具名，后面跟一个空格和参数摘要。
    expect(rows().map(rowText)).toEqual([
      "Bash npm install",
      "Write /repo/src/config.json",
      "Edit /repo/src/app.ts",
      "REPL repl",
      "Glob glob",
    ]);
    // 这一轮全是成功的工具 —— 成功不加任何标记。
    expect(document.querySelector(".tool-compact-status")).toBeNull();
    expect(document.querySelector(".compact-params--live")).toBeNull();
    // 场景 3：四类重工具后面紧跟一颗折叠箭头（普通工具没有 —— 它没有可展开的详情）。
    expect(document.querySelectorAll(".tool-fold-toggle")).toHaveLength(4);
    // 场景 4：折叠态不画详情（bash 卡片 / 写入预览 / diff 都不在）。
    expect(document.querySelector(".bash-command-unified")).toBeNull();
    expect(document.querySelector(".write-tool-preview")).toBeNull();
    expect(document.querySelector(".file-tool-header")).toBeNull();
    // 场景 8：其余工具的结果正文不再铺开，只留工具行。
    expect(document.querySelector(".result-raw")).toBeNull();
  });

  it("点箭头展开：显示现有的渲染，再点一次收起", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", { messages: conversation() });
    });
    setCompactViaHost(true);

    const toggle = await waitFor(() => {
      const found = document.querySelector(".tool-fold-toggle");
      expect(found).not.toBeNull();
      return found as HTMLButtonElement;
    });
    // 第一条重工具就是 bash（DOM 顺序 = 消息顺序）：行首是「工具名 + 参数摘要」。
    expect(toggle.closest(".tool-block")).toHaveTextContent("Bash npm install");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);

    await waitFor(() => {
      // 场景 5：展开态就是「目前的渲染逻辑」—— bash 的命令卡与输出回来了。
      expect(document.querySelector(".bash-command-output")).toHaveTextContent(
        "build ok",
      );
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      toggle.querySelector(".tool-fold-chevron")?.getAttribute("class"),
    ).toContain("expanded");
    // 展开只影响这一条：别的重工具仍然折叠。
    expect(document.querySelector(".write-tool-preview")).toBeNull();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(document.querySelector(".bash-command-unified")).toBeNull();
    });
  });

  it("失败也不展开：行尾一个红色「失败」，错误块点开才看", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          MockDataGenerator.createAssistantMessageWithToolError(
            "跑构建。",
            BASH_TOOL_NAME,
            JSON.stringify({ command: "npm run build" }),
            "exit code 1",
          ),
        ],
      });
    });
    setCompactViaHost(true);

    // 场景 10：失败不给行首加任何标记 —— 它就是「跑完了，但失败了」。
    expect(rows()[0]).toHaveTextContent("Bash npm install");
    expect(rows()[0].getAttribute("style")).toBeNull();
    // 场景 10：失败的唯一表现是参数摘要之后那个红词（色值沿用失败圆点那一档）。
    const status = await waitFor(() => {
      const found = document.querySelector(".tool-compact-status");
      expect(found).toHaveTextContent("失败");
      return found as HTMLElement;
    });
    expect(status.getAttribute("style")).toContain("--cc-state-failed");

    // 场景 7：失败仍然折叠，错误块不自己摊出来。
    const toggle = document.querySelector(".tool-fold-toggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".tool-error")).toBeNull();

    fireEvent.click(toggle as HTMLButtonElement);
    await waitFor(() => {
      expect(document.querySelector(".tool-error")).toHaveTextContent(
        "exit code 1",
      );
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  });

  it("进行中：行首不换词，整行文字上一道扫光（没有转圈）", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          // 不给 result ⇒ stage 停在 running。
          MockDataGenerator.createAssistantMessageWithTool(
            "跑构建。",
            BASH_TOOL_NAME,
            JSON.stringify({ command: "npm run build" }),
          ),
          MockDataGenerator.createAssistantMessageWithTool(
            "派个子代理去查。",
            "Agent",
            JSON.stringify({ subagent_type: "Explore" }),
          ),
          // 普通工具：行首同样是工具名。
          MockDataGenerator.createAssistantMessageWithTool(
            "顺手找一下文件。",
            "Glob",
            JSON.stringify({ pattern: "**/*.ts" }),
          ),
        ],
      });
    });
    setCompactViaHost(true);

    // 场景 10：进行中也不换词 —— 行首仍是「工具名 + 参数摘要」，且不上色。
    const row = await waitFor(() => {
      const found = rows()[0];
      expect(found).toHaveTextContent("Bash npm install");
      return found;
    });
    expect(row.getAttribute("style")).toBeNull();
    // 子代理同样：工具名 + 摘要，没有动词。
    expect(rows().map(rowText)).toContain("Agent agent");
    // 「还在跑」的信号是那道扫光，转圈已经不要了；亮带涂在**参数摘要**这段字上
    // （同一个元素，不再盖一层替身 —— 替身的行框对不齐，光扫过去字会往下沉），
    // 工具名那半不上扫光。
    const live = row.querySelector(".compact-params--live");
    expect(live).not.toBeNull();
    expect(live).toHaveTextContent("npm install");
    // 扫光不额外造一份文字：读屏念到的还是那段摘要，一遍。
    expect(row.querySelectorAll(".compact-params").length).toBe(1);
    expect(row.querySelector(".compact-params .live-sweep")).toBeNull();
    // 进行中的状态对读屏只剩 aria-busy 这一处。
    expect(row.closest(".tool-block")?.getAttribute("aria-busy")).toBe("true");
    // 还在跑的这行同样折叠，也没有「失败」词。
    expect(
      document
        .querySelector(".tool-fold-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector(".tool-compact-status")).toBeNull();

    // 其余工具（Glob）同样：进行中靠那道扫光，行首仍是工具名。
    const liveParams = [...document.querySelectorAll(".compact-params--live")];
    expect(liveParams).toHaveLength(3);
    // 每一道光都只压自己那行的参数摘要（Glob 是 fixture 给的那个摘要）。
    expect(liveParams.map((node) => node.textContent)).toEqual([
      "npm install",
      "agent",
      "glob",
    ]);
    // 行首那半截工具名不在扫光里。
    expect(
      liveParams.every((node) => !node.textContent?.includes("Bash")),
    ).toBe(true);
    // 三条在跑的行都有状态，同一个档位里也没有第二种标记（转圈已经不要了）。
    expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(3);
  });

  it("扫光只属于 running：参数还在流、以及 start 都不扫", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    const staged = (
      compactParams: string,
      stage: "streaming" | "start" | "running" | "end",
      name: string = BASH_TOOL_NAME,
      parameters: string = "{}",
    ) => ({
      type: "tool" as const,
      id: `stage-${stage}`,
      name,
      parameters,
      compactParams,
      stage,
      success: stage === "end" ? true : undefined,
      result: stage === "end" ? "ok" : undefined,
    });

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          {
            id: "msg_stage",
            role: "assistant",
            timestamp: "2024-01-01T00:00:00.000Z",
            blocks: [
              // 参数还在流：只有入参尾巴。
              staged(
                '{"command":"npm run bui',
                "streaming",
                BASH_TOOL_NAME,
                '{"command":"npm run bui',
              ),
              // 调用已定、还没真正开跑：行首已是工具名，但不扫光。
              staged("npm run start", "start"),
              // 真正在跑：这一行才有那道高光。
              staged("npm run build", "running"),
              // 跑完：什么都不加。
              staged("**/*.ts", "end", "Glob"),
            ],
          },
        ] as unknown as Message[],
      });
    });
    setCompactViaHost(true);

    await waitFor(() => {
      expect(rows()).toHaveLength(4);
    });
    const live = [...document.querySelectorAll(".compact-params--live")];
    // 四行里只有 stage: "running" 那一行有光。
    expect(live).toHaveLength(1);
    expect(live[0]).toHaveTextContent("npm run build");
    // 流式那行读不到工具名（只有尾巴），start 那行有工具名但同样没有光。
    expect(rows()[0]).not.toHaveTextContent(BASH_TOOL_NAME);
    expect(rows()[1]).toHaveTextContent("Bash npm run start");
    expect(rows()[1].querySelector(".compact-params--live")).toBeNull();
    // 「还在跑」对读屏仍在：streaming / start / running 三行都带 aria-busy。
    expect(
      rows().filter(
        (row) =>
          row.closest(".tool-block")?.getAttribute("aria-busy") === "true",
      ),
    ).toHaveLength(3);
  });

  it("带 description 的工具：行首是工具名 + 那句话", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    // 照 SDK 的产出摆块：`compactParams` 就是摘要（Bash 是那句 description，Agent 是
    // 「子代理类型: 那句话」），入参里同时留着 description。
    let seq = 0;
    const block = (
      name: string,
      parameters: Record<string, unknown>,
      compactParams: string,
      extra: Partial<{ success: boolean; error: string; stage: "running" }>,
    ) => ({
      type: "tool" as const,
      name,
      parameters: JSON.stringify(parameters),
      compactParams,
      result: extra.stage === "running" ? undefined : "ok",
      stage: extra.stage ?? ("end" as const),
      success: extra.stage === "running" ? undefined : extra.success,
      error: extra.error,
      id: `desc-${seq++}`,
    });

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          {
            id: "msg_description",
            role: "assistant",
            timestamp: "2024-01-01T00:00:00.000Z",
            blocks: [
              block(
                BASH_TOOL_NAME,
                { command: "ls", description: "列出项目根目录的文件" },
                "列出项目根目录的文件",
                { success: true },
              ),
              block(
                "Agent",
                { subagent_type: "Explore", description: "定位圆点规则" },
                "Explore: 定位圆点规则",
                { success: true },
              ),
              block(
                BASH_TOOL_NAME,
                { command: "cat nope", description: "读一个不存在的文件" },
                "读一个不存在的文件",
                { success: false, error: "exit code 1" },
              ),
              block(
                BASH_TOOL_NAME,
                { command: "sleep 5", description: "等一会儿" },
                "等一会儿",
                { stage: "running" },
              ),
              // 没有动词表的工具：行首的工具名是它唯一的身份，不能被摘要顶掉。
              block(
                "Glob",
                { pattern: "**/*.ts", description: "找出所有 ts 文件" },
                "**/*.ts",
                { success: true },
              ),
            ],
          },
        ] as unknown as Message[],
      });
    });
    setCompactViaHost(true);

    // 场景 10：行首是工具名，摘要照旧跟在后面 —— Bash / Agent 的摘要生成器在带
    // description 时直接用那句话，所以读成「Bash 列出项目根目录的文件」。
    const heads = await waitFor(() => {
      const found = rows().map(rowText);
      expect(found).toHaveLength(5);
      return found;
    });
    expect(heads).toEqual([
      "Bash 列出项目根目录的文件",
      "Agent Explore: 定位圆点规则",
      "Bash 读一个不存在的文件",
      "Bash 等一会儿",
      "Glob **/*.ts",
    ]);
    // 任何动词短语都不出现（动词表已经删了）。
    const text = container()?.textContent ?? "";
    for (const verb of [
      "运行了命令",
      "正在运行命令",
      "派生了子代理",
      "正在派生子代理",
      "编辑了文件",
      "写入了文件",
    ]) {
      expect(text).not.toContain(verb);
    }
    // 状态标记照旧：失败那行一个红词、进行中那行一道扫光（压在句话上）。
    expect(document.querySelectorAll(".tool-compact-status")).toHaveLength(1);
    expect(document.querySelector(".tool-compact-status")).toHaveTextContent(
      "失败",
    );
    const liveParams = [
      ...document.querySelectorAll(".compact-params--live"),
    ].map((node) => node.textContent);
    expect(liveParams).toEqual(["等一会儿"]);
    // 普通工具同一条规则：工具名 + 参数摘要。
    expect(rows()[4]).toHaveTextContent("Glob");
    expect(rows()[4]).toHaveTextContent("**/*.ts");
  });

  it("参数还在流：行首不写动词也不写工具名，整行就是入参的最后 30 字", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    const partial = '{"command":"npm run build","description":"跑一次生';
    const closed = '{"command":"npm run lint","description":"跑一次 lint"}';

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          {
            id: "msg_streaming",
            role: "assistant",
            timestamp: "2024-01-01T00:00:00.000Z",
            blocks: [
              // 半截 JSON：读不出 description
              {
                type: "tool",
                name: BASH_TOOL_NAME,
                parameters: partial,
                compactParams: "",
                stage: "streaming",
                id: "s1",
              },
              // 参数已闭合、description 齐全（流水末尾那一帧）——「还在流」这条规则
              // 盖过 description：这一刻工具仍然没开始跑。
              {
                type: "tool",
                name: BASH_TOOL_NAME,
                parameters: closed,
                compactParams: "跑一次 lint",
                stage: "streaming",
                id: "s2",
              },
              // 没有 description 的工具
              {
                type: "tool",
                name: "Grep",
                parameters: '{"pattern":"streamingTail","path":"packages/web',
                compactParams: "",
                stage: "streaming",
                id: "s3",
              },
            ],
          },
        ] as unknown as Message[],
      });
    });
    setCompactViaHost(true);

    const streamRows = await waitFor(() => {
      const found = [...document.querySelectorAll(".tool-block--compact")];
      expect(found).toHaveLength(3);
      return found;
    });

    // 流式期：行首什么都不写 —— 工具还没开始跑（用户 2026-12-04 定：流式期不显示
    // 动词、也不显示工具名）；整行就是入参的最后 30 字（与关档时同一个取法）。
    expect(streamRows[0]).not.toHaveTextContent("Bash");
    expect(streamRows[0].querySelector(".compact-params")).toHaveTextContent(
      'run build","description":"跑一次生',
    );
    // 参数闭合、description 齐全也还是同一句规则：这一刻它仍然没开始跑，行首照旧
    // 留空，不能翻回工具名、也不能把 JSON 碎片当成「那句话」去顶标题。
    expect(streamRows[1]).not.toHaveTextContent("Bash");
    expect(streamRows[1].querySelector(".compact-params")).toHaveTextContent(
      'int","description":"跑一次 lint"}',
    );
    // 普通工具也一样：工具名在流式期也一起让位。
    expect(streamRows[2]).not.toHaveTextContent("Grep");
    expect(streamRows[2].querySelector(".compact-params")).toHaveTextContent(
      'mingTail","path":"packages/web',
    );
    // 参数还在流的那几帧不上扫光（那截 JSON 自己在长就是进度；扫光只属于
    // 「参数到齐、工具开始跑」之后的 start / running 两段），也不放别的标记。
    expect(document.querySelectorAll(".compact-params--live")).toHaveLength(0);
    expect(document.querySelectorAll(".live-sweep")).toHaveLength(0);
    expect(document.querySelectorAll(".tool-compact-status")).toHaveLength(0);
    // 也没有折叠箭头：这会儿还没有可展开的详情，箭头摆在半截 JSON 后面只会让人
    // 以为点得开。
    expect(streamRows[0].querySelector(".tool-fold-toggle")).toBeNull();
    expect(document.querySelectorAll(".tool-fold-toggle")).toHaveLength(0);
  });

  it("交互产物照旧渲染（AskUserQuestion 的问答不是「结果正文」）", async () => {
    const { container: root } = renderChatApp();
    pinMessageListViewport(root);

    act(() => {
      sendCommand("updateMessages", {
        messages: [
          {
            id: "msg_ask_compact",
            role: "assistant",
            timestamp: "2024-01-01T00:00:00.000Z",
            blocks: [
              {
                type: "tool",
                name: ASK_USER_QUESTION_TOOL_NAME,
                stage: "end",
                result: JSON.stringify({ answers: { 选哪个: "第二个" } }),
              },
            ],
          },
        ],
      });
    });
    setCompactViaHost(true);

    await waitFor(() => {
      expect(document.querySelector(".ask-user-result-a")).toHaveTextContent(
        "第二个",
      );
    });
  });

  it("远控页随快照到达：带了就生效，漏带不把已开的档冲掉", async () => {
    window.waveRemotePage = true;
    try {
      const { container: root } = renderChatApp();
      pinMessageListViewport(root);

      act(() => {
        sendCommand("setInitialState", {
          messages: conversation(),
          compactTranscript: true,
        });
      });
      await waitFor(() => {
        expect(container()?.getAttribute("data-compact-transcript")).toBe(
          "true",
        );
      });

      // shim 换会话那份乐观快照、老机器的 `-32601` 都不带这个字段：漏带只说明
      // 「这份快照没带上」，不能当成「关」。
      act(() => {
        sendCommand("setInitialState", { messages: conversation() });
      });
      await waitFor(() => {
        expect(container()?.getAttribute("data-compact-transcript")).toBe(
          "true",
        );
      });
    } finally {
      delete (window as { waveRemotePage?: boolean }).waveRemotePage;
    }
  });
});
