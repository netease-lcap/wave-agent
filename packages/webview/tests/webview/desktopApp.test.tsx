import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  fireEvent,
  screen,
  within,
  act,
  waitFor,
} from "@testing-library/react";
import React from "react";
import { DesktopApp } from "../../src/components/DesktopApp";
import { WORKTREE_CHANGES_TIMEOUT_MS } from "../../src/components/DesktopSidebar";
import { BRANCH_LIST_LOADING_DELAY_MS } from "../../src/components/ChatApp";
import { createMockVscode, sendCommand, fireInput } from "./test-utils";
import { MockDataGenerator } from "../fixtures/mockData";

function renderDesktopApp() {
  const vscode = createMockVscode();
  const result = render(<DesktopApp vscode={vscode} />);
  return { ...result, vscode };
}

// 窗口级 UI 偏好（侧边栏整条收起、目录分组折叠）持久化在 localStorage 里：
// 不清掉的话，前一个用例折过的分组会让后一个用例的会话行凭空消失。
afterEach(() => {
  localStorage.clear();
});

/** The drag payload a sidebar session / pane header seeds on dragstart. */
function makeDataTransfer(
  payload?: Record<string, unknown>,
  mime = "application/x-wave-pane",
) {
  const dataTransfer = new DataTransfer();
  if (payload) dataTransfer.setData(mime, JSON.stringify(payload));
  return dataTransfer;
}

/**
 * Dispatch a real drag event at `el`.
 *
 * `fireEvent`/`createEvent` are unusable here: they rebuild `dataTransfer` with
 * `new window.DataTransfer()` and copy over only the source object's *own*
 * properties, so a native DataTransfer arrives empty — no `types`, no payload.
 * Every handler below guards on `dataTransfer.types`, so the drag would silently
 * do nothing. Dispatching the event ourselves keeps one DataTransfer shared
 * between the component (which calls setData) and the assertion (which reads it
 * back), and carries clientX/clientY natively.
 */
function fireDrag(
  el: Element,
  type: "dragstart" | "dragenter" | "dragover" | "dragleave" | "drop",
  dataTransfer: DataTransfer,
  coords: { clientX?: number; clientY?: number } = {},
) {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    dataTransfer,
    ...coords,
  });
  act(() => {
    el.dispatchEvent(event);
  });
  return event;
}

