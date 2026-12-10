import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, fireEvent, screen, act } from "@testing-library/react";
import React from "react";
import { DesktopApp } from "../../src/components/DesktopApp";
import {
  ChatApp,
  PANEL_MAX_FILE_TABS,
  PANEL_MAX_TABS,
  prunePanelGroupCache,
} from "../../src/components/ChatApp";
import type { WebviewTagElement } from "../../src/components/PreviewPane";
import {
  READ_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import {
  createMockVscode,
  sendCommand,
  sendHostMessage,
  renderChatApp,
  fireInput,
  setInputText,
  activePanel,
  pinVerboseTranscript,
} from "./test-utils";
import { fixtures } from "wave-webview-fixtures";
import type { DesktopPaneInfo } from "wave-webview-fixtures";
import { MockDataGenerator } from "../fixtures/mockData";

/**
 * Fixture pane width: a single pane filling the row (`flex: 0 1 100%`).
 *
 * Panel cases need the chat column wide enough for the panel's space guard
 * (`CHAT_MAIN_MIN_WIDTH` + `PANEL_MIN_WIDTH` = 562px). A half-width pane in the
 * 1280px test viewport measures ~510px, so the guard would — correctly — refuse
 * to open the panel and the case could only pass by measuring a container of
 * width 0. These cases are about what happens once a panel opens, so the
 * fixture gives the pane the whole row instead of asserting the guard away.
 */
const FULL_PANE_WIDTH = 1;

/**
 * Conversation-level panel framework (FR-039/040/041/042): the header toggle
 * mounts/hides panel slots inside the desktop chat body, desktopTogglePanel
 * routes through the same handler, and desktopPanelState reports the toggle
 * state back to the host for the app-menu checkboxes.
 */

function renderDesktop(options?: { workdir?: string }) {
  const vscode = createMockVscode();
  const view = render(<DesktopApp vscode={vscode} />);
  sendHostMessage(
    fixtures.desktopWorkdirState({
      workdir: options?.workdir,
      recentWorkdirs: options?.workdir ? [options.workdir] : [],
    }),
  );
  sendHostMessage(fixtures.authStatusResponse());
  pinVerboseTranscript();
  return { vscode, unmount: view.unmount };
}

const panelStatePosts = (vscode: ReturnType<typeof createMockVscode>) =>
  vscode.postMessage.mock.calls
    .filter(([msg]) => msg.command === "desktopPanelState")
    .map(([msg]) => msg.checked as string[]);

const lastPanelState = (vscode: ReturnType<typeof createMockVscode>) => {
  const posts = panelStatePosts(vscode);
  return posts[posts.length - 1];
};

// Multi-instance tabs can render several panes of the same kind at once (e.g.
// two preview tabs). Find the pane belonging to the ACTIVE tab — preview panes
// live in the guest layer (保活层) where the shown one carries
// data-parked="false", every other kind sits in its own .desktop-panel-stack.
const activePane = (testId: string) =>
  screen.getAllByTestId(testId).find((p) => {
    const guest = p.closest(
      "[data-testid='preview-guest']",
    ) as HTMLElement | null;
    if (guest) return guest.dataset.parked === "false";
    return (
      (p.closest(".desktop-panel-stack") as HTMLElement | null)?.style
        .display !== "none"
    );
  });

/** 一级 tab 栏上的文件 tab（含清单 tab：它同样是 kind=file，只是没有 file）。 */
const fileTabs = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-panel-tab][data-kind="file"]',
    ),
  );
const activeFileTab = () =>
  fileTabs().find((tab) => tab.getAttribute("aria-selected") === "true");

/** 点开消息里的本地路径链接（.html 会开 preview tab 并向宿主请求 URL）。 */
function clickPathLink(path: string) {
  const link = screen
    .getAllByText(path, { exact: false })
    .find((el) => el.closest("a.file-path-link")) as HTMLElement | undefined;
  expect(link).toBeDefined();
  fireEvent.click(link!);
}

/** Local .html preview requests the webview posts for the host to re-host. */
const previewRequests = (vscode: ReturnType<typeof createMockVscode>) =>
  vscode.postMessage.mock.calls
    .map(([msg]) => msg as Record<string, unknown>)
    .filter((m) => m.command === "desktopPreviewFile");

/** Reply to a desktopPreviewFile request with a URL. */
function replyPreviewUrl(requestId: string, url: string) {
  sendHostMessage({
    command: "desktopPreviewFileResult",
    requestId,
    url,
  } as never);
}

beforeEach(() => {
  // The panel-group cache is module-level — isolate tests from each other.
  prunePanelGroupCache(new Set());
});

afterEach(() => {
  delete window.waveHostType;
  // TerminalPane may inject the lazy chunk script; clean it up.
  document.head
    .querySelectorAll('script[src="./terminal.js"]')
    .forEach((s) => s.remove());
});

