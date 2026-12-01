import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "./test-utils";
import {
  TurnChanges,
  estimateTurnChangesHeight,
  fileNameOf,
  type TurnChangesProps,
} from "../../src/components/TurnChanges";

/**
 * 对话流里「本轮的改动条」的展示口径（spec desktop/desktop-session-rail.md
 * 「对话流本轮的改动条」）。
 *
 * 这一层只钉用户看到的字与形状：一个文件不带标题行、多个文件给标题与合计、
 * 超出 3 个收成「还有 N 个文件」并可展开收起、点行/点撤销把东西交回去。
 * 数据怎么聚合（成功、累加、Write 覆盖、轮边界）由 turnChanges.test.ts 钉。
 */

const change = (path: string, additions: number, deletions: number) => ({
  path,
  additions,
  deletions,
});

/**
 * 受控的改动条：展开态由外面持有 —— 真实调用方是 MessageList，它按「轮」记在
 * 页面 state 里。组件自己存的话，虚拟行一卸载（新消息插进来、滚出视口再回来）
 * 用户什么都没做，它就变回收起了。
 */
const Controlled = (
  props: Omit<TurnChangesProps, "expanded" | "onToggleExpanded">,
) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <TurnChanges
      {...props}
      expanded={expanded}
      onToggleExpanded={setExpanded}
    />
  );
};

