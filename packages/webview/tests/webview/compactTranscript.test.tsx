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

    // 场景 10：一条圆点都不剩，标识也不染色（状态只由词形表达）。
    expect(document.querySelectorAll(".tool-status-dot")).toHaveLength(0);
    expect(
      document.querySelector(".tool-compact-verb")?.getAttribute("style"),
    ).toBeNull();
    // 场景 10：四类重工具的行首是完成式的动词短语。
    const verbs = [...document.querySelectorAll(".tool-compact-verb")].map(
      (node) => node.textContent,
    );
    expect(verbs).toEqual([
      "运行了命令",
      "写入了文件",
      "编辑了文件",
      "执行了脚本",
    ]);
    // 这一轮全是成功的工具 —— 成功不加任何标记。
    expect(document.querySelector(".tool-compact-status")).toBeNull();
    expect(document.querySelector(".tool-compact-sweep")).toBeNull();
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
    // 第一条重工具就是 bash（DOM 顺序 = 消息顺序）：行首是完成式的动词短语。
    expect(toggle.closest(".tool-block")).toHaveTextContent("运行了命令");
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

    // 场景 10：失败不改词形（仍是完成式）、也不上色 —— 它就是「跑完了，但失败了」。
    const verb = document.querySelector(".tool-compact-verb");
    expect(verb).toHaveTextContent("运行了命令");
    expect(verb?.getAttribute("style")).toBeNull();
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

  it("进行中：词换成进行式，整行文字上一道扫光（没有转圈）", async () => {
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
          // 子代理也有动词表（带 description 的那条行首是那句话，见下面「description」
          // 用例：这里只钉动词形，所以不写 description）。
          MockDataGenerator.createAssistantMessageWithTool(
            "派个子代理去查。",
            "Agent",
            JSON.stringify({ subagent_type: "Explore" }),
          ),
          // 不在动词表里的工具：进行态交给那颗转圈。
          MockDataGenerator.createAssistantMessageWithTool(
            "顺手找一下文件。",
            "Glob",
            JSON.stringify({ pattern: "**/*.ts" }),
          ),
        ],
      });
    });
    setCompactViaHost(true);

    // 场景 10：有动词表的工具换词 —— 进行式，且不上色（没有内联色）。
    const verb = await waitFor(() => {
      const found = document.querySelector(".tool-compact-verb");
      expect(found).toHaveTextContent("正在运行命令");
      return found as HTMLElement;
    });
    expect(verb.getAttribute("style")).toBeNull();
    // 子代理也在动词表里。
    expect(
      [...document.querySelectorAll(".tool-compact-verb")].map(
        (node) => node.textContent,
      ),
    ).toContain("正在派生子代理");
    // 「还在跑」的信号是压在文字上的那道扫光（与 Focus 视图那一行同一套画法），
    // 转圈已经不要了。
    const sweep = verb
      .closest(".tool-block")
      ?.querySelector(".tool-compact-sweep") as HTMLElement | null;
    expect(sweep).not.toBeNull();
    // 扫光只是视觉替身：文字与正文逐字一致（差一个字光带就跑到别的字上了），
    // 且对读屏隐身（否则同一句话读两遍）。
    const host = sweep?.parentElement;
    const visibleText = [...(host?.childNodes ?? [])]
      .filter((node) => node !== sweep)
      .map((node) => node.textContent ?? "")
      .join("");
    expect(sweep?.textContent).toBe(visibleText);
    expect(sweep?.textContent).toMatch(/^正在运行命令 npm/);
    expect(sweep?.getAttribute("aria-hidden")).toBe("true");
    // 进行中的状态对读屏只剩 aria-busy 这一处。
    expect(verb.closest(".tool-block")?.getAttribute("aria-busy")).toBe("true");
    // 还在跑的这行同样折叠，也没有「失败」词。
    expect(
      document
        .querySelector(".tool-fold-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector(".tool-compact-status")).toBeNull();

    // 其余工具（Glob）没有动词表：进行中同样靠那道扫光，整行读出来还是
    // 「工具名 + 参数摘要」。
    const sweeps = [...document.querySelectorAll(".tool-compact-sweep")];
    expect(sweeps).toHaveLength(3);
    // 没有动词表的工具：扫光照抄「工具名 + 参数摘要」整句。
    expect(sweeps[2].textContent).toMatch(/^Glob \S/);
    expect(
      sweeps.every((node) => node.getAttribute("aria-hidden") === "true"),
    ).toBe(true);
    // 三条在跑的行都有状态，同一个档位里也没有第二种标记（转圈已经不要了）。
    expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(3);
  });

  it("带 description 的工具：行首就是那句话，不再补动词", async () => {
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

    // 场景 10：description 本身是一句完整的话 ⇒ 行首只显示那句话，动词让位。
    const heads = await waitFor(() => {
      const found = [...document.querySelectorAll(".tool-compact-verb")].map(
        (node) => node.textContent,
      );
      expect(found).toHaveLength(4);
      return found;
    });
    expect(heads).toEqual([
      "列出项目根目录的文件",
      "Explore: 定位圆点规则",
      "读一个不存在的文件",
      "等一会儿",
    ]);
    // 动词短语一个都不出现（这条规则盖过动词表）。
    const text = container()?.textContent ?? "";
    for (const verb of [
      "运行了命令",
      "正在运行命令",
      "派生了子代理",
      "正在派生子代理",
    ]) {
      expect(text).not.toContain(verb);
    }
    // 状态标记照旧：失败那行一个红词、进行中那行一道扫光（压在句话上）。
    expect(document.querySelectorAll(".tool-compact-status")).toHaveLength(1);
    expect(document.querySelector(".tool-compact-status")).toHaveTextContent(
      "失败",
    );
    const sweeps = [...document.querySelectorAll(".tool-compact-sweep")].map(
      (node) => node.textContent,
    );
    expect(sweeps).toEqual(["等一会儿"]);
    // 没有 description 的习惯不变：没有动词表的工具还是「工具名 + 参数摘要」。
    const rows = [...document.querySelectorAll(".tool-block")];
    const globRow = rows[rows.length - 1];
    expect(globRow).toHaveTextContent("Glob");
    expect(globRow).toHaveTextContent("**/*.ts");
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

    const rows = await waitFor(() => {
      const found = [...document.querySelectorAll(".tool-block--compact")];
      expect(found).toHaveLength(3);
      return found;
    });

    // 流式期：行首什么都不写 —— 工具还没开始跑，写「正在运行命令」是在说它没做的事；
    // 整行就是入参的最后 30 字（与关档时同一个取法）。
    expect(rows[0]).not.toHaveTextContent("正在运行命令");
    expect(rows[0]).not.toHaveTextContent("Bash");
    expect(rows[0].querySelector(".tool-compact-verb")).toBeNull();
    expect(rows[0].querySelector(".compact-params")).toHaveTextContent(
      'run build","description":"跑一次生',
    );
    // 参数闭合、description 齐全也还是同一句规则：这一刻它仍然没开始跑，行首照旧
    // 留空，不能翻回动词、也不能把 JSON 碎片当成「那句话」去顶标题。
    expect(rows[1].querySelector(".tool-compact-verb")).toBeNull();
    expect(rows[1]).not.toHaveTextContent("正在运行命令");
    expect(rows[1]).not.toHaveTextContent("Bash");
    expect(rows[1].querySelector(".compact-params")).toHaveTextContent(
      'int","description":"跑一次 lint"}',
    );
    // 没有动词表的工具也一样：工具名在流式期也一起让位。
    expect(rows[2]).not.toHaveTextContent("Grep");
    expect(rows[2].querySelector(".compact-params")).toHaveTextContent(
      'mingTail","path":"packages/web',
    );
    // 三条都在流：都只有那道扫光（不是另一种标记）。
    expect(document.querySelectorAll(".tool-compact-sweep")).toHaveLength(3);
    // 也没有折叠箭头：这会儿还没有可展开的详情，箭头摆在半截 JSON 后面只会让人
    // 以为点得开。
    expect(rows[0].querySelector(".tool-fold-toggle")).toBeNull();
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
