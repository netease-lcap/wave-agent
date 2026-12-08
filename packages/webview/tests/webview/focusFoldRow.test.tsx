import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import {
  FocusFoldEndRow,
  FocusFoldRow,
} from "../../src/components/FocusFoldRow";
import type { FocusFoldItem } from "../../src/utils/focusItems";
import { MockDataGenerator } from "../fixtures/mockData";

function foldItem(overrides: Partial<FocusFoldItem> = {}): FocusFoldItem {
  return {
    kind: "fold",
    key: "focus-fold:a1:a2",
    messages: [
      MockDataGenerator.createAssistantMessage("先读文件", "a1"),
      MockDataGenerator.createAssistantMessage("再改文件", "a2"),
    ],
    coveredMessageIndexes: [1, 2],
    startMessageIndex: 1,
    endMessageIndex: 2,
    callCount: 3,
    errorCount: 0,
    hasReasoning: false,
    live: false,
    ...overrides,
  };
}

const renderRow = (item: FocusFoldItem, expanded = false, onToggle = vi.fn()) =>
  render(<FocusFoldRow item={item} expanded={expanded} onToggle={onToggle} />);

describe("FocusFoldRow", () => {
  it("只有卡头，不渲染卡内消息", () => {
    renderRow(foldItem());

    expect(screen.getByTestId("focus-fold-head")).toBeTruthy();
    // 卡里没有任何消息内容：展开后的活动行是虚拟列表里各自的行（见
    // MessageList 的 items），不在这个组件里。
    expect(screen.getByTestId("focus-fold").children).toHaveLength(1);
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("点卡头把展开动作交给宿主", () => {
    const onToggle = vi.fn();
    renderRow(foldItem(), false, onToggle);

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("折叠图标与思考块 / 压缩块同一颗（内联 svg，展开态打 expanded）", () => {
    // 三处折叠入口共用 QueueChevronIcon：不是字体图标里的 codicon，也不是
    // CSS 画的三角。这里只锚「svg 存在 + 状态类」，不锚路径数据。
    const closed = renderRow(foldItem());
    const closedIcon = screen
      .getByTestId("focus-fold-head")
      .querySelector("svg.focus-fold-chevron");
    expect(closedIcon).not.toBeNull();
    expect(closedIcon?.getAttribute("class")).not.toContain("expanded");
    closed.unmount();

    renderRow(foldItem(), true);
    const openIcon = screen
      .getByTestId("focus-fold-head")
      .querySelector("svg.focus-fold-chevron");
    expect(openIcon?.getAttribute("class")).toContain("expanded");
  });

  it("折叠图标排在文案之后（与 CC 桌面端同侧，不做行尾对齐）", () => {
    // CC 桌面端的折叠箭头是内容之后的一个独立 shrink-0 小按钮，不推到行尾
    // （desktop 6.28899.6 的 shared-9-BGHwpAny.js：mF / gF）。我们照同一侧
    // 摆：卡头的最后一个元素就是那颗图标，文案变宽时它会跟着挪，不为它另加
    // 钉死规则。
    renderRow(foldItem({ live: true, runningToolLabel: "WebFetch" }));
    const head = screen.getByTestId("focus-fold-head");

    expect(head.lastElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(head.lastElementChild?.getAttribute("class")).toContain(
      "focus-fold-chevron",
    );
    // 卡头不带时间线节点（2026-11-27 定档）：第一个元素就是文案，点与线只在
    // 展开卡内的真实活动上。
    expect(head.firstElementChild?.getAttribute("class")).toContain(
      "focus-fold-label",
    );
    expect(head.querySelector(".focus-fold-dot")).toBeNull();
  });

  it("卡头左内衬归零、右侧留 8px（插件档也不为圆点留位）", () => {
    // base 的 padding-left 只要留 8px，没有 `data-host="desktop"` 覆盖的那几端
    // （插件端 / 远控页）卡头文案就比卡外答复正文右移 8px。右侧那 8px 是给
    // 整行按钮留的边，别一起归零。
    renderRow(foldItem());
    const style = getComputedStyle(screen.getByTestId("focus-fold-head"));
    expect(style.paddingLeft).toBe("0px");
    expect(style.paddingRight).toBe("8px");
  });

  it("进行态扫光是 aria-hidden 的视觉替身：读屏只读一遍摘要", () => {
    // `::after { content: attr(data-label) }` 会在按钮里再生成一份同样的文案，
    // 而伪元素的内容计入 accessible name —— 读屏会把摘要读两遍。换成真实元素
    // 后靠 `aria-hidden` 把它挡在可访问性树外，按钮名仍是那一份文案。
    renderRow(foldItem({ live: true, runningToolLabel: "Bash" }));
    const head = screen.getByTestId("focus-fold-head");
    expect(screen.getByRole("button", { name: "Bash" })).toBe(head);

    const sweep = head.querySelector(".focus-fold-sweep");
    expect(sweep).not.toBeNull();
    expect(sweep?.getAttribute("aria-hidden")).toBe("true");
    expect(sweep?.textContent).toBe("Bash");
  });

  it("结算后不再有扫光节点（只挂进行态）", () => {
    renderRow(foldItem({ callCount: 3 }));
    const head = screen.getByTestId("focus-fold-head");
    expect(head.querySelector(".focus-fold-sweep")).toBeNull();
    expect(screen.getByRole("button", { name: "3 次工具调用" })).toBe(head);
  });

  it("展开态卡头仍然只有卡头，活动行由虚拟列表各自成行", () => {
    // 对齐 CC 桌面端（行粒度是 step）：展开不是在这里把消息全量摆出来，
    // 而是让这一轮的活动成为虚拟列表里各自的行 —— 卡头只负责亮出「已展开」。
    renderRow(foldItem(), true);

    expect(screen.getByTestId("focus-fold").children).toHaveLength(1);
    expect(
      screen.getByTestId("focus-fold-head").getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("落定的一轮按工具调用次数出文案", () => {
    renderRow(foldItem({ callCount: 3 }));
    expect(screen.getByTestId("focus-fold").textContent).toContain(
      "3 次工具调用",
    );
  });

  it("有失败时卡头右侧补失败数", () => {
    renderRow(foldItem({ callCount: 3, errorCount: 2 }));
    expect(screen.getByTestId("focus-fold").textContent).toContain("2 个失败");
  });

  it("运行中的一轮说这次调用的摘要，行尾不出计数", () => {
    renderRow(foldItem({ live: true, callCount: 2, runningToolLabel: "Bash" }));
    const text = screen.getByTestId("focus-fold").textContent ?? "";
    expect(text).toContain("Bash");
    expect(text).not.toContain("2 次");
  });

  it("进行态不显示失败计数（轮内数字一直涨，文案会跟着跳）", () => {
    renderRow(
      foldItem({
        live: true,
        callCount: 3,
        errorCount: 2,
        runningToolLabel: "Bash",
      }),
    );
    const text = screen.getByTestId("focus-fold").textContent ?? "";
    expect(text).not.toContain("个失败");
  });

  it("运行中但没有在跑的工具时退成「正在思考」", () => {
    renderRow(foldItem({ live: true, callCount: 1, hasReasoning: true }));
    expect(screen.getByTestId("focus-fold").textContent).toContain("正在思考");
  });

  it("没有任何工具与思考的一轮退成「过程」", () => {
    renderRow(foldItem({ live: false, callCount: 0, hasReasoning: false }));
    expect(screen.getByTestId("focus-fold").textContent).toContain("过程");
  });

  describe("进行态运行时长", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("进行态卡头行尾带这一轮已运行的秒数，并每秒递增", () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      renderRow(
        foldItem({
          live: true,
          liveStartedAt: 4_000,
          runningToolLabel: "Bash",
        }),
      );

      const text = () => screen.getByTestId("focus-fold").textContent ?? "";
      expect(text()).toContain("Bash");
      expect(text()).toContain("6s");

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(text()).toContain("9s");
      // 秒数是新增的那一段，不是把进行态计数又放回来了。
      expect(text()).not.toContain("次工具调用");
      expect(text()).not.toContain("个失败");
    });

    it("切走再切回来时秒数接着累计，不从零计", () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const startedAt = 4_000;
      const first = renderRow(
        foldItem({ live: true, liveStartedAt: startedAt }),
      );
      expect(screen.getByTestId("focus-fold").textContent).toContain("6s");
      first.unmount();

      // 视口离开这一页过了一分钟：同一轮、同一条起点消息，重新挂载后继续累计。
      vi.setSystemTime(64_000);
      renderRow(foldItem({ live: true, liveStartedAt: startedAt }));
      // 满 60 秒按量级换成分钟：写 `1m 0s`，不是 `60s`。
      expect(screen.getByTestId("focus-fold").textContent).toContain("1m 0s");
    });

    it("秒数不进按钮的可访问名（读屏只读一遍摘要）", () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      renderRow(
        foldItem({
          live: true,
          liveStartedAt: 4_000,
          runningToolLabel: "Bash",
        }),
      );

      expect(screen.getByRole("button", { name: "Bash" })).toBe(
        screen.getByTestId("focus-fold-head"),
      );
    });

    it("没有起点时间（缺 timestamp 的老转录）时不显示时长，不写 0s", () => {
      renderRow(foldItem({ live: true, runningToolLabel: "Bash" }));
      expect(screen.getByTestId("focus-fold").textContent).not.toMatch(/\d+s/);
    });

    it("进行态行尾只剩运行时长，不再有 tokens", () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      renderRow(foldItem({ live: true, liveStartedAt: 4_000 }));

      const meta = screen
        .getByTestId("focus-fold")
        .querySelector(".focus-fold-meta");
      expect(meta?.textContent).toBe("6s");
    });

    it("工具名与参数在同一个文本节点里，不拆成两段", () => {
      // spec ui/focus-view.md 场景 3：进行态卡头是「这次调用自己的摘要」，
      // 工具名与 compactParams 连成一个字符串 —— 同一段文本、同字号同色，
      // 不给参数单独包一层再去调字号/颜色。
      renderRow(foldItem({ live: true, runningToolLabel: "Bash pnpm test" }));

      const label = screen
        .getByTestId("focus-fold-head")
        .querySelector(".focus-fold-label");
      expect(label?.firstChild?.nodeType).toBe(3);
      // 扫光那一份是 aria-hidden 的视觉替身，所以整段 textContent 会出现两遍；
      // 这里读的就是那个文本节点本身。
      expect(label?.firstChild?.textContent).toBe("Bash pnpm test");
      expect(label?.querySelector(".compact-params")).toBeNull();
    });

    it("几千秒按量级换成分钟 / 小时，不写四位数秒", () => {
      // 整轮计时含后台子代理的等待空档，几十分钟起步是常态（见 liveStartedAt）。
      vi.useFakeTimers();
      const startedAt = 1_000_000;
      const meta = () =>
        screen.getByTestId("focus-fold").querySelector(".focus-fold-meta")
          ?.textContent;

      vi.setSystemTime(startedAt + 242_000);
      const minutes = renderRow(
        foldItem({ live: true, liveStartedAt: startedAt }),
      );
      expect(meta()).toBe("4m 2s");
      minutes.unmount();

      vi.setSystemTime(startedAt + 3_842_000);
      renderRow(foldItem({ live: true, liveStartedAt: startedAt }));
      expect(meta()).toBe("1h 4m 2s");
    });

    it("结算态不带运行时长（时长只属于进行态）", () => {
      renderRow(foldItem({ live: false, callCount: 3, liveStartedAt: 4_000 }));
      const text = screen.getByTestId("focus-fold").textContent ?? "";
      expect(text).toContain("3 次工具调用");
      expect(text).not.toMatch(/\d+s/);
    });
  });

  describe("卡头文案换宽度时的过渡", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("过渡期间禁掉省略号，动画结束交回 CSS", async () => {
      // `text-overflow: ellipsis` 会给插值出来的窄宽度补省略号：文案换成更长的
      // 头几帧卡头成了「正在执…」，看着就是那句早已去掉的「点点点」又回来了
      // （2026-12-05 用户报「工具和思考互切的瞬间能看到点点点」）。过渡期间改走
      // clip，动画结束再交回 CSS —— 真超宽时那条省略号照旧。
      // 「减少动效」开着时不动画，这条判据也就不存在 —— 固定成不开。
      vi.spyOn(window, "matchMedia").mockReturnValue({
        matches: false,
      } as unknown as MediaQueryList);

      const label = () =>
        screen
          .getByTestId("focus-fold-head")
          .querySelector(".focus-fold-label") as HTMLElement;

      const view = renderRow(foldItem({ live: true }));
      // 首帧没有「上一档宽度」：不动画，overflow 口径也不改。
      expect(label().style.textOverflow).toBe("");
      expect(label().getAnimations()).toHaveLength(0);

      view.rerender(
        <FocusFoldRow
          item={foldItem({
            live: true,
            runningToolLabel: "Bash pnpm test --watch",
          })}
          expanded={false}
          onToggle={vi.fn()}
        />,
      );

      const [animation] = label().getAnimations();
      expect(animation).toBeTruthy();
      // 停在过渡中段：这一帧的宽度还停在旧文案那一档，新文案放不下 —— 不给
      // clip 的话，省略号正好在这里出现。
      animation.pause();
      animation.currentTime = 20;
      expect(label().scrollWidth).toBeGreaterThan(label().clientWidth);
      expect(getComputedStyle(label()).textOverflow).toBe("clip");

      animation.finish();
      await vi.waitFor(() => {
        expect(label().style.textOverflow).toBe("");
      });
    });
  });
});

describe("FocusFoldRow · 进行态文案的最小时长", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 文案本身由 foldLabel 算（这次调用的摘要 /「正在思考」）；这里只盯「什么时候换」。
  const heads = () => screen.getByTestId("focus-fold").textContent ?? "";

  it("几十毫秒就执行完的工具不会把文案闪回去", () => {
    vi.useFakeTimers();
    const live = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: true, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );

    const { rerender } = render(live({ runningToolLabel: "Read" }));
    expect(heads()).toContain("Read");

    // 工具 40ms 就结束了：目标文案变回「正在思考」，但卡头还挂在工具上。
    act(() => {
      vi.advanceTimersByTime(40);
    });
    rerender(live({ runningToolLabel: undefined }));
    expect(heads()).toContain("Read");
    expect(heads()).not.toContain("正在思考");

    // 还不到 650ms：这时候回落就是「闪一下」（spec ui/focus-view.md 场景 3）。
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(heads()).toContain("Read");

    // 挂满才允许回落。
    act(() => {
      vi.advanceTimersByTime(550);
    });
    expect(heads()).toContain("正在思考");
  });

  it("进入新的进行态立即跟：工具一开始跑就显示名字，不等最小时长", () => {
    const live = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: true, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );

    const { rerender } = render(live());
    expect(heads()).toContain("正在思考");

    // 不推时间、也不跑任何定时器：这一帧就得换成工具名。
    rerender(live({ runningToolLabel: "Grep" }));
    expect(heads()).toContain("Grep");
  });

  it("连续两个快工具：名字直接跳到后一个，中间不回到「正在思考」", () => {
    vi.useFakeTimers();
    const live = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: true, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );

    const { rerender } = render(live({ runningToolLabel: "Read" }));
    act(() => {
      vi.advanceTimersByTime(30);
    });
    rerender(live({ runningToolLabel: "Grep" }));
    expect(heads()).toContain("Grep");

    act(() => {
      vi.advanceTimersByTime(30);
    });
    rerender(live({ runningToolLabel: undefined }));
    // 第二个工具也已经结束，但文案仍挂在它上面，直到挂满 650ms。
    expect(heads()).toContain("Grep");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(heads()).toContain("Grep");

    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(heads()).toContain("正在思考");
  });

  it("挂满 650ms 之后才结束的工具，回落不再等", () => {
    vi.useFakeTimers();
    const live = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: true, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );

    const { rerender } = render(live({ runningToolLabel: "Bash" }));
    act(() => {
      vi.advanceTimersByTime(700);
    });
    rerender(live({ runningToolLabel: undefined }));
    // 剩余等待是 0：下一个宏任务就换文案，不必再挂 650ms。
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(heads()).toContain("正在思考");
  });

  it("切结算态不走最小时长：轮结束那一帧立即出结算文案", () => {
    vi.useFakeTimers();
    const live = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: true, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );
    const settled = (overrides: Partial<FocusFoldItem> = {}) => (
      <FocusFoldRow
        item={foldItem({ live: false, ...overrides })}
        expanded={false}
        onToggle={vi.fn()}
      />
    );

    const { rerender } = render(live({ runningToolLabel: "Bash" }));
    expect(heads()).toContain("Bash");

    rerender(settled({ callCount: 3 }));
    expect(heads()).toContain("3 次工具调用");
    expect(heads()).not.toContain("Bash");
  });
});

describe("FocusFoldEndRow", () => {
  const item = {
    kind: "foldEnd" as const,
    key: "focus-fold-end:focus-fold:a1:a2",
    foldKey: "focus-fold:a1:a2",
    label: "3 次工具调用",
  };

  it("整行是一个按钮，读作「收起 <卡头文案>」，箭头与卡头同一颗但朝上", () => {
    const onCollapse = vi.fn();
    render(<FocusFoldEndRow item={item} onCollapse={onCollapse} />);

    const head = screen.getByTestId("focus-fold-end-head");
    expect(head.tagName).toBe("BUTTON");
    // 读屏读的是「收起 3 次工具调用」：同一个列表里可能并排几张卡，
    // 只读「收起」分不出收的是哪一组。
    expect(head.getAttribute("aria-label")).toBe("收起 3 次工具调用");
    expect(head.textContent).toBe("收起");
    // 皮肤与卡头共用（同一个 focus-fold-head），只有箭头翻成朝上。
    expect(head.className).toContain("focus-fold-head");
    const chevron = head.querySelector(".focus-fold-chevron");
    expect(chevron?.classList.contains("focus-fold-chevron--up")).toBe(true);

    fireEvent.click(head);
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });
});
