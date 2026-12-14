import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChatApp } from "./ChatApp";
import { DesktopSidebar, SESSION_DRAG_MIME } from "./DesktopSidebar";
import { ConversationCloseIcon } from "./HeaderIcons";
import type { AccountCardAccount } from "./AccountCard";
import type {
  DesktopHostProps,
  DesktopPane,
  OpenPaneOptions,
  PrefillDraftRequest,
  VsCodeApi,
} from "../types";
import type { NavKey } from "./SettingsPage";
import type { McpSettingsFocus } from "../types";
import { DesktopSearchPalette } from "./DesktopSearchPalette";
import { withDraftGuard } from "../utils/fileDraftGuard";
import {
  buildDesktopActions,
  type DesktopAction,
} from "../utils/desktopActions";
import { resolveCredentialKind } from "../utils/credential";
import {
  focusPaneComposer,
  focusSidebarSessionRow,
} from "../utils/desktopFocusTargets";
import "../styles/DesktopApp.css";

const MIN_PANE_WIDTH = 360;
/** Minimum height of a pane row; splitting into two rows needs 2× this and
    the row separator clamps to it (the desktop host enforces the same limit). */
const MIN_ROW_HEIGHT = 280;
const PANE_DRAG_MIME = "application/x-wave-pane";

type DropZone = "above" | "below";

interface DesktopShellProps {
  vscode: VsCodeApi;
  host: DesktopHostProps;
  /**
   * Sidebar more-menu actions — owned by the delegating ChatApp instance. The
   * optional nav also serves pane-scoped ChatApp instances (threaded as
   * `onOpenSettingsFromPane`) so /config、/agents、/skills、/mcp 在 pane 内
   * 也能打开设置页并选中对应选项卡（spec agent-config.md 场景 5）。
   */
  onOpenSettings: (nav?: NavKey, mcpFocus?: McpSettingsFocus) => void;
  onOpenEnterpriseConsole: () => void;
  onOpenHelpDocs: () => void;
  onLogin: () => void;
  onLogout: () => void;
  /** 侧边栏底部账户卡片 (desktopAccountInfo push). */
  account?: AccountCardAccount | null;
  /** 账户卡片重启确认框的「立即重启」（spec desktop-account.md「账户卡片 ·
   * 更新按钮状态机 S0–S3」S3）. */
  onRestartApp?: () => void;
  /** 打开用量浮层时向宿主核对一次用量（spec desktop-account.md「用量刷新时机」）。 */
  onRefreshAccountUsage?: () => void;
  /** Batch 2 settings full-page: rendered over the pane rows when open. */
  settingsOpen?: boolean;
  onCloseSettings?: () => void;
  settingsPage?: React.ReactNode;
  /** 插件市场整页（spec ecosystem/plugin.md「插件市场」场景 1/2）：覆盖 pane 行，
   *  侧边栏保留。 */
  pluginMarketOpen?: boolean;
  onClosePluginMarket?: () => void;
  pluginMarket?: React.ReactNode;
  /** 侧边栏「插件市场」入口高亮（spec 场景 1/2）。 */
  pluginMarketActive?: boolean;
  onTogglePluginMarket?: () => void;
  /** 打开（不切换）插件市场整页——透传给 pane 实例供 `/plugin` 委派（spec
   *  ecosystem/plugin.md 场景 4）。 */
  onOpenPluginMarket?: () => void;
  /** 创作集整页（spec desktop/desktop-artifacts.md）：与插件市场同为「替换 pane
   *  行、保留侧栏」的账号级整页，两者互斥。 */
  artifactsOpen?: boolean;
  onCloseArtifacts?: () => void;
  artifacts?: React.ReactNode;
  artifactsActive?: boolean;
  onToggleArtifacts?: () => void;
  /** 定时任务整页（spec automation/scheduled-tasks.md）：与前三页同为「替换 pane
   *  行、保留侧栏」的整页视图，互斥关系同前。 */
  scheduledTasksOpen?: boolean;
  onCloseScheduledTasks?: () => void;
  scheduledTasks?: React.ReactNode;
  scheduledTasksActive?: boolean;
  /** 侧栏入口徽标：不打开页面也能看出有任务在跑 / 等你处理 / 上次失败。
   *  null = 不显示（由 ChatApp 从任务快照里算好，见 ScheduledTasksPage 的
   *  `scheduledTasksBadgeOf`）。 */
  scheduledTasksBadge?: "running" | "needsInput" | "failed" | null;
  onToggleScheduledTasks?: () => void;
  /**
   * root 设置页「新建/编辑」预填提示词请求（FR-032：root 不挂 MessageInput）。
   * 仅 targetPaneId 匹配的 pane-scoped ChatApp 收到（settings 关闭、pane 行
   * 重挂载后随行下发），写输入框后回调 onPrefillApplied 清 root pending。
   */
  prefillRequest?: PrefillDraftRequest | null;
  /** pane ChatApp 已把预填提示词写入输入框（携带 nonce）。 */
  onPrefillApplied?: (nonce: number) => void;
}