describe("ChatApp desktop panel framework", () => {
  it("shows the header panel toggle on desktop but not in plugin hosts", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    expect(screen.getByTestId("panel-toggle-btn")).toBeInTheDocument();
  });

  it("hides the panel toggle outside the desktop host", () => {
    renderChatApp();
    expect(screen.queryByTestId("panel-toggle-btn")).not.toBeInTheDocument();
  });

  it("expanding the panel and picking 差异 from the empty state mounts the diff pane", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));

    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(vscode.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: "desktopGetWorkspaceDiff" }),
    );
    // The header button is now an expand/collapse switch — no dropdown menu;
    // the empty state opened the tab directly.
    expect(screen.queryByTestId("panel-toggle-menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();
  });

  it("typing /diff opens the diff tab instead of sending the text to the model", async () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    const sentToModel = () =>
      vscode.postMessage.mock.calls.filter(
        ([msg]) => msg.command === "sendMessage",
      );

    const input = screen.getByTestId("message-input");
    await setInputText(input, "/diff");
    await act(async () => {
      fireEvent.click(screen.getByTestId("send-btn"));
    });

    // 斜杠命令是本地入口：打开右侧面板的差异 tab（desktop/desktop-diff-panel.md），
    // 文本不进对话、也不发给模型。
    expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(sentToModel()).toHaveLength(0);

    // 面板已在：再敲一次复用同一个 tab（单实例），不开第二个。
    fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
    await setInputText(input, "/diff");
    await act(async () => {
      fireEvent.click(screen.getByTestId("send-btn"));
    });
    expect(screen.getAllByTestId("diff-pane")).toHaveLength(1);
    expect(sentToModel()).toHaveLength(0);
  });

  it("multiple panels open as tabs in one shared slot; clicking a tab switches the active panel", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-terminal"));
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    fireEvent.click(screen.getByTestId("panel-toggle-item-preview"));
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    fireEvent.click(screen.getByTestId("panel-toggle-item-diff"));

    // One shared slot hosts all three panels as tabs.
    expect(document.querySelectorAll(".desktop-panel-slot")).toHaveLength(1);
    expect(screen.getByTestId("panel-tab-terminal-1")).toBeInTheDocument();
    expect(screen.getByTestId("panel-tab-preview-1")).toBeInTheDocument();
    expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();
    // The last opened panel is active; the others stay mounted but hidden.
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(screen.getByTestId("diff-pane").parentElement).not.toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("terminal-pane").parentElement).toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("preview-pane-empty").parentElement).toHaveStyle({
      display: "none",
    });

    // Clicking the preview tab switches the active panel.
    fireEvent.click(screen.getByTestId("panel-tab-preview-1"));
    expect(
      screen.getByTestId("preview-pane-empty").parentElement,
    ).not.toHaveStyle({ display: "none" });
    expect(screen.getByTestId("diff-pane").parentElement).toHaveStyle({
      display: "none",
    });
  });

  it('the "＋" menu lists only panels that are not open yet (preview always stays)', () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    // Open the single-instance tasks panel from the empty-state guide.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-tasks"));
    expect(screen.getByTestId("panel-tab-tasks-1")).toBeInTheDocument();

    // The tab strip already shows the open panels, so the "＋" menu must not
    // offer them again: activating one would be a no-op (it is already the
    // active tab) — the reported「点了没反应」. Filtering is per kind: the other
    // single-instance kinds stay listed, and preview ALWAYS stays because every
    // click there adds a fresh tab.
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    expect(
      screen.queryByTestId("panel-toggle-item-tasks"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("panel-toggle-item-diff")).toBeInTheDocument();
    expect(screen.getByTestId("panel-toggle-item-preview")).toBeInTheDocument();
  });

  it("a preview tab shows the guest page title once the page reports one", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.updateMessages([
        MockDataGenerator.createAssistantMessage(
          "原型在 [这里](http://localhost:5173/app)",
        ),
      ]),
    );
    fireEvent.click(screen.getByText("这里"));
    // Until the page reports a title, the tab falls back to host+path.
    expect(screen.getByTestId("panel-tab-preview-1")).toHaveTextContent(
      "localhost:5173/app",
    );
    const wv = document.querySelector("webview") as unknown as Element;
    fireEvent(
      wv,
      Object.assign(new Event("page-title-updated"), { title: "登录页" }),
    );
    // The tab label follows the page title, like a regular browser tab.
    expect(screen.getByTestId("panel-tab-preview-1")).toHaveTextContent(
      "登录页",
    );
  });

  it("the empty preview pane (no URL) resizes via the slot's left-edge handle", () => {
    window.waveHostType = "desktop";
    // The expectations below are arithmetic on the slot's own width
    // (round(1024×0.4)), so pin the measurement to 1024 — the real row width
    // follows the page and would make the numbers unreadable.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1024, right: 1024, left: 0 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-preview"));

      const empty = screen.getByTestId("preview-pane-empty");
      // Never-dragged slot: the conversation keeps 40% of the row
      // (round(1024×0.4)=410 ≥ the 360 floor) → panel 614 (spec
      // desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与欢迎页共存」场景 7-9).
      expect(empty.style.width).toBe("614px");

      // The drag handle lives on the shared slot (not inside each pane), so the
      // divider works with a tab open or in the empty state alike.
      const handle = screen.getByTestId("panel-slot-drag-handle");

      // Single-row layout: width = rect.right - clientX.
      fireEvent.mouseDown(handle);
      fireEvent.mouseMove(window, { clientX: 624 }); // 1024 - 624 = 400
      expect(empty.style.width).toBe("400px");
      fireEvent.mouseUp(window);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("the empty state (expanded, no tabs) resizes via the slot's divider handle (spec 场景 9)", () => {
    window.waveHostType = "desktop";
    // Same as above: the expected widths are arithmetic on the measured slot
    // width, so pin it instead of inheriting the page's real width.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1400, right: 1400 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      // Expand with NO tab open → the empty state fills the slot.
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      expect(screen.getByTestId("panel-empty-state")).toBeInTheDocument();
      const slot = screen.getByTestId("desktop-panel-slot");
      // The never-dragged slot splits 40/60: conversation round(1400×0.4)=560
      // → panel 840; the divider handle must exist here just like it does with
      // a pane open.
      expect(slot).toHaveStyle({ width: "840px" });
      const handle = screen.getByTestId("panel-slot-drag-handle");

      // Drag the empty-state divider: width follows (1400 - 1000 = 400).
      fireEvent.mouseDown(handle);
      fireEvent.mouseMove(window, { clientX: 1000 });
      expect(slot).toHaveStyle({ width: "400px" });
      fireEvent.mouseUp(window);

      // The drag turned the slot manual: opening a pane keeps 400px and the
      // empty state is gone.
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      expect(screen.getByTestId("diff-pane").style.width).toBe("400px");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("a panel opens auto-split 40/60 with the conversation floored at its minimum", () => {
    window.waveHostType = "desktop";
    // 800px: the 40% conversation share (320) sits below the 360px floor, so
    // the conversation stays at 360 and the never-dragged slot gets the
    // remainder = 440 (spec desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与
    // 欢迎页共存」场景 7-9, not the 420px default).
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 800, right: 800 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      expect(screen.getByTestId("diff-pane").style.width).toBe("440px");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("the shared panel width persists after close/reopen (spec 场景 3)", () => {
    window.waveHostType = "desktop";
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1400, right: 1400 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      const pane = screen.getByTestId("diff-pane");
      // Never-dragged slot auto-splits 40/60: 1400×0.6 = 840.
      expect(pane.style.width).toBe("840px");

      // A drag moves the panel off the auto-filled width and locks it (the
      // slot turns manual — subsequent opens no longer re-auto-fill).
      const handle = screen.getByTestId("panel-slot-drag-handle");
      fireEvent.mouseDown(handle);
      fireEvent.mouseMove(window, { clientX: 1000 }); // 1400 - 1000 = 400
      expect(pane.style.width).toBe("400px");
      fireEvent.mouseUp(window);

      // Close the only tab — the slot collapses with it (spec 场景 10). Expand
      // again and open 差异: the shared width is kept — no reset to default.
      fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
      expect(
        screen.queryByTestId("desktop-panel-slot"),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      expect(screen.getByTestId("diff-pane").style.width).toBe("400px");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("a manually dragged width is kept — opening more tabs never re-auto-fills it", () => {
    window.waveHostType = "desktop";
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1400, right: 1400 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      const pane = screen.getByTestId("diff-pane");
      // Auto-split first (1400×0.6 = 840); a drag then locks the width.
      expect(pane.style.width).toBe("840px");
      const handle = screen.getByTestId("panel-slot-drag-handle");
      fireEvent.mouseDown(handle);
      fireEvent.mouseMove(window, { clientX: 1000 }); // 1400 - 1000 = 400
      expect(pane.style.width).toBe("400px");
      fireEvent.mouseUp(window);

      // A NEW tab (preview) goes through the open path's auto-split — the
      // manual slot must keep its dragged 400px instead of widening to 840
      // again.
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-preview"));
      expect(screen.getByTestId("panel-tab-preview-1")).toBeInTheDocument();
      expect(screen.getByTestId("preview-pane-empty").style.width).toBe(
        "400px",
      );

      // Collapse and expand (the expand transition auto-fills never-dragged
      // slots only) — the manual width survives untouched.
      fireEvent.click(screen.getByTestId("panel-toggle-btn")); // collapse
      fireEvent.click(screen.getByTestId("panel-toggle-btn")); // expand
      expect(screen.getByTestId("preview-pane-empty").style.width).toBe(
        "400px",
      );
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("closing the last tab collapses the panel (no empty state left behind)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();

    // Closing the only open tab takes the slot down with it (spec 场景 10):
    // no expanded-but-empty slot left over, and the tab instance is destroyed.
    fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("panel-empty-state")).not.toBeInTheDocument();
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();

    // The empty state stays reachable by explicitly expanding the panel, and
    // opening from it mounts a fresh tab.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    expect(screen.getByTestId("panel-empty-state")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
    expect(screen.getByTestId("desktop-panel-slot")).toBeInTheDocument();
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
  });

  it("closing one of several tabs keeps the panel expanded", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-preview"));
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    fireEvent.click(screen.getByTestId("panel-toggle-item-diff"));

    // Two tabs: closing one leaves the slot expanded on the survivor.
    fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
    expect(screen.getByTestId("desktop-panel-slot")).not.toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("panel-tab-preview-1")).toBeInTheDocument();
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
  });

  it("reports toggle state to the host via desktopPanelState", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    // Initial report on mount.
    expect(lastPanelState(vscode)).toEqual([]);

    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
    expect(lastPanelState(vscode)).toEqual(["diff"]);

    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    fireEvent.click(screen.getByTestId("panel-toggle-item-terminal"));
    expect(lastPanelState(vscode)).toEqual(["diff", "terminal"]);

    // Closing the diff tab unchecks its kind (the header has no checkbox
    // menu anymore — closing happens on the tab).
    fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
    expect(lastPanelState(vscode)).toEqual(["terminal"]);
  });

  it("desktopTogglePanel from the host takes the same path as the menu", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(fixtures.desktopTogglePanel("diff"));
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual(["diff"]);

    // Toggling off closes the only tab — the slot goes with it (spec 场景 10)
    // instead of falling back to the empty-state guide.
    sendHostMessage(fixtures.desktopTogglePanel("diff"));
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("panel-empty-state")).not.toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual([]);
  });

  it("disables diff/terminal without a workdir; preview stays available", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop();
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));

    expect(screen.getByTestId("panel-empty-item-diff")).toBeDisabled();
    expect(screen.getByTestId("panel-empty-item-terminal")).toBeDisabled();
    expect(screen.getByTestId("panel-empty-item-preview")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "desktopGetWorkspaceDiff" }),
    );

    // Host-originated toggles hit the same guard.
    sendHostMessage(fixtures.desktopTogglePanel("terminal"));
    expect(screen.queryByTestId("terminal-pane")).not.toBeInTheDocument();
  });

  it("refuses to open a panel when it would squeeze the conversation below its minimum", () => {
    window.waveHostType = "desktop";
    // 500px fits the 420px default panel width only without the 360px
    // conversation minimum beside it — there is no second row to overflow
    // into, so the panel is rejected with a hint.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 500, right: 500 } as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopShowHint",
          text: "空间不足，无法开启面板",
        }),
      );
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("refuses to open a panel narrower than its own minimum width", () => {
    window.waveHostType = "desktop";
    // 300px is below the 420px default panel width even on the full pane
    // → the panel cannot open at all.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 300, right: 300 } as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
      expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopShowHint",
          text: "空间不足，无法开启面板",
        }),
      );
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("caps the non-file tier at 9 tabs and refuses the 10th with a hint (spec 场景 16)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    const tabCount = () => document.querySelectorAll("[data-panel-tab]").length;
    // 「＋」菜单 → preview（多实例，每点一次新增一个 tab）。菜单可能因上一步
    // 还开着，先按 aria-expanded 决定要不要点开。
    const addPreviewTab = () => {
      const add = screen.getByTestId("panel-tabs-add");
      if (add.getAttribute("aria-expanded") !== "true") fireEvent.click(add);
      fireEvent.click(screen.getByTestId("panel-toggle-item-preview"));
      fireEvent.mouseDown(document.body); // dismiss any menu
    };

    // 空态入口开第一个，之后全走「＋」。
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-preview"));
    while (tabCount() < PANEL_MAX_TABS) addPreviewTab();
    expect(tabCount()).toBe(PANEL_MAX_TABS);

    // 满额后再开：拒绝新建（不踢掉旧的），并复用空间守卫的提示通道给一句提示。
    addPreviewTab();
    expect(tabCount()).toBe(PANEL_MAX_TABS);
    expect(vscode.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "desktopShowHint",
        text: expect.stringContaining(`已达上限（${PANEL_MAX_TABS} 个）`),
      }),
    );
  });

  it("caps the file tier at 8 tabs and evicts the oldest one silently (spec 场景 15)", () => {
    window.waveHostType = "desktop";
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1000, right: 1000 } as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      const readMessage = (path: string) =>
        MockDataGenerator.createAssistantMessageWithTool(
          "Reading a file.",
          READ_TOOL_NAME,
          JSON.stringify({ file_path: path }),
          "done",
        );
      const paths = Array.from(
        { length: PANEL_MAX_FILE_TABS + 1 },
        (_, i) => `/work/a/src/file${i}.ts`,
      );
      sendCommand("updateMessages", {
        messages: paths.map((path) => readMessage(path)),
      });
      expect(document.querySelectorAll(".write-tool-path")).toHaveLength(
        paths.length,
      );
      for (let i = 0; i < paths.length; i++) {
        fireEvent.click(
          document.querySelectorAll(".write-tool-path")[i] as HTMLElement,
        );
      }

      // 文件这一档上限 8：第 9 个打开时最早的 file0 被淘汰，其余按打开时序留原位。
      expect(fileTabs()).toHaveLength(PANEL_MAX_FILE_TABS);
      expect(fileTabs().map((tab) => tab.getAttribute("title"))).toEqual(
        Array.from(
          { length: PANEL_MAX_FILE_TABS },
          (_, i) => `src/file${i + 1}.ts`,
        ),
      );
      expect(activeFileTab()).toHaveAttribute("title", "src/file8.ts");
      // 淘汰是静默的：不像非文件档那样给「请先关闭一个」的提示。
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopShowHint" }),
      );
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("never evicts the active file tab when the tier is full (spec 场景 15)", () => {
    window.waveHostType = "desktop";
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1000, right: 1000 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      const readMessage = (path: string) =>
        MockDataGenerator.createAssistantMessageWithTool(
          "Reading a file.",
          READ_TOOL_NAME,
          JSON.stringify({ file_path: path }),
          "done",
        );
      const paths = Array.from(
        { length: PANEL_MAX_FILE_TABS + 1 },
        (_, i) => `/work/a/src/keep${i}.ts`,
      );
      sendCommand("updateMessages", {
        messages: paths.map((path) => readMessage(path)),
      });
      for (let i = 0; i < PANEL_MAX_FILE_TABS; i++) {
        fireEvent.click(
          document.querySelectorAll(".write-tool-path")[i] as HTMLElement,
        );
      }
      // 点回第一个文件（激活已有的 tab，不新增），它就成了最老的**激活** tab。
      fireEvent.click(
        document.querySelectorAll(".write-tool-path")[0] as HTMLElement,
      );
      // 再打开第 9 个：最老但受保护的不淘汰，淘汰次老的 keep1。
      fireEvent.click(
        document.querySelectorAll(".write-tool-path")[
          PANEL_MAX_FILE_TABS
        ] as HTMLElement,
      );

      expect(fileTabs()).toHaveLength(PANEL_MAX_FILE_TABS);
      expect(fileTabs().map((tab) => tab.getAttribute("title"))).toEqual([
        "src/keep0.ts",
        ...Array.from(
          { length: PANEL_MAX_FILE_TABS - 2 },
          (_, i) => `src/keep${i + 2}.ts`,
        ),
        "src/keep8.ts",
      ]);
      expect(activeFileTab()).toHaveAttribute("title", "src/keep8.ts");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("two panels fit as tabs in one slot with a shared width (no eviction)", () => {
    window.waveHostType = "desktop";
    // 800px fits one 420px panel beside the 360px conversation minimum; the
    // tabbed layout opens both as tabs in the SAME slot — nothing is evicted.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 800, right: 800 } as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-file"));
      expect(activePanel().getByTestId("file-pane")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-terminal"));
      expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
      // Both tabs open; terminal is active, file stays mounted but hidden.
      expect(screen.getByTestId("panel-tab-file-1")).toBeInTheDocument();
      expect(screen.getByTestId("panel-tab-terminal-1")).toBeInTheDocument();
      // 同一 testid 每格正文各一份：找那格属于「藏起来的 stack」的。
      const hiddenFilePane = screen
        .getAllByTestId("file-pane")
        .find(
          (pane) =>
            (pane.closest(".desktop-panel-stack") as HTMLElement | null)?.style
              .display === "none",
        );
      expect(hiddenFilePane).toBeDefined();
      expect(screen.getByTestId("terminal-pane").parentElement).not.toHaveStyle(
        { display: "none" },
      );
      // No eviction hint — both coexist.
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopShowHint",
          text: expect.stringContaining("已自动关闭"),
        }),
      );
      expect(lastPanelState(vscode)).toEqual(["file", "terminal"]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("opening more panels keeps earlier ones as tabs; closing the active tab falls back left", () => {
    window.waveHostType = "desktop";
    // Wide window: all four panels coexist as tabs in the single slot.
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1620, right: 1620 } as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-file"));
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-terminal"));
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-preview"));
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-diff"));

      for (const kind of ["file", "terminal", "preview", "diff"]) {
        expect(screen.getByTestId(`panel-tab-${kind}-1`)).toBeInTheDocument();
      }
      expect(screen.getByTestId("diff-pane").parentElement).not.toHaveStyle({
        display: "none",
      });
      // No eviction hints at any point.
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopShowHint",
          text: expect.stringContaining("已自动关闭"),
        }),
      );

      // Closing the ACTIVE diff tab falls back to its left neighbor
      // (preview — the previous tab in open order).
      fireEvent.click(screen.getByTestId("panel-tab-close-diff-1"));
      expect(
        screen.getByTestId("preview-pane-empty").parentElement,
      ).not.toHaveStyle({ display: "none" });
      // The closed tab is destroyed (browser-tab semantics): its pane
      // unmounts, the other tabs stay open.
      expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
      expect(lastPanelState(vscode)).toEqual(["file", "terminal", "preview"]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("refuses to open when the window is too narrow and keeps the existing tab", () => {
    window.waveHostType = "desktop";
    let width = 700;
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({ width, right: width }) as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-file"));
      expect(activePanel().getByTestId("file-pane")).toBeInTheDocument();
      // 700px: the 40% conversation share (280) sits below the 360 floor →
      // conversation 360, panel 340 (≥ the 202px minimum) → opens.
      expect(activePanel().getByTestId("file-pane").style.width).toBe("340px");

      // 561px: 561 - 202 = 359 < the 360px conversation minimum → the new
      // panel is refused and the existing tab is untouched. 562 would be the
      // first width that fits (202 + 360).
      width = 561;
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-terminal"));
      expect(screen.queryByTestId("terminal-pane")).not.toBeInTheDocument();
      expect(activePanel().getByTestId("file-pane")).toBeInTheDocument();
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopShowHint",
          text: "空间不足，无法开启面板",
        }),
      );
      expect(lastPanelState(vscode)).toEqual(["file"]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("clicking a file path switches the existing file tab to it (single-instance)", () => {
    window.waveHostType = "desktop";
    // 1200px: both panels fit as tabs in the shared slot.
    let width = 1200;
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({ width, right: width }) as DOMRect);
    try {
      const { vscode } = renderDesktop({ workdir: "/work/a" });
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-file"));
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-terminal"));

      sendCommand("updateMessages", {
        messages: [
          MockDataGenerator.createAssistantMessageWithTool(
            "Reading a file.",
            READ_TOOL_NAME,
            JSON.stringify({ file_path: "/work/a/src/target.ts" }),
            "done",
          ),
        ],
      });
      const path = document.querySelector(".write-tool-path") as HTMLElement;
      expect(path).toBeInTheDocument();

      // 文件是一级 tab：点路径新增一个文件 tab 并激活它，清单 tab 原样留着
      // （spec desktop-file-panel.md「文件以一级 Tab 排列」场景 1/14）。
      width = 1100;
      fireEvent.click(path);
      expect(activePane("file-pane")).toBeDefined();
      expect(fileTabs()).toHaveLength(2);
      expect(activeFileTab()).toHaveAttribute("title", "src/target.ts");
      expect(screen.getByTestId("terminal-pane").parentElement).toHaveStyle({
        display: "none",
      });
      expect(screen.getByTestId("panel-tab-terminal-1")).toBeInTheDocument();
      expect(vscode.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ command: "desktopShowHint" }),
      );
      expect(lastPanelState(vscode)).toEqual(["file", "terminal"]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("clicking different file paths opens a second file tab (spec 场景 1)", () => {
    window.waveHostType = "desktop";
    // 1000px fits the 420px file panel beside the 360px conversation
    // minimum. 每个文件一个一级 tab：第二个路径新增一格，前一格的内容留着。
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1000, right: 1000 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      const readMessage = (path: string) =>
        MockDataGenerator.createAssistantMessageWithTool(
          "Reading a file.",
          READ_TOOL_NAME,
          JSON.stringify({ file_path: path }),
          "done",
        );

      sendCommand("updateMessages", {
        messages: [readMessage("/work/a/src/first.ts")],
      });
      const firstPath = document.querySelector(
        ".write-tool-path",
      ) as HTMLElement;
      expect(firstPath).toBeInTheDocument();
      fireEvent.click(firstPath);

      const pane = activePane("file-pane");
      expect(pane).toBeDefined();
      expect(pane?.closest(".desktop-panel-slot")).toHaveClass(
        "desktop-panel-slot",
      );

      // A different file link opens its own tab; the first one keeps its
      // content (the tab order is open order).
      sendCommand("updateMessages", {
        messages: [readMessage("/work/a/src/second.ts")],
      });
      fireEvent.click(
        document.querySelector(".write-tool-path") as HTMLElement,
      );

      expect(fileTabs()).toHaveLength(2);
      expect(fileTabs().map((tab) => tab.getAttribute("title"))).toEqual([
        "src/first.ts",
        "src/second.ts",
      ]);
      expect(activeFileTab()).toHaveAttribute("title", "src/second.ts");
      expect(
        activePane("file-pane")?.closest(".desktop-panel-slot"),
      ).toHaveClass("desktop-panel-slot");
      // The active tab is a loading stub pointing at the second path.
      expect(activePane("file-pane")).toHaveTextContent("second.ts");
      expect(
        screen.queryByTestId("desktop-panel-row-separator"),
      ).not.toBeInTheDocument();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("does not show the panel toggle when waveHostType is not desktop", () => {
    const vscode = createMockVscode();
    render(<ChatApp vscode={vscode} />);
    sendHostMessage(fixtures.authStatusResponse());
    expect(screen.queryByTestId("panel-toggle-btn")).not.toBeInTheDocument();
    expect(document.querySelector(".desktop-panel-slot")).toBeNull();
  });

  it("collapsing keeps the tabs, width and active tab; expanding restores them", () => {
    window.waveHostType = "desktop";
    const rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 1400, right: 1400 } as DOMRect);
    try {
      renderDesktop({ workdir: "/work/a" });
      // Open two tabs; diff is active.
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-preview"));
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId("panel-toggle-item-diff"));

      // Drag the shared width off the default.
      const handle = screen.getByTestId("panel-slot-drag-handle");
      fireEvent.mouseDown(handle);
      fireEvent.mouseMove(window, { clientX: 1000 }); // 1400-1000 = 400
      fireEvent.mouseUp(window);
      expect(screen.getByTestId("diff-pane").style.width).toBe("400px");

      // Collapse: the slot hides (display:none) but stays mounted — the open
      // tabs and the active tab keep their state.
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.getByTestId("desktop-panel-slot")).toHaveStyle({
        display: "none",
      });
      expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();
      expect(screen.getByTestId("panel-tab-preview-1")).toBeInTheDocument();

      // Expand again: the dragged width and the previously viewed tab return.
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByTestId("desktop-panel-slot")).not.toHaveStyle({
        display: "none",
      });
      expect(screen.getByTestId("diff-pane").style.width).toBe("400px");
      expect(screen.getByTestId("diff-pane").parentElement).not.toHaveStyle({
        display: "none",
      });
      expect(
        screen.getByTestId("preview-pane-empty").parentElement,
      ).toHaveStyle({ display: "none" });
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("opening a tab through a message link auto-expands a collapsed panel", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-diff"));
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();

    // Collapse while the diff tab stays open.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    expect(screen.getByTestId("desktop-panel-slot")).toHaveStyle({
      display: "none",
    });

    // A link click raises a NEW preview tab and brings the panel back — the
    // newly raised tab wins over the previously viewed one.
    sendHostMessage(
      fixtures.updateMessages([
        MockDataGenerator.createAssistantMessage(
          "原型在 [这里](http://localhost:5173/app)",
        ),
      ]),
    );
    fireEvent.click(screen.getByText("这里"));
    expect(screen.getByTestId("desktop-panel-slot")).not.toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("panel-tab-preview-1")).toBeInTheDocument();
    expect(screen.getByTestId("preview-pane").parentElement).not.toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("diff-pane").parentElement).toHaveStyle({
      display: "none",
    });
  });

  it("expanding with no tabs shows the empty-state guide listing the five capabilities", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    // Initial state: no tabs, panel collapsed — nothing on the right.
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();

    // Expand: the empty-state guide appears with all five capabilities.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    expect(screen.getByTestId("panel-empty-state")).toBeInTheDocument();
    for (const kind of ["preview", "plan", "diff", "terminal", "file"]) {
      expect(
        screen.getByTestId(`panel-empty-item-${kind}`),
      ).toBeInTheDocument();
    }

    // Picking one opens the matching tab and leaves the empty state.
    fireEvent.click(screen.getByTestId("panel-empty-item-plan"));
    expect(screen.queryByTestId("panel-empty-state")).not.toBeInTheDocument();
    expect(screen.getByTestId("plan-pane")).toBeInTheDocument();
    expect(screen.getByTestId("panel-tab-plan-1")).toBeInTheDocument();
  });
});

