import { describe, it, expect, vi, afterEach } from "vitest";
import {
  render,
  fireEvent,
  screen,
  act,
  waitFor,
} from "@testing-library/react";
import React from "react";
import { SingleFilePane } from "./filePaneHarness";
import { pinScrollBoxHeight } from "./test-utils";
import {
  clearSelection,
  openCommentAt,
  openCommentMenuAt,
  selectLines,
} from "./commentEntryHarness";
import type { FileItem, FileViewState, VsCodeApi } from "../../src/types";

function makeFileView(overrides: Partial<FileViewState> = {}): FileViewState {
  return {
    path: "/work/a/src/app.ts",
    host: "local",
    content: "const a = 1;\nconst b = 2;\n",
    ...overrides,
  };
}

function makeFileItem(
  name: string,
  path: string,
  relativePath: string,
  isDirectory = false,
): FileItem {
  const extensionMatch = name.match(/\.([^.]+)$/);
  return {
    path,
    relativePath,
    name,
    extension: extensionMatch ? extensionMatch[1] : "",
    icon: isDirectory ? "codicon-folder" : "codicon-file",
    isDirectory,
  };
}

function makeVscode() {
  return {
    postMessage: vi.fn(),
    getState: vi.fn(),
    setState: vi.fn(),
  };
}

/** Simulate the host's broadcast reply to a requestFileSuggestions request. */
function sendSuggestionsResponse(requestId: string, suggestions: FileItem[]) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          command: "fileSuggestionsResponse",
          suggestions,
          filterText: "",
          requestId,
        },
      }),
    );
  });
}

function sendSuggestionsError(requestId: string) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { command: "fileSuggestionsError", error: "boom", requestId },
      }),
    );
  });
}

/** Wait for the (debounced) requestFileSuggestions post and return its id. */
async function waitForSearchRequest(
  vscode: ReturnType<typeof makeVscode>,
  filterText: string,
): Promise<string> {
  await waitFor(
    () => {
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "requestFileSuggestions",
          filterText,
        }),
      );
    },
    { timeout: 3000 },
  );
  const calls = vscode.postMessage.mock.calls.map((c) => c[0]);
  const call = calls
    .filter(
      (c) =>
        c.command === "requestFileSuggestions" && c.filterText === filterText,
    )
    .pop();
  return call.requestId as string;
}

/** Line numbers CodeMirror renders in the gutter for the current viewport. The
 *  gutter also carries a zero-height element it measures its width with — that
 *  one is not a line number. */
function gutterNumbers(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll(".cm-lineNumbers .cm-gutterElement"))
    .filter((el) => el.getBoundingClientRect().height > 0)
    .map((el) => el.textContent ?? "")
    .filter((text) => text !== "");
}

/** 悬停 ＋ 落在哪一行由 CodeMirror 报（lineAtClientY）；jsdom 里量不出真实行
 *  高，这里把那一行钉住，让面板拿到一个确定的命中结果。必须在渲染之前装好。 */
function stubHoveredLine(line: number, height = 20) {
  const lib = window.WaveEditor!;
  const original = lib.createReadOnlyCodeView.bind(lib);
  vi.spyOn(lib, "createReadOnlyCodeView").mockImplementation(
    (parent, options) => ({
      ...original(parent, options),
      lineAtClientY: () => ({ line, top: 0, height }),
    }),
  );
}

function renderPane(
  options: {
    fileView?: FileViewState | null;
    width?: number;
    workdir?: string;
    onOpenExternal?: (path: string) => void;
    vscode?: VsCodeApi;
    onOpenFileInPanel?: (path: string) => void;
    onAddComment?: (text: string) => void;
    onMarkdownViewChange?: (view: "preview" | "source") => void;
    markdownView?: "preview" | "source";
    treeRoot?: string;
    paneId?: string;
  } = {},
) {
  const fileView =
    options.fileView === undefined ? makeFileView() : options.fileView;
  const props = {
    fileView,
    width: options.width ?? 420,
    onOpenExternal: options.onOpenExternal,
    workdir: options.workdir,
    vscode: options.vscode,
    onOpenFileInPanel: options.onOpenFileInPanel,
    onAddComment: options.onAddComment,
    onMarkdownViewChange: options.onMarkdownViewChange,
    markdownView: options.markdownView,
    treeRoot: options.treeRoot,
    paneId: options.paneId,
  };
  const result = render(<SingleFilePane {...props} />);
  const rerenderWith = (next: FileViewState | null) =>
    result.rerender(<SingleFilePane {...props} fileView={next} />);
  return { ...result, rerenderWith };
}

