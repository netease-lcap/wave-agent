import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { DesktopPanelKind, PanelTab } from "../types";
import { fileOf, fileTabLabels } from "../utils/fileTabs";
import type { FileTabLabel } from "../utils/fileTabs";
import { PANEL_LABELS } from "./ChatApp";
import { MaximizeIcon, UnmaximizeIcon } from "./HeaderIcons";
import { CloseTabIcon } from "./CloseTabIcon";
import { FileTypeIcon } from "./FileTypeIcon";
import { PanelKindIcon } from "./PanelKindIcon";
import { PanelToggleMenu } from "./PanelToggleMenu";
import { Tooltip } from "./Tooltip";
import "../styles/DesktopPanelTabs.css";

export interface DesktopPanelTabsProps {
  /** Open panel tabs, in tab order (multi-instance kinds may repeat). */
  tabs: PanelTab[];
  /** Currently active tab id (null = no tab open — the slot is hidden anyway). */
  activeTabId: string | null;
  /** Panels unavailable right now (e.g. diff/terminal without a workdir). */
  disabled: DesktopPanelKind[];
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  /** Right-click menu on a tab (browser-tab semantics): close every other tab,
   *  the tabs to its right, or the whole bar. The file panel's open files are
   *  first-level tabs now, so their 关闭其他 / 关闭右侧 / 全部关闭 live here
   *  (spec desktop-file-panel.md「文件以一级 Tab 排列」场景 11). */
  onCloseOthers: (tabId: string) => void;
  onCloseRight: (tabId: string) => void;
  onCloseAll: () => void;
  /** "＋" menu item click: add a fresh preview tab or activate the file **list**
   *  tab; single-instance kinds open-or-activate (the menu does not list open
   *  kinds). Returns false when space is refused and nothing was opened. */
  onAdd: (kind: DesktopPanelKind) => boolean;
  /** Session workdir: file tab labels take their same-name suffix and hover
   *  title (relative path) from it. */
  workdir?: string;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
}

/** 右键菜单在视口边上的最小留白。 */
const MENU_VIEWPORT_MARGIN = 8;

/**
 * 把点出来的菜单塞进视口：默认落在指针右下方，右侧/下方放不下就翻到指针
 * 另一侧，最后再夹一次边保证不出界（窗口比菜单还窄时优先保住左上留白）。
 */
function clampMenuPosition(
  point: { x: number; y: number },
  size: { width: number; height: number },
): { left: number; top: number } {
  const maxLeft = window.innerWidth - size.width - MENU_VIEWPORT_MARGIN;
  const maxTop = window.innerHeight - size.height - MENU_VIEWPORT_MARGIN;
  let left = point.x;
  let top = point.y;
  if (left > maxLeft) left = point.x - size.width;
  if (top > maxTop) top = point.y - size.height;
  return {
    left: Math.max(MENU_VIEWPORT_MARGIN, Math.min(left, maxLeft)),
    top: Math.max(MENU_VIEWPORT_MARGIN, Math.min(top, maxTop)),
  };
}

/** 面板类型图标统一走 PanelKindIcon（Figma Component 12 · 13561:39702）。 */

/** 「＋」=「功能」icon-button 添加变体官方矢量（Figma 13383:21135，
 *  13×12 viewBox 圆头实心加号，原 fill #565A60 → currentColor 随两主题）。 */
const AddTabGlyph: React.FC = () => (
  <svg width="13" height="12" viewBox="0 0 13 12" aria-hidden>
    <path
      d="M6.01572 0C6.38682 8.49952e-06 6.6875 0.300975 6.68774 0.672025V5.34374H11.3437C11.7148 5.34396 12.0157 5.64465 12.0157 6.01577C12.0157 6.38689 11.7148 6.68757 11.3437 6.68779H6.68774V11.3279C6.68754 11.699 6.38684 11.9999 6.01572 11.9999C5.64459 11.9999 5.3439 11.699 5.34369 11.3279V6.68779H0.672025C0.300956 6.68757 1.62222e-08 6.38689 0 6.01577C8.48392e-06 5.64465 0.300961 5.34396 0.672025 5.34374H5.34369V0.672025C5.34393 0.30097 5.64461 0 6.01572 0Z"
      fill="currentColor"
    />
  </svg>
);

/** 「×」字形已提到 `CloseTabIcon`（1029 评论第五批要求各处关闭图标的字形一致
 *  ⇒ 同一份官方矢量共用，本处渲染结果逐像素不变）。 */

/** Short per-instance tab label: the guest page title for preview (regular
 *  browser semantics — the tab shows what the page is called, not its URL),
 *  the **file name** for a file tab (plus the shortest directory suffix when
 *  two open files share a name), 「文件」 for the one file **list** tab, the
 *  mod's own title for mod panes, and the panel name for the rest. */
