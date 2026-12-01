import { describe, it, expect, vi, afterEach } from "vitest";
import {
  render,
  fireEvent,
  screen,
  act,
  waitFor,
} from "@testing-library/react";
import React from "react";
import { FilePane, type FilePaneProps } from "../../src/components/FilePane";
import type { FileViewState, OpenFileTab } from "../../src/types";
import { pinScrollBoxHeight } from "./test-utils";

/**
 * 文件面板正文（spec desktop-file-panel.md「文件以一级 Tab 排列」）与
 * 文件内查找跳行、工具条动作。
 *
 * 一个文件一个一级 tab 之后，FilePane 只认两个形态：`file`（这个 tab 绑定的
 * 那个文件）和没有 `file`（空面板：目录树 ＋ 引导空态）。标签栏本身（文件名、同名后缀、关闭、右键
 * 菜单）在 desktopFileTabs.test.tsx 里覆盖。
 */

const fileView = (
  path: string,
  content = "alpha one\nalpha two\n",
): FileViewState => ({ path, host: "local", content });

const openFile = (path: string, content?: string): OpenFileTab => ({
  path,
  fileView: fileView(path, content),
});

const renderPane = (props: Partial<FilePaneProps> = {}) => {
  const handlers = {
    onOpenFileInPanel: vi.fn(),
    onCloseTab: vi.fn(),
    onTreeVisibleChange: vi.fn(),
    onTreeWidthChange: vi.fn(),
  };
  const view = render(
    <FilePane
      file={openFile("/work/a/src/app.ts")}
      width={480}
      workdir="/work/a"
      {...handlers}
      {...props}
    />,
  );
  return { ...handlers, ...view };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "clipboard", {
    value: undefined,
    configurable: true,
  });
});

describe("文件面板正文（spec「文件以一级 Tab 排列」场景 3）", () => {
  it("正文顶部只有一行工具条，没有第二条文件标签带", () => {
    renderPane();
    expect(screen.queryByTestId("file-tab-strip")).toBeNull();
    expect(screen.queryAllByTestId("file-tab")).toHaveLength(0);
    // 路径在工具条上（tab 上只有文件名）。
    expect(screen.getByTestId("file-pane")).toHaveTextContent("app.ts");
  });

  it("已删除的文件：内容区提示 + 「关闭标签」关掉这个 tab（场景 13）", () => {
    const handlers = renderPane({
      file: { path: "/work/a/src/gone.ts", deleted: true },
    });
    expect(screen.getByTestId("file-pane-deleted")).toHaveTextContent(
      "文件已不存在",
    );
    fireEvent.click(screen.getByTestId("file-pane-deleted-close"));
    expect(handlers.onCloseTab).toHaveBeenCalledTimes(1);
  });
});

describe("空面板的引导空态（spec「文件面板的引导空态」场景 1-2、5）", () => {
  const vscode = () =>
    ({
      postMessage: vi.fn(),
      getState: vi.fn(),
      setState: vi.fn(),
    }) as unknown as FilePaneProps["vscode"];
  const hint = () => screen.getByTestId("file-pane-empty-none");

  it("宿主没有树列（没 vscode）：只提消息里的文件路径", () => {
    renderPane({ file: undefined });
    // 1030 评论：标题行「打开的文件会显示在这里」已拿掉，只留引导句。
    expect(hint()).toHaveTextContent("点击消息里的文件路径");
    expect(hint()).not.toHaveTextContent("文件树");
  });

  it("树被用户收起、对话里也没有文件路径：只给「先展开文件树」这一条路", () => {
    renderPane({
      file: undefined,
      treeRoot: "/work/a",
      treeVisible: false,
      vscode: vscode(),
    });
    expect(hint()).toHaveTextContent(
      "用工具条的树开关展开文件树，再点其中的文件",
    );
  });

  it("树被收起、对话里有文件路径：消息路径与展开树并列", () => {
    renderPane({
      file: undefined,
      treeRoot: "/work/a",
      treeVisible: false,
      vscode: vscode(),
      hasConversationFilePaths: true,
    });
    expect(hint()).toHaveTextContent(
      "点击消息里的文件路径，或用工具条的树开关展开文件树",
    );
  });

  it("树在屏上：引导改口为目录树，不再提消息路径", () => {
    renderPane({ file: undefined, treeRoot: "/work/a", vscode: vscode() });
    expect(hint()).toHaveTextContent("点击目录树中的文件");
    expect(hint()).not.toHaveTextContent("消息里的文件路径");
  });

  it("树在屏上且对话有文件：两条入口并列", () => {
    renderPane({
      file: undefined,
      treeRoot: "/work/a",
      vscode: vscode(),
      hasConversationFilePaths: true,
    });
    expect(hint()).toHaveTextContent(
      "点击目录树中的文件，或点击消息里的文件路径",
    );
  });

  it("不列对话读写过的文件，也没有「返回文件列表」（清单已按 CC 删掉）", () => {
    renderPane({ file: undefined, hasConversationFilePaths: true });
    expect(screen.queryByTestId("file-pane-conversation-files")).toBeNull();
    expect(screen.queryByTestId("file-pane-back-to-list")).toBeNull();
  });
});