/**
 * Panel groups follow the session, not the pane: switching the session bound
 * to a pane swaps the whole panel group (checked set, layout, preview URL),
 * and switching back restores it. A pane's new-session state has its own
 * bucket that migrates to the session id once the first message binds one.
 */
describe("session-level panel groups", () => {
  const session = (sessionId: string) => ({
    sessionId,
    title: sessionId,
    lastActiveAt: Date.now(),
    hasWorktree: false,
  });
  const pushPanes = (
    sessionId?: string,
    extra: Partial<DesktopPaneInfo> = {},
  ) => {
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId,
            row: 0,
            host: "local",
            width: FULL_PANE_WIDTH,
            ...extra,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    // The pane-scoped ChatApp mounts on desktopPanes; initialize it so the
    // input area renders (pane-scoped instances only accept paneId-tagged
    // messages).
    sendCommand("setInitialState", {
      messages: [MockDataGenerator.createUserMessage("出个方案", "seed-user")],
      paneId: "pane-1",
    });
  };
  const pushTree = (ids: string[]) =>
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: ids.map(session) },
        ],
      }),
    );
  const openPanel = (kind: string) => {
    // Expand the panel if it isn't already; with no tab open the empty-state
    // guide offers the five capabilities. When tabs exist, the "＋" menu adds
    // another instance.
    const btn = screen.getByTestId("panel-toggle-btn");
    if (btn.getAttribute("aria-expanded") === "false") {
      fireEvent.click(btn);
    }
    const emptyItem = screen.queryByTestId(`panel-empty-item-${kind}`);
    if (emptyItem) {
      fireEvent.click(emptyItem);
    } else {
      fireEvent.click(screen.getByTestId("panel-tabs-add"));
      fireEvent.click(screen.getByTestId(`panel-toggle-item-${kind}`));
    }
    fireEvent.mouseDown(document.body); // dismiss any menu
  };

  it("switching sessions swaps the panel group; switching back restores it", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("diff");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual(["diff"]);

    // s2 has no remembered group — the diff panel must not leak into it.
    pushPanes("s2");
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual([]);

    // s2 gets its own group; the two sessions coexist independently.
    openPanel("terminal");
    expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual(["terminal"]);

    pushPanes("s1");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(screen.queryByTestId("terminal-pane")).not.toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual(["diff"]);

    pushPanes("s2");
    expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
    expect(lastPanelState(vscode)).toEqual(["terminal"]);
  });

  it("a collapsed panel stays collapsed when switching away and back (per-session memory)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("diff");
    expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    // Collapse s1 with its diff tab still open — the slot hides but the tab
    // stays mounted.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByTestId("desktop-panel-slot")).toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();

    // s2 has no remembered group: nothing leaks in, and it opens its own panel.
    pushPanes("s2");
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();
    openPanel("diff");
    expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    // Back to s1: its collapsed state is remembered (spec 场景 10) — the diff
    // tab is still mounted behind the hidden slot, NOT force-expanded merely
    // because the session has open tabs.
    pushPanes("s1");
    expect(screen.getByTestId("panel-toggle-btn")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByTestId("desktop-panel-slot")).toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("panel-tab-diff-1")).toBeInTheDocument();

    // Expanding restores the kept tab as usual.
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    expect(screen.getByTestId("desktop-panel-slot")).not.toHaveStyle({
      display: "none",
    });
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
  });

  it("remembers the diff sidebar visibility and the viewing range per session", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("diff");
    const diffRequest = () =>
      vscode.postMessage.mock.calls.filter(
        ([msg]) => msg.command === "desktopGetWorkspaceDiff",
      );
    const lastDiffPayload = () => {
      const requests = diffRequest();
      return requests[requests.length - 1][0];
    };
    const diffResult = {
      kind: "ok",
      base: {
        label: "main",
        sha: "b".repeat(40),
        kind: "default-branch",
        ref: "refs/remotes/origin/main",
      },
      commits: [
        { sha: "c".repeat(40), shortSha: "c111111", subject: "add feature" },
        { sha: "d".repeat(40), shortSha: "d222222", subject: "fix bug" },
      ],
      files: [
        {
          path: "src/a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          hunks: "@@ -1 +1 @@\n-a\n+b",
          truncated: false,
          binary: false,
        },
      ],
    };
    sendCommand("desktopWorkspaceDiff", {
      paneId: "pane-1",
      result: diffResult,
    });
    expect(screen.getByTestId("diff-sidebar")).toBeInTheDocument();

    // s1: pick the second commit, then hide the sidebar.
    fireEvent.click(screen.getAllByTestId("diff-commit")[1]);
    expect(lastDiffPayload()).toMatchObject({ commit: "d".repeat(40) });
    fireEvent.click(screen.getByTestId("diff-tree-toggle"));
    expect(screen.queryByTestId("diff-sidebar")).not.toBeInTheDocument();

    // s2 has no remembered diff state: sidebar visible, "all changes" selected.
    pushPanes("s2");
    openPanel("diff");
    sendCommand("desktopWorkspaceDiff", {
      paneId: "pane-1",
      result: diffResult,
    });
    expect(screen.getByTestId("diff-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("diff-scope-all")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Back to s1: both the hidden sidebar and the commit selection return, and
    // the panel re-requests the remembered range — the session swap lands one
    // commit after the pane's own session-change refresh, which fires with the
    // OUTGOING session's range, so a corrective request is required.
    pushPanes("s1");
    sendCommand("desktopWorkspaceDiff", {
      paneId: "pane-1",
      result: diffResult,
    });
    expect(screen.queryByTestId("diff-sidebar")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("diff-tree-toggle"));
    expect(screen.getByTestId("diff-sidebar")).toBeInTheDocument();
    expect(screen.getAllByTestId("diff-commit")[1]).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(lastDiffPayload()).toMatchObject({ commit: "d".repeat(40) });
  });

  it("opens a changed file from the diff file header into a file tab", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1"]);
    pushPanes("s1");
    openPanel("diff");
    sendCommand("desktopWorkspaceDiff", {
      paneId: "pane-1",
      result: {
        kind: "ok",
        root: "/work/a",
        base: {
          label: "main",
          sha: "b".repeat(40),
          kind: "default-branch",
          ref: "refs/remotes/origin/main",
        },
        commits: [],
        files: [
          {
            path: "src/a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            hunks: "@@ -1 +1 @@\n-a\n+b",
            truncated: false,
            binary: false,
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /^打开文件/ }));

    // 文件落在同一个一级 tab 栏上，差异 tab 留在原位（spec「从差异面板打开
    // 文件」场景 1）。
    expect(lastPanelState(vscode)).toEqual(["diff", "file"]);
    // 交给宿主的是按会话工作目录解析过的绝对路径：桌面端 openFile 是按宿主进程
    // cwd stat 文件的，把相对仓库根的 diff 路径原样交过去只会 stat 空。
    // 期望值用字面量而非 path.join —— toAbsoluteFilePath 归一成 posix。
    const openFilePosts = vscode.postMessage.mock.calls
      .map(([msg]) => msg)
      .filter((msg) => msg.command === "openFile");
    expect(openFilePosts[openFilePosts.length - 1]).toMatchObject({
      command: "openFile",
      path: "/work/a/src/a.ts",
    });
  });

  it("opens the changed file by the repository root, not by the drifted cwd", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1"]);
    pushPanes("s1", { sessionCwd: "/work/a", workspaceRoot: "/work/a" });
    openPanel("diff");
    // agent 在 Bash 里 `cd` 到子目录：宿主推 updateWorkdir，会动的那个 workdir
    // 变了，仓库根没变（既有用例 :1749 记的就是这条分工）。
    act(() => {
      sendCommand("updateWorkdir", {
        workdir: "/work/a/packages/core",
        paneId: "pane-1",
      });
    });
    sendCommand("desktopWorkspaceDiff", {
      paneId: "pane-1",
      result: {
        kind: "ok",
        root: "/work/a",
        commits: [],
        files: [
          {
            path: "packages/core/src/a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            hunks: "@@ -1 +1 @@\n-a\n+b",
            truncated: false,
            binary: false,
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /^打开文件/ }));

    // 按仓库根解析：拿 cd 之后的 cwd 去拼会得到
    // /work/a/packages/core/packages/core/src/a.ts，文件面板只会回「文件不存在」。
    const openFilePosts = vscode.postMessage.mock.calls
      .map(([msg]) => msg)
      .filter((msg) => msg.command === "openFile");
    expect(openFilePosts[openFilePosts.length - 1]).toMatchObject({
      command: "openFile",
      path: "/work/a/packages/core/src/a.ts",
    });
  });

  it("the new-session bucket migrates to the session id bound by the first message", async () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes(undefined); // new-session state, no session bound
    openPanel("diff");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();

    // Send the first message — this is what makes the coming session bind
    // a continuation of the new-session state (vs a sidebar switch).
    const input = screen.getByTestId("message-input");
    act(() => {
      input.textContent = "hi";
    });
    await fireInput(input, { data: "hi", inputType: "insertText" });
    act(() => {
      fireEvent.click(screen.getByTestId("send-btn"));
    });

    // The message binds session s1: the panel setup carries over.
    pushPanes("s1");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();

    // ...and is remembered under that session from then on.
    pushPanes("s2");
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
    pushPanes("s1");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
  });

  it("the new-session bucket does not leak into an existing session", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushPanes(undefined);
    openPanel("diff");

    // Switching to an existing session swaps in its own (empty) group…
    pushPanes("s2");
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();

    // …and returning to the new-session state restores the bucket.
    pushPanes(undefined);
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
  });

  it("a deleted session forgets its panel group", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("diff");

    // While s1 lives in the sidebar tree its group survives switches.
    pushPanes("s2");
    pushPanes("s1");
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();

    // Deleting s1 (gone from the tree, no pane bound to it) prunes it.
    pushPanes("s2");
    pushTree(["s2"]);
    pushPanes("s1");
    expect(screen.queryByTestId("diff-pane")).not.toBeInTheDocument();
  });

  it("a URL typed into the preview address bar survives a session switch (restored on return)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("preview");

    // Blank preview tab — type a URL into the address bar and commit it.
    const input = screen.getByTestId("preview-address-input");
    fireEvent.change(input, { target: { value: "localhost:8899/" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // Until the guest reports `dom-ready` the initial src is retargeted in place
    // (a plain browser never emits that Electron/VS Code event on its own).
    expect(
      screen
        .getByTestId("preview-pane")
        .querySelector("webview")
        ?.getAttribute("src"),
    ).toBe("http://localhost:8899/");

    // The guest loads and reports its real address.
    const wv = screen
      .getByTestId("preview-pane")
      .querySelector("webview") as Element;
    fireEvent(
      wv,
      Object.assign(new Event("did-navigate"), {
        url: "http://localhost:8899/",
      }),
    );

    // Switch to s2 (no cached preview) and back. 保活（spec desktop-right-panel.md
    //「preview guest 跨会话保活」）：s1 的 guest 不销毁、只是停靠在常驻层里
    //（data-parked=true），切回来还是同一个 <webview> 实例——不重载，地址栏里的
    // URL 与页面自身状态原样保留。
    const guestWebview = screen
      .getByTestId("preview-pane")
      .querySelector("webview");
    pushPanes("s2");
    expect(activePane("preview-pane")).toBeUndefined();
    expect(screen.getByTestId("preview-guest")).toHaveAttribute(
      "data-parked",
      "true",
    );
    pushPanes("s1");
    expect(activePane("preview-pane")).toBeDefined();
    expect(activePane("preview-pane")?.querySelector("webview")).toBe(
      guestWebview,
    );
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://localhost:8899/");
    expect(screen.getByTestId("panel-tab-preview-1")).toHaveTextContent(
      "localhost:8899",
    );
  });

  it("keeps every preview guest window-wide — no cap, no eviction (spec 场景 3)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    const ids = ["s1", "s2", "s3", "s4", "s5"];
    pushTree(ids);
    // 每个会话各开一个带独立地址的 preview tab：guest 的 src 就是它的身份。
    const guests = new Map<string, Element>();
    ids.forEach((id, i) => {
      pushPanes(id);
      openPanel("preview");
      const input = activePane("preview-address-input") as HTMLInputElement;
      fireEvent.change(input, { target: { value: `localhost:900${i}/` } });
      fireEvent.keyDown(input, { key: "Enter" });
      // guest 加载完成后回报真实地址：它同时被记到 tab 上（记忆地址）。
      const wv = activePane("preview-pane")?.querySelector(
        "webview",
      ) as Element;
      fireEvent(
        wv,
        Object.assign(new Event("did-navigate"), {
          url: `http://localhost:900${i}/`,
        }),
      );
      guests.set(id, wv);
    });

    const guestSrcs = () =>
      screen
        .getAllByTestId("preview-guest")
        .map((g) => g.querySelector("webview")?.getAttribute("src"));
    // 无数量上限：五个会话的 guest 全部活着，最久未用的 s1 也没被销毁。
    expect(guestSrcs().sort()).toEqual([
      "http://localhost:9000/",
      "http://localhost:9001/",
      "http://localhost:9002/",
      "http://localhost:9003/",
      "http://localhost:9004/",
    ]);

    // 切回最久未用的 s1：复用它自己那个 guest（同一个 DOM 节点 = 不重载）。
    pushPanes("s1");
    expect(activePane("preview-pane")?.querySelector("webview")).toBe(
      guests.get("s1"),
    );
    expect(guestSrcs()).toHaveLength(5);
  });

  it("closing a preview tab destroys its kept-alive guest (spec 场景 4)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("preview");
    const firstGuest = screen.getByTestId("preview-guest");

    // 切走再切回：guest 一直在（保活）。
    pushPanes("s2");
    expect(screen.getByTestId("preview-guest")).toBe(firstGuest);
    pushPanes("s1");
    expect(screen.getByTestId("preview-guest")).toBe(firstGuest);

    // 关掉这个 tab：guest 随之销毁，重开是全新的一个。
    fireEvent.click(screen.getByTestId("panel-tab-close-preview-1"));
    expect(screen.queryByTestId("preview-guest")).not.toBeInTheDocument();
    openPanel("preview");
    expect(screen.getByTestId("preview-guest")).not.toBe(firstGuest);
  });

  it("a deleted session's kept-alive guest is destroyed (spec 场景 4)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("preview");
    pushPanes("s2");
    expect(screen.getByTestId("preview-guest")).toHaveAttribute(
      "data-parked",
      "true",
    );

    // s1 从会话树里消失（被删）：它的面板快照与保活 guest 一起清掉。
    pushTree(["s2"]);
    expect(screen.queryByTestId("preview-guest")).not.toBeInTheDocument();
  });

  /**
   * 重置代号（guestEpochRef）语义是「每个会话组自己的 remount 代数」：本组重试只该
   * 重挂本组的 guest。若代号退化成一组全局计数，A 组重试后切到 B 组，B 的 key 会从
   * 0 抬到 1，保活中的 B 组 <webview> 被无谓重建（白屏重载）。
   */
  it("a preview retry in one group leaves another group's kept-alive guest untouched", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);

    // s2 先开一个自己的 preview guest（地址栏输入；src 就是它的身份）。
    pushPanes("s2");
    openPanel("preview");
    const s2Input = activePane("preview-address-input") as HTMLInputElement;
    fireEvent.change(s2Input, { target: { value: "localhost:9002/" } });
    fireEvent.keyDown(s2Input, { key: "Enter" });
    const s2Guest = activePane("preview-pane")?.querySelector("webview");
    expect(s2Guest?.getAttribute("src")).toBe("http://localhost:9002/");

    // 换到 s1，用本地 .html 开一个 preview tab。
    pushPanes("s1");
    sendHostMessage(
      fixtures.updateMessages([
        MockDataGenerator.createAssistantMessage(
          "页面在 `/work/a/report.html`",
        ),
      ]),
    );
    clickPathLink("/work/a/report.html");
    act(() =>
      replyPreviewUrl(
        previewRequests(vscode)[0].requestId as string,
        "http://127.0.0.1:45000/report.html",
      ),
    );
    const s1Guest = activePane("preview-pane")?.querySelector("webview");
    expect(s1Guest?.getAttribute("src")).toBe(
      "http://127.0.0.1:45000/report.html",
    );

    // 再点同一个文件、宿主回同一个 URL = 该组的「重试」：本组必须真重挂载。
    clickPathLink("/work/a/report.html");
    act(() =>
      replyPreviewUrl(
        previewRequests(vscode)[1].requestId as string,
        "http://127.0.0.1:45000/report.html",
      ),
    );
    const s1Retried = activePane("preview-pane")?.querySelector("webview");
    expect(s1Retried).not.toBe(s1Guest);

    // 切回 s2：它这一代没变，必须还是同一个 <webview>（不被 s1 的重试牵连）。
    pushPanes("s2");
    expect(activePane("preview-pane")?.querySelector("webview")).toBe(s2Guest);
  });

  it("a parked guest cannot append picker comments to any conversation (spec 场景 5)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("preview");
    const input = activePane("preview-address-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "localhost:8899/" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const wv = activePane("preview-pane")?.querySelector(
      "webview",
    ) as unknown as Omit<WebviewTagElement, "send" | "loadURL"> & {
      send: ReturnType<typeof vi.fn>;
      loadURL: ReturnType<typeof vi.fn>;
    };
    wv.send = vi.fn();
    wv.loadURL = vi.fn().mockResolvedValue(undefined);
    fireEvent(wv, new Event("dom-ready"));
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [{ type: "ready" }],
      }),
    );

    // 切走后 guest 仍在（停靠），但它已经不属于任何可见会话——此时页面里的拾取
    // 提交不允许落进任何会话的输入框。
    pushPanes("s2");
    const parkInputCount = () =>
      vscode.postMessage.mock.calls.filter(
        ([msg]) => msg.command === "updateInputContent",
      ).length;
    const before = parkInputCount();
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [
          {
            type: "submit",
            url: "http://localhost:8899/",
            selector: "#app > div > button.primary",
            summary: "button.primary",
            text: "去支付",
            comment: "这里改成主要按钮样式",
          },
        ],
      }),
    );
    expect(parkInputCount()).toBe(before);
    expect(screen.getByTestId("preview-guest")).toHaveAttribute(
      "data-parked",
      "true",
    );
  });

  it("switching sessions exits preview fullscreen so the new conversation is never hidden", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    pushTree(["s1", "s2"]);
    pushPanes("s1");
    openPanel("preview");
    const previewPane = screen.getByTestId("preview-pane");
    const body = previewPane.closest(".desktop-chat-body") as HTMLElement;

    // Fullscreen the s1 preview: the conversation column is hidden (CSS) but
    // stays mounted so the unsent draft survives (spec desktop-preview.md 场景 7).
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(body).toHaveClass("preview-fullscreen");
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();

    // Switch to s2 (no panel group of its own). Fullscreen belongs to s1's
    // preview — it must not survive into s2, or the new conversation would be
    // hidden behind a stale fullscreen with no UI left to exit it (PM bug
    // 3465519197988352「预览全屏叉掉后对话框消失」).
    pushPanes("s2");
    expect(body).not.toHaveClass("preview-fullscreen");
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();
  });

  it("single (pane-less) layout: switching the current session exits preview fullscreen", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    // No desktopPanes push → the root ChatApp layout with its own current
    // session; switching conversations there is a new updateCurrentSession on
    // the SAME mounted instance (no group rebind to fall back on).
    const s1 = {
      id: "s1",
      sessionType: "main",
      workdir: "/work/a",
      firstMessage: "s1",
      lastActiveAt: Date.now(),
      latestTotalTokens: 0,
    };
    const s2 = { ...s1, id: "s2", firstMessage: "s2" };
    act(() => {
      sendCommand("updateCurrentSession", { session: s1 });
    });

    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-preview"));
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    const body = screen
      .getByTestId("preview-pane")
      .closest(".desktop-chat-body") as HTMLElement;
    expect(body).toHaveClass("preview-fullscreen");
    // 隐藏而非卸载（spec desktop-preview.md 场景 7）。
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();

    // Switch conversation: fullscreen must not survive into s2 — with no UI
    // left visible it could never be exited otherwise (PM bug
    // 3465519197988352「预览全屏叉掉后对话框消失」).
    act(() => {
      sendCommand("updateCurrentSession", { session: s2 });
    });
    expect(body).not.toHaveClass("preview-fullscreen");
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();
  });

  it("entering and leaving preview fullscreen keeps the unsent draft (desktop-preview.md 场景 7)", async () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-preview"));

    const input = screen.getByTestId("message-input");
    await setInputText(input, "把重试次数改成 3 次");

    // 进全屏：对话列只是隐藏，输入框实例不被卸载（卸载会连草稿一起丢）。
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(input).toBeInTheDocument();

    // 退出全屏：还是同一个输入框，草稿原样在。
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(screen.getByTestId("message-input")).toBe(input);
    expect(input.innerText).toBe("把重试次数改成 3 次");
  });

  /**
   * 差异面板的数据源是会话的**工作根**（`workspaceRoot`），不是被 bash `cd`
   * 漂移的 `currentWorkdir`（spec desktop-right-panel.md 场景 14/15）：
   * `updateWorkdir` 只挪家目录视图里的当前目录，换工作树才是真换根。
   */
  it("anchors the diff panel on the workspace root: bash cd keeps it, EnterWorktree moves it", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    pushTree(["s1"]);
    pushPanes("s1", { sessionCwd: "/work/a", workspaceRoot: "/work/a" });
    openPanel("diff");
    const diffRequests = () =>
      vscode.postMessage.mock.calls.filter(
        ([msg]) => msg.command === "desktopGetWorkspaceDiff",
      );
    expect(diffRequests()).toHaveLength(1);

    // 会话在 Bash 里 `cd` 到仓库子目录：宿主推 updateWorkdir，工作根没变 ——
    // 面板不该清空内容重取（每取一次都会闪一下 loading）。
    act(() => {
      sendCommand("updateWorkdir", {
        workdir: "/work/a/packages/core",
        paneId: "pane-1",
      });
    });
    expect(diffRequests()).toHaveLength(1);

    // EnterWorktree 是真换根：宿主重推 panes 且 workspaceRoot 变了，面板跟着
    // 重新取（允许回到 loading 占位）。
    pushPanes("s1", {
      sessionCwd: "/work/a",
      workspaceRoot: "/work/a/.wave/worktrees/wt-1",
    });
    expect(diffRequests()).toHaveLength(2);
  });
});