function tabLabel(
  tab: PanelTab,
  fileLabels: Map<string, FileTabLabel>,
): string {
  if (tab.kind === "preview") {
    if (tab.previewTitle) return tab.previewTitle;
    if (!tab.previewUrl) return "新预览";
    try {
      const u = new URL(tab.previewUrl);
      const path = u.pathname === "/" ? "" : u.pathname;
      return `${u.host}${path}`;
    } catch {
      return tab.previewUrl;
    }
  }
  // mod 面板与预览同理是 per-instance 的：tab 显示插件自己起的标题
  // （`$.ui.open({ title })`），拿不到才退回类名。
  if (tab.kind === "mod") return tab.modTitle || PANEL_LABELS.mod;
  if (tab.kind === "file") {
    const file = fileOf(tab);
    if (!file) return PANEL_LABELS.file;
    const label = fileLabels.get(file.path);
    const name = label?.name ?? file.path;
    return label?.suffix ? `${name} ${label.suffix}` : name;
  }
  return PANEL_LABELS[tab.kind];
}

/**
 * Tab strip above the desktop panel slot (browser-style tabs, spec「面板 tab
 * 化」): one pill tab per open panel instance (icon + label + ×), a "＋" button
 * that opens the panel-type menu, and the fullscreen action on the right.
 * Clicking a tab switches the active panel; inactive tabs stay mounted
 * (display:none) so preview guests / terminal PTYs survive switching. Closing
 * a tab destroys that instance (browser-tab semantics).
 */
