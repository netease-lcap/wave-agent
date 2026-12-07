import React, { useState, useRef, useEffect, useMemo, RefObject } from "react";
import { Tooltip } from "./Tooltip";
import { ChevronIcon } from "./ChevronIcon";
import { FolderIcon } from "./FolderIcon";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionRenameDialog } from "./SessionRenameDialog";
import { SidebarSessionSearch } from "./SidebarSessionSearch";
import { AccountCard, type AccountCardAccount } from "./AccountCard";
import { CodewaveLogo } from "./CodewaveLogo";
import {
  NewSessionIcon,
  PlusIcon,
  CollapseIcon,
  MoreIcon,
  QueueTrashIcon,
  QueueEditIcon,
  SplitIcon,
  LoadingRingIcon,
  SettingsPluginsIcon,
  ArtifactsIcon,
  StatusDotIcon,
} from "./HeaderIcons";
import { useRovingMenu } from "../utils/useRovingMenu";
import { useClickOutside } from "../utils/useClickOutside";
import { useAnchoredMenuStyle } from "../utils/anchoredMenu";
import { resolveCredentialKind } from "../utils/credential";
import { useHostMessage } from "../utils/useHostMessage";
import type { SessionContentMatch } from "wave-webview-fixtures";
import {
  worktreeDeleteWarning,
  WORKTREE_DELETE_CHECKING,
} from "../utils/worktreeDeleteWarning";
import { isMacHiddenTitlebar } from "../utils/platform";
import {
  EMPTY_SESSION_FILTER,
  filterSessionTree,
  isSessionFilterActive,
  type SessionFilterState,
} from "../utils/sessionFilter";
import { useDesktopChrome } from "./DesktopChromeContext";
import type {
  DesktopSessionGroup,
  DesktopSessionEntry,
  RenameSessionHandler,
} from "../types";
import "../styles/DesktopApp.css";

/** dataTransfer MIME carrying { workdir, sessionId } while a sidebar session drags. */
export const SESSION_DRAG_MIME = "application/x-wave-session";

/**
 * How long the delete dialog waits for the host's worktree-changes reply before
 * giving up and falling back to the generic warning. The check runs `git status`
 * inside the worktree; on a remote/SSH session it travels through the host, so a
 * normal slow response can take a few seconds. The budget must stay comfortably
 * above that: falling back late is merely a less precise warning, whereas
 * timing out a valid-but-slow reply would mislabel the check as failed. 8s
 * covers the round trip with headroom while still rescuing the dialog from a
 * wedged host in bounded time.
 */
export const WORKTREE_CHANGES_TIMEOUT_MS = 8000;

/**
 * 正文搜索的关键词下限与防抖（spec desktop-sessions.md「侧栏会话内容搜索」场景
 * 1）。单字符几乎命中每一条会话，扫一遍全部转录只为给出一屏无用的结果；300ms
 * 让「边打字边扫盘」变成「停下才扫」。
 */
export const CONTENT_SEARCH_MIN_CHARS = 2;
export const CONTENT_SEARCH_DEBOUNCE_MS = 300;

/** 「内容命中」区要渲染的东西（spec 场景 5/6/8），渲染期由回包派生，不单独存。 */
interface ContentSearchState {
  matches: SessionContentMatch[];
  searching: boolean;
  /** 搜索失败（宿主从没回包 / 读了盘但整次失败）——显示「重试」，不显示「无结果」。 */
  failed: boolean;
  /** 触顶（会话数或片段数上限）时提示「结果过多」。 */
  truncated: boolean;
}

/**
 * 宿主回过的那一份结果，连同它属于「哪个关键词 + 哪一组会话」。
 *
 * 这份身份就是「搜索中」的判据：这个词在这组会话上还没有回包 ⇒ 正在搜索。用
 * 身份而不是一个布尔标志，effect 里就不必再同步 setState 去「先切到搜索中」。
 */
interface ContentSearchResult extends Omit<ContentSearchState, "searching"> {
  query: string;
  sessionKey: string;
}

/**
 * 由「最后一次回包」派生这一帧显示的东西。关键词变了或会话集合变了，那份回包即
 * 过期：命中数据只当底片留着（改词时界面本来就是「正在搜索」，看不见它），状态
 * 一律回到 searching，失败态也不带过来。
 */
function deriveContentSearch(
  result: ContentSearchResult | null,
  query: string,
  sessionKey: string,
): ContentSearchState {
  const sameQuery = result !== null && result.query === query;
  const settled = sameQuery && result.sessionKey === sessionKey;
  return {
    matches: sameQuery ? result.matches : [],
    truncated: sameQuery ? result.truncated : false,
    searching: !settled,
    failed: settled ? result.failed : false,
  };
}

/** 侧栏会话行状态图标（Figma 13561:39969 icon 集 + 13656:5470 会话行规格）。
 *  状态从标题左侧移到行右端 24 槽：运行中=转圈 loading 环、已完成未读=绿点、
 *  等待确认=琥珀点；hover 时整槽被「⋯」更多按钮覆盖。状态点与远控页会话列表
 *  共用 HeaderIcons.StatusDotIcon（green #16A34A = 已完成未读，打开后消失；
 *  amber #E6A23C = 等待确认）。 */

/** 运行中转圈 loading 环（13576:40802）：共享组件见 HeaderIcons.LoadingRingIcon，
 *  双色走 --loading-ring-*（dark 主题下的对比色见 DesktopApp.css）。 */

/** 项目分组展开/收起 chevron —— 官方 Figma 矢量（13498:16662 up / 13561:39968 right），
 *  展开组显示「v」、收起组显示「>」。路径与「上→下」的 180° 翻转都在 ChevronIcon 里，
 *  文件面板目录树的展开箭头共用同一份矢量（1029 第八轮起两处同源）。 */
const GroupChevron: React.FC<{ expanded: boolean }> = ({ expanded }) => (
  <ChevronIcon expanded={expanded} className="desktop-session-group-chevron" />
);

/** Row menu anchored under a session row's "更多" button (fixed positioning
 *  escapes the sidebar's overflow:hidden). 并排打开 + 重命名 + 删除会话 —
 *  顺序与配色见 spec desktop-sessions.md「会话重命名（侧边栏行内编辑）」场景 1
 *  （重命名夹在中间，且不得用删除项的危险配色）。纵向落点见
 *  「会话行菜单完整可见」：行贴近窗口下缘时整个翻到行上方，绝不越过窗口。 */