/**
 * Remote preview + SSH port forwarding (spec scenarios 15-18): clicking a
 * localhost link in a remote session requests an ssh -N -L forward from the
 * main process, the rewritten reply loads in the preview pane, re-clicking the
 * same link is a no-op (no duplicate tunnel), failures surface an actionable
 * error with a retry that re-establishes the forward. Tunnels are
 * session-scoped: closing the panel, switching sessions/hosts or unmounting
 * never releases them — only deleting the session (or the app quitting) does.
 */
describe("remote preview port forwarding", () => {
  const session = (sessionId: string) => ({
    sessionId,
    title: sessionId,
    lastActiveAt: Date.now(),
    hasWorktree: false,
  });
  const pushRemotePane = () =>
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "prod",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
  const openLink = (url = "http://localhost:5173/app") => {
    sendHostMessage(
      fixtures.updateMessages(
        [MockDataGenerator.createAssistantMessage(`服务在 [这里](${url})`)],
        { paneId: "pane-1" },
      ),
    );
    fireEvent.click(screen.getByText("这里"));
  };
  const forwardPosts = (vscode: ReturnType<typeof createMockVscode>) =>
    vscode.postMessage.mock.calls
      .filter(([msg]) => msg.command === "desktopForwardPort")
      .map(([msg]) => msg);
  const releasePosts = (vscode: ReturnType<typeof createMockVscode>) =>
    vscode.postMessage.mock.calls
      .filter(([msg]) => msg.command === "desktopReleasePort")
      .map(([msg]) => msg);

  it("clicking a localhost link in a remote session requests a forward on the pane host", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();

    // The pane's own host is used (not the local fallback), and the preview
    // panel opens in its connecting stub while the tunnel comes up. The
    // message carries the bound session id so the host scopes the tunnel's
    // lifetime to it (scenario 18).
    expect(forwardPosts(vscode)).toEqual([
      {
        command: "desktopForwardPort",
        host: "prod",
        url: "http://localhost:5173/app",
        requestId: "fwd-1",
        paneId: "pane-1",
        sessionId: "s1",
      },
    ]);
    expect(screen.getByTestId("preview-pane-empty")).toBeInTheDocument();
    // The empty stub hosts the blank-tab PreviewPane: address bar is ready
    // for typing a URL while the tunnel comes up.
    expect(screen.getByTestId("preview-address-input")).toBeInTheDocument();
  });

  it("the forward reply loads the rewritten address in the preview pane", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();

    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    const pane = screen.getByTestId("preview-pane");
    expect(pane.querySelector("webview")?.getAttribute("src")).toBe(
      "http://127.0.0.1:5173/app",
    );
    expect(screen.queryByTestId("preview-pane-empty")).not.toBeInTheDocument();
    // The forwarded URL is cached against the session: the tunnel is
    // session-scoped and survives remounts, so switching away and back
    // restores this same address (spec 场景 9).
    expect(vscode.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "desktopPanelState",
        checked: expect.arrayContaining(["preview"]),
      }),
    );
  });

  it("clicking the same link again does not re-establish the forward", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    fireEvent.click(screen.getByText("这里"));

    expect(forwardPosts(vscode)).toHaveLength(1);
  });

  it("an equivalent loopback spelling of the same link reuses the forward", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    // 127.0.0.1 is the same remote service as localhost — the forward must
    // not be released and re-established (tunnel churn).
    openLink("http://127.0.0.1:5173/app");

    expect(forwardPosts(vscode)).toHaveLength(1);
    expect(releasePosts(vscode)).toHaveLength(0);
    expect(
      screen
        .getByTestId("preview-pane")
        .querySelector("webview")
        ?.getAttribute("src"),
    ).toBe("http://127.0.0.1:5173/app");
  });

  it("clicking a link on a different port does not release the tunnel", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink("http://localhost:5173/app");
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    // Same conversation, different service: a NEW preview tab opens and a new
    // forward is requested, but the session's tunnels are NOT released —
    // deletion is the only teardown (scenario 18).
    openLink("http://localhost:8080/other");
    expect(releasePosts(vscode)).toHaveLength(0);
    expect(forwardPosts(vscode)).toHaveLength(2);
    expect(forwardPosts(vscode)[1]).toMatchObject({
      host: "prod",
      url: "http://localhost:8080/other",
    });

    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-2",
      url: "http://127.0.0.1:8080/other",
      originalUrl: "http://localhost:8080/other",
    });
    // The second preview tab is active and shows the second URL.
    expect(screen.getAllByTestId("preview-pane")).toHaveLength(2);
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:8080/other");
  });

  it("a same-origin link with a different path reuses the tunnel (no release)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink("http://localhost:5173/app");
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    // Same service, different path: the tunnel keys on host+port, so the
    // old forward is NOT released — the host reuses the established
    // tunnel for the new path.
    openLink("http://localhost:5173/other");
    expect(releasePosts(vscode)).toHaveLength(0);
    expect(forwardPosts(vscode)).toHaveLength(2);

    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-2",
      url: "http://127.0.0.1:5173/other",
      originalUrl: "http://localhost:5173/other",
    });
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:5173/other");
  });

  it("a failed forward shows an actionable error; retry re-acquires and loads", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();

    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      error: "转发建立超时：无法连接远端主机 prod",
    });

    const empty = screen.getByTestId("preview-pane-empty");
    expect(empty).toHaveTextContent(
      "远程预览加载失败：转发建立超时：无法连接远端主机 prod",
    );
    fireEvent.click(screen.getByTestId("preview-forward-retry"));

    // Retry is a fresh acquire (new requestId), not a silent reload.
    expect(forwardPosts(vscode)).toHaveLength(2);
    expect(forwardPosts(vscode)[1]).toMatchObject({
      host: "prod",
      requestId: "fwd-2",
    });

    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-2",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    const pane = screen.getByTestId("preview-pane");
    expect(pane.querySelector("webview")?.getAttribute("src")).toBe(
      "http://127.0.0.1:5173/app",
    );
    expect(screen.queryByTestId("preview-pane-empty")).not.toBeInTheDocument();
  });

  it("closing the preview panel keeps the tunnel alive (session-scoped)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();

    fireEvent.click(screen.getByTestId("panel-tab-close-preview-1"));

    // The tunnel is scoped to the session, not the pane (scenario 18):
    // closing the preview panel must not release the forward, and must not
    // re-request it either.
    expect(releasePosts(vscode)).toHaveLength(0);
    expect(forwardPosts(vscode)).toHaveLength(1);
  });

  it("unmounting the pane (session still in the tree) keeps the tunnel alive", () => {
    window.waveHostType = "desktop";
    const { vscode, unmount } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();

    // The pane unmounts (split closed, pane moved across rows) while s1
    // stays in the session tree: the tunnel is session-scoped and must
    // survive — no release message (scenario 18).
    unmount();

    expect(releasePosts(vscode)).toHaveLength(0);
    expect(forwardPosts(vscode)).toHaveLength(1);
  });

  it("re-checking the preview panel restores the forwarded URL", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();

    // Close the panel's last tab — the slot collapses with it (spec 场景 10) —
    // then re-open it from the empty state.
    fireEvent.click(screen.getByTestId("panel-tab-close-preview-1"));
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-preview"));

    // Browser-tab semantics: closing destroyed the tab, so re-opening starts
    // a NEW blank preview tab. The tunnel stays held the whole time — no
    // release, no re-acquire (nothing was clicked to load).
    expect(screen.getByTestId("preview-pane-empty")).toBeInTheDocument();
    expect(forwardPosts(vscode)).toHaveLength(1);
  });

  it("switching host keeps the tunnel alive and the preview URL cached", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();

    // Host switch (remote → local): the tunnel is session-scoped — no
    // release. The pane's preview keeps its URL (still cached, still loads
    // through the live tunnel), so switching back shows it unchanged.
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "local",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );

    expect(releasePosts(vscode)).toHaveLength(0);
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();
    expect(
      screen
        .getByTestId("preview-pane")
        .querySelector("webview")
        ?.getAttribute("src"),
    ).toBe("http://127.0.0.1:5173/app");
  });

  it("switching to another session and back restores the remote preview URL (spec 场景 9)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1"), session("s2")],
          },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();

    // Switch to s2 (local host): no release, and the pane shows s2's own
    // (empty) preview state.
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s2",
            row: 0,
            host: "local",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    expect(releasePosts(vscode)).toHaveLength(0);
    // s2 has no cached panel state — nothing of its own is shown, and s1's
    // preview stays alive parked in the guest layer (保活).
    expect(activePane("preview-pane")).toBeUndefined();
    expect(screen.getByTestId("preview-guest")).toHaveAttribute(
      "data-parked",
      "true",
    );

    // Switch back to s1: the forwarded URL is restored from the session
    // cache, and the tunnel was never released — no re-acquire needed.
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "prod",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:5173/app");
    expect(forwardPosts(vscode)).toHaveLength(1);
    expect(releasePosts(vscode)).toHaveLength(0);
  });

  it("a stale forward reply for a released request is dropped", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    // Fail, then retry: the current request is now fwd-2.
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      error: "连接失败",
    });
    fireEvent.click(screen.getByTestId("preview-forward-retry"));
    expect(forwardPosts(vscode)[1].requestId).toBe("fwd-2");

    // A late fwd-1 reply (for the superseded attempt) must not load a URL
    // A late fwd-1 reply (for the superseded attempt) must not load a URL
    // or resurrect the error behind the retry's back — it is dropped, and
    // the stub stays in its connecting state awaiting the fwd-2 result.
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    // Still the empty stub: the blank-tab PreviewPane is mounted (address
    // bar ready) but no URL was loaded.
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();
    expect(screen.getByTestId("preview-pane-empty")).toBeInTheDocument();
    expect(screen.getByTestId("preview-address-input")).toBeInTheDocument();
  });

  it("rebinding the pane to another session keeps both sessions' tunnels", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [session("s1"), session("s2")],
          },
        ],
      }),
    );
    pushRemotePane();
    openLink();
    expect(forwardPosts(vscode)).toHaveLength(1);

    // Rebind the pane to s2 (another remote host) and open a different
    // URL there: a SECOND tunnel is requested — s1's stays held, because
    // tunnels are owned by sessions, not by the pane (scenario 18).
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s2",
            row: 0,
            host: "prod2",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    openLink("http://localhost:8080/app");
    expect(forwardPosts(vscode)).toHaveLength(2);
    expect(forwardPosts(vscode)[1]).toMatchObject({
      host: "prod2",
      url: "http://localhost:8080/app",
      sessionId: "s2",
    });

    // s2's forward reply updates s2's preview only.
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-2",
      url: "http://127.0.0.1:8080/app",
      originalUrl: "http://localhost:8080/app",
    });
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:8080/app");

    // A late reply for s1's forward (fwd-1) lands in s1's cached session
    // state instead of being dropped — the pane rebinding must not lose
    // s1's URL for when the user switches back.
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });
    // The pane still shows s2's URL (s1's cached URL is untouched here).
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:8080/app");

    // Switch back to s1: its own forwarded URL shows again from the session
    // cache; neither tunnel was ever released.
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "prod",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    expect(
      activePane("preview-pane")?.querySelector("webview")?.getAttribute("src"),
    ).toBe("http://127.0.0.1:5173/app");
    expect(forwardPosts(vscode)).toHaveLength(2);
    expect(releasePosts(vscode)).toHaveLength(0);
  });

  it("picker comments in a remote preview land in the chat input (URL rewritten to the original remote address)", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          { host: "local", workdir: "/work/a", sessions: [session("s1")] },
        ],
      }),
    );
    pushRemotePane();
    // The host always pushes a pane snapshot on session switch, including
    // the (possibly empty) input draft — see desktopHost.ts pushPaneSessionState.
    sendCommand("setInitialState", {
      paneId: "pane-1",
      messages: [],
      inputContent: "",
      isAuthenticated: true,
    });
    openLink();
    sendCommand("desktopForwardPortResult", {
      paneId: "pane-1",
      requestId: "fwd-1",
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    });

    const wv = screen
      .getByTestId("preview-pane")
      .querySelector("webview") as unknown as Omit<
      WebviewTagElement,
      "send" | "loadURL" | "reload" | "reloadIgnoringCache" | "getURL"
    > & {
      send: ReturnType<typeof vi.fn>;
      loadURL: ReturnType<typeof vi.fn>;
      reload: ReturnType<typeof vi.fn>;
      reloadIgnoringCache: ReturnType<typeof vi.fn>;
      getURL: ReturnType<typeof vi.fn>;
    };
    wv.send = vi.fn();
    wv.loadURL = vi.fn().mockResolvedValue(undefined);
    wv.reload = vi.fn();
    wv.reloadIgnoringCache = vi.fn();
    wv.getURL = vi.fn(() => "http://127.0.0.1:5173/app");
    fireEvent(wv, new Event("dom-ready"));
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [{ type: "ready" }],
      }),
    );
    fireEvent.click(screen.getByTestId("preview-picker-toggle"));

    // The picker submits the tunnel URL (the guest's location.href); the
    // pane rewrites it back to the original remote address before appending.
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [
          {
            type: "submit",
            url: "http://127.0.0.1:5173/app",
            selector: "#app > button",
            summary: "button",
            text: "登录",
            comment: "远程评论要进输入框",
          },
        ],
      }),
    );

    const input = screen.getByTestId("message-input") as HTMLElement;
    expect(input.textContent).toContain("远程评论要进输入框");
    expect(input.textContent).toContain("http://localhost:5173/app");
    // Nothing is sent directly — the user reviews the batch and sends manually.
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "sendMessage" }),
    );
  });
});

