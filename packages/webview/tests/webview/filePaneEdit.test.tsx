import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, fireEvent, screen, act } from "@testing-library/react";
import React from "react";
import { SingleFilePane, type SingleFilePaneProps } from "./filePaneHarness";
import { DesktopApp } from "../../src/components/DesktopApp";
import { prunePanelGroupCache } from "../../src/components/ChatApp";
import { READ_TOOL_NAME, WRITE_TOOL_NAME } from "wave-agent-sdk/constants";
import type { Message } from "wave-agent-sdk";
import {
  createMockVscode,
  openFileInDesktopPanel,
  sendCommand,
  sendHostMessage,
  activePanel,
  pinVerboseTranscript,
} from "./test-utils";
import { fixtures } from "wave-webview-fixtures";
import type { FileViewState } from "../../src/types";

// The editor itself is CodeMirror loaded from a separately built chunk
// (editor.js) that the unit suite's module graph never contains. The panel only
// talks to it through path/initialValue/onChange/onSave, so a textarea stands in.
vi.mock("../../src/components/fileEditor/FileEditor", () => ({
  FileEditor: ({
    path,
    initialValue,
    onChange,
    onSave,
  }: {
    path: string;
    initialValue: string;
    onChange: (value: string) => void;
    onSave: () => void;
  }) => (
    <div data-testid="file-pane-editor" data-path={path}>
      <textarea
        data-testid="file-pane-editor-textarea"
        defaultValue={initialValue}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        data-testid="file-pane-editor-save-key"
        onClick={onSave}
      />
    </div>
  ),
}));

const baseFileView = (
  overrides: Partial<FileViewState> = {},
): FileViewState => ({
  path: "/work/a/src/app.ts",
  host: "local",
  content: "alpha one",
  editable: true,
  contentHash: "hash-1",
  ...overrides,
});

const renderPane = (
  fileView: FileViewState | null,
  overrides: Partial<SingleFilePaneProps> = {},
) => {
  const handlers = {
    onStartEdit: vi.fn(),
    onDraftChange: vi.fn(),
    onSaveDraft: vi.fn(),
    onCancelEdit: vi.fn(),
    onReloadDraft: vi.fn(),
    onAddComment: vi.fn(),
  };
  const view = render(
    <SingleFilePane
      fileView={fileView}
      width={400}
      workdir="/work/a"
      {...handlers}
      {...overrides}
    />,
  );
  return { ...handlers, ...view };
};

const typeInEditor = (value: string) =>
  fireEvent.change(screen.getByTestId("file-pane-editor-textarea"), {
    target: { value },
  });