export const DesktopPanelTabs: React.FC<DesktopPanelTabsProps> = ({
  tabs,
  activeTabId,
  disabled,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseRight,
  onCloseAll,
  onAdd,
  workdir,
  fullscreen,
  onToggleFullscreen,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  // 标签右键菜单（浏览器语义）。坐标与「更多」菜单同一套：portal + fixed，
  // 指针贴视口右缘/下缘放不下时先翻转再夹边，任何情况下不出视口。
  const [ctxMenu, setCtxMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
  } | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  // 标签文案：文件名 + 同名后缀（spec 场景 4）。整个 tab 栏的路径一起算 ——
  // 后缀只跟「别的同名文件」比较，单看一个 tab 算不出来。
  const fileLabels = useMemo(
    () =>
      fileTabLabels(
        tabs.flatMap((t) => {
          const file = fileOf(t);
          return file ? [file.path] : [];
        }),
        workdir,
      ),
    [tabs, workdir],
  );
  // 先按点击点渲染，量到真实尺寸后在 paint 之前翻转/夹边 —— 不会看到「先弹错
  // 位置再跳过去」。
  useLayoutEffect(() => {
    if (!ctxMenu || !ctxMenuRef.current) return;
    const rect = ctxMenuRef.current.getBoundingClientRect();
    setCtxMenuPos(
      clampMenuPosition(
        { x: ctxMenu.x, y: ctxMenu.y },
        { width: rect.width, height: rect.height },
      ),
    );
  }, [ctxMenu]);
  // Menu anchor: the "＋" button trails the last tab while they fit, and is
  // pinned OUTSIDE the scrollable strip (right of it) once the tabs overflow
  // (pinned=true). The menu is left-aligned to whichever button is live and
  // clamped so a right-edge button never pushes the dropdown out. Measured on
  // every open — tabs shift width.
  const [menuLeft, setMenuLeft] = useState(0);
  // true = tabs no longer fit in the strip → "＋" renders pinned next to the
  // fullscreen action; false = it stays inline after the last tab. Measured
  // against tabs+gap+button width (never the current mode's strip width, so
  // the decision can't flap when the button moves between the two spots).
  const [pinned, setPinned] = useState(false);
  const inlineAddRef = useRef<HTMLButtonElement>(null);
  const pinnedAddRef = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const tabsBoxRef = useRef<HTMLDivElement>(null);

  // Re-measure whenever tabs change or the strip resizes: tabs may grow/shrink
  // (labels, closes) without the container changing size.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const measure = () => {
      const tabEls = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-panel-tab]"),
      );
      const tabsTotal = tabEls.reduce((s, t) => s + t.offsetWidth, 0);
      // strip gap 8 between tabs + (8 gap + 24 button) needed after the last
      // tab for the inline "＋" to fit without overflowing.
      const needed = tabsTotal + Math.max(0, tabEls.length - 1) * 8 + 32;
      const next = needed > strip.clientWidth + 1;
      setPinned((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(strip);
    strip
      .querySelectorAll<HTMLElement>("[data-panel-tab]")
      .forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [tabs]);

  const toggleAddMenu = () => {
    if (!menuOpen) {
      // Multi-instance kinds can always add another tab, so the menu always
      // has an entry — no "all kinds are open" guard here.
      const btn = pinned ? pinnedAddRef.current : inlineAddRef.current;
      const box = tabsBoxRef.current;
      if (btn && box) {
        const btnRect = btn.getBoundingClientRect();
        const boxRect = box.getBoundingClientRect();
        const MENU_WIDTH = 200;
        // Left-align to the button; clamp so a button near the right edge
        // (pinned on overflow) never pushes the menu out of the tab bar.
        const left = Math.min(
          Math.max(0, btnRect.left - boxRect.left),
          Math.max(0, boxRect.width - MENU_WIDTH - 4),
        );
        setMenuLeft(left);
      }
    }
    setMenuOpen((v) => !v);
  };

  // Arrow keys move focus among the tabs (roving tabindex).
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const tabs = Array.from(
      stripRef.current?.querySelectorAll<HTMLElement>("[data-panel-tab]") ?? [],
    );
    if (tabs.length === 0) return;
    const cur = tabs.findIndex((t) => t.tabIndex === 0);
    const i = cur === -1 ? 0 : cur;
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % tabs.length
        : (i - 1 + tabs.length) % tabs.length;
    tabs[next].focus();
    e.preventDefault();
  };

  // Browser tab semantics: keep the active tab reachable. A freshly added tab
  // always sits at the end and is active — scroll the strip fully right so BOTH
  // it and the trailing "＋" are fully visible (the strip's scrollbar is
  // hidden, so without this the newest tab would be clipped and look covered
  // by the add button). Activating an older tab scrolls it into view instead.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || tabs.length === 0) return;
    if (activeTabId === tabs[tabs.length - 1].id) {
      strip.scrollLeft = strip.scrollWidth;
    } else {
      strip
        .querySelector('[data-panel-tab][aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTabId, tabs]);

  return (
    <div
      ref={tabsBoxRef}
      className="desktop-panel-tabs"
      data-testid="desktop-panel-tabs"
    >
      <div
        ref={stripRef}
        className="desktop-panel-tabs-strip"
        role="tablist"
        aria-label="面板"
        onKeyDown={handleKeyDown}
      >
        {tabs.map((tab) => {
          const { id, kind } = tab;
          const isActive = activeTabId === id;
          const label = tabLabel(tab, fileLabels);
          // 文件 tab：图标与名字都按文件来（清单 tab 的 file 是空的，仍走面板
          // 类型图标 + 面板名）。
          const file = fileOf(tab);
          const fileLabel = file ? fileLabels.get(file.path) : undefined;
          return (
            <div
              key={id}
              data-panel-tab
              role="tab"
              aria-selected={isActive}
              aria-label={label}
              data-kind={kind}
              data-file-path={file?.path}
              data-testid={`panel-tab-${id}`}
              className={`desktop-panel-tab${isActive ? " active" : ""}${
                file?.deleted ? " desktop-panel-tab--deleted" : ""
              }`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onActivate(id)}
              onContextMenu={(event) => {
                event.preventDefault();
                setCtxMenu({ tabId: id, x: event.clientX, y: event.clientY });
                setCtxMenuPos({ left: event.clientX, top: event.clientY });
              }}
              title={fileLabel?.relativePath ?? label}
            >
              {file ? (
                // 文件 tab 用按扩展名解析的类型图标（与面板目录树同一颗）。
                <FileTypeIcon
                  fileName={fileLabel?.name ?? file.path}
                  size={16}
                  className="desktop-panel-tab-icon"
                />
              ) : (
                <PanelKindIcon
                  kind={kind}
                  size={16}
                  className="desktop-panel-tab-icon"
                />
              )}
              <span className="desktop-panel-tab-label">
                <span className="desktop-panel-tab-name">
                  {fileLabel?.name ?? label}
                </span>
                {fileLabel?.suffix && (
                  <span className="file-tab-name-suffix">
                    <span className="file-tab-name-sep">, </span>
                    {fileLabel.suffix}
                  </span>
                )}
              </span>
              {file?.deleted && (
                <span className="file-tab-deleted-tag">已删除</span>
              )}
              <button
                className="preview-tab-close"
                title={`关闭${label}`}
                aria-label={`关闭${label}`}
                data-testid={`panel-tab-close-${id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(id);
                }}
              >
                <CloseTabIcon />
              </button>
            </div>
          );
        })}
        {/* "＋" trails the last tab while they fit (browser tab-bar semantics).
            The moment they overflow it moves OUTSIDE the strip, pinned next to
            the fullscreen action below, so it never scrolls out of view. The
            switch is measured in useLayoutEffect (pinned state) — no JS scroll
            bookkeeping, and the strip scrolls tabs independently either way. */}
        {/* 1009 评论（同族收齐）：页签条上的两颗动作按钮（「＋」新建面板、全屏）
            从原生 `title` 换成自绘气泡，文案原样搬进气泡、`title` 移除
            （`aria-label` 本来就有同文案，这里是「气泡 = 同一句话」）。
            ⚠️ 页签本体（`title={label}`）与页签关闭按钮（`title="关闭…"`）**故意不动**：
            关闭按钮在页签内部，两者都包 `Tooltip` 时鼠标落在关闭按钮上会
            **同时**触发外层与内层两个气泡（`Tooltip` 靠包裹层自己的 mouseenter /
            mouseleave 工作，内层并不算离开外层）。要收这一对得先决定
            「悬停关闭按钮时只出哪一个气泡」，故留给她点名。 */}
        {/* 1030 评论：「＋」的气泡只在**键盘**聚焦时随 focus 出现
            （`keyboardFocusOnly`）。菜单项一激活，`useRovingMenu.closeReturningFocus`
            就把焦点送回这颗按钮，鼠标用户会看到一个悬在菜单原位、指针压根没进去过的
            气泡——没有 mouseleave 能收它，只有再点别处失焦才消失。悬停路径不变。 */}
        {!pinned && (
          <Tooltip text="新建面板" position="bottom" keyboardFocusOnly>
            <button
              ref={inlineAddRef}
              className="desktop-panel-tabs-add"
              aria-label="新建面板"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid="panel-tabs-add"
              onClick={toggleAddMenu}
            >
              <AddTabGlyph />
            </button>
          </Tooltip>
        )}
      </div>
      {pinned && (
        <Tooltip text="新建面板" position="bottom" keyboardFocusOnly>
          <button
            ref={pinnedAddRef}
            className="desktop-panel-tabs-add"
            aria-label="新建面板"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid="panel-tabs-add"
            onClick={toggleAddMenu}
          >
            <AddTabGlyph />
          </button>
        </Tooltip>
      )}
      <div className="desktop-panel-tabs-actions">
        <Tooltip text={fullscreen ? "退出全屏" : "全屏"} position="bottom">
          <button
            className="preview-pane-button"
            aria-label={fullscreen ? "退出全屏" : "全屏"}
            aria-pressed={fullscreen}
            data-testid="panel-fullscreen"
            onClick={onToggleFullscreen}
          >
            {fullscreen ? (
              <UnmaximizeIcon className="desktop-panel-tabs-action-icon" />
            ) : (
              <MaximizeIcon className="desktop-panel-tabs-action-icon" />
            )}
          </button>
        </Tooltip>
      </div>
      {menuOpen && (
        <PanelToggleMenu
          // Tab-bar "＋" 是「新建/打开」操作菜单，不是面板勾选菜单：
          // checklist=false → 所有项一律无 checkbox 勾、无 active 选中底，
          // aria 走 plain menuitem；showChecked=false → 只列还没开的面板
          // （已开的单实例种类点了只会切过去，没有激活态时更是零反应），
          // 预览不受影响（每次点都新开一个 tab）。
          checklist={false}
          showChecked={false}
          checked={Array.from(
            new Set(
              tabs
                .map((t) => t.kind)
                .filter((k) => k !== "preview" && k !== "file"),
            ),
          )}
          onToggle={onAdd}
          disabled={disabled}
          closeOnActivate
          onClose={() => setMenuOpen(false)}
          triggerRef={pinned ? pinnedAddRef : inlineAddRef}
          className="panel-toggle-menu--tabs"
          style={{ left: menuLeft }}
        />
      )}
      {ctxMenu &&
        ctxMenuPos &&
        createPortal(
          // 坐标基准必须与坐标系一致：clientX/clientY 是视口坐标，菜单挂到
          // body 上用 position: fixed（标签条会裁掉子元素，见「更多」菜单的同一
          // 套注释）。
          <div
            ref={ctxMenuRef}
            className="file-tab-menu"
            data-testid="panel-tab-menu"
            role="menu"
            style={{
              position: "fixed",
              left: ctxMenuPos.left,
              top: ctxMenuPos.top,
            }}
          >
            {(
              [
                ["关闭", onClose],
                ["关闭其他", onCloseOthers],
                ["关闭右侧", onCloseRight],
                ["全部关闭", onCloseAll],
              ] as Array<[string, (tabId: string) => void]>
            ).map(([itemLabel, action]) => (
              <button
                key={itemLabel}
                type="button"
                role="menuitem"
                className="file-tab-menu-item"
                data-testid="panel-tab-menu-item"
                onClick={() => {
                  const tabId = ctxMenu.tabId;
                  setCtxMenu(null);
                  action(tabId);
                }}
              >
                {itemLabel}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
};

export default DesktopPanelTabs;