const SessionItemMenu: React.FC<{
  anchorRect: DOMRect;
  onSplit: () => void;
  onRename: () => void;
  onDelete: () => void;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}> = ({ anchorRect, onSplit, onRename, onDelete, onClose, triggerRef }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const { getItemProps } = useRovingMenu(menuRef, {
    itemSelector: ".desktop-session-menu-item",
    itemCount: 3,
    triggerRef,
    closeOnActivate: true,
    onRequestClose: onClose,
    onActivate: (i) =>
      i === 0 ? onSplit() : i === 1 ? onRename() : onDelete(),
  });

  // Click-outside close; listener registered one tick later (inside
  // useClickOutside) so the mousedown that just opened the menu is not
  // treated as an outside click.
  useClickOutside({
    refs: [menuRef],
    onClickOutside: onClose,
  });

  const menuWidth = 148;
  // 1123 评论「这个下拉列表和更多图标左对齐」：横向由右对齐触发按钮改成**左对齐**
  // 触发按钮的左沿（`anchorRect` 就是那颗 24×24 的「⋯」按钮盒），菜单从按钮处向右
  // 展开、允许越过侧栏右沿——这是她看图后点的档（候选 A2，左侧对齐按钮盒左沿）。
  // 纵向仍是「下 → 翻上 → 夹取并内部滚动」，横向超出视口右沿时照旧夹回（viewport 兜底）。
  const { style: menuStyle, attachRef: menuAttachRef } = useAnchoredMenuStyle(
    menuRef,
    anchorRect,
    menuWidth,
    "left",
  );
  return (
    <div
      ref={menuAttachRef}
      className="desktop-session-menu"
      role="menu"
      style={menuStyle}
      data-testid="desktop-session-menu"
    >
      <div
        className="desktop-session-menu-item"
        role="menuitem"
        {...getItemProps(0)}
        data-testid="desktop-session-menu-split"
      >
        <SplitIcon className="desktop-session-menu-icon" />
        <span>并排打开</span>
      </div>
      <div
        className="desktop-session-menu-item"
        role="menuitem"
        {...getItemProps(1)}
        data-testid="desktop-session-menu-rename"
      >
        <QueueEditIcon className="desktop-session-menu-icon" />
        <span>重命名</span>
      </div>
      <div
        className="desktop-session-menu-item desktop-session-menu-item--danger"
        role="menuitem"
        {...getItemProps(2)}
        data-testid="desktop-session-menu-delete"
      >
        <QueueTrashIcon className="desktop-session-menu-icon" />
        <span>删除会话</span>
      </div>
    </div>
  );
};

export interface DesktopSidebarProps {
  onNewSession: () => void;
  /** Cmd/Ctrl+Click on the 新对话 button: start the new session in an additional pane. */
  onNewSessionInPane: () => void;
  isStreaming: boolean;
  /** Desktop host: the more menu (settings/enterprise console/login) lives here. */
  onOpenSettings: () => void;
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
  /**
   * Host the focused pane runs on ('local' or an SSH host name). Labels the
   * more menu's 登录/退出登录 entry so it names the auth subject it acts on.
   */
  hostLabel?: string;
  /** Session tree groups, one per recent directory (FR-020). */
  sessionTree: DesktopSessionGroup[];
  /** Active session id — gets the running dot while streaming. */
  currentSessionId?: string;
  /** Sessions shown in panes — those other than currentSessionId get a weak highlight. */
  visibleSessionIds?: string[];
  onSelectSession: (workdir: string, sessionId: string) => void;
  /**
   * 分组标题行尾的「新建对话」（spec desktop-sessions.md「侧栏分组标题上直接
   * 新建对话」）：以该分组的主机 + 目录在当前分屏开始全新会话，不必先点开该目录
   * 下的会话，也不必再经目录选择。不传则不渲染这颗按钮。
   */
  onNewSessionInWorkdir?: (workdir: string, host: string) => void;
  /** Cmd/Ctrl+Click: open the session in an additional pane to the right. */
  onOpenPane: (workdir: string, sessionId: string) => void;
  /** Delete a session from the index (also cleans up worktree if applicable). */
  onDeleteSession: (sessionId: string) => void;
  /**
   * 行内重命名会话（spec desktop-sessions.md「会话重命名（侧边栏行内编辑）」）。
   * 调用方（DesktopApp）负责乐观更新会话树与失败回滚；本组件只提交标题、退出
   * 编辑并展示失败提示。
   */
  onRenameSession?: RenameSessionHandler;
  /**
   * Ask what deleting this worktree session would throw away (uncommitted files
   * and unmerged commits). The host answers with a requestId-matched
   * `desktopWorktreeChanges` message; the delete confirmation stays
   * unconfirmable until it arrives.
   */
  onRequestWorktreeChanges: (sessionId: string, requestId: string) => void;
  /**
   * 会话**正文**搜索（spec desktop-sessions.md「侧栏会话内容搜索」场景 1）。
   * 只传当前树上仍在的本机会话 id：远端转录在远端 daemon 上（场景 10），被
   * 筛/搜掉的会话也不该出现在结果里（场景 7）。回包走 `useHostMessage` 的
   * `desktopSessionContentMatches`，按 requestId 认领。
   */
  onSearchSessionContents: (
    query: string,
    requestId: string,
    sessionIds: string[],
  ) => void;
  /** 插件市场整页（spec ecosystem/plugin.md「插件市场」场景 1/2）：「新对话」下方
   *  的入口，开关语义同创作集入口——未打开则打开，已打开则关闭。 */
  pluginMarketActive?: boolean;
  onTogglePluginMarket?: () => void;
  /** 创作集整页（spec desktop/desktop-artifacts.md）：「插件市场」下方的入口，
   *  开关语义同前两者——未打开则打开，已打开则关闭。 */
  artifactsActive?: boolean;
  onToggleArtifacts?: () => void;
}

/**
 * 命中片段的高亮：`offset`/`length` 是关键词在**片段文本里**的位置（宿主折叠空白
 * 之后重新定位过，见 `sessionContentSearch.ts`）。`length` 为 0 表示关键词跨了换行
 * 折不出来——这时只丢高亮，不丢这一条命中。
 */
const highlightSnippet = (snippet: SessionContentMatch["snippets"][number]) => {
  const { text, offset, length } = snippet;
  if (length <= 0 || offset < 0 || offset + length > text.length) return text;
  return (
    <>
      {text.slice(0, offset)}
      <mark className="desktop-content-hit-mark">
        {text.slice(offset, offset + length)}
      </mark>
      {text.slice(offset + length)}
    </>
  );
};

/** 分组标题只显示目录名（不是完整路径）。两种分隔符都要认：本机直接打开的
 *  目录是系统原生拼写（Windows 反斜杠），而 worktree 会话的 workdir 是
 *  `git worktree list` 输出的仓库根（Windows 上是正斜杠），只按 `/` 切会让
 *  反斜杠那条把整条路径漏到标题里。 */
const dirName = (workdir: string): string =>
  workdir.split(/[\\/]/).filter(Boolean).pop() ?? workdir;

// A group is identified by (host, workdir) — the same directory may exist on
// the local machine and on an SSH host, and those are distinct groups (spec
// docs/specs/desktop/desktop-remote.md 「SSH 远程主机」scenario 9).
const groupKey = (group: DesktopSessionGroup): string =>
  `${group.host}:${group.workdir}`;

const isMacPlatform = (): boolean =>
  typeof navigator !== "undefined" &&
  navigator.platform.toUpperCase().startsWith("MAC");