describe("文件面板内查找与跳行（spec 场景 1-9）", () => {
  const CONTENT = "alpha one\nalpha two\nalpha three\n";

  it("工具条的查找按钮打开查找条，焦点进输入框（场景 1）", () => {
    renderPane({ file: openFile("/work/a/src/app.ts", CONTENT) });
    expect(screen.queryByTestId("file-pane-find")).toBeNull();
    fireEvent.click(screen.getByTestId("file-pane-find-trigger"));
    const input = screen.getByTestId("file-pane-find-input");
    expect(input).toHaveFocus();
  });

  it("Ctrl/Cmd+F 打开查找条，Esc 关闭（场景 1/5）", () => {
    renderPane({ file: openFile("/work/a/src/app.ts", CONTENT) });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(screen.getByTestId("file-pane-find")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId("file-pane-find-input"), {
      key: "Escape",
    });
    expect(screen.queryByTestId("file-pane-find")).toBeNull();
  });

  it("输入关键字给出命中数，并把命中的文本标成高亮（场景 2）", async () => {
    const { container } = renderPane({
      file: openFile("/work/a/src/app.ts", CONTENT),
    });
    await screen.findByTestId("file-pane-line-1");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.change(screen.getByTestId("file-pane-find-input"), {
      target: { value: "two" },
    });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/1");
    await waitFor(() =>
      expect(container.querySelectorAll(".file-pane-find-hit")).toHaveLength(1),
    );
    expect(container.querySelector(".file-pane-find-hit")).toHaveTextContent(
      "two",
    );
  });

  it("回车 / Shift+回车在命中之间跳，并跟着滚到那一行（场景 2/3）", async () => {
    const { container } = renderPane({
      file: openFile("/work/a/src/app.ts", CONTENT),
    });
    await screen.findByTestId("file-pane-line-1");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = screen.getByTestId("file-pane-find-input");
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/3");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("2/3");
    await waitFor(() =>
      expect(
        container.querySelectorAll(".file-pane-find-hit--current"),
      ).toHaveLength(1),
    );

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/3");
  });

  it("区分大小写 / 全词 / 正则三个开关（场景 4）", async () => {
    const { container } = renderPane({
      file: openFile("/work/a/src/app.ts", "Alpha\nalpha\nbeta\n"),
    });
    await screen.findByTestId("file-pane-line-1");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = screen.getByTestId("file-pane-find-input");
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/2");

    fireEvent.click(screen.getByTestId("file-pane-find-case"));
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/1");

    fireEvent.click(screen.getByTestId("file-pane-find-case"));
    fireEvent.change(input, { target: { value: "bet" } });
    fireEvent.click(screen.getByTestId("file-pane-find-word"));
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent(
      "无匹配结果",
    );

    fireEvent.click(screen.getByTestId("file-pane-find-word"));
    fireEvent.click(screen.getByTestId("file-pane-find-regex"));
    fireEvent.change(input, { target: { value: "a\\w+" } });
    await waitFor(() =>
      expect(
        container.querySelectorAll(".file-pane-find-hit").length,
      ).toBeGreaterThan(0),
    );
  });

  it("非法正则给出可读提示、不崩（场景 3）", () => {
    renderPane({ file: openFile("/work/a/src/app.ts", CONTENT) });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.click(screen.getByTestId("file-pane-find-regex"));
    fireEvent.change(screen.getByTestId("file-pane-find-input"), {
      target: { value: "a(" },
    });
    expect(screen.getByTestId("file-pane-find-count").textContent).toContain(
      "正则表达式无效",
    );
  });

  it("跳行：合法行号滚到那一行，越界给范围提示（场景 7/8）", async () => {
    const restore = pinScrollBoxHeight(".file-pane-scroll", 200);
    const { container } = renderPane({
      file: openFile(
        "/work/a/src/app.ts",
        Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
      ),
    });
    try {
      await screen.findByTestId("file-pane-line-1");
      fireEvent.click(screen.getByTestId("file-pane-find-trigger"));
      const goto = screen.getByTestId("file-pane-goto-input");

      fireEvent.change(goto, { target: { value: "999" } });
      fireEvent.keyDown(goto, { key: "Enter" });
      expect(screen.getByTestId("file-pane-goto-error")).toHaveTextContent(
        "有效范围 1-80",
      );

      fireEvent.change(goto, { target: { value: "60" } });
      fireEvent.keyDown(goto, { key: "Enter" });
      expect(screen.queryByTestId("file-pane-goto-error")).toBeNull();
      await waitFor(() => {
        const scroller = container.querySelector<HTMLElement>(".cm-scroller");
        expect(scroller).not.toBeNull();
        expect(scroller!.scrollTop).toBeGreaterThan(0);
      });
    } finally {
      restore();
    }
  });

  it("markdown/图片这类没有行概念的视图不打开查找（场景 6）", () => {
    renderPane({
      file: {
        path: "/work/a/logo.png",
        fileView: {
          path: "/work/a/logo.png",
          host: "local",
          imageBase64: "data:image/png;base64,AAAA",
        },
      },
    });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(screen.queryByTestId("file-pane-find")).toBeNull();
  });

  it("换成另一个文件（另一个 tab 的内容）时命中计数与高亮不残留（场景 9）", () => {
    const { container, rerender } = renderPane({
      file: openFile("/work/a/src/app.ts", CONTENT),
    });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.change(screen.getByTestId("file-pane-find-input"), {
      target: { value: "alpha" },
    });
    expect(screen.getByTestId("file-pane-find-count")).toHaveTextContent("1/3");

    rerender(
      <FilePane
        file={openFile("/work/a/src/other.ts", "nothing here\n")}
        width={480}
        workdir="/work/a"
      />,
    );
    expect(container.querySelectorAll(".file-pane-find-hit")).toHaveLength(0);
  });
});

