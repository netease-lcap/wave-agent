import React from "react";
import { vi } from "vitest";
import {
  render,
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { VsCodeApi } from "../../src/types";
import { ChatApp } from "../../src/components/ChatApp";
import {
  INPUT_DRAFT_DEBOUNCE_MS,
  SELECTION_CHANGE_DEBOUNCE_MS,
} from "../../src/components/MessageInput";
import { fixtures, type HostToWebviewMessage } from "wave-webview-fixtures";

/**
 * Assertion style guide (see PR for #2063/#2067 precedent):
 *
 * Anchor assertions on **stable semantics**, not icon-implementation details:
 * - Prefer `data-testid` handles (`getByTestId("diff-refresh")`,
 *   `getByTestId("account-usage-btn")`) over CSS class lookups.
 * - For icon state, assert the semantic class (`"is-spinning"`) or the
 *   element kind (`svg` exists), never a font-icon class
 *   (`codicon-chevron-up` / `codicon-modifier-spin`) — icons migrate between
 *   codicon font and inline SVG (0903 baseline) and class assertions break
 *   or, worse, silently pass while asserting nothing.
 * - Tests must still fail without the fix: an assertion that survives any
 *   implementation is not a test.
 */

// Mock heavy dependencies
vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi
      .fn()
      .mockResolvedValue({ svg: "<svg></svg>", bindFunctions: vi.fn() }),
  },
}));

vi.mock("dompurify", () => ({
  default: {
    sanitize: vi.fn((html: string) => html),
  },
}));

// 样式不做 mock：browser mode 里 `vi.mock("*.css")` 会触发 import map 重建，与已
// 预打包的依赖冲突、整文件加载失败；样式本身由 vite 正常注入即可。

// ResizeObserver 用真浏览器自带的：虚拟列表靠它盯行高与容器尺寸，桩掉它等于让
// 「行长高了」「面板开合」这两条路在测试里彻底消失。

/**
 * Desktop host parity (spec desktop-split-pane.md「启动即单个分屏」): the real main
 * process answers the webview's `desktopReady` by pushing a single-pane layout
 * (`desktopPanes`), so the welcome/empty state lives inside the split layout
 * from the start and pane-scoped pushes carry the focused paneId. The mock
 * mirrors that — tests driving DesktopApp don't need to inject `desktopPanes`
 * themselves — and once a pane layout is active (auto-pushed here or injected
 * by a split-view test), untagged messages are routed to the focused pane the
 * way the real host tags them.
 */
let desktopLayoutActive = false;
let desktopFocusedPaneId = "pane-1";
// DesktopApp-owner messages — never pane-tagged by the host.
const DESKTOP_GLOBAL_COMMANDS = new Set([
  "desktopWorkdirState",
  "desktopSessionTree",
  "desktopPanes",
]);

function routeHostMessage(message: Record<string, unknown>) {
  if (message.command === "desktopPanes") {
    const panes = (message.panes ?? []) as Array<{ paneId?: string }>;
    desktopLayoutActive = panes.length > 0;
    const focused =
      (message.focusedPaneId as string | undefined) ?? panes[0]?.paneId;
    if (focused) desktopFocusedPaneId = focused;
  }
  let payload = message;
  if (
    desktopLayoutActive &&
    typeof payload.command === "string" &&
    payload.paneId == null &&
    !DESKTOP_GLOBAL_COMMANDS.has(payload.command)
  ) {
    payload = { ...payload, paneId: desktopFocusedPaneId };
  }
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: payload }));
  });
}

/**
 * Create a mock VS Code API object
 */
export function createMockVscode() {
  // Untyped vi.fn() keeps `.mock.calls` loosely typed so tests that filter
  // `postMessage.mock.calls` by `.command` compile without narrowing; the
  // desktopReady seam lives on the implementation instead.
  const postMessage = vi.fn();
  postMessage.mockImplementation((message: unknown) => {
    if (
      typeof message === "object" &&
      message !== null &&
      (message as { command?: string }).command === "desktopReady"
    ) {
      // Mirror the host's desktopReady reply: push the single unbound pane
      // first so the shell (never the pre-pane layout) mounts with the workdir.
      routeHostMessage({
        command: "desktopPanes",
        panes: [{ paneId: "pane-1", host: "local", row: 0 }],
        focusedPaneId: "pane-1",
      });
    }
  });
  return {
    postMessage,
    getState: vi.fn().mockReturnValue(null),
    setState: vi.fn(),
  };
}

