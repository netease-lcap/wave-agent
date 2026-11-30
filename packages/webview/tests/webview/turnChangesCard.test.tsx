import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "./test-utils";
import {
  TurnChanges,
  estimateTurnChangesHeight,
  fileNameOf,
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

describe("TurnChanges", () => {
  it("没有改动时什么都不渲染（不留空行 / 空盒子）", () => {
    const { container } = render(<TurnChanges changes={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("只有一个文件：只有一行文件行，没有标题行，撤销在同一行右侧", () => {
    const onOpenFile = vi.fn();
    const onUndo = vi.fn();
    const changes = [change("src/main.ts", 12, 3)];

    render(
      <TurnChanges changes={changes} onOpenFile={onOpenFile} onUndo={onUndo} />,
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
      <TurnChanges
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
    render(<TurnChanges changes={changes} />);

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
    render(<TurnChanges changes={[change("src/main.ts", 1, 0)]} />);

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
});
