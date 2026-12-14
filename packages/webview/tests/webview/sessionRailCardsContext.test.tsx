import { describe, expect, it, vi } from "vitest";
import type { ContextBreakdown, ContextCategory } from "wave-agent-sdk/types";
import { fireEvent, render, screen, within } from "./test-utils";
import { ContextCard } from "../../src/components/sessionRailCards/ContextCard";

/**
 * 对话信息栏「上下文」卡的展示口径（spec desktop-session-rail.md「列里的一张卡」
 * 与「上下文卡里直接看构成、就地压缩」场景 77–82）。
 *
 * 这一层只钉「给了数之后用户看到的字」：卡头的百分比文字、tokens 的紧凑写法、
 * 分段条与图例的行数与折行、压缩按钮的回调、空数据整卡不出现。数据从哪
 * 来（推送的用量快照、另取的构成报告）、卡片挂在哪里由接入方（ChatApp）负责，不在
 * 这一层。
 */

/** 一份构成报告：三段 used + buffer/free，数字取到好读的百分比。 */
function breakdownWith(categories: ContextCategory[]): ContextBreakdown {
  return {
    model: "test-model",
    contextWindow: 200000,
    autoCompactThreshold: 167000,
    maxOutputTokens: 8000,
    usedTokens: 28000,
    measured: true,
    usedPercent: 14,
    categories,
    mcpTools: [],
    systemTools: [],
    skills: [],
    agents: [],
    memoryFiles: [],
    errors: [],
  };
}

function category(
  id: ContextCategory["id"],
  kind: ContextCategory["kind"],
  tokens: number,
): ContextCategory {
  return { id, kind, name: id, tokens };
}