describe("文件面板工具条：复制路径与目录树开关（spec 场景 8、目录树场景 1）", () => {
  it("复制路径写进剪贴板的是完整路径", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderPane({ file: openFile("/work/a/src/app.ts") });
    await act(async () => {
      fireEvent.click(screen.getByTestId("file-copy-path"));
    });
    expect(writeText).toHaveBeenCalledWith("/work/a/src/app.ts");
  });

  it("目录树开关按 aria-pressed 反映可见状态", () => {
    const handlers = renderPane({ treeRoot: "/work/a", treeVisible: true });
    const toggle = screen.getByTestId("file-pane-tree-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(handlers.onTreeVisibleChange).toHaveBeenCalledWith(false);
  });

  it("「在文件树中显示」逐级展开父目录并滚到那一行（场景 8/6）", () => {
    const vscode = {
      postMessage: vi.fn(),
      getState: vi.fn(),
      setState: vi.fn(),
    };
    renderPane({
      file: openFile("/work/a/src/deep/app.ts"),
      treeRoot: "/work/a",
      vscode,
      onTreeVisibleChange: vi.fn(),
    });
    fireEvent.click(screen.getByTestId("file-pane-reveal-in-tree"));
    const requested = vscode.postMessage.mock.calls
      .map((call) => call[0])
      .filter((msg) => msg.command === "desktopListDirectory")
      .map((msg) => msg.path);
    expect(requested).toEqual(
      expect.arrayContaining(["/work/a", "/work/a/src", "/work/a/src/deep"]),
    );
  });

  it("工作根之外的文件不给这个入口（场景 15）", () => {
    renderPane({
      file: openFile("/tmp/timeline-done.png"),
      treeRoot: "/work/a",
      vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() },
    });
    expect(
      screen.queryByTestId("file-pane-reveal-in-tree"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("file-copy-path")).toBeInTheDocument();
  });

  it("命中后那一行亮一次，1.2s 后熄灭（场景 8）", () => {
    renderPane({
      file: openFile("/work/a/src/app.ts"),
      treeRoot: "/work/a",
      vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() },
    });
    const reply = (
      path: string,
      entries: Array<{ name: string; type: "dir" | "file" }>,
    ) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              command: "desktopDirEntries",
              path,
              entries,
              total: entries.length,
            },
          }),
        );
      });
    reply("/work/a", [{ name: "src", type: "dir" }]);
    reply("/work/a/src", [{ name: "app.ts", type: "file" }]);
    const rowEl = () =>
      document.querySelector('[data-tree-path="/work/a/src/app.ts"]');
    expect(rowEl()).not.toBeNull();
    expect(rowEl()).not.toHaveClass("file-tree-row--revealed");

    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId("file-pane-reveal-in-tree"));
    expect(rowEl()).toHaveClass("file-tree-row--revealed");
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(rowEl()).not.toHaveClass("file-tree-row--revealed");
    vi.useRealTimers();
  });

  it("筛选框里有字时先清筛选再定位（场景 16）", () => {
    renderPane({
      file: openFile("/work/a/src/app.ts"),
      treeRoot: "/work/a",
      vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() },
    });
    fireEvent.change(screen.getByTestId("file-tree-filter"), {
      target: { value: "app" },
    });
    expect(screen.getByTestId("file-tree-filter")).toHaveValue("app");

    fireEvent.click(screen.getByTestId("file-pane-reveal-in-tree"));

    expect(screen.getByTestId("file-tree-filter")).toHaveValue("");
  });
});