describe("FilePane", () => {
  it("shows the placeholder when no file is open", () => {
    renderPane({ fileView: null });
    // 1030 评论：空态只留引导句（原先上面那行「打开的文件会显示在这里」已拿掉），
    // `file-pane-empty-none` 这个 testid 迁到了引导句上。这句按「树在不在屏上 ×
    // 对话里有没有文件路径」分支（spec「文件面板的引导空态」场景 1）；这个夹具没有
    // vscode ⇒ 宿主没有树列，那一档只提消息里的文件路径。各档的分支断言在
    // filePaneTabs.test.tsx。
    expect(screen.getByTestId("file-pane-empty-none")).toHaveTextContent(
      "点击消息里的文件路径",
    );
    expect(screen.queryByTestId("file-open-external")).not.toBeInTheDocument();
  });

  it("keeps the 文件 title in the empty state (no close button — 一级 tab 控制关闭)", () => {
    renderPane({ fileView: null });
    const toolbar = screen
      .getByTestId("file-pane")
      .querySelector(".preview-pane-toolbar");
    expect(
      toolbar?.querySelector(".desktop-panel-toolbar-title")?.textContent,
    ).toBe("文件");
    expect(screen.queryByTestId("file-close")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/本地|^prod$/, { selector: ".file-pane-host" }),
    ).not.toBeInTheDocument();
  });

  it("shows the host badge and path in the toolbar", () => {
    renderPane({ workdir: "/work/a" });
    const toolbar = screen
      .getByTestId("file-pane")
      .querySelector(".preview-pane-toolbar");
    expect(toolbar?.querySelector(".file-pane-host")?.textContent).toBe("本地");
    expect(toolbar?.querySelector(".file-pane-path")?.textContent).toBe(
      "src/app.ts",
    );
    expect(screen.queryByText("文件")).not.toBeInTheDocument();
  });

  it("trims over-long paths with a middle ellipsis, keeping the file name", () => {
    const long = `/repos/wave-agent/${"x".repeat(60)}/src/components/FilePane.tsx`;
    renderPane({ fileView: makeFileView({ path: long }) });
    // 路径现在也出现在文件标签的 title 上（多标签），这里要的是工具条那一份。
    const el = screen
      .getByTestId("file-pane")
      .querySelector(".preview-pane-toolbar [title]")!;
    expect(el.textContent).not.toBe(long);
    expect(el.textContent).toContain("…");
    expect(el.textContent?.endsWith("FilePane.tsx")).toBe(true);
  });

  it("shows the error state instead of content", () => {
    renderPane({
      fileView: {
        path: "/work/a/nope.ts",
        host: "local",
        error: "文件不存在：/work/a/nope.ts",
      },
    });
    expect(screen.getByText("文件不存在：/work/a/nope.ts")).toBeInTheDocument();
    expect(screen.queryByText("正在读取文件…")).not.toBeInTheDocument();
    expect(screen.queryAllByTestId("file-pane").length).toBe(1);
  });

  it("shows a loading state while the host reads the file", () => {
    renderPane({
      fileView: { path: "/work/a/src/app.ts", host: "local", loading: true },
    });
    expect(screen.getByText("正在读取文件…")).toBeInTheDocument();
  });

  it("renders an inlined base64 image for image files", () => {
    renderPane({
      workdir: "/work/a",
      fileView: {
        path: "/work/a/img/pic.png",
        host: "prod",
        imageBase64: "data:image/png;base64,AAAA",
      },
    });
    const img = screen.getByAltText("img/pic.png");
    expect(img).toBeInTheDocument();
    expect(img.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect(screen.queryByText("正在读取文件…")).not.toBeInTheDocument();
  });

  it("renders markdown content for .md files", () => {
    const { container } = renderPane({
      fileView: {
        path: "/work/a/README.md",
        host: "local",
        content: "# 标题\n\n正文 **加粗**",
      },
    });
    const md = container.querySelector(".file-pane-markdown");
    expect(md).not.toBeNull();
    expect(md?.querySelector("h1")?.textContent).toBe("标题");
    expect(md?.querySelector("p strong")?.textContent).toBe("加粗");
  });

  it("syntax-highlights fenced code blocks inside markdown", () => {
    const { container } = renderPane({
      fileView: {
        path: "/work/a/README.md",
        host: "local",
        content: "```ts\nconst x = 1;\n```",
      },
    });
    const code = container.querySelector(
      ".file-pane-markdown pre code.language-ts",
    );
    expect(code).not.toBeNull();
    expect(code?.querySelector("span.hljs-keyword")).not.toBeNull();
  });

  it("renders code files as numbered lines", async () => {
    const { container } = renderPane();
    const first = await screen.findByTestId("file-pane-line-1");
    const lines = container.querySelectorAll(".cm-line");
    expect(lines).toHaveLength(2);
    // 行号在 CodeMirror 的 gutter 里（`user-select: none` —— 全选永远圈不到）。
    expect(gutterNumbers(container)).toEqual(["1", "2"]);
    expect(first.textContent).toBe("const a = 1;");
    expect(screen.getByTestId("file-pane-line-2").textContent).toBe(
      "const b = 2;",
    );
  });

  it("syntax-highlights code lines with tokens", async () => {
    renderPane();
    const line = await screen.findByTestId("file-pane-line-1");
    // `HighlightStyle` 生成的是哈希类名（`ͼb` 这种），断言只能落在形状上：
    // 这一行被切成了多个 token span，文本本身没被改动。
    expect(line.querySelectorAll("span").length).toBeGreaterThan(0);
    expect(line.textContent).toBe("const a = 1;");
  });

  it("marks the requested line range as active", async () => {
    renderPane({
      fileView: makeFileView({ startLine: 1, endLine: 1 }),
    });
    const first = await screen.findByTestId("file-pane-line-1");
    expect(first.classList.contains("file-pane-line--active")).toBe(true);
    expect(
      screen
        .getByTestId("file-pane-line-2")
        .classList.contains("file-pane-line--active"),
    ).toBe(false);
  });

  it("drops the jump-to band while text is selected, and brings it back", async () => {
    // 两种底色不同屏：区间高亮是「这次 read 到哪几行」的淡提示，选区是强底色。
    // 同屏并存时读起来像「只选中了一半」，所以有非空选区就把带子整体撤掉
    // （Claude 桌面端的文件查看器就是这么做的），选区清掉再回来。
    renderPane({
      fileView: makeFileView({ startLine: 1, endLine: 1 }),
    });
    const band = () =>
      screen
        .getByTestId("file-pane-line-1")
        .classList.contains("file-pane-line--active");
    await waitFor(() => expect(band()).toBe(true));

    const viewer = screen.getByTestId("file-pane-viewer");
    viewer.focus();
    act(() => {
      document.execCommand("selectAll");
    });
    await waitFor(() => expect(band()).toBe(false));

    // 清掉选区的方式与用户一致：在正文里再点一下（落下光标），而不是把 DOM 选区
    // 拿空——后者 CodeMirror 收不到「编辑器内的选区变成光标」，状态里的选区还在。
    act(() => {
      const range = document.createRange();
      range.setStart(screen.getByTestId("file-pane-line-1"), 0);
      range.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await waitFor(() => expect(band()).toBe(true));
  });

  it("marks every line from startLine on when endLine is absent", async () => {
    renderPane({
      fileView: makeFileView({ startLine: 2 }),
    });
    const second = await screen.findByTestId("file-pane-line-2");
    expect(second.classList.contains("file-pane-line--active")).toBe(true);
    expect(
      screen
        .getByTestId("file-pane-line-1")
        .classList.contains("file-pane-line--active"),
    ).toBe(false);
  });

  it("scrolls to the start line when the opener carries one", async () => {
    const content =
      Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    // 正文区的高度来自面板外的布局：不先声明，60 行会把滚动盒撑满、落点被夹回 0。
    const restore = pinScrollBoxHeight(".file-pane-scroll", 100);
    try {
      renderPane({ fileView: makeFileView({ content, startLine: 56 }) });
      const line = await screen.findByTestId("file-pane-line-56");
      // 滚动归 CodeMirror 自己的 .cm-scroller：落点是「请求的行贴着可视区顶部
      // 往下两行」，所以断言行为（行的位置），不是像素算式。
      await waitFor(() => {
        const scroller = document.querySelector<HTMLElement>(".cm-scroller");
        expect(scroller).not.toBeNull();
        expect(scroller!.scrollTop).toBeGreaterThan(1000);
      });
      const scroller = document.querySelector<HTMLElement>(".cm-scroller")!;
      const offset =
        line.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(80);
    } finally {
      restore();
    }
  });

  it("keeps 全选 inside the file: Ctrl+A selects the code, nothing else", async () => {
    // 客户反馈的那条：只读正文是普通 DOM 行时，全选是整页选区，把工具栏路径、
    // 标签带、截断提示一起圈进去。桌面端「全选」走的正是这条编辑命令（Edit 菜单
    // 的 `role: selectAll`），所以这里也用它——与那个快捷键等价。
    const content = "const a = 1;\nconst b = 2;\n";
    renderPane({
      fileView: makeFileView({
        content,
        path: "/work/a/src/app.ts",
        truncated: true,
        totalLines: 9,
      }),
      workdir: "/work/a",
    });
    const viewer = await screen.findByTestId("file-pane-viewer");
    viewer.focus();
    act(() => {
      document.execCommand("selectAll");
    });
    // 选区就是这份文件的文字，一行不多一行不少（行号在 gutter 里，不进选区）。
    expect(window.getSelection()?.toString()).toBe(content.replace(/\n$/, ""));
    const selected = window.getSelection()?.toString() ?? "";
    expect(selected).not.toContain("src/app.ts"); // 工具栏路径
    expect(selected).not.toContain("app.ts"); // 标签名
    expect(selected).not.toContain("末尾内容可能缺失"); // 截断说明
  });

  it("gives the truncation note as a footnote under the code, without line counts", () => {
    // 对齐 Claude 桌面端文件查看器：底部一行次要色小字（`text-footnote
    // text-muted`），不报行数、不涂底色，也不在正文顶部 / 滚动区里 —— 早先是正文
    // 顶部的一条通栏横幅「文件共 N 行，仅显示前 N 行」。
    const content = "line 1\nline 2\n";
    const { rerenderWith } = renderPane({
      fileView: makeFileView({ content, truncated: true, totalLines: 2001 }),
    });
    const hint = screen.getByTestId("file-pane-truncated-hint");
    expect(hint.textContent).toBe("文件较大，末尾内容可能缺失");
    // 不报行数：文案里既没有总行数（2001）也没有已加载行数（2），一个数字都没有。
    expect(hint.textContent).not.toMatch(/\d/);
    // 在正文滚动区之外：不跟着正文滚走，也不会被代码区的全选圈进去。
    expect(hint.closest(".file-pane-scroll")).toBeNull();
    expect(hint.closest(".file-pane-code")).toBeNull();
    // 宿主没有给出总行数时是同一条说明（不再分「共 N 行」与「内容已截断」两种）。
    rerenderWith(makeFileView({ content, truncated: true }));
    expect(screen.getAllByTestId("file-pane-truncated-hint")).toHaveLength(1);
    expect(screen.getByTestId("file-pane-truncated-hint").textContent).toBe(
      "文件较大，末尾内容可能缺失",
    );
  });

  it("shows 本地 for local files and the host name for remote ones", () => {
    const { rerenderWith } = renderPane({
      fileView: makeFileView({ host: "local" }),
    });
    expect(screen.getByText("本地")).toBeInTheDocument();
    rerenderWith(makeFileView({ host: "prod" }));
    expect(screen.getByText("prod")).toBeInTheDocument();
    expect(screen.queryByText("本地")).not.toBeInTheDocument();
  });

  it("shows the workdir-relative path with the full path as title", () => {
    renderPane({ workdir: "/work/a" });
    const path = screen.getByText("src/app.ts");
    expect(path.getAttribute("title")).toBe("/work/a/src/app.ts");
  });

  it("shows the full path when it is not under the workdir", () => {
    renderPane({ workdir: "/other" });
    expect(screen.getByText("/work/a/src/app.ts")).toBeInTheDocument();
  });

  it("opens the file in the OS default app for local sessions", () => {
    const onOpenExternal = vi.fn();
    renderPane({ onOpenExternal });
    fireEvent.click(screen.getByTestId("file-open-external"));
    expect(onOpenExternal).toHaveBeenCalledWith("/work/a/src/app.ts");
  });

  it("hides the external-open button for remote files", () => {
    const onOpenExternal = vi.fn();
    renderPane({ fileView: makeFileView({ host: "prod" }), onOpenExternal });
    expect(screen.queryByTestId("file-open-external")).not.toBeInTheDocument();
  });

  it("hides the external-open button when no handler is wired", () => {
    renderPane({ onOpenExternal: undefined });
    expect(screen.queryByTestId("file-open-external")).not.toBeInTheDocument();
  });

  it("has no in-pane close button (关闭统一由一级 tab 控制)", () => {
    renderPane();
    expect(screen.queryByTestId("file-close")).not.toBeInTheDocument();
  });

  describe("line comments", () => {
    it("renders no comment affordance without a comment sink", async () => {
      const { container } = renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
      });
      // 先等代码视图挂上，否则「没有 data-comment-unit」只是一句尚未渲染的废话。
      await screen.findByTestId("file-pane-line-1");
      // No commentable units and no toolbar fallback (spec 场景 9).
      expect(container.querySelector("[data-comment-unit]")).toBeNull();
      expect(screen.queryByTestId("file-pane-comment")).not.toBeInTheDocument();
    });

    it("gives every rendered line a comment entry, with no button in the gutter", async () => {
      renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-1");
      expect(screen.getByTestId("file-pane-line-1")).toHaveAttribute(
        "data-comment-unit",
        "1",
      );
      expect(screen.getByTestId("file-pane-line-2")).toHaveAttribute(
        "data-comment-unit",
        "2",
      );
      expect(screen.queryByTestId("file-pane-line-3")).not.toBeInTheDocument();
      // No pointer over the code yet, so no hover ＋ either (spec 场景 10): the
      // button is the third entry on top of the menu and the selection chip.
      expect(screen.queryByTestId("file-pane-line-add")).toBeNull();

      openCommentMenuAt("file-pane-line-2");
      expect(screen.getByTestId("code-comment-menu-add")).toHaveTextContent(
        "添加评论",
      );
    });

    it("appends the comment with path, line number and line content", async () => {
      const onAddComment = vi.fn();
      renderPane({
        fileView: makeFileView({ content: "const a = 1;\nconst b = 2;\n" }),
        workdir: "/work/a",
        onAddComment,
      });
      await screen.findByTestId("file-pane-line-2");
      openCommentAt("file-pane-line-2");
      const box = await screen.findByTestId("line-comment-box");
      expect(box.querySelector(".line-comment-box-tag")).toHaveTextContent(
        "src/app.ts",
      );
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "这里要改" },
      });
      fireEvent.click(screen.getByTestId("line-comment-submit"));
      expect(onAddComment).toHaveBeenCalledWith(
        "**代码评论** · src/app.ts\n第 2 行「const b = 2;」\n\n这里要改",
      );
      // The box closes and the comment is not kept in the pane — only the
      // chat input has it (spec「文件面板行评论」场景 2).
      await waitFor(() =>
        expect(
          screen.queryByTestId("line-comment-box"),
        ).not.toBeInTheDocument(),
      );
    });

    it("submits with Enter and closes without submitting on Escape", async () => {
      const onAddComment = vi.fn();
      renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment,
      });
      await screen.findByTestId("file-pane-line-1");
      openCommentAt("file-pane-line-1");
      const input = await screen.findByTestId("line-comment-input");
      fireEvent.change(input, { target: { value: "first" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onAddComment).toHaveBeenCalledTimes(1);

      openCommentAt("file-pane-line-1");
      await screen.findByTestId("line-comment-input");
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "dropped" },
      });
      fireEvent.keyDown(screen.getByTestId("line-comment-input"), {
        key: "Escape",
      });
      await waitFor(() =>
        expect(
          screen.queryByTestId("line-comment-box"),
        ).not.toBeInTheDocument(),
      );
      expect(onAddComment).toHaveBeenCalledTimes(1);
    });

    it("discards the open box and its draft when the panel switches files", async () => {
      const { rerenderWith } = renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-1");
      openCommentAt("file-pane-line-1");
      await screen.findByTestId("line-comment-input");
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "半截草稿" },
      });
      rerenderWith(
        makeFileView({ path: "/work/a/src/other.ts", content: "x\ny\n" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByTestId("line-comment-box"),
        ).not.toBeInTheDocument(),
      );
    });

    it("comments the selected lines as a range when the selection is used", async () => {
      const onAddComment = vi.fn();
      renderPane({
        fileView: makeFileView({
          content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
        }),
        workdir: "/work/a",
        onAddComment,
      });
      await screen.findByTestId("file-pane-line-3");
      selectLines("file-pane-line-2", "file-pane-line-3");

      const chip = screen.getByTestId("code-comment-chip");
      expect(chip).toHaveAttribute("aria-label", "评论第 2–3 行");
      fireEvent.click(chip);

      // The box opens under the last commented line and says which range it is.
      expect(await screen.findByTestId("line-comment-input")).toHaveAttribute(
        "placeholder",
        "评论第 2–3 行…",
      );
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "这两行一起改" },
      });
      fireEvent.click(screen.getByTestId("line-comment-submit"));
      expect(onAddComment).toHaveBeenCalledWith(
        "**代码评论** · src/app.ts\n第 2–3 行「const b = 2; const c = 3;」\n\n这两行一起改",
      );
    });

    it("drops the selection button once the selection is gone", async () => {
      renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-2");
      selectLines("file-pane-line-1", "file-pane-line-2");
      expect(screen.getByTestId("code-comment-chip")).toBeInTheDocument();
      clearSelection("file-pane-line-2");
      expect(screen.queryByTestId("code-comment-chip")).toBeNull();
    });

    it("keeps the native menu inside the comment box", async () => {
      renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-1");
      openCommentAt("file-pane-line-1");
      const input = await screen.findByTestId("line-comment-input");
      fireEvent.contextMenu(input);
      // Copy/paste has to work in the textarea, so no 「添加评论」 menu here.
      expect(screen.queryByTestId("code-comment-menu")).toBeNull();
    });

    it("has a toolbar button that comments the current line and explains when it cannot", async () => {
      const onAddComment = vi.fn();
      renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        workdir: "/work/a",
        onAddComment,
      });
      await screen.findByTestId("file-pane-line-2");
      const trigger = screen.getByTestId("file-pane-comment");
      // Nothing has been pointed at yet (spec 场景 3).
      expect(trigger).toBeDisabled();

      // Clicking a line is enough to give the button a target.
      fireEvent.mouseUp(screen.getByTestId("file-pane-line-2"));
      expect(trigger).not.toBeDisabled();
      fireEvent.click(trigger);
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "这里" },
      });
      fireEvent.click(screen.getByTestId("line-comment-submit"));
      expect(onAddComment).toHaveBeenCalledWith(
        "**代码评论** · src/app.ts\n第 2 行「b」\n\n这里",
      );
    });

    // 渲染后的 markdown 没有行号，所以行评论入口只在切到源码档时出现（spec
    // 「文件面板 markdown 预览与源码切换」）。
    describe("markdown 预览与源码切换", () => {
      const mdView = (content: string) =>
        makeFileView({ path: "/work/a/README.md", content });

      it("shows the rendered preview by default and reports the switch", () => {
        const onMarkdownViewChange = vi.fn();
        const { container } = renderPane({
          fileView: mdView("# 标题\n"),
          onMarkdownViewChange,
        });
        expect(container.querySelector(".file-pane-markdown")).not.toBeNull();
        // 预览态没有行号：查找与行评论入口都不出现。
        expect(screen.queryByTestId("file-pane-find-trigger")).toBeNull();
        expect(screen.queryByTestId("file-pane-comment")).toBeNull();

        fireEvent.click(screen.getByTestId("file-pane-markdown-view"));
        expect(onMarkdownViewChange).toHaveBeenCalledWith("source");
      });

      it("shows the source text with the line entries when the tab is on source", async () => {
        const onMarkdownViewChange = vi.fn();
        const { container } = renderPane({
          fileView: mdView("# 标题\n正文\n"),
          markdownView: "source",
          onMarkdownViewChange,
        });
        expect(container.querySelector(".file-pane-markdown")).toBeNull();
        expect(
          await screen.findByTestId("file-pane-line-1"),
        ).toBeInTheDocument();
        expect(
          screen.getByTestId("file-pane-find-trigger"),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByTestId("file-pane-markdown-view"));
        expect(onMarkdownViewChange).toHaveBeenCalledWith("preview");
      });

      it("closes the open comment box when the face changes", async () => {
        renderPane({
          fileView: mdView("# 标题\n正文\n"),
          markdownView: "source",
          onAddComment: vi.fn(),
          onMarkdownViewChange: vi.fn(),
        });
        await screen.findByTestId("file-pane-line-2");
        openCommentAt("file-pane-line-2");
        expect(screen.getByTestId("line-comment-box")).toBeInTheDocument();

        fireEvent.click(screen.getByTestId("file-pane-markdown-view"));
        expect(screen.queryByTestId("line-comment-box")).toBeNull();
      });

      it("hides the switch while editing the source", () => {
        renderPane({
          fileView: makeFileView({
            path: "/work/a/README.md",
            content: "# 标题\n",
            draft: "# 标题\n",
            editable: true,
          }),
          onMarkdownViewChange: vi.fn(),
        });
        expect(screen.queryByTestId("file-pane-markdown-view")).toBeNull();
      });
    });

    it("opens the comment box straight from the hover ＋ on a line", async () => {
      const onAddComment = vi.fn();
      // jsdom 里 CodeMirror 量不出真实行高，直接钉住它该报的那一行。
      stubHoveredLine(2);
      const { container } = renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        workdir: "/work/a",
        onAddComment,
      });
      await screen.findByTestId("file-pane-line-2");
      fireEvent.mouseMove(container.querySelector(".file-pane-code")!, {
        clientY: 10,
      });
      fireEvent.click(screen.getByTestId("file-pane-line-add"));
      // The ＋ is the entry itself: no menu in between.
      expect(screen.queryByTestId("code-comment-menu")).toBeNull();
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "这里" },
      });
      fireEvent.click(screen.getByTestId("line-comment-submit"));
      expect(onAddComment).toHaveBeenCalledWith(
        "**代码评论** · src/app.ts\n第 2 行「b」\n\n这里",
      );
    });

    it("takes the hover ＋ away when the pointer leaves the code", async () => {
      stubHoveredLine(2);
      const { container } = renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-2");
      const code = container.querySelector(".file-pane-code")!;
      fireEvent.mouseMove(code, { clientY: 10 });
      expect(screen.getByTestId("file-pane-line-add")).toBeInTheDocument();

      fireEvent.mouseLeave(code);
      expect(screen.queryByTestId("file-pane-line-add")).toBeNull();
    });

    it("keeps the draft when the ＋ of the line already being commented is clicked again", async () => {
      // The pointer inside the open box still resolves to the commented line, so
      // the ＋ floats beside the box. Clicking it re-activates the box instead of
      // starting over — the draft is the user's own typing (CC's openDraft is
      // idempotent the same way).
      stubHoveredLine(2);
      const { container } = renderPane({
        fileView: makeFileView({ content: "a\nb\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-2");
      const code = container.querySelector(".file-pane-code")!;
      fireEvent.mouseMove(code, { clientY: 10 });
      fireEvent.click(screen.getByTestId("file-pane-line-add"));
      fireEvent.change(screen.getByTestId("line-comment-input"), {
        target: { value: "写着呢" },
      });

      fireEvent.mouseMove(code, { clientY: 10 });
      fireEvent.click(screen.getByTestId("file-pane-line-add"));
      expect(screen.getByTestId("line-comment-input")).toHaveValue("写着呢");
    });

    it("drops the hover ＋ when the content is refreshed under the pointer", async () => {
      // The refreshed content rebuilds the code surface without a scroll event,
      // so the ＋ would otherwise keep the pixel offset of the text it no longer
      // covers (spec 场景 10：内容变了按钮也不能留着)。
      stubHoveredLine(2);
      const { container, rerenderWith } = renderPane({
        fileView: makeFileView({ content: "a\nb\nc\n" }),
        onAddComment: vi.fn(),
      });
      await screen.findByTestId("file-pane-line-2");
      fireEvent.mouseMove(container.querySelector(".file-pane-code")!, {
        clientY: 10,
      });
      expect(screen.getByTestId("file-pane-line-add")).toBeInTheDocument();

      rerenderWith(makeFileView({ content: "a\nb\nc\nd\n" }));
      expect(screen.queryByTestId("file-pane-line-add")).toBeNull();
    });

    it("offers no comment button on images", () => {
      const { container } = renderPane({
        fileView: makeFileView({
          path: "/work/a/logo.png",
          content: undefined,
          imageBase64: "data:image/png;base64,AAAA",
        }),
        onAddComment: vi.fn(),
      });
      expect(container.querySelector("[data-comment-unit]")).toBeNull();
      expect(screen.queryByTestId("file-pane-comment")).not.toBeInTheDocument();
    });
  });

  describe("FilePane 目录树与过滤框（spec「文件面板工作区目录树」/「按名字查找」）", () => {
    /** The panel with a workspace tree rooted at /work/a. */
    // 默认不打开文件：打开的文件会把自己的祖先目录一起展开并读取（场景 6），
    // 这里要观察的是「没人点过时只读一层」。
    const renderTree = (options: Parameters<typeof renderPane>[0] = {}) =>
      renderPane({
        fileView: null,
        vscode: makeVscode(),
        treeRoot: "/work/a",
        ...options,
      });

    /** Answer the pending listDirectoryEntries request for one directory. */
    const sendDirEntries = (
      path: string,
      entries: Array<{ name: string; type: "dir" | "file" }>,
      total = entries.length,
    ) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { command: "desktopDirEntries", path, entries, total },
          }),
        );
      });

    const requestedDirs = (vscode: ReturnType<typeof makeVscode>) =>
      vscode.postMessage.mock.calls
        .map((c) => c[0])
        .filter((c) => c.command === "desktopListDirectory")
        .map((c) => c.path as string);

    it("只有拿到工作区根 + 宿主桥时才出现目录树", () => {
      renderPane({}); // 没有 treeRoot / vscode
      expect(screen.queryByTestId("file-pane-tree")).not.toBeInTheDocument();
    });

    it("打开面板只列根目录一层，展开子目录才请求下一层（场景 2）", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      await waitFor(() => expect(requestedDirs(vscode)).toEqual(["/work/a"]));

      sendDirEntries("/work/a", [
        { name: "src", type: "dir" },
        { name: "README.md", type: "file" },
      ]);
      const rows = await screen.findAllByTestId("file-tree-row");
      expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
        "折叠目录 a",
        "展开目录 src",
        "README.md",
      ]);
      // 只有根被读了一次，子目录还没读。
      expect(requestedDirs(vscode)).toEqual(["/work/a"]);

      fireEvent.click(screen.getByText("src"));
      await waitFor(() =>
        expect(requestedDirs(vscode)).toEqual(["/work/a", "/work/a/src"]),
      );
    });

    it("目录展开/折叠就地切换，文件行点击后交给打开流程（场景 4）", async () => {
      const vscode = makeVscode();
      const onOpenFileInPanel = vi.fn();
      renderTree({ vscode, onOpenFileInPanel });
      await waitFor(() => expect(requestedDirs(vscode)).toEqual(["/work/a"]));
      sendDirEntries("/work/a", [
        { name: "src", type: "dir" },
        { name: "README.md", type: "file" },
      ]);
      await screen.findAllByTestId("file-tree-row");

      const srcRow = screen.getByText("src").closest("[role=treeitem]")!;
      expect(srcRow).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(screen.getByText("src"));
      expect(srcRow).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(screen.getByText("src"));
      expect(srcRow).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(screen.getByText("README.md"));
      expect(onOpenFileInPanel).toHaveBeenCalledWith("/work/a/README.md");
    });

    it("过滤框输入后改为结果列表，回车打开并把过滤清空（场景 1/3/4）", async () => {
      const vscode = makeVscode();
      const onOpenFileInPanel = vi.fn();
      renderTree({ vscode, onOpenFileInPanel });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "app" } });
      const reqId = await waitForSearchRequest(vscode, "app");
      sendSuggestionsResponse(reqId, [
        makeFileItem("App.tsx", "/work/a/src/App.tsx", "src/App.tsx"),
      ]);

      const results = await screen.findAllByTestId("file-tree-filter-result");
      expect(results).toHaveLength(1);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onOpenFileInPanel).toHaveBeenCalledWith("/work/a/src/App.tsx");
      // 打开后回到目录树（过滤清空）。
      expect(screen.getByTestId("file-tree-rows")).toBeInTheDocument();
      expect(screen.getByTestId("file-tree-filter")).toHaveValue("");
    });

    it("↑↓ 在选择结果之间移动（场景 4）", async () => {
      const vscode = makeVscode();
      const onOpenFileInPanel = vi.fn();
      renderTree({ vscode, onOpenFileInPanel });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "a" } });
      const reqId = await waitForSearchRequest(vscode, "a");
      sendSuggestionsResponse(reqId, [
        makeFileItem("A.tsx", "/work/a/src/A.tsx", "src/A.tsx"),
        makeFileItem("B.tsx", "/work/a/src/B.tsx", "src/B.tsx"),
      ]);
      await screen.findAllByTestId("file-tree-filter-result");

      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onOpenFileInPanel).toHaveBeenCalledWith("/work/a/src/B.tsx");
    });

    it("点击结果项等效于回车（场景 5）", async () => {
      const vscode = makeVscode();
      const onOpenFileInPanel = vi.fn();
      renderTree({ vscode, onOpenFileInPanel });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "app" } });
      const reqId = await waitForSearchRequest(vscode, "app");
      sendSuggestionsResponse(reqId, [
        makeFileItem("App.tsx", "/work/a/src/App.tsx", "src/App.tsx"),
      ]);
      const [result] = await screen.findAllByTestId("file-tree-filter-result");
      fireEvent.click(result);
      expect(onOpenFileInPanel).toHaveBeenCalledWith("/work/a/src/App.tsx");
    });

    it("桌面端：有内容时出现清空键，点它清空筛选并把焦点交还输入框", async () => {
      // 清空键随字段壳只在桌面端渲染（设计参照的侧栏搜索字段只存在于桌面端、且已
      // 随侧栏搜索框删除，与设置页插件市场搜索框同一处理）。
      window.waveHostType = "desktop";
      try {
        const vscode = makeVscode();
        renderTree({ vscode });
        const input = screen.getByTestId("file-tree-filter");
        expect(
          screen.queryByTestId("file-tree-filter-clear"),
        ).not.toBeInTheDocument();

        fireEvent.change(input, { target: { value: "app" } });
        const reqId = await waitForSearchRequest(vscode, "app");
        sendSuggestionsResponse(reqId, [
          makeFileItem("App.tsx", "/work/a/src/App.tsx", "src/App.tsx"),
        ]);
        await screen.findAllByTestId("file-tree-filter-result");

        fireEvent.click(screen.getByTestId("file-tree-filter-clear"));
        await waitFor(() => expect(input).toHaveValue(""));
        // 清空即回到目录树，焦点留在输入框（清空键不是焦点终点）。
        expect(screen.getByTestId("file-tree-rows")).toBeInTheDocument();
        expect(document.activeElement).toBe(input);
      } finally {
        delete window.waveHostType;
      }
    });

    it("目录建议不出现在结果里（只列文件，场景 2）", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "comp" } });
      const reqId = await waitForSearchRequest(vscode, "comp");
      sendSuggestionsResponse(reqId, [
        makeFileItem(
          "components",
          "/work/a/src/components",
          "src/components",
          true,
        ),
        makeFileItem("App.tsx", "/work/a/src/App.tsx", "src/App.tsx"),
      ]);
      const results = await screen.findAllByTestId("file-tree-filter-result");
      // 结果项显示「文件名 + 相对工作区根的目录」，目录建议不见了。
      expect(results.map((r) => r.textContent)).toEqual(["App.tsx/src/"]);
    });

    it("无匹配显示「未找到匹配的文件」，过滤框仍可编辑（场景 7）", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "zzz" } });
      const reqId = await waitForSearchRequest(vscode, "zzz");
      sendSuggestionsResponse(reqId, []);
      expect(await screen.findByTestId("file-tree-no-match")).toHaveTextContent(
        "未找到匹配的文件",
      );
      expect(screen.getByTestId("file-tree-filter")).toBeEnabled();
    });

    it("请求在飞时显示搜索中，出错时显示原因（场景 6）", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "app" } });
      await waitForSearchRequest(vscode, "app");
      expect(screen.getByText("正在搜索…")).toBeInTheDocument();

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const reqId = await waitForSearchRequest(vscode, "app");
      sendSuggestionsError(reqId);
      await waitFor(() =>
        expect(screen.queryByText("正在搜索…")).not.toBeInTheDocument(),
      );
      errorSpy.mockRestore();
    });

    it("Esc 清空过滤、回到目录树", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      const input = screen.getByTestId("file-tree-filter");
      fireEvent.change(input, { target: { value: "app" } });
      const reqId = await waitForSearchRequest(vscode, "app");
      sendSuggestionsResponse(reqId, [
        makeFileItem("App.tsx", "/work/a/src/App.tsx", "src/App.tsx"),
      ]);
      await screen.findAllByTestId("file-tree-filter-result");

      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.getByTestId("file-tree-rows")).toBeInTheDocument();
      expect(input).toHaveValue("");
    });

    it("每一层的读取失败可以点一下重试（场景 8）", async () => {
      const vscode = makeVscode();
      renderTree({ vscode });
      await waitFor(() => expect(requestedDirs(vscode)).toEqual(["/work/a"]));
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              command: "desktopDirEntries",
              path: "/work/a",
              error: "目录不可读",
            },
          }),
        );
      });
      const error = await screen.findByTestId("file-tree-error");
      expect(error).toHaveTextContent("目录不可读");
      fireEvent.click(error);
      await waitFor(() =>
        expect(requestedDirs(vscode)).toEqual(["/work/a", "/work/a"]),
      );
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    vi.restoreAllMocks();
  });
});