describe("desktop plan panel", () => {
  it("refreshes an already-open plan panel when the model writes the plan file", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });

    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_1",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## v1\n- 旧步骤",
    });
    // spec 计划文件更新后刷新计划面板: the pane is already open, so the fresh
    // content replaces the old one in place.
    sendCommand("planFileUpdated", { content: "## v2\n- 新步骤" });

    const content = screen.getByTestId("plan-pane-content");
    expect(content.querySelector("h2")).toHaveTextContent("v2");
    expect(content.querySelectorAll("li")).toHaveLength(1);
    expect(screen.getAllByTestId("plan-pane")).toHaveLength(1);
    expect(lastPanelState(vscode)).toContain("plan");
  });

  it("does not open the plan panel on planFileUpdated when it was never opened", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });

    expect(screen.queryByTestId("plan-pane")).not.toBeInTheDocument();

    sendCommand("planFileUpdated", { content: "## 模型刚写的计划" });

    // Unlike planContent / ExitPlanMode, a live refresh never opens the pane.
    expect(screen.queryByTestId("plan-pane")).not.toBeInTheDocument();
  });

  it("clears an open plan panel when the plan file is written empty", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });

    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_1",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## v1\n- 旧步骤",
    });
    expect(screen.getByTestId("plan-pane-content")).toBeInTheDocument();

    sendCommand("planFileUpdated", { content: "" });

    expect(screen.queryByTestId("plan-pane-content")).not.toBeInTheDocument();
  });

  it("ExitPlanMode showConfirmation auto-opens the plan panel with the plan and keeps the dialog compact", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });

    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_1",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## 重构方案\n- 步骤一\n- 步骤二",
    });

    // The plan panel is auto-opened (visible, not display:none).
    const pane = screen.getByTestId("plan-pane");
    expect(pane).toBeInTheDocument();
    expect(pane.parentElement).not.toHaveStyle({ display: "none" });
    // The plan full text renders in the panel, not the confirmation dialog.
    const content = screen.getByTestId("plan-pane-content");
    expect(content.querySelector("h2")).toHaveTextContent("重构方案");
    expect(content.querySelectorAll("li")).toHaveLength(2);
    expect(
      document.querySelector(".plan-content-preview"),
    ).not.toBeInTheDocument();
    // The host is told the plan panel is checked (menu checkbox state).
    expect(lastPanelState(vscode)).toContain("plan");
  });

  it("re-checks an ExitPlanMode plan update into an already-open panel", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });

    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_1",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## v1\n- 旧步骤",
    });
    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_2",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## v2\n- 新步骤",
    });

    const content = screen.getByTestId("plan-pane-content");
    expect(content.querySelector("h2")).toHaveTextContent("v2");
    expect(content.querySelectorAll("li")).toHaveLength(1);
    // Single pane reused — only one plan panel instance.
    expect(screen.getAllByTestId("plan-pane")).toHaveLength(1);
    expect(lastPanelState(vscode)).toContain("plan");
  });

  it("routes a replayed ExitPlanMode plan (conversation was in the background) into the panel, not the dialog", () => {
    // A conversation sitting in the background runs ExitPlanMode: the host
    // caches the pending confirmation and replays it inside the session
    // snapshot when the pane binds back to that session.
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "local",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    sendCommand("setInitialState", {
      messages: [MockDataGenerator.createUserMessage("出个方案", "seed-user")],
      paneId: "pane-1",
    });
    sendCommand("setInitialState", {
      messages: [],
      paneId: "pane-1",
      pendingConfirmations: [
        {
          confirmationId: "conf_plan_replay",
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          confirmationType: "计划待确认",
          planContent: "## 重构方案\n- 步骤一\n- 步骤二",
        },
      ],
    });

    // The replayed plan lands in the panel ...
    const pane = screen.getByTestId("plan-pane");
    expect(pane.parentElement).not.toHaveStyle({ display: "none" });
    const content = screen.getByTestId("plan-pane-content");
    expect(content.querySelector("h2")).toHaveTextContent("重构方案");
    expect(content.querySelectorAll("li")).toHaveLength(2);
    // ... and the dialog stays compact, exactly like a live showConfirmation.
    expect(
      document.querySelector(".plan-content-preview"),
    ).not.toBeInTheDocument();
    expect(lastPanelState(vscode)).toContain("plan");
  });

  it("keeps the plan after approval until the user closes the panel", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    // 卡住在消息流尾部：空转录只有欢迎页，没有列表可挂。
    sendCommand("updateMessages", {
      messages: [MockDataGenerator.createUserMessage("出个方案", "seed-user")],
    });

    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_1",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## 重构方案\n- 步骤一",
    });
    // Approve: dialog closes, plan panel stays.
    fireEvent.click(
      document.querySelector(".confirmation-btn-apply") as HTMLElement,
    );
    expect(
      document.querySelector(".confirmation-dialog"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("plan-pane")).toBeInTheDocument();
    expect(screen.getByTestId("plan-pane-content")).toHaveTextContent(
      "重构方案",
    );

    // User closes the panel — the last tab closes and the slot collapses with
    // it (spec 场景 10), leaving no empty-state leftover.
    fireEvent.click(screen.getByTestId("panel-tab-close-plan-1"));
    expect(screen.queryByTestId("desktop-panel-slot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("plan-pane")).not.toBeInTheDocument();
  });

  it("the header toggle opens the plan panel in its empty state (no plan yet)", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });

    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    fireEvent.click(screen.getByTestId("panel-empty-item-plan"));

    const pane = screen.getByTestId("plan-pane");
    expect(pane).toBeInTheDocument();
    expect(pane).toHaveTextContent("等待计划生成…");
  });

  it("split-view pane: ExitPlanMode after AskUserQuestion/EnterPlanMode opens the plan panel with the plan", () => {
    window.waveHostType = "desktop";
    renderDesktop({ workdir: "/work/a" });
    // Split-view layout: pane-1 is bound to session s1 (DesktopShell renders a
    // paneId-scoped ChatApp; pane-tagged host messages route by paneId).
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: [
              {
                sessionId: "s1",
                title: "s1",
                lastActiveAt: Date.now(),
                hasWorktree: false,
              },
            ],
          },
        ],
      }),
    );
    sendHostMessage(
      fixtures.desktopPanes({
        panes: [
          {
            paneId: "pane-1",
            sessionId: "s1",
            row: 0,
            host: "local",
            width: FULL_PANE_WIDTH,
          },
        ],
        focusedPaneId: "pane-1",
      }),
    );
    // The pane-scoped ChatApp mounts on desktopPanes; initialize it (pane-
    // tagged snapshot) so the input area — and the confirmation dialogs that
    // render inside it — appear instead of the sweep loading animation.
    sendCommand("setInitialState", {
      messages: [MockDataGenerator.createUserMessage("出个方案", "seed-user")],
      paneId: "pane-1",
    });

    const ask = (
      toolName: string,
      confirmationId: string,
      extra: Record<string, unknown> = {},
    ) =>
      sendCommand("showConfirmation", {
        confirmationId,
        toolName,
        confirmationType: "计划待确认",
        paneId: "pane-1",
        ...extra,
      });
    // Full permission sequence like the real agent flow: AskUserQuestion →
    // approve → EnterPlanMode → approve → ExitPlanMode (carrying the plan).
    ask("AskUserQuestion", "conf_q_1", {
      toolInput: {
        questions: [
          {
            question: "plan?",
            options: [{ label: "先做 plan", description: "" }],
            multiSelect: false,
          },
        ],
      },
    });
    fireEvent.click(
      document.querySelector(
        '.option-item[data-option-index="0"] input[type="radio"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      document.querySelector(
        ".question-navigation .confirmation-btn-apply",
      ) as HTMLElement,
    );
    ask("EnterPlanMode", "conf_epm_1");
    fireEvent.click(
      document.querySelector(".confirmation-btn-apply") as HTMLElement,
    );
    ask(EXIT_PLAN_MODE_TOOL_NAME, "conf_exit_1", {
      planContent: "## 分屏方案\n- 步骤一",
    });

    const content = screen.getByTestId("plan-pane-content");
    expect(content.querySelector("h2")).toHaveTextContent("分屏方案");
    expect(content.querySelectorAll("li")).toHaveLength(1);
  });

  it("re-activating a background session reopens the plan panel even when desktopPanes + setInitialState batch in one commit", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    const session = (sessionId: string) => ({
      sessionId,
      title: sessionId,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: ["s1", "s2"].map(session),
          },
        ],
      }),
    );
    const bind = (sessionId?: string) => {
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            {
              paneId: "pane-1",
              sessionId,
              row: 0,
              host: "local",
              width: FULL_PANE_WIDTH,
            },
          ],
          focusedPaneId: "pane-1",
        }),
      );
      sendCommand("setInitialState", {
        messages: [
          MockDataGenerator.createUserMessage("出个方案", "seed-user"),
        ],
        paneId: "pane-1",
      });
    };
    // pane-1 shows s1, then the user switches it to s2 — s1 keeps streaming in
    // the background and exits plan mode there (host stores the confirmation,
    // only a toast is shown — no UI plan panel yet).
    bind("s1");
    bind("s2");
    expect(screen.queryByTestId("plan-pane")).not.toBeInTheDocument();

    // Clicking s1: the host rebinds the pane AND pushes the session snapshot
    // carrying the pending ExitPlanMode confirmation. These land back-to-back,
    // so the renderer processes both in one React batch (the panel-group swap
    // effect and the plan replay share a commit).
    const panesMsg = fixtures.desktopPanes({
      panes: [
        {
          paneId: "pane-1",
          sessionId: "s1",
          row: 0,
          host: "local",
          width: FULL_PANE_WIDTH,
        },
      ],
      focusedPaneId: "pane-1",
    }) as unknown as Record<string, unknown>;
    const initMsg = fixtures.setInitialState({
      messages: [],
      pendingConfirmations: [
        {
          confirmationId: "conf_plan_bg",
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          confirmationType: "计划待确认",
          toolInput: {},
          planContent: "## 后台方案\n- 步骤一",
        },
      ],
    }) as unknown as Record<string, unknown>;
    initMsg.paneId = "pane-1";
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: panesMsg }));
      window.dispatchEvent(new MessageEvent("message", { data: initMsg }));
    });

    // The plan panel is open with the background session's plan (it must not be
    // wiped by the session-swap re-seed of the empty s1 group cache).
    const pane = screen.getByTestId("plan-pane");
    expect(pane.parentElement).not.toHaveStyle({ display: "none" });
    expect(screen.getByTestId("plan-pane-content")).toHaveTextContent(
      "后台方案",
    );
    expect(lastPanelState(vscode)).toContain("plan");
  });

  it("a batched flip from a foreground session with its own plan tab still opens exactly one plan panel for the background session's plan", () => {
    window.waveHostType = "desktop";
    const { vscode } = renderDesktop({ workdir: "/work/a" });
    const session = (sessionId: string) => ({
      sessionId,
      title: sessionId,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    });
    sendHostMessage(
      fixtures.desktopSessionTree({
        groups: [
          {
            host: "local",
            workdir: "/work/a",
            sessions: ["s1", "s2"].map(session),
          },
        ],
      }),
    );
    const bind = (sessionId?: string) => {
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            {
              paneId: "pane-1",
              sessionId,
              row: 0,
              host: "local",
              width: FULL_PANE_WIDTH,
            },
          ],
          focusedPaneId: "pane-1",
        }),
      );
      sendCommand("setInitialState", {
        messages: [
          MockDataGenerator.createUserMessage("出个方案", "seed-user"),
        ],
        paneId: "pane-1",
      });
    };
    bind("s1");
    // Foreground s2 exits plan mode: its group gets a plan tab (cached), so at
    // the moment of the flip below the *committed* tabs hold a plan tab while
    // the incoming s1 group cache does not.
    bind("s2");
    sendCommand("showConfirmation", {
      confirmationId: "conf_plan_fg",
      toolName: EXIT_PLAN_MODE_TOOL_NAME,
      confirmationType: "计划待确认",
      planContent: "## 前台方案\n- 前台步骤",
      paneId: "pane-1",
    });
    expect(screen.getByTestId("plan-pane-content")).toHaveTextContent(
      "前台方案",
    );

    // Clicking s1 (still streaming in the background with a pending ExitPlanMode)
    // batches the pane rebind and the snapshot replay into one commit.
    const panesMsg = fixtures.desktopPanes({
      panes: [
        {
          paneId: "pane-1",
          sessionId: "s1",
          row: 0,
          host: "local",
          width: FULL_PANE_WIDTH,
        },
      ],
      focusedPaneId: "pane-1",
    }) as unknown as Record<string, unknown>;
    const initMsg = fixtures.setInitialState({
      messages: [],
      pendingConfirmations: [
        {
          confirmationId: "conf_plan_bg2",
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          confirmationType: "计划待确认",
          toolInput: {},
          planContent: "## 后台方案二\n- 新步骤",
        },
      ],
    }) as unknown as Record<string, unknown>;
    initMsg.paneId = "pane-1";
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: panesMsg }));
      window.dispatchEvent(new MessageEvent("message", { data: initMsg }));
    });

    // The outgoing s2 plan tab must not leak, and the s1 plan is not lost to the
    // stale committed list — exactly one fresh plan panel shows the new content.
    expect(screen.getAllByTestId("plan-pane")).toHaveLength(1);
    const pane = screen.getByTestId("plan-pane");
    expect(pane.parentElement).not.toHaveStyle({ display: "none" });
    expect(screen.getByTestId("plan-pane-content")).toHaveTextContent(
      "后台方案二",
    );
    expect(screen.getByTestId("plan-pane-content")).not.toHaveTextContent(
      "前台方案",
    );
    expect(lastPanelState(vscode)).toContain("plan");
  });
});