/**
 * 把转录档位显式钉成 `"verbose"`。
 *
 * 产品缺省已经是聚焦视图（`viewMode` 缺省 `"focus"`，见 spec ui/focus-view.md
 * 场景 1）：一轮结束后过程块会被收进折叠卡，断言工具块、时间轴与几何的用例就
 * 找不到它们了，所以这些用例要的是完整转录。聚焦那一档——**包括不写 `viewMode`
 * 的缺省行为**——由 `focusView.test.tsx` 自己下发快照来摆，别在这里兜。
 *
 * 要在 `setInitialState` 之后调用：那条消息会整份替换 `configurationData`。
 */
export function pinVerboseTranscript() {
  act(() => {
    sendCommand("configurationResponse", {
      configurationData: { viewMode: "verbose" },
    });
  });
}

/**
 * Render the ChatApp with a mock VS Code API
 */
export function renderChatApp(vscode?: VsCodeApi) {
  const mockVscode = (vscode || createMockVscode()) as ReturnType<
    typeof createMockVscode
  >;
  const result = render(<ChatApp vscode={mockVscode} />);
  // Default to authenticated so the message input is enabled and MessageList
  // (not the empty-state WelcomeView) renders for empty-state assertions.
  sendHostMessage(fixtures.authStatusResponse());
  // 这套 helper 服务的用例断言的是**完整转录**里的工具块与几何，见
  // `pinVerboseTranscript`。
  pinVerboseTranscript();
  const user = userEvent.setup();
  return { ...result, vscode: mockVscode, user };
}

/**
 * 在一轮对话里渲染：先落一条用户消息，让消息列表在场，再断言。
 *
 * 待确认卡住在消息流的**最后一行**（spec ui/confirm-ui.md「确认卡长在消息流
 * 里」），而新对话页（尚无任何可见消息）整块换成欢迎页、根本不渲染 MessageList
 * —— 先 `renderChatApp()` 再发 `showConfirmation` 会得到「卡无处可挂」。真实
 * 链路上不会这样：有确认就意味着有一轮在跑，那一轮的用户消息已经在列表里了。
 */
export function renderChatAppInTurn(vscode?: VsCodeApi) {
  const result = renderChatApp(vscode);
  act(() => {
    sendCommand("updateMessages", {
      messages: [
        {
          id: "seed-user",
          role: "user",
          timestamp: "2025-01-01T00:00:00.000Z",
          blocks: [{ type: "text", content: "帮我跑一下测试" }],
        },
      ],
    });
  });
  return result;
}

/**
 * Give the message list a real, scrollable viewport.
 *
 * `.messages-container` gets its height from the chat layout around it, and
 * Testing Library renders the app into a bare container: leave it alone and the
 * list either has nothing to scroll (no scroll position is ever reachable) or
 * grows as tall as its own content (nothing is virtualized, every row stays in
 * the DOM). The test states the viewport the layout would have given it.
 */
export function pinMessageListViewport(
  container: HTMLElement,
  height = 600,
): HTMLElement {
  // `flex: none` first: `.messages-container` is a flex item with
  // `flex: 1 1 0%`, and a non-auto flex-basis replaces `height` as the item's
  // main size — without it the element stays as tall as all its rows.
  container.style.flex = "none";
  container.style.height = `${height}px`;
  container.style.overflowY = "auto";
  return container;
}

/**
 * Declare a scroll box's height *before* it mounts, and return a restore.
 *
 * A scroll container takes its height from the layout around it (`flex: 1 1 0%`
 * inside a full-height pane). Testing Library renders the component into a bare
 * container with none of that, so the box grows as tall as its content, and a
 * programmatic `scrollTop` write is clamped straight back to 0 — which is what
 * several cases assert on. A stylesheet rule is the only way to have the height
 * in place before the first layout: the component scrolls from a mount effect,
 * so pinning the node after `render()` is already too late.
 */
export function pinScrollBoxHeight(
  selector: string,
  height: number,
): () => void {
  const style = document.createElement("style");
  style.textContent = `${selector} {
    height: ${height}px !important;
    flex: none !important;
    overflow-y: auto !important;
  }`;
  document.head.appendChild(style);
  return () => style.remove();
}

