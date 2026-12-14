import type { ComponentProps, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SessionRail } from "../../src/components/SessionRail";
import { SessionRailCard } from "../../src/components/SessionRailCard";
import {
  SESSION_RAIL_HIDDEN_KEY,
  SESSION_RAIL_ORDER_KEY,
  countHiddenSessionRailChildren,
  filterHiddenSessionRailChildren,
  readSessionRailHidden,
  readSessionRailOrder,
  sortSessionRailChildren,
  subscribeSessionRailOrder,
  writeSessionRailHidden,
  writeSessionRailOrder,
} from "../../src/utils/sessionRailLayout";

/**
 * 对话信息栏的「卡片顺序 + 隐藏」（spec desktop-session-rail.md 场景 19–22）。
 *
 * 两条纯函数在这里穷举边界（order 命中 / 未命中 / 非卡片元素），卡片浮层钉三条动作与
 * 置灰，列的接线只钉「隐藏 → 恢复」这条闭环和换位落盘 —— 重启后仍然生效那一半由
 * 偏好读写那一组负责（读的就是这两颗键）。
 */

/** 按 DOM 顺序取节点 id：卡用 data-rail-section，匿名节点用 data-anon。 */
function idsIn(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll("[data-rail-section], [data-anon]"),
  ).map(
    (el) =>
      el.getAttribute("data-rail-section") ??
      el.getAttribute("data-anon") ??
      "",
  );
}

/** 纯函数的产出只能靠渲染看顺序，所以先摆进 DOM 再读回来。 */
function orderOf(nodes: ReactNode[]): string[] {
  const { container, unmount } = render(<div>{nodes}</div>);
  const ids = idsIn(container);
  unmount();
  return ids;
}

function cardElement(id: string) {
  return (
    <SessionRailCard id={id} title={id}>
      <span>{id} 内容</span>
    </SessionRailCard>
  );
}

/** 没有 id 的纯展示节点：不参与排序、也隐藏不掉。 */
function anonymous(label: string) {
  return (
    <span key={label} data-anon={label}>
      {label}
    </span>
  );
}

/**
 * 「包的卡」：外层是普通组件，根才是 `SessionRailCard`（`sessionRailCards/*` 全是这个
 * 形态）。元素上带 id、并把列注入的三个动作转发下去 —— 这是 ChatApp 接线后应有的样子。
 */
function WrappedCard({
  id,
  title,
  ...actions
}: { id: string; title: string } & Pick<
  ComponentProps<typeof SessionRailCard>,
  "onHide" | "onMoveUp" | "onMoveDown"
>) {
  return (
    <SessionRailCard id={id} title={title} {...actions}>
      <span>{title} 内容</span>
    </SessionRailCard>
  );
}