describe("上下文卡", () => {
  it("卡头写百分比、正文是那条用量条（不画第二枚用量指示器）", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    const card = screen.getByTestId("session-rail-card-context");
    expect(within(card).getByText("上下文")).toBeInTheDocument();
    expect(card).toHaveTextContent("42%");

    // 卡头不再有第二枚用量指示器：正文那条说的就是同一个数，卡头再画一枚只是
    // 把 42% 表达两遍（曾经照 CC 在卡头配过一枚迷你胶囊，已删）。
    expect(screen.queryByTestId("session-rail-context-pill-fill")).toBeNull();

    // 没有构成报告时用量条是「按百分比撑宽的 div」那一档，不是 svg 环。
    const meter = screen.getByRole("progressbar");
    expect(meter).toHaveAttribute("aria-valuenow", "42");
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("42%");
  });

  it("卡头数字行右端写紧凑写法而不是千分位（场景 82）", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    // 12.3k / 200k —— 千分位（12,345 / 200,000）留给 /context 浮层那份精确读数。
    expect(screen.getByTestId("session-rail-context-tokens")).toHaveTextContent(
      "12.3k / 200k",
    );
  });

  it("卡头是两行：数字行在卡头、正文不再重复同一个数（场景 7）", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    const card = screen.getByTestId("session-rail-card-context");
    // 第二行：左百分比、右已用 / 窗口，两段同一行（两端对齐由 CSS 兜）。
    const detail = card.querySelector(".session-rail-card-detail");
    expect(
      detail?.querySelector(".session-rail-context-summary"),
    ).toHaveTextContent("42% 已用");
    expect(
      detail?.querySelector(".session-rail-context-tokens"),
    ).toHaveTextContent("12.3k / 200k");
    // 数字行在卡头、不在正文里 —— 正文不重复同一个数。
    expect(
      card.querySelector(
        ".session-rail-card-body .session-rail-context-summary",
      ),
    ).toBeNull();
    expect(
      card.querySelector(
        ".session-rail-card-body .session-rail-context-tokens",
      ),
    ).toBeNull();
  });

  it("折叠后正文与第二行数字一起收掉，但摘要仍写百分比（场景 6 整列口径、场景 7）", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    const card = screen.getByTestId("session-rail-card-context");
    const summary = card.querySelector<HTMLElement>(
      ".session-rail-card-summary",
    )!;
    // 展开态摘要只占位（visibility 由卡壳统一管），字不显形 —— 那个数此刻由第二行
    // 数字行承担。
    expect(getComputedStyle(summary).visibility).toBe("hidden");
    expect(summary).toHaveTextContent("42% 已用");

    fireEvent.click(
      card.querySelector(".session-rail-card-toggle") as HTMLElement,
    );

    // 正文与卡头第二行（百分比 + tokens）一起收掉。
    expect(card.querySelector(".session-rail-card-body")).toBeNull();
    expect(card.querySelector(".session-rail-card-detail")).toBeNull();
    expect(screen.queryByTestId("session-rail-context-tokens")).toBeNull();
    // 但卡收起后右上角那截摘要显形 —— 它是这张卡此刻唯一还看得见的数，只写百分比，
    // 不带已用 / 窗口（280 宽里两截挤不下，CC 的 rollup 也只画百分比）。
    expect(getComputedStyle(summary).visibility).toBe("visible");
    expect(summary).toHaveTextContent("42% 已用");
    expect(summary).not.toHaveTextContent("12.3k");
  });

  it("75/90 分档的着色在折叠态摘要里也成立（场景 15）", () => {
    render(
      <ContextCard
        usedPercent={92}
        usedTokens={184000}
        windowTokens={200000}
      />,
    );

    const summary = screen
      .getByTestId("session-rail-card-context")
      .querySelector(
        ".session-rail-card-summary .session-rail-context-summary",
      )!;
    expect(summary.className).toContain("is-danger");
    expect(summary).toHaveTextContent("92% 已用");
  });

  it("用量还没推过来时卡片仍在：卡头不写百分比，正文只留一行灰字（场景 46）", () => {
    // 这张卡回答的是「这条会话还有多少空间」，那个问题在拿到第一个数之前也存在 ——
    // 所以不是整卡不渲染，而是换一句话说（空会话看不到它，是整列在新对话页不出现）。
    render(<ContextCard usedTokens={12345} />);

    const card = screen.getByTestId("session-rail-card-context");
    expect(within(card).getByText("上下文")).toBeInTheDocument();
    expect(card).not.toHaveTextContent("%");
    expect(screen.queryByTestId("session-rail-context-meter")).toBeNull();
    // 卡头第二条数字行整行不渲染（连右端的 tokens 一起走），不是「只留左端」。
    expect(card.querySelector(".session-rail-card-detail")).toBeNull();
    expect(screen.queryByTestId("session-rail-context-tokens")).toBeNull();
    expect(screen.queryByTestId("session-rail-context-legend")).toBeNull();
    expect(screen.getByTestId("session-rail-context-hint")).toHaveTextContent(
      "发送一条消息后显示用量。",
    );
  });

  it("压缩刚收尾推来 0 时不消失，也不画「0% 已用」，且不挂「压缩对话」（场景 46/88）", () => {
    // 宿主在压缩刚结束时推的是 0（SDK 用它表达「还没有实测用量」），照数字画是一张
    // 「0%」的假卡；整卡撤掉又是「压缩期间卡消失几秒再回来、下面几张卡跟着跳一次」
    // （2026-12-02 现场反馈）。两头都不对，所以留卡换文案。
    render(<ContextCard usedPercent={0} usedTokens={0} onCompact={() => {}} />);

    const card = screen.getByTestId("session-rail-card-context");
    expect(card).not.toHaveTextContent("0%");
    expect(screen.queryByTestId("session-rail-context-meter")).toBeNull();
    expect(screen.queryByTestId("session-rail-context-compact")).toBeNull();
    expect(screen.getByTestId("session-rail-context-hint")).toBeInTheDocument();
  });

  it("那一轮还在跑时灰字说「下一次响应后显示新的用量。」（场景 46）", () => {
    // 百分比是实时推的（每完成一次模型请求就一份），压缩收尾后缺的只是「下一次请求
    // 的用量」—— 所以这一档不说「等本轮结束」，那是构成报告那条的口径。
    render(<ContextCard usedPercent={0} turnRunning />);

    expect(screen.getByTestId("session-rail-context-hint")).toHaveTextContent(
      "下一次响应后显示新的用量。",
    );
    expect(
      screen.getByTestId("session-rail-context-hint"),
    ).not.toHaveTextContent("本轮结束");
  });

  it("百分比取整并夹在 0–100 之间（卡头文字与用量条同一个数）", () => {
    const { unmount } = render(<ContextCard usedPercent={12.6} />);
    expect(screen.getByTestId("session-rail-card-context")).toHaveTextContent(
      "13%",
    );
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("13%");
    unmount();

    render(<ContextCard usedPercent={150} />);
    expect(screen.getByTestId("session-rail-card-context")).toHaveTextContent(
      "100%",
    );
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("100%");
  });

  it("卡头只有折叠箭头，卡里没有第二个通往明细的入口（场景 84）", () => {
    // 上下文卡的明细不是一个右侧面板：卡头那颗箭头按下去开的是输入框上方的浮层，
    // 与折叠箭头同族并排、落点却不同 —— 照着折叠去点会被浮层挡住（2026-12-01 现场
    // 反馈）。卡里也不另放「完整明细」：CC 桌面端的 rail 卡底只有「压缩对话」（同日
    // 裁定「CC 没有我们也不要有」），逐条清单从用量环 / `/context` 进。
    // 用量取过半（62%）：卡底那一行才会出现（场景 25）。
    render(<ContextCard usedPercent={62} onCompact={() => {}} />);

    const card = screen.getByTestId("session-rail-card-context");
    expect(
      within(card).queryByRole("button", { name: "打开面板" }),
    ).not.toBeInTheDocument();
    // 折叠开关照旧在：卡头唯一那颗箭头。
    expect(card.querySelector(".session-rail-card-toggle")).not.toBeNull();
    expect(
      within(card).queryByRole("button", { name: "完整明细" }),
    ).not.toBeInTheDocument();
    // 卡底只剩「压缩对话」。
    expect(
      screen.getByTestId("session-rail-context-compact"),
    ).toBeInTheDocument();
  });

  it("缺 tokens / window（老宿主只发 percent）时数字行只剩百分比那一端", () => {
    // 向后兼容的那一档：老宿主、以及只有百分比的用量重放，都给不出 tokens。
    // 缺字段是「这一份没说」，不是 0 —— 右端不出现，也不写「0 / 0」。
    render(<ContextCard usedPercent={42} />);

    const card = screen.getByTestId("session-rail-card-context");
    expect(card).toHaveTextContent("42%");
    expect(screen.queryByTestId("session-rail-context-tokens")).toBeNull();
  });

  it("有构成报告时分段条按分类切段，图例每行给色块+名称+tokens+百分比（场景 77）", () => {
    const breakdown = breakdownWith([
      category("systemPrompt", "used", 6000),
      category("messages", "used", 20000),
      category("skills", "used", 2000),
      category("buffer", "buffer", 20000),
      category("free", "free", 152000),
    ]);
    const { container } = render(
      <ContextCard
        usedPercent={14}
        usedTokens={28000}
        windowTokens={200000}
        breakdown={breakdown}
      />,
    );

    // 分段条：一类一段（不再是单色条），按分类取色。
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(
      container.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(5);

    // 图例里 used 按体积降序（列里关心「谁最大」），buffer / free 恒排最后。
    const names = Array.from(
      container.querySelectorAll(".session-rail-context-legend-name"),
    ).map((node) => node.textContent);
    expect(names).toEqual([
      "对话消息",
      "系统提示词",
      "技能",
      "自动压缩预留",
      "剩余空间",
    ]);

    const messages = screen.getByTestId(
      "session-rail-context-category-messages",
    );
    expect(messages).toHaveTextContent("对话消息");
    expect(messages).toHaveTextContent("20k");
    expect(messages).toHaveTextContent("10.0%");
    // buffer / free 不占对话可用量：百分比列给「—」（与浮层同一口径）。
    expect(
      screen.getByTestId("session-rail-context-category-free"),
    ).toHaveTextContent("—");
  });

  it("used 分类多于 6 项时折成前 5 项 + 「其他（N 项）」（场景 77）", () => {
    const breakdown = breakdownWith([
      category("systemPrompt", "used", 1000),
      category("systemTools", "used", 1000),
      category("mcpTools", "used", 1000),
      category("memory", "used", 1000),
      category("skills", "used", 1000),
      category("agents", "used", 1000),
      category("messages", "used", 1000),
    ]);
    const { container } = render(
      <ContextCard usedPercent={14} breakdown={breakdown} />,
    );

    expect(
      container.querySelectorAll(".session-rail-context-legend-row"),
    ).toHaveLength(6);
    const other = screen.getByTestId("session-rail-context-category-other");
    // 前 5 项各占一行，余下 2 项并成这一行（tokens 取合计）。
    expect(other).toHaveTextContent("其他（2 项）");
    expect(other).toHaveTextContent("2k");
  });

  it("构成报告取不到时退回单色条（tokens 仍在卡头数字行），不报错也不整卡消失（场景 79）", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    expect(screen.queryByTestId("session-rail-context-legend")).toBeNull();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "42",
    );
    expect(screen.getByTestId("session-rail-context-tokens")).toHaveTextContent(
      "12.3k / 200k",
    );
  });

  it("卡里没有「最后更新 {time}／本轮结束后自动刷新」这类尾行（场景 87）", () => {
    // 百分比实时推、构成报告按轮取，两种节奏写在同一行里就自相矛盾（2026-12-02
    // 现场反馈「到底是实时更新还是本轮结束后更新」）—— 卡到图例为止。
    render(
      <ContextCard
        usedPercent={42}
        breakdown={breakdownWith([category("messages", "used", 20000)])}
        turnRunning
      />,
    );

    expect(
      screen.getByTestId("session-rail-context-legend"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("session-rail-context-updated")).toBeNull();
    const card = screen.getByTestId("session-rail-card-context");
    expect(card).not.toHaveTextContent("最后更新");
    expect(card).not.toHaveTextContent("本轮结束后");
  });

  it("给了 onCompact 才出现「压缩对话」，点了回调一次（场景 81）", () => {
    const onCompact = vi.fn();
    const { unmount } = render(<ContextCard usedPercent={62} />);
    expect(
      screen.queryByRole("button", { name: "压缩对话" }),
    ).not.toBeInTheDocument();
    unmount();

    render(<ContextCard usedPercent={62} onCompact={onCompact} />);
    const button = screen.getByRole("button", { name: "压缩对话" });
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it("用量不到半个窗口时卡底整行不出现，过半才出（场景 25）", () => {
    // 这颗按钮回答的是「快满了、要不要就地腾一下」，离窗口还有大半时它只是一颗
    // 常驻而没事可做的按钮 —— 阈值对齐 CC 桌面端（Jp 的 minPct 缺省 50）。
    const { unmount } = render(
      <ContextCard usedPercent={49} onCompact={() => {}} />,
    );
    expect(screen.queryByTestId("session-rail-context-compact")).toBeNull();
    // 卡本身照旧：收的是那一行动作，不是整张卡。
    expect(
      screen.getByTestId("session-rail-context-meter"),
    ).toBeInTheDocument();
    unmount();

    // 判的是取整后写进卡头的那个数：50 就出现，与卡头写的「50% 已用」同源。
    render(<ContextCard usedPercent={50} onCompact={() => {}} />);
    expect(screen.getByTestId("session-rail-card-context")).toHaveTextContent(
      "50%",
    );
    expect(
      screen.getByTestId("session-rail-context-compact"),
    ).toBeInTheDocument();
  });

  it("这一轮还在回复时按钮置灰并给出原因，本轮结束自己变回可点（场景 6）", () => {
    const onCompact = vi.fn();
    const { unmount } = render(
      <ContextCard usedPercent={62} onCompact={onCompact} turnRunning />,
    );
    const disabledButton = screen.getByRole("button", { name: "压缩对话" });
    // 留在原位、只置灰：藏起来会让卡底那行忽隐忽现，用户以为卡坏了。
    expect(disabledButton).toBeDisabled();
    // 原因挂在气泡里（禁用按钮自己收不到 hover，所以是外面那层 span 在收）。
    expect(screen.getByText("这一轮结束后可用")).toBeInTheDocument();
    expect(disabledButton).toHaveAttribute("aria-describedby");
    fireEvent.click(disabledButton);
    expect(onCompact).not.toHaveBeenCalled();
    unmount();

    render(<ContextCard usedPercent={62} onCompact={onCompact} />);
    const button = screen.getByRole("button", { name: "压缩对话" });
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onCompact).toHaveBeenCalledTimes(1);
  });
});