/**
 * Scroll the message list until message `id`'s row top sits `pastTop` px above
 * the fold, then dispatch a scroll event so the list recomputes whatever it
 * derives from the scroll position (sticky candidate, outline highlight, ...).
 *
 * Row heights are whatever the content measures, so the offset is read back
 * from the row rather than assumed: park at the content top first (the row may
 * be far outside the current window, and only windowed rows are in the DOM),
 * take its offset in the list's own coordinate space, and scroll there.
 *
 * Returns the row, for assertions about where it ended up.
 */
export async function scrollRowAboveFold(
  container: HTMLElement,
  id: string,
  pastTop = 24,
): Promise<HTMLElement> {
  act(() => {
    container.scrollTop = 0;
    fireEvent.scroll(container);
  });
  const row = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(
      `[data-measured-message-id="${id}"]`,
    );
    if (!found) throw new Error(`row ${id} is not rendered`);
    return found;
  });
  const rowStart =
    row.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop;
  act(() => {
    container.scrollTop = rowStart + pastTop;
    fireEvent.scroll(container);
  });
  return row;
}

/**
 * 把一个文件真的打开到桌面端文件面板：点消息里的文件路径，或者（消息里没有可点
 * 的路径时）从工作区目录树里逐级点开——两条都是用户真能走的路——然后让宿主回
 * `desktopFileContent`。
 *
 * 多标签之后回包按 path 归属到「条上已经打开的那个文件」（spec「文件面板已打开
 * 文件的标签」），所以测试必须先把请求发出去：直接推一条 desktopFileContent 不
 * 会凭空开出文件（否则「关掉的标签被迟到的回包复活」也会跟着成立）。
 *
 * `root` 只在不走消息链接时才需要：目录树的根，以及各层目录要回哪些条目。
 */
/** 面板正文里**当前可见**的那一格。
 *
 * 多 tab 时每一格的正文都仍然挂载（切回去要保住滚动位置、编辑器草稿、查找条），
 * 不可见的那些由外层 `.desktop-panel-stack` 的 `display: none` 藏起来，于是同一个
 * testid（`file-pane` 及其内部那一串）在 DOM 里会出现多次。断言一律限定在可见的
 * 这一格里 —— 全局 `screen.getByTestId("file-pane")` 会撞上「找到多个」。
 * 没有可见面板时退回一个游离节点，查询得到 null（负向断言照常成立）。 */
export const activePanel = () =>
  within(
    document.querySelector<HTMLElement>(
      '.desktop-panel-stack:not([style*="none"])',
    ) ?? document.createElement("div"),
  );
export function openFileInDesktopPanel(
  path: string,
  fileView: Record<string, unknown> = {},
  root?: string,
) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  // 消息里显示的是相对工作目录的路径（`src/a.ts`），按文件名认那一个链接。
  const link = Array.from(
    document.querySelectorAll(".write-tool-path, a.file-path-link"),
  ).find((node) => (node.textContent ?? "").endsWith(base));
  if (link) {
    fireEvent.click(link);
  } else {
    if (!root)
      throw new Error(`no clickable path for ${path} and no tree root`);
    if (!activePanel().queryByTestId("file-pane")) {
      // 两次点击之间必须让 React 渲染一次：空态入口是展开后才出现的。
      fireEvent.click(screen.getByTestId("panel-toggle-btn"));
      fireEvent.click(screen.getByTestId("panel-empty-item-file"));
    }
    const segments = path.slice(root.length + 1).split("/");
    let dir = root;
    const reply = (target: string, name: string, isFile: boolean) =>
      act(() => {
        sendCommand("desktopDirEntries", {
          path: target,
          entries: [{ name, type: isFile ? "file" : "dir" }],
          total: 1,
        });
      });
    reply(dir, segments[0], segments.length === 1);
    for (let i = 0; i < segments.length; i++) {
      const isFile = i === segments.length - 1;
      const row = activePanel()
        .getAllByTestId("file-tree-row")
        .find((node) => (node.textContent ?? "").endsWith(segments[i]));
      if (!row) throw new Error(`tree row ${segments[i]} missing`);
      fireEvent.click(row);
      if (!isFile) {
        dir = `${dir}/${segments[i]}`;
        reply(dir, segments[i + 1], i + 1 === segments.length - 1);
      }
    }
  }
  act(() => {
    sendCommand("desktopFileContent", {
      fileView: { path, host: "local", content: "", ...fileView },
    });
  });
}

