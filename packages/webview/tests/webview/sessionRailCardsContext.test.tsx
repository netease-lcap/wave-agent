import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "./test-utils";
import { ContextCard } from "../../src/components/sessionRailCards/ContextCard";
import { UsageCard } from "../../src/components/sessionRailCards/UsageCard";
import { ChangesCard } from "../../src/components/sessionRailCards/ChangesCard";

/**
 * 对话信息栏三张卡的展示口径（spec desktop-session-rail.md「列里的一张卡」）。
 *
 * 这一层只钉「给了数之后用户看到的字」：摘要里的数字怎么格式化、tokens / 费用
 * 的具体串、空数据整卡不出现、超出 maxRows 的收尾行。数据从哪来、卡片挂在哪里
 * 由接入方（ChatApp）负责，不在这一层。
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
});

describe("本次用量卡", () => {
  it("渲染耗时摘要、各项 tokens 与费用", () => {
    render(
      <UsageCard
        inputTokens={1234}
        outputTokens={567}
        cacheReadTokens={8901}
        durationMs={1200}
        costUsd={0.0123}
      />,
    );

    const card = screen.getByTestId("session-rail-card-usage");
    expect(within(card).getByText("本次用量")).toBeInTheDocument();
    expect(card).toHaveTextContent("1.2s");
    expect(card).toHaveTextContent("输入");
    expect(card).toHaveTextContent("1,234 tokens");
    expect(card).toHaveTextContent("输出");
    expect(card).toHaveTextContent("567 tokens");
    expect(card).toHaveTextContent("缓存读");
    expect(card).toHaveTextContent("8,901 tokens");
    expect(card).toHaveTextContent("$0.0123");
  });

  it("一分钟以上的耗时给成分与秒", () => {
    render(<UsageCard durationMs={123000} />);
    expect(screen.getByTestId("session-rail-card-usage")).toHaveTextContent(
      "2m 3s",
    );
  });

  it("所有字段都缺时整卡不渲染", () => {
    const { container } = render(<UsageCard />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("改动卡", () => {
  const files = [
    { path: "src/a.ts", status: "added" as const, additions: 3, deletions: 1 },
    {
      path: "web/b/c.tsx",
      status: "modified" as const,
      additions: 7,
      deletions: 0,
    },
  ];

  it("摘要给文件数与增删总数，行给末段文件名与完整路径 title", () => {
    render(<ChangesCard files={files} />);

    const card = screen.getByTestId("session-rail-card-changes");
    expect(within(card).getByText("改动")).toBeInTheDocument();
    const summary = card.querySelector(".session-rail-card-summary");
    expect(summary).toHaveTextContent("2 个文件 +10 / -1");

    const rows = card.querySelectorAll("[data-status]");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("title", "src/a.ts");
    expect(rows[0]).toHaveTextContent("a.ts");
    expect(rows[0]).toHaveTextContent("+3");
    expect(rows[0]).toHaveTextContent("-1");
    // 长路径只显示末段，中间目录不出现在行里。
    expect(rows[1]).toHaveTextContent("c.tsx");
    expect(rows[1]).not.toHaveTextContent("web/b");
  });

  it("files 为空时整卡不渲染", () => {
    const { container } = render(<ChangesCard files={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("超出 maxRows 只列 5 行，余量收成一行不可点的「还有 N 个文件」", () => {
    const many = Array.from({ length: 6 }, (_, index) => ({
      path: `src/file${index}.ts`,
      status: "modified" as const,
      additions: 1,
      deletions: 1,
    }));
    render(<ChangesCard files={many} />);

    const card = screen.getByTestId("session-rail-card-changes");
    expect(card.querySelectorAll("[data-status]")).toHaveLength(5);
    const more = screen.getByTestId("session-rail-changes-more");
    expect(more).toHaveTextContent("还有 1 个文件");
    expect(more.tagName).toBe("DIV");
  });

  it("给了 onOpenFile 时行可点并回传完整路径，没给时只是静态行", () => {
    const onOpenFile = vi.fn();
    const { unmount } = render(
      <ChangesCard files={files} onOpenFile={onOpenFile} />,
    );
    const card = screen.getByTestId("session-rail-card-changes");
    const firstRow = card.querySelector("[data-status]") as HTMLElement;
    expect(firstRow.tagName).toBe("BUTTON");
    fireEvent.click(firstRow);
    expect(onOpenFile).toHaveBeenCalledWith("src/a.ts");
    unmount();

    render(<ChangesCard files={files} />);
    expect(
      screen
        .getByTestId("session-rail-card-changes")
        .querySelectorAll("button.session-rail-row"),
    ).toHaveLength(0);
  });
});