/**
 * Left rail for the desktop host: app title, "新对话" button, and the session
 * history tree (FR-020) — one collapsible group per recent directory holding up
 * to 5 recent sessions. Clicking a session restores it (switching workdir first
 * when it lives in another directory).
 */
export const DesktopSidebar: React.FC<DesktopSidebarProps> = ({
  onNewSession,
  onNewSessionInPane,
  onNewSessionInWorkdir,
  isStreaming,
  onOpenSettings,
  onOpenEnterpriseConsole,
  onOpenHelpDocs,
  onLogin,
  onLogout,
  account,
  onRestartApp,
  onRefreshAccountUsage,
  hostLabel,
  sessionTree,
  currentSessionId,
  visibleSessionIds,
  onSelectSession,
  onOpenPane,
  onDeleteSession,
  onRenameSession,
  onRequestWorktreeChanges,
  onSearchSessionContents,
  pluginMarketActive = false,
  onTogglePluginMarket,
  artifactsActive = false,
  onToggleArtifacts,
}) => {
  // 「创作集」入口的可见性（spec desktop/desktop-artifacts.md 场景 14）：创作集
  // 是账号级整页，未登录企业账号时入口不出现 —— 判据与账户卡片上的「登录 /
  // 退出登录」按钮同源（去 utils/credential 里归一，不在这里另立一套）。
  // 只配了自定义网关（WAVE_API_KEY）而没登录企业账号时同样不出现：列表接口
  // 要的是账号凭据，进去也只会停在「请先登录」。宿主尚未推送账户快照
  //（account 为 null）时按未登录处理，避免先闪出一个点不开的入口。
  const artifactsEntryVisible =
    resolveCredentialKind(
      account?.credential,
      account?.isAuthenticated === true,
    ) === "sso";
  // 窗口级 chrome 状态（收起/全屏/目录分组折叠）单一权威在
  // DesktopChromeContext —— 任何渲染路径（root 单布局 / DesktopShell）的侧边栏
  // 都同源读取，不再 props 下行。
  const {
    sidebarCollapsed,
    setSidebarCollapsed,
    fullScreen,
    sidebarGroupCollapsed,
    setSidebarGroupCollapsed,
    openSessionFindHit,
  } = useDesktopChrome();
  // Session awaiting delete confirmation; non-null shows the ConfirmDialog.
  // `checking` = worktree session whose loss summary the host is still counting:
  // deleting it would remove the worktree directory and its branch, so the
  // dialog must not confirm before the loss is known.
  const [pendingDelete, setPendingDelete] = useState<{
    sessionId: string;
    title: string;
    description?: string;
    checking?: boolean;
  } | null>(null);
  // Identity of the in-flight worktree-changes query: its requestId, plus the
  // session it describes (a late reply from a previously closed dialog must
  // never describe the current one). The sessionId lives here rather than being
  // read off `pendingDelete` so that attribution holds for a reply arriving in
  // the same task as the request — the handler runs while React still has the
  // previous render's state (null on the first open), so a state read there
  // drops the reply and strands the dialog at "正在检查" until the fallback.
  const worktreeChangesRequestRef = useRef<{
    requestId: number;
    sessionId: string;
  } | null>(null);
  // Guards the worktree-changes check against a host that never answers: without
  // it the dialog would stay "checking" and unconfirmable forever, leaving the
  // session undeletable from the UI. On expiry we fall back to the generic
  // warning (unknown is not clean) and invalidate the request.
  const worktreeChangesTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const clearWorktreeChangesTimeout = () => {
    if (worktreeChangesTimeoutRef.current) {
      clearTimeout(worktreeChangesTimeoutRef.current);
      worktreeChangesTimeoutRef.current = null;
    }
  };
  // Never let an expiry fire against an unmounted component.
  useEffect(() => clearWorktreeChangesTimeout, []);
  // Session whose row menu (并排打开/重命名/删除会话) is open, with the trigger's
  // rect so the fixed-position menu anchors under the button.
  const [openMenuFor, setOpenMenuFor] = useState<{
    sessionId: string;
    rect: DOMRect;
  } | null>(null);
  // 重命名弹窗（spec desktop-sessions.md「会话重命名」）：正在改名的会话 +
  // 打开弹窗时的原标题（保存失败要按它回滚）。列表本身不进 loading/禁用/骨架态。
  const [renameTarget, setRenameTarget] = useState<{
    sessionId: string;
    title: string;
  } | null>(null);

  // 侧栏会话搜索与筛选（spec desktop-sessions.md「侧栏会话搜索与筛选」）：
  // 关键词即时过滤，筛选条件点「确定」后落到 filter 上；两者取交集。
  const [searchQuery, setSearchQuery] = useState("");
  const [sessionFilter, setSessionFilter] =
    useState<SessionFilterState>(EMPTY_SESSION_FILTER);
  const visibleSessionTree = useMemo(
    () => filterSessionTree(sessionTree, searchQuery, sessionFilter),
    [sessionTree, searchQuery, sessionFilter],
  );
  // 只在「搜/筛过」时才提示无命中：不做任何过滤时树里本来就没有会话，那不是
  // 「没找到匹配」。
  const sessionListFiltered =
    searchQuery.trim() !== "" || isSessionFilterActive(sessionFilter);

  // ---- 会话正文搜索（spec desktop-sessions.md「侧栏会话内容搜索」）----------
  // 标题过滤是即时的、本地算；正文搜索要读磁盘上的转录，必须防抖 + 走宿主。
  const contentQuery = searchQuery.trim();
  const contentSearchEnabled = contentQuery.length >= CONTENT_SEARCH_MIN_CHARS;
  // 参与正文搜索的会话：标题/筛选取交集之后仍在树上的本机会话。远端会话的转录
  // 在远端 daemon 上，宿主读不到，因此不参与也不报错（场景 7/10）。
  const contentSessionIds = useMemo(() => {
    const ids: string[] = [];
    for (const group of visibleSessionTree) {
      if (group.host !== "local") continue;
      for (const session of group.sessions) ids.push(session.sessionId);
    }
    return ids;
  }, [visibleSessionTree]);
  // 目录/会话集合变了要重搜，但用 join 出来的字符串当依赖，避免每渲染都换数组
  // 引用导致 effect 空转；请求本身从 ref 取当前值（effect 闭包不重建）。
  const contentSessionKey = contentSessionIds.join("\u0000");
  const contentSessionIdsRef = useRef<string[]>(contentSessionIds);
  contentSessionIdsRef.current = contentSessionIds;

  // **只存回包**：宿主的应答（连同它属于哪个词、哪一组会话）。「正在搜索」不是
  // 一个布尔标志，而是「这个词在这组会话上还没有回包」——渲染期直接派生。于是
  // 关键词一变、防抖那 300ms 里界面就已经是「正在搜索」，不会把上一次关键词的
  // 结果挂在屏幕上（场景 5），也不必在 effect 里 setState。
  const [contentSearchResult, setContentSearchResult] =
    useState<ContentSearchResult | null>(null);
  // 词不够长（或已清空）时结果区整体消失（场景 8）：只是不显示，不必清成 null。
  const contentSearch = contentSearchEnabled
    ? deriveContentSearch(contentSearchResult, contentQuery, contentSessionKey)
    : null;
  // 在途请求的 requestId。清空关键词 / 改词都让旧的作废：迟到的回包不得回填
  // （场景 8）。序号自己发、自己比，不复用别的请求命名空间。
  const contentRequestSeqRef = useRef(0);
  const contentRequestIdRef = useRef<string | null>(null);
  // 这一笔请求是在哪一组会话上发的：回包只有 requestId/query，没有会话集合，
  // 认领时补上，渲染期才能判断结果有没有因为会话增减而过期。
  const contentRequestSessionKeyRef = useRef("");

  // 关键词清到不足下限时，把上一份回包也丢掉：之后再输入同一个词是一次**新的**
  // 搜索，界面照旧从「正在搜索」开始（与改动前一致 —— 那时每进一次搜索都会把
  // 状态改成 searching）。这是用户按键那一刻，写在事件处理器里，不需要也不许在
  // effect 里 setState。
  const handleSearchQueryChange = (value: string) => {
    setSearchQuery(value);
    if (value.trim().length < CONTENT_SEARCH_MIN_CHARS) {
      setContentSearchResult(null);
    }
  };

  useEffect(() => {
    // 词不够长或已清空：在途请求一并作废（结果区本身由上面的派生值收掉，场景 8）。
    if (!contentSearchEnabled) {
      contentRequestIdRef.current = null;
      return;
    }
    const requestId = String(++contentRequestSeqRef.current);
    contentRequestIdRef.current = requestId;
    contentRequestSessionKeyRef.current = contentSessionKey;
    const timer = setTimeout(() => {
      onSearchSessionContents(
        contentQuery,
        requestId,
        contentSessionIdsRef.current,
      );
    }, CONTENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    contentSearchEnabled,
    contentQuery,
    contentSessionKey,
    onSearchSessionContents,
  ]);

  // 回包按 requestId 认领：被作废的请求（改词/清空后迟到的那一次）必须丢掉。
  useHostMessage((message) => {
    if (message.command !== "desktopSessionContentMatches") return;
    if (String(message.requestId) !== contentRequestIdRef.current) return;
    setContentSearchResult({
      query: message.query,
      sessionKey: contentRequestSessionKeyRef.current,
      matches: message.matches ?? [],
      truncated: message.truncated === true,
      // 宿主整次失败时给的是「暂不可用 + 重试」，不能显示成「无内容命中」。
      failed: message.failed === true,
    });
  });

  const retryContentSearch = () => {
    if (!contentSearchEnabled) return;
    const requestId = String(++contentRequestSeqRef.current);
    contentRequestIdRef.current = requestId;
    contentRequestSessionKeyRef.current = contentSessionKey;
    // 丢掉上一份回包，结果区立刻回到「正在搜索」（点击是事件处理器，不受那条
    // 规则约束）；新回包到了再由它决定显示什么。
    setContentSearchResult(null);
    onSearchSessionContents(
      contentQuery,
      requestId,
      contentSessionIdsRef.current,
    );
  };

  const beginRename = (sessionId: string) => {
    const session = sessionTree
      .flatMap((g) => g.sessions)
      .find((s) => s.sessionId === sessionId);
    setRenameTarget({ sessionId, title: session?.title || "新对话" });
  };
  const treeRef = useRef<HTMLDivElement | null>(null);

  // 1111 评论（点 `.desktop-session-tree`）：「在对话内容过多触发滚动时，在创作集
  // 下方这个模块顶部出现一条分割线，触发滚动时才出现」。
  //
  // ⇒ 这条线是「能滚才画」：内容不溢出（也就不可能滚动）时不画，画不画与滚到哪
  // 无关。所以判据是 overscan 量而不是 scrollTop —— sessionListScrollable 只表示
  // 「可滚动区确实比容器高」，滚动位置不参与（滚回顶部线仍在）。
  //
  // 三个触发源都要挂：容器尺寸变（窗口拉高/拉矮）、内容变（切分组展开收起、搜索
  // 过滤、新会话增删）、系统缩放/字体变化。MutationObserver 只看 childList：会话标
  // 题更新走文字节点变化，那是 characterData，加进来在流式重命名时会白跑，而标题
  // 改文字不改高度、不影响可滚动性。
  const [sessionListScrollable, setSessionListScrollable] = useState(false);
  useEffect(() => {
    const tree = treeRef.current;
    if (!tree) return;
    const sync = () =>
      // 1px 容差：亚像素高度取整后 scrollHeight 可能比 clientHeight 大 1 却滚不动
      setSessionListScrollable(tree.scrollHeight - tree.clientHeight > 1);
    sync();
    const resizeObserver = new ResizeObserver(sync);
    resizeObserver.observe(tree);
    const mutationObserver = new MutationObserver(sync);
    mutationObserver.observe(tree, { childList: true, subtree: true });
    window.addEventListener("resize", sync);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, []);
  // Modifier key label for the side-by-side hints, same platform branch as the
  // click handlers below (Cmd on macOS / Ctrl elsewhere).
  const modKeyLabel = isMacPlatform() ? "Cmd" : "Ctrl";

  // Loss summary for the open delete dialog. Routing is by requestId (request
  // correlation, DesktopWorkdirSelector precedent): a reply for a superseded or
  // cancelled dialog is dropped instead of describing the wrong session.
  useHostMessage((message) => {
    if (message.command !== "desktopWorktreeChanges") return;
    const request = worktreeChangesRequestRef.current;
    // A reply describes exactly the dialog that asked for it. On a mismatch,
    // leave everything alone — including the fallback timer, which is the only
    // way out if the real reply never lands.
    if (
      !request ||
      String(message.requestId) !== String(request.requestId) ||
      message.sessionId !== request.sessionId
    )
      return;
    // A timely reply beats the timeout — stop the fallback from firing.
    clearWorktreeChangesTimeout();
    setPendingDelete((prev) =>
      prev
        ? {
            ...prev,
            checking: false,
            description: worktreeDeleteWarning(message.changes),
          }
        : prev,
    );
  });

  // Tooltip anchors live on the hover-highlight containers themselves (li for
  // session rows, the button for 新对话), so both hints start at the row's
  // visual right edge. Per-session ref objects are created lazily and reused
  // across renders — a fresh object per render would re-attach the refs.
  const sessionAnchorsRef = useRef(new Map<string, RefObject<HTMLLIElement>>());
  const getAnchorRef = (sessionId: string) => {
    let anchor = sessionAnchorsRef.current.get(sessionId);
    if (!anchor) {
      anchor = { current: null };
      sessionAnchorsRef.current.set(sessionId, anchor);
    }
    return anchor;
  };
  const newChatAnchorRef = useRef<HTMLButtonElement | null>(null);
  // Per-row 更多 trigger refs (same lazy-map pattern as the tooltip anchors).
  const moreBtnAnchorsRef = useRef(
    new Map<string, RefObject<HTMLButtonElement>>(),
  );
  const getMoreRef = (sessionId: string) => {
    let anchor = moreBtnAnchorsRef.current.get(sessionId);
    if (!anchor) {
      anchor = { current: null };
      moreBtnAnchorsRef.current.set(sessionId, anchor);
    }
    return anchor;
  };

  // 折叠状态由窗口级 chrome context 承载并持久化（spec「侧栏分组折叠状态
  // 记忆」）：按 host:workdir 记忆，缺项即展开。
  const isExpanded = (group: DesktopSessionGroup): boolean =>
    !(sidebarGroupCollapsed[groupKey(group)] ?? false);

  const toggleGroup = (group: DesktopSessionGroup) =>
    setSidebarGroupCollapsed(groupKey(group), isExpanded(group));

  // Tree-level keyboard navigation (modeled on Claude's sidebar):
  // - Session main buttons are all natively Tab-focusable — Tab walks the rows
  //   one by one (group headers included); the arrows are an accelerator, not
  //   the only way in.
  // - ↑/↓/Home/End move focus between session main buttons (skipping group
  //   headers; ↓ past the last row wraps to the first), scrolling the target
  //   into view. When focus sits on a delete button, the movement continues
  //   from that row's main button.
  // - ←/→ move within one row between its main and 更多 buttons.
  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tree = treeRef.current;
    const active = document.activeElement;
    if (!tree || !(active instanceof HTMLElement) || !tree.contains(active))
      return;
    // Keys inside an open row menu belong to the menu's own roving model —
    // the tree navigation must not steal focus (the menu renders inside the
    // row's li, so without this guard ↑/↓ would jump back to session mains).
    if (active.closest(".desktop-session-menu")) return;

    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const row = active.closest<HTMLElement>(".desktop-session-item");
      if (!row) return;
      const parts = Array.from(
        row.querySelectorAll<HTMLElement>(
          "[data-session-main], [data-session-more]",
        ),
      );
      if (parts.length < 2 || !parts.includes(active)) return;
      const step = e.key === "ArrowRight" ? 1 : -1;
      const nextIdx = Math.max(
        0,
        Math.min(parts.length - 1, parts.indexOf(active) + step),
      );
      if (nextIdx === parts.indexOf(active)) return;
      e.preventDefault();
      parts[nextIdx].focus();
      return;
    }

    if (
      e.key !== "ArrowUp" &&
      e.key !== "ArrowDown" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }

    // Collapsed groups don't render their <ul> at all, so everything matching
    // here is visible — DOM order is visual order, no geometry needed.
    const mains = Array.from(
      tree.querySelectorAll<HTMLElement>("[data-session-main]"),
    );
    if (mains.length === 0) return;
    const currentRow = active.closest<HTMLElement>(".desktop-session-item");
    const currentMain =
      currentRow?.querySelector<HTMLElement>("[data-session-main]") ?? null;
    let next: HTMLElement;
    if (e.key === "Home") {
      next = mains[0];
    } else if (e.key === "End") {
      next = mains[mains.length - 1];
    } else {
      const from = currentMain ? mains.indexOf(currentMain) : -1;
      if (from === -1) return;
      const dir = e.key === "ArrowDown" ? 1 : -1;
      next = mains[(from + dir + mains.length) % mains.length];
    }
    if (next === active) return;
    e.preventDefault();
    next.focus();
    if (typeof next.scrollIntoView === "function") {
      next.scrollIntoView({ block: "nearest" });
    }
  };

  // 「内容命中」行需要会话标题与所属目录，而回包只带 sessionId：从**完整**树上
  // 取，不能用 `visibleSessionTree`——正文命中的会话往往标题不含关键词，按标题
  // 过滤后它本来就不在过滤结果里，拿过滤结果查不到自己就没法渲染这一行。
  // 取不到的（会话刚被删）就不渲染行：点进去也没有会话可进。
  const contentSessionMeta = useMemo(() => {
    const map = new Map<string, { title: string; workdir: string }>();
    for (const group of sessionTree) {
      for (const session of group.sessions) {
        map.set(session.sessionId, {
          title: session.title || "新对话",
          workdir: group.workdir,
        });
      }
    }
    return map;
  }, [sessionTree]);

  const renderSession = (
    group: DesktopSessionGroup,
    session: DesktopSessionEntry,
  ) => {
    // FR-031 multi-session parallel: the host derives `session.running` for every
    // live session; the active one also falls back to the local streaming flag so
    // its dot appears without waiting for the next tree refresh.
    const running =
      session.running ||
      (session.sessionId === currentSessionId && isStreaming);
    // Waiting takes precedence: a session blocked on user confirmation is not
    // meaningfully "running", and it needs attention more than the running dot.
    const waiting = session.waitingConfirmation ?? false;
    const isCurrent = session.sessionId === currentSessionId;
    // A session displayed in a non-focused pane gets the weak highlight.
    const isVisible =
      !isCurrent && (visibleSessionIds?.includes(session.sessionId) ?? false);
    // 状态点优先级：等待确认(琥珀点) > 运行中(loading 环) > 已完成未读(绿点)，
    // Figma 13656:5470 会话行规格（行右端 24px 槽）。
    // 等待确认/已完成未读只在「后台」会话提示：会话已打开（激活）或正显示在其它
    // pane 时不重复提醒——对应「已完成打开后绿点消失」。运行中例外：任何正在生成
    // 的会话都渲染 loading 环，含当前激活会话与正显示在其它 pane 的会话（用户拍板
    // 「选中的对话也应显示 loading」）。
    const status =
      !isCurrent && !isVisible
        ? waiting
          ? "waiting"
          : running
            ? "running"
            : session.newCompleted === true
              ? "completed"
              : null
        : running
          ? "running"
          : null;
    const isRenaming = renameTarget?.sessionId === session.sessionId;
    // 宿主探测到该会话的目录已不存在（只有探测过且探到不存在才置 true；探测失败
    // 留空，见 SessionMetadata 的字段注释）。
    const folderMissing = session.folderMissing === true;
    return (
      <li
        key={session.sessionId}
        className={`desktop-session-item${isCurrent ? " desktop-session-item--current" : ""}${isVisible ? " desktop-session-item--visible" : ""}${status ? " desktop-session-item--status" : ""}${folderMissing ? " desktop-session-item--folder-missing" : ""}`}
        // 弹窗开着时该行不做整行拖拽：拖起会把焦点从输入框抢走。
        draggable={!isRenaming}
        onDragStart={(e) => {
          // Drag into the chat area opens the session in a new pane (drop on a
          // pane gap inserts there, anywhere else appends at the right end).
          e.dataTransfer.setData(
            SESSION_DRAG_MIME,
            JSON.stringify({
              workdir: group.workdir,
              sessionId: session.sessionId,
            }),
          );
          try {
            e.dataTransfer.effectAllowed = "copy";
          } catch {
            // Best-effort: some engines expose `effectAllowed` as read-only,
            // and a rejected write would abort the dragstart handler.
          }
        }}
        data-testid={`desktop-session-item-${session.sessionId}`}
        ref={getAnchorRef(session.sessionId)}
      >
        {/*
          Tooltip anchor = the li's hover-highlight container (via anchorRef),
          so the hint starts at the row's right edge (position="right", offset
          8px). The wrapper span only carries the row content + hover events.
          The delete button stays a sibling so hovering it shows its own
          "删除会话" title instead of the drag hint.
        */}
        <Tooltip
          text={`可拖拽或 ${modKeyLabel}+点击 并排打开`}
          position="right"
          className="desktop-session-item-tooltip"
          anchorRef={getAnchorRef(session.sessionId)}
        >
          <button
            type="button"
            className="desktop-session-item-main"
            aria-current={isCurrent || undefined}
            data-session-main=""
            onClick={(e) => {
              // Cmd on macOS / Ctrl elsewhere opens the session in a new pane
              // to the right; a plain click keeps the replace-focused-pane
              // behavior.
              if (isMacPlatform() ? e.metaKey : e.ctrlKey) {
                onOpenPane(group.workdir, session.sessionId);
              } else {
                onSelectSession(group.workdir, session.sessionId);
              }
            }}
            data-testid={`desktop-session-main-${session.sessionId}`}
          >
            {/*
              Title only — per-session state (running/waiting/new-completed) moved
              to the row's right-end 24px slot (Figma 13656:5470), rendered as a
              sibling after this button.
            */}
            <span className="desktop-session-title">
              {session.title || "新对话"}
            </span>
            {/*
              目录缺失缀标（spec desktop-sessions.md「会话目录缺失后的恢复（换文件夹
              继续）」场景 1）：标题后面的行内缀标，**不是**行右端那个 24px 状态槽——
              两者可以同时出现（后台正在生成的缺失会话既有 loading 环也有这个标），
              互不压制：该行仍让位 32px（见 DesktopApp.css 的
              `.desktop-session-item--folder-missing`），缀标因此停在状态槽左侧。
              行照旧可点：点进去才有恢复入口。
            */}
            {folderMissing && (
              <span
                className="desktop-session-folder-missing"
                title={`目录缺失：${group.workdir}（点击会话后可换个文件夹继续）`}
                data-testid={`desktop-session-folder-missing-${session.sessionId}`}
              >
                目录缺失
              </span>
            )}
          </button>
        </Tooltip>
        {status && (
          <span
            className={`desktop-session-status-slot desktop-session-status-slot--${status}`}
          >
            {status === "waiting" ? (
              <StatusDotIcon color="#E6A23C" label="等待确认" />
            ) : status === "running" ? (
              <LoadingRingIcon />
            ) : (
              <StatusDotIcon color="#16A34A" label="有新完成" />
            )}
          </span>
        )}
        <button
          type="button"
          ref={getMoreRef(session.sessionId)}
          className="desktop-session-more-btn"
          title="更多操作"
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={
            openMenuFor?.sessionId === session.sessionId || undefined
          }
          data-session-more=""
          // Reached via ←/→ from the row's main button, never via Tab.
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setOpenMenuFor((prev) =>
              prev?.sessionId === session.sessionId
                ? null
                : { sessionId: session.sessionId, rect },
            );
          }}
          data-testid={`desktop-session-more-${session.sessionId}`}
        >
          <MoreIcon className="desktop-session-more-icon" />
        </button>
        {openMenuFor?.sessionId === session.sessionId && (
          <SessionItemMenu
            anchorRect={openMenuFor.rect}
            triggerRef={getMoreRef(session.sessionId)}
            onSplit={() => {
              setOpenMenuFor(null);
              onOpenPane(group.workdir, session.sessionId);
            }}
            onRename={() => {
              setOpenMenuFor(null);
              beginRename(session.sessionId);
            }}
            onDelete={() => {
              setOpenMenuFor(null);
              // Worktree sessions warn about the worktree dir + temp branch and
              // name what deleting them destroys — the counts come from the
              // host (the worktree may live on a remote machine). Until the
              // reply lands the dialog says "checking" and cannot confirm.
              const label = session.title || "新对话";
              const sessionId = session.sessionId;
              // Drop any timer left over from a previously closed dialog.
              clearWorktreeChangesTimeout();
              setPendingDelete({
                sessionId,
                title: `确定删除会话「${label}」？`,
                description: session.hasWorktree
                  ? WORKTREE_DELETE_CHECKING
                  : undefined,
                checking: session.hasWorktree,
              });
              if (session.hasWorktree) {
                const requestId =
                  (worktreeChangesRequestRef.current?.requestId ?? 0) + 1;
                worktreeChangesRequestRef.current = { requestId, sessionId };
                onRequestWorktreeChanges(sessionId, String(requestId));
                // No reply within the budget (host wedged, or a future
                // early-return path forgot to answer): fall back to the generic
                // warning and let the user confirm.
                worktreeChangesTimeoutRef.current = setTimeout(() => {
                  worktreeChangesTimeoutRef.current = null;
                  // Invalidate the in-flight request so a late reply is dropped
                  // by the requestId guard above — otherwise it would flip the
                  // dialog back to "checking" and re-disable a confirm the user
                  // may already be clicking.
                  worktreeChangesRequestRef.current = {
                    requestId: requestId + 1,
                    sessionId,
                  };
                  setPendingDelete((prev) =>
                    prev && prev.sessionId === sessionId
                      ? {
                          ...prev,
                          checking: false,
                          description: worktreeDeleteWarning(null),
                        }
                      : prev,
                  );
                }, WORKTREE_CHANGES_TIMEOUT_MS);
              }
            }}
            onClose={() => setOpenMenuFor(null)}
          />
        )}
      </li>
    );
  };

  // macOS 隐藏标题栏（titleBarStyle: "hidden"，仅 darwin）：真机需要一条
  // 44px 顶部窗口行承载系统红绿灯并充当窗口拖拽区（spec「macOS 隐藏标题栏」）；
  // Windows/Linux 真机保留系统原生标题栏，不渲染。
  const macHiddenTitlebar = isMacHiddenTitlebar();
  // 是否渲染顶部窗口行：真机 macOS 与原型预览（浏览器无系统窗口 chrome）都渲染。
  // 该行是侧边栏自身的第一行内容——红绿灯（系统绘制或假圆点）与「收起侧边栏」
  // 按钮同排（spec 场景 2），视觉同色一体无条带。Windows/Linux 真机不渲染，
  // 「收起侧边栏」按钮留在下方品牌行右侧（原生标题栏之上零改动）。
  const renderWindowRow =
    macHiddenTitlebar ||
    (typeof window !== "undefined" && window.waveHostType !== "desktop");

  // Fully collapsed: nothing renders, no reserved width, no overlay — the chat
  // takes the whole pane width (spec 「侧边栏收起/展开」scenario 1).
  if (sidebarCollapsed) return null;

  // 「收起侧边栏」按钮：有窗口行（macOS 真机 + 原型预览）时随红绿灯坐进窗口行；
  // Windows/Linux 真机仍放品牌行右侧图标组。真机窗口行整行为 drag 区，按钮需
  // 单独 -webkit-app-region: no-drag 才能点击（见 DesktopApp.css）。
  const collapseButton = (
    <Tooltip text="收起侧边栏" position="bottom">
      <button
        type="button"
        className="desktop-sidebar-more-btn"
        onClick={() => setSidebarCollapsed(true)}
        data-testid="desktop-sidebar-collapse"
        aria-label="收起侧边栏"
      >
        <CollapseIcon />
      </button>
    </Tooltip>
  );

  return (
    <div className="desktop-sidebar" data-testid="desktop-sidebar">
      {/* macOS 窗口控制行（对齐参考：红绿灯行即侧边栏首行，红绿灯右侧同排
          「收起侧边栏」图标）。两种形态：
          - 真机 macOS：系统标题栏已隐藏，红绿灯由系统绘制在该行左端——行内
            不画假圆点，整行为 `-webkit-app-region: drag` 拖拽区（按钮例外，
            no-drag 可点击）。
          - 原型预览（waveHostType 未注入、浏览器无系统窗口 chrome）：
            绘制假红绿灯圆点行 + 同排按钮，与真机布局一致。
          真机 Windows/Linux 用系统原生标题栏，两者都不渲染。 */}
      {renderWindowRow ? (
        macHiddenTitlebar ? (
          <div
            className={`sidebar-window-row sidebar-window-row--mac-drag${
              fullScreen ? " is-fullscreen" : ""
            }`}
          >
            {collapseButton}
          </div>
        ) : (
          <div className="sidebar-window-row">
            <span className="window-controls">
              <span className="window-dot window-dot--close" />
              <span className="window-dot window-dot--minimize" />
              <span className="window-dot window-dot--maximize" />
            </span>
            {collapseButton}
          </div>
        )
      ) : null}
      <div className="desktop-sidebar-header">
        <CodewaveLogo height={14} />
        {/* The header is space-between, so the icon button must live in a
            grouped flex row — otherwise it gets pushed to the middle. */}
        <div className="desktop-sidebar-actions">
          {/* 有窗口行的形态下按钮已上移至窗口行，避免与红绿灯行重复。 */}
          {!renderWindowRow && collapseButton}
        </div>
      </div>
      <SidebarSessionSearch
        query={searchQuery}
        onQueryChange={handleSearchQueryChange}
        filter={sessionFilter}
        onApplyFilter={setSessionFilter}
      />
      <Tooltip
        text={
          isMacPlatform()
            ? "新对话（Cmd+Click 并排打开）"
            : "新对话（Ctrl+Click 并排打开）"
        }
        position="right"
        className="desktop-sidebar-new-chat-tooltip"
        anchorRef={newChatAnchorRef}
      >
        <button
          ref={newChatAnchorRef}
          className="desktop-sidebar-new-chat"
          onClick={(e) => {
            // Cmd on macOS / Ctrl elsewhere opens the new session side-by-side
            // in a fresh pane; a plain click keeps the replace-focused-pane
            // behavior (same branching as session items above).
            if (isMacPlatform() ? e.metaKey : e.ctrlKey) {
              onNewSessionInPane();
            } else {
              onNewSession();
            }
          }}
          // 新对话在会话运行（streaming）期间也可用 — 多会话并行，旧会话在后台继续生成（FR-031）。
          // 初始态（尚无已激活 workdir/会话）同样可用：目录由宿主按「最近打开」或空白态自行决定（spec 场景 20）。
          data-testid="desktop-new-session"
        >
          <NewSessionIcon className="" />
          <span>新对话</span>
        </button>
      </Tooltip>
      {onTogglePluginMarket && (
        // 不套 Tooltip：入口自带可见文字「插件市场」，悬浮气泡只是重复同一句话。
        <button
          className={`desktop-sidebar-new-chat${pluginMarketActive ? " is-active" : ""}`}
          onClick={onTogglePluginMarket}
          data-testid="desktop-plugin-market"
          aria-label="插件市场"
          aria-pressed={pluginMarketActive}
        >
          <SettingsPluginsIcon className="" />
          <span>插件市场</span>
        </button>
      )}
      {onToggleArtifacts && artifactsEntryVisible && (
        <button
          className={`desktop-sidebar-new-chat${artifactsActive ? " is-active" : ""}`}
          onClick={onToggleArtifacts}
          data-testid="desktop-artifacts"
          aria-label="创作集"
          aria-pressed={artifactsActive}
        >
          <ArtifactsIcon className="" />
          <span>创作集</span>
        </button>
      )}
      {/* 1111 评论：会话列表真能滚时，在模块顶边画一条通栏分割线（判据见上面
          sessionListScrollable 的注释）。线放在滚动容器之外，滚动内容被容器裁在
          它下方，所以线不会被滚动的行盖住；通栏靠 margin 抵消侧栏的左右内衬。 */}
      {sessionListScrollable && (
        <div className="desktop-session-tree-divider" aria-hidden="true" />
      )}
      <div
        ref={treeRef}
        onKeyDown={handleTreeKeyDown}
        className={`desktop-session-tree${sessionListScrollable ? " is-scrollable" : ""}`}
        data-testid="desktop-session-tree"
      >
        {/* 标题段为空且正文也确认没有命中时才说「未找到」：正文命中的会话不在
            树里（它们是平铺在下方「内容命中」区），此时给这句就是自相矛盾
            （spec desktop-sessions.md「侧栏会话内容搜索」场景 3）。 */}
        {visibleSessionTree.length === 0 &&
          sessionListFiltered &&
          (contentSearch?.matches.length ?? 0) === 0 && (
            <div
              className="desktop-session-no-match"
              data-testid="desktop-session-no-match"
            >
              未找到匹配的对话
            </div>
          )}
        {visibleSessionTree.map((group) => {
          const expanded = isExpanded(group);
          // 分组目录已被宿主判定「目录缺失」⇒ 行尾那颗新建按钮点下去只会失败
          // （spec 场景 5）。取宿主下发的组级字段：它按 group.workdir 判，且不受
          // 侧栏搜索/筛选影响（此前按「过滤后组内会话」推断，搜到一条目录缺失的
          // 会话就会把入口整颗隐藏）。
          const groupFolderMissing = group.folderMissing === true;
          return (
            <div
              key={groupKey(group)}
              className="desktop-session-group"
              data-testid={`desktop-session-group-${groupKey(group)}`}
            >
              {/* 组头是一行两件控件（折叠标题 + 行尾「新建对话」）。HTML 不允许
                  button 套 button，所以外层 titlebar 只承担行盒几何与 hover
                  底色，里层仍是原来那颗折叠按钮——aria-expanded 留在它身上，
                  host-desktop.css 的分组间距判据也读它。 */}
              <div
                className="desktop-session-group-titlebar"
                onClick={(event) => {
                  // 行的左右内衬与两件控件之间那 4px gap 属于 titlebar 自己：
                  // 旧实现里它们都在折叠按钮的内部，点哪都能折叠。这里只接住
                  // 「直接落在容器上」的点击（落在两颗按钮上的由按钮自己处理，
                  // 冒泡上来时 target 不是 currentTarget）。
                  if (event.target === event.currentTarget) toggleGroup(group);
                }}
              >
                <button
                  type="button"
                  className="desktop-session-group-header"
                  onClick={() => toggleGroup(group)}
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "收起分组" : "展开分组"} ${dirName(group.workdir)}`}
                  title={group.workdir}
                >
                  {/* 1029 评论：「在项目名称前面添加个文件夹图标，展开收起跟随变化，
                      后面的三角仅仅鼠标 hover 时显示，下方对话标题也做相应的缩进」。
                      图标用设计源矢量 FolderIcon（与工作目录下拉同一颗）；展开/收起
                      靠文件夹开合表达，chevron 交给 CSS 只在 hover / 键盘聚焦时淡入，
                      状态仍由本按钮的 aria-expanded 暴露给读屏。 */}
                  <FolderIcon
                    expanded={expanded}
                    className="desktop-session-group-folder"
                  />
                  <span className="desktop-session-group-name">
                    {dirName(group.workdir)}
                  </span>
                  <GroupChevron expanded={expanded} />
                  {group.host !== "local" && (
                    <span
                      className="desktop-session-group-host"
                      title={group.hostLabel ?? group.host}
                    >
                      {group.hostLabel ?? group.host}
                    </span>
                  )}
                </button>
                {/* 行尾「新建对话」（spec desktop-sessions.md「侧栏分组标题上直接
                    新建对话」场景 1/2）：以本分组的主机 + 目录在当前分屏开新会话，
                    不必先点开该目录下的会话。悬停前不可见但占住位置（零回流）；
                    这颗按钮留在 Tab 序列里——它没有别的键盘通路（会话行的删除
                    按钮才只在方向键内到达）。分组已被宿主判定「目录缺失」时不
                    渲染：点下去只会在建会话时失败（场景 5）。 */}
                {onNewSessionInWorkdir && !groupFolderMissing && (
                  <Tooltip
                    text="新建对话"
                    position="right"
                    className="desktop-session-group-new-tooltip"
                  >
                    <button
                      type="button"
                      className="desktop-sidebar-more-btn desktop-session-group-new"
                      onClick={() =>
                        onNewSessionInWorkdir(group.workdir, group.host)
                      }
                      aria-label={`在 ${dirName(group.workdir)} 新建对话`}
                      data-testid={`desktop-session-group-new-${groupKey(group)}`}
                    >
                      <PlusIcon className="" />
                    </button>
                  </Tooltip>
                )}
              </div>
              {expanded &&
                (group.sessions.length === 0 ? (
                  <div className="desktop-session-empty">无会话</div>
                ) : (
                  <ul className="desktop-session-items">
                    {group.sessions.map((session) =>
                      renderSession(group, session),
                    )}
                  </ul>
                ))}
            </div>
          );
        })}
        {contentSearch && (
          <div
            className="desktop-content-hits"
            data-testid="desktop-content-hits"
          >
            <div className="desktop-content-hits-title">内容命中</div>
            {contentSearch.searching ? (
              <div
                className="desktop-content-hits-status"
                data-testid="desktop-content-hits-searching"
              >
                正在搜索会话内容…
              </div>
            ) : contentSearch.failed ? (
              <div
                className="desktop-content-hits-status"
                data-testid="desktop-content-hits-error"
              >
                <span>内容搜索暂不可用</span>
                <button
                  type="button"
                  className="desktop-content-hits-retry"
                  data-testid="desktop-content-hits-retry"
                  onClick={retryContentSearch}
                >
                  重试
                </button>
              </div>
            ) : contentSearch.matches.length === 0 ? (
              <div
                className="desktop-content-hits-status"
                data-testid="desktop-content-hits-empty"
              >
                无内容命中
              </div>
            ) : (
              <>
                <ul className="desktop-content-hits-list">
                  {contentSearch.matches.map((match) => {
                    const meta = contentSessionMeta.get(match.sessionId);
                    if (!meta) return null;
                    return (
                      <li
                        key={match.sessionId}
                        className="desktop-content-hit"
                        data-testid={`desktop-content-hit-${match.sessionId}`}
                      >
                        <div className="desktop-content-hit-head">
                          <span className="desktop-content-hit-name">
                            {meta.title}
                          </span>
                          <span className="desktop-content-hit-dir">
                            {dirName(meta.workdir)}
                          </span>
                        </div>
                        <ul className="desktop-content-hit-snippets">
                          {match.snippets.map((snippet) => (
                            <li key={snippet.hitIndex}>
                              <button
                                type="button"
                                className="desktop-content-hit-snippet"
                                data-testid={`desktop-content-hit-${match.sessionId}-${snippet.hitIndex}`}
                                title="跳到这条消息"
                                onClick={() =>
                                  openSessionFindHit(
                                    meta.workdir,
                                    match.sessionId,
                                    contentQuery,
                                    snippet.hitIndex,
                                  )
                                }
                              >
                                {highlightSnippet(snippet)}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </li>
                    );
                  })}
                </ul>
                {contentSearch.truncated && (
                  <div
                    className="desktop-content-hits-status"
                    data-testid="desktop-content-hits-truncated"
                  >
                    结果过多，仅显示前 {contentSearch.matches.length} 条会话
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {account !== undefined && account !== null && (
        <AccountCard
          account={account}
          hostLabel={hostLabel === "local" ? undefined : hostLabel}
          onLogin={onLogin}
          onLogout={onLogout}
          onOpenSettings={onOpenSettings}
          onOpenEnterpriseConsole={onOpenEnterpriseConsole}
          onOpenHelpDocs={onOpenHelpDocs}
          onRestartApp={onRestartApp}
          onRefreshUsage={onRefreshAccountUsage}
        />
      )}
      {pendingDelete && (
        <ConfirmDialog
          title={pendingDelete.title}
          description={pendingDelete.description}
          confirmDisabled={pendingDelete.checking === true}
          destructive
          onConfirm={() => {
            clearWorktreeChangesTimeout();
            onDeleteSession(pendingDelete.sessionId);
            sessionAnchorsRef.current.delete(pendingDelete.sessionId);
            setPendingDelete(null);
          }}
          onCancel={() => {
            clearWorktreeChangesTimeout();
            setPendingDelete(null);
          }}
        />
      )}
      {renameTarget && (
        <SessionRenameDialog
          // 按会话 id 重挂载：切到另一条会话时草稿/错误提示不串。
          key={renameTarget.sessionId}
          title={renameTarget.title}
          onSave={async (next) => {
            // 宿主未提供改名能力时（不该发生）按失败处理，弹窗留在原地。
            if (!onRenameSession) return { ok: false };
            // 乐观更新已由 DesktopApp 落进会话树（侧边栏行 + 头部立即一起变），
            // 失败时它已回滚；成功才关弹窗，失败把原因留在框内。
            const result = await onRenameSession(
              renameTarget.sessionId,
              next,
              renameTarget.title,
            );
            if (result.ok) setRenameTarget(null);
            return result;
          }}
          onCancel={() => setRenameTarget(null)}
        />
      )}
    </div>
  );
};

export default DesktopSidebar;
