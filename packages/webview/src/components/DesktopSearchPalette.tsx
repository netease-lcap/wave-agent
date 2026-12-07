import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopSessionEntry, DesktopSessionGroup } from "../types";
import {
  matchDesktopActions,
  type DesktopAction,
} from "../utils/desktopActions";
import { splitWorkdir } from "../utils/workdirPath";
import {
  ArtifactsIcon,
  ContextDirectoryIcon,
  NewSessionIcon,
  SearchIcon,
  SettingsGlobalIcon,
  SidebarExpandIcon,
  SlashBoxIcon,
  SettingsHooksIcon,
  SettingsMcpIcon,
  SettingsPersonalizationIcon,
  SettingsPluginsIcon,
  SettingsProjectIcon,
  SettingsRemoteControlIcon,
  SettingsSkillsIcon,
  SettingsSubagentsIcon,
} from "./HeaderIcons";
import "../styles/DesktopSearchPalette.css";

export interface DesktopSearchPaletteProps {
  open: boolean;
  onClose: () => void;
  /** 宿主推送的会话树（含标题覆盖），来自 DesktopShell 的 host.sessionTree */
  sessionTree: DesktopSessionGroup[];
  actions: DesktopAction[];
  onRunAction: (action: DesktopAction) => void;
  onSelectSession: (workdir: string, sessionId: string) => void;
}

/** 空查询时「对话」组只列最近活动的这么多条（spec 场景 3「若干个对话」）。 */
const RECENT_SESSION_LIMIT = 8;

const ICON_CLASS = "desktop-search-palette-icon";
const LIST_ID = "desktop-search-palette-list";

type PaletteIcon = React.ComponentType<{ className?: string }>;

/** 操作行的图标：导航类各一颗，设置类按落到的导航分组挑（spec「图标」表）。 */
const iconForAction = (action: DesktopAction): PaletteIcon => {
  const target = action.target;
  switch (target.kind) {
    case "newSession":
      return NewSessionIcon;
    case "pluginMarket":
      return SettingsPluginsIcon;
    case "artifacts":
      return ArtifactsIcon;
    case "focusSidebar":
      return SidebarExpandIcon;
    case "focusComposer":
      return SlashBoxIcon;
    case "settings":
      switch (target.nav) {
        case "global":
          return SettingsGlobalIcon;
        case "personalization":
          return SettingsPersonalizationIcon;
        case "remoteControl":
          return SettingsRemoteControlIcon;
        case "project":
          return SettingsProjectIcon;
        case "plugins":
          return SettingsPluginsIcon;
        case "skills":
          return SettingsSkillsIcon;
        case "subagents":
          return SettingsSubagentsIcon;
        case "hooks":
          return SettingsHooksIcon;
        case "mcp":
          return SettingsMcpIcon;
      }
  }
};

/** 会话的显示名：标题还没生成时与左栏一致显示「新对话」（宿主会真的下发空串）。 */
const sessionLabel = (session: DesktopSessionEntry): string =>
  session.title || "新对话";

/** 把关键词的每一处命中包进 `<mark>`（大小写不敏感，子串）。 */
const highlightMatch = (text: string, query: string): React.ReactNode => {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let pos = 0;
  let key = 0;
  let idx = lower.indexOf(needle, pos);
  while (idx >= 0) {
    if (idx > pos) parts.push(text.slice(pos, idx));
    parts.push(
      <mark key={key++} className="desktop-search-palette-mark">
        {text.slice(idx, idx + needle.length)}
      </mark>,
    );
    pos = idx + needle.length;
    idx = lower.indexOf(needle, pos);
  }
  // 一处都没命中：原样返回，别把一个空数组当内容塞进 <span>。
  if (pos === 0) return text;
  if (pos < text.length) parts.push(text.slice(pos));
  return parts;
};

interface ActionRow {
  kind: "action";
  id: string;
  action: DesktopAction;
}

interface SessionRow {
  kind: "session";
  id: string;
  workdir: string;
  /** 副标题：本地分组只有目录名，远端分组带上宿主名（两台机器可以有同一路径，只给目录名会撞成两行一样的结果） */
  subtitle: string;
  session: DesktopSessionEntry;
}

type PaletteRow = ActionRow | SessionRow;

const optionId = (index: number) => `desktop-search-palette-option-${index}`;

/**
 * 桌面端 ⌘K 搜索面板（spec desktop/desktop-search-palette.md）。
 *
 * 一个输入框同时搜两类东西：操作（来自宿主传进来的统一注册表）与对话（按标题
 * 或所在工作目录的目录名命中）。结果分「操作」「对话」两组，键盘在两份结果拼成
 * 的**一条**序列上连续移动，所以跨组不会停住。
 *
 * 组件只管展示与键盘：执行什么、面板开合、会话怎么切都由宿主决定 —— 选中的
 * 那一项交给 `onRunAction` / `onSelectSession`，随后调 `onClose()` 收起面板
 * （spec「执行当前选中项，面板关闭」）。
 */
