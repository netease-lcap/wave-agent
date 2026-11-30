import type { ComponentProps, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