/**
 * Simulate an extension → webview message
 */
export function sendExtensionMessage(data: Record<string, unknown>) {
  routeHostMessage(data);
}

/**
 * Simulate extension message with command and additional data
 */
export function sendCommand(command: string, data?: Record<string, unknown>) {
  sendExtensionMessage({ command, ...data });
}

/**
 * Send a typed host → webview message anchored to the shared contract
 * (wave-webview-fixtures). Prefer this over sendCommand for messages that
 * have a fixture, so test payloads stay in lockstep with the real hosts.
 */
export function sendHostMessage(message: HostToWebviewMessage) {
  sendExtensionMessage(message as unknown as Record<string, unknown>);
}

/**
 * 点一个「应用不该拦截」的链接，返回应用是否 preventDefault 过。
 *
 * 契约是「应用没有取消默认」——只要读出这件事就够了，不需要让默认行为真的发生。
 * 真浏览器读到 `defaultPrevented === false` 就会照着链接跳走，把测试页面（以及
 * 后面的用例）一起带走，所以在冒泡到 window 的最后一个监听点（React 的处理器挂在
 * 更内层，跑到这里时已执行完）记下当时的 `defaultPrevented`，然后自己
 * `preventDefault()` 取消这次默认导航。
 */
export function clickKeepingDefaultNavigation(element: Element): boolean {
  let preventedByApp = true;
  const guard = (event: MouseEvent) => {
    preventedByApp = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("click", guard);
  try {
    fireEvent.click(element);
  } finally {
    window.removeEventListener("click", guard);
  }
  return preventedByApp;
}

/**
 * Set text on a contenteditable message input, then fire the input event so the
 * React handler picks up the value.
 *
 * `innerText` is a real property in a real browser, so write `textContent` and
 * let the component read whatever it reads — do **not** redefine `innerText` on
 * the element: a per-element pin keeps returning the old text after the DOM
 * changes (e.g. the input settling on another session's draft), which hides the
 * real state.
 */
export async function setInputText(element: HTMLElement, text: string) {
  element.textContent = text;
  await act(async () => {
    fireEvent.input(element, { data: text, inputType: "insertText" });
  });
}

/**
 * Fire an input event wrapped in act() to prevent React state update warnings.
 * If fake timers are enabled, also advances them to flush debounced state updates.
 */
export async function fireInput(
  element: HTMLElement,
  options?: { data?: string; inputType?: string },
) {
  await act(async () => {
    fireEvent.input(element, options);
    // Advance past the input debounces when fake timers are on: the selection
    // change (which drives the @ / slash dropdowns) is 200ms and the draft
    // report is 150ms, so the longer one is what makes a dropdown request
    // actually fire. On real timers this throws and is skipped.
    try {
      await vi.advanceTimersByTimeAsync(
        Math.max(SELECTION_CHANGE_DEBOUNCE_MS, INPUT_DRAFT_DEBOUNCE_MS),
      );
    } catch {
      // Fake timers not enabled, skip
    }
  });
}

/**
 * Text of the transcript body, for "the list does / does not contain X" checks.
 *
 * The sticky header re-renders the currently pinned user message into
 * `.sticky-user-wrapper` — a sibling of the body container `.virtual-canvas`
 * with byte-identical text. So a page-wide `getByText(<user message>)` matches
 * one node or two depending on the scroll position, and the assertion flips
 * with layout timing. Scope transcript assertions to the body instead.
 */
export const transcriptText = () =>
  document.querySelector(".virtual-canvas")?.textContent ?? "";

// Re-export the shared fixture factory so tests can build contract-anchored
// host payloads (e.g. subagentConfigurationsResponse).
export { fixtures } from "wave-webview-fixtures";

// Re-export commonly used testing utilities
export {
  render,
  screen,
  waitFor,
  within,
  fireEvent,
  act,
} from "@testing-library/react";
export { default as userEvent } from "@testing-library/user-event";