/**
 * 面板评论 × 预览全屏：全屏期间对话列只是隐藏（`.desktop-chat-main` 保持挂载，
 * 见 spec desktop-preview.md 场景 7），面板里的评论入口照旧可点（guest 与 pane
 * 工具条都在全屏里铺满）。
 *
 * 评论仍走「先退全屏、再追加」：appendText 是程序化写入，必须落在退全屏那一次
 * 提交之后再执行（同一 tick 里写会撞上尚未生效的布局），且用户口径是「评论 →
 * 退出全屏 → 在输入框里看到它」。队列是追加语义，连点几个元素不会互相覆盖。
 */
describe("desktop panel comments while the preview is fullscreen", () => {
  type MockWebview = Omit<
    WebviewTagElement,
    "send" | "loadURL" | "reload" | "reloadIgnoringCache" | "getURL"
  > & {
    send: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    reload: ReturnType<typeof vi.fn>;
    reloadIgnoringCache: ReturnType<typeof vi.fn>;
    getURL: ReturnType<typeof vi.fn>;
  };

  /** Desktop root layout with one conversation and the preview pane opened. */
  const openPreview = () => {
    window.waveHostType = "desktop";
    const vscode = createMockVscode();
    render(<DesktopApp vscode={vscode} />);
    sendCommand("desktopWorkdirState", {
      workdir: "/work/a",
      recentWorkdirs: ["/work/a"],
    });
    sendCommand("authStatusResponse", { isAuthenticated: true });
    // 宿主 pushInitialState 的顺序：认证 → 权威快照，两帧都回放，跟线上一致。
    sendCommand("setInitialState", {
      messages: [],
      isAuthenticated: true,
      inputContent: "",
    });
    sendCommand("updateMessages", {
      messages: [
        MockDataGenerator.createAssistantMessage(
          "原型在 [这里](http://localhost:5173/proto)",
        ),
      ],
    });
    fireEvent.click(screen.getByText("这里"));

    const wv = screen
      .getByTestId("preview-pane")
      .querySelector("webview") as unknown as MockWebview;
    wv.send = vi.fn();
    wv.loadURL = vi.fn().mockResolvedValue(undefined);
    wv.reload = vi.fn();
    wv.reloadIgnoringCache = vi.fn();
    wv.getURL = vi.fn(() => "http://localhost:5173/proto");
    fireEvent(wv, new Event("dom-ready"));
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [{ type: "ready" }],
      }),
    );
    return { vscode, wv };
  };

  const pickComment = (wv: MockWebview, comment: string, summary: string) =>
    fireEvent(
      wv,
      Object.assign(new Event("ipc-message"), {
        channel: "wave-picker",
        args: [
          {
            type: "submit",
            url: "http://localhost:5173/proto",
            selector: `#app > div > ${summary}`,
            summary,
            text: "",
            comment,
          },
        ],
      }),
    );

  it("appends the picker comment to the floating dialog without leaving fullscreen", () => {
    const { wv } = openPreview();
    const body = screen
      .getByTestId("preview-pane")
      .closest(".desktop-chat-body") as HTMLElement;

    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(body).toHaveClass("preview-fullscreen");
    // 前提：全屏下对话栏是浮动对话框——挂载着、且就是本 pane 那一个输入框。
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();
    const input = screen.getByTestId("message-input") as HTMLElement;

    // 全屏里 picker 仍可激活（工具条在 pane 自己身上）。
    fireEvent.click(screen.getByTestId("preview-picker-toggle"));
    expect(screen.getByTestId("preview-picker-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    pickComment(wv, "这里改成主要按钮样式", "button.primary");

    // 留在全屏（需求八：标注后用户要能直接看到对话是否已发送/在跑），
    // 评论落进浮动对话框并聚焦。
    expect(body).toHaveClass("preview-fullscreen");
    expect(screen.getByTestId("message-input")).toBe(input);
    expect(input.textContent).toContain("这里改成主要按钮样式");
    expect(document.activeElement).toBe(input);

    // 追加语义：再点一个元素，前一条评论还在。
    pickComment(wv, "订单号这一列再宽一点", "span.order-id");
    expect(input.textContent).toContain("这里改成主要按钮样式");
    expect(input.textContent).toContain("订单号这一列再宽一点");
  });

  it("shows the working state in fullscreen while the turn runs, then restores the input", () => {
    const { vscode } = openPreview();
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(screen.getByTestId("message-input")).toBeInTheDocument();
    expect(
      screen.queryByTestId("preview-floating-working"),
    ).not.toBeInTheDocument();

    // 从浮动对话框发出消息：本轮运行中，输入卡让位给「正在工作」。
    const input = screen.getByTestId("message-input") as HTMLElement;
    input.innerText = "把主按钮改成蓝色";
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(vscode.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: "sendMessage" }),
    );
    // 流式态由宿主事件驱动（webview 不乐观置位）：宿主开跑后才换成「正在工作」。
    act(() => {
      sendCommand("startStreaming");
    });
    expect(screen.getByTestId("preview-floating-working")).toBeInTheDocument();

    // 本轮结束：药丸消失、浮动对话框回到空白输入框。
    act(() => {
      sendCommand("endStreaming");
    });
    expect(
      screen.queryByTestId("preview-floating-working"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("message-input")).toBeInTheDocument();
  });

  it("appends a diff line comment taken while fullscreen into the floating dialog", () => {
    openPreview();
    // 全屏按钮在页签条上，对任何激活的页签都在 ⇒ 全屏时切到差异页签，它同样铺满
    // 内容区、行评论入口照旧可点，与预览元素评论同病。
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    fireEvent.click(screen.getByTestId("panel-toggle-item-diff"));
    sendCommand("desktopWorkspaceDiff", {
      result: {
        kind: "ok",
        files: [
          {
            path: "src/a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            hunks: "@@ -1 +1 @@\n-a\n+b",
            truncated: false,
            binary: false,
          },
        ],
      },
    });

    const body = screen
      .getByTestId("preview-pane")
      .closest(".desktop-chat-body") as HTMLElement;
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    expect(body).toHaveClass("preview-fullscreen");
    // 切到差异页签：它同样在全屏的槽里显示，评论入口照旧可点。
    fireEvent.click(screen.getByTestId("panel-tab-diff-1"));
    expect(screen.getByTestId("diff-pane")).toBeInTheDocument();
    expect(body.querySelector(".desktop-chat-main")).not.toBeNull();

    fireEvent.contextMenu(screen.getByTestId("diff-line-1"));
    fireEvent.click(screen.getByTestId("code-comment-menu-add"));
    fireEvent.change(screen.getByTestId("line-comment-input"), {
      target: { value: "空行要跳过" },
    });
    fireEvent.click(screen.getByTestId("line-comment-submit"));

    // 留在全屏，评论落进浮动对话框（需求八）。
    expect(body).toHaveClass("preview-fullscreen");
    const input = screen.getByTestId("message-input") as HTMLElement;
    expect(input.textContent).toContain("**代码评论**");
    expect(input.textContent).toContain("空行要跳过");
  });
});