describe("DesktopApp", () => {
  it("should post desktopReady on mount and show loading until workdir state arrives", () => {
    const { vscode } = renderDesktopApp();

    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "desktopReady",
    });
    expect(screen.getByTestId("desktop-loading")).toBeInTheDocument();
  });

  it("should render sidebar with new-chat button only (no session list), and the workdir selector inside the input", () => {
    renderDesktopApp();

    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [] });

    expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-new-session")).toBeInTheDocument();
    // Session list is removed from the sidebar
    expect(screen.queryByPlaceholderText("搜索关键词")).not.toBeInTheDocument();
    // Workdir selector lives inside the input, showing the placeholder
    expect(screen.getByTestId("input-workdir-row")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-workdir")).toHaveTextContent(
      "选择工作目录…",
    );
    // New-chat stays available even before a workdir is picked — the host
    // resolves the directory itself (recents or blank state), spec scenario 20.
    expect(screen.getByTestId("desktop-new-session")).toBeEnabled();
  });

  it("should toggle the workdir dropdown and post desktopSelectWorkdir when clicking 浏览…", () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [] });
    vscode.postMessage.mockClear();

    // Closed by default
    expect(
      screen.queryByTestId("desktop-workdir-menu"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("desktop-workdir"));
    expect(screen.getByTestId("desktop-workdir-menu")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("desktop-workdir-browse"));
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "desktopSelectWorkdir",
    });
    // Menu closes after selection
    expect(
      screen.queryByTestId("desktop-workdir-menu"),
    ).not.toBeInTheDocument();
  });

  it("should close the dropdown when clicking outside", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [] });

    fireEvent.click(screen.getByTestId("desktop-workdir"));
    expect(screen.getByTestId("desktop-workdir-menu")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(
      screen.queryByTestId("desktop-workdir-menu"),
    ).not.toBeInTheDocument();
  });

  it("should render recent workdirs in the dropdown and post select/remove commands", () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: ["/home/user/project-a", "/home/user/project-b"],
    });
    sendCommand("setInitialState", { messages: [] });
    vscode.postMessage.mockClear();

    fireEvent.click(screen.getByTestId("desktop-workdir"));
    const items = screen.getAllByTestId("desktop-workdir-recent-item");
    expect(items).toHaveLength(2);
    // Two-line entry: basename on top, parent path below
    expect(
      items[0].querySelector(".desktop-workdir-menu-name"),
    ).toHaveTextContent("project-a");
    expect(
      items[0].querySelector(".desktop-workdir-menu-parent"),
    ).toHaveTextContent("/home/user");

    fireEvent.click(items[0]);
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "desktopSelectRecentWorkdir",
      path: "/home/user/project-a",
      host: "local",
    });

    // Selecting closed the menu — reopen to remove the other entry
    fireEvent.click(screen.getByTestId("desktop-workdir"));
    const removeBtns = screen.getAllByTestId("desktop-workdir-recent-remove");
    fireEvent.click(removeBtns[1]);
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "desktopRemoveRecentWorkdir",
      path: "/home/user/project-b",
      host: "local",
    });
    // Remove click must not trigger selection
    expect(vscode.postMessage).not.toHaveBeenCalledWith({
      command: "desktopSelectRecentWorkdir",
      path: "/home/user/project-b",
    });
  });

  it("should hide the workdir selector once the conversation starts", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [] });

    // New-session state: selector visible inside the input
    expect(screen.getByTestId("input-workdir-row")).toBeInTheDocument();

    sendCommand("updateMessages", {
      messages: [MockDataGenerator.createUserMessage("hi")],
    });

    // Conversation started: selector gone, session list stays out of the sidebar
    expect(screen.queryByTestId("input-workdir-row")).not.toBeInTheDocument();
    expect(screen.queryByTestId("desktop-workdir")).not.toBeInTheDocument();
  });

  describe("remote directory browser (spec scenarios 20-22)", () => {
    /** Open the workdir dropdown on a remote host and click 浏览…. */
    const openRemoteBrowser = () => {
      fireEvent.click(screen.getByTestId("desktop-workdir"));
      fireEvent.click(screen.getByTestId("desktop-workdir-browse"));
    };
    /**
     * Remote picker state (spec scenario 21): selecting a host re-sends workdir
     * state AND pushes a pane-bound host — desktopPanes' pane record is the
     * authoritative host for the pane's picker (desktopHost.handleSelectHost
     * does both). The seam's boot push already placed pane-1 as 本地; mirroring
     * the switch here keeps `effectiveHost` on the pane record.
     */
    const useRemoteHost = () => {
      sendCommand("desktopWorkdirState", {
        host: "prod",
        recentWorkdirs: [],
      });
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", host: "prod", row: 0 }],
        focusedPaneId: "pane-1",
      });
    };

    it("opens the browser on a remote host and lists the home directory", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();

      expect(screen.getByTestId("desktop-remote-browser")).toBeInTheDocument();
      // First open starts at the home directory ('~').
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "~",
          requestId: "1",
        }),
      );

      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs"],
      });

      // Breadcrumbs: root, home, alice (active).
      const crumbs = screen.getByTestId("desktop-remote-browser-crumbs");
      expect(within(crumbs).getByText("/")).toBeInTheDocument();
      expect(within(crumbs).getByText("home")).toBeInTheDocument();
      expect(within(crumbs).getByText("alice")).toHaveClass("active");
      // Directory entries only.
      const items = screen.getAllByTestId("desktop-remote-browser-item");
      expect(items.map((i) => i.textContent)).toEqual(["code", "docs"]);
      // Non-root directories show the … parent entry.
      expect(
        screen.getByTestId("desktop-remote-browser-parent"),
      ).toBeInTheDocument();

      // At the filesystem root the parent entry disappears.
      fireEvent.click(within(crumbs).getByText("/"));
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/",
        dirs: ["home"],
      });
      expect(
        screen.queryByTestId("desktop-remote-browser-parent"),
      ).not.toBeInTheDocument();
      expect(
        screen
          .getAllByTestId("desktop-remote-browser-item")
          .map((i) => i.textContent),
      ).toEqual(["home"]);
    });

    it("navigates into a subdirectory and shows the parent … entry", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs"],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByText("code"));

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "/home/alice/code",
          requestId: "2",
        }),
      );
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice/code",
        dirs: ["app"],
      });
      expect(screen.getByText("app")).toBeInTheDocument();

      // Non-root: the … entry navigates to the parent directory.
      fireEvent.click(screen.getByTestId("desktop-remote-browser-parent"));
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          path: "/home/alice",
          requestId: "3",
        }),
      );
    });

    it("jumps to a breadcrumb level on click", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code"],
      });
      fireEvent.click(screen.getByText("code"));
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice/code",
        dirs: ["app"],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(
        within(screen.getByTestId("desktop-remote-browser-crumbs")).getByText(
          "home",
        ),
      );

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          path: "/home",
          requestId: "3",
        }),
      );
    });

    it("shows a retryable error and disables selection when listing fails", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        error: "读取远端目录失败：目录不存在或不可读",
      });

      expect(
        screen.getByTestId("desktop-remote-browser-error"),
      ).toHaveTextContent("读取远端目录失败");
      expect(
        screen.getByTestId("desktop-remote-browser-select"),
      ).toBeDisabled();
      expect(
        screen.queryByTestId("desktop-remote-browser-item"),
      ).not.toBeInTheDocument();

      // Retry re-requests the same path (new requestId).
      vscode.postMessage.mockClear();
      fireEvent.click(screen.getByTestId("desktop-remote-browser-retry"));
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "~",
          requestId: "2",
        }),
      );

      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice",
        dirs: ["code"],
      });
      expect(screen.getByTestId("desktop-remote-browser-select")).toBeEnabled();
    });

    it("选择此目录 posts desktopSelectRemotePath with the browsed path", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code"],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-remote-browser-select"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopSelectRemotePath",
        path: "/home/alice",
        host: "prod",
      });
      // Panel closes after selection.
      expect(
        screen.queryByTestId("desktop-remote-browser"),
      ).not.toBeInTheDocument();
    });

    it("submits a typed path with Enter, bypassing the listing", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "/remote/new" },
      });
      fireEvent.keyDown(screen.getByTestId("desktop-remote-browser-input"), {
        key: "Enter",
      });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopSelectRemotePath",
        path: "/remote/new",
        host: "prod",
      });
    });

    it("filters subdirectories by keyword and hides non-matching entries", () => {
      renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "docx"],
      });

      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "doc" },
      });

      expect(
        screen
          .getAllByTestId("desktop-remote-browser-item")
          .map((i) => i.textContent),
      ).toEqual(["docs", "docx"]);
    });

    it("highlights every keyword occurrence in matching entries", () => {
      renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "docx"],
      });

      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "oc" },
      });

      const marks = document.querySelectorAll(".desktop-remote-browser-mark");
      expect(marks.length).toBeGreaterThan(0);
      for (const mark of marks) {
        expect(mark.textContent).toBe("oc");
      }
      // Non-matching entries are hidden: code does not contain 'oc'.
      expect(
        screen
          .getAllByTestId("desktop-remote-browser-item")
          .map((i) => i.textContent),
      ).toEqual(["docs", "docx"]);
    });

    it("shows a no-match hint when the keyword filters everything out", () => {
      renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs"],
      });

      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "zzz" },
      });

      expect(
        screen.getByTestId("desktop-remote-browser-empty"),
      ).toHaveTextContent("没有匹配的目录");
      expect(
        screen.queryByTestId("desktop-remote-browser-item"),
      ).not.toBeInTheDocument();
    });

    it("does not submit a bare keyword with Enter — only absolute paths", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });

      openRemoteBrowser();
      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "docs" },
      });
      fireEvent.keyDown(screen.getByTestId("desktop-remote-browser-input"), {
        key: "Enter",
      });

      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopSelectRemotePath" }),
      );
    });

    it("clears the filter keyword when navigating into a subdirectory", () => {
      renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs"],
      });

      fireEvent.change(screen.getByTestId("desktop-remote-browser-input"), {
        target: { value: "doc" },
      });
      // 'docs' is the only filtered entry; click it to navigate in.
      fireEvent.click(screen.getAllByTestId("desktop-remote-browser-item")[0]);
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice/docs",
        dirs: ["api", "old"],
      });

      // The keyword targets the single-level list: navigation resets it.
      expect(
        screen
          .getAllByTestId("desktop-remote-browser-item")
          .map((i) => i.textContent),
      ).toEqual(["api", "old"]);
      expect(
        (screen.getByTestId("desktop-remote-browser-input") as HTMLInputElement)
          .value,
      ).toBe("");
    });

    it("remembers the last visited directory across opens", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code"],
      });
      fireEvent.click(screen.getByText("code"));
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice/code",
        dirs: ["app"],
      });

      // Close with Escape, reopen via 浏览… — location memory restores.
      fireEvent.keyDown(screen.getByTestId("desktop-remote-browser-input"), {
        key: "Escape",
      });
      expect(
        screen.queryByTestId("desktop-remote-browser"),
      ).not.toBeInTheDocument();
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "/home/alice/code",
          requestId: "3",
        }),
      );
    });

    it("moves the selection with ArrowDown/ArrowUp and enters the highlighted dir with Enter", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "notes"],
      });
      const input = screen.getByTestId("desktop-remote-browser-input");

      // No selection initially.
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).not.toHaveClass("selected");

      // ArrowDown highlights the first item; ArrowDown again the second.
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).toHaveClass("selected");
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[1],
      ).toHaveClass("selected");
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).not.toHaveClass("selected");

      // ArrowUp moves back; at the top it clears the selection.
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).toHaveClass("selected");
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).not.toHaveClass("selected");

      // ArrowDown + Enter navigates into the highlighted subdirectory.
      vscode.postMessage.mockClear();
      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "/home/alice/code",
          requestId: "2",
        }),
      );
    });

    it("auto-selects the first filtered match and enters it with Enter", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "notes"],
      });

      // Filter to ['docs'] — typing the keyword selects the first match
      // immediately, no ArrowDown needed.
      const input = screen.getByTestId("desktop-remote-browser-input");
      fireEvent.change(input, { target: { value: "doc" } });
      const items = screen.getAllByTestId("desktop-remote-browser-item");
      expect(items.map((i) => i.textContent)).toEqual(["docs"]);
      expect(items[0]).toHaveClass("selected");

      // Enter enters the filtered highlight, not an unfiltered entry.
      vscode.postMessage.mockClear();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListRemoteDir",
          host: "prod",
          path: "/home/alice/docs",
          requestId: "2",
        }),
      );
    });

    it("re-selects the first match as the keyword changes, and clears when no match", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "notes"],
      });
      const input = screen.getByTestId("desktop-remote-browser-input");

      // Move the highlight away, then retype a keyword — the first match
      // is selected again.
      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[1],
      ).toHaveClass("selected");
      fireEvent.change(input, { target: { value: "no" } });
      const items = screen.getAllByTestId("desktop-remote-browser-item");
      expect(items.map((i) => i.textContent)).toEqual(["notes"]);
      expect(items[0]).toHaveClass("selected");

      // No matches → nothing selected.
      fireEvent.change(input, { target: { value: "zzz" } });
      expect(
        screen.getByTestId("desktop-remote-browser-empty"),
      ).toHaveTextContent("没有匹配的目录");
      expect(
        screen.queryAllByTestId("desktop-remote-browser-item"),
      ).toHaveLength(0);
    });

    it("clears the selection after navigating and on filter changes", () => {
      const { vscode } = renderDesktopApp();
      useRemoteHost();
      sendCommand("setInitialState", { messages: [] });
      vscode.postMessage.mockClear();

      openRemoteBrowser();
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "1",
        resolvedPath: "/home/alice",
        dirs: ["code", "docs", "notes"],
      });
      const input = screen.getByTestId("desktop-remote-browser-input");

      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).toHaveClass("selected");

      // Navigating into the selected directory resets the highlight.
      fireEvent.keyDown(input, { key: "Enter" });
      sendCommand("desktopRemoteDirList", {
        host: "prod",
        requestId: "2",
        resolvedPath: "/home/alice/code",
        dirs: ["app"],
      });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).not.toHaveClass("selected");

      // Re-selecting then narrowing the filter to no matches clears the
      // highlight (selection index out of filtered range).
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        screen.getAllByTestId("desktop-remote-browser-item")[0],
      ).toHaveClass("selected");
      fireEvent.change(input, { target: { value: "zzz" } });
      expect(
        screen.queryAllByTestId("desktop-remote-browser-item"),
      ).toHaveLength(0);
      expect(
        screen.getByTestId("desktop-remote-browser-empty"),
      ).toHaveTextContent("没有匹配的目录");
    });
  });

  it("should render ChatApp with sidebar and hidden header session buttons when workdir is set", () => {
    const { vscode } = renderDesktopApp();

    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [] });

    expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("chat-container")).toBeInTheDocument();
    // Header session buttons are replaced by the sidebar
    expect(screen.queryByTestId("new-session-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("history-btn")).not.toBeInTheDocument();
    // No header more button on desktop — settings/login entries live in the
    // account card menu (sidebar header 更多 was a duplicate, removed 2026-08-29)
    expect(screen.queryByTestId("more-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("desktop-more-btn")).not.toBeInTheDocument();
    // ChatApp still announces readiness to the host
    expect(vscode.postMessage).toHaveBeenCalledWith({
      command: "webviewReady",
    });
  });

  it("should post newSession from the sidebar new-chat button", () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [] });
    vscode.postMessage.mockClear();

    fireEvent.click(screen.getByTestId("desktop-new-session"));

    expect(vscode.postMessage).toHaveBeenCalledWith({ command: "newSession" });
  });

  it("should post newSession from the sidebar new-chat button on a fresh launch with no workdir or recents", () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [] });
    vscode.postMessage.mockClear();

    fireEvent.click(screen.getByTestId("desktop-new-session"));

    // Spec scenario 20: the button is usable before any session/workdir is
    // activated — resolving the directory (recents or blank) is the host's job.
    expect(vscode.postMessage).toHaveBeenCalledWith({ command: "newSession" });
  });

  it("shows the shortcut inline on the new-chat row instead of a tooltip bubble", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [] });

    // Spec desktop-sessions.md scenario 25: the shortcut sits at the row's
    // right end (pure text, revealed by the row's own hover), so neither a
    // Tooltip wrapper nor a native title attribute is involved.
    const btn = screen.getByTestId("desktop-new-session");
    expect(btn.getAttribute("title")).toBeNull();
    expect(btn.closest(".tooltip-container")).toBeNull();
    const shortcut = btn.querySelector("kbd.desktop-sidebar-shortcut");
    expect(shortcut).not.toBeNull();
    expect(shortcut).toHaveTextContent("Ctrl+N");
  });

  it("shows the shortcut inline on the search row instead of a tooltip bubble", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [] });

    const btn = screen.getByTestId("desktop-sidebar-search");
    expect(btn.closest(".tooltip-container")).toBeNull();
    const shortcut = btn.querySelector("kbd.desktop-sidebar-shortcut");
    expect(shortcut).not.toBeNull();
    expect(shortcut).toHaveTextContent("Ctrl+K");
  });

  it("should keep new-chat available when no workdir is picked, and update the workdir name once a workdir state arrives", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [] });
    expect(screen.getByTestId("desktop-workdir")).toHaveTextContent(
      "选择工作目录…",
    );
    // Spec scenario 20: the sidebar 新对话 button must not be gated on an
    // activated workdir/session — the host resolves the directory itself.
    expect(screen.getByTestId("desktop-new-session")).toBeEnabled();

    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/other",
      recentWorkdirs: ["/home/user/other"],
    });
    sendCommand("setInitialState", { messages: [] });

    expect(screen.getByTestId("desktop-workdir")).toHaveTextContent("other");
    // Availability must not flip between the initial and session states
    // (spec scenario 21) — workdir arriving changes the label, not the button.
    expect(screen.getByTestId("desktop-new-session")).toBeEnabled();
    expect(screen.getByTestId("chat-container")).toBeInTheDocument();
  });

  it("should disable the input area when no workdir is selected, and enable it once a workdir arrives", () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    // Signed in: the *only* reason left for the disabled input here is the
    // missing workdir (the unauthenticated gate is covered separately in
    // unauthenticatedInputDisabled.test.tsx).
    sendCommand("setInitialState", { messages: [], isAuthenticated: true });

    const input = screen.getByTestId("message-input");
    expect(input).toHaveAttribute("contenteditable", "false");
    // 禁用但不说原因是老问题：占位文案必须说明当前为何发不出去。
    expect(input.getAttribute("data-placeholder")).toBe("请先选择项目目录");
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    expect(screen.getByLabelText("添加")).toBeDisabled();
    expect(screen.getByLabelText("快捷指令")).toBeDisabled();
    expect(screen.getByLabelText("权限模式")).toBeDisabled();

    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: [],
    });
    sendCommand("setInitialState", { messages: [], isAuthenticated: true });

    expect(input).toHaveAttribute("contenteditable", "true");
    expect(input.getAttribute("data-placeholder")).toBe(
      "/快捷指令，@添加上下文，粘贴图片，Enter发送...",
    );
    expect(screen.getByLabelText("添加")).toBeEnabled();
    expect(screen.getByLabelText("快捷指令")).toBeEnabled();
    expect(screen.getByLabelText("权限模式")).toBeEnabled();
  });

  it("shows the login reason, not the workdir reason, when both reasons apply", () => {
    renderDesktopApp();
    // Unauthenticated AND no workdir at the same time — 登录优先：未登录必然发不出
    // 消息，目录没选只是还没定位到项目。
    sendCommand("desktopWorkdirState", { recentWorkdirs: [] });
    sendCommand("setInitialState", { messages: [], isAuthenticated: false });

    const input = screen.getByTestId("message-input");
    expect(input).toHaveAttribute("contenteditable", "false");
    expect(input.getAttribute("data-placeholder")).toBe("请先登录后再发送消息");

    // 登录后不再是登录原因，剩下的原因是没选目录 —— 两条文案互不串。
    sendCommand("setInitialState", { messages: [], isAuthenticated: true });
    expect(input).toHaveAttribute("contenteditable", "false");
    expect(input.getAttribute("data-placeholder")).toBe("请先选择项目目录");

    // 再选定目录：解除禁用，占位回到默认提示。
    sendCommand("desktopWorkdirState", {
      workdir: "/home/user/project",
      recentWorkdirs: ["/home/user/project"],
    });
    sendCommand("setInitialState", { messages: [], isAuthenticated: true });
    expect(input).toHaveAttribute("contenteditable", "true");
    expect(input.getAttribute("data-placeholder")).toBe(
      "/快捷指令，@添加上下文，粘贴图片，Enter发送...",
    );
  });

  describe("session tree (FR-020)", () => {
    const session = (sessionId: string, title: string) => ({
      sessionId,
      title,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    });

    const groupHeader = (workdir: string) =>
      screen
        .getByTestId(`desktop-session-group-local:${workdir}`)
        .querySelector(".desktop-session-group-header") as HTMLElement;

    it("renders one group per recent directory, all groups expanded by default", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a", "/work/b"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
          {
            host: "local",
            workdir: "/work/b",
            sessions: [session("s2", "hello b")],
          },
        ],
      });

      // Both groups expanded by default: all sessions visible
      expect(screen.getByTestId("desktop-session-item-s1")).toBeInTheDocument();
      expect(screen.getByTestId("desktop-session-item-s2")).toBeInTheDocument();
      // Group headers show directory basenames
      expect(
        screen.getByTestId("desktop-session-group-local:/work/a"),
      ).toHaveTextContent("a");
      expect(
        screen.getByTestId("desktop-session-group-local:/work/b"),
      ).toHaveTextContent("b");
    });

    it("shows only the directory name for a native Windows path", () => {
      // 回归：直接打开的目录是系统原生拼写（反斜杠），worktree 会话的 workdir
      // 却是 `git worktree list` 的 `C:/…` 形态；标题两种拼写都只留目录名，
      // 不能把整条路径漏进来。
      const windowsWorkdir = "C:\\Users\\foo\\gitlab\\codechat";
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: windowsWorkdir,
        recentWorkdirs: [windowsWorkdir],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: windowsWorkdir,
            sessions: [session("s1", "hello")],
          },
        ],
      });

      const name = screen
        .getByTestId(`desktop-session-group-local:${windowsWorkdir}`)
        .querySelector(".desktop-session-group-name") as HTMLElement;
      expect(name.textContent).toBe("codechat");
    });

    it("renders a worktree session under its repo root group", () => {
      renderDesktopApp();
      // Worktree session active: current workdir is the worktree path,
      // but the session groups under its repo root (FR-020/FR-023).
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a/.wave/worktrees/gentle-pike-147",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "worktree chat")],
          },
        ],
      });
      sendCommand("updateCurrentSession", {
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/work/a/.wave/worktrees/gentle-pike-147",
          createdAt: "2026-07-20T00:00:00.000Z",
          lastActiveAt: "2026-07-21T00:00:00.000Z",
          latestTotalTokens: 0,
          firstMessage: "worktree chat",
        },
      });

      expect(screen.getByTestId("desktop-session-item-s1")).toBeInTheDocument();
    });

    it("toggles a group on header click", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a", "/work/b"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
          {
            host: "local",
            workdir: "/work/b",
            sessions: [session("s2", "hello b")],
          },
        ],
      });

      // Collapse an expanded-by-default group
      fireEvent.click(groupHeader("/work/b"));
      expect(
        screen.queryByTestId("desktop-session-item-s2"),
      ).not.toBeInTheDocument();

      // Re-expand it
      fireEvent.click(groupHeader("/work/b"));
      expect(screen.getByTestId("desktop-session-item-s2")).toBeInTheDocument();

      // Collapse the other group
      fireEvent.click(groupHeader("/work/a"));
      expect(
        screen.queryByTestId("desktop-session-item-s1"),
      ).not.toBeInTheDocument();
    });

    it("posts desktopSelectSession with the group workdir when a session is clicked", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-main-s1"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopSelectSession",
        workdir: "/work/a",
        sessionId: "s1",
      });
    });

    it("shows the session name as the row hint on hover", async () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });

      const item = screen.getByTestId("desktop-session-item-s1");
      // The tooltip wraps the row content, NOT the li — ul > li stays valid DOM.
      expect(item.tagName).toBe("LI");
      expect(item.parentElement?.className).toContain("desktop-session-items");
      const container = item.querySelector(".tooltip-container") as HTMLElement;
      expect(container).not.toBeNull();

      // 标题放得下就不出气泡（spec desktop-sessions.md 场景 24）：测试视口够宽，
      // 「hello a」完整显示，走的正是「不出提示」这条分支。
      await act(async () => {
        fireEvent.mouseEnter(container);
      });
      expect(document.querySelector(".tooltip-box.visible")).toBeNull();

      // 真被省略才弹：把标题的尺寸按窄侧栏摆好（内容 240 > 可用 80）。
      const titleEl = item.querySelector(
        ".desktop-session-title",
      ) as HTMLElement;
      Object.defineProperty(titleEl, "clientWidth", {
        configurable: true,
        value: 80,
      });
      Object.defineProperty(titleEl, "scrollWidth", {
        configurable: true,
        value: 240,
      });
      await act(async () => {
        fireEvent.mouseLeave(container);
        fireEvent.mouseEnter(container);
      });

      await waitFor(() => {
        const tooltip = document.querySelector(".tooltip-box.visible");
        expect(tooltip).not.toBeNull();
        // Spec desktop-sessions.md scenario 24: the hint carries the session
        // name; the old "拖拽可并排打开" wording is gone.
        expect(tooltip).toHaveTextContent("hello a");
      });
    });

    it("marks the streaming session current and shows the loading ring on it; background running sessions show one too", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              // s1 runs in the focused pane below; the tree entry carries
              // running:true the way the real host refreshes it on every
              // loading flip (refreshSessionTree, desktopHost.ts) — the shell
              // never forwards the pane's own startStreaming to the sidebar.
              { ...session("s1", "hello a"), running: true },
              { ...session("s2", "hello again"), running: true },
            ],
          },
        ],
      });
      sendCommand("updateCurrentSession", {
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: "2026-07-20T00:00:00.000Z",
          lastActiveAt: "2026-07-21T00:00:00.000Z",
          latestTotalTokens: 0,
          firstMessage: "hello a",
        },
      });
      // The sidebar's current marker reads the focused pane's bound session
      // (DesktopShell) — the host pushes pane-1 → s1 when s1 is active.
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", sessionId: "s1", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });
      // No startStreaming here: the shell never forwards a pane's streaming
      // flag to the sidebar, so the row ring is driven by the tree's
      // running:true above (the real host refreshes the tree on every loading
      // flip — see refreshSessionTree in desktopHost.ts).

      const current = screen.getByTestId("desktop-session-item-s1");
      expect(current.className).toContain("desktop-session-item--current");
      // 用户拍板（2026-09-09）：选中的对话正在生成时也显示 loading——running 不再
      // 被「仅后台会话」过滤，当前激活会话与后台运行会话都渲染同一个 loading 环。
      expect(current.className).toContain("desktop-session-item--status");
      expect(
        current.querySelector(
          ".desktop-session-status-slot--running svg[aria-label='正在运行']",
        ),
      ).not.toBeNull();

      const background = screen.getByTestId("desktop-session-item-s2");
      expect(background.className).toContain("desktop-session-item--status");
      expect(
        background.querySelector(
          ".desktop-session-status-slot--running svg[aria-label='正在运行']",
        ),
      ).not.toBeNull();
    });

    it("shows a waiting dot on background sessions with a pending confirmation, taking precedence over running; the streaming current session keeps its loader", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              {
                ...session("s1", "waiting one"),
                waitingConfirmation: true,
                running: true,
              },
              // s2 streams in the focused pane below; like the real host's
              // refreshSessionTree on each loading flip, the tree entry itself
              // carries running:true — the sidebar never learns it from the
              // pane's startStreaming.
              { ...session("s2", "plain running"), running: true },
            ],
          },
        ],
      });
      sendCommand("updateCurrentSession", {
        session: {
          id: "s2",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: "2026-07-20T00:00:00.000Z",
          lastActiveAt: "2026-07-21T00:00:00.000Z",
          latestTotalTokens: 0,
          firstMessage: "plain running",
        },
      });
      // Bind the focused pane to s2 so the sidebar reads it as current; the
      // current ring then comes from the tree's running:true above (the shell
      // never forwards startStreaming to the sidebar).
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", sessionId: "s2", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });

      const waiting = screen.getByTestId("desktop-session-item-s1");
      // Both flags set: waiting wins — an amber dot, no running loader.
      expect(
        waiting.querySelector(
          ".desktop-session-status-slot--waiting svg[aria-label='等待确认']",
        ),
      ).not.toBeNull();
      expect(waiting.querySelector("svg.loading-ring")).toBeNull();

      const current = screen.getByTestId("desktop-session-item-s2");
      // 当前会话与后台会话渲染同一个 loading 环（2026-09-09 拍板）。s2 上没有待确认，
      // 所以这里确实没有 waiting 槽——「当前会话也标待确认」由下一条用例单独钉住。
      expect(current.className).toContain("desktop-session-item--status");
      expect(
        current.querySelector(
          ".desktop-session-status-slot--running svg[aria-label='正在运行']",
        ),
      ).not.toBeNull();
      expect(
        current.querySelector(".desktop-session-status-slot--waiting"),
      ).toBeNull();
    });

    it("marks the session in the active chat as waiting too — 待确认 is a state fact, not a read receipt", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              { ...session("s1", "waiting here"), waitingConfirmation: true },
              session("s2", "idle elsewhere"),
            ],
          },
        ],
      });
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", sessionId: "s1", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });

      const current = screen.getByTestId("desktop-session-item-s1");
      expect(current.className).toContain("desktop-session-item--current");
      // 2026-12-16 拍板：打开会话不清除它，只有该会话的确认请求被响应后才消失
      // （spec desktop-sessions.md 场景 5）。
      expect(
        current.querySelector(
          ".desktop-session-status-slot--waiting svg[aria-label='等待确认']",
        ),
      ).not.toBeNull();
    });

    it("shows the blue dot for a foreground-idle session that still owns background work — current row included", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              {
                ...session("s1", "background run"),
                runningBackgroundWork: true,
                running: true,
              },
              {
                ...session("s2", "background idle"),
                runningBackgroundWork: true,
              },
            ],
          },
        ],
      });
      // 把 s2 绑到聚焦分屏，让它成为「当前会话」：蓝点不该因为它在屏上而消失。
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", sessionId: "s2", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });

      const active = screen.getByTestId("desktop-session-item-s2");
      // 前台回合结束、后台任务还在跑 ⇒ 蓝点（spec 场景 26）；当前正在看的那条也标。
      expect(
        active.querySelector(
          ".desktop-session-status-slot--background svg[aria-label='有后台任务在跑']",
        ),
      ).not.toBeNull();

      const streaming = screen.getByTestId("desktop-session-item-s1");
      // 同一条行上又在生成 ⇒ 优先级让给 loading 环，蓝点不叠加。
      expect(
        streaming.querySelector(
          ".desktop-session-status-slot--running svg[aria-label='正在运行']",
        ),
      ).not.toBeNull();
      expect(
        streaming.querySelector(".desktop-session-status-slot--background"),
      ).toBeNull();
    });

    it("shows 无会话 for an expanded empty group", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [{ host: "local", workdir: "/work/a", sessions: [] }],
      });

      expect(
        screen.getByTestId("desktop-session-group-local:/work/a"),
      ).toHaveTextContent("无会话");
    });

    it("posts desktopDeleteSession after the user confirms", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });
      vscode.postMessage.mockClear();

      // Delete lives inside the row's 更多 menu (并排打开/删除会话).
      fireEvent.click(screen.getByTestId("desktop-session-more-s1"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-delete"));

      // Deletion only proceeds after confirming the in-webview dialog
      expect(screen.getByTestId("confirm-dialog-overlay")).toBeInTheDocument();
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopDeleteSession" }),
      );

      fireEvent.click(screen.getByTestId("confirm-dialog-confirm"));

      expect(
        screen.queryByTestId("confirm-dialog-overlay"),
      ).not.toBeInTheDocument();
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopDeleteSession",
        sessionId: "s1",
      });
    });

    it("offers 并排打开 / 重命名 / 删除会话 in the row's 更多 menu; 并排打开 posts desktopOpenPane", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });
      // s1 already shows in the sole pane — 并排打开 on a visible session skips
      // the min-width gate (DesktopShell.handleOpenPane) and posts directly.
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-1", sessionId: "s1", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s1"));

      const menu = screen.getByTestId("desktop-session-menu");
      expect(menu).toHaveTextContent("并排打开");
      expect(menu).toHaveTextContent("重命名");
      expect(menu).toHaveTextContent("删除会话");

      fireEvent.click(screen.getByTestId("desktop-session-menu-split"));

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopOpenPane",
          sessionId: "s1",
        }),
      );
      // The menu closes after activating an item.
      expect(
        screen.queryByTestId("desktop-session-menu"),
      ).not.toBeInTheDocument();
    });

    it("keeps every session main button in the Tab order; 更多 buttons stay out", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a"), session("s2", "hello b")],
          },
        ],
      });

      // Spec 「会话管理」scenario 13: session main buttons are natively
      // Tab-focusable — Tab walks the tree row by row (claude.ai model).
      // Delete buttons never enter the Tab order (←/→ only).
      const mainS1 = screen.getByTestId("desktop-session-main-s1");
      const mainS2 = screen.getByTestId("desktop-session-main-s2");
      expect(mainS1.tabIndex).toBe(0);
      expect(mainS2.tabIndex).toBe(0);
      expect(screen.getByTestId("desktop-session-more-s1").tabIndex).toBe(-1);
      expect(screen.getByTestId("desktop-session-more-s2").tabIndex).toBe(-1);
    });

    it("moves focus between rows with ↑/↓ including wrap-around, and follows with Home/End", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a"), session("s2", "hello b")],
          },
        ],
      });
      const mainS1 = screen.getByTestId("desktop-session-main-s1");
      const mainS2 = screen.getByTestId("desktop-session-main-s2");

      act(() => {
        mainS2.focus();
      });
      // ↓ wraps past the last row to the first.
      fireEvent.keyDown(mainS2, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainS1);

      fireEvent.keyDown(mainS1, { key: "ArrowUp" });
      expect(document.activeElement).toBe(mainS2);

      fireEvent.keyDown(mainS2, { key: "End" });
      expect(document.activeElement).toBe(mainS2);
      fireEvent.keyDown(mainS2, { key: "Home" });
      expect(document.activeElement).toBe(mainS1);
    });

    it("crosses within one row via ←/→ between the main button and the 更多 button", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a"), session("s2", "hello b")],
          },
        ],
      });
      const mainS1 = screen.getByTestId("desktop-session-main-s1");
      const moreS1 = screen.getByTestId("desktop-session-more-s1");

      act(() => {
        mainS1.focus();
      });
      fireEvent.keyDown(mainS1, { key: "ArrowRight" });
      expect(document.activeElement).toBe(moreS1);
      // Clamped at the row's edge: a second → stays put.
      fireEvent.keyDown(moreS1, { key: "ArrowRight" });
      expect(document.activeElement).toBe(moreS1);
      // ← returns to the row's main button.
      fireEvent.keyDown(moreS1, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(mainS1);

      // Vertical movement from the 更多 button resumes from that row.
      const mainS2 = screen.getByTestId("desktop-session-main-s2");
      act(() => {
        moreS1.focus();
      });
      fireEvent.keyDown(moreS1, { key: "ArrowDown" });
      expect(document.activeElement).toBe(mainS2);
    });

    it("does not delete when the user cancels the confirm dialog", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s1"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-delete"));
      fireEvent.click(screen.getByTestId("confirm-dialog-cancel"));

      expect(
        screen.queryByTestId("confirm-dialog-overlay"),
      ).not.toBeInTheDocument();
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopDeleteSession" }),
      );
    });

    /** Session tree with a single worktree session "wt" and an open delete dialog. */
    const openWorktreeDelete = (
      vscode: ReturnType<typeof createMockVscode>,
    ) => {
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              {
                sessionId: "wt",
                title: "wt session",
                lastActiveAt: Date.now(),
                hasWorktree: true,
              },
            ],
          },
        ],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-wt"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-delete"));
    };

    /** The worktree-changes query posted by the dialog, if any. */
    const worktreeChangesRequest = (
      vscode: ReturnType<typeof createMockVscode>,
    ) =>
      vscode.postMessage.mock.calls
        .map((call) => call[0])
        .find((msg) => msg?.command === "desktopGetWorktreeChanges");

    it("lists the files and commits a worktree deletion would lose", () => {
      const { vscode } = renderDesktopApp();
      openWorktreeDelete(vscode);

      const request = worktreeChangesRequest(vscode);
      expect(request).toMatchObject({ sessionId: "wt" });

      sendCommand("desktopWorktreeChanges", {
        sessionId: "wt",
        requestId: request.requestId,
        changes: { files: 3, commits: 2 },
      });

      const dialog = screen.getByTestId("confirm-dialog-overlay");
      expect(dialog).toHaveTextContent("3 个未提交文件");
      expect(dialog).toHaveTextContent("2 个未合并提交");
      expect(dialog).toHaveTextContent("删除后不可恢复");
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
    });

    it("applies a reply that lands in the same task as the query", () => {
      // Some hosts answer inside the postMessage call itself (the e2e/demo
      // harnesses do; a real one could answer from cache). The reply must still
      // be attributed to the dialog that asked — resolving that dialog's
      // identity once React has re-rendered is too late for a same-task reply,
      // and the dialog would sit at "正在检查" until the fallback timer.
      const { vscode } = renderDesktopApp();
      const reply = vscode.postMessage.getMockImplementation();
      vscode.postMessage.mockImplementation((message) => {
        reply?.(message);
        if (message?.command === "desktopGetWorktreeChanges") {
          sendCommand("desktopWorktreeChanges", {
            sessionId: message.sessionId,
            requestId: message.requestId,
            changes: { files: 2, commits: 1 },
          });
        }
      });

      openWorktreeDelete(vscode);

      const dialog = screen.getByTestId("confirm-dialog-overlay");
      expect(dialog).not.toHaveTextContent("正在检查");
      expect(dialog).toHaveTextContent("2 个未提交文件");
      expect(dialog).toHaveTextContent("1 个未合并提交");
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
    });

    it("blocks confirmation until the loss is known, then deletes on confirm", () => {
      const { vscode } = renderDesktopApp();
      openWorktreeDelete(vscode);

      const request = worktreeChangesRequest(vscode);
      expect(screen.getByTestId("confirm-dialog-overlay")).toHaveTextContent(
        "正在检查",
      );
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeDisabled();

      sendCommand("desktopWorktreeChanges", {
        sessionId: "wt",
        requestId: request.requestId,
        changes: { files: 1, commits: 0 },
      });

      fireEvent.click(screen.getByTestId("confirm-dialog-confirm"));
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopDeleteSession",
        sessionId: "wt",
      });
    });

    it("keeps the plain confirmation for a clean worktree", () => {
      const { vscode } = renderDesktopApp();
      openWorktreeDelete(vscode);

      sendCommand("desktopWorktreeChanges", {
        sessionId: "wt",
        requestId: worktreeChangesRequest(vscode).requestId,
        changes: { files: 0, commits: 0 },
      });

      expect(
        screen.getByTestId("confirm-dialog-overlay"),
      ).not.toHaveTextContent("改动");
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
    });

    it("falls back to the generic warning when the check fails", () => {
      const { vscode } = renderDesktopApp();
      openWorktreeDelete(vscode);

      // Host unreachable / not a repo: worst case must still warn.
      sendCommand("desktopWorktreeChanges", {
        sessionId: "wt",
        requestId: worktreeChangesRequest(vscode).requestId,
        changes: null,
      });

      expect(screen.getByTestId("confirm-dialog-overlay")).toHaveTextContent(
        "未提交的改动将丢失",
      );
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
    });

    it("ignores the reply of a dialog that was cancelled", () => {
      const { vscode } = renderDesktopApp();
      openWorktreeDelete(vscode);
      const staleRequestId = worktreeChangesRequest(vscode).requestId;

      fireEvent.click(screen.getByTestId("confirm-dialog-cancel"));
      fireEvent.click(screen.getByTestId("desktop-session-more-wt"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-delete"));

      sendCommand("desktopWorktreeChanges", {
        sessionId: "wt",
        requestId: staleRequestId,
        changes: { files: 5, commits: 5 },
      });

      // The reopened dialog is still counting — a stale reply must not stand in
      // for the current check.
      expect(screen.getByTestId("confirm-dialog-overlay")).toHaveTextContent(
        "正在检查",
      );
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeDisabled();
    });

    it("does not query changes for a non-worktree session", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1", "hello a")],
          },
        ],
      });
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s1"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-delete"));

      expect(worktreeChangesRequest(vscode)).toBeUndefined();
      expect(
        screen.getByTestId("confirm-dialog-overlay"),
      ).not.toHaveTextContent("worktree");
      expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
    });

    // The check has no built-in timeout on the host side: a wedged host (or a
    // future early-return path that forgets to reply) would leave the dialog
    // "checking" and unconfirmable forever — the session becomes undeletable
    // from the UI. The dialog must rescue itself.
    describe("worktree changes check timeout", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it("falls back to the generic warning when the host never answers", () => {
        const { vscode } = renderDesktopApp();
        openWorktreeDelete(vscode);

        expect(worktreeChangesRequest(vscode)).toBeDefined();
        expect(screen.getByTestId("confirm-dialog-overlay")).toHaveTextContent(
          "正在检查",
        );
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeDisabled();

        act(() => {
          vi.advanceTimersByTime(WORKTREE_CHANGES_TIMEOUT_MS);
        });

        const dialog = screen.getByTestId("confirm-dialog-overlay");
        // Unknown is not clean: the generic warning, not "no changes".
        expect(dialog).toHaveTextContent("未提交的改动将丢失");
        expect(dialog).not.toHaveTextContent("正在检查");
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
      });

      it("keeps the counts when the host answers in time", () => {
        const { vscode } = renderDesktopApp();
        openWorktreeDelete(vscode);

        // Answer just before the deadline…
        act(() => {
          vi.advanceTimersByTime(WORKTREE_CHANGES_TIMEOUT_MS - 1);
        });
        sendCommand("desktopWorktreeChanges", {
          sessionId: "wt",
          requestId: worktreeChangesRequest(vscode).requestId,
          changes: { files: 3, commits: 2 },
        });
        // …then cross the original deadline: the cleared timer must not fire.
        act(() => {
          vi.advanceTimersByTime(WORKTREE_CHANGES_TIMEOUT_MS * 2);
        });

        const dialog = screen.getByTestId("confirm-dialog-overlay");
        expect(dialog).toHaveTextContent("3 个未提交文件");
        expect(dialog).toHaveTextContent("2 个未合并提交");
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
      });

      it("drops a late reply instead of re-blocking the dialog", () => {
        const { vscode } = renderDesktopApp();
        openWorktreeDelete(vscode);
        const staleRequestId = worktreeChangesRequest(vscode).requestId;

        act(() => {
          vi.advanceTimersByTime(WORKTREE_CHANGES_TIMEOUT_MS);
        });
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();

        // The reply the host eventually sends must be discarded — it would
        // otherwise flip the dialog back to "checking" and re-disable confirm.
        sendCommand("desktopWorktreeChanges", {
          sessionId: "wt",
          requestId: staleRequestId,
          changes: { files: 5, commits: 5 },
        });

        const dialog = screen.getByTestId("confirm-dialog-overlay");
        expect(dialog).not.toHaveTextContent("正在检查");
        expect(dialog).toHaveTextContent("未提交的改动将丢失");
        expect(dialog).not.toHaveTextContent("5 个未提交文件");
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
      });

      it("keeps its own timer when the reply names another session", () => {
        const { vscode } = renderDesktopApp();
        openWorktreeDelete(vscode);

        // Matches the requestId but names a different session — it describes
        // nothing this dialog asked for. Consuming it would also clear the
        // fallback timer, stranding the dialog "checking" with a disabled
        // confirm and no way out.
        sendCommand("desktopWorktreeChanges", {
          sessionId: "other",
          requestId: worktreeChangesRequest(vscode).requestId,
          changes: { files: 9, commits: 9 },
        });

        expect(screen.getByTestId("confirm-dialog-overlay")).toHaveTextContent(
          "正在检查",
        );

        act(() => {
          vi.advanceTimersByTime(WORKTREE_CHANGES_TIMEOUT_MS);
        });

        const dialog = screen.getByTestId("confirm-dialog-overlay");
        expect(dialog).not.toHaveTextContent("正在检查");
        expect(dialog).toHaveTextContent("未提交的改动将丢失");
        expect(dialog).not.toHaveTextContent("9 个未提交文件");
        expect(screen.getByTestId("confirm-dialog-confirm")).toBeEnabled();
      });
    });
  });

  describe("worktree controls (FR-022/FR-023)", () => {
    const branches = { branches: ["main", "dev"], current: "main" };

    it("requests branches when a workdir arrives, then shows branch selector + checkbox once the repo is confirmed", () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopListGitBranches",
        workdir: "/work/a",
      });
      // Git-ness is not known until the branch query answers — the controls
      // must not appear before the reply confirms the directory is a git repo
      // (the delay-gated loading placeholder has not fired yet).
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();

      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });

      expect(screen.getByTestId("desktop-branch-selector")).toHaveTextContent(
        "main",
      );
      // 勾选读设备级记忆，首次使用（没有记忆）时**不勾选**：不替用户复制仓库
      // （spec desktop/desktop-sessions.md 场景 11、场景 1）。
      const checkbox = screen
        .getByTestId("desktop-worktree-checkbox")
        .querySelector("input");
      expect(checkbox).not.toBeChecked();
    });

    it("stays hidden when the workdir is not a git repo (result null)", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      // Still undetermined while the query is in flight (and under the loading
      // delay) — nothing to show yet.
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();

      sendCommand("desktopGitBranches", { workdir: "/work/a", result: null });

      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();
    });

    it("keeps the row in place but inert, with the reason on the same line, when git is missing", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });

      // 宿主把「git 根本没起来」与「不是仓库」分开答：前者留在原位 + 说明原因，
      // 后者整行隐藏（spec desktop/desktop-sessions.md 场景 4）。
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: { branches: [], current: null, reason: "git-unavailable" },
      });

      const controls = screen.getByTestId("desktop-worktree-controls");
      // 分支选择器没有分支名可显示，也点不开菜单。
      const trigger = screen.getByTestId("desktop-branch-selector");
      expect(trigger).toHaveTextContent("");
      expect(trigger).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(trigger);
      expect(
        screen.queryByTestId("desktop-branch-menu"),
      ).not.toBeInTheDocument();

      // 勾选项保持不勾选且不可勾选 —— 记忆里的偏好不被改写。
      const checkbox = within(
        screen.getByTestId("desktop-worktree-checkbox"),
      ).getByRole("checkbox");
      expect(checkbox).toBeDisabled();
      expect(checkbox).not.toBeChecked();

      // 原因写在同一行的右侧：形制照同行的「worktree 创建中…」（12px 斜体小字），
      // 全文（装法 + 装完重启应用）在气泡里。
      const hint = screen.getByTestId("desktop-worktree-git-hint");
      expect(hint).toHaveTextContent("需要 git");
      expect(controls).toContainElement(hint);
      // 气泡是常驻渲染的（未显示时只是 visibility: hidden），所以按文本取 ——
      // getByRole 会把不可见节点排除在无障碍树外，取不到它。
      expect(within(controls).getByText(/重启应用/)).toBeInTheDocument();
    });

    it("names the install step of the machine that ran git, not this window's OS", () => {
      // 桌面 pane 可以连 SSH / WSL 主机：git 缺在那台机器上，装法得按它的系统
      // 说。平台由宿主随回执下发（这里是 darwin），不能拿渲染端嗅探。
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/remote",
        recentWorkdirs: ["/work/remote"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopGitBranches", {
        workdir: "/work/remote",
        result: {
          branches: [],
          current: null,
          reason: "git-unavailable",
          platform: "darwin",
        },
      });

      const controls = screen.getByTestId("desktop-worktree-controls");
      expect(
        within(controls).getByText(/xcode-select --install/),
      ).toBeInTheDocument();
    });

    it("sends normally instead of creating a worktree when git is missing", async () => {
      // 记忆里勾着 worktree，但本机没有 git：宿主回的是一条**真值**回执（只有
      // reason，branches 为空）。不把它排除掉就会去建 worktree，失败后宿主只推
      // 一条系统消息、用户这句话永远发不出去，而勾选框画的是「未勾选」。
      localStorage.setItem("wave.chat.worktreeDefault", "1");
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: { branches: [], current: null, reason: "git-unavailable" },
      });
      vscode.postMessage.mockClear();

      const input = screen.getByTestId("message-input");
      input.textContent = "hello";
      await fireInput(input, { inputType: "insertText" });
      fireEvent.click(screen.getByTestId("send-btn"));

      const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
      expect(
        sent.find(
          (m: Record<string, unknown>) => m.command === "desktopCreateWorktree",
        ),
      ).toBeUndefined();
      expect(
        sent.find((m: Record<string, unknown>) => m.command === "sendMessage"),
      ).toEqual(expect.objectContaining({ text: "hello" }));
    });

    it("hides the controls on workdir switch until the new directory is confirmed to be a git repo", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      expect(
        screen.getByTestId("desktop-worktree-controls"),
      ).toBeInTheDocument();

      // Switch to another directory: the stale branch list must not be shown
      // under it — the new directory's git-ness is unknown until the fresh
      // reply lands, so the controls stay hidden in between.
      sendCommand("desktopWorkdirState", {
        workdir: "/work/b",
        recentWorkdirs: ["/work/b", "/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });

      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();

      sendCommand("desktopGitBranches", {
        workdir: "/work/b",
        result: { branches: ["feature", "main"], current: "main" },
      });

      expect(
        screen.getByTestId("desktop-worktree-controls"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("desktop-branch-selector")).toHaveTextContent(
        "main",
      );
    });

    it("does not flash the git controls when switching to a non-git directory", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      // The previous query is still in flight when the user switches away —
      // its reply for /work/a must not resurrect the controls under /work/b.
      sendCommand("desktopWorkdirState", {
        workdir: "/work/b",
        recentWorkdirs: ["/work/b", "/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });

      // Late reply for the previous (git) directory arrives first: quarantined
      // by the workdir key — still hidden.
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();

      // The new directory's own reply confirms it is NOT a git repo — the
      // controls never appeared during the switch, and no loading placeholder
      // showed either (real timers: the delay never elapses here).
      sendCommand("desktopGitBranches", { workdir: "/work/b", result: null });
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();
    });

    // desktop-sessions.md「基于分支的 worktree 隔离会话」场景 7/8 + desktop-remote.md
    // 「SSH 远程主机」场景 25: the controls stay hidden while the branch query is in flight, but a
    // slow query (a remote host standing up its SSH tunnel + daemon) must not
    // leave the user with zero feedback — a loading placeholder appears once the
    // delay elapses. A fast local reply lands under the delay, so it never
    // flashes.
    describe("branch query loading placeholder", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const openNewSession = (workdir: string, recentWorkdirs: string[]) => {
        sendCommand("desktopWorkdirState", { workdir, recentWorkdirs });
        sendCommand("setInitialState", { messages: [] });
      };

      it("shows the placeholder once the delay elapses without a reply, then swaps to the controls", () => {
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);

        // In flight but under the delay: nothing yet.
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toHaveTextContent("分支加载中");

        sendCommand("desktopGitBranches", {
          workdir: "/work/a",
          result: branches,
        });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByTestId("desktop-worktree-controls"),
        ).toBeInTheDocument();
      });

      it("never flashes the placeholder when the reply beats the delay", () => {
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);

        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS - 1);
        });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();

        sendCommand("desktopGitBranches", {
          workdir: "/work/a",
          result: branches,
        });
        // Even past the delay, the already-answered query must not resurface a
        // placeholder (the timer was cleared by the workdir change).
        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByTestId("desktop-worktree-controls"),
        ).toBeInTheDocument();
      });

      it("does not resurrect the placeholder when a non-git reply beats the delay", () => {
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);

        // 非 git 目录的查询几乎立刻失败（git 一进 cwd 就报错退出），回执落在
        // 阈值之前 —— 那一行不允许在之后自己冒出来。
        sendCommand("desktopGitBranches", { workdir: "/work/a", result: null });

        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByTestId("desktop-worktree-controls"),
        ).not.toBeInTheDocument();
      });

      it("clears the placeholder without showing controls when a slow directory turns out to be non-git", () => {
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);

        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toBeInTheDocument();

        sendCommand("desktopGitBranches", { workdir: "/work/a", result: null });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByTestId("desktop-worktree-controls"),
        ).not.toBeInTheDocument();
      });

      it("keeps the current workdir's placeholder when a late reply for the previous directory arrives", () => {
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);
        // Switch to another directory while /work/a's query is still in flight.
        openNewSession("/work/b", ["/work/b", "/work/a"]);

        act(() => {
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toBeInTheDocument();

        // A stale reply for the previous directory must not clear the current
        // workdir's placeholder…
        sendCommand("desktopGitBranches", {
          workdir: "/work/a",
          result: branches,
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toBeInTheDocument();

        // …only the reply for the workdir actually on screen does.
        sendCommand("desktopGitBranches", {
          workdir: "/work/b",
          result: branches,
        });
        expect(
          screen.queryByTestId("desktop-branches-loading"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByTestId("desktop-worktree-controls"),
        ).toBeInTheDocument();
      });

      it("shows the host's startup stage in that line while the first connect is what it waits for", () => {
        // 首次连一台远程主机（或本机首次启动）：分支查询等的是连接本身，
        // 于是宿主上报的阶段文案就落在这同一行（spec ui/stdio-transport.md 场景 9）。
        renderDesktopApp();
        openNewSession("/work/a", ["/work/a"]);

        act(() => {
          sendCommand("loadingStage", { text: "正在连接 prod…" });
          vi.advanceTimersByTime(BRANCH_LIST_LOADING_DELAY_MS);
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toHaveTextContent("正在连接 prod…");

        // 阶段推进就地换字（不重新等阈值、不新增行）。
        act(() => {
          sendCommand("loadingStage", {
            text: "正在下载 Node.js 运行时（约 50 MB）…",
          });
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toHaveTextContent("正在下载 Node.js 运行时（约 50 MB）…");

        // 连接收口（宿主给 null）：这一行退回原本的分支加载文案，位置不变。
        act(() => {
          sendCommand("loadingStage", { text: null });
        });
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).toHaveTextContent("分支加载中");
        expect(
          screen.getByTestId("desktop-branches-loading"),
        ).not.toHaveTextContent("正在下载 Node.js 运行时");
      });
    });

    it("selects a branch from the dropdown", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });

      fireEvent.click(screen.getByTestId("desktop-branch-selector"));
      const items = screen.getAllByTestId("desktop-branch-item");
      expect(items).toHaveLength(2);

      fireEvent.click(items[1]);
      expect(screen.getByTestId("desktop-branch-selector")).toHaveTextContent(
        "dev",
      );
      expect(
        screen.queryByTestId("desktop-branch-menu"),
      ).not.toBeInTheDocument();
    });

    it("posts desktopCreateWorktree instead of sendMessage when the checkbox is on", async () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      vscode.postMessage.mockClear();

      // The checkbox is off by default (device-level memory) — turn it on, then
      // pick dev as the base branch.
      fireEvent.click(
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input")!,
      );
      fireEvent.click(screen.getByTestId("desktop-branch-selector"));
      fireEvent.click(screen.getAllByTestId("desktop-branch-item")[1]);

      const input = screen.getByTestId("message-input");
      input.textContent = "hello worktree";
      await fireInput(input, { inputType: "insertText" });
      fireEvent.click(screen.getByTestId("send-btn"));

      const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
      expect(
        sentMessages.find(
          (m: Record<string, unknown>) => m.command === "sendMessage",
        ),
      ).toBeUndefined();
      expect(
        sentMessages.find(
          (m: Record<string, unknown>) => m.command === "desktopCreateWorktree",
        ),
      ).toEqual({
        command: "desktopCreateWorktree",
        paneId: "pane-1",
        workdir: "/work/a",
        baseBranch: "dev",
        text: "hello worktree",
        images: undefined,
      });
      // The user's choice stays put for the next session (it is remembered)
      expect(
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input"),
      ).toBeChecked();
      // While the host creates the worktree, the checkbox shows the creating
      // indicator and is disabled.
      expect(screen.getByTestId("desktop-worktree-creating")).toHaveTextContent(
        "worktree 创建中…",
      );
      expect(
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input"),
      ).toBeDisabled();
      // The spawned session's setInitialState carries the worktree path as its
      // cwd — the still-visible new-session pickers must keep showing the repo
      // the user picked (/work/a → "a") and the chosen base branch (dev), not
      // flash the worktree path/branch.
      sendCommand("setInitialState", {
        workdir: "/work/wt-a",
        messages: [],
        isAuthenticated: true,
      });
      expect(screen.getByTestId("desktop-workdir")).toHaveTextContent("a");
      expect(screen.getByTestId("desktop-branch-selector")).toHaveTextContent(
        "dev",
      );
      expect(
        screen.getByTestId("desktop-worktree-creating"),
      ).toBeInTheDocument();
      // The host's ack (success or failure) clears the indicator.
      sendCommand("desktopWorktreeCreated", {});
      expect(
        screen.queryByTestId("desktop-worktree-creating"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input"),
      ).not.toBeDisabled();
      // The first visible message (the forwarded user message) hides the
      // new-session pickers.
      sendCommand("updateMessages", {
        messages: [MockDataGenerator.createUserMessage("hello worktree")],
      });
      expect(screen.queryByTestId("desktop-workdir")).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();
    });

    it("posts sendMessage normally when the checkbox is off", async () => {
      const { vscode } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      vscode.postMessage.mockClear();

      // Nothing to click: with no remembered choice the checkbox starts off.
      expect(
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input"),
      ).not.toBeChecked();

      const input = screen.getByTestId("message-input");
      input.textContent = "plain message";
      await fireInput(input, { inputType: "insertText" });
      fireEvent.click(screen.getByTestId("send-btn"));

      const sentMessages = vscode.postMessage.mock.calls.map((c) => c[0]);
      expect(
        sentMessages.find(
          (m: Record<string, unknown>) => m.command === "desktopCreateWorktree",
        ),
      ).toBeUndefined();
      expect(
        sentMessages.find(
          (m: Record<string, unknown>) => m.command === "sendMessage",
        ),
      ).toBeDefined();
    });

    it("remembers the checkbox choice across new sessions and workdir switches", () => {
      const { unmount } = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });

      const checkboxInput = () =>
        screen.getByTestId("desktop-worktree-checkbox").querySelector("input")!;

      // 拨动即写设备级偏好（spec desktop/desktop-sessions.md 场景 11）
      fireEvent.click(checkboxInput());
      expect(checkboxInput()).toBeChecked();
      expect(localStorage.getItem("wave.chat.worktreeDefault")).toBe("1");

      // 切目录：基准分支跟着新目录走，勾选保持记忆值（场景 13）
      sendCommand("desktopWorkdirState", {
        workdir: "/work/b",
        recentWorkdirs: ["/work/b"],
      });
      sendCommand("desktopGitBranches", {
        workdir: "/work/b",
        result: { branches: ["main", "release"], current: "release" },
      });
      expect(screen.getByTestId("desktop-branch-selector")).toHaveTextContent(
        "release",
      );
      expect(checkboxInput()).toBeChecked();

      // 重新挂载（等价于重启应用后回到新会话页）仍读到记忆值（场景 12）
      unmount();
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      expect(checkboxInput()).toBeChecked();

      // 取消勾选：键被删掉（回到默认不勾选），下一次新建对话自然也是关的
      fireEvent.click(checkboxInput());
      expect(checkboxInput()).not.toBeChecked();
      expect(localStorage.getItem("wave.chat.worktreeDefault")).toBeNull();
    });

    it("hides the controls once the conversation starts", () => {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: branches,
      });
      expect(
        screen.getByTestId("desktop-worktree-controls"),
      ).toBeInTheDocument();

      sendCommand("updateMessages", {
        messages: [MockDataGenerator.createUserMessage("hi")],
      });

      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();
    });
  });

  describe("split-view panes (FR-032~036)", () => {
    const session = (sessionId: string, title: string) => ({
      sessionId,
      title,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    });

    function renderWithPanes(
      panes: Array<{
        paneId: string;
        sessionId?: string;
        width?: number;
        hasContent?: boolean;
      }>,
      focusedPaneId: string | null,
    ) {
      const result = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [], isAuthenticated: true });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            workdir: "/work/a",
            sessions: [session("s1", "chat one"), session("s2", "chat two")],
          },
        ],
      });
      sendCommand("desktopPanes", { panes, focusedPaneId });
      // The pane-scoped ChatApp instances mount on desktopPanes; initialize
      // each with its pane-tagged empty snapshot so input areas render —
      // pane-scoped instances only accept messages tagged with their paneId.
      for (const p of panes) {
        sendCommand("setInitialState", {
          messages: [],
          paneId: p.paneId,
          isAuthenticated: true,
        });
      }
      return result;
    }

    // The width the drag logic divides is stated by the test, not inherited from
    // the page: pin the row's measured rect so the per-pane numbers hold.
    function mockRowWidth(width: number) {
      const row = screen.getByTestId("desktop-pane-row");
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
        width,
        height: 600,
        top: 0,
        left: 0,
        bottom: 600,
        right: width,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }

    function mockRowsContainerHeight(height: number) {
      const el = screen.getByTestId("desktop-pane-rows");
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        width: 1200,
        height,
        top: 0,
        left: 0,
        bottom: height,
        right: 1200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }

    function mockPaneRect(paneId: string, left: number, width: number) {
      const el = screen.getByTestId(`desktop-pane-${paneId}`);
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        width,
        height: 600,
        top: 0,
        left,
        bottom: 600,
        right: left + width,
        x: left,
        y: 0,
        toJSON: () => ({}),
      });
    }

    it("renders one paneId-scoped chat container per pushed pane", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      expect(screen.getByTestId("desktop-shell")).toBeInTheDocument();
      expect(screen.getByTestId("desktop-pane-pane-0")).toBeInTheDocument();
      expect(screen.getByTestId("desktop-pane-pane-1")).toBeInTheDocument();
      expect(screen.getAllByTestId("chat-container")).toHaveLength(2);
    });

    it("marks the focused pane and posts desktopFocusPane on mousedown of another pane", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      expect(screen.getByTestId("desktop-pane-pane-0").className).toContain(
        "desktop-pane--focused",
      );
      expect(screen.getByTestId("desktop-pane-pane-1").className).not.toContain(
        "desktop-pane--focused",
      );

      vscode.postMessage.mockClear();
      fireEvent.mouseDown(screen.getByTestId("desktop-pane-pane-1"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopFocusPane",
        paneId: "pane-1",
      });
    });

    it("does not re-post focus when clicking the already-focused pane", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      vscode.postMessage.mockClear();

      fireEvent.mouseDown(screen.getByTestId("desktop-pane-pane-0"));

      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopFocusPane" }),
      );
    });

    it("highlights every pane-displayed session in the sidebar — focused strong, others weak", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      const s1 = screen.getByTestId("desktop-session-item-s1");
      const s2 = screen.getByTestId("desktop-session-item-s2");
      expect(s1.className).toContain("desktop-session-item--current");
      expect(s1.className).not.toContain("desktop-session-item--visible");
      expect(s2.className).toContain("desktop-session-item--visible");
      expect(s2.className).not.toContain("desktop-session-item--current");
    });

    it("shows the running ring on a session generating in a non-focused pane (visible, not current)", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      // s2 is displayed in pane-1 (weak-highlighted, not the focused/current
      // session); mark it generating and expect its row to carry the loader.
      sendCommand("desktopSessionTree", {
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              session("s1", "chat one"),
              { ...session("s2", "chat two"), running: true },
            ],
          },
        ],
      });

      const visible = screen.getByTestId("desktop-session-item-s2");
      expect(visible.className).toContain("desktop-session-item--visible");
      // 2026-09-09 决策：running 不再被「仅后台会话」过滤——正显示在其它 pane 的
      // 会话生成时行上也渲染 loading 环。
      expect(
        visible.querySelector(
          ".desktop-session-status-slot--running svg[aria-label='正在运行']",
        ),
      ).not.toBeNull();

      // The focused pane's session (current) is idle → no status slot.
      const current = screen.getByTestId("desktop-session-item-s1");
      expect(current.querySelector(".desktop-session-status-slot")).toBeNull();
    });

    it("moves the strong sidebar highlight when the focused pane changes", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        focusedPaneId: "pane-1",
      });

      expect(screen.getByTestId("desktop-session-item-s1").className).toContain(
        "desktop-session-item--visible",
      );
      expect(screen.getByTestId("desktop-session-item-s2").className).toContain(
        "desktop-session-item--current",
      );
    });

    it("does not weak-highlight sessions that no pane displays, nor new-session panes", () => {
      renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }, { paneId: "pane-1" }],
        "pane-1",
      );

      const s1 = screen.getByTestId("desktop-session-item-s1");
      const s2 = screen.getByTestId("desktop-session-item-s2");
      // Focused pane has no session — nothing gets the strong highlight.
      expect(s1.className).toContain("desktop-session-item--visible");
      expect(s1.className).not.toContain("desktop-session-item--current");
      expect(s2.className).not.toContain("desktop-session-item--visible");
      expect(s2.className).not.toContain("desktop-session-item--current");
    });

    it("shows a close button per pane only when more than one pane is open", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      expect(
        screen.getByTestId("desktop-pane-close-pane-0"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("desktop-pane-close-pane-1"),
      ).toBeInTheDocument();
    });

    it("posts desktopClosePane with the paneId when the close button is clicked", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-pane-close-pane-1"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopClosePane",
        paneId: "pane-1",
      });
    });

    it("makes sidebar session items draggable and seeds the drag payload on dragstart", () => {
      renderWithPanes([{ paneId: "pane-0", sessionId: "s1" }], "pane-0");

      const item = screen.getByTestId("desktop-session-item-s2");
      expect(item).toHaveAttribute("draggable", "true");

      const dataTransfer = makeDataTransfer();
      fireDrag(item, "dragstart", dataTransfer);
      expect(dataTransfer.getData("application/x-wave-session")).toBe(
        JSON.stringify({ workdir: "/work/a", sessionId: "s2" }),
      );
    });

    it("posts desktopSelectSession on a plain click of a sidebar session", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-main-s2"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopSelectSession",
        workdir: "/work/a",
        sessionId: "s2",
      });
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopOpenPane" }),
      );
    });

    it("keeps a new-session pane on its own workdir/branch when focus moves to a sibling pane", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }, { paneId: "pane-1" }],
        "pane-1",
      );
      // pane-1 is a fresh (empty) session on its own workdir; pane-0 is an
      // existing session in a different workdir.
      sendCommand("setInitialState", {
        paneId: "pane-1",
        messages: [],
        workdir: "/home/user/project-b",
        isAuthenticated: true,
      });
      sendCommand("setInitialState", {
        paneId: "pane-0",
        messages: [
          {
            id: "m1",
            role: "user",
            blocks: [{ type: "text", content: "hi" }],
            timestamp: "2026-01-01T00:00:00.000Z",
          },
        ],
        workdir: "/home/user/project-a",
        isAuthenticated: true,
      });

      // The host-level workdir follows the focused pane (handleFocusPane rewires
      // it on click); focus now moves to pane-0. pane-1 must keep its OWN dir.
      sendCommand("desktopWorkdirState", {
        workdir: "/home/user/project-a",
        recentWorkdirs: ["/home/user/project-a", "/home/user/project-b"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopPanes", {
        panes: [{ paneId: "pane-0", sessionId: "s1" }, { paneId: "pane-1" }],
        focusedPaneId: "pane-0",
      });

      const pane1 = () => within(screen.getByTestId("desktop-pane-pane-1"));
      expect(pane1().getByTestId("desktop-workdir")).toHaveTextContent(
        "project-b",
      );

      // pane-1 queries branches for its OWN workdir (per-pane isolation) and
      // renders its own branch after the reply — not pane-0's.
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListGitBranches",
          workdir: "/home/user/project-b",
          paneId: "pane-1",
        }),
      );
      sendCommand("desktopGitBranches", {
        paneId: "pane-1",
        workdir: "/home/user/project-b",
        result: { branches: ["b-branch", "main"], current: "b-branch" },
      });
      expect(pane1().getByTestId("desktop-branch-selector")).toHaveTextContent(
        "b-branch",
      );
    });

    it("keeps a pane btw panel open when focus moves to a sibling pane (conversation-scoped, not focus-scoped)", async () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      // pane-0 is bound to conversation s1 (desktop pushes setInitialState
      // with the pane's own session on activation).
      sendCommand("setInitialState", {
        paneId: "pane-0",
        messages: [],
        isAuthenticated: true,
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      });
      const pane0 = () => within(screen.getByTestId("desktop-pane-pane-0"));

      // Open the /btw panel in pane-0
      const input = pane0().getByTestId("message-input");
      input.textContent = "/btw what is the weather?";
      await fireInput(input, { inputType: "insertText" });
      fireEvent.click(pane0().getByTestId("send-btn"));
      expect(pane0().getByTestId("btw-panel")).toBeInTheDocument();

      // Focus moves to pane-1. handleFocusPane only changes focusedPaneId
      // and pushes desktopPanes/workdir/panel state — it never pushes
      // setInitialState, so pane-0's currentSession is untouched and the
      // panel stays: btw is conversation-level, not focus-level.
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        focusedPaneId: "pane-1",
      });
      expect(pane0().getByTestId("btw-panel")).toBeInTheDocument();
      // The sibling pane never shows it
      expect(
        within(screen.getByTestId("desktop-pane-pane-1")).queryByTestId(
          "btw-panel",
        ),
      ).not.toBeInTheDocument();

      // A host re-push with the SAME session id (e.g. a state refresh)
      // must also keep the panel — only a real conversation switch
      // (different session id) closes it.
      sendCommand("setInitialState", {
        paneId: "pane-0",
        messages: [],
        isAuthenticated: true,
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      });
      expect(pane0().getByTestId("btw-panel")).toBeInTheDocument();

      // Control: rebinding pane-0 to a DIFFERENT conversation hides it — the
      // panel stays with s1 (spec scenario 14: 切走隐去、切回来恢复). A real
      // switch pushes both the pane layout (authoritative binding) and the
      // session state.
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s3" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        focusedPaneId: "pane-0",
      });
      sendCommand("setInitialState", {
        paneId: "pane-0",
        messages: [],
        isAuthenticated: true,
        session: {
          id: "s3",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      });
      expect(pane0().queryByTestId("btw-panel")).not.toBeInTheDocument();

      // Rebinding back to s1 brings the still-loading panel back with it.
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        focusedPaneId: "pane-0",
      });
      sendCommand("setInitialState", {
        paneId: "pane-0",
        messages: [],
        isAuthenticated: true,
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/work/a",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      });
      expect(pane0().getByTestId("btw-panel-loading")).toBeInTheDocument();
      expect(pane0().getByTestId("btw-panel-question").textContent).toBe(
        "what is the weather?",
      );
    });

    it("a new-session pane empty during spawn resolves its workdir to recents[0], not a sibling worktree path leaked via the host workdir", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }, { paneId: "pane-1" }],
        "pane-0",
      );
      // Spawn gap: the host-level workdir is a worktree path left over from a
      // sibling worktree session (session activation rewired this.workdir),
      // while recents[0] is the repo root the user last picked. pane-1 is a
      // fresh new-session pane with no setInitialState yet → state.workdir
      // is empty, so effectiveWorkdir must come from recents, not host.workdir.
      const worktreePath = "/work/a/.wave/worktrees/gentle-pike-147";
      sendCommand("desktopWorkdirState", {
        workdir: worktreePath,
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });

      const pane1 = () => within(screen.getByTestId("desktop-pane-pane-1"));
      // effectiveWorkdir must be recents[0] (repo root basename), NOT the
      // host worktree path basename.
      expect(pane1().getByTestId("desktop-workdir")).toHaveTextContent("a");
      expect(pane1().getByTestId("desktop-workdir")).not.toHaveTextContent(
        "gentle-pike-147",
      );

      // Branch query for the new pane goes to the repo root, never the
      // worktree path.
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopListGitBranches",
          workdir: worktreePath,
          paneId: "pane-1",
        }),
      );
    });

    it("spills a side-by-side open into a fresh second row when the single row is too narrow for another pane", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      mockRowWidth(500);
      mockRowsContainerHeight(800);
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s2"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-split"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s2",
        newRow: "below",
      });
    });

    it("refuses a side-by-side open with a hint when the row is too narrow and the window too short to split", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      mockRowWidth(500);
      mockRowsContainerHeight(400);
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s2"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-split"));

      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopOpenPane" }),
      );
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopShowHint",
        text: "空间不足，无法添加更多分屏",
      });
    });

    // Drag over the row at a pinned pointer x, kept mid-row vertically: a real
    // browser gives the row a real height, and a `clientY` of 0 lands in the
    // top edge band — the two-row split drop zone, not the in-row insertion
    // these cases assert.
    function dragOverRow(
      dataTransfer: DataTransfer,
      clientX: number,
      target?: Element,
    ) {
      const el = target ?? screen.getByTestId("desktop-pane-row");
      const row = screen
        .getByTestId("desktop-pane-row")
        .getBoundingClientRect();
      fireDrag(el, "dragover", dataTransfer, {
        clientX,
        clientY: (row.top + row.bottom) / 2,
      });
    }

    it("shows the insertion indicator wherever a dragged session hovers the pane row", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s3" },
        "application/x-wave-session",
      );

      // Same midpoint rule as pane-header drags: the indicator follows the
      // cursor anywhere over the row, not just near edges.
      dragOverRow(dataTransfer, 200);
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      dragOverRow(dataTransfer, 405);
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      dragOverRow(dataTransfer, 795);
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();
    });

    it("posts desktopOpenPane with insertionIndex when a dragged session drops on a pane half", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      mockRowWidth(1200);
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s3" },
        "application/x-wave-session",
      );

      // Drag over the pane element itself — the row handler picks it up
      // via bubbling (pane-level handlers ignore the session MIME).
      dragOverRow(dataTransfer, 405, screen.getByTestId("desktop-pane-pane-1"));
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer, {
        clientX: 405,
      });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s3",
        row: 0,
        insertionIndex: 1,
      });
      expect(
        screen.queryByTestId("desktop-pane-drop-indicator"),
      ).not.toBeInTheDocument();
    });

    it("posts desktopOpenPane with the last insertionIndex when a dragged session drops on the right half of the last pane", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      mockRowWidth(1200);
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s3" },
        "application/x-wave-session",
      );

      // Right half of the last pane → boundary past the end, i.e. append.
      dragOverRow(dataTransfer, 700);
      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer, {
        clientX: 700,
      });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s3",
        row: 0,
        insertionIndex: 2,
      });
    });

    it("honors a sidebar drop into a narrow row like a pane move (no width refusal)", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      mockRowWidth(500);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s2" },
        "application/x-wave-session",
      );
      vscode.postMessage.mockClear();

      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer, {
        clientX: 100,
      });

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopOpenPane",
          workdir: "/work/a",
          sessionId: "s2",
          row: 0,
        }),
      );
    });

    it("skips the width gate when the dropped session is already visible (host focuses its pane)", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      mockRowWidth(500);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s1" },
        "application/x-wave-session",
      );
      vscode.postMessage.mockClear();

      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer, {
        clientX: 100,
      });

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopOpenPane",
          workdir: "/work/a",
          sessionId: "s1",
        }),
      );
    });

    it("posts desktopMovePane when a pane header is dragged onto another pane edge", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
          { paneId: "pane-2" },
        ],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);
      mockPaneRect("pane-2", 800, 400);

      const header = within(
        screen.getByTestId("desktop-pane-pane-2"),
      ).getByTestId("chat-header");
      const dataTransfer = makeDataTransfer();
      fireDrag(header, "dragstart", dataTransfer);
      expect(dataTransfer.getData("application/x-wave-pane")).toBe(
        JSON.stringify({ paneId: "pane-2" }),
      );

      // Left half of pane-0 → insert before it; the indicator shows.
      const target = screen.getByTestId("desktop-pane-pane-0");
      dragOverRow(dataTransfer, 100, target);
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(target, "drop", dataTransfer, { clientX: 100 });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopMovePane",
        paneId: "pane-2",
        toRow: 0,
        toIndex: 0,
      });
      expect(
        screen.queryByTestId("desktop-pane-drop-indicator"),
      ).not.toBeInTheDocument();
    });

    it("does not post desktopMovePane when a pane header drops at its own position", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
          { paneId: "pane-2" },
        ],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);
      mockPaneRect("pane-2", 800, 400);

      const header = within(
        screen.getByTestId("desktop-pane-pane-1"),
      ).getByTestId("chat-header");
      const dataTransfer = makeDataTransfer();
      fireDrag(header, "dragstart", dataTransfer);

      // Left half of pane-1 → boundary 1, which equals the pane's own index.
      const target = screen.getByTestId("desktop-pane-pane-1");
      dragOverRow(dataTransfer, 450, target);
      vscode.postMessage.mockClear();
      fireDrag(target, "drop", dataTransfer, { clientX: 450 });

      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopMovePane" }),
      );
    });

    it("keeps a sole pane out of the reorder drag (no drag source, no indicator)", () => {
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1" }],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 400);

      const pane = screen.getByTestId("desktop-pane-pane-0");
      const header = within(pane).getByTestId("chat-header");
      // Nothing to reorder or split with one pane — the header is not a drag
      // handle at all (no grab affordance).
      expect(header).not.toHaveAttribute("draggable");

      const dataTransfer = makeDataTransfer();
      fireDrag(header, "dragstart", dataTransfer);
      expect(dataTransfer.getData("application/x-wave-pane")).toBe("");

      dragOverRow(dataTransfer, 100, pane);
      expect(
        screen.queryByTestId("desktop-pane-drop-indicator"),
      ).not.toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(pane, "drop", dataTransfer, { clientX: 100 });
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopMovePane" }),
      );
    });

    it("vetoes the pane drag when the press starts on a header button, so buttons stay clickable", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      const pane = screen.getByTestId("desktop-pane-pane-1");
      const header = within(pane).getByTestId("chat-header");
      const toggle = within(pane).getByTestId("panel-toggle-btn");

      // Browsers dispatch dragstart at the draggable header even when
      // the press began on a button inside it; simulate that sequence.
      fireEvent.mouseDown(toggle);
      const dataTransfer = makeDataTransfer();
      const dragStart = fireDrag(header, "dragstart", dataTransfer);

      expect(dataTransfer.getData("application/x-wave-pane")).toBe("");
      expect(dragStart.defaultPrevented).toBe(true);

      // A press on the header body still drags normally.
      fireEvent.mouseDown(header);
      const second = makeDataTransfer();
      fireDrag(header, "dragstart", second);
      expect(second.getData("application/x-wave-pane")).toBe(
        JSON.stringify({ paneId: "pane-1" }),
      );
    });

    it("renders host-pushed pane widths as flex ratios", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1", width: 0.75 },
          { paneId: "pane-1", sessionId: "s2", width: 0.25 },
        ],
        "pane-0",
      );

      expect(screen.getByTestId("desktop-pane-pane-0").style.flex).toContain(
        "75%",
      );
      expect(screen.getByTestId("desktop-pane-pane-1").style.flex).toContain(
        "25%",
      );
    });

    it("previews widths while dragging a separator and posts desktopResizePanes on mouseup", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 600);
      mockPaneRect("pane-1", 600, 600);

      fireEvent.mouseDown(screen.getByTestId("desktop-pane-separator-0"), {
        clientX: 600,
      });
      fireEvent.mouseMove(window, { clientX: 660 });

      expect(screen.getByTestId("desktop-pane-pane-0").style.flex).toContain(
        "660px",
      );
      expect(screen.getByTestId("desktop-pane-pane-1").style.flex).toContain(
        "540px",
      );

      vscode.postMessage.mockClear();
      fireEvent.mouseUp(window);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopResizePanes",
        row: 0,
        widths: [0.55, 0.45],
      });
      // The local preview is cleared — the host pushes the authoritative widths.
      expect(screen.getByTestId("desktop-pane-pane-0").style.flex).toBe("");
    });

    it("clamps the separator drag at the minimum pane width", () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      mockPaneRect("pane-0", 0, 600);
      mockPaneRect("pane-1", 600, 600);

      fireEvent.mouseDown(screen.getByTestId("desktop-pane-separator-0"), {
        clientX: 600,
      });
      fireEvent.mouseMove(window, { clientX: 600 + 10000 });

      expect(screen.getByTestId("desktop-pane-pane-0").style.flex).toContain(
        "840px",
      );
      expect(screen.getByTestId("desktop-pane-pane-1").style.flex).toContain(
        "360px",
      );

      vscode.postMessage.mockClear();
      fireEvent.mouseUp(window);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopResizePanes",
        row: 0,
        widths: [0.7, 0.3],
      });
    });

    it("routes a pane-tagged host push only to the matching pane", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      const panes = screen.getAllByTestId("chat-container");
      sendCommand("updateMessages", {
        paneId: "pane-1",
        messages: [MockDataGenerator.createUserMessage("hello pane two")],
      });

      expect(panes[0]).not.toHaveTextContent("hello pane two");
      expect(panes[1]).toHaveTextContent("hello pane two");
    });

    it("sends in the same session when the list is empty but the session already has content", async () => {
      // `/rewind` back to the first message (or `/clear`) empties the list while
      // the session keeps running. The host flags that with `hasContent`, so the
      // send must NOT be treated as a new session (which would create a worktree
      // and add a second sidebar entry) — spec desktop-sessions.md「基于分支的
      // worktree 隔离会话」验收场景 9.
      const { vscode } = renderWithPanes(
        [{ paneId: "pane-0", sessionId: "s1", hasContent: true }],
        "pane-0",
      );
      sendCommand("desktopGitBranches", {
        workdir: "/work/a",
        result: { branches: ["main", "dev"], current: "main" },
      });
      // The new-session pickers (host/workdir/worktree) must stay hidden too:
      // this is not a new session, however empty the list is.
      expect(
        screen.queryByTestId("desktop-worktree-controls"),
      ).not.toBeInTheDocument();
      vscode.postMessage.mockClear();

      const input = screen.getByTestId("message-input");
      input.textContent = "继续这条会话";
      await fireInput(input, { inputType: "insertText" });
      fireEvent.click(screen.getByTestId("send-btn"));

      const sent = vscode.postMessage.mock.calls.map((c) => c[0]);
      expect(
        sent.find(
          (m: Record<string, unknown>) => m.command === "desktopCreateWorktree",
        ),
      ).toBeUndefined();
      expect(
        sent.find((m: Record<string, unknown>) => m.command === "sendMessage"),
      ).toMatchObject({ paneId: "pane-0", text: "继续这条会话" });
    });

    it("tags outgoing sendMessage with the paneId of the pane it was sent from", async () => {
      const { vscode } = renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );
      // Both panes start a conversation so the input is enabled.
      sendCommand("updateMessages", {
        paneId: "pane-0",
        messages: [MockDataGenerator.createUserMessage("a")],
      });
      sendCommand("updateMessages", {
        paneId: "pane-1",
        messages: [MockDataGenerator.createUserMessage("b")],
      });
      vscode.postMessage.mockClear();

      const inputs = screen.getAllByTestId("message-input");
      inputs[1].textContent = "from pane two";
      await fireInput(inputs[1], { inputType: "insertText" });
      const sendButtons = screen.getAllByTestId("send-btn");
      fireEvent.click(sendButtons[1]);

      const sent = vscode.postMessage.mock.calls
        .map((c) => c[0])
        .filter((m: Record<string, unknown>) => m.command === "sendMessage");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        paneId: "pane-1",
        text: "from pane two",
      });
    });
  });

  describe("pane rows (two-row layout)", () => {
    const session = (sessionId: string, title: string) => ({
      sessionId,
      title,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    });

    function renderWithRows(
      panes: Array<{
        paneId: string;
        sessionId?: string;
        width?: number;
        row?: 0 | 1;
      }>,
      rowHeights: number[] | undefined,
      focusedPaneId: string | null,
    ) {
      const result = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", {
        groups: [
          {
            workdir: "/work/a",
            sessions: [
              session("s1", "chat one"),
              session("s2", "chat two"),
              session("s3", "chat three"),
            ],
          },
        ],
      });
      sendCommand("desktopPanes", { panes, rowHeights, focusedPaneId });
      return result;
    }

    // The row split is computed from the measured container height, so pin it —
    // the real height depends on the page and the neighbours in this fixture.
    function mockRowsContainerHeight(height: number) {
      const el = screen.getByTestId("desktop-pane-rows");
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        width: 1200,
        height,
        top: 0,
        left: 0,
        bottom: height,
        right: 1200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }

    function mockRowRect(testid: string, top: number, height: number) {
      const el = screen.getByTestId(testid);
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        width: 1200,
        height,
        top,
        left: 0,
        bottom: top + height,
        right: 1200,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    }

    function mockPaneRect(paneId: string, left: number, width: number) {
      const el = screen.getByTestId(`desktop-pane-${paneId}`);
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        width,
        height: 600,
        top: 0,
        left,
        bottom: 600,
        right: left + width,
        x: left,
        y: 0,
        toJSON: () => ({}),
      });
    }

    // Drag over `target` at a pinned pointer position.
    function dragOverAt(
      target: Element,
      dataTransfer: DataTransfer,
      pos: { clientX?: number; clientY?: number },
    ) {
      fireDrag(target, "dragover", dataTransfer, pos);
    }

    it("renders two rows with a row separator and applies the host row heights", () => {
      renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.6, 0.4],
        "pane-0",
      );

      expect(screen.getByTestId("desktop-row-separator")).toBeInTheDocument();
      expect(screen.getByTestId("desktop-pane-row").style.flex).toContain(
        "60%",
      );
      expect(screen.getByTestId("desktop-pane-row-1").style.flex).toContain(
        "40%",
      );
      expect(
        within(screen.getByTestId("desktop-pane-row")).getByTestId(
          "desktop-pane-pane-0",
        ),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId("desktop-pane-row-1")).getByTestId(
          "desktop-pane-pane-1",
        ),
      ).toBeInTheDocument();
    });

    it("previews heights while dragging the row separator and posts desktopResizePaneRows on mouseup", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      mockRowsContainerHeight(800);

      fireEvent.mouseDown(screen.getByTestId("desktop-row-separator"), {
        clientY: 400,
      });
      fireEvent.mouseMove(window, { clientY: 500 });

      expect(screen.getByTestId("desktop-pane-row").style.flex).toContain(
        "500px",
      );
      expect(screen.getByTestId("desktop-pane-row-1").style.flex).toContain(
        "300px",
      );

      vscode.postMessage.mockClear();
      fireEvent.mouseUp(window, { clientY: 500 });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopResizePaneRows",
        heights: [500, 300],
      });
      // The local preview is cleared — the host pushes the authoritative heights.
      expect(screen.getByTestId("desktop-pane-row").style.flex).toContain(
        "50%",
      );
    });

    it("clamps the row separator drag at the minimum row height", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      mockRowsContainerHeight(800);

      fireEvent.mouseDown(screen.getByTestId("desktop-row-separator"), {
        clientY: 400,
      });
      fireEvent.mouseMove(window, { clientY: -10000 });
      vscode.postMessage.mockClear();
      fireEvent.mouseUp(window, { clientY: -10000 });

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopResizePaneRows",
        heights: [280, 520],
      });
    });

    it("shows the drop zone on the bottom edge band and posts desktopOpenPane with newRow on drop", () => {
      const { vscode } = renderWithRows(
        [{ paneId: "pane-0", sessionId: "s1" }],
        undefined,
        "pane-0",
      );
      mockRowsContainerHeight(800);
      mockRowRect("desktop-pane-row", 0, 600);
      mockPaneRect("pane-0", 0, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s2" },
        "application/x-wave-session",
      );

      dragOverAt(screen.getByTestId("desktop-pane-row"), dataTransfer, {
        clientX: 200,
        clientY: 590,
      });

      const zone = screen.getByTestId("desktop-pane-dropzone");
      expect(zone.className).toContain("desktop-pane-dropzone--below");
      expect(
        screen.queryByTestId("desktop-pane-drop-indicator"),
      ).not.toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s2",
        newRow: "below",
      });
      expect(
        screen.queryByTestId("desktop-pane-dropzone"),
      ).not.toBeInTheDocument();
    });

    it("shows the drop zone on the top edge band and posts newRow: above", () => {
      const { vscode } = renderWithRows(
        [{ paneId: "pane-0", sessionId: "s1" }],
        undefined,
        "pane-0",
      );
      mockRowsContainerHeight(800);
      mockRowRect("desktop-pane-row", 0, 600);
      mockPaneRect("pane-0", 0, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s2" },
        "application/x-wave-session",
      );

      dragOverAt(screen.getByTestId("desktop-pane-row"), dataTransfer, {
        clientX: 200,
        clientY: 10,
      });

      expect(screen.getByTestId("desktop-pane-dropzone").className).toContain(
        "desktop-pane-dropzone--above",
      );

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s2",
        newRow: "above",
      });
    });

    it("shows the drop zone when a session dragover bubbles up from inside a pane", () => {
      const { vscode } = renderWithRows(
        [{ paneId: "pane-0", sessionId: "s1" }],
        undefined,
        "pane-0",
      );
      mockRowsContainerHeight(800);
      mockRowRect("desktop-pane-row", 0, 600);
      mockPaneRect("pane-0", 0, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s2" },
        "application/x-wave-session",
      );

      // The real event targets an element inside the pane (the pane's own
      // onDragOver ignores the session MIME) and bubbles to the row.
      const header = within(
        screen.getByTestId("desktop-pane-pane-0"),
      ).getByTestId("chat-header");
      dragOverAt(header, dataTransfer, { clientX: 200, clientY: 10 });

      expect(screen.getByTestId("desktop-pane-dropzone").className).toContain(
        "desktop-pane-dropzone--above",
      );

      vscode.postMessage.mockClear();
      fireDrag(header, "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s2",
        newRow: "above",
      });
    });

    it("refuses the edge-band split with a hint when the window is too short", () => {
      const { vscode } = renderWithRows(
        [{ paneId: "pane-0", sessionId: "s1" }],
        undefined,
        "pane-0",
      );
      mockRowsContainerHeight(400);
      mockRowRect("desktop-pane-row", 0, 380);
      mockPaneRect("pane-0", 0, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s2" },
        "application/x-wave-session",
      );

      dragOverAt(screen.getByTestId("desktop-pane-row"), dataTransfer, {
        clientX: 200,
        clientY: 370,
      });

      expect(
        screen.queryByTestId("desktop-pane-dropzone"),
      ).not.toBeInTheDocument();
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopShowHint",
        text: "窗口高度不足，无法拆分为两行",
      });

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row"), "drop", dataTransfer);

      // No newRow split — the drop falls back to an in-row insertion.
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopOpenPane",
          newRow: "below",
        }),
      );
    });

    it("posts desktopMovePane with newRow when a pane header drops on the bottom edge band", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        undefined,
        "pane-0",
      );
      mockRowsContainerHeight(800);
      mockRowRect("desktop-pane-row", 0, 600);
      mockPaneRect("pane-0", 0, 400);
      mockPaneRect("pane-1", 400, 400);

      const header = within(
        screen.getByTestId("desktop-pane-pane-1"),
      ).getByTestId("chat-header");
      const dataTransfer = makeDataTransfer();
      fireDrag(header, "dragstart", dataTransfer);

      const target = screen.getByTestId("desktop-pane-pane-0");
      dragOverAt(target, dataTransfer, { clientX: 100, clientY: 590 });
      expect(screen.getByTestId("desktop-pane-dropzone").className).toContain(
        "desktop-pane-dropzone--below",
      );

      vscode.postMessage.mockClear();
      fireDrag(target, "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopMovePane",
        paneId: "pane-1",
        newRow: "below",
      });
    });

    it("posts desktopMovePane with toRow/toIndex when a pane header drops on a second-row pane", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      mockPaneRect("pane-1", 0, 400);

      const header = within(
        screen.getByTestId("desktop-pane-pane-0"),
      ).getByTestId("chat-header");
      const dataTransfer = makeDataTransfer();
      fireDrag(header, "dragstart", dataTransfer);

      // Left half of pane-1 (the only second-row pane) → insert before it.
      const target = screen.getByTestId("desktop-pane-pane-1");
      dragOverAt(target, dataTransfer, { clientX: 100, clientY: 500 });
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(target, "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopMovePane",
        paneId: "pane-0",
        toRow: 1,
        toIndex: 0,
      });
    });

    it("posts desktopOpenPane with row: 1 when a dragged session drops on the second row", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      // canAddPane measures the row element; state its width instead of reading
      // the page's (the drop side is decided against it).
      mockRowRect("desktop-pane-row-1", 300, 300);
      mockPaneRect("pane-1", 0, 400);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s3" },
        "application/x-wave-session",
      );

      // Right half of the only second-row pane → append after it.
      dragOverAt(screen.getByTestId("desktop-pane-pane-1"), dataTransfer, {
        clientX: 300,
        clientY: 500,
      });
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row-1"), "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s3",
        row: 1,
        insertionIndex: 1,
      });
    });

    it("honors a dragged session drop onto a narrow second row like a pane move", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
          { paneId: "pane-2", sessionId: "s3", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      // Second row: 2 panes in 500px → a third would be ~166px, below the
      // min width. Drops squeeze in like pane moves — no refusal.
      const narrow = {
        width: 500,
        height: 300,
        top: 300,
        left: 0,
        bottom: 600,
        right: 500,
        x: 0,
        y: 300,
        toJSON: () => ({}),
      };
      vi.spyOn(
        screen.getByTestId("desktop-pane-row-1"),
        "getBoundingClientRect",
      ).mockReturnValue(narrow as DOMRect);
      mockPaneRect("pane-2", 250, 250);
      const dataTransfer = makeDataTransfer(
        { workdir: "/work/a", sessionId: "s4" },
        "application/x-wave-session",
      );

      dragOverAt(screen.getByTestId("desktop-pane-pane-2"), dataTransfer, {
        clientX: 400,
        clientY: 500,
      });
      expect(
        screen.getByTestId("desktop-pane-drop-indicator"),
      ).toBeInTheDocument();

      vscode.postMessage.mockClear();
      fireDrag(screen.getByTestId("desktop-pane-row-1"), "drop", dataTransfer);

      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopOpenPane",
          workdir: "/work/a",
          sessionId: "s4",
          row: 1,
        }),
      );
    });

    it("spills a side-by-side open into the other row when the focused row is full", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      // Row 0: one pane in 500px → 250px each after adding, below the
      // minimum. Row 1: one pane in 1200px → fits.
      vi.spyOn(
        screen.getByTestId("desktop-pane-row"),
        "getBoundingClientRect",
      ).mockReturnValue({
        width: 500,
        height: 300,
        top: 0,
        left: 0,
        bottom: 300,
        right: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      mockRowRect("desktop-pane-row-1", 300, 300);
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s3"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-split"));

      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId: "s3",
        row: 1,
      });
    });

    it("refuses a side-by-side open with a hint when both rows are full", () => {
      const { vscode } = renderWithRows(
        [
          { paneId: "pane-0", sessionId: "s1", row: 0 },
          { paneId: "pane-1", sessionId: "s2", row: 1 },
        ],
        [0.5, 0.5],
        "pane-0",
      );
      const narrow = {
        width: 500,
        height: 300,
        top: 0,
        left: 0,
        bottom: 300,
        right: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
      vi.spyOn(
        screen.getByTestId("desktop-pane-row"),
        "getBoundingClientRect",
      ).mockReturnValue(narrow as DOMRect);
      vi.spyOn(
        screen.getByTestId("desktop-pane-row-1"),
        "getBoundingClientRect",
      ).mockReturnValue(narrow as DOMRect);
      vscode.postMessage.mockClear();

      fireEvent.click(screen.getByTestId("desktop-session-more-s3"));
      fireEvent.click(screen.getByTestId("desktop-session-menu-split"));

      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopOpenPane" }),
      );
      expect(vscode.postMessage).toHaveBeenCalledWith({
        command: "desktopShowHint",
        text: "窗口宽度不足，无法添加更多分屏",
      });
    });
  });

  describe("theme switching", () => {
    function mountShell() {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/home/user/project",
        recentWorkdirs: [],
      });
      sendCommand("setInitialState", { messages: [] });
    }

    it("applies the startup theme broadcast to <html data-theme> (FR-018)", () => {
      mountShell();
      // 窗口级数据：主题生效值由未打标签的 desktopThemeChange 下发（启动时 host 推
      // 一次 + 外观变化时再推），不随 setInitialState 快照走。
      sendCommand("setInitialState", {
        messages: [],
        sessions: [],
        configurationData: {},
        pendingConfirmations: [],
      });
      sendCommand("desktopThemeChange", { effective: "dark" });

      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    });

    it("swaps <html data-theme> live on desktopThemeChange without reloading (FR-018)", () => {
      mountShell();
      sendCommand("desktopThemeChange", { effective: "dark" });
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

      sendCommand("desktopThemeChange", { effective: "light" });

      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      // Chat is still mounted — no reload/rebuild
      expect(screen.getByTestId("chat-container")).toBeInTheDocument();
    });
  });

  describe("background-session toasts follow the focused pane", () => {
    function renderWithPanes() {
      renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: [],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1", host: "local" },
          { paneId: "pane-1", sessionId: "s2", host: "local" },
          { paneId: "pane-2", sessionId: "s3", host: "local" },
        ],
        focusedPaneId: "pane-0",
      });
    }

    function toastForS2() {
      sendCommand("showToast", {
        toast: {
          id: "toast-s2",
          message: "会话「后台任务」需要确认：命令执行待确认",
          position: "bottomRight",
          actionLabel: "查看",
          action: { type: "focusSession", host: "local", sessionId: "s2" },
        },
      });
    }

    it("removes the toast once its session's pane becomes focused (spec scenario 8)", () => {
      renderWithPanes();
      toastForS2();
      expect(
        screen.getByText("会话「后台任务」需要确认：命令执行待确认"),
      ).toBeInTheDocument();
      // 会话确认提示落右下角栈（保持改动前的 VS Code 通知形态）
      expect(
        screen.getByTestId("toast-stack--bottomRight"),
      ).toBeInTheDocument();

      // Ctrl+Tab / clicking the pane — the focused pane now shows s2.
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1", host: "local" },
          { paneId: "pane-1", sessionId: "s2", host: "local" },
          { paneId: "pane-2", sessionId: "s3", host: "local" },
        ],
        focusedPaneId: "pane-1",
      });

      expect(
        screen.queryByText("会话「后台任务」需要确认：命令执行待确认"),
      ).not.toBeInTheDocument();
    });

    it("keeps the toast while another session gains focus", () => {
      renderWithPanes();
      toastForS2();
      expect(
        screen.getByText("会话「后台任务」需要确认：命令执行待确认"),
      ).toBeInTheDocument();

      // Focus moves to an unrelated pane (s3) — the s2 toast stays.
      sendCommand("desktopPanes", {
        panes: [
          { paneId: "pane-0", sessionId: "s1", host: "local" },
          { paneId: "pane-1", sessionId: "s2", host: "local" },
          { paneId: "pane-2", sessionId: "s3", host: "local" },
        ],
        focusedPaneId: "pane-2",
      });

      expect(
        screen.getByText("会话「后台任务」需要确认：命令执行待确认"),
      ).toBeInTheDocument();
    });
  });

  describe("sidebar collapse/expand (spec 侧边栏收起/展开)", () => {
    beforeEach(() => {
      localStorage.clear();
    });

    function renderReady() {
      const result = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      return result;
    }

    function renderWithPanes(
      panes: Array<{ paneId: string; sessionId?: string; width?: number }>,
      focusedPaneId: string | null,
    ) {
      const result = renderReady();
      sendCommand("desktopSessionTree", {
        groups: [
          {
            workdir: "/work/a",
            sessions: [
              {
                sessionId: "s1",
                title: "chat one",
                lastActiveAt: Date.now(),
                hasWorktree: false,
              },
              {
                sessionId: "s2",
                title: "chat two",
                lastActiveAt: Date.now(),
                hasWorktree: false,
              },
            ],
          },
        ],
      });
      sendCommand("desktopPanes", { panes, focusedPaneId });
      return result;
    }

    it("collapses the sidebar fully and restores it via the header expand button", () => {
      renderReady();
      expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("desktop-sidebar-collapse"));

      // Fully hidden: not rendered, no reserved space, chat stays.
      expect(screen.queryByTestId("desktop-sidebar")).not.toBeInTheDocument();
      expect(screen.getByTestId("chat-container")).toBeInTheDocument();
      // Leftmost chat header shows the expand button (scenario 2).
      expect(screen.getByTestId("desktop-sidebar-expand")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("desktop-sidebar-expand"));
      expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
      expect(
        screen.queryByTestId("desktop-sidebar-expand"),
      ).not.toBeInTheDocument();
    });

    it("persists the collapsed state and restores it on a fresh mount (scenario 7)", () => {
      const first = renderReady();
      fireEvent.click(screen.getByTestId("desktop-sidebar-collapse"));
      expect(localStorage.getItem("wave.desktopSidebarCollapsed")).toBe("1");

      // Remount: a brand-new DesktopApp reads the persisted state.
      first.unmount();
      renderReady();
      expect(screen.queryByTestId("desktop-sidebar")).not.toBeInTheDocument();
      expect(screen.getByTestId("desktop-sidebar-expand")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("desktop-sidebar-expand"));
      expect(localStorage.getItem("wave.desktopSidebarCollapsed")).toBe("0");
      expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    });

    it("split view: expand button only in the leftmost pane; collapse is global (scenarios 4-5)", () => {
      renderWithPanes(
        [
          { paneId: "pane-0", sessionId: "s1" },
          { paneId: "pane-1", sessionId: "s2" },
        ],
        "pane-0",
      );

      fireEvent.click(screen.getByTestId("desktop-sidebar-collapse"));
      expect(screen.queryByTestId("desktop-sidebar")).not.toBeInTheDocument();

      const leftmostHeader = within(
        screen.getByTestId("desktop-pane-pane-0"),
      ).getByTestId("chat-header");
      const rightHeader = within(
        screen.getByTestId("desktop-pane-pane-1"),
      ).getByTestId("chat-header");

      expect(
        within(leftmostHeader).getByTestId("desktop-sidebar-expand"),
      ).toBeInTheDocument();
      expect(
        within(rightHeader).queryByTestId("desktop-sidebar-expand"),
      ).not.toBeInTheDocument();

      // Expanding from the pane restores the sidebar globally.
      fireEvent.click(
        within(leftmostHeader).getByTestId("desktop-sidebar-expand"),
      );
      expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    });
  });

  describe("sidebar group collapse memory (spec 侧栏分组折叠状态记忆)", () => {
    const GROUP_KEY = "wave.desktopSidebarGroupCollapsed";
    const storedGroups = () =>
      JSON.parse(localStorage.getItem(GROUP_KEY) ?? "{}");

    function renderReady() {
      const result = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      return result;
    }

    /** One session per group, so a group's rows are identifiable by title. */
    const tree = (
      groups: Array<{ host: string; workdir: string; title: string }>,
    ) => ({
      groups: groups.map(({ host, workdir, title }) => ({
        host,
        workdir,
        sessions: [
          {
            sessionId: `${host}-${title}`,
            title,
            lastActiveAt: Date.now(),
            hasWorktree: false,
          },
        ],
      })),
    });

    const TWO_GROUPS = [
      { host: "local", workdir: "/work/a", title: "chat a" },
      { host: "local", workdir: "/work/b", title: "chat b" },
    ];

    it("keeps a collapsed group collapsed after a fresh mount (scenario 1)", () => {
      const first = renderReady();
      sendCommand("desktopSessionTree", tree(TWO_GROUPS));
      expect(
        screen.getByRole("button", { name: "chat a" }),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "收起分组 a" }));
      expect(
        screen.queryByRole("button", { name: "chat a" }),
      ).not.toBeInTheDocument();
      // 其它分组不受影响。
      expect(
        screen.getByRole("button", { name: "chat b" }),
      ).toBeInTheDocument();
      expect(storedGroups()).toEqual({ "local:/work/a": true });

      // 重启 = 全新 DesktopApp 重新挂载，只有持久化的状态能跨过来。
      first.unmount();
      renderReady();
      sendCommand("desktopSessionTree", tree(TWO_GROUPS));
      expect(
        screen.queryByRole("button", { name: "chat a" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "展开分组 a" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "chat b" }),
      ).toBeInTheDocument();
    });

    it("remembers the last toggle, so a re-expanded group stays expanded (scenario 2)", () => {
      const first = renderReady();
      sendCommand("desktopSessionTree", tree(TWO_GROUPS));

      fireEvent.click(screen.getByRole("button", { name: "收起分组 a" }));
      fireEvent.click(screen.getByRole("button", { name: "展开分组 a" }));
      fireEvent.click(screen.getByRole("button", { name: "收起分组 b" }));
      expect(storedGroups()).toEqual({
        "local:/work/a": false,
        "local:/work/b": true,
      });

      first.unmount();
      renderReady();
      sendCommand("desktopSessionTree", tree(TWO_GROUPS));
      expect(
        screen.getByRole("button", { name: "chat a" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "chat b" }),
      ).not.toBeInTheDocument();
    });

    it("keys the memory by (host, workdir), so the same path on another host stays expanded (scenario 3)", () => {
      renderReady();
      sendCommand(
        "desktopSessionTree",
        tree([
          { host: "local", workdir: "/work/a", title: "chat local" },
          { host: "ssh-box", workdir: "/work/a", title: "chat remote" },
        ]),
      );

      // 两个分组的标签都是目录名 "a" —— 折叠排在前面的本地那份。
      fireEvent.click(screen.getAllByRole("button", { name: "收起分组 a" })[0]);

      expect(
        screen.queryByRole("button", { name: "chat local" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "chat remote" }),
      ).toBeInTheDocument();
      expect(storedGroups()).toEqual({ "local:/work/a": true });
    });

    it("keeps the memory when the group leaves the tree and comes back (scenario 4)", () => {
      const first = renderReady();
      const groups = tree([TWO_GROUPS[0]]);
      sendCommand("desktopSessionTree", groups);
      fireEvent.click(screen.getByRole("button", { name: "收起分组 a" }));

      // 该目录下的会话被删光、期间应用重启 —— 分组从会话树上消失。
      first.unmount();
      renderReady();
      sendCommand("desktopSessionTree", { groups: [] });
      expect(
        screen.queryByRole("button", { name: "展开分组 a" }),
      ).not.toBeInTheDocument();

      // 之后同一目录又有会话：沿用记忆，而不是重置为展开。
      sendCommand("desktopSessionTree", groups);
      expect(
        screen.queryByRole("button", { name: "chat a" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "展开分组 a" }),
      ).toBeInTheDocument();
    });

    it("falls back to fully expanded when the stored value is unusable", () => {
      localStorage.setItem(GROUP_KEY, "{not json");
      const view = renderDesktopApp();
      sendCommand("desktopWorkdirState", {
        workdir: "/work/a",
        recentWorkdirs: ["/work/a"],
      });
      sendCommand("setInitialState", { messages: [] });
      sendCommand("desktopSessionTree", tree(TWO_GROUPS));

      expect(
        screen.getByRole("button", { name: "chat a" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "chat b" }),
      ).toBeInTheDocument();
      view.unmount();
    });
  });
});
