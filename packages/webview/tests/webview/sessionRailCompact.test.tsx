import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "./test-utils";
import {
  SESSION_RAIL_COMPACT_WIDTH,
  SESSION_RAIL_WIDTH,
  SessionRail,
} from "../../src/components/SessionRail";
import { SessionRailCard } from "../../src/components/SessionRailCard";
import { writeSessionRailHidden } from "../../src/utils/sessionRailLayout";

/**
 * 图标条档（spec desktop-session-rail.md「窄态三档降级」场景 45/46）。
 *
 * 「什么时候降级」由列按行宽算（`sessionRailWidthMode`，边界在 sessionRail.test.tsx
 * 里穷举），这一层钉的是**降级之后还剩什么能操作**：61px 里每张卡收成一枚首字
 * 标识，点它摊开这张卡自己的浮层（标题行 + 正文 + 「⋯」原样复用完整档那一份），
 * 再点 / ESC / 点外面收起。
 */

const RAIL = '[data-testid="session-rail"]';
const TITLES: Record<string, string> = {
  environment: "环境",
  context: "上下文",
};

function renderRail(ids: string[], compact = true) {
  return render(
    <SessionRail compact={compact}>
      {ids.map((id) => (
        <SessionRailCard key={id} id={id} title={TITLES[id]}>
          <span>{TITLES[id]} 内容</span>
        </SessionRailCard>
      ))}
    </SessionRail>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("对话信息栏 · 图标条档", () => {
  it("列宽固定 61，栏标题整行不渲染（不是画出来再裁）", () => {
    renderRail(["environment", "context"]);

    const rail = screen.getByTestId("session-rail");
    expect(rail.getAttribute("data-compact")).toBe("true");
    expect(Math.round(rail.getBoundingClientRect().width)).toBe(
      SESSION_RAIL_COMPACT_WIDTH,
    );
    // 61px 里放不下「对话信息」四个字：这一行整个不渲染，卡片直接从列顶开始。
    expect(document.querySelector(".session-rail-header")).toBeNull();
    expect(screen.queryByText("对话信息")).toBeNull();
  });

  it("每张卡收成一枚首字标识，悬停给出完整标题", () => {
    renderRail(["environment", "context"]);

    const env = screen.getByTestId("session-rail-strip-environment");
    const ctx = screen.getByTestId("session-rail-strip-context");
    expect(env.textContent).toBe("环");
    expect(ctx.textContent).toBe("上");
    // 标识上只有这一个字（视觉），读屏与悬停拿到的是完整标题。
    expect(env.getAttribute("aria-label")).toBe("环境");
    expect(env.getAttribute("title")).toBe("环境");

    // 完整档的标题行与正文都不在屏上：它们只活在被摊开的那张浮层里。
    expect(screen.queryByText("环境 内容")).toBeNull();
    expect(document.querySelector(".session-rail-card-header")).toBeNull();
  });

  it("点标识摊开这张卡自己的浮层：标题行、正文与「⋯」都在；点外面收起", async () => {
    renderRail(["environment", "context"]);
    const strip = screen.getByTestId("session-rail-strip-environment");

    expect(screen.queryByTestId("session-rail-strip-flyout-environment")).toBe(
      null,
    );
    fireEvent.click(strip);
    expect(strip.getAttribute("aria-expanded")).toBe("true");

    const flyout = screen.getByTestId("session-rail-strip-flyout-environment");
    expect(flyout.textContent).toContain("环境");
    expect(flyout.textContent).toContain("环境 内容");
    // 浮层里就是完整档那张卡：列注入的「⋯」也跟着在（图标条上放不下它）。
    expect(
      screen.getByTestId("session-rail-card-environment-more"),
    ).toBeTruthy();
    // 别的卡不受影响：一次只摊开一张卡。
    expect(screen.queryByTestId("session-rail-strip-flyout-context")).toBe(
      null,
    );

    // useClickOutside 的监听晚一帧注册（避免被打开它的那次 mousedown 关掉）。
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("session-rail-strip-flyout-environment")).toBe(
      null,
    );
  });

  it("再点同一枚标识收起；ESC 收起并把焦点交回标识", () => {
    renderRail(["environment"]);
    const strip = screen.getByTestId("session-rail-strip-environment");

    fireEvent.click(strip);
    expect(
      screen.getByTestId("session-rail-strip-flyout-environment"),
    ).toBeTruthy();
    fireEvent.click(strip);
    expect(screen.queryByTestId("session-rail-strip-flyout-environment")).toBe(
      null,
    );
    expect(strip.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(strip);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("session-rail-strip-flyout-environment")).toBe(
      null,
    );
    // 键盘用户关掉浮层后落点不丢：焦点回到那枚标识。
    expect(document.activeElement).toBe(strip);
  });

  it("在浮层里点「隐藏这张卡」：标识从条上消失，浮层一起收起", async () => {
    const { container } = renderRail(["environment", "context"]);

    fireEvent.click(screen.getByTestId("session-rail-strip-environment"));
    fireEvent.click(screen.getByTestId("session-rail-card-environment-more"));
    fireEvent.click(screen.getByTestId("session-rail-card-environment-hide"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByTestId("session-rail-strip-environment")).toBeNull();
    expect(container.querySelectorAll("[data-rail-section]")).toHaveLength(1);
  });

  it("一张可画的卡都没有时整列不渲染（恢复入口只属于完整档）", () => {
    writeSessionRailHidden(["environment", "context"]);
    renderRail(["environment", "context"]);

    // 61px 的空条比完整档那条「只有恢复入口的空列」更没意义，所以直接不画；
    // 「恢复」按钮留在完整档（放得下的时候自然回来）。
    expect(document.querySelector(RAIL)).toBeNull();
  });

  it("完整档（不传 compact）里没有标识条：形态只由列按行宽定", () => {
    renderRail(["environment", "context"], false);

    const rail = screen.getByTestId("session-rail");
    expect(rail.getAttribute("data-compact")).toBeNull();
    expect(Math.round(rail.getBoundingClientRect().width)).toBe(
      SESSION_RAIL_WIDTH,
    );
    expect(screen.getByText("对话信息")).toBeTruthy();
    expect(screen.queryByTestId("session-rail-strip-environment")).toBeNull();
    expect(screen.getByText("环境 内容")).toBeTruthy();
  });
});
