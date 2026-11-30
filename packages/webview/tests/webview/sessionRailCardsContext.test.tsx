import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "./test-utils";
import { ContextCard } from "../../src/components/sessionRailCards/ContextCard";

/**
 * 对话信息栏各张卡的展示口径（spec desktop-session-rail.md「列里的一张卡」）。
 *
 * 这一层只钉「给了数之后用户看到的字」：摘要里的数字怎么格式化、tokens 的具体
 * 串、空数据整卡不出现、超出 maxRows 的收尾行。数据从哪来、卡片挂在哪里由接入方
 * （ChatApp）负责，不在这一层。
 */

describe("上下文卡", () => {
  it("渲染百分比摘要、用量条与已用/窗口 tokens", () => {
    render(
      <ContextCard usedPercent={42} usedTokens={12345} windowTokens={200000} />,
    );

    const card = screen.getByTestId("session-rail-card-context");
    expect(within(card).getByText("上下文")).toBeInTheDocument();
    expect(card).toHaveTextContent("42% 已用");
    expect(card).toHaveTextContent("12,345 / 200,000 tokens");

    // 用量条是「按百分比撑宽的 div」，不是 svg 环。
    const meter = screen.getByRole("progressbar");
    expect(meter).toHaveAttribute("aria-valuenow", "42");
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("42%");
  });

  it("usedPercent 缺省时整卡不渲染", () => {
    const { container } = render(<ContextCard usedTokens={12345} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("usedPercent 为 0 时整卡不渲染（压缩后还没有新一轮响应，0 = 没有数据）", () => {
    // 宿主在压缩刚结束时推的是 0（SDK 用它表达「没有实测用量」），照数字画就是
    // 一张「0% 已用」的假卡 —— 与输入框那颗环同一个口径（0 与未知同语义）。
    const { container } = render(
      <ContextCard usedPercent={0} usedTokens={0} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("百分比取整并夹在 0–100 之间", () => {
    const { unmount } = render(<ContextCard usedPercent={12.6} />);
    expect(screen.getByTestId("session-rail-card-context")).toHaveTextContent(
      "13% 已用",
    );
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("13%");
    unmount();

    render(<ContextCard usedPercent={150} />);
    expect(screen.getByTestId("session-rail-card-context")).toHaveTextContent(
      "100% 已用",
    );
    expect(
      screen.getByTestId("session-rail-context-meter-fill").style.width,
    ).toBe("100%");
  });

  it("给了 onOpenPanel 才出现「打开面板」按钮，点了回调一次", () => {
    const onOpenPanel = vi.fn();
    const { unmount } = render(<ContextCard usedPercent={42} />);
    expect(
      screen.queryByRole("button", { name: "打开面板" }),
    ).not.toBeInTheDocument();
    unmount();

    render(<ContextCard usedPercent={42} onOpenPanel={onOpenPanel} />);
    fireEvent.click(screen.getByRole("button", { name: "打开面板" }));
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
  });

  it("缺 tokens / window（老宿主只发 percent）时不画 tokens 行，百分比照常", () => {
    // 向后兼容的那一档：老宿主、以及只有百分比的用量重放，都给不出 tokens。
    // 缺字段是「这一份没说」，不是 0 —— 不画那一行，也不写「0 / 0 tokens」。
    render(<ContextCard usedPercent={42} />);

    const card = screen.getByTestId("session-rail-card-context");
    expect(card).toHaveTextContent("42% 已用");
    expect(screen.queryByTestId("session-rail-context-tokens")).toBeNull();
  });
});