describe("TurnChanges", () => {
  it("没有改动时什么都不渲染（不留空行 / 空盒子）", () => {
    const { container } = render(<Controlled changes={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("只有一个文件：只有一行文件行，没有标题行，撤销在同一行右侧", () => {
    const onOpenFile = vi.fn();
    const onUndo = vi.fn();
    const changes = [change("src/main.ts", 12, 3)];

    render(
      <Controlled changes={changes} onOpenFile={onOpenFile} onUndo={onUndo} />,
    );

    expect(screen.queryByText(/本轮改动/)).toBeNull();
    const rows = screen.getAllByTestId("turn-changes-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("main.ts");
    expect(rows[0]).toHaveTextContent("src");
    expect(rows[0]).toHaveTextContent("+12");
    // 减号是 U+2212，不是连字符
    expect(rows[0]).toHaveTextContent("\u22123");
    expect(rows[0]).toHaveAttribute("title", "src/main.ts");

    fireEvent.click(rows[0]);
    expect(onOpenFile).toHaveBeenCalledWith("src/main.ts");

    fireEvent.click(screen.getByTestId("turn-changes-undo"));
    expect(onUndo).toHaveBeenCalledWith(changes);
  });

  it("两三个文件：标题行给文件数与合计增删，文件全部列出、没有折叠入口", () => {
    render(
      <Controlled
        changes={[change("src/a.ts", 3, 1), change("web/b/c.tsx", 7, 2)]}
      />,
    );

    const bar = screen.getByTestId("turn-changes");
    expect(bar).toHaveTextContent("本轮改动 2 个文件");
    expect(bar).toHaveTextContent("+10");
    expect(bar).toHaveTextContent("\u22123");

    const rows = screen.getAllByTestId("turn-changes-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("a.ts");
    expect(rows[1]).toHaveTextContent("c.tsx");
    expect(rows[1]).toHaveTextContent("web/b");
    expect(screen.queryByTestId("turn-changes-more")).toBeNull();
  });

  it("超过三个：默认三行 + 「还有 N 个文件」，点开展开、再点收起", () => {
    const changes = Array.from({ length: 5 }, (_, index) =>
      change(`src/file${index}.ts`, index + 1, 0),
    );
    render(<Controlled changes={changes} />);

    expect(screen.getAllByTestId("turn-changes-row")).toHaveLength(3);
    const more = screen.getByTestId("turn-changes-more");
    expect(more).toHaveTextContent("还有 2 个文件");
    expect(more).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(more);
    expect(screen.getAllByTestId("turn-changes-row")).toHaveLength(5);
    expect(screen.getByTestId("turn-changes-more")).toHaveTextContent("收起");
    expect(screen.getByTestId("turn-changes-more")).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.click(screen.getByTestId("turn-changes-more"));
    expect(screen.getAllByTestId("turn-changes-row")).toHaveLength(3);
    expect(screen.getByTestId("turn-changes-more")).toHaveTextContent(
      "还有 2 个文件",
    );
  });

  it("没给 onOpenFile 时行不可点（静态行），没给 onUndo 时不出撤销", () => {
    render(<Controlled changes={[change("src/main.ts", 1, 0)]} />);

    const row = screen.getAllByTestId("turn-changes-row")[0];
    expect(row.tagName).toBe("DIV");
    expect(screen.queryByTestId("turn-changes-undo")).toBeNull();
  });
});

describe("改动条的估高与路径拆分", () => {
  it("文件越多估得越高，一个文件不占标题行的高度", () => {
    expect(estimateTurnChangesHeight(0)).toBe(0);
    expect(estimateTurnChangesHeight(1)).toBeLessThan(
      estimateTurnChangesHeight(2),
    );
    // 超过 3 个多一行「还有 N 个文件」
    expect(estimateTurnChangesHeight(3)).toBeLessThan(
      estimateTurnChangesHeight(4),
    );
    // 4 个以上不再长（收起态最多 3 行 + 折叠入口）
    expect(estimateTurnChangesHeight(9)).toBe(estimateTurnChangesHeight(4));
  });

  it("文件名取末段，两种分隔符都认", () => {
    expect(fileNameOf("src/a/b.ts")).toBe("b.ts");
    expect(fileNameOf("C:\\work\\main.ts")).toBe("main.ts");
    expect(fileNameOf("main.ts")).toBe("main.ts");
  });
  it("工作区外的文件：这行只作记录，不给点击入口（spec 场景 34）", () => {
    const onOpenFile = vi.fn();
    render(
      <Controlled
        changes={[change("/tmp/scratch/a.ts", 4, 0)]}
        onOpenFile={onOpenFile}
        roots={["/repo"]}
      />,
    );

    const rows = screen.getAllByTestId("turn-changes-row");
    expect(rows).toHaveLength(1);
    // 静态行：渲染成 div 而不是 button —— 不给 hover 面、不进 Tab 序列。
    expect(rows[0].tagName).toBe("DIV");
    expect(rows[0]).toHaveAttribute("data-outside");
    // 名字、目录、增删照旧显示：这一轮改了多少仍然是事实。
    expect(rows[0]).toHaveTextContent("a.ts");
    expect(rows[0]).toHaveTextContent("+4");

    // 为什么打不开挂在悬停气泡上（中文），不用原生 `title`：后者的浮层由浏览器
    // 自己画、样式压不住，晚约一秒才出，也留不进截图。
    expect(rows[0]).not.toHaveAttribute("title");
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveTextContent(
      "这个文件不在本会话的目录内，无法在这里打开。",
    );
    // 悬停真会把它显出来（外层是气泡的触发器，不是行本身）。
    fireEvent.mouseEnter(rows[0].parentElement!);
    expect(tooltip.className).toContain("visible");

    fireEvent.click(rows[0]);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("同一轮里根内的行照旧可点，只有根外那行不可点", () => {
    const onOpenFile = vi.fn();
    render(
      <Controlled
        changes={[change("/repo/src/a.ts", 1, 0), change("/tmp/b.ts", 2, 0)]}
        onOpenFile={onOpenFile}
        roots={["/repo"]}
      />,
    );

    const rows = screen.getAllByTestId("turn-changes-row");
    expect(rows[0].tagName).toBe("BUTTON");
    expect(rows[0]).not.toHaveAttribute("data-outside");
    expect(rows[1].tagName).toBe("DIV");
    // 只断掉入口，不额外加灰度：class 与「本来就没有 onOpenFile」的静态行完全一样
    //（CC 的静态行那套样式里也没有任何颜色类）。
    expect(rows[1].className).toBe("turn-changes-row turn-changes-row--static");
    // 外面多一层气泡容器，它得把这个位置占住（CSS 里换回满宽的那个类名）。
    expect(rows[1].parentElement?.className).toContain("turn-changes-row-wrap");

    fireEvent.click(rows[0]);
    expect(onOpenFile).toHaveBeenCalledWith("/repo/src/a.ts");
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it("没给根目录时不判：每一行都可点（老宿主没推附加目录）", () => {
    render(
      <Controlled changes={[change("/tmp/a.ts", 1, 0)]} onOpenFile={vi.fn()} />,
    );
    expect(screen.getAllByTestId("turn-changes-row")[0].tagName).toBe("BUTTON");
  });
});