const SearchPalette: React.FC<DesktopSearchPaletteProps> = ({
  onClose,
  sessionTree,
  actions,
  onRunAction,
  onSelectSession,
}) => {
  const [query, setQuery] = useState("");
  // 选中下标与它当时对应的关键词记在一起：关键词一变（结果也变了）就由派生值
  // 回到第一条，而不是在 effect 里 setState 回填旧下标（那会先按旧下标画一帧）。
  const [nav, setNav] = useState<{ index: number; query: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 面板每次打开都是一个新挂载（外层组件在 open=false 时返回 null），所以焦点
  // 只需要在挂载时给一次；卸载时再还回去（spec 故事 3 场景 2）—— 模态浮层一撤，
  // 浏览器只会把焦点丢给 body，用户正在打的草稿就再也接不上了。打开前聚焦的元素
  // 可能已经被卸载（面板里换了对话会换掉整棵 DOM），所以要 contain 复核一次。
  useEffect(() => {
    const previous = document.activeElement;
    inputRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && document.contains(previous)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  /** 全部会话摊平后按最近活动倒序 —— 两组结果共用这一个排序口径。 */
  const allSessions = useMemo(
    () =>
      sessionTree
        .flatMap((group) => {
          // 目录名走共用的 splitWorkdir：盘根（`C:\`）是它专门处理过的例外，
          // 自己按分隔符切会把盘根显示成 `C:`。
          const dirName = splitWorkdir(group.workdir).name;
          const host =
            group.host === "local" ? "" : (group.hostLabel ?? group.host);
          return group.sessions.map((session) => ({
            session,
            workdir: group.workdir,
            // 远端会话的副标题带上宿主名：两台机器可以有同一个路径，只给目录名
            // 的话两行结果完全一样，按机器名也搜不到。
            subtitle: host === "" ? dirName : `${host} · ${dirName}`,
          }));
        })
        .sort((a, b) => b.session.lastActiveAt - a.session.lastActiveAt),
    [sessionTree],
  );

  const needle = query.trim().toLowerCase();

  const actionRows: ActionRow[] = useMemo(
    () =>
      matchDesktopActions(actions, query).map((action) => ({
        kind: "action" as const,
        id: `action:${action.key}`,
        action,
      })),
    [actions, query],
  );

  const sessionRows: SessionRow[] = useMemo(() => {
    const matched = needle
      ? allSessions.filter(
          ({ session, subtitle }) =>
            // 匹配和显示用同一个名字：「新对话」这条兜底也要能搜到。
            sessionLabel(session).toLowerCase().includes(needle) ||
            subtitle.toLowerCase().includes(needle),
        )
      : // 空查询：不带关键词时只列最近活动的若干个，不是不限量。
        allSessions.slice(0, RECENT_SESSION_LIMIT);
    return matched.map(({ session, workdir, subtitle }) => ({
      kind: "session" as const,
      id: `session:${workdir}:${session.sessionId}`,
      workdir,
      subtitle,
      session,
    }));
  }, [allSessions, needle]);

  const rows: PaletteRow[] = useMemo(
    () => [...actionRows, ...sessionRows],
    [actionRows, sessionRows],
  );

  const selectedIndex =
    nav && nav.query === query ? Math.min(nav.index, rows.length - 1) : 0;
  const selectedRow: PaletteRow | undefined =
    selectedIndex >= 0 ? rows[selectedIndex] : undefined;

  // 选中项与结果区的滚动位置对齐（结果区是唯一的滚动区）。
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (!nav || nav.query !== query) {
      // 关键词变了 ⇒ 选中项由派生值回到第 0 行，结果区必须跟着回顶：否则高亮
      // 留在视口之外，回车执行的是用户屏幕上看不见的那一行。
      list.scrollTop = 0;
      return;
    }
    const el = list.querySelector('[aria-selected="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [nav, query, rows]);

  const moveTo = (index: number) => {
    if (rows.length === 0) return;
    setNav({ index: Math.max(0, Math.min(index, rows.length - 1)), query });
  };

  const runRow = (row: PaletteRow | undefined) => {
    // 没有任何结果（或选中项已被新关键词挤掉）时回车不产生任何动作。
    if (!row) return;
    if (row.kind === "action") onRunAction(row.action);
    else onSelectSession(row.workdir, row.session.sessionId);
    onClose();
  };

  /** 面板自己处理的键：↑↓/Home/End 移动、Enter 执行当前项、Esc 关闭。 */
  const handleKey = (event: KeyboardEvent) => {
    switch (event.key) {
      case "ArrowDown":
        moveTo(selectedIndex + 1);
        break;
      case "ArrowUp":
        moveTo(selectedIndex - 1);
        break;
      case "Home":
        moveTo(0);
        break;
      case "End":
        moveTo(rows.length - 1);
        break;
      case "Enter":
        runRow(selectedRow);
        break;
      case "Escape":
        onClose();
        break;
      default:
        return;
    }
    // 面板是模态：自己处理掉的键既不给浏览器默认行为，也不许继续冒泡到 window
    // 上别人的监听器 —— 底下挂着的 ConfirmationDialog 把 Esc 读成「拒绝这个工具
    // 调用」，ConfirmDialog 把 Enter 读成「确认删除」，冒过去就成了误操作。
    event.preventDefault();
    event.stopPropagation();
  };

  // 键盘一律在 window 的**捕获期**接管，而不是挂在图层元素上：
  //  ① 焦点被别处抢走时面板照样收得到键（会话内查找条、点分组标题后焦点落到
  //     body、Tab 出界）—— spec 故事 3 场景 7 要求模态之下的界面不响应键盘；
  //  ② 捕获期先于其它 window 监听器，上面的 stopPropagation 才拦得住它们。
  // 最新一份 handler 走 ref：监听器只装一次，不用每敲一个字重挂。
  const keyHandlerRef = useRef(handleKey);
  keyHandlerRef.current = handleKey;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 输入法组合期（选词、上屏）的键归候选框：那时的 Enter 是上屏，不是执行。
      if (event.isComposing || event.keyCode === 229) return;
      // Tab 圈在输入框里 —— 整颗面板只有它是可聚焦元素。
      if (event.key === "Tab") {
        event.preventDefault();
        inputRef.current?.focus();
        return;
      }
      // 面板开着时 ⌘/Ctrl+F 会唤出被遮住的会话内查找条并把焦点抢走，一并吞掉。
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      keyHandlerRef.current(event);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const renderRow = (row: PaletteRow, index: number) => {
    const selected = index === selectedIndex;
    const Icon =
      row.kind === "action" ? iconForAction(row.action) : ContextDirectoryIcon;
    const label =
      row.kind === "action" ? row.action.label : sessionLabel(row.session);
    const subtitle =
      row.kind === "action" ? row.action.groupLabel : row.subtitle;
    return (
      <div
        key={row.id}
        id={optionId(index)}
        // 行不可聚焦：焦点始终留在输入框里，选中项靠 aria-activedescendant 传达。
        className={`desktop-search-palette-row${selected ? " is-selected" : ""}`}
        data-testid="desktop-search-palette-row"
        {...(row.kind === "action"
          ? { "data-action-key": row.action.key }
          : { "data-session-id": row.session.sessionId })}
        role="option"
        aria-selected={selected}
        // 鼠标移入即同步选中项：hover 与键盘选中是同一套视觉，不同步的话
        // 回车会执行到另一行。
        onMouseEnter={() => setNav({ index, query })}
        onClick={() => runRow(row)}
      >
        <Icon className={ICON_CLASS} />
        <span className="desktop-search-palette-label">
          {highlightMatch(label, query)}
        </span>
        {subtitle !== "" && (
          <span
            className="desktop-search-palette-subtitle"
            data-testid="desktop-search-palette-subtitle"
          >
            {highlightMatch(subtitle, query)}
          </span>
        )}
      </div>
    );
  };

  return (
    <div
      className="desktop-search-palette-layer"
      data-testid="desktop-search-palette"
      // 只有点在遮罩本身上才关；点面板内部不冒泡成「点外部」。
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="desktop-search-palette"
        role="dialog"
        aria-modal="true"
        aria-label="搜索操作与对话"
      >
        <div className="desktop-search-palette-field">
          <SearchIcon className="desktop-search-palette-field-icon" />
          <input
            ref={inputRef}
            type="text"
            className="desktop-search-palette-input"
            data-testid="desktop-search-palette-input"
            placeholder="搜索操作或对话"
            aria-label="搜索操作或对话"
            role="combobox"
            aria-expanded="true"
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-activedescendant={
              selectedRow ? optionId(selectedIndex) : undefined
            }
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setNav(null);
            }}
          />
        </div>
        <div className="desktop-search-palette-results" ref={listRef}>
          {rows.length === 0 ? (
            <div
              className="desktop-search-palette-empty"
              data-testid="desktop-search-palette-empty"
            >
              没有匹配的对话或操作
            </div>
          ) : (
            <div
              className="desktop-search-palette-list"
              id={LIST_ID}
              role="listbox"
              aria-label="搜索结果"
            >
              {actionRows.length > 0 && (
                <div role="group" aria-label="操作">
                  <div
                    className="desktop-search-palette-group"
                    data-testid="desktop-search-palette-group-action"
                  >
                    操作
                  </div>
                  {actionRows.map((row, index) => renderRow(row, index))}
                </div>
              )}
              {sessionRows.length > 0 && (
                <div role="group" aria-label="对话">
                  <div
                    className="desktop-search-palette-group"
                    data-testid="desktop-search-palette-group-session"
                  >
                    对话
                  </div>
                  {sessionRows.map((row, index) =>
                    renderRow(row, actionRows.length + index),
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * 关闭时渲染空：`open=false` 既不挂面板，也不留任何空壳（成本为零）。
 * 搜索词、选中项这些内部状态随之整份丢弃，下次打开从空查询重新开始
 * （spec 场景 1「输入框已获得焦点、内容为空」）。
 */
export const DesktopSearchPalette: React.FC<DesktopSearchPaletteProps> = (
  props,
) => (props.open ? <SearchPalette {...props} /> : null);

export default DesktopSearchPalette;