/** 只给列灌几张卡（调用方自己去点卡上的「⋯」）。 */
function renderRail(ids: string[]) {
  return render(<SessionRail>{ids.map((id) => cardElement(id))}</SessionRail>);
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("对话信息栏 · 卡片排序与隐藏", () => {
  describe("排序纯函数", () => {
    it("order 里点到的卡按 order 的先后排", () => {
      const children = [cardElement("a"), cardElement("b"), cardElement("c")];
      expect(orderOf(sortSessionRailChildren(children, ["c", "a"]))).toEqual([
        "c",
        "a",
        "b",
      ]);
    });

    it("order 里没提到的卡排在后面并保持接入顺序（新加的卡默认在尾部）", () => {
      const children = [cardElement("a"), cardElement("b"), cardElement("c")];
      expect(orderOf(sortSessionRailChildren(children, ["b"]))).toEqual([
        "b",
        "a",
        "c",
      ]);
    });

    it("order 里留着已经不存在的 id 时，剩下的卡照常按 order 排", () => {
      const children = [cardElement("a"), cardElement("b")];
      expect(orderOf(sortSessionRailChildren(children, ["gone", "b"]))).toEqual(
        ["b", "a"],
      );
    });

    it("没有 id 的元素保持相对顺序、排在所有卡片之后", () => {
      const children = [
        cardElement("a"),
        anonymous("first"),
        cardElement("b"),
        anonymous("second"),
      ];
      expect(orderOf(sortSessionRailChildren(children, ["b", "a"]))).toEqual([
        "b",
        "a",
        "first",
        "second",
      ]);
    });

    it("order 是空数组时按接入顺序原样返回（首次接入的列不被重排）", () => {
      const children = [cardElement("a"), cardElement("b")];
      expect(orderOf(sortSessionRailChildren(children, []))).toEqual([
        "a",
        "b",
      ]);
    });
  });

  describe("隐藏纯函数", () => {
    it("按 id 滤掉被隐藏的卡，其余保持相对顺序", () => {
      const children = [cardElement("a"), cardElement("b"), cardElement("c")];
      expect(orderOf(filterHiddenSessionRailChildren(children, ["b"]))).toEqual(
        ["a", "c"],
      );
    });

    it("没有 id 的元素不会被隐藏掉", () => {
      const children = [cardElement("a"), anonymous("free")];
      expect(
        orderOf(filterHiddenSessionRailChildren(children, ["a", "free"])),
      ).toEqual(["free"]);
    });

    it("已隐藏张数只算此刻真在列里的卡", () => {
      const children = [cardElement("a"), cardElement("b")];
      expect(countHiddenSessionRailChildren(children, ["b", "gone"])).toBe(1);
      expect(countHiddenSessionRailChildren(children, [])).toBe(0);
    });
  });

  describe("偏好读写", () => {
    it("默认是空数组，本地不落键", () => {
      expect(readSessionRailOrder()).toEqual([]);
      expect(readSessionRailHidden()).toEqual([]);
      expect(window.localStorage.getItem(SESSION_RAIL_ORDER_KEY)).toBeNull();
      expect(window.localStorage.getItem(SESSION_RAIL_HIDDEN_KEY)).toBeNull();
    });

    it("非默认值落成 id 数组；写回空数组就删键", () => {
      writeSessionRailOrder(["b", "a"]);
      expect(window.localStorage.getItem(SESSION_RAIL_ORDER_KEY)).toBe(
        '["b","a"]',
      );
      expect(readSessionRailOrder()).toEqual(["b", "a"]);
      writeSessionRailOrder([]);
      expect(window.localStorage.getItem(SESSION_RAIL_ORDER_KEY)).toBeNull();
      expect(readSessionRailOrder()).toEqual([]);
    });

    it("同页写入与跨窗口 storage 事件都能通知到订阅方", () => {
      const seen: string[][] = [];
      const unsubscribe = subscribeSessionRailOrder((value) =>
        seen.push(value),
      );
      writeSessionRailOrder(["b"]);
      window.localStorage.setItem(SESSION_RAIL_ORDER_KEY, '["a"]');
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: SESSION_RAIL_ORDER_KEY,
          newValue: '["a"]',
        }),
      );
      unsubscribe();
      expect(seen).toEqual([["b"], ["a"]]);
    });
  });

  describe("卡片上的「⋯」浮层", () => {
    const moreButton = () => screen.getByLabelText("卡片操作");
    const menu = () => screen.queryByTestId("session-rail-card-ctx-menu");

    function renderCard(
      props: Partial<ComponentProps<typeof SessionRailCard>> = {},
    ) {
      return render(<SessionRailCard id="ctx" title="上下文" {...props} />);
    }

    it("三个动作一个都没给时不出现「⋯」按钮", () => {
      renderCard();
      expect(screen.queryByLabelText("卡片操作")).toBeNull();
    });

    it("给了任一动作就出现「⋯」，浮层里只有隐藏 / 上移 / 下移三条", () => {
      renderCard({ onHide: vi.fn() });
      fireEvent.click(moreButton());
      expect(
        screen.getAllByRole("menuitem").map((item) => item.textContent),
      ).toEqual(["隐藏这张卡", "上移", "下移"]);
    });

    it("点「隐藏这张卡」触发一次回调，并把浮层收起", () => {
      const onHide = vi.fn();
      renderCard({ onHide, onMoveUp: vi.fn() });
      fireEvent.click(moreButton());
      fireEvent.click(screen.getByTestId("session-rail-card-ctx-hide"));
      expect(onHide).toHaveBeenCalledTimes(1);
      expect(menu()).toBeNull();
    });

    it("点「上移」「下移」各自触发对应回调", () => {
      const onMoveUp = vi.fn();
      const onMoveDown = vi.fn();
      renderCard({ onMoveUp, onMoveDown });
      fireEvent.click(moreButton());
      fireEvent.click(screen.getByTestId("session-rail-card-ctx-move-up"));
      expect(onMoveUp).toHaveBeenCalledTimes(1);
      expect(onMoveDown).not.toHaveBeenCalled();
      // 执行完浮层已收起，再开一次点另一条
      fireEvent.click(moreButton());
      fireEvent.click(screen.getByTestId("session-rail-card-ctx-move-down"));
      expect(onMoveDown).toHaveBeenCalledTimes(1);
    });

    it("没给回调的动作真 disabled（点不动，浮层也不关）", () => {
      const onHide = vi.fn();
      renderCard({ onHide });
      fireEvent.click(moreButton());
      const moveUp = screen.getByTestId(
        "session-rail-card-ctx-move-up",
      ) as HTMLButtonElement;
      const moveDown = screen.getByTestId(
        "session-rail-card-ctx-move-down",
      ) as HTMLButtonElement;
      const hide = screen.getByTestId(
        "session-rail-card-ctx-hide",
      ) as HTMLButtonElement;
      expect(moveUp.disabled).toBe(true);
      expect(moveDown.disabled).toBe(true);
      expect(hide.disabled).toBe(false);

      fireEvent.click(moveUp);
      expect(onHide).not.toHaveBeenCalled();
      expect(menu()).toBeTruthy();
    });

    it("ESC 关掉浮层", () => {
      renderCard({ onHide: vi.fn() });
      fireEvent.click(moreButton());
      expect(menu()).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(menu()).toBeNull();
    });

    it("点浮层外面关掉浮层，点浮层里面不关", async () => {
      renderCard({ onHide: vi.fn() });
      fireEvent.click(moreButton());
      // useClickOutside 的监听晚一帧注册（避免被打开它的那次 mousedown 关掉）
      await new Promise((resolve) => setTimeout(resolve, 0));
      fireEvent.mouseDown(screen.getByTestId("session-rail-card-ctx-menu"));
      expect(menu()).toBeTruthy();
      fireEvent.mouseDown(document.body);
      expect(menu()).toBeNull();
    });
  });

  describe("列里接线", () => {
    it("在卡片「⋯」里点「隐藏这张卡」：该卡消失、列底出现「已隐藏 1 张 · 恢复」", () => {
      const { container } = renderRail(["env", "ctx"]);
      expect(idsIn(container)).toEqual(["env", "ctx"]);

      fireEvent.click(screen.getByTestId("session-rail-card-env-more"));
      fireEvent.click(screen.getByTestId("session-rail-card-env-hide"));

      expect(idsIn(container)).toEqual(["ctx"]);
      expect(
        screen.getByTestId("session-rail-hidden-note").textContent,
      ).toContain("已隐藏 1 张");
      expect(window.localStorage.getItem(SESSION_RAIL_HIDDEN_KEY)).toBe(
        '["env"]',
      );
    });

    it("点「恢复」把隐藏的卡放回来，隐藏偏好被清空（键被删掉）", () => {
      writeSessionRailHidden(["env"]);
      const { container } = renderRail(["env", "ctx"]);
      expect(idsIn(container)).toEqual(["ctx"]);

      fireEvent.click(screen.getByRole("button", { name: "恢复" }));

      expect(idsIn(container)).toEqual(["env", "ctx"]);
      expect(window.localStorage.getItem(SESSION_RAIL_HIDDEN_KEY)).toBeNull();
      expect(screen.queryByTestId("session-rail-hidden-note")).toBeNull();
    });

    it("上移把卡与相邻卡换位，顺序落进本地偏好", () => {
      const { container } = renderRail(["env", "ctx"]);

      fireEvent.click(screen.getByTestId("session-rail-card-ctx-more"));
      fireEvent.click(screen.getByTestId("session-rail-card-ctx-move-up"));

      expect(idsIn(container)).toEqual(["ctx", "env"]);
      expect(readSessionRailOrder()).toEqual(["ctx", "env"]);
    });

    it("第一张卡的「上移」和最后一张的「下移」置灰，中间那张两条都能用", () => {
      renderRail(["a", "b", "c"]);
      fireEvent.click(screen.getByTestId("session-rail-card-a-more"));
      expect(
        (screen.getByTestId("session-rail-card-a-move-up") as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        (
          screen.getByTestId(
            "session-rail-card-a-move-down",
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false);

      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(screen.getByTestId("session-rail-card-b-more"));
      expect(
        (screen.getByTestId("session-rail-card-b-move-up") as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(
        (
          screen.getByTestId(
            "session-rail-card-b-move-down",
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false);

      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(screen.getByTestId("session-rail-card-c-more"));
      expect(
        (screen.getByTestId("session-rail-card-c-move-up") as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(
        (
          screen.getByTestId(
            "session-rail-card-c-move-down",
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    });

    it("传进来的是「包的卡」时，排序与隐藏仍按元素上的 id 生效，动作也注进去了", () => {
      const { container } = render(
        <SessionRail>
          <WrappedCard id="env" title="环境" />
          <WrappedCard id="ctx" title="上下文" />
        </SessionRail>,
      );
      expect(idsIn(container)).toEqual(["env", "ctx"]);

      // 「⋯」出现在 wrapper 里的那张卡上 = 三个动作真的顺着元素传到了根卡片
      fireEvent.click(screen.getByTestId("session-rail-card-env-more"));
      fireEvent.click(screen.getByTestId("session-rail-card-env-hide"));

      expect(idsIn(container)).toEqual(["ctx"]);
      expect(window.localStorage.getItem(SESSION_RAIL_HIDDEN_KEY)).toBe(
        '["env"]',
      );
    });

    it("全部卡都被隐藏时列不消失，底部留着「恢复」这个唯一入口", () => {
      writeSessionRailHidden(["env", "ctx"]);
      const { container } = renderRail(["env", "ctx"]);

      expect(screen.getByTestId("session-rail")).toBeTruthy();
      expect(idsIn(container)).toEqual([]);
      expect(
        screen.getByTestId("session-rail-hidden-note").textContent,
      ).toContain("已隐藏 2 张");

      fireEvent.click(screen.getByRole("button", { name: "恢复" }));
      expect(idsIn(container)).toEqual(["env", "ctx"]);
    });

    it("别处改了隐藏偏好，这一列跟着变（同页订阅）", () => {
      const { container } = renderRail(["env", "ctx"]);
      act(() => writeSessionRailHidden(["ctx"]));
      expect(idsIn(container)).toEqual(["env"]);
    });

    it("别处改了顺序偏好，这一列跟着重排（同页订阅）", () => {
      const { container } = renderRail(["env", "ctx"]);
      act(() => writeSessionRailOrder(["ctx", "env"]));
      expect(idsIn(container)).toEqual(["ctx", "env"]);
    });
  });
});

/**
 * 卡片壳与列的几何（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 本套件跑在真 Chromium 里，量的都是真盒：卡头里谁吸收剩余空间、第一张卡的
 * 焦点环能不能装进滚动容器的内衬，这两件事只有真布局能说话。
 */
describe("对话信息栏 · 卡片几何", () => {
  const box = (node: Element) => node.getBoundingClientRect();

  /** 280 宽的列里的一张卡（列宽来自 SESSION_RAIL_WIDTH）。 */
  function renderCardInRailWidth(extra: { summary?: string }) {
    const { container } = render(
      <div style={{ width: 280 }}>
        <SessionRailCard
          id="tail"
          title="环境"
          summary={extra.summary}
          onHide={vi.fn()}
        />
      </div>,
    );
    const q = (selector: string) =>
      container.querySelector<HTMLElement>(selector)!;
    return {
      header: q(".session-rail-card-header"),
      toggle: q(".session-rail-card-toggle"),
      more: q(".session-rail-card-more"),
      container,
    };
  }

  it("没有摘要的卡，「⋯」仍贴右缘（不靠 summary 撑开）", () => {
    const { header, toggle, more, container } = renderCardInRailWidth({});
    // summary 是可选 prop：没传时卡头里没有别的 flex-grow，尾部按钮也不能贴标题。
    expect(container.querySelector(".session-rail-card-summary")).toBeNull();

    expect(Math.abs(box(more).right - box(header).right)).toBeLessThanOrEqual(
      0.5,
    );
    // 中间那一大段空白由 margin-left: auto 吸收
    expect(box(more).left - box(toggle).right).toBeGreaterThan(100);
  });

  it("有摘要时「⋯」仍紧挨摘要（auto 不叠加成双倍）", () => {
    const { header, more, container } = renderCardInRailWidth({
      summary: "3 个",
    });
    const summary = container.querySelector<HTMLElement>(
      ".session-rail-card-summary",
    )!;

    // 尾部按钮组与摘要之间是卡头那一档 gap（6px）。
    expect(box(more).left - box(summary).right).toBeCloseTo(6, 0);
    expect(Math.abs(box(more).right - box(header).right)).toBeLessThanOrEqual(
      0.5,
    );
  });

  it("摘要只在折叠态显形：展开时占位、字不显示，收起后显形且宽度不变", () => {
    const { toggle, container } = renderCardInRailWidth({ summary: "3 个" });
    const summary = container.querySelector<HTMLElement>(
      ".session-rail-card-summary",
    )!;

    // 展开态（默认）：盒在、字不显示 —— 只藏字不撤盒，展开 / 收起时标题行不跳。
    expect(getComputedStyle(summary).visibility).toBe("hidden");
    expect(summary.getAttribute("aria-hidden")).toBe("true");
    const expandedWidth = box(summary).width;
    expect(expandedWidth).toBeGreaterThan(0);

    fireEvent.click(toggle);

    expect(getComputedStyle(summary).visibility).toBe("visible");
    expect(summary.hasAttribute("aria-hidden")).toBe(false);
    expect(box(summary).width).toBeCloseTo(expandedWidth, 0);
  });

  it("第一张卡的键盘焦点环不被列的滚动容器裁掉", async () => {
    renderRail(["env", "ctx"]);
    const body = screen.getByTestId("session-rail-body");
    const toggle = document.querySelector<HTMLElement>(
      ".session-rail-card-toggle",
    )!;

    // 真键盘 Tab：`:focus-visible` 只在键盘序列里成立（脚本 focus 不保证），
    // 而焦点环只有匹配上了才有线宽可量。
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(toggle);

    const style = getComputedStyle(toggle);
    expect(style.outlineStyle).toBe("solid");
    // 环向外的伸展量 = 线宽 + offset（1 + 2）
    const ring =
      parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);

    const toggleRect = box(toggle);
    const bodyRect = box(body);
    // 环的四边都落在滚动容器的 padding box 里：上边不再被裁成一个 ⊔ 形。
    expect(toggleRect.top - ring).toBeGreaterThanOrEqual(bodyRect.top);
    expect(toggleRect.bottom + ring).toBeLessThanOrEqual(bodyRect.bottom);
    expect(toggleRect.left - ring).toBeGreaterThanOrEqual(bodyRect.left);
    expect(toggleRect.right + ring).toBeLessThanOrEqual(bodyRect.right);

    // 排版没被推乱：第一张卡到栏头的距离就是那点内衬，正好等于环的伸展量。
    const headerRect = box(document.querySelector(".session-rail-header")!);
    const cardRect = box(document.querySelector(".session-rail-card")!);
    expect(cardRect.top - headerRect.bottom).toBe(ring);
  });
});