/**
 * Desktop split-view layout: sidebar on the left, up to two rows of chat
 * panes in the middle, preview pane (owned by the single-pane ChatApp) on the
 * right.
 *
 * Rendered when the host pushes ≥1 pane via `desktopPanes`. ChatApp delegates
 * here; for each pane it renders one paneId-scoped ChatApp instance, which
 * filters host pushes by paneId and tags outgoing commands with it.
 *
 * The layout itself is host-authoritative: the sidebar row menu's 并排打开
 * appends a pane to the focused pane's row (`desktopOpenPane`), dragging a
 * sidebar session onto a pane gap inserts there, dragging a pane header
 * reorders within a row or moves across rows (`desktopMovePane`; the header is
 * only a drag source once a second pane exists), dragging a pane/session onto
 * the top or bottom edge band of a single-row layout splits
 * it into two rows (VS Code-style translucent drop zone), and dragging a
 * separator resizes the adjacent pair (`desktopResizePanes`) or the two rows
 * (`desktopResizePaneRows`), with a live local preview. The webview never
 * applies the new order or sizes on its own — it waits for `desktopPanes`.
 */
export const DesktopShell: React.FC<DesktopShellProps> = ({
  vscode,
  host,
  onOpenSettings,
  onOpenEnterpriseConsole,
  onOpenHelpDocs,
  onLogin,
  onLogout,
  account,
  onRestartApp,
  onRefreshAccountUsage,
  settingsOpen = false,
  settingsPage,
  pluginMarketOpen = false,
  pluginMarket,
  pluginMarketActive = false,
  onTogglePluginMarket,
  onOpenPluginMarket,
  onClosePluginMarket,
  artifactsOpen = false,
  onCloseArtifacts,
  artifacts,
  artifactsActive = false,
  onToggleArtifacts,
  scheduledTasksOpen = false,
  onCloseScheduledTasks,
  scheduledTasks,
  scheduledTasksActive = false,
  scheduledTasksBadge = null,
  onToggleScheduledTasks,
  prefillRequest = null,
  onPrefillApplied,
}) => {
  // 被让位收起的分屏（宿主口径，spec desktop-split-pane.md「窗口变窄时分屏
  // 让位」）不占布局、也不渲染——它的会话、比例与所在行都在宿主手里，窗口变宽后
  // 宿主会把 parked 去掉并补推一次会话快照，分屏原样回来。
  const panes: DesktopPane[] = useMemo(
    () => (host.panes ?? []).filter((pane) => pane.parked !== true),
    [host.panes],
  );
  const focusedPaneId = host.focusedPaneId ?? panes[0]?.paneId ?? null;
  // Panes grouped by row (0 = top, 1 = bottom); the host guarantees row 0 is
  // non-empty and at most two rows exist.
  const paneRows: DesktopPane[][] = [[], []];
  for (const p of panes) paneRows[p.row === 1 ? 1 : 0].push(p);
  if (paneRows[1].length === 0) paneRows.pop();
  const hasTwoRows = paneRows.length === 2;

  const [dropIndicator, setDropIndicator] = useState<{
    row: number;
    x: number;
  } | null>(null);
  // VS Code-style translucent overlay while hovering an edge band (only in a
  // single-row layout): drop splits the layout into two rows.
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const [resizePreview, setResizePreview] = useState<{
    row: number;
    widths: number[];
  } | null>(null);
  const [rowResizePreview, setRowResizePreview] = useState<number[] | null>(
    null,
  );
  const [activeSeparator, setActiveSeparator] = useState<{
    row: number;
    index: number;
  } | null>(null);
  const [rowSeparatorActive, setRowSeparatorActive] = useState(false);
  // ⌘K 搜索面板（spec desktop-search-palette.md）：开关留在这里而不是面板内部 ——
  // 快捷键与「执行完自动关闭」都由 Shell 决定，面板是受控组件。
  const [paletteOpen, setPaletteOpen] = useState(false);
  const rowsContainerRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const paneNodes = useRef(new Map<string, HTMLDivElement>());
  // Insertion boundary (row + gap index) tracked while a pane/session drags.
  const dropBoundary = useRef<{ row: number; index: number } | null>(null);
  const resizePreviewRef = useRef<{ row: number; widths: number[] } | null>(
    null,
  );

  const showHint = useCallback(
    (text: string) => {
      // Route local validations (min-size refusals) through the host's global
      // toast so desktop hints share one presentation with host failures.
      vscode.postMessage({ command: "desktopShowHint", text });
    },
    [vscode],
  );

  const clearDragFeedback = useCallback(() => {
    dropBoundary.current = null;
    setDropIndicator(null);
    setDropZone(null);
  }, []);

  const canAddPane = useCallback(
    (row: number): boolean => {
      const rowCount = panes.filter(
        (p) => (p.row === 1 ? 1 : 0) === row,
      ).length;
      const rowWidth =
        rowRefs.current[row]?.getBoundingClientRect().width ??
        window.innerWidth;
      return rowWidth / (rowCount + 1) >= MIN_PANE_WIDTH;
    },
    [panes],
  );

  const canSplitRows = useCallback((): boolean => {
    const height =
      rowsContainerRef.current?.getBoundingClientRect().height ??
      window.innerHeight;
    return height / 2 >= MIN_ROW_HEIGHT;
  }, []);

  const rowOfPane = useCallback(
    (paneId: string): 0 | 1 => {
      return panes.find((p) => p.paneId === paneId)?.row === 1 ? 1 : 0;
    },
    [panes],
  );

  // 并排打开 on a sidebar session or a sidebar drag-drop — guarded by
  // the same min-size rules the host applies, so the refusal hint shows
  // without a round trip. An already-visible session skips the gates: the
  // host just focuses its pane instead of adding one. A drag drop names its
  // target row and is honored like a pane move (the row scrolls horizontally
  // below the min width). A call with no explicit target (the row menu's
  // 并排打开) spills into the other row when the focused row is full —
  // creating the second row when only one exists — and refuses only when
  // nothing fits.
  const handleOpenPane = useCallback(
    (workdir: string, sessionId: string, opts?: OpenPaneOptions) => {
      if (!panes.some((p) => p.sessionId === sessionId)) {
        if (opts?.newRow && !hasTwoRows) {
          if (!canSplitRows()) {
            showHint("窗口高度不足，无法拆分为两行");
            return;
          }
        } else if (
          opts?.row === undefined &&
          opts?.newRow === undefined &&
          !canAddPane(rowOfPane(focusedPaneId ?? ""))
        ) {
          const focusedRow = rowOfPane(focusedPaneId ?? "");
          if (!hasTwoRows) {
            if (!canSplitRows()) {
              showHint("空间不足，无法添加更多分屏");
              return;
            }
            host.onOpenPane(workdir, sessionId, { ...opts, newRow: "below" });
            return;
          }
          const otherRow = focusedRow === 0 ? 1 : 0;
          if (!canAddPane(otherRow)) {
            showHint("窗口宽度不足，无法添加更多分屏");
            return;
          }
          host.onOpenPane(workdir, sessionId, { ...opts, row: otherRow });
          return;
        }
      }
      host.onOpenPane(workdir, sessionId, opts);
    },
    [
      canAddPane,
      canSplitRows,
      focusedPaneId,
      hasTwoRows,
      host,
      panes,
      rowOfPane,
      showHint,
    ],
  );

  const handleFocusPane = useCallback(
    (paneId: string) => {
      if (paneId === focusedPaneId) return;
      vscode.postMessage({ command: "desktopFocusPane", paneId });
    },
    [focusedPaneId, vscode],
  );

  const handleClosePane = useCallback(
    (paneId: string) => {
      vscode.postMessage({ command: "desktopClosePane", paneId });
    },
    [vscode],
  );

  // The pane header is rendered inside each pane-scoped ChatApp (a shared
  // component), so the reorder drag source is wired imperatively here rather
  // than threading drag props through the shared chat tree.
  useLayoutEffect(() => {
    // A sole pane has no sibling to reorder against and cannot be split into
    // its own new row, so the header stays out of the drag entirely rather
    // than advertising a drop that is always a no-op.
    if (panes.length < 2) return;
    const disposers: Array<() => void> = [];
    panes.forEach((pane) => {
      const header = paneNodes.current
        .get(pane.paneId)
        ?.querySelector<HTMLElement>(".chat-header");
      if (!header) return;
      header.draggable = true;
      // A press that begins on an interactive header child (panel toggle,
      // popup menu items) must stay a click: any pointer movement during the
      // press would otherwise start a pane drag and swallow the click.
      // dragstart is dispatched to the draggable header itself, so the press
      // target is recorded on mousedown and the drag is vetoed here.
      let pressTarget: EventTarget | null = null;
      const onMouseDown = (e: MouseEvent) => {
        pressTarget = e.target;
      };
      const onDragStart = (e: DragEvent) => {
        if (!e.dataTransfer) return;
        if (
          pressTarget instanceof Element &&
          pressTarget.closest(
            'button, a, input, select, textarea, [role="button"]',
          )
        ) {
          e.preventDefault();
          return;
        }
        e.dataTransfer.setData(
          PANE_DRAG_MIME,
          JSON.stringify({ paneId: pane.paneId }),
        );
        try {
          e.dataTransfer.effectAllowed = "move";
        } catch {
          // Best-effort: some engines expose `effectAllowed` as read-only, and
          // a rejected write would abort the whole dragstart handler.
        }
      };
      const onDragEnd = () => {
        pressTarget = null;
        clearDragFeedback();
      };
      header.addEventListener("mousedown", onMouseDown);
      header.addEventListener("dragstart", onDragStart);
      header.addEventListener("dragend", onDragEnd);
      disposers.push(() => {
        header.removeEventListener("mousedown", onMouseDown);
        header.removeEventListener("dragstart", onDragStart);
        header.removeEventListener("dragend", onDragEnd);
        header.draggable = false;
      });
    });
    return () => disposers.forEach((dispose) => dispose());
  }, [panes, clearDragFeedback]);

  // Records the insertion boundary in a row and places the marker at markerX
  // (viewport coordinates), converted into row-content coordinates.
  const showDropIndicator = useCallback(
    (row: number, boundary: number, markerX: number) => {
      const rowEl = rowRefs.current[row];
      if (!rowEl) return;
      dropBoundary.current = { row, index: boundary };
      const rowRect = rowEl.getBoundingClientRect();
      // Center the 2px bar on the boundary, clamped inside the content box: an
      // absolutely positioned child past the right content edge would extend the
      // row's scrollable overflow, surfacing a horizontal scrollbar and pushing
      // the bar itself out of view.
      const x = markerX - rowRect.left + rowEl.scrollLeft - 1;
      const maxX = rowEl.scrollWidth - 2;
      setDropZone(null);
      setDropIndicator({ row, x: Math.max(0, Math.min(x, maxX)) });
    },
    [],
  );

  // In a single-row layout the top/bottom edge bands are drop zones that
  // split the layout into two rows. Returns the zone and updates the overlay,
  // or null (and clears the overlay) when the pointer is mid-row or splitting
  // is impossible.
  const updateEdgeZone = useCallback(
    (e: React.DragEvent, enabled: boolean): DropZone | null => {
      if (!enabled || hasTwoRows) return null;
      const rowEl = rowRefs.current[0];
      if (!rowEl) return null;
      const rect = rowEl.getBoundingClientRect();
      const band = Math.max(48, rect.height * 0.25);
      const zone: DropZone | null =
        e.clientY < rect.top + band
          ? "above"
          : e.clientY > rect.bottom - band
            ? "below"
            : null;
      if (!zone) {
        setDropZone(null);
        return null;
      }
      if (!canSplitRows()) {
        setDropZone(null);
        showHint("窗口高度不足，无法拆分为两行");
        return null;
      }
      dropBoundary.current = null;
      setDropIndicator(null);
      setDropZone(zone);
      return zone;
    },
    [canSplitRows, hasTwoRows, showHint],
  );

  const handlePaneDragOver = useCallback(
    (e: React.DragEvent, row: number, index: number) => {
      if (!e.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
      e.preventDefault();
      // Splitting the only pane into its own row is a no-op — hide the zone.
      if (updateEdgeZone(e, panes.length > 1)) return;
      try {
        e.dataTransfer.dropEffect = "move";
      } catch {
        // Best-effort: some engines expose `dropEffect` as read-only, and a
        // rejected write would abort the whole dragover handler.
      }
      const rowPanes = panes.filter((p) => (p.row === 1 ? 1 : 0) === row);
      const pane = rowPanes[index];
      const paneEl = pane ? paneNodes.current.get(pane.paneId) : undefined;
      if (!paneEl) return;
      const rect = paneEl.getBoundingClientRect();
      const before = e.clientX < rect.left + rect.width / 2;
      showDropIndicator(
        row,
        before ? index : index + 1,
        before ? rect.left : rect.right,
      );
    },
    [panes, showDropIndicator, updateEdgeZone],
  );

  const handleSeparatorDragOver = useCallback(
    (e: React.DragEvent, row: number, boundary: number) => {
      if (!e.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
      e.preventDefault();
      try {
        e.dataTransfer.dropEffect = "move";
      } catch {
        // Best-effort: some engines expose `dropEffect` as read-only, and a
        // rejected write would abort the whole dragover handler.
      }
      setDropZone(null);
      showDropIndicator(
        row,
        boundary,
        e.currentTarget.getBoundingClientRect().left,
      );
    },
    [showDropIndicator],
  );

  const handlePaneDrop = useCallback(
    (e: React.DragEvent, row: number) => {
      const raw = e.dataTransfer.getData(PANE_DRAG_MIME);
      if (!raw) return;
      e.preventDefault();
      const zone = dropZone;
      const boundary = dropBoundary.current;
      clearDragFeedback();
      try {
        const { paneId } = JSON.parse(raw);
        if (!paneId) return;
        if (zone) {
          vscode.postMessage({
            command: "desktopMovePane",
            paneId,
            newRow: zone,
          });
          return;
        }
        if (!boundary || boundary.row !== row) return;
        const fromRow = rowOfPane(paneId);
        const rowPanes = panes.filter((p) => (p.row === 1 ? 1 : 0) === row);
        let toIndex = boundary.index;
        // The boundary refers to the current row order; after pulling the
        // dragged pane out, boundaries to its right shift one slot left.
        if (fromRow === row) {
          const fromIndex = rowPanes.findIndex((p) => p.paneId === paneId);
          if (toIndex > fromIndex && fromIndex !== -1) toIndex -= 1;
          if (toIndex === fromIndex) return;
        }
        vscode.postMessage({
          command: "desktopMovePane",
          paneId,
          toRow: row,
          toIndex,
        });
      } catch {
        // Not a pane payload — ignore.
      }
    },
    [vscode, dropZone, clearDragFeedback, rowOfPane, panes],
  );

  // Sidebar session drags are handled at row level (pane/separator dragovers
  // ignore the session MIME and let the event bubble up here). The insertion
  // boundary follows the same midpoint rule as pane-header drags: hovering a
  // pane's left half inserts before it, right half after it; gaps between
  // panes snap to that boundary; past the last pane appends at the right end.
  const handleSessionDragOver = useCallback(
    (e: React.DragEvent, row: number) => {
      if (!e.dataTransfer.types.includes(SESSION_DRAG_MIME)) return;
      e.preventDefault();
      if (updateEdgeZone(e, true)) return;
      try {
        e.dataTransfer.dropEffect = "copy";
      } catch {
        // Best-effort: some engines expose `dropEffect` as read-only, and a
        // rejected write would abort the whole dragover handler.
      }
      const rowPanes = panes.filter((p) => (p.row === 1 ? 1 : 0) === row);
      for (let i = 0; i < rowPanes.length; i += 1) {
        const el = paneNodes.current.get(rowPanes[i].paneId);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (e.clientX < rect.left) {
          // In the gap before this pane.
          showDropIndicator(row, i, rect.left);
          return;
        }
        if (e.clientX <= rect.right) {
          const before = e.clientX < rect.left + rect.width / 2;
          showDropIndicator(
            row,
            before ? i : i + 1,
            before ? rect.left : rect.right,
          );
          return;
        }
        // Past this pane — keep looking (covers inter-pane gaps).
      }
      const lastEl = paneNodes.current.get(
        rowPanes[rowPanes.length - 1]?.paneId,
      );
      if (lastEl)
        showDropIndicator(
          row,
          rowPanes.length,
          lastEl.getBoundingClientRect().right,
        );
    },
    [panes, showDropIndicator, updateEdgeZone],
  );

  const handleSessionDrop = useCallback(
    (e: React.DragEvent, row: number) => {
      const raw = e.dataTransfer.getData(SESSION_DRAG_MIME);
      if (!raw) return;
      e.preventDefault();
      const zone = dropZone;
      const boundary = dropBoundary.current;
      clearDragFeedback();
      try {
        const { workdir, sessionId } = JSON.parse(raw);
        if (!workdir || !sessionId) return;
        if (zone) {
          handleOpenPane(workdir, sessionId, { newRow: zone });
          return;
        }
        handleOpenPane(workdir, sessionId, {
          row: row === 1 ? 1 : 0,
          insertionIndex:
            boundary && boundary.row === row ? boundary.index : undefined,
        });
      } catch {
        // Not a session payload — ignore.
      }
    },
    [dropZone, clearDragFeedback, handleOpenPane],
  );

  // Clear the indicator/zone when the drag leaves a row entirely.
  const handleRowDragLeave = useCallback(
    (e: React.DragEvent, row: number) => {
      const next = e.relatedTarget;
      if (next instanceof Node && rowRefs.current[row]?.contains(next)) return;
      clearDragFeedback();
    },
    [clearDragFeedback],
  );

  // Sidebar drags end on the sidebar item (no drop on a row) — clear the
  // indicator from anywhere. The pane-header dragend does the same for its
  // own drag; this is the backstop for every source.
  useEffect(() => {
    document.addEventListener("dragend", clearDragFeedback);
    return () => document.removeEventListener("dragend", clearDragFeedback);
  }, [clearDragFeedback]);

  const handleSeparatorMouseDown = useCallback(
    (e: React.MouseEvent, row: number, separatorIndex: number) => {
      e.preventDefault();
      const rowPanes = panes.filter((p) => (p.row === 1 ? 1 : 0) === row);
      const startX = e.clientX;
      const widths = rowPanes.map(
        (pane) =>
          paneNodes.current.get(pane.paneId)?.getBoundingClientRect().width ??
          0,
      );
      const pairTotal = widths[separatorIndex] + widths[separatorIndex + 1];
      setActiveSeparator({ row, index: separatorIndex });
      const onMouseMove = (ev: MouseEvent) => {
        // Both panes of the pair keep at least the minimum width; a pair that
        // can't satisfy that is frozen in place.
        if (pairTotal < MIN_PANE_WIDTH * 2) return;
        const clamped = Math.max(
          MIN_PANE_WIDTH,
          Math.min(
            pairTotal - MIN_PANE_WIDTH,
            widths[separatorIndex] + ev.clientX - startX,
          ),
        );
        const next = [...widths];
        next[separatorIndex] = clamped;
        next[separatorIndex + 1] = pairTotal - clamped;
        resizePreviewRef.current = { row, widths: next };
        setResizePreview({ row, widths: next });
      };
      const onMouseUp = () => {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        setActiveSeparator(null);
        const preview = resizePreviewRef.current;
        resizePreviewRef.current = null;
        setResizePreview(null);
        if (!preview) return;
        const sum = preview.widths.reduce((total, w) => total + w, 0);
        if (sum <= 0) return;
        vscode.postMessage({
          command: "desktopResizePanes",
          row,
          widths: preview.widths.map((w) => w / sum),
        });
      };
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [panes, vscode],
  );

  // Drag the horizontal separator between the two rows: live pixel preview,
  // final heights reported on mouseup.
  const handleRowSeparatorMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const container = rowsContainerRef.current;
      const heights = host.rowHeights;
      if (!container || !heights) return;
      const total = container.getBoundingClientRect().height;
      const startY = e.clientY;
      const startTop = heights[0] * total;
      setRowSeparatorActive(true);
      const onMouseMove = (ev: MouseEvent) => {
        const top = Math.max(
          MIN_ROW_HEIGHT,
          Math.min(total - MIN_ROW_HEIGHT, startTop + ev.clientY - startY),
        );
        setRowResizePreview([top, total - top]);
      };
      const onMouseUp = (ev: MouseEvent) => {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        setRowSeparatorActive(false);
        setRowResizePreview(null);
        const top = Math.max(
          MIN_ROW_HEIGHT,
          Math.min(total - MIN_ROW_HEIGHT, startTop + ev.clientY - startY),
        );
        vscode.postMessage({
          command: "desktopResizePaneRows",
          heights: [top, total - top],
        });
      };
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [host.rowHeights, vscode],
  );

  const focusedSessionId = panes.find(
    (p) => p.paneId === focusedPaneId,
  )?.sessionId;
  // Host of the focused pane — labels the more menu's 登录/退出登录 entry so it
  // names the auth subject it acts on; falls back to the host-level default.
  const focusedHost =
    panes.find((p) => p.paneId === focusedPaneId)?.host ?? host.host;
  // Every session shown in a pane is highlighted in the sidebar — the focused
  // one strongly (current), the rest weakly. New-session panes carry no id.
  const visibleSessionIds = panes
    .map((p) => p.sessionId)
    .filter((id): id is string => id != null);

  const rowStyle = (row: number): React.CSSProperties | undefined => {
    if (!hasTwoRows) return undefined;
    if (rowResizePreview) return { flex: `0 0 ${rowResizePreview[row]}px` };
    const heights = host.rowHeights;
    if (!heights) return undefined;
    return { flex: `0 0 ${heights[row] * 100}%` };
  };

  // 创作集在面板里的可见性与左栏入口同源（spec desktop-artifacts.md 场景 14）：
  // 未登录企业账号时不出这条操作 —— 面板里列出的每一项都必须是当前机器真能
  // 执行的，否则回车等于点一个点不开的入口。
  const artifactsVisible =
    resolveCredentialKind(
      account?.credential,
      account?.isAuthenticated === true,
    ) === "sso";
  const paletteActions = useMemo(
    () => buildDesktopActions({ artifactsVisible }),
    [artifactsVisible],
  );

  // ⌘K / Ctrl+K 唤出搜索面板（spec desktop-search-palette.md 故事 3 场景 1）。
  // 设置页整窗覆盖时不挂监听：那时面板渲染不出来，监听只会把状态点成 true。
  useEffect(() => {
    if (settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // 输入法组合期间不抢键：中文候选框里按 K 不该把面板叫出来。
      if (event.isComposing) return;
      // 按住不放时系统会以重复频率重发 keydown：开关式 toggle 会来回翻转闪屏。
      if (event.repeat) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setPaletteOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen]);

  // Batch 2 settings full-page 覆盖整个窗口（spec desktop-settings
  // 「设置页面」场景 1/12）：打开设置时会话侧边栏与全部 pane 一并隐藏，仅设置页
  // 自身占满整个 view（macOS 红绿灯由设置页导航顶部让位承接）。pane 布局与会话
  // 由宿主持有，关闭设置后按 desktopPanes 原样恢复、不销毁会话。提前 return 位于
  // 全部 hooks 之后（仅跳过 JSX），不违反 hook 顺序。
  if (settingsOpen && settingsPage) {
    return (
      <div className="desktop-layout" data-testid="desktop-shell">
        {settingsPage}
      </div>
    );
  }

  // 侧边栏里任何「换对话」的动作都发生在被整页视图替换掉的 pane rows 上，所以
  // 先退出整页再动作，用户点完看到的就是那条对话本身：
  // - 插件市场要退出（spec ecosystem/plugin A-018 / 场景 2）：它的锚点被换掉了，
  //   列表快照与写操作必须同一个锚点；
  // - 创作集同理：整页是账号级快照，换对话/新开分屏前先退出，回来再重新打开。
  const closeWholePagesThen = (action: () => void) => {
    onClosePluginMarket?.();
    onCloseArtifacts?.();
    onCloseScheduledTasks?.();
    action();
  };

  // 面板里的一条操作必须落到与「点左栏对应入口」完全相同的路径上（spec
  // desktop-search-palette.md 场景 5）：新对话照旧先过草稿保护，换整页照旧先退出
  // 另一张整页视图。面板先关，用户看到的才是动作本身而不是一张盖在结果上的浮层。
  const runDesktopAction = (action: DesktopAction) => {
    setPaletteOpen(false);
    const target = action.target;
    switch (target.kind) {
      case "newSession":
        closeWholePagesThen(() =>
          withDraftGuard(() => vscode.postMessage({ command: "newSession" })),
        );
        return;
      case "pluginMarket":
        // 幂等「打开」而不是开关：面板要的是「去插件市场」，关闭是另一回事。
        if (onOpenPluginMarket) onOpenPluginMarket();
        else if (!pluginMarketOpen) onTogglePluginMarket?.();
        return;
      case "artifacts":
        // 只有开关没有「打开」版本，已经打开时不再翻转，否则选「创作集」会把它关掉。
        if (!artifactsOpen) onToggleArtifacts?.();
        return;
      case "focusSidebar":
        // 搬焦点必须晚一帧：面板卸载时会把焦点还给「唤出面板前」的元素（spec
        // 故事 3 场景 2），同一批 setState 里先 focus 目标会被它当场覆盖掉。
        requestAnimationFrame(() => focusSidebarSessionRow());
        return;
      case "focusComposer":
        // 整页视图（插件市场 / 创作集）正盖着对话区时先退出去，否则输入框不在
        // DOM 里、这条操作等于点了个没有反应的东西（spec 故事 4 场景 5）。
        closeWholePagesThen(() => {
          requestAnimationFrame(() => focusPaneComposer(focusedPaneId));
        });
        return;
      case "settings":
        onOpenSettings(target.nav);
        return;
    }
  };

  return (
    <div className="desktop-layout" data-testid="desktop-shell">
      <DesktopSidebar
        onNewSession={() =>
          // 新建会话会把当前分屏的面板（含未保存草稿）换掉：先问（spec
          // desktop-file-panel.md「文件面板内编辑与保存」场景 6）。
          closeWholePagesThen(() =>
            withDraftGuard(() => vscode.postMessage({ command: "newSession" })),
          )
        }
        // 分组标题行尾的「新建对话」（spec desktop-sessions.md「侧栏分组标题上
        // 直接新建对话」）：与在目录选择器里选中该目录同义——宿主会在当前分屏
        // 起一个全新会话，并把这个目录记成「最近打开」的第一项。草稿守卫由
        // DesktopApp 的 handleSelectRecentWorkdir 自己带（同一条通路）。
        onNewSessionInWorkdir={(workdir, hostName) =>
          closeWholePagesThen(() =>
            host.onSelectRecentWorkdir(workdir, hostName),
          )
        }
        onOpenSearch={() => setPaletteOpen(true)}
        isStreaming={false}
        onOpenSettings={onOpenSettings}
        onOpenEnterpriseConsole={onOpenEnterpriseConsole}
        onOpenHelpDocs={onOpenHelpDocs}
        onLogin={onLogin}
        onLogout={onLogout}
        account={account}
        onRestartApp={onRestartApp}
        onRefreshAccountUsage={onRefreshAccountUsage}
        hostLabel={focusedHost}
        sessionTree={host.sessionTree}
        currentSessionId={focusedSessionId}
        visibleSessionIds={visibleSessionIds}
        onSelectSession={(workdir, sessionId) =>
          closeWholePagesThen(() => host.onSelectSession(workdir, sessionId))
        }
        onOpenPane={(workdir, sessionId) =>
          closeWholePagesThen(() => handleOpenPane(workdir, sessionId))
        }
        onDeleteSession={host.onDeleteSession}
        onRenameSession={host.onRenameSession}
        onRequestWorktreeChanges={host.onRequestWorktreeChanges}
        pluginMarketActive={pluginMarketActive}
        onTogglePluginMarket={onTogglePluginMarket}
        artifactsActive={artifactsActive}
        onToggleArtifacts={onToggleArtifacts}
        scheduledTasksActive={scheduledTasksActive}
        scheduledTasksBadge={scheduledTasksBadge}
        onToggleScheduledTasks={onToggleScheduledTasks}
      />
      <div
        className="desktop-pane-rows"
        ref={rowsContainerRef}
        data-testid="desktop-pane-rows"
      >
        {pluginMarketOpen && pluginMarket
          ? pluginMarket
          : artifactsOpen && artifacts
            ? artifacts
            : scheduledTasksOpen && scheduledTasks
              ? scheduledTasks
              : paneRows.map((rowPanes, rowIdx) => (
                  <React.Fragment key={rowIdx}>
                    {rowIdx > 0 && (
                      <div
                        className={`desktop-row-separator${rowSeparatorActive ? " desktop-row-separator--active" : ""}`}
                        onMouseDown={handleRowSeparatorMouseDown}
                        data-testid="desktop-row-separator"
                      />
                    )}
                    <div
                      ref={(el) => {
                        rowRefs.current[rowIdx] = el;
                      }}
                      className="desktop-pane-row"
                      style={rowStyle(rowIdx)}
                      data-testid={
                        rowIdx === 0
                          ? "desktop-pane-row"
                          : `desktop-pane-row-${rowIdx}`
                      }
                      onDragOver={(e) => handleSessionDragOver(e, rowIdx)}
                      onDrop={(e) => handleSessionDrop(e, rowIdx)}
                      onDragLeave={(e) => handleRowDragLeave(e, rowIdx)}
                    >
                      {rowPanes.map((pane, index) => {
                        const paneStyle: React.CSSProperties = {
                          minWidth: MIN_PANE_WIDTH,
                        };
                        if (
                          resizePreview &&
                          resizePreview.row === rowIdx &&
                          resizePreview.widths[index] != null
                        ) {
                          // Live preview while a separator drags (pixel widths).
                          paneStyle.flex = `0 0 ${resizePreview.widths[index]}px`;
                        } else if (pane.width != null) {
                          // flex-shrink:1 lets panes absorb the few px of overflow that
                          // otherwise accumulates from each pane's border-right (content-
                          // box, not counted in the % basis) plus the separators' net
                          // width — and triggers an overflow-x scrollbar by ~5px even
                          // when every pane is far above MIN_PANE_WIDTH. Grow stays 0
                          // (sizes are authoritative ratios); shrink bottoms out at the
                          // min-width above.
                          paneStyle.flex = `0 1 ${pane.width * 100}%`;
                        }
                        return (
                          <React.Fragment key={pane.paneId}>
                            {index > 0 && (
                              <div
                                className={`desktop-pane-separator${activeSeparator?.row === rowIdx && activeSeparator.index === index - 1 ? " desktop-pane-separator--active" : ""}`}
                                onMouseDown={(e) =>
                                  handleSeparatorMouseDown(e, rowIdx, index - 1)
                                }
                                onDragOver={(e) =>
                                  handleSeparatorDragOver(e, rowIdx, index)
                                }
                                onDrop={(e) => handlePaneDrop(e, rowIdx)}
                                data-testid={
                                  rowIdx === 0
                                    ? `desktop-pane-separator-${index - 1}`
                                    : `desktop-pane-separator-${rowIdx}-${index - 1}`
                                }
                              />
                            )}
                            <div
                              ref={(el) => {
                                if (el) paneNodes.current.set(pane.paneId, el);
                                else paneNodes.current.delete(pane.paneId);
                              }}
                              className={`desktop-pane${pane.paneId === focusedPaneId ? " desktop-pane--focused" : ""}`}
                              // Marks the pane header as a reorder handle (grab
                              // cursor, CSS side) — only once a second pane exists.
                              data-draggable={
                                panes.length > 1 ? "true" : undefined
                              }
                              style={paneStyle}
                              onMouseDown={() => handleFocusPane(pane.paneId)}
                              onDragOver={(e) =>
                                handlePaneDragOver(e, rowIdx, index)
                              }
                              onDrop={(e) => handlePaneDrop(e, rowIdx)}
                              data-testid={`desktop-pane-${pane.paneId}`}
                            >
                              <ChatApp
                                vscode={vscode}
                                host={host}
                                paneId={pane.paneId}
                                firstPane={rowIdx === 0 && index === 0}
                                onOpenSettingsFromPane={onOpenSettings}
                                onOpenPluginMarketFromPane={onOpenPluginMarket}
                                prefillRequest={
                                  prefillRequest?.targetPaneId === pane.paneId
                                    ? prefillRequest
                                    : null
                                }
                                onPrefillApplied={onPrefillApplied}
                                headerActions={
                                  panes.length > 1 ? (
                                    <button
                                      className="desktop-pane-close"
                                      title="关闭分屏"
                                      onClick={() =>
                                        handleClosePane(pane.paneId)
                                      }
                                      data-testid={`desktop-pane-close-${pane.paneId}`}
                                    >
                                      <ConversationCloseIcon />
                                    </button>
                                  ) : undefined
                                }
                              />
                            </div>
                          </React.Fragment>
                        );
                      })}
                      {dropIndicator && dropIndicator.row === rowIdx && (
                        <div
                          className="desktop-pane-drop-indicator"
                          style={{ left: dropIndicator.x }}
                          data-testid="desktop-pane-drop-indicator"
                        />
                      )}
                    </div>
                  </React.Fragment>
                ))}
        {dropZone && (
          <div
            className={`desktop-pane-dropzone desktop-pane-dropzone--${dropZone}`}
            data-testid="desktop-pane-dropzone"
          />
        )}
      </div>
      <DesktopSearchPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        sessionTree={host.sessionTree}
        actions={paletteActions}
        onRunAction={runDesktopAction}
        onSelectSession={(workdir, sessionId) => {
          setPaletteOpen(false);
          closeWholePagesThen(() => host.onSelectSession(workdir, sessionId));
        }}
      />
    </div>
  );
};

export default DesktopShell;
