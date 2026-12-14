import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  renderChatApp,
  screen,
  waitFor,
  act,
  fireEvent,
  sendCommand,
  sendHostMessage,
  setInputText,
  pinMessageListViewport,
  transcriptText,
} from "./test-utils";
import { fixtures } from "wave-webview-fixtures";
import { MockDataGenerator } from "../fixtures/mockData";

/**
 * 聚焦视图（spec ui/focus-view.md）。
 *
 * 断言落在「布局项」上：折叠行的存在、卡内外分别有哪些消息、开关的
 * aria-pressed 与持久化。像素级行高与滚动行为由 tests/virtual/* 覆盖 —— 这里
 * 只钉住「折叠改的是布局，不是消息」，以及开关的定义域。
 */
describe("聚焦视图", () => {
  /**
   * 持久默认值是 settings.json 的 `viewMode`（2026-12-01 从 localStorage
   * 升格），由宿主随 `configurationResponse` 下发 —— 而消息监听是 ChatApp
   * 挂载时装上的，发早了会扔。所以用例先记一个「要写哪一档进页面」，由
   * `renderWith` 在挂载后补发（`undefined` = 不写这个键，缺省档即聚焦视图）。
   */
  let viewModeFromSettings: "focus" | "verbose" | undefined;
  const enableFocusView = () => {
    viewModeFromSettings = "focus";
  };
  /** 显式关掉：设置页那颗开关关闭后写的值（缺省档是 `focus`）。 */
  const disableFocusView = () => {
    viewModeFromSettings = "verbose";
  };

  beforeEach(() => {
    vi.clearAllMocks();
    viewModeFromSettings = undefined;
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  /** 一轮带两次工具调用 + 轮尾答复，后面再跟一轮，用来验证折叠范围。 */
  function conversation() {
    return [
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Write",
        "{}",
        "写入成功",
      ),
      MockDataGenerator.createAssistantMessage("第一轮的答复", "a3"),
      MockDataGenerator.createUserMessage("第二问", "u2"),
      MockDataGenerator.createAssistantMessage("第二轮的答复", "a4"),
    ];
  }

  /** 一条 `SendUserFile` 响应：结果里带一个已落盘的文件（卡片据此渲染）。 */
  function deliveryMessage() {
    const message = MockDataGenerator.createAssistantMessageWithTool(
      "",
      "SendUserFile",
      "{}",
      "已交付",
    );
    const blocks = (message.blocks ?? []).map((block) =>
      block.type === "tool"
        ? {
            ...block,
            data: {
              attachments: [
                {
                  path: join("fake", "project", "report.md"),
                  name: "report.md",
                  kind: "text",
                },
              ],
            },
          }
        : block,
    );
    return { ...message, blocks };
  }

  async function renderWith(
    messages: ReturnType<typeof conversation>,
    options: { streaming?: boolean } = {},
  ) {
    const result = renderChatApp();
    // 空快照也照发：`renderChatApp` 默认把档位钉成 `"verbose"`
    // （`pinVerboseTranscript`），而这里 `undefined` 要表达的是「settings.json
    // 里没有这个键」，那就得把那份默认冲掉。
    const viewMode = viewModeFromSettings;
    act(() => {
      sendCommand("configurationResponse", {
        configurationData: viewMode ? { viewMode } : {},
      });
    });
    // 进行态由宿主的 startStreaming 说了算（真信号）。必须挂在 mount 之后：
    // 消息监听是 ChatApp 挂载时装上的，先发就扔了。
    if (options.streaming) {
      act(() => {
        sendCommand("startStreaming");
      });
    }
    act(() => {
      sendCommand("updateMessages", { messages });
    });
    await waitFor(() =>
      expect(screen.getByTestId("messages-container")).toBeInTheDocument(),
    );
    pinMessageListViewport(screen.getByTestId("messages-container"));
    return result;
  }

  it("缺省档就是聚焦视图：不写 viewMode 也按折叠渲染", async () => {
    await renderWith(conversation());

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
  });

  it("显式 verbose（设置页关掉）：每条消息各占一行，没有任何折叠卡", async () => {
    disableFocusView();
    await renderWith(conversation());

    await waitFor(() => expect(transcriptText()).toContain("第一轮的答复"));
    expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0);
    expect(transcriptText()).toContain("第一问");
  });

  it("开着进页面：这一轮收成一张卡，轮尾答复仍留在卡外", async () => {
    enableFocusView();
    await renderWith(conversation());

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    const fold = screen.getByTestId("focus-fold");
    expect(fold.textContent).toContain("2 次工具调用");
    // 卡外的两问一答（第一轮答复 + 第二轮）照常显示。
    await waitFor(() => expect(transcriptText()).toContain("第一轮的答复"));
    expect(transcriptText()).toContain("第二轮的答复");
    // 卡内活动收起时没有自己的行（只有卡头那一行）。
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0);
  });

  it("这一轮结束时行序列不变：不合并卡、叙述不收起来，只有最后那张卡切结算态", async () => {
    enableFocusView();
    // 同一轮里两段过渡语各带一次工具调用，末尾才是答复。
    const messages = [
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "我先看下文件",
        "Read",
        "{}",
        "ok",
      ),
      MockDataGenerator.createAssistantMessageWithTool(
        "再看下日志",
        "Write",
        "{}",
        "ok",
      ),
      MockDataGenerator.createAssistantMessage("第一轮的答复", "a4"),
    ];
    // 末段答复还在流式输出：形状上这一轮才算「没结束」（另一个信号是宿主推的
    // isStreaming，下面用 startStreaming 给）。
    (messages[3].blocks as { stage?: "streaming" | "end" }[])[0].stage =
      "streaming";
    await renderWith(messages, { streaming: true });

    // 进行中按文本块切分：两段叙述都在卡外，各夹着一张卡。
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(2),
    );
    expect(transcriptText()).toContain("我先看下文件");
    expect(transcriptText()).toContain("再看下日志");

    // 宿主说这一轮结束了 ⇒ 一行都不挪（对齐参考实现）：卡不合并、叙述也不
    // 收起来，唯一的变化是最后那张卡从进行态切成结算文案（spec 场景 2/3）。
    act(() => {
      sendCommand("endStreaming");
    });
    await waitFor(() =>
      expect(
        screen.getAllByTestId("focus-fold-head")[1]?.textContent,
      ).toContain("1 次工具调用"),
    );
    expect(screen.getAllByTestId("focus-fold")).toHaveLength(2);
    expect(transcriptText()).toContain("我先看下文件");
    expect(transcriptText()).toContain("再看下日志");
    expect(transcriptText()).toContain("第一轮的答复");
  });

  it("点卡头展开这一轮，再点收起", async () => {
    enableFocusView();
    await renderWith(conversation());
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    // 展开 = 这一轮的两条活动各自回到虚拟列表（对齐 CC 的行粒度），
    // 不是把整轮塞进卡头那一行里。
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("true");
    // 时间线的两端落在卡内的真实活动上：起笔给第一条卡内行（卡头不画点），
    // 收口给最后一条卡内行（卡外答复不画点，线不能拉到它那里）。
    expect(
      document.querySelector("[data-in-fold].timeline-run--lead"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-in-fold].timeline-run--tail"),
    ).not.toBeNull();

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0),
    );
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("展开的卡末尾有一条「收起」行：点它就收起，焦点交回卡头", async () => {
    enableFocusView();
    await renderWith(conversation());
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    // 只属于展开态：收起时列表里没有这一行。
    expect(screen.queryByTestId("focus-fold-end")).toBeNull();

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );

    const end = screen.getByTestId("focus-fold-end");
    expect(end.textContent).toContain("收起");
    // 与卡头同一条文案（focusItems 的 foldLabel），读屏听得出收的是哪一组。
    expect(
      screen.getByTestId("focus-fold-end-head").getAttribute("aria-label"),
    ).toBe("收起 2 次工具调用");

    // 收起自己那颗按钮下一帧就没了：焦点得落回同一张卡的卡头，不能掉到 body。
    screen.getByTestId("focus-fold-end-head").focus();
    fireEvent.click(screen.getByTestId("focus-fold-end-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("focus-fold-head"),
      ),
    );
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("切到别的对话再切回来，手动展开的卡仍是展开的", async () => {
    // spec 场景 4：展开态活在这一页里、按会话分桶 —— 消息列表是按会话 id 重挂载
    // 的，所以这份状态不能在列表组件里（放进去切一次就全合上了）。参考实现
    // Claude 桌面端也不清（整页一份 rows / groups）。
    enableFocusView();
    const messagesA = conversation();
    const messagesB = [
      MockDataGenerator.createUserMessage("另一问", "b1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "另一个文件",
      ),
      MockDataGenerator.createAssistantMessage("另一轮的答复", "b3"),
    ];
    const boot = (id: string, messages: typeof messagesA) =>
      act(() => {
        sendHostMessage(
          fixtures.setInitialState({
            session: {
              id,
              sessionType: "main",
              workdir: "/fake/project",
              createdAt: new Date(),
              lastActiveAt: new Date(),
              latestTotalTokens: 0,
            },
            messages,
          }),
        );
      });

    await renderWith(messagesA);
    boot("session-a", messagesA);
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );

    // 换到另一条对话：它自己那张卡是收起的（而不是靠 key 撞上看不见）。
    boot("session-b", messagesB);
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0);

    // 切回来：刚才点开的那张卡还开着，不用再点一次。
    boot("session-a", messagesA);
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("true");
  });
  it("卡内只有一条活动时整段竖线关掉（两头都没有可连的对象）", async () => {
    // 一轮只有一次工具调用：展开后卡内就一行，它的上下都没有别的节点。线若照
    // 常画就是从节点往下的一截孤立短线 —— 宁可关掉（与 single run 同一档）。
    enableFocusView();
    await renderWith([
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool("", "Read", "{}", "ok"),
      MockDataGenerator.createAssistantMessage("第一轮的答复", "a3"),
    ]);
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(1),
    );
    expect(
      document.querySelector("[data-in-fold].timeline-run--single"),
    ).not.toBeNull();
    expect(document.querySelector(".timeline-run--lead")).toBeNull();
  });

  it("压缩进行中的临时块折进正在跑的那一轮，卡外不多一行", async () => {
    // spec ui/focus-view.md「压缩块与通知行」：压缩块按过程折叠。还没落地的临时块
    // 同理 —— 它属于这一轮，收起态只看得到卡头，展开才在卡内末尾看到这一行。
    enableFocusView();
    await renderWith(
      [
        MockDataGenerator.createUserMessage("第一问", "u1"),
        MockDataGenerator.createAssistantMessageWithTool(
          "",
          "Read",
          "{}",
          "ok",
        ),
      ],
      { streaming: true },
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    act(() => {
      sendCommand("compactionStateChange", { isCompacting: true });
    });

    // 卡头文案不动：卡里已经有工具跑过，就继续显示它（spec ui/focus-view.md
    // 场景 3，2026-12-15 拍板：卡头永远显示本卡最后一个工具，压缩只做兜底）。
    await waitFor(() =>
      expect(screen.getByTestId("focus-fold-head")).toHaveTextContent("Read"),
    );
    expect(screen.getByTestId("focus-fold-head")).not.toHaveTextContent(
      "正在压缩",
    );

    // 收起态：卡内内容不渲染，「正在压缩对话」不再单独占卡外一行。
    expect(screen.queryByTestId("compaction-hint")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(screen.getByTestId("compaction-hint")).toBeInTheDocument(),
    );
    // 它是卡内的一行：虚拟行带 data-in-fold，与展开卡里的活动行同款（有时间线
    // 节点与左内衬，样式口径见 Message.css）。
    expect(
      screen.getByTestId("compaction-hint").closest("[data-in-fold]"),
    ).not.toBeNull();
  });

  it("空闲时手动压缩没有「正在跑的一轮」，临时块仍留在列表末尾", async () => {
    enableFocusView();
    await renderWith(conversation());
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    act(() => {
      sendCommand("compactionStateChange", { isCompacting: true });
    });

    const hint = screen.getByTestId("compaction-hint");
    expect(hint.closest("[data-in-fold]")).toBeNull();
  });

  it("结算的一轮里只有压缩块：不出折叠卡，直接看到「对话已压缩」", async () => {
    enableFocusView();
    const summary = MockDataGenerator.createAssistantMessage("", "a1");
    summary.blocks = [{ type: "compact", content: "摘要正文" }];
    await renderWith([summary]);

    await waitFor(() => expect(transcriptText()).toContain("对话已压缩"));
    expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0);
  });

  it("轮中压缩落地那一刻不闪一行「对话已压缩」，结算时才落地成行", async () => {
    // 自动压缩落在两次请求之间：块落地时这一轮还在跑、后面还没有过程块。按形状
    // 判它会先自成一行，等模型下一块到了又被吸进卡 —— 用户看到的就是「压缩块闪
    // 一下就没了」（2026-12-09 报障）。轮内先不让它占行。
    enableFocusView();
    const summary = MockDataGenerator.createAssistantMessage("", "aC");
    summary.blocks = [{ type: "compact", content: "摘要正文" }];
    await renderWith(
      [
        MockDataGenerator.createUserMessage("第一问", "u1"),
        MockDataGenerator.createAssistantMessageWithTool(
          "",
          "Read",
          "{}",
          "文件内容",
        ),
        summary,
      ],
      { streaming: true },
    );

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    expect(transcriptText()).not.toContain("对话已压缩");

    // 宿主说这一轮结束了：压缩就是这一轮最后一件事 ⇒ 结算那一帧落到卡外成一列。
    act(() => {
      sendCommand("endStreaming");
    });
    await waitFor(() => expect(transcriptText()).toContain("对话已压缩"));
    expect(screen.getAllByTestId("focus-fold")).toHaveLength(1);
  });

  it("轮尾那条消息里思考与答复并存时，思考收进卡、卡外只留答复", async () => {
    // 真实会话里常见：一条 assistant 消息 blocks = [reasoning, text]。折叠粒度
    // 若按整条消息算，思考就跟着答复一起露在卡外（spec 场景 2 按块切）。
    enableFocusView();
    const tail = MockDataGenerator.createAssistantMessage("重跑还在跑", "a2");
    tail.blocks = [
      {
        type: "reasoning",
        content: "重跑的 agent-sdk 2 pending",
        stage: "end",
      },
      { type: "text", content: "重跑还在跑", stage: "end" },
    ];
    await renderWith([
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      tail,
    ]);

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 卡外只有答复，思考行不在卡外。
    expect(transcriptText()).toContain("重跑还在跑");
    expect(document.querySelectorAll(".reasoning-block")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );
    // 展开卡后思考才出现，且落在卡内那几行里（思考块的正文要再点开，
    // 这里只锚它作为一行已经渲染出来）。
    expect(document.querySelectorAll(".reasoning-block")).toHaveLength(1);
    expect(transcriptText()).toContain("思考");
  });

  it("一轮里上百次工具调用也只收成一行，DOM 行数仍然有界", async () => {
    enableFocusView();
    const messages = [MockDataGenerator.createUserMessage("干一大票", "u1")];
    for (let i = 0; i < 200; i++) {
      messages.push(
        MockDataGenerator.createAssistantMessageWithTool(
          "",
          "Read",
          "{}",
          "ok",
        ),
      );
    }
    // 轮尾答复：这一轮已经结束，卡头才是结算文案。
    messages.push(MockDataGenerator.createAssistantMessage("答复", "a-end"));

    await renderWith(messages);

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    expect(screen.getByTestId("focus-fold").textContent).toContain(
      "200 次工具调用",
    );
    const container = screen.getByTestId("messages-container");
    await waitFor(() =>
      expect(container.querySelectorAll(".virtual-row").length).toBeLessThan(
        50,
      ),
    );
  });

  it("一轮 200 次工具调用展开后，DOM 里仍只有视口内那几行", async () => {
    // 展开不是「把 200 条一次性挂出来」：这一轮变成 201 个虚拟行，仍然只挂
    // 视口内的那几行（对齐 CC 桌面端 —— 展开就是把 step 放回列表）。
    enableFocusView();
    const messages = [MockDataGenerator.createUserMessage("干一大票", "u1")];
    for (let i = 0; i < 200; i++) {
      messages.push(
        MockDataGenerator.createAssistantMessageWithTool(
          "",
          "Read",
          "{}",
          "ok",
        ),
      );
    }
    messages.push(MockDataGenerator.createAssistantMessage("答复", "a-end"));

    await renderWith(messages);
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    const container = screen.getByTestId("messages-container");
    await waitFor(() =>
      expect(container.querySelectorAll(".virtual-row").length).toBeLessThan(
        50,
      ),
    );
    expect(container.querySelectorAll("[data-in-fold]").length).toBeLessThan(
      50,
    );
  });

  it("搜索命中落在被折叠的活动里时，这一轮自动展开并滚到命中", async () => {
    enableFocusView();
    await renderWith([
      MockDataGenerator.createUserMessage("第一问", "u1"),
      // needle 在被折叠的过程块里（工具结果），不是卡外的正文。
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "needle 在这一步",
      ),
      MockDataGenerator.createAssistantMessageWithTool(
        "再看一步",
        "Write",
        "{}",
        "ok",
      ),
      MockDataGenerator.createAssistantMessage("第一轮的答复", "a3"),
    ]);
    // 叙述「再看一步」留在卡外，把两次工具切成各自的一张卡。
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(2),
    );
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0);

    act(() => {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    });
    const input = await screen.findByTestId("transcript-find-input");
    fireEvent.change(input, { target: { value: "needle" } });

    // 命中在被收起的那一轮里：计数照真实消息统计，卡片自己展开让人看见。
    await waitFor(() =>
      expect(screen.getByTestId("transcript-find-count")).toHaveTextContent(
        "1/1",
      ),
    );
    // 含命中的那张卡展开了：卡内活动有了自己的行（虚拟列表里的一行），卡头
    // 也切到 aria-expanded=true。工具结果本身默认收在工具行里，所以这里不断言
    // 屏幕文本含 needle —— 定位到「那张卡开没开」为止。
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-in-fold]").length,
      ).toBeGreaterThan(0),
    );
    expect(
      screen
        .getAllByTestId("focus-fold-head")
        .some((head) => head.getAttribute("aria-expanded") === "true"),
    ).toBe(true);
  });

  it("搜索命中落在轮尾那条消息的思考里时，装思考的那张卡也跟着展开", async () => {
    // 一条消息可以横跨两行：思考进卡、答复留卡外。搜索命中落在思考上时，
    // 若 reveal 只展开「消息坐标指向的那一行」（卡外的答复行），用户跳过去
    // 看到的是答复、思考仍收着 —— 等于没定位到（spec 场景 8）。
    enableFocusView();
    const tail = MockDataGenerator.createAssistantMessage("这一轮的答复", "a2");
    tail.blocks = [
      { type: "reasoning", content: "needle 在思考里", stage: "end" },
      { type: "text", content: "这一轮的答复", stage: "end" },
    ];
    await renderWith([
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      tail,
    ]);
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 起始态：思考收在卡里，卡外只有答复。
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0);
    expect(transcriptText()).toContain("这一轮的答复");

    act(() => {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    });
    const input = await screen.findByTestId("transcript-find-input");
    fireEvent.change(input, { target: { value: "needle" } });

    await waitFor(() =>
      expect(screen.getByTestId("transcript-find-count")).toHaveTextContent(
        "1/1",
      ),
    );
    // 命中在卡内的思考里：这张卡必须自己展开，否则命中的那段文本根本没渲染。
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-in-fold]").length,
      ).toBeGreaterThan(0),
    );
    expect(document.querySelectorAll(".reasoning-block")).toHaveLength(1);
  });

  it("进行中的一轮又长出新消息时，用户展开的卡不会被收回去", async () => {
    enableFocusView();
    const first = [
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool("", "Read", "{}", "ok"),
      MockDataGenerator.createAssistantMessageWithTool("", "Write", "{}"),
    ];
    await renderWith(first, { streaming: true });
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await waitFor(() =>
      expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(2),
    );

    // 同一轮又跑完一次工具：卡的内容变长，但「展开着」这个事实必须留着。
    act(() => {
      sendCommand("updateMessages", {
        messages: [
          ...first,
          MockDataGenerator.createAssistantMessageWithTool(
            "",
            "Bash",
            "{}",
            "ok",
          ),
        ],
      });
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 展开着的那三条活动又各自成行（新长出来的一条也进来了）。
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(3);
    // 这一轮还没结束：卡头保持进行态，说的是**这一卡里最后一个已经开始执行的
    // 调用**（工具名 + 参数摘要，见 spec 场景 3）—— 就是刚长出来的那次；轮内
    // 不出任何计数（避免文案来回抖）。
    const text = screen.getByTestId("focus-fold").textContent ?? "";
    expect(text).toContain("Bash npm install");
    expect(text).not.toContain("次工具调用");
  });

  it("中断的那一轮按已结束处理：宿主说停止后卡头切结算文案", async () => {
    // 复刻用户按 Esc：宿主推 endStreaming，而 SDK 之后**不再补任何消息** ——
    // 末条永远是「文本 + 已结束的失败工具块」。这一轮必须算结束（spec
    // ui/focus-view.md「失败与中断」），卡头从「正在思考」切回结算文案并补上
    // 失败计数。#3159 只看末条形状，这一行会永久停在「正在思考」+ 脉冲点。
    enableFocusView();
    await renderWith(
      [
        MockDataGenerator.createUserMessage("第一问", "u1"),
        MockDataGenerator.createAssistantMessageWithToolError(
          "我先跑个命令",
          "Read",
          "{}",
          "Request was aborted",
        ),
      ],
      { streaming: true },
    );

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 跑着的时候是进行态：卡头说这一卡最后一个已开始执行的调用，且不出计数。
    expect(screen.getByTestId("focus-fold").textContent).toContain("Read");
    expect(screen.getByTestId("focus-fold").textContent).not.toContain(
      "次工具调用",
    );

    act(() => {
      sendCommand("endStreaming");
    });

    await waitFor(() =>
      expect(screen.getByTestId("focus-fold").textContent).toContain(
        "1 次工具调用",
      ),
    );
    const text = screen.getByTestId("focus-fold").textContent ?? "";
    expect(text).not.toMatch(/正在/);
    // 中断时被 finalize 的那次工具调用按失败结算，计数要露出来。
    expect(text).toContain("1 个失败");
  });

  it("设置页改完开关，已挂载的聊天视图立刻跟着折叠（不用刷新）", async () => {
    disableFocusView();
    await renderWith(conversation());
    // 聊天界面上没有入口：顶栏与输入框工具行都不该出现这个开关（2026-11-27
    // 拍板把入口收进设置页）。设置页那一行本身由 settingsGlobal.test.tsx 钉住。
    expect(screen.queryByTestId("focus-view-toggle")).toBeNull();
    expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0);

    // 设置页写的就是 settings.json 的 `viewMode`：宿主回来一份新的
    // `configurationResponse`，已挂载的聊天视图跟着折/展开。
    const setViewMode = (viewMode: "focus" | "verbose") => {
      act(() => {
        sendCommand("configurationResponse", {
          configurationData: { viewMode },
        });
      });
    };

    setViewMode("focus");
    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );

    setViewMode("verbose");
    await waitFor(() =>
      expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0),
    );
  });

  it("远控页的快照漏带 viewMode 时，已开的聚焦档不被冲掉", async () => {
    // 老机器的 `getViewMode` 回 -32601（shim 吞成 undefined），shim 换会话时自己
    // 拼的那份乐观快照也可能不带这个字段。把「没带」当成 `"default"` 写下去，
    // 手机上换一次会话聚焦视图就静默没了。判据落在渲染上：两帧快照之后仍然折叠。
    window.waveRemotePage = true;
    try {
      await renderWith(conversation());
      act(() => {
        sendCommand("setInitialState", {
          messages: conversation(),
          viewMode: "focus",
        });
      });
      await waitFor(() =>
        expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
      );

      act(() => {
        sendCommand("setInitialState", { messages: conversation() });
      });

      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1);
    } finally {
      delete window.waveRemotePage;
    }
  });

  it("这一轮以失败提示收尾时，提示留在卡外原样可见", async () => {
    enableFocusView();
    await renderWith([
      MockDataGenerator.createUserMessage("第一问", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      MockDataGenerator.createErrorMessage("模型报错了"),
    ]);

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 失败提示是「轮尾答复」：不含工具块，按轮尾规则留在卡外。折叠不能把
    // 报错吞进摘要里 —— 用户必须在流里看见这一轮失败了。
    expect(transcriptText()).toContain("模型报错了");
    expect(screen.getByTestId("focus-fold").textContent).toContain(
      "1 次工具调用",
    );
  });

  it("交付的文件卡片不进折叠卡：不展开就能看到、能点", async () => {
    // spec ui/focus-view.md「交付内容」：交付是「结果」不是「过程」。模型交付完
    // 常常就收工，按「末条带工具块就整轮进卡」的老规则，卡片会被折进去 ——
    // 用户既看不见也点不到，交付等于没发生。
    enableFocusView();
    await renderWith([
      MockDataGenerator.createUserMessage("帮我出报告", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      deliveryMessage(),
    ]);

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 卡是收着的，但卡片在卡外：文件名看得见、卡片可点。
    expect(document.querySelectorAll("[data-in-fold]")).toHaveLength(0);
    expect(transcriptText()).toContain("report.md");
    expect(document.querySelectorAll(".delivered-file")).toHaveLength(1);
    // 已交付的那次调用不计入摘要的调用数（卡片已经独立可见）。
    expect(screen.getByTestId("focus-fold").textContent).toContain(
      "1 次工具调用",
    );
  });
  /**
   * `/focus [on|off]`：**本会话**的临时覆盖、不落盘（spec ui/focus-view.md
   * 场景 1 的两层模型）。持久默认值是设置页 / settings.json 的 `viewMode` ——
   * 所以这条命令一个字节都不写回宿主，敲完只影响眼前这段对话。
   */
  describe("`/focus`：本会话的临时覆盖", () => {
    /** 在输入框里敲一条命令并回车（走真实提交路径）。 */
    async function submit(text: string) {
      await setInputText(screen.getByTestId("message-input"), text);
      await act(async () => {
        fireEvent.click(screen.getByTestId("send-btn"));
      });
    }

    it("显式 verbose 时 `/focus on` 当场折叠，命令不进对话、也不写配置", async () => {
      disableFocusView();
      const { vscode } = await renderWith(conversation());
      await waitFor(() => expect(transcriptText()).toContain("第一轮的答复"));
      expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0);

      await submit("/focus on");

      await waitFor(() =>
        expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
      );
      const sent = vscode.postMessage.mock.calls.map(([msg]) => msg);
      expect(sent.filter((msg) => msg.command === "sendMessage")).toHaveLength(
        0,
      );
      expect(
        sent.filter((msg) => msg.command === "updateConfiguration"),
      ).toHaveLength(0);
    });

    it("默认开时 `/focus off` 当场展开", async () => {
      enableFocusView();
      await renderWith(conversation());
      await waitFor(() =>
        expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
      );

      await submit("/focus off");

      await waitFor(() =>
        expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0),
      );
    });

    it("换到别的会话，覆盖即失效，回到 `viewMode` 的默认", async () => {
      const messages = conversation();
      const boot = (id: string) =>
        act(() => {
          sendHostMessage(
            fixtures.setInitialState({
              session: {
                id,
                sessionType: "main",
                workdir: "/fake/project",
                createdAt: new Date(),
                lastActiveAt: new Date(),
                latestTotalTokens: 0,
              },
              messages,
            }),
          );
        });

      disableFocusView();
      await renderWith(messages);
      // 先落在一条会话上：覆盖记在它名下，才算得上「换会话即失效」。
      boot("session-a");
      await submit("/focus on");
      await waitFor(() =>
        expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
      );

      boot("session-b");

      await waitFor(() =>
        expect(screen.queryAllByTestId("focus-fold")).toHaveLength(0),
      );
    });
  });

  it("发现清单不进折叠卡：不展开就看得到这次审查的结论行", async () => {
    // spec ui/focus-view.md「发现清单」：/code-review 的清单是这次审查的结果，
    // 跟交付卡片同档 —— 折进卡里用户只剩下卡头一个计数。
    enableFocusView();
    await renderWith([
      MockDataGenerator.createUserMessage("审一下这段改动", "u1"),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "Read",
        "{}",
        "文件内容",
      ),
      MockDataGenerator.createAssistantMessageWithTool(
        "",
        "ReportFindings",
        "{}",
        "3 findings reported.",
      ),
    ]);

    await waitFor(() =>
      expect(screen.getAllByTestId("focus-fold")).toHaveLength(1),
    );
    // 卡是收着的，但清单那一行在卡外：不展开就看得见。
    expect(transcriptText()).toContain("3 findings reported.");
    // 报告那次调用不计入摘要的调用数。
    expect(screen.getByTestId("focus-fold").textContent).toContain(
      "1 次工具调用",
    );
  });
});