describe("FilePane 面板内编辑（spec desktop-file-panel.md）", () => {
  it("只在宿主说可写时给出编辑入口（场景 1/2）", () => {
    const { unmount } = renderPane(baseFileView());
    expect(screen.getByTestId("file-pane-edit")).toBeInTheDocument();
    unmount();

    // 远端会话 / 工作目录外 / 截断 / 二进制 / 图片 / 读取失败：宿主一律不给
    // `editable`，面板连入口都不出现。
    renderPane(baseFileView({ editable: false }));
    expect(screen.queryByTestId("file-pane-edit")).toBeNull();
  });

  it("截断的文件不给编辑入口（写回会毁掉后半截）", () => {
    renderPane(baseFileView({ truncated: true }));
    expect(screen.queryByTestId("file-pane-edit")).toBeNull();
  });

  it("点编辑是显式动作，编辑态换成「取消 / 保存」并隐藏行评论入口（场景 1/3/12）", () => {
    const handlers = renderPane(baseFileView());
    fireEvent.click(screen.getByTestId("file-pane-edit"));
    expect(handlers.onStartEdit).toHaveBeenCalled();

    handlers.rerender(
      <SingleFilePane
        fileView={baseFileView({ draft: "alpha one" })}
        width={400}
        workdir="/work/a"
        {...handlers}
      />,
    );

    expect(screen.getByTestId("file-pane-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("file-pane-edit")).toBeNull();
    expect(screen.getByTestId("file-pane-edit-cancel")).toBeInTheDocument();
    expect(screen.getByTestId("file-pane-edit-save")).toBeInTheDocument();
    // 只读正文整块被编辑器替换：行评论 / 块评论入口都不在了（场景 12）。
    expect(document.querySelector("[data-comment-unit]")).toBeNull();
    expect(screen.queryByTestId("file-pane-comment")).toBeNull();
  });

  it("保存把编辑器此刻的全文交上去（不是慢一步的状态镜像）", () => {
    const handlers = renderPane(baseFileView({ draft: "alpha one" }));
    typeInEditor("alpha two");
    expect(handlers.onDraftChange).toHaveBeenCalledWith("alpha two");

    fireEvent.click(screen.getByTestId("file-pane-edit-save"));
    expect(handlers.onSaveDraft).toHaveBeenCalledWith("alpha two");
  });

  it("编辑器里的 Cmd/Ctrl+S 与工具条保存同一条路径", () => {
    const handlers = renderPane(baseFileView({ draft: "alpha one" }));
    typeInEditor("typed");
    fireEvent.click(screen.getByTestId("file-pane-editor-save-key"));
    expect(handlers.onSaveDraft).toHaveBeenCalledWith("typed");
  });

  it("取消交给宿主（有未保存修改时由它先弹确认）", () => {
    const handlers = renderPane(baseFileView({ draft: "alpha edited" }));
    fireEvent.click(screen.getByTestId("file-pane-edit-cancel"));
    expect(handlers.onCancelEdit).toHaveBeenCalled();
  });

  it("磁盘已更新：提示 + 「覆盖 / 重新加载」两个动作（场景 7/8）", () => {
    const handlers = renderPane(
      baseFileView({ draft: "alpha mine", diskChanged: true }),
    );
    expect(screen.getByTestId("file-pane-disk-changed")).toBeInTheDocument();
    // 覆盖 = 按新哈希再写一次（与工具条保存同一条路径）。
    typeInEditor("alpha mine");
    fireEvent.click(screen.getByTestId("file-pane-overwrite"));
    expect(handlers.onSaveDraft).toHaveBeenCalledWith("alpha mine");
    fireEvent.click(screen.getByTestId("file-pane-reload"));
    expect(handlers.onReloadDraft).toHaveBeenCalled();
  });

  it("保存失败：原因可读、草稿还在（场景 10）", () => {
    renderPane(
      baseFileView({ draft: "alpha mine", saveError: "没有写入权限" }),
    );
    expect(screen.getByTestId("file-pane-save-error")).toHaveTextContent(
      "没有写入权限",
    );
    expect(screen.getByTestId("file-pane-editor")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// 桌面端集成：保存回包、草稿保护与离开前的确认
// ---------------------------------------------------------------------------

function renderDesktop() {
  const vscode = createMockVscode();
  const view = render(<DesktopApp vscode={vscode} />);
  sendHostMessage(
    fixtures.desktopWorkdirState({
      workdir: "/work/a",
      recentWorkdirs: ["/work/a"],
    }),
  );
  sendHostMessage(fixtures.authStatusResponse());
  pinVerboseTranscript();
  return { vscode, unmount: view.unmount };
}

/** 只读正文的可见文本。CodeMirror 会把一行拆成若干语法 token 的 `<span>`，
 *  而 `getByText` 只拼**直接**文本子节点，所以在正文上读视图自身的文本。 */
const codeText = () =>
  (activePanel().getByTestId("file-pane-viewer").textContent ?? "").trim();

/**
 * 打开 app.ts 到面板：走目录树（这条用例的消息里没有它的可点路径），宿主的
 * 目录列目录回包由助手代答，最后回一次 desktopFileContent 填内容。
 */
const openAppFile = () => {
  openFileInDesktopPanel(
    "/work/a/src/app.ts",
    { ...baseFileView() },
    "/work/a",
  );
  expect(activePanel().getByTestId("file-pane")).toBeInTheDocument();
};

/** 一级 tab 栏上的文件 tab（含清单 tab）。 */
const fileTabs = () =>
  document.querySelectorAll('[data-panel-tab][data-kind="file"]');

const messagesOf = (
  vscode: ReturnType<typeof createMockVscode>,
  command: string,
) =>
  vscode.postMessage.mock.calls
    .filter(([msg]) => msg.command === command)
    .map(([msg]) => msg);

const readToolMessage = (path: string): Message =>
  ({
    id: "m-read",
    role: "assistant",
    blocks: [
      {
        type: "tool",
        id: "t-read",
        name: READ_TOOL_NAME,
        stage: "end",
        success: true,
        parameters: JSON.stringify({ file_path: path }),
      },
    ],
  }) as unknown as Message;

const writeToolMessage = (path: string, stage: string): Message =>
  ({
    id: "m-write",
    role: "assistant",
    blocks: [
      {
        type: "tool",
        id: "t-write",
        name: WRITE_TOOL_NAME,
        stage,
        success: stage === "end" ? true : undefined,
        parameters: JSON.stringify({ file_path: path }),
      },
    ],
  }) as unknown as Message;

const enterEdit = (draftText: string) => {
  fireEvent.click(activePanel().getByTestId("file-pane-edit"));
  expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();
  if (draftText) typeInEditor(draftText);
};

/** The dialog's answer resolves a Promise, so its continuation runs a tick
 *  later — every caller awaits this. */
const answerDiscard = async (label: "放弃" | "继续编辑") => {
  await act(async () => {
    fireEvent.click(screen.getByText(label));
  });
};

beforeEach(() => {
  prunePanelGroupCache(new Set());
});

afterEach(() => {
  delete window.waveHostType;
});

describe("桌面端面板保存链路", () => {
  it("保存成功：退出编辑态、正文换成新内容并给出「已保存」（场景 4）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    openAppFile();
    expect(codeText()).toBe("alpha one");

    enterEdit("alpha two");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-save"));

    const [save] = messagesOf(vscode, "desktopSaveFile");
    expect(save).toMatchObject({
      path: "/work/a/src/app.ts",
      content: "alpha two",
      contentHash: "hash-1",
    });

    act(() => {
      sendCommand("desktopFileSaveResult", {
        requestId: save.requestId,
        status: "saved",
        contentHash: "hash-2",
      });
    });

    expect(activePanel().queryByTestId("file-pane-editor")).toBeNull();
    expect(codeText()).toBe("alpha two");
    expect(screen.getByText("已保存")).toBeInTheDocument();
  });

  it("没改内容时保存不写盘，直接退出编辑态（场景 4）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    openAppFile();

    enterEdit("");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-save"));

    expect(messagesOf(vscode, "desktopSaveFile")).toHaveLength(0);
    expect(activePanel().queryByTestId("file-pane-editor")).toBeNull();
  });

  it("磁盘被改过：不覆盖，提示后由用户选覆盖或重新加载（场景 7）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    openAppFile();

    enterEdit("alpha mine");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-save"));
    const [save] = messagesOf(vscode, "desktopSaveFile");

    act(() => {
      sendCommand("desktopFileSaveResult", {
        requestId: save.requestId,
        status: "conflict",
        message: "文件已在磁盘上更新",
        contentHash: "hash-disk",
      });
    });

    // 草稿还在、仍在编辑态，并给出两个动作。
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();
    expect(
      activePanel().getByTestId("file-pane-disk-changed"),
    ).toBeInTheDocument();

    // 「覆盖」按回包里的磁盘哈希再写一次。
    fireEvent.click(activePanel().getByTestId("file-pane-overwrite"));
    const saves = messagesOf(vscode, "desktopSaveFile");
    expect(saves).toHaveLength(2);
    expect(saves[1]).toMatchObject({
      content: "alpha mine",
      contentHash: "hash-disk",
    });
  });

  it("写盘失败：提示原因、草稿完整保留（场景 10）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    openAppFile();

    enterEdit("alpha mine");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-save"));
    const [save] = messagesOf(vscode, "desktopSaveFile");

    act(() => {
      sendCommand("desktopFileSaveResult", {
        requestId: save.requestId,
        status: "error",
        message: "保存失败：磁盘空间不足",
      });
    });

    expect(activePanel().getByTestId("file-pane-save-error")).toHaveTextContent(
      "保存失败：磁盘空间不足",
    );
    expect(
      (
        activePanel().getByTestId(
          "file-pane-editor-textarea",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("alpha mine");
  });
});

describe("桌面端面板草稿守卫", () => {
  it("有未保存修改时点另一个文件不再发问：新开一格，草稿留在自己那格（场景 6）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    sendHostMessage(
      fixtures.setInitialState({
        messages: [readToolMessage("/work/a/src/other.ts")],
        workdir: "/work/a",
      }),
    );
    openAppFile();
    enterEdit("alpha mine");

    const before = messagesOf(vscode, "openFile").length;
    act(() => {
      fireEvent.click(
        document.querySelector(".write-tool-path") as HTMLElement,
      );
    });

    // 每个文件一个 tab：开另一个文件碰不到这一格，所以不必问、也不丢草稿。
    // 此时是三格：清单 tab + app.ts + other.ts。
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    expect(messagesOf(vscode, "openFile")).toHaveLength(before + 1);
    expect(fileTabs()).toHaveLength(3);
    expect(
      document.querySelector('[data-file-path="/work/a/src/other.ts"]'),
    ).not.toBeNull();

    // 切回带草稿的那格：编辑器还在、内容还是草稿。
    fireEvent.click(
      document.querySelector(
        '[data-file-path="/work/a/src/app.ts"]',
      ) as HTMLElement,
    );
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();
  });

  it("切走带草稿的 tab 先确认；「继续编辑」留在原地、「放弃」才切走（场景 5/6）", async () => {
    window.waveHostType = "desktop";
    renderDesktop();
    sendHostMessage(
      fixtures.setInitialState({
        messages: [readToolMessage("/work/a/src/other.ts")],
        workdir: "/work/a",
      }),
    );
    // 先在 app.ts 那格里起草稿，再点消息里的路径开 other.ts 那一格（各占一格、
    // 互不影响，所以开的时候不问）；随后切回草稿格，再往外切——这时才该问。
    openAppFile();
    enterEdit("alpha mine");
    act(() => {
      fireEvent.click(
        document.querySelector(".write-tool-path") as HTMLElement,
      );
    });

    const otherTab = () =>
      document.querySelector(
        '[data-file-path="/work/a/src/other.ts"]',
      ) as HTMLElement;
    const appTab = () =>
      document.querySelector(
        '[data-file-path="/work/a/src/app.ts"]',
      ) as HTMLElement;

    // 开另一个文件时没问过。
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    // 回到带草稿的那格：草稿还在。
    fireEvent.click(appTab());
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();

    fireEvent.click(otherTab());
    expect(screen.getByText("放弃未保存的修改？")).toBeInTheDocument();

    await answerDiscard("继续编辑");
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    // 还停在带草稿的那格，草稿没丢（「继续编辑」= 取消这次切换）。
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();

    fireEvent.click(otherTab());
    await answerDiscard("放弃");
    await act(async () => {}); // flush the guard's post-dialog continuation
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    // 切过去了，编辑态随草稿一起丢掉。
    expect(activePanel().queryByTestId("file-pane-editor")).toBeNull();
    expect(activePanel().getByTestId("file-pane")).toBeInTheDocument();
  });

  it("清除草稿的取消不弹确认，有修改的取消才弹（场景 5）", async () => {
    window.waveHostType = "desktop";
    renderDesktop();
    openAppFile();

    enterEdit("");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-cancel"));
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    expect(activePanel().queryByTestId("file-pane-editor")).toBeNull();

    enterEdit("alpha mine");
    fireEvent.click(activePanel().getByTestId("file-pane-edit-cancel"));
    expect(screen.getByText("放弃未保存的修改？")).toBeInTheDocument();
    await answerDiscard("放弃");
    expect(activePanel().queryByTestId("file-pane-editor")).toBeNull();
  });

  it("agent 写入时不覆盖草稿，只标「磁盘已更新」（场景 8）", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    sendHostMessage(
      fixtures.setInitialState({
        messages: [writeToolMessage("/work/a/src/app.ts", "streaming")],
        workdir: "/work/a",
      }),
    );
    openAppFile();
    enterEdit("alpha mine");
    const before = messagesOf(vscode, "openFile").length;

    act(() => {
      sendCommand("updateToolBlock", {
        params: {
          messageId: "m-write",
          id: "t-write",
          name: WRITE_TOOL_NAME,
          stage: "end",
          success: true,
          parameters: JSON.stringify({ file_path: "/work/a/src/app.ts" }),
        },
      });
    });

    // 没重读（不会吞掉草稿），只把「磁盘变了」告诉面板。
    expect(messagesOf(vscode, "openFile")).toHaveLength(before);
    expect(
      activePanel().getByTestId("file-pane-disk-changed"),
    ).toBeInTheDocument();
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();
  });
  it("多标签下关掉带草稿的那个文件先确认；「继续编辑」标签留着（场景 5/6）", async () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    openAppFile();
    // 再开一个文件，让标签带上有两个文件，草稿落在第一个上。
    sendHostMessage(
      fixtures.setInitialState({
        messages: [readToolMessage("/work/a/src/other.ts")],
        workdir: "/work/a",
      }),
    );
    act(() => {
      fireEvent.click(
        document.querySelector(".write-tool-path") as HTMLElement,
      );
    });
    act(() => {
      sendCommand("desktopFileContent", {
        fileView: {
          path: "/work/a/src/other.ts",
          host: "local",
          content: "beta one",
        },
      });
    });
    fireEvent.click(
      document.querySelector(
        '[data-file-path="/work/a/src/app.ts"]',
      ) as HTMLElement,
    );
    act(() => {
      sendCommand("desktopFileContent", {
        fileView: {
          path: "/work/a/src/app.ts",
          host: "local",
          content: "alpha one",
          editable: true,
          contentHash: "hash-1",
        },
      });
    });
    enterEdit("alpha mine");
    const appTabClose = () =>
      document.querySelector(
        '[data-file-path="/work/a/src/app.ts"] .preview-tab-close',
      ) as HTMLElement;
    const tabsBefore = fileTabs().length;
    const openBefore = messagesOf(vscode, "openFile").length;

    fireEvent.click(appTabClose());
    expect(screen.getByText("放弃未保存的修改？")).toBeInTheDocument();
    expect(fileTabs()).toHaveLength(tabsBefore);

    await answerDiscard("继续编辑");
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    expect(fileTabs()).toHaveLength(tabsBefore);
    expect(activePanel().getByTestId("file-pane-editor")).toBeInTheDocument();
    expect(messagesOf(vscode, "openFile")).toHaveLength(openBefore);

    // 「放弃」才真的关掉那一格。
    fireEvent.click(appTabClose());
    await answerDiscard("放弃");
    expect(fileTabs()).toHaveLength(tabsBefore - 1);
  });
});
