import React, {
  useEffect,
  useReducer,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { MessageList } from "./MessageList";
import { MessageInput } from "./MessageInput";
import type { MessageInputHandle } from "./MessageInput";
import { ChatHeader } from "./ChatHeader";
import { Tooltip } from "./Tooltip";
import { TaskList } from "./TaskList";
import { QueuedMessageList } from "./QueuedMessageList";
import { SessionFolderRecovery } from "./SessionFolderRecovery";
import { ConfirmationDialog } from "./ConfirmationDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { RewindPopup } from "./RewindPopup";
import type { RewindCheckpoint } from "./RewindPopup";
import { ToastStack } from "./ToastStack";
import { BtwPanel } from "./BtwPanel";
import StatusDialog from "./StatusDialog";
import ContextDialog from "./ContextDialog";
import BackgroundTaskManager from "./BackgroundTaskManager";
import BackgroundTasksPane from "./BackgroundTasksPane";
import RemoteNewSessionDialog from "./RemoteNewSessionDialog";
import RemoteSessionListPage from "./RemoteSessionListPage";
import RemoteResumeListPage from "./RemoteResumeListPage";
import WelcomeView from "./WelcomeView";
import LoadingLogo from "./LoadingLogo";
import { SidebarExpandIcon, CloseIcon } from "./HeaderIcons";
import { useDesktopChrome } from "./DesktopChromeContext";
import { useBackgroundTaskStop } from "../utils/useBackgroundTaskStop";
import { useHostMessage } from "../utils/useHostMessage";
import type { MenuAnchorRect } from "../utils/anchoredMenu";
import {
  credentialAfterLogin,
  credentialAfterLogout,
  hasUsableCredential,
  resolveCredentialKind,
} from "../utils/credential";
import { useSessionRename } from "../utils/useSessionRename";
import { useSessionKeyedSet } from "../utils/useSessionKeyedSet";
import { DesktopHostSelector } from "./DesktopHostSelector";
import { DesktopShell } from "./DesktopShell";
import type { AccountCardAccount } from "./AccountCard";
import SettingsPage from "./SettingsPage";
import type { AgentsConflict, AgentsScope, NavKey } from "./SettingsPage";
import type { AgentsReadState } from "../utils/agentsReadState";
import { agentsReadStateFromMessage } from "../utils/agentsReadState";
import { SessionListPopup } from "./SessionListPopup";
import type {
  ContextBreakdown,
  ContextUsage,
  SessionMetadata,
  ViewMode,
} from "wave-agent-sdk/types";
import { PluginMarketPage } from "./PluginMarketPage";
import { ArtifactsPage } from "./ArtifactsPage";
import {
  ScheduledTasksPage,
  scheduledTasksBadgeOf,
  type ScheduledTaskRunView,
  type ScheduledTaskView,
  type ScheduledTasksBadge,
} from "./ScheduledTasksPage";
import { DesktopWorkdirSelector } from "./DesktopWorkdirSelector";
import { DesktopWorktreeControls } from "./DesktopWorktreeControls";
import { PreviewPane, type PreviewPaneProps } from "./PreviewPane";
import { DiffPane } from "./DiffPane";
import { TerminalPane, prefetchTerminalLib } from "./TerminalPane";
import { FilePane } from "./FilePane";
import { PlanPane } from "./PlanPane";
import { DesktopPanelTabs } from "./DesktopPanelTabs";
import { PanelEmptyState } from "./PanelEmptyState";
import { SessionRail, isSessionRailVisible } from "./SessionRail";
import { EnvironmentCard } from "./sessionRailCards/EnvironmentCard";
import { ProgressCard } from "./sessionRailCards/ProgressCard";
import { BackgroundTasksCard } from "./sessionRailCards/BackgroundTasksCard";
import { OutputsCard } from "./sessionRailCards/OutputsCard";
import { ContextCard } from "./sessionRailCards/ContextCard";
import { ConnectorsCard } from "./sessionRailCards/ConnectorsCard";
import { ServersCard } from "./sessionRailCards/ServersCard";
import { DevServersMenu } from "./devServers/DevServersMenu";
import { DevServersStartPage } from "./devServers/DevServersStartPage";
import { DevServerLogs } from "./devServers/DevServerLogs";
import { ModPanelRenderer } from "./ModPanelRenderer";
import { ModIdePanes, type ModIdePaneFrame } from "./ModIdePanes";
import {
  ModBandList,
  ModPromptHint,
  ModStatusLines,
  ModToastStack,
  IDE_TOAST_TEXT_MAX,
  type ModBandFrame,
  type ModStatusFrame,
  type ModToastFrame,
} from "./ModAbovePrompt";
import type {
  BackgroundTaskSummary,
  BackgroundTasksFocus,
  ChatAppProps,
  ConfirmationDecision,
  ConfirmationRequest,
  ConfigurationData,
  DesktopKeepAwakeSettings,
  DesktopPanelKind,
  FileViewState,
  Message,
  NotificationChannel,
  NotificationLevel,
  NotificationLevels,
  NotificationSound,
  OpenFileTab,
  PanelTab,
  PrefillDraftRequest,
  PushNotificationControl,
  ThemeSource,
  ToastKind,
  ToolBlockUpdateCallbackParams,
  UpdateChannel,
  UpdateToast,
  DevServerCandidate,
  DevServerEntry,
  DevServerLogLine,
  McpSettingsFocus,
} from "../types";
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  isFocusViewMode,
} from "wave-agent-sdk/constants";
import type {
  ModBandRenderResult,
  ModPanelTree,
  ModPanelUpdatePayload,
  ModPaneRef,
  ModPromptFillRequest,
  ModPromptReadRequest,
  ModPromptSuggestRequest,
  ModCopyRequest,
  ModNoticePayload,
  ModStatusPayload,
  ModToastPayload,
  TranscriptOutlineEntry,
} from "wave-agent-sdk/types";
// 限额表与 agent 侧同一份（toast 排队上限），别在 webview 里另抄一个数字；
// 带的站点标识 `MOD_BAND_INSTANCE_ID` 同理，是它自己的固定值（`above-prompt`
// 是 CC 的写法），mod 那边在 `e.requestId` 里读到它。
import { MOD_BAND_INSTANCE_ID, MOD_LIMITS } from "wave-agent-sdk/types";
import type { ModSurfaceMetrics } from "wave-agent-sdk/types";
// Type-only, borrowed the same way types/index.ts does it: the four facts are
// part of the host → webview contract (fixtures defines `PushState`), and the
// import is erased so nothing runtime-bound survives.
import type { ConfiguredModel, PushState } from "wave-webview-fixtures";
import { collectWriteBlocks, pathsMatch } from "../utils/fileAutoRefresh";
import {
  allOpenFiles,
  appendFileTab,
  fileOf,
  PANEL_MAX_FILE_TABS,
  patchFileByPath,
} from "../utils/fileTabs";
import { collectConversationFiles } from "../utils/conversationFiles";
import {
  askDiscardUnsavedDraft,
  isFileViewDirty,
  registerDraftSource,
  setDiscardAsker,
} from "../utils/fileDraftGuard";
import { toAbsoluteFilePath } from "../utils/messageUtils";
import { copyTextToClipboard } from "../utils/clipboard";
import { requestPreviewSource } from "../utils/previewSourceRequest";
import { isMacHiddenTitlebar, isRemotePageHost } from "../utils/platform";
import { useMediaQuery } from "../utils/useMediaQuery";
import {
  readSessionRailPreference,
  readWorktreePreference,
  subscribeSessionRailPreference,
  writeSessionRailPreference,
  writeWorktreePreference,
} from "../utils/displayPreferences";
import {
  environmentCardPaths,
  sessionRailProgress,
  useSessionRailConnectors,
} from "../utils/sessionRailData";
import {
  measureElementCells,
  measureViewportCells,
  modSurfaceMetrics,
} from "../utils/modViewport";
import { chatReducer, initialState } from "../reducers/chatReducer";
import {
  sessionUi,
  PANEL_DEFAULT_WIDTH,
  FILE_TREE_DEFAULT_WIDTH,
} from "../utils/sessionUiStore";
import type {
  SessionUiState,
  RemoteForwardRef,
  DiffSelection,
  BtwPanelState,
  BtwTurn,
} from "../utils/sessionUiStore";
import { derivePanelState } from "../utils/panelState";
import { sourceMessageId } from "../utils/focusItems";
import { paneSessionKey } from "../utils/paneBindings";
import type { DerivedPanelGroup } from "../utils/panelState";
import {
  parkGroup,
  parkedGroupsFor,
  releaseParkedGroups,
  subscribeParkedGroups,
  unparkGroup,
} from "../utils/previewGuestKeep";
import "../styles/ChatApp.css";

/** Chinese names shown in the panel tabs / space hints. */
export const PANEL_LABELS: Record<DesktopPanelKind, string> = {
  preview: "预览",
  plan: "计划",
  diff: "差异",
  terminal: "终端",
  file: "文件",
  tasks: "后台任务",
  // mod 面板由插件自己起名（`modTitle`），这里只是拿不到标题时的兜底。
  mod: "插件",
};
// 上翻时锚点在转录里失效了（rewind / 截断）之后，换下一个已加载 id 重试的次数上限。
// 三次足够跳过「被裁掉的那几条」，又不至于把一次坏锚点变成一个请求风暴。
const EARLIER_ANCHOR_RETRY_LIMIT = 3;

/**
 * 回滚回填时要交给输入框的那几张图（spec `commands/rewind-command.md` 场景 10）。
 *
 * 草稿字符串里只有 `[imageN]` 这个位置标记，字节留在**被回滚那条消息**的图片
 * 块里；`[imageN]` 的 N 按图片块顺序对位（与 `parseMentions` 的序号口径一致）。
 * 三类取不到字节的情况一律给 `null`（= 维持老行为，`[imageN]` 按文本留下）：
 * 图片块里是文件路径（前台 CLI 粘贴的图）、远控页回放的字节已被清空、锚点不在
 * 已加载的这一页里。
 */
function rewindDraftFor(
  messages: Message[],
  anchorId: string,
): { content: string; images: ReadonlyArray<string | undefined> } | null {
  // 与截断同一个定位口径（同一条消息可能因压缩出现多次，取最后一条）。
  const index = messages.map((m) => m.id).lastIndexOf(anchorId);
  const anchor = index === -1 ? undefined : messages[index];
  if (!anchor) return null;
  // 正文取第一段文本块，与宿主存的草稿（SDK 的 `getMessageContent`）逐字一致。
  const textBlock = anchor.blocks.find((block) => block.type === "text");
  const content = textBlock && "content" in textBlock ? textBlock.content : "";
  if (!content.includes("[image")) return null;

  const imageUrls: string[] = [];
  for (const block of anchor.blocks) {
    if (block.type === "image" && "imageUrls" in block) {
      imageUrls.push(...(block.imageUrls ?? []));
    }
  }
  const images = imageUrls.map((url) =>
    url.startsWith("data:") ? url : undefined,
  );
  return images.some((url) => url !== undefined) ? { content, images } : null;
}

/** 右侧面板（含空态）的最小宽度：拖拽下限、自动分栏下限、开面板空间守卫共用。
    设计师 2026-10-30 评论 `div.desktop-panel-empty`「这页的最小宽度可以再窄一些，
    186px 我看下效果」，随后又定「副标题不折行，202px」——原值 320。
    202 = 副标题 13px 文字自然宽 169 + 左右内衬 32 + 左边框 1，正好一行放下；
    201 就会折成两行（实测内容盒 168 < 169）。
    ⚠️ 空态入口的容器查询断点是 307（内容盒），202 时内容盒 169 仍在单列区间。 */
const PANEL_MIN_WIDTH = 202;
/** The conversation (message) area never shrinks below this when opening/dragging panels. */
const CHAT_MAIN_MIN_WIDTH = 360;
/**
 * 非文件 tab 这一档的上限（preview / plan / diff / terminal / 后台任务 / 文件清单
 * tab / mod）：对齐 Claude 桌面端 Browser/Preview pane，每个 pane 最多 9 个，
 * **达到上限时拒绝新建**而不是踢掉旧的（spec desktop-right-panel.md「一级 Tab 栏与
 * 实例语义」场景 16）。这些 tab 各自跑一个 webview / PTY，才需要硬拦。
 * 绑定文件的 tab 是另一档：`PANEL_MAX_FILE_TABS` = 8，满了淘汰最久未打开的
 * （场景 15），两档各自计数。
 */
export const PANEL_MAX_TABS = 9;
export { PANEL_MAX_FILE_TABS };
// A slot the user never dragged splits the row 40% conversation / 60% panel
// (spec desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与欢迎页共存」场景 7-9,
// 2026-09-09 拍板替代 2026-09-03 的「对话列恒 360、面板铺满剩余」语义): the
// conversation takes round(40% × row), floored at CHAT_MAIN_MIN_WIDTH, and the
// slot gets the remainder. On rows ≥ 900px the 40% share clears the 360 floor
// and the conversation widens past it; narrower rows keep the 360 floor.
const AUTO_CHAT_ROW_RATIO = 0.4;

/**
 * Delay before the branch-selector/worktree-checkbox loading placeholder shows
 * while a branch query is in flight (desktop-sessions.md「基于分支的 worktree
 * 隔离会话」场景 7/8 + desktop-remote.md「SSH 远程主机」场景 25). A remote host's first query has
 * to stand up an SSH tunnel and the remote daemon (seconds), so the wait needs
 * visible feedback instead of the controls silently vanishing; a local reply
 * lands far below this threshold, so the placeholder never flashes on quick
 * switches.
 */
export const BRANCH_LIST_LOADING_DELAY_MS = 300;

/**
 * Coalescing window for `desktopReportMessageStats` — the renderer telling the
 * desktop host how much conversation it is holding for the renderer memory
 * reading (memorySampler.ts samples once a minute). Streaming changes the list on
 * every delta, so the window folds those bursts into one report carrying the
 * latest count.
 */
const MESSAGE_STATS_REPORT_INTERVAL_MS = 5000;

/**
 * 新会话状态：列表里没有可见消息（隐藏的 meta 消息不计）**且**宿主没说过这条
 * 会话已经产生过消息。空列表只是必要条件——`/rewind` 回到第一条、`/clear` 都会
 * 把已有会话的列表清空，那两处仍然不是新会话（发送要续在原会话里，目录/host/
 * worktree 三组选择器也要收起）。`hasContent` 缺失（老宿主不下发）退回旧判据。
 */
const isNewSessionState = (
  hasContent: boolean | undefined,
  messages: ReadonlyArray<{ role?: unknown; isMeta?: boolean }>,
): boolean =>
  hasContent !== true &&
  !messages.some((m) => !(m.role === "user" && m.isMeta));

/** Panel width for a never-dragged slot in a `containerW`-wide row. */
const autoPanelWidth = (containerW: number): number => {
  const conversation = Math.max(
    CHAT_MAIN_MIN_WIDTH,
    Math.round(containerW * AUTO_CHAT_ROW_RATIO),
  );
  return Math.max(PANEL_MIN_WIDTH, containerW - conversation);
};

/** `desktopNotificationSettings.levels` 的值守卫（镜像 desktopHost 侧
 *  isNotificationLevelFor）：坏载荷整条丢弃，而不是让某一行静默回落到第一项
 *  「弹窗提醒」。`idle` 没有「仅标记」档（spec 故事 3 场景 1）—— 收到也算坏载荷。 */
const isNotificationLevelFor = (
  channel: NotificationChannel,
  value: unknown,
): value is NotificationLevel =>
  value === "banner" ||
  value === "off" ||
  (value === "mark" && channel !== "idle");

/**
 * Any background task (shell / subagent / workflow) still running in the
 * current session. While one is active, plugin-host in-place session switches
 * (clearChat「新建对话」/ `/clear`, restoreSession「加载历史」) are blocked —
 * spec session-management.md「插件端聊天头部」场景 6/7. Desktop's parallel
 * session model doesn't apply.
 */
const hasRunningBackgroundTask = (tasks: BackgroundTaskSummary[]): boolean =>
  tasks.some((t) => t.status === "running");

/**
 * 侧聊历史窗口：每次追问只带最近这么多轮**已完成**的问答（spec
 * commands/btw-command.md「Webview 端继续提问」场景 3/4）。与 Claude Code 桌面端
 * 的 `btw_history` 同口径——面板里保留全部轮次，发出去的只有这截。
 */
const BTW_HISTORY_LIMIT = 10;

/**
 * 等宿主回执的 Fork 最多占住那颗按钮这么久。宿主正常都会回（成功 / 失败各一条
 * `forkResult`）；进程挂在复制转录中途、桥断了这类情况没有回执，超时后放开，
 * 免得一颗按钮永久灰着。20 秒比大转录复制（几万条消息）的实测耗时宽出一截。
 */
const FORK_PENDING_TIMEOUT_MS = 20_000;

/** 一次旁路提问的请求标识：回包/流式分片按它归位（重复问同一句也分得清）。 */
function makeBtwRequestId(): string {
  return `btw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 一段侧聊的标识（spec commands/btw-command.md「侧聊分段与上下文冻结」）：段内
 * 每轮沿用同一个值，宿主据此复用那一份冻结的父对话前缀；关闭后重新打开换新值，
 * 于是新段从当下的最新主对话重新 fork。
 */
function makeBtwSegmentId(): string {
  return `btwseg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 本轮之后要随请求发出的历史（跳过在途轮与失败轮）。 */
function btwHistory(turns: BtwTurn[]): { question: string; answer: string }[] {
  return turns
    .filter(
      (turn) => !turn.loading && !turn.failed && turn.answer.trim().length > 0,
    )
    .slice(-BTW_HISTORY_LIMIT)
    .map((turn) => ({ question: turn.question, answer: turn.answer }));
}

/**
 * 这条回包属于哪一轮：优先按 requestId（新宿主逐跳回填）；宿主没回填时退回
 * 「在途 + 问题文本相同」——已发布的旧版 CLI/中继仍走这一条，不能让它们的回包
 * 无处可落。
 */
function matchesBtwReply(
  turn: BtwTurn,
  requestId: string | undefined,
  question: string,
): boolean {
  if (requestId) return turn.requestId === requestId;
  return turn.loading && turn.question === question;
}

/**
 * 一个流式分片折进对应的那一轮（spec commands/btw-command.md 场景 6）：思考分片
 * 先累积着实时显示，首个 content 分片一到就丢掉思考阶段累积的文本、只留内容（用户
 * 决定：思考阶段结束后不再显示思考内容）。
 */
function applyBtwChunk(
  turns: BtwTurn[],
  requestId: string | undefined,
  question: string,
  content: string,
  type?: string,
): BtwTurn[] {
  return turns.map((turn) => {
    if (!matchesBtwReply(turn, requestId, question)) return turn;
    if (type === "content") {
      const base = turn.contentStarted ? turn.answer : "";
      return { ...turn, contentStarted: true, answer: base + content };
    }
    if (turn.contentStarted) return turn;
    return { ...turn, answer: turn.answer + content };
  });
}

/** 把一条回包折进它所属的那一轮（找不到就原样返回）。 */
function applyBtwReply(
  turns: BtwTurn[],
  requestId: string | undefined,
  question: string,
  patch: (turn: BtwTurn) => BtwTurn,
): BtwTurn[] {
  return turns.map((turn) =>
    matchesBtwReply(turn, requestId, question) ? patch(turn) : turn,
  );
}

/**
 * Hostname spellings that name the same remote service through an ssh tunnel:
 * the forward always targets the remote's `localhost:<port>`, so every
 * loopback and all-interfaces spelling refers to the same endpoint (aligned
 * with VS Code's LOCALHOST_ADDRESSES / ALL_INTERFACES_ADDRESSES, whose
 * mapHasAddressLocalhostOrAllInterfaces treats them as one tunnel). Both
 * bracketed and bare IPv6 forms are covered — URL.hostname serializes the
 * former, terminal/Markdown links may carry the latter.
 */
const LOOPBACK_OR_ALL_INTERFACES_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
  "[0:0:0:0:0:0:0:1]",
  "0.0.0.0",
  "::",
  "[::]",
  "0:0:0:0:0:0:0:0",
  "[0:0:0:0:0:0:0:0]",
]);

/**
 * Canonical form of a preview URL for same-link comparison: collapses the
 * loopback/all-interfaces host spellings above to `localhost`, so clicking
 * `http://127.0.0.1:5173/app` after `http://localhost:5173/app` reuses the
 * established tunnel instead of release + re-acquire churn. Non-loopback URLs
 * (external sites) are returned unchanged.
 */
function canonicalForwardUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (LOOPBACK_OR_ALL_INTERFACES_HOSTS.has(u.hostname.toLowerCase()))
      u.hostname = "localhost";
    return u.href;
  } catch {
    return raw;
  }
}

/**
 * True when the dragged payload is OS file(s) (dataTransfer "Files").
 * Session/pane split drags carry a custom MIME type without "Files" and are
 * highlighted by DesktopShell's insertion indicators, not the upload overlay.
 */
function isFileDragEvent(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes("Files");
}

/**
 * 一次拖放里有什么：要上传的文件 + 认出来的文件夹名。
 *
 * 文件夹只能从 `DataTransferItem.webkitGetAsEntry()` 认出来：`dataTransfer.files`
 * 里那一项看着就是个普通 `File`（`size` 0、没有 `type`），当文件读只会得到空内容。
 * 而 `webkitGetAsEntry()` 只在 drop 事件派发期间有效，所以必须在 handler 里同步读完。
 * 这一端不支持文件夹（spec desktop-file-panel.md 场景 8），只把名字带下去让输入框给提示。
 */
function dropContents(dataTransfer: DataTransfer | null): {
  files: File[];
  folders: string[];
} {
  const items = dataTransfer?.items;
  const files: File[] = [];
  const folders: string[] = [];
  let readEntries = false;
  for (const item of items ? Array.from(items) : []) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      readEntries = true;
      folders.push(entry.name || "未命名文件夹");
      continue;
    }
    // 文件照收 —— 也包括 `webkitGetAsEntry()` 认不出的虚拟文件（浏览器拖来的
    // 图片之类），那些条目 `getAsFile()` 仍给得出内容。
    const file = item.getAsFile();
    if (file) files.push(file);
    if (entry) readEntries = true;
  }
  // 引擎没有 `webkitGetAsEntry`：目录照样认不出来，退回 `files`，至少文件能传。
  if (!readEntries)
    return { files: Array.from(dataTransfer?.files ?? []), folders };
  return { files, folders };
}

/**
 * IDE 插件端 mod 面板的摆放断点（spec `ecosystem/plugin-mods.md`「在 IDE 插件
 * 里画」）：宽于 800px 时 dock 在对话右侧，否则落到输入框上方。800 与 Claude Code
 * 扩展里那条媒体查询同一个数，mod 侧读到的 `e.props.placement` 就由它决定。
 */
const MOD_PANE_DOCK_QUERY = "(min-width: 800px)";

/**
 * 这一端此刻有多大（spec「`ui.render` 的 `e.props`」：`columns` / `rows` 是视口、
 * `bodyColumns` 是 `selector` 那块正文的宽）。
 *
 * 发请求时**现量**而不是记在 state 里：`modPanelRender` / `modBandRender` 都由一条
 * 消息触发，量到的就是那一刻的宽度；元素还没挂上（第一帧）就只报视口，缺的字段
 * 不带 —— 插件侧看到的是「没量到」，不是「量到 0」。
 */
function measureModSurface(selector: string): ModSurfaceMetrics {
  if (typeof document === "undefined") return {};
  const element = document.querySelector(selector);
  return modSurfaceMetrics(
    measureViewportCells(element),
    measureElementCells(element),
  );
}

/**
 * IDE 聊天面板此刻把 `Pane` 摆在哪、有多大（跟着 `modPaneWide` 的同一条断点走）。
 *
 * 只有画它的这一端知道答案，所以要在**发请求时**现量，再跟着请求上去进
 * `ui.render` 的 `e.props.placement` / `e.props.bodyColumns` 与 `e.viewport`。
 * 没有 `matchMedia` 时按宽处理，与 `useMediaQuery` 同一条兜底。
 */
function modPaneLayout(): ModSurfaceMetrics & {
  placement: "dock" | "inline";
  isFullscreen: boolean;
} {
  const isWide =
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia(MOD_PANE_DOCK_QUERY).matches;
  // `isFullscreen` 在这一端恒为 true：插件端的 webview 就是整个聊天面板，内部
  // 没有分屏；桌面端的面板嵌在分屏里，所以那边不报（走默认 false）。
  return {
    placement: isWide ? "dock" : "inline",
    isFullscreen: true,
    ...measureModSurface(".mod-ide-panes"),
  };
}

// Panel-group snapshot storage (per session) moved to utils/sessionUiStore —
// the unified session-UI-state store (存取/迁移/失效一套代码). ChatApp keeps
// the React 编排 (useState mirror + swap/sync effects below); tests import
// prunePanelGroupCache from here for backward compatibility.
export { prunePanelGroupCache } from "../utils/sessionUiStore";

/** 一组标签里有多少个 preview tab（= 有几个 guest 需要保活，见 previewGuestKeep）。 */
const previewTabCount = (tabs: PanelTab[] | undefined): number =>
  (tabs ?? []).filter((t) => t.kind === "preview").length;

/**
 * Desktop sidebar collapsed → the leftmost chat header shows this expand button
 * (spec 「侧边栏收起/展开」scenario 4). Built by every instance that occupies the
 * window's left edge — the root single layout or the first top-row pane — from
 * the window-level sidebarCollapsed (DesktopChromeContext).
 * Icon = Figma sidebar-expand（外框 + 朝右箭头 →，与侧栏内收起按钮的
 * sidebar-collapse 外框+左条区分方向）。
 */
const SidebarExpandButton: React.FC<{ onClick: () => void }> = ({
  onClick,
}) => (
  <Tooltip text="展开侧边栏" position="bottom">
    <button
      className="header-button"
      onClick={onClick}
      data-testid="desktop-sidebar-expand"
      aria-label="展开侧边栏"
    >
      <SidebarExpandIcon />
    </button>
  </Tooltip>
);

/** 空候选表（模块级常量）：换成字面量 `[]` 会让依赖它的渲染每次拿到新引用。 */
const EMPTY_DEV_SERVER_CANDIDATES: DevServerCandidate[] = [];

export const ChatApp: React.FC<ChatAppProps> = ({
  vscode,
  host,
  paneId,
  firstPane,
  headerActions,
  onOpenSettingsFromPane,
  onOpenPluginMarketFromPane,
  prefillRequest,
  onPrefillApplied,
}) => {
  const [state, dispatch] = useReducer(chatReducer, initialState);
  const [queueEditWarning, setQueueEditWarning] = useState<string | null>(null);
  // In-app toasts (VS Code-style, bottom-right). Desktop host only: pushed via
  // `showToast` (update announcements), acknowledged via `toastAction`.
  const [toasts, setToasts] = useState<UpdateToast[]>([]);

  // ---- 开发服务器（spec desktop/desktop-dev-servers.md）------------------------
  // 宿主是这些事实的真源：`devServers` 是无 paneId 的广播快照（每个工作根各自按
  // `entry.workdir` 过滤），日志追加同样广播、靠 `serverId` 归属。这里只留渲染需要
  // 的那一份，不做任何进程判断。
  const [devServers, setDevServers] = useState<DevServerEntry[]>([]);
  /** 工作根 → 被跳过的坏配置条目数（卡片底部灰字，场景 4）。 */
  const [devServerUnavailable, setDevServerUnavailable] = useState<
    Record<string, number>
  >({});
  // 候选连同它属于哪个工作根一起存：切了会话就不该再显示上一个项目的发现结果。
  // 放成 `{ workdir, list }` 而不是在换工作根时清空 —— 那条「清空」会落在 effect
  // 里，等于 effect 里同步 setState。
  const [devServerCandidates, setDevServerCandidates] = useState<{
    workdir: string;
    list: DevServerCandidate[];
  } | null>(null);
  /** 在途的发现请求：回包只有 requestId，靠它反查这条结果属于哪个工作根。 */
  const devServerDiscoverTargetRef = useRef<{
    requestId: string;
    workdir: string;
  } | null>(null);

  /** serverId → 日志尾部（宿主已切行/截断，这里只留最近 1000 行做渲染兜底）。 */
  const [devServerLogs, setDevServerLogs] = useState<
    Record<string, DevServerLogLine[]>
  >({});
  /** 日志区当前显示哪个服务；null = 收起（场景 15：同一时刻只显示一个）。 */
  const [devServerLogsOpenId, setDevServerLogsOpenId] = useState<string | null>(
    null,
  );
  /** 上一份快照：用来识别「这一拍才变 failed」与「这一拍新起了一轮」。 */
  const devServersPrevRef = useRef<DevServerEntry[]>([]);
  /** 一次性请求号（start/stop/logs/discover/add 都带，晚到回复据此丢弃）。 */
  const devServerRequestRef = useRef(0);
  /** 本地 toast 序号（渲染进程自己发起的那几条，同 pushToast 的口径）。 */
  const devServerToastRef = useRef(0);
  /** 「用这个」之后要自动打开预览的服务名：等它真的 running 了再开。 */
  const devServerPendingPreviewRef = useRef<string | null>(null);
  /** 本实例当前会话工作根的镜像（消息处理器与回调都要用，避免闭包过期）。 */
  const devServerWorkdirRef = useRef<string | undefined>(undefined);
  // 桌面侧边栏账户卡片快照（desktopAccountInfo push，窗口级）。null = 宿主尚未推送
  //（此时不渲染卡片）；已登录态由 host 逐主机维护（跟随聚焦分屏）。
  const [accountInfo, setAccountInfo] = useState<AccountCardAccount | null>(
    null,
  );
  // 服务地址（企业控制台 / 帮助文档 / Beta 开关可用性）——由宿主的
  // `authStatusResponse.serverUrl` 驱动（CLI 侧 getAuthStatus 解析，配置回包
  // 不再携带它）。空串 = 宿主尚未下发。
  const [serverUrl, setServerUrl] = useState("");
  // 窗口级 chrome 状态（侧边栏收起 + macOS 全屏）单一权威在 DesktopChromeContext
  //（DesktopApp 根提供）：root 单布局 / DesktopShell pane 各实例同源读取，不再
  // 各自持有副本或 props 下行（见 DesktopChromeContext.tsx 头注释）。
  const { sidebarCollapsed, setSidebarCollapsed, fullScreen } =
    useDesktopChrome();
  // Message id awaiting rewind confirmation; non-null shows the ConfirmDialog.
  const [pendingRewindId, setPendingRewindId] = useState<string | null>(null);
  // 正在等宿主回执的 Fork（spec `ui/message-actions.md` 故事 3 场景 7）：非空
  // 期间操作条上那颗 Fork 置灰，免得连点生出两条会话。回执按 requestId 认领，
  // 迟到的旧回执不动当前状态。
  //
  // 记的是**发起时所在的会话**：Fork 一成功宿主就换了 sessionId，这一笔随之失去
  // 意义（下面按当前会话比较），所以不必再写一个 effect 去清它。另有超时兜底——
  // 宿主不回执（进程挂了 / 桥断了）时按钮不会永久灰着。
  // 存的是 `{ sessionId }` 而不是裸 id：还没选定会话时它是 `undefined`，
  // 而这同样是一个「属于当前会话」的合法值（`undefined === undefined`）。
  const [forkPending, setForkPending] = useState<{
    sessionId?: string;
  } | null>(null);
  // 认领回执的同时记下「这笔要不要弹成功提示」：只有 `/branch` 弹
  // （spec commands/branch-command.md 场景 7），操作条上那颗 Fork 的形态已经
  // 由「侧边栏 / 历史对话里多一条并切过去」自己说清，再弹一次是噪音。
  const forkRequestRef = useRef<{ id: string; announce: boolean } | null>(null);
  const forkTimerRef = useRef<number | null>(null);
  // 卸载时把下面那条超时挂掉：它只动本组件的 state，留着没有意义。
  useEffect(
    () => () => {
      if (forkTimerRef.current !== null) {
        window.clearTimeout(forkTimerRef.current);
      }
    },
    [],
  );
  // 「放弃未保存的修改？」（spec desktop-file-panel.md「文件面板内编辑与保存」场景
  // 5/6）：对话框只由窗口根的实例渲染（与 showToast 同一条口径，多分屏不叠层），
  // 但发起方既可能是某个 pane（取消编辑、换文件、关 tab），也可能是窗口 chrome
  // （换会话 / 换工作目录）。两端通过 utils/fileDraftGuard 的 asker 接头，答案回
  // 到同一个 Promise。
  const draftDiscardResolversRef = useRef<Array<(ok: boolean) => void>>([]);
  const [draftDiscardOpen, setDraftDiscardOpen] = useState(false);
  // In-flight rewind requests, keyed by requestId. The host answers with a
  // `rewindResult` (no payload) and the webview cuts its own list, so a reply
  // that arrives late — or for a rewind already superseded — must not touch the
  // current list (same shape as useSessionRename's pending map).
  const pendingRewindsRef = useRef(new Map<string, string>());
  // 远控页的两道「写操作」确认（第二批解禁，spec「页面能执行的那批宿主命令」）：
  // `/clear` 会把电脑侧那条会话换绑成新的 sessionId（并跑 Session hooks），底栏
  // 切换模型（`setModel`）写的是**用户级** `~/.wave/settings.json`——两者在手机上
  // 都不是「只影响这一页」的动作，所以远端各问一次。插件端与桌面端不变：它们的
  // `/clear` 早就没有确认、切换模型也没有（改动只在一处 UI，不动那两端的既有手感）。
  const [pendingClearConfirm, setPendingClearConfirm] = useState(false);
  const [pendingModelSwitch, setPendingModelSwitch] = useState<string | null>(
    null,
  );
  // 插件变更待应用（spec ecosystem/plugin.md「插件变更提示」，2026-09-23 起）：
  // 桌面端宿主把「落盘了但没生效」发成一条 `pluginChangePending`，这里弹一个**强
  // 引导**确认框——原先只有顶部一句轻提示，用户会直接忽略，插件装完不运行
  // `/reload-plugins` 就不生效。点「立即重新加载」回发既有的 `reloadPlugins`
  // 命令（与斜杠命令同一条就地重载路径），结果提示由宿主发出。
  const [pluginChangePending, setPluginChangePending] = useState(false);
  // /rewind popup: checkpoint list requested from the host on open.
  const [rewindPopupOpen, setRewindPopupOpen] = useState(false);
  // 回滚回填要用的那几张图的字节（spec commands/rewind-command.md 场景 10）：
  // 草稿字符串里只有 `[imageN]`，字节取自被回滚那条消息的图片块，只在输入框
  // 填的草稿与它逐字相同时用上；换会话即作废。
  const [rewindDraft, setRewindDraft] = useState<{
    content: string;
    images: ReadonlyArray<string | undefined>;
  } | null>(null);
  const [rewindCheckpoints, setRewindCheckpoints] = useState<
    RewindCheckpoint[]
  >([]);
  const [rewindCheckpointsLoading, setRewindCheckpointsLoading] =
    useState(false);
  // 模型选择器（spec ui/model-selection.md「输入卡片底栏切换模型」）：会话一变就
  // 向宿主拉一次清单 + 当前模型（宿主从 settings/env 解析链给出，本地不写死），
  // 底栏按钮才有东西可显示。
  const [configuredModels, setConfiguredModels] = useState<ConfiguredModel[]>(
    [],
  );
  const [currentModel, setCurrentModel] = useState<string | undefined>(
    undefined,
  );
  // 设置页「补全模型」下拉只要名字（它的候选与对话模型同源）。
  const configuredModelNames = useMemo(
    () => configuredModels.map((m) => m.name),
    [configuredModels],
  );
  // /resume picker. plugin hosts reuse the header popup and its list
  // (state.sessions); the desktop opens a centered modal fed by the host's
  // on-disk session scan of the current conversation's host, which is what
  // makes CLI-created sessions reachable (they are not in the desktop index).
  const [resumePickerOpen, setResumePickerOpen] = useState(false);
  // 远控页的「会话」整页列表（spec remote/remote-web.md「手机端的会话列表与删除」）。
  // 只有那一端会置 true——插件端 / 桌面端的入口仍是各自的会话面（下拉 / 侧栏），
  // 它们连这个开关都不会碰。
  const [sessionPageOpen, setSessionPageOpen] = useState(false);
  const [resumeSessions, setResumeSessions] = useState<SessionMetadata[]>([]);
  const [resumeLoading, setResumeLoading] = useState(false);
  // One-shot scan correlation: a stale reply (host switched, /resume pressed
  // again) must not populate the picker.
  const resumeRequestIdRef = useRef("");
  // 远控页的 `/resume`（spec remote/remote-web.md「手机端也能接着磁盘上的历史
  // 会话聊」）：列表来自这台机器磁盘上的历史会话（`listAllSessions`），与上面那
  // 份 `resumeSessions`（桌面端扫盘）不是同一条链路，也与「会话」整页列表（进程
  // 内活会话）不是同一个数据源——所以状态、请求关联、渲染都各占一份。
  const [resumeDiskOpen, setResumeDiskOpen] = useState(false);
  const [resumeDiskSessions, setResumeDiskSessions] = useState<
    SessionMetadata[]
  >([]);
  const [resumeDiskLoading, setResumeDiskLoading] = useState(false);
  const [resumeDiskError, setResumeDiskError] = useState<string | null>(null);
  /** 恢复请求已发出、回执未到：列表暂时锁住，避免连点发出两条 initialize。 */
  const [resumeDiskRestoring, setResumeDiskRestoring] = useState(false);
  const resumeDiskRequestIdRef = useRef("");
  /** 恢复请求的关联 id（与读列表各一条，避免两个回执互相抵消）。 */
  const resumeDiskSessionRequestIdRef = useRef("");
  // Session whose context-usage percentage contextUsage currently holds. Kept
  // in sync synchronously by the setInitialState / updateCurrentSession message
  // handlers (not by a passive effect — see the race note at those handlers).
  const usageSessionRef = useRef<string | undefined>(undefined);
  // Accumulated streaming text from the compaction fork; its last 30 characters
  // render after the "正在压缩对话" hint (streaming tail, same style as the
  // CLI loading indicator). Cleared when compaction ends.
  const [compactionStream, setCompactionStream] = useState("");
  // 真实摘要块已经追加进列表：临时压缩块必须立刻让位。SDK 的顺序是**先**
  // `compactBlockAdded`（宿主转成 appendMessage）、隔一段（PostCompact hooks）
  // 才 `compactionStateChange(false)`，只按 isCompacting 判会让「正在压缩对话」
  // 与「对话已压缩」短暂并存成两行（spec message-compact 场景 5）。
  const [compactionLanded, setCompactionLanded] = useState(false);
  // Desktop new-session worktree controls (FR-022/FR-023). 基准分支跟目录走，
  // 勾选跟**设备级记忆**走（默认不勾选，用户拨过一次就沿用；spec
  // desktop/desktop-sessions.md 场景 11–14）。
  const [worktreeBranch, setWorktreeBranch] = useState<string>("");
  const [worktreeChecked, setWorktreeChecked] = useState(() =>
    readWorktreePreference(),
  );
  // True while the host is creating the worktree after the first message was
  // sent with the checkbox on — shows "worktree 创建中…" next to the checkbox.
  // Cleared by the host's desktopWorktreeCreated ack (success or failure).
  const [worktreeCreating, setWorktreeCreating] = useState(false);
  // 「先指定文件夹」引导气泡（desktop 新会话、尚未选目录时）：从 CodeWave 高码
  // 应用唤起 IDE 后用户不知道要先选文件夹才能提问。点「×」后本会话内不再出现；
  // 选到目录后由 effectiveWorkdir 非空自动收回（见 workdirSelector 的 guide 传参）。
  const [workdirGuideDismissed, setWorkdirGuideDismissed] = useState(false);
  // Per-pane git branches for this pane's OWN workdir (FR-022). The host-level
  // workdir follows the focused pane — sharing it would bleed one pane's
  // directory/branch into a sibling new-session pane, so each new-session pane
  // queries branches against its own session workdir. The result is keyed by
  // the workdir it was queried for: a reply that lands after the user has
  // switched to another directory never matches the current pickerWorkdir, so
  // a previous repo's branch state can't flash over the new directory while
  // the fresh branch list is still in flight.
  // 按**查询目录**存：一个分屏可能要问两个目录 —— 新会话的选择器问用户选的那个
  // 目录，环境卡的「分支」行问会话此刻的工作根（工作树路径从不出现在 recentWorkdirs
  // 里，选择器那条问不到它，spec desktop-session-rail.md 场景 42）。值 null =
  // 那个目录不是 git 仓库；缺键 = 还没回。
  const [paneGitBranches, setPaneGitBranches] = useState<
    Record<
      string,
      {
        branches: string[];
        current: string;
        gitUnavailable?: boolean;
        platform?: string;
      } | null
    >
  >({});
  // Per-pane branch-query status: which workdir is being queried and whether
  // the loading placeholder is due to show. `loading` only flips true after
  // BRANCH_LIST_LOADING_DELAY_MS (the query still has no reply), so a fast
  // local reply never renders a placeholder while a slow remote one does
  // (desktop-sessions.md 场景 7/8/25). Cleared by the reply for this workdir.
  // 只记「哪个 workdir 的查询已经等超时了」。这一条是整组状态里唯一推不出来的
  // 事实（它由时间而非输入决定），其余都按 pickerWorkdir 派生。
  const [branchesOverdueFor, setBranchesOverdueFor] = useState<string | null>(
    null,
  );
  // 挂着的超时计时器 + 它服务的那个 workdir。查询**已经回包**这件事计时器自己
  // 记不住：非 git 目录的分支查询几十毫秒就回 null（git 一进 cwd 就报错退出），
  // 回执落到阈值之前，计时器还挂着，300ms 后照样把占位行点亮 —— 而回执早来过
  // 了、不会再来第二次，那一行就永久停在「分支加载中…」（用户可见的报障：选一个
  // 非 git 仓库的目录，输入框下方一直卡在分支加载中）。所以回执一到就把计时器
  // 拆掉（spec desktop-sessions.md 场景 7/8：阈值内返回则不得出现加载占位）。
  const branchQueryTimerRef = useRef<{
    workdir: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  // The pane's effective cwd: its own session workdir wins; a new-session pane
  // (state.workdir empty during spawn) falls back to the most recently selected
  // repo root from recents — never to the host-level workdir, which follows the
  // focused pane and would bleed a sibling worktree session's path/branch into
  // this new pane until the spawn finishes and setInitialState lands.
  const effectiveWorkdir =
    state.workdir ??
    (host?.type === "desktop"
      ? (host?.recentWorkdirs?.[0] ?? host?.workdir)
      : undefined);
  // Desktop settings full-page 的「当前项目」：设置页挂在 root 实例（paneId
  // undefined，无自己会话），其当前项目 = 聚焦 pane 的会话目录，host 以
  // desktopWorkdirState.workdir（= desktopHost this.workdir，每次聚焦/激活更新）
  // 权威推送。不能复用 effectiveWorkdir：它把窗口 recents 头优先于 host.workdir
  // （该回退专为新会话 pane 防兄弟 pane 路径渗入而写）——recents 头 ≠ 当前聚焦
  // 会话的项目时（恢复历史会话不写 recents），以 recents 头作「当前项目」会把
  // host 按聚焦 pane 解析并回发的项目设置（workdir 归属键=聚焦 pane）当过期回复
  // 丢弃，开关恒显另一项目的旧快照（与 PR #2152 AGENTS.md 同族：webview 端
  // 「当前项目」身份取错）。pane 实例（有自己会话/新建会话）维持 effectiveWorkdir。
  const settingsWorkdir =
    paneId === undefined && host?.type === "desktop"
      ? (host?.workdir ?? host?.recentWorkdirs?.[0])
      : effectiveWorkdir;
  // The new-session pickers (workdir selector + worktree controls) show a
  // directory the USER chose, decoupled from the pane's session cwd: the
  // session cwd only wins when it is itself a user-chosen directory (it sits
  // in recents — e.g. a session started from that repo). Internal cwds like a
  // worktree path (or a bash-cd drift) are never user choices, so the pickers
  // fall back to the most recently selected repo instead of flashing the
  // worktree path into them before the first message hides them.
  const pickerWorkdir =
    host?.type === "desktop"
      ? state.workdir && host?.recentWorkdirs?.includes(state.workdir)
        ? state.workdir
        : (host?.recentWorkdirs?.[0] ?? host?.workdir)
      : effectiveWorkdir;
  const isDesktop = host?.type === "desktop";
  // 「这一轮查询还没回包、且已经过了延迟」才算加载中：workdir 一换，旧值自然
  // 不匹配，不需要再由 effect 显式清一次。
  const branchesOverdue =
    isDesktop &&
    pickerWorkdir !== undefined &&
    branchesOverdueFor === pickerWorkdir;
  // 会话目录缺失（spec desktop/desktop-sessions.md「会话目录缺失后的恢复（换文件夹
  // 继续）」场景 1/2）：宿主探测到这条会话的目录已不存在，会话本身仍可进入（读历史），
  // 但输入框位置要换成恢复提示——先把「用什么目录继续」解决掉。字段只有桌面端下发，
  // 插件端 / 远控页恒为 undefined，这里不按端分叉，判据就是字段本身。
  const sessionFolderMissing =
    isDesktop && state.currentSession?.folderMissing === true;
  // 恢复提示与确认卡都占 composer 那个槽位，同时出会互相顶掉：有待确认的卡片时
  // 先让卡片出来（用户得先处理掉那个请求），处理完再出恢复提示。
  const showFolderRecovery =
    sessionFolderMissing && state.pendingConfirmations.length === 0;
  // 本对话读过/写过的文件，从消息流派生——宿主没有「本对话涉及的文件」这条数据，
  // 派生也就顺带让它对远程会话与所有宿主都成立。消费方三处：rail 的产出卡（用它
  // 出文件行）、文件面板空态的引导文案（只用一个布尔：对话里有没有可点的路径）、
  // 以及「这一列有没有东西」的判据。插件端没有文件面板，跳过这道全景扫描（与
  // fileAutoRefresh 那道 effect 同一个开销量级）。
  const conversationFiles = useMemo(
    () =>
      isDesktop
        ? collectConversationFiles(state.messages, effectiveWorkdir)
        : [],
    [isDesktop, state.messages, effectiveWorkdir],
  );
  // The remote-control Web page (spec remote-control「Web 页作为第五种宿主」):
  // the shim sets `window.waveRemotePage` — the same flag the remote-control
  // settings view reads to skip drawing the QR it is itself the target of. That
  // page hides the new/history buttons like the desktop does and gets one entry
  // of its own: the sessions the serving process holds right now, which is all
  // it can open.
  //
  // It is also the host every guard in this file is about: rendering the plugin
  // branch buys it the plugin host's UI, but not its capabilities (no editor, no
  // settings tab, no plugin manager, no local host to route a command to), so
  // the entries below that can only fail there are not rendered at all
  // (spec remote/remote-web.md 场景 21).
  const isRemotePage = isRemotePageHost();
  // 聚焦视图（spec ui/focus-view.md 场景 1）是**两层**，不是一颗状态：
  //  - 持久默认来自 settings.json 的顶层键 `viewMode`（四端读同一份用户级
  //    文件，于是跨端一致）；桌面端/插件端随 `configurationData` 到达，远控页
  //    没有设置页的快照，值随 `setInitialState` 到达（见下面的 message.viewMode）。
  //  - `/focus [on|off]` 与远控页「更多」菜单那行是一次**会话级覆盖、不落盘**
  //    （对齐 CC：命令写会话级 flag 层，`viewMode` 只是「启动时的默认视图」）。
  //    覆盖记在它被敲下的那条会话名下：换会话即失效，回到 `viewMode` 那一档。
  // 于是「敲过 /focus on 之后设置页那一行仍显示原值」是刻意的两层语义，不是
  // 状态不同步。
  const [remoteViewMode, setRemoteViewMode] = useState<ViewMode | undefined>();
  const [focusOverride, setFocusOverride] = useState<{
    sessionId?: string;
    value: boolean;
  } | null>(null);
  const persistentViewMode = isRemotePage
    ? remoteViewMode
    : state.configurationData?.viewMode;
  // 缺省档是聚焦视图（`"verbose"` 才显式关），所以判据不看 `=== "focus"`。
  const focusViewDefault = isFocusViewMode(persistentViewMode);
  const focusSessionId = state.currentSession?.id;
  // 新会话的 id 要到第一轮才铸出来：那一刻把覆盖认领到这条会话名下，别让
  // 「先敲 /focus、再发第一条」的覆盖在半路丢掉（写进 state 的那次渲染即收敛）。
  if (
    focusOverride &&
    focusOverride.sessionId === undefined &&
    focusSessionId
  ) {
    setFocusOverride({ sessionId: focusSessionId, value: focusOverride.value });
  }
  const focusView =
    focusOverride && focusOverride.sessionId === focusSessionId
      ? focusOverride.value
      : focusViewDefault;

  // 折叠卡的展开态：页面层、按会话分桶（spec ui/focus-view.md 场景 4）。
  // 放在列表组件里会被「按会话 id 重挂载」清掉，切走再回来就全合上了 —— 参考实现
  // Claude 桌面端也不清（它把展开态放在整页一份的 rows / groups 里）。
  const {
    keys: expandedFolds,
    update: updateExpandedFolds,
    clearAll: clearExpandedFolds,
  } = useSessionKeyedSet(focusSessionId);

  const toggleFold = useCallback(
    (key: string) => {
      updateExpandedFolds((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [updateExpandedFolds],
  );
  const expandFolds = useCallback(
    (keys: readonly string[]) => {
      updateExpandedFolds((prev) => {
        const missing = keys.filter((key) => !prev.has(key));
        if (missing.length === 0) return prev;
        const next = new Set(prev);
        for (const key of missing) next.add(key);
        return next;
      });
    },
    [updateExpandedFolds],
  );

  // 关掉聚焦视图 → 回到「全部收起」：折叠行都不在了，留着这份展开态只会让下次
  // 打开时冒出几张莫名展开的卡。
  useEffect(() => {
    if (focusView) return;
    clearExpandedFolds();
  }, [focusView, clearExpandedFolds]);
  // Batch 2 (designer prototype): desktop settings full-page and session board
  // view switches. Only the root instance (paneId undefined) owns these — a
  // split-view pane never renders them. settingsOpen covers the desktop
  // "设置" entry (MoreMenu); VSCE/JetBrains open a host-side editor tab webview
  // instead and never set this.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 打开设置页时选中的初始导航项（更多菜单打开 → global；/agents → subagents、
  // /skills → skills）。desktop 每次打开都会重挂载 SettingsPage，此值经
  // initialNav 传入；插件端由 openSettings message 的 nav 走 host 下发。
  const [settingsNav, setSettingsNav] = useState<NavKey>("global");
  // 设置页「MCP 服务」的落点上下文：从会话侧栏连接器卡那一行点进来时带服务器名
  // 与来源档，设置页据此选中对应 Tab 并描一下那一行（spec ecosystem/mcp.md 场景
  // 36）。其余入口置空 = 老落点（用户级 Tab 顶部）。
  const [mcpSettingsFocus, setMcpSettingsFocus] = useState<McpSettingsFocus>();
  // 设置页「新建/编辑」预填的 AI 对话框提示词（desktop 关设置页后写入输入框；
  // 见 handlePrefillPrompt）。无 pane 单布局 targetPaneId 为空、由本实例 effect
  // 直接写本地输入框；pane 布局（FR-032）targetPaneId = 点击瞬间的 focused pane，
  // 请求经 DesktopShell 下行给该 pane 的 ChatApp 写回（prefillRequest prop）。
  // 内部状态名 pendingPrefill 与 prefillRequest prop（pane ChatApp 收到的下行
  // 请求）区分——root 自己发请求、pane-scoped 实例收请求。
  const [pendingPrefill, setPendingPrefill] =
    useState<PrefillDraftRequest | null>(null);
  // 每次「新建/编辑」点击递增，作 pane ChatApp effect 识别「新请求」的 nonce。
  const prefillNonceRef = useRef(0);
  // prefill 请求附带的 openFile 打开动作（编辑配置：会话视图右侧文件面板）。
  // 两个 prefill 应用 effect 位于 handleOpenFile 定义之前（组件体后部 const 有
  // TDZ），经 ref 调用最新实现绕开声明顺序（同下方 togglePanelRef 模式）。
  const openFileRef = useRef<(path: string) => void>(() => {});
  // 插件市场整页（spec ecosystem/plugin.md「插件市场」场景 1/2）：侧边栏入口打开的
  // 整页视图，同为「后开者优先」——与设置页、创作集互斥。
  const [pluginMarketOpen, setPluginMarketOpen] = useState(false);
  // 创作集整页（spec desktop/desktop-artifacts.md）：与插件市场同为账号级整页，
  // 两者互斥（同一时刻只覆盖 pane 行一次）。
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  // 定时任务整页（spec automation/scheduled-tasks.md）：与设置页 / 插件市场 /
  // 创作集一样是「替换 pane 行」的整页视图，四者互斥。
  const [scheduledTasksOpen, setScheduledTasksOpen] = useState(false);
  /**
   * 侧栏「定时任务」入口上的徽标（spec automation/scheduled-tasks.md 边界情况
   * 「两种状态别混」）：页面只在打开时挂载，而这条广播是窗口级的、根实例常驻，
   * 所以徽标在这里跟着快照算 —— 不打开页面也知道有任务在跑 / 等你处理 / 上次失败。
   */
  const [scheduledTasksBadge, setScheduledTasksBadge] =
    useState<ScheduledTasksBadge | null>(null);
  // 桌面端主题偏好（host 为真源）：**只**由未打标签的窗口级广播
  // desktopThemeSource 驱动（启动时 host 会随其它窗口级状态推一次）。曾经的
  // setInitialState.theme 副本已删除——那是 pane 作用域消息，而渲染设置页的是
  // root 实例（分屏 rows 可见时不消费带 paneId 的消息），重启后选中项因此回落。
  // VSCE/JetBrains 无此偏好，恒为默认 "system" 且不渲染主题行。
  const [themeSource, setThemeSource] = useState<ThemeSource>("system");
  // 桌面端更新通道（host 为真源）：同上，只由窗口级广播 desktopUpdateChannel
  // 驱动（见「接收 Beta 版更新」开关重启后回落的修复）。VSCE/JetBrains 无此
  // 字段，恒为默认 "stable" 且不渲染开关行。
  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>("stable");
  // 桌面端系统通知设置（host 为真源，spec desktop-notifications.md 故事 3）：同上，
  // 只由窗口级广播 desktopNotificationSettings 驱动。初值 undefined = 尚未收到
  // host 推送 / 插件端——设置页据此不渲染「系统通知」分组（场景 7）；收到后是
  // 三类等级的全量快照，用户改动先乐观合并、再由 host 回广播对齐。
  const [notificationLevels, setNotificationLevels] = useState<
    NotificationLevels | undefined
  >(undefined);
  const [notificationSound, setNotificationSound] = useState<
    NotificationSound | undefined
  >(undefined);
  // 「通知时提醒我」（故事 3 场景 6）：关着就不闪任务栏 / 弹 Dock。与上面两个
  // 同来同去 —— 初值 undefined 表示还没收到 host 快照（插件端永远收不到）。
  const [notificationDrawAttention, setNotificationDrawAttention] = useState<
    boolean | undefined
  >(undefined);
  // 桌面端保活三开关（host 为真源，spec desktop-keep-awake.md）：与主题 / 更新
  // 通道同一条窗口级广播；null = 尚未收到 host 推送 / 插件端——设置页据此不渲染
  // 这三行（边界「设置落点是桌面端本地偏好」）。
  const [keepAwakeSettings, setKeepAwakeSettings] =
    useState<DesktopKeepAwakeSettings | null>(null);
  // 长时间保活结束的提示（故事 4）：host 只在保活 ≥10 分钟且最长无输入 ≥10 分钟、
  // 期间没睡过、没有别的来源仍占用时才推；minutes 已由 host 换算好。
  const [keepAwakeNotice, setKeepAwakeNotice] = useState<{
    minutes: number;
    sessionId?: string;
  } | null>(null);
  // 宿主推来的上下文用量**一份快照**（percent + tokens + window）。环与对话信息
  // 栏的上下文卡都读它 —— 一个对象喂两处，百分比与 tokens 行不可能来自两次取数、
  // 两个分母。Undefined = 还没收到（spec 场景 4：环不带百分比；上下文卡换成一行
  // 「还没有用量」的提示，见场景 46）。
  const [contextUsage, setContextUsage] = useState<ContextUsage | undefined>();
  // 上下文卡的构成明细（spec desktop-session-rail.md 场景 77–79、85–87）：宿主那份
  // getContextBreakdown 报告。与上面那份用量快照是**两条链路** —— 用量由宿主推、
  // 构成按需取。报告**按会话存**（落 `sessionUi` 的会话快照，见
  // `ContextBreakdownSnapshot`），这里这份只是「刚取到的那一份」的镜像，用来即时
  // 重渲染；渲染时按会话取（当前会话有镜像用镜像，否则读它自己那一格），所以切会话
  // 中间那一帧宁可退回单色条，也不会把上一条会话的构成贴到这一条上。
  const [railContextBreakdown, setRailContextBreakdown] = useState<
    { sessionId?: string; breakdown: ContextBreakdown } | undefined
  >();
  /** 在途的那笔构成请求：回包按 requestId 认领，浮层自己的那笔不接。 */
  const railContextRequestRef = useRef<{
    requestId: string;
    sessionId?: string;
  } | null>(null);
  const railContextSeqRef = useRef(0);
  // 对话信息栏的显示偏好（spec desktop-session-rail.md 故事 3）：与聚焦视图同档 ——
  // 存 localStorage、默认显示。入口只有顶栏那颗
  // ⓘ：它属于「当前视图的开关」，与面板收起按钮同族，设置页不挂复本（同一开关两个
  // 入口，用户先得问一句「这两颗什么关系」）。双通道照旧（同页 listeners + storage）。
  const [sessionRailEnabled, setSessionRailEnabled] = useState(
    readSessionRailPreference,
  );
  useEffect(() => subscribeSessionRailPreference(setSessionRailEnabled), []);
  /** 用户主动收起：改的是偏好，所以之后面板关掉 / 窗口拉宽都不会自己弹回来。 */
  // 顶栏那颗 ⓘ 的双向开关，也是这列**唯一**的入口：收起来之后入口还在顶栏上（列一
  // 收，放进列里的按钮就跟着没了 —— 那是单向操作，恢复得另找入口）。
  const handleToggleSessionRail = useCallback(() => {
    const next = !sessionRailEnabled;
    setSessionRailEnabled(next);
    writeSessionRailPreference(next);
  }, [sessionRailEnabled]);
  // `/context` 浮层的锚点（spec commands/context-command.md 场景 1）：打开时从
  // MessageInput 现取一次用量环的矩形 —— 期间滚动/换会话都不会让它指错地方。
  const [contextAnchorRect, setContextAnchorRect] =
    useState<MenuAnchorRect | null>(null);
  /** 用量环元素本身：既是锚点来源，也要交给浮层做「点环不算点外部」的豁免。 */
  const contextRingRef = useRef<HTMLButtonElement>(null);
  // AGENTS.md editor contents (batch 2 personalization view): 三档 user（用户级）
  // / project（项目级）/ local（个人级 <workdir>/AGENTS.local.md）。null = not yet
  // loaded; loaded on demand when the settings page opens (each tab pulls its own
  // scope), saved via the setAgentsContent RPC.
  const [userAgentsContent, setUserAgentsContent] = useState<string | null>(
    null,
  );
  const [projectAgentsContent, setProjectAgentsContent] = useState<
    string | null
  >(null);
  const [localAgentsContent, setLocalAgentsContent] = useState<string | null>(
    null,
  );
  // 各档的读状态（是否存在 / 读取是否成功 / 内容 hash），来自 agentsContentResponse：
  // 决定编辑器能不能写、保存要不要带 expectedHash（spec memory-management 场景
  // 8–13，判定逻辑在 SettingsPage 与 utils/agentsReadState.ts）。缺项 = 该档还没读到。
  const [agentsReadState, setAgentsReadState] = useState<
    Partial<Record<AgentsScope, AgentsReadState | null>>
  >({});
  // 保存被并发校验拒绝的档（agentsContentSaved.conflict）：把该档内容置回 null 让设置页
  // 按「未加载」重读，并由递增 token 触发它保留用户草稿、显示冲突提示（场景 12）。
  const [agentsConflict, setAgentsConflict] = useState<AgentsConflict | null>(
    null,
  );
  const agentsConflictTokenRef = useRef(0);
  // AGENTS.md 保存进行中（设置「记忆」视图）：点击保存置 pending，host 回发
  // agentsContentSaved 后落定以复位按钮/文本区禁用；保存结果 toast 由宿主发出。
  const [agentsSaving, setAgentsSaving] = useState(false);
  // 该实例是否占据窗口最左侧（其顶栏需承载「侧边栏收起 → 展开按钮 + 红绿灯让
  // 该实例是否占据窗口最左侧（其顶栏需承载「侧边栏收起 → 展开按钮 + 红绿灯让
  // 位段」）：root 单布局（paneId undefined），或 DesktopShell 首行首 pane
  //（firstPane 由 shell 显式标记）。身份与收起状态都同源于 context —— 运行期
  // 收起/展开（含全屏让位）即时反映，不再有 pane 快照过期的问题。
  const isLeftmostChatHeader = paneId === undefined || firstPane === true;
  const expandBtn =
    sidebarCollapsed && isLeftmostChatHeader ? (
      <SidebarExpandButton onClick={() => setSidebarCollapsed(false)} />
    ) : null;
  // 收起态 header leading：展开侧边栏 + 分割线（评论 2026-09：header 里的
  // 「新建对话」图标钮与功能已拿掉——展开后该入口在侧边栏/新会话处提供）。
  // 单 pane（root）与分屏第一 pane 共用；`expand` 为 null（侧边栏展开）时不
  // 渲染整组。
  const collapsedLeading = (expand: React.ReactNode) =>
    expand ? (
      <div className="header-collapsed-leading">
        {expand}
        <span className="header-collapsed-divider" />
      </div>
    ) : null;
  // macOS 隐藏标题栏 + 侧边栏收起：最左侧顶栏的收起态 leading 正处于窗口左上角
  // 系统红绿灯的落位，让出一段 76px 拖拽区（spec「macOS 隐藏标题栏」场景 3）。
  // 让位与展开按钮同源（上面同一条件），展开按钮不会压在红绿灯上。
  const macTrafficSpacer =
    isMacHiddenTitlebar() &&
    sidebarCollapsed &&
    isLeftmostChatHeader &&
    !fullScreen;
  // macOS 隐藏标题栏 + 对话区只有一个分屏：整条顶栏空白即窗口拖拽区
  // （spec「macOS 隐藏标题栏」场景 9）。两个及以上分屏时顶栏是分屏重排的拖拽
  // 手柄（DesktopShell 给 .chat-header 挂 HTML5 draggable），两种手势互斥——
  // Electron 的 app-region drag 会吞掉指针事件，故按分屏数量二选一。
  const windowDragHeader =
    isMacHiddenTitlebar() &&
    isLeftmostChatHeader &&
    (host?.panes?.length ?? 0) <= 1;
  // The pane's effective host ('local' or an SSH host name): a pane-bound
  // session's host (authoritative `desktopPanes` push) wins; the single-pane
  // layout reads the host-level current host. Remote sessions run the whole
  // agent on the remote host, so local-only surfaces — the preview/diff/
  // terminal panels and preview-pane localhost links — are suppressed for them.
  const paneHost = paneId
    ? host?.panes?.find((p) => p.paneId === paneId)?.host
    : undefined;
  /** Display name of the same host, from the host — never derived from `paneHost`. */
  const paneHostLabel = paneId
    ? host?.panes?.find((p) => p.paneId === paneId)?.hostLabel
    : undefined;
  const effectiveHost = paneHost ?? host?.host ?? "local";
  /** Label for the picker trigger; the selector falls back to the id when absent. */
  const effectiveHostLabel =
    paneHostLabel ??
    host?.hostOptions?.find((o) => o.id === effectiveHost)?.label;
  // The host **kind** (local / wsl / ssh) for the environment card's place row.
  // It lives in `hostOptions` only — WSL ids are `wsl:<distro>` and SSH ids come
  // from the connection table, so the renderer must not parse `host`. An older
  // host sends no options: undefined falls back to 本地, never an error.
  const effectiveHostKind = host?.hostOptions?.find(
    (o) => o.id === effectiveHost,
  )?.kind;
  const effectiveHostRef = useRef(effectiveHost);
  // 文件面板目录树的根、差异面板的数据源 = 会话的**工作根**（`.wave/rules/
  // workdir.md`）：起点是会话打开时的目录，agent 用 EnterWorktree 切进工作树时
  // 随之切换、ExitWorktree 切回；而 Bash 里 `cd` 只挪「相对路径基准」，不该让用户
  // 眼前的面板换项目。宿主在 desktopPanes 里下发 `workspaceRoot`（老宿主没有该
  // 字段时退回 `sessionCwd`），`currentWorkdir` 不参与。
  const paneForRoot = paneId
    ? host?.panes?.find((p) => p.paneId === paneId)
    : undefined;
  const workspaceRootForPane =
    paneForRoot?.workspaceRoot ?? paneForRoot?.sessionCwd ?? effectiveWorkdir;
  // 环境卡的两个路径：「文件夹」行给会话**起点目录**、「工作树」行给此刻的工作根
  // （起点不是它时才出现）。判据取本分屏此刻的根目录，而不是会话索引里的
  // `hasWorktree` —— 那是会话列表的字段，两者在 ExitWorktree 之后会不一致。
  // 起点首取宿主随 pane 下发的 `repoRoot`：勾 worktree 新建/恢复的会话，CLI 起手
  // 就在工作树里（会话目录 == 工作根），主仓只有这一条能认出来（spec 场景 39）。
  // 开发服务器挂在**会话工作根**上（spec 场景 13、28）：worktree 会话就是工作树目录，
  // 与文件面板/差异面板同一个根（`workspaceRootForPane`），不是会随 `cd` 漂的那个。
  // 插件端（含远端页）根本没有这张卡，这里给 undefined 让所有下游直接短路。
  const devServerWorkdir = isDesktop ? workspaceRootForPane : undefined;
  // 过滤结果要**稳定**：它会进三个 hook 的依赖（发现闸、待开预览、下拉的选择
  // 规则），每次渲染都新建数组会让那几处依赖恒变。
  const devServersForWorkdir = useMemo(
    () =>
      devServerWorkdir === undefined
        ? []
        : devServers.filter((entry) => entry.workdir === devServerWorkdir),
    [devServerWorkdir, devServers],
  );
  // 日志区只认**本工作根**的服务：切了会话，上一个项目的 id 在这里查不到，
  // 「日志开着吗」自然变假、footer 也不渲染（id 里带工作根，查不到就是换项目了）。
  const devServerLogsEntry =
    devServerLogsOpenId === null
      ? undefined
      : devServersForWorkdir.find((entry) => entry.id === devServerLogsOpenId);
  // 回调里要读最新一份（用户的点击晚于某次推送时，闭包里的 state 可能还是旧的）。
  const devServersRef = useRef<DevServerEntry[]>(devServers);
  devServersRef.current = devServers;
  const { folder: paneSessionRoot, worktree: paneWorktreePath } =
    environmentCardPaths({
      repoRoot: paneForRoot?.repoRoot,
      sessionCwd: paneForRoot?.sessionCwd,
      workspaceRoot: paneForRoot?.workspaceRoot,
      fallbackWorkdir: effectiveWorkdir,
    });
  // Branch info only "exists" when it was fetched FOR the currently displayed
  // workdir. During a workdir switch — and before the first reply for the new
  // directory lands — this is null, so the branch/worktree controls stay
  // hidden until the fresh reply confirms the new directory is a git repo. The
  // check happens at render time (not by clearing state in an effect), so not
  // even a single intermediate frame can show the previous repo's branch state
  // (e.g. "main") next to a directory that isn't a git repo.
  const gitBranches =
    isDesktop && pickerWorkdir !== undefined
      ? (paneGitBranches[pickerWorkdir] ?? null)
      : null;
  // 环境卡「分支」行的数据目录 = 会话此刻的工作根（spec 场景 42）。工作树路径
  // 不在 recentWorkdirs 里，选择器那条（`pickerWorkdir`）问不到它；没有会话的
  // 分屏（新会话）本来也没有这一行要画。
  const sessionBranchWorkdir = paneForRoot ? workspaceRootForPane : undefined;
  const sessionBranch =
    sessionBranchWorkdir !== undefined
      ? (paneGitBranches[sessionBranchWorkdir]?.current ?? undefined)
      : undefined;
  // Loading placeholder for the branch/worktree controls: only once the delay
  // has elapsed for the CURRENT picker workdir (never a stale one — the query
  // status is scoped by workdir exactly like gitBranches above).
  const branchesLoading = isDesktop && !gitBranches && branchesOverdue;
  const effectiveWorkdirRef = useRef(effectiveWorkdir);
  // Settings full-page 归属守卫用的「当前项目」镜像（root 实例与 host.workdir
  // 一致，见 settingsWorkdir 注释；pane 实例 == effectiveWorkdirRef）。
  const settingsWorkdirRef = useRef(settingsWorkdir);
  // Desktop only: the panel group follows the session bound to this pane. The
  // cache key is the session id from the host-authoritative `desktopPanes`
  // push, or the pane's new-session bucket while no session is bound.
  const boundSessionId = paneId
    ? host?.panes?.find((p) => p.paneId === paneId)?.sessionId
    : undefined;
  // Host-authoritative "has this pane's session ever produced a message"
  // (`desktopPanes` carries it). It is the only thing that separates a brand-new
  // session from an old one whose list happens to be empty — a `/rewind` back to
  // the first message or a `/clear` empties the list but leaves a running
  // session, and sending there must continue in that session (see the worktree
  // branch in handleSendMessage). undefined = an older host did not send it.
  const paneHasContent = paneId
    ? host?.panes?.find((p) => p.paneId === paneId)?.hasContent
    : undefined;
  const groupKey = paneId ? (boundSessionId ?? `new:${paneId}`) : undefined;
  const groupKeyRef = useRef(groupKey);
  const paneHasContentRef = useRef(paneHasContent);
  // Set when the user sends a message from this pane's new-session state. The
  // new-session bucket migrates to the session id only when that message binds
  // one — a sidebar switch to an existing session must not inherit the bucket.
  const sentFromNewSessionRef = useRef(false);
  // /btw 侧聊面板（spec commands/btw-command.md 场景 14 与「侧聊分段与上下文
  // 冻结」）：一段侧聊属于**发起它的那个对话**，切走只是隐去、切回来原样恢复
  //（含还在跑的那条），所以状态存在会话快照里，本地只留一份镜像。关闭即丢弃整段
  //（面板从这个快照里移除）。归属键与面板组同源：桌面 pane 用
  // groupKey（绑定会话的 id，未绑定时 `new:<paneId>`）；插件端 / 远控页没有 pane，
  // 用 currentSession.id。`btwStateKey` = 本地镜像当前反映的那个键，它比 btwKey
  // 晚一个提交——这正是下面回写 effect 里 `btwStateKey !== btwKeyRef.current`
  // 那道守卫要识别的那一个提交。
  const btwKey = groupKey ?? state.currentSession?.id;
  const [btwPanel, setBtwPanel] = useState<BtwPanelState | null>(
    () => (btwKey ? sessionUi.get(btwKey)?.btwPanel : undefined) ?? null,
  );
  const [btwStateKey, setBtwStateKey] = useState(btwKey);
  const btwKeyRef = useRef(btwKey);
  // 追问要读「此前已完成的那几轮」来拼历史，而提出问题的回调（主输入框的
  // `/btw`、面板输入框）可能在一次提交里连着触发：读 ref 避免拿到过期的 state。
  const btwPanelRef = useRef(btwPanel);
  btwPanelRef.current = btwPanel;
  // Desktop remote sessions: port-forward failure shown in the empty-preview
  // stub with a retry entry (scenario 16). Null = no error. Restored from the
  // session's cached group so a pane rebinding away and back keeps the error.
  const [previewForwardError, setPreviewForwardError] = useState<string | null>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.forwardError : undefined) ?? null,
  );
  // Bumped when a re-acquire returns the SAME forwarded URL — the [url] effect
  // in PreviewPane would otherwise early-return and skip the forced reload a
  // retry after a guest load failure needs. Remounting restarts the webview.
  // 代号本身按会话组各存一份（见 guestEpochRef）；这个 state 只是「某组代号变了，
  // 需要重渲染」的信号，值不参与任何 React key。
  const [, setPreviewEpochTick] = useState(0);
  // preview guest 跨会话保活（spec desktop-right-panel.md「右侧面板 · preview guest
  // 跨会话保活」）：切走的会话组登记在窗口级台账（utils/previewGuestKeep.ts）里，
  // 它的 preview guest 继续挂在常驻层（见 previewGuestEntries /
  // .preview-guest-layer），只有真正关闭才销毁——关 tab、重置（epoch）、会话/分屏
  // 消失。台账没有数量上限也不逐出（对齐 Claude 桌面端 Browser pane）；本实例订阅
  // 自己名下的条目，owner 让每个停靠 guest 只由一个 ChatApp 实例渲染。
  const guestOwnerRef = useRef<object>({});
  const retainedPreviewGroups = useSyncExternalStore(
    subscribeParkedGroups,
    () => parkedGroupsFor(guestOwnerRef.current),
  );
  // guest 条目的稳定次序：React 在同一父节点内重排 keyed 子节点会移动 <webview>
  // 的 DOM 节点（对 Electron 来说等于重新挂载 → guest 被销毁）。每个 key 只在
  // 首次出现时分配序号，之后永远按序号渲染。
  const guestOrderRef = useRef<Map<string, number>>(new Map());
  const guestSeqRef = useRef(0);
  // 每个会话组最后一次的 remount 代号（`guestEpochRef`）：只在该组自己的 guest
  // 需要重新加载时推进（本地 .html 同 URL 重新获取、远端转发重试）。停靠组必须
  // 记住自己的代号——否则当前组代号一变，停靠组的 React key 跟着变，切回来时
  // guest 被重新挂载（保活失效）。同理反向也不能污染：代号若只是一组全局计数，
  // A 组重试后切到 B 组，B 的 key 会从 0 抬到 1，保活中的 B 组 guest 被无谓重建。
  const guestEpochRef = useRef<Map<string, number>>(new Map());
  // Local .html preview (spec desktop-preview.md「本地 HTML 文件预览」):
  // in-flight desktopPreviewFile requests keyed by requestId, plus the source
  // path to fall back to (file panel) when the host replies with an error.
  const previewFileRequestsRef = useRef<
    Map<string, { tabId: string; path: string }>
  >(new Map());
  const pendingPreviewFallbackRef = useRef<Map<string, { path: string }>>(
    new Map(),
  );
  // Desktop only: the plan panel's latest ExitPlanMode markdown (null = no plan
  // yet). Per-session: approval/rejection keep the panel open, and pane
  // remounts restore it from the group cache. The plan tab is unique, so the
  // content stays a single per-conversation value rather than per-tab.
  const [planContent, setPlanContent] = useState<string | null>(
    () => (groupKey ? sessionUi.get(groupKey)?.planContent : undefined) ?? null,
  );
  // Desktop diff panel: sidebar (file tree + commit list) visibility and the
  // viewing range. Both are per-session (spec desktop-diff-panel.md「文件树与导航」
  // 场景 4 /「差异面板查看范围」场景 5), so they ride the sessionUi snapshot
  // alongside the panel tabs and are restored on a session switch.
  const [diffTreeVisible, setDiffTreeVisible] = useState<boolean>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.diffTreeVisible : undefined) ?? true,
  );
  // Desktop file panel: the workspace tree column's visibility and width, per
  // session like everything else in the panel group (spec desktop-file-panel.md
  // 「文件面板工作区目录树」). Restored on a session switch below.
  const [fileTreeVisible, setFileTreeVisible] = useState<boolean>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.fileTreeVisible : undefined) ?? true,
  );
  const [fileTreeWidth, setFileTreeWidth] = useState<number>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.fileTreeWidth : undefined) ??
      FILE_TREE_DEFAULT_WIDTH,
  );
  const [diffSelection, setDiffSelection] = useState<DiffSelection>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.diffSelection : undefined) ?? {
        kind: "all",
      },
  );
  // The pane's current remote port forward (see RemoteForwardRef above). State
  // rather than a ref because a pane rebinding to another session must drop its
  // own current forward WITHOUT dropping the previous session's (the host
  // tunnels stay alive independently, scenario 18): the per-session references
  // live in the sessionUi store, this state only mirrors the bound session's one
  // for rendering the preview stub.
  const [currentForward, setCurrentForward] = useState<RemoteForwardRef | null>(
    () => (groupKey ? sessionUi.get(groupKey)?.forward : undefined) ?? null,
  );
  // Mirrors of the forward state, refreshed on every render. Message is a
  // React.memo component whose DOM click handler captures props.onOpenPreview
  // at mount time — a useCallback that closes over the state values would pin
  // the FIRST values forever and the same-link dedup in
  // handleOpenRemotePreview would never see the established forward. The
  // handlers read the refs at click time instead (same pattern as
  // TerminalPane.tsx:117-119).
  const currentForwardRef = useRef(currentForward);
  currentForwardRef.current = currentForward;
  const previewForwardErrorRef = useRef(previewForwardError);
  previewForwardErrorRef.current = previewForwardError;
  const forwardSeqRef = useRef(0);
  const planContentRef = useRef<string | null>(planContent);
  // Desktop only: conversation-level panel tabs. Multi-instance kinds (preview /
  // diff / file) may open several tabs at once; terminal / plan are unique (the
  // open handlers activate the existing tab instead of adding a second). When
  // this session's group was cached (session revisited, or the pane moved
  // across window rows), restore it. A ref mirror lets the memoized Message
  // handlers read the current tabs at click time without pinning the first
  // render's values (same pattern as the forward refs above).
  const [tabs, setTabs] = useState<PanelTab[]>(
    () => (groupKey ? sessionUi.get(groupKey)?.checked : undefined) ?? [],
  );
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // 插件 mod 的三样「不属于任何 pane」的输出（spec ecosystem/plugin-mods.md
  // 「状态带、状态行与提示」）：输入框上方的带、下方的状态行与短提示。数据全在
  // 宿主 / CLI 进程里，这里只是最近一帧的展示态；带由本实例**主动拉取**
  // （宿主不缓存树），状态行与提示是推送。
  const [modBands, setModBands] = useState<ModBandFrame[]>([]);
  const modBandsRef = useRef(modBands);
  modBandsRef.current = modBands;
  const [modStatuses, setModStatuses] = useState<ModStatusFrame[]>([]);
  const [modToasts, setModToasts] = useState<ModToastFrame[]>([]);
  // 插件贴在输入框那行的提示（`PromptHint` 站点，spec「`PromptHint`：输入框那
  // 行提示」）：一次只有一句（单实例），拉取由输入框按草稿态/忙碌态发起。
  const [modPromptHint, setModPromptHint] = useState("");
  // 输入框里摆着的那条暗色建议（`prompt.suggest`，spec「输入框里的建议与焦点」）。
  // 谁提的不进渲染：`requestId` 只用来在回执时对上号，采纳时把 `text` 变成草稿。
  const [modSuggestion, setModSuggestion] = useState<{
    requestId: string;
    text: string;
  } | null>(null);
  // 插件贴在工具块下面的一行（`$.ui.notice`，spec「工具行下面的一行」）：按
  // tool_use id 索引，`text: null` 撤掉。只推不拉 —— 插件自己记得贴了什么，
  // 重连后由它重贴。
  const [modNotices, setModNotices] = useState<Record<string, string>>({});
  // toast 的序号与计时器：`timeoutMs` 到点自己消失（spec「状态带、状态行与
  // 提示」）。计时器按 toast id 存，换会话 / 卸载时一并清掉。
  const modToastSeqRef = useRef(0);
  const modToastTimersRef = useRef(new Map<number, number>());
  // 手动关掉一条提示（浮层右上角的 ×）：连同它那个到点的计时器一起撤掉，
  // 否则计时器到点还会对已删掉的 id 做一次 filter。
  const dismissModToast = useCallback((id: number) => {
    const timer = modToastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      modToastTimersRef.current.delete(id);
    }
    setModToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);
  // 文件面板的未保存草稿（spec desktop-file-panel.md「文件面板内编辑与保存」）：
  // 判定与丢弃都落在 tab 态上，声明在这里是因为「离开」的守卫散落在关闭 tab、
  // 打开另一个文件、换会话等既有回调里，它们都在调用时读最新的 tabsRef。
  // 草稿挂在每个已打开文件上（面板内多标签），所以「有没有未保存的修改」要扫
  // 全部文件而不是只看激活的那个。
  const hasDirtyDraft = useCallback(
    () =>
      allOpenFiles(tabsRef.current).some((f) => isFileViewDirty(f.fileView)),
    [],
  );
  const discardAllDrafts = useCallback(() => {
    setTabs((prev) =>
      prev.map((t) => {
        const file = fileOf(t);
        if (!file || !isFileViewDirty(file.fileView)) return t;
        return {
          ...t,
          file: {
            ...file,
            fileView: {
              ...file.fileView!,
              draft: undefined,
              saving: undefined,
              saveError: undefined,
              diskChanged: undefined,
            },
          },
        };
      }),
    );
  }, []);
  // 当前 state（tabs/宽度/激活 tab…）属于哪个会话组。它必须是被 swap effect 与
  // setTabs 一起切换的 state，而不是 groupKey 或 groupKeyRef：`groupKey` 一到就
  // 是新会话的，`groupKeyRef.current` 在 swap effect 里即刻改写；两者都会在
  // 「state 还没换过去」的那一两个提交里先行变成新会话，于是快照写错组（把上一
  // 会话的 tabs 写进新会话的缓存）、guest 的 React key 抖动（<webview> 被重建，
  // 保活失效）。state 与 state 之间永远同步。
  const [stateGroupKey, setStateGroupKey] = useState<string | null>(
    groupKey ?? null,
  );
  // guest 的 key 必须跟「state 属于哪个组」走（stateGroupKey；理由见其声明处）：
  // 用 groupKey 或 groupKeyRef 都会在切换提交里让 key 从 `s1#x` 变成 `s2#x`，
  // React 于是把 <webview> 摘掉重建，保活前功尽弃。无 pane 的单栏布局没有会话
  // 键，用 "root" 占位（那里「切换会话」不重挂载 ChatApp，guest 一直在显示态）。
  const stateGuestGroup = stateGroupKey ?? groupKey ?? "root";
  // 重置「当前 state 所属会话组」的 preview guest（重挂载 = 真重新加载）。代号按组
  // 存，所以别的组（停靠保活中的 guest）不受影响；这也让「切回来还是同一个
  // <webview>」与「本组重试后真的重载」两件事同时成立。
  const bumpPreviewEpoch = useCallback(() => {
    guestEpochRef.current.set(
      stateGuestGroup,
      (guestEpochRef.current.get(stateGuestGroup) ?? 0) + 1,
    );
    setPreviewEpochTick((n) => n + 1);
  }, [stateGuestGroup]);
  // Desktop panel expand/collapse (spec desktop-right-panel.md「右侧面板 · 展开/折叠、
  // 空间守卫与欢迎页共存」): the header button
  // toggles whether the panel slot is visible. Collapsing only HIDES the slot —
  // the open tabs, their active tab and the dragged width all survive, and the
  // next expand restores them (「折叠/收起不影响面板内已打开的 tab 数量和状态，
  // 再次展开保留上次宽度并自动打开上一次查看的 tab」). The expanded/collapsed
  // state is remembered PER SESSION like the tabs and width (场景 10: 切走再切回
  // 保持折叠，不因还有 tab 而自动展开); a group with no cached entry yet starts
  // collapsed so the empty-state page only appears after an explicit expand.
  const [panelExpanded, setPanelExpanded] = useState<boolean>(() => {
    const cached = groupKey ? sessionUi.get(groupKey) : undefined;
    return cached
      ? (cached.panelExpanded ?? (cached.checked?.length ?? 0) > 0)
      : false;
  });
  // Per-kind sequential tab-id source (preview-1, preview-2, …). Restored ids
  // are absorbed into the counters (see the groupKey effect below) so a tab
  // minted after a session switch can never collide with a restored one.
  const tabSeqRef = useRef<Record<DesktopPanelKind, number>>({
    preview: 0,
    plan: 0,
    diff: 0,
    terminal: 0,
    file: 0,
    tasks: 0,
    mod: 0,
  });
  useEffect(() => {
    // Absorb every restored tab id into its kind's counter (initial mount and
    // each session switch — the key change runs this after the swap effect
    // re-seeded tabs).
    const current = tabsRef.current;
    for (const t of current) {
      const m = /^(\w+)-(\d+)$/.exec(t.id);
      if (m && m[1] in tabSeqRef.current) {
        const kind = m[1] as DesktopPanelKind;
        tabSeqRef.current[kind] = Math.max(
          tabSeqRef.current[kind],
          Number(m[2]),
        );
      }
    }
    // Intentional: only run when the session group key changes — the swap
    // effect above re-seeds tabs first, so re-running per tab tweak is
    // unnecessary (the max() absorption is idempotent anyway).
  }, [groupKey]);
  // Tabbed panels: one shared slot width for every panel type.
  const [panelWidth, setPanelWidth] = useState<number>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.panelWidth : undefined) ??
      PANEL_DEFAULT_WIDTH,
  );
  // True once the user manually dragged the slot width; a slot never dragged
  // auto-splits the row 40/60 again when it opens (see
  // PanelGroupState.panelWidthManual).
  const [panelWidthManual, setPanelWidthManual] = useState<boolean>(
    () =>
      (groupKey ? sessionUi.get(groupKey)?.panelWidthManual : undefined) ??
      false,
  );
  // The active panel tab id; null when no panel is open.
  const [activeTabId, setActiveTabId] = useState<string | null>(
    () => (groupKey ? sessionUi.get(groupKey)?.activePanel : undefined) ?? null,
  );
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  /**
   * 键盘现在在哪块 mod 面板里（tab id）。`$.ui.panes()` 的 `isFocused` 靠它
   * —— 这份状态只有 surface 知道（spec「面板的显示与焦点」）。
   */
  const [modFocusedTabId, setModFocusedTabId] = useState<string | null>(null);
  // Remote forward replies (desktopForwardPortResult) carry the requestId minted
  // in acquireForward; the map routes the reply to the preview tab that asked
  // for the tunnel so a sibling preview tab's URL is never overwritten.
  const forwardTabIdRef = useRef<Map<string, string>>(new Map());
  // Desktop preview fullscreen (spec: 预览面板全屏): the pane fills the content
  // area, the conversation column and the other panels are hidden until the
  // user toggles back (button or Esc). Per-pane: each ChatApp owns its panes.
  // Generalized to the tabbed panel slot (any active panel can go fullscreen).
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  // 「这一轮还在跑」：全屏里的浮动对话框据此在「输入卡」与「正在工作」之间切换
  // （spec desktop-preview.md 场景 9）。生成与斜杠命令都算——用户从浮动框发出的
  // 两者都必须看得见「已经发出去了」。
  const turnRunning = state.isStreaming || state.isCommandRunning;
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  /**
   * 行宽（`.chat-container` = 对话列 + 面板槽），用来按 spec
   * desktop-right-panel.md 场景 4 派生面板**有效宽度**。派生只作用在渲染期，绝不
   * 写回 `sessionUi`：窗口缩小得到的临时压缩，窗口放大后要回到用户设定的宽度。
   *
   * 采集对齐 Claude 桌面端（ResizeObserver + `window.resize` 双通道）：只听
   * window resize 会漏掉「分屏拖分隔条」「折叠面板」这类不改窗口却改行宽的路径。
   */
  const [chatRowWidth, setChatRowWidth] = useState<number | null>(null);
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null);
  const rowResizeCleanupRef = useRef<(() => void) | null>(null);
  // 回调 ref：元素挂上/摘下时同步建立与拆除监听（组件在多处 return 分支里渲染，
  // effect 依赖数组追不上这些分支切换）。
  const attachChatContainer = useCallback((el: HTMLDivElement | null) => {
    chatContainerRef.current = el;
    rowResizeObserverRef.current?.disconnect();
    rowResizeObserverRef.current = null;
    rowResizeCleanupRef.current?.();
    rowResizeCleanupRef.current = null;
    if (!el) return;
    const report = (): void => {
      const width = Math.round(el.getBoundingClientRect().width);
      // 只在整数像素变化时 setState：拖分隔条时宽度每帧都在变，亚像素抖动会让
      // 整个 ChatApp 无条件重渲染。
      setChatRowWidth((prev) => (prev === width ? prev : width));
    };
    report();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(report);
      observer.observe(el);
      rowResizeObserverRef.current = observer;
    }
    window.addEventListener("resize", report);
    rowResizeCleanupRef.current = () =>
      window.removeEventListener("resize", report);
  }, []);
  /**
   * 面板有效宽度 = `clamp(记忆宽度, PANEL_MIN_WIDTH, 行宽 − CHAT_MAIN_MIN_WIDTH)`
   * （spec desktop-right-panel.md 场景 4）。行宽还没量到（首帧 / 非桌面端）时退回
   * 记忆宽度。三个宽度出口 —— 槽位 inline `width`、面板 body 的 `common.width`、
   * 活动 preview guest 的 `width` —— 必须同源：否则被裁切时 guest 仍按记忆宽度
   * 排版，页面内容与可见区域错位。
   */
  /**
   * 对话信息栏此刻是否在屏上（spec desktop-session-rail.md 场景 1–4）：偏好开着
   * **且**行宽放得下。判据用行宽而不是窗口宽度——分屏时一个 pane 只有半窗宽。
   * 预览全屏时对话列缩成浮动对话框，列没有落脚处，一并收起。
   *
   * 「面板算不算占宽」只认 `panelExpanded`，**不是**槽位的渲染条件
   * （`panelExpanded || tabs.length > 0`）：折叠态槽位仍挂载，但那只是为了保活
   * preview guest / 终端 PTY，样式上是 `display:none`，一点宽度都不占（见槽位的
   * `display: panelExpanded ? undefined : "none"`）。早先这里抄了渲染条件，于是
   * 「展开过预览又折叠」的会话（tab 留着、面板藏着）把面板的记忆宽度照样从行宽里
   * 扣掉：1920 最大化下行宽 1659 扣掉 995 只剩 664，判成放不下，可屏幕上那 995
   * 一分都没占——列在明明够宽（≥ 640）的窗口里恒不出现，要一直拉到行宽 1895
   * （窗口约 2156）它才回来。判据必须与槽位的**占宽条件**同源，别再退回渲染条件。
   *
   * 面板优先：面板按用户拖出的宽度占位，列在扣掉面板之后剩下的行宽里再要自己的
   * 位置（面板开着时要 900 = 正文舒适宽 620 + 列 280，面板关着时要 640 = 正文最小
   * 360 + 列 280）—— 反过来「列在屏上就把面板压窄 280」会把面板压到 380，它的
   * 文件树按自己的宽度规则收起，用户拖好的宽度白丢。所以这里排在
   * `effectivePanelWidth` 之后算。
   */
  const sessionRailPanelOpen = panelExpanded;
  const effectivePanelWidth =
    chatRowWidth === null
      ? panelWidth
      : Math.max(
          PANEL_MIN_WIDTH,
          Math.min(
            panelWidth,
            Math.max(PANEL_MIN_WIDTH, chatRowWidth - CHAT_MAIN_MIN_WIDTH),
          ),
        );
  /**
   * 这一列此刻放不放得下（纯几何，与「有没有内容」无关）。取数也按它闸住：列自动
   * 让位（窄窗、面板占宽）时不该有 git 读取或 RPC 往返。
   *
   * 光有几何不够：行宽是实测值（首帧为 null），而「未量到」按首帧取舍算作放得下
   * —— 桌面端不画对话列的那个实例永远量不到，会一路放行。取数的闸门因此还要求
   * 这个实例真量到过行宽（见下）。
   */
  // 这一列在「新对话页」上整块不出现（spec desktop-session-rail.md 场景 55）：
  // 判据与欢迎页同一条 —— 还没有任何可见消息时不渲染、也不取数。界面上不渲染的
  // 隐藏 meta 用户消息（SessionStart hook 的 additionalContext，`isMeta: true`）
  // 不算消息。定义放在这里，是因为下面三处都要用它：取数闸门、列本身、顶栏 ⓘ。
  const hasVisibleMessages = state.messages.some(
    (m) => !(m.role === "user" && m.isMeta),
  );
  const showWelcome = !hasVisibleMessages;

  const sessionRailFits = isSessionRailVisible({
    enabled: sessionRailEnabled,
    rowWidth: chatRowWidth,
    panelOpen: sessionRailPanelOpen,
    panelWidth: effectivePanelWidth,
  });
  /**
   * 宿主侧已有数据里，这一列有没有东西可摆（不含两条 RPC 的产物）：它决定这一列
   * 画不画（`showSessionRail`）。不作为取数闸门 —— 两条 RPC 自己的产物也算内容，
   * 拿它闸会让连接器卡永远问不到（工作目录为空时那列只剩空壳）。
   */
  const sessionRailLocalContent =
    Boolean(effectiveWorkdir) ||
    state.tasks.length > 0 ||
    state.backgroundTasks.length > 0 ||
    conversationFiles.length > 0 ||
    // 服务卡只列「当前会话工作根声明过的服务」，运行状态由宿主推（场景 1/13）。
    devServersForWorkdir.length > 0 ||
    // 上下文卡现在是「这条会话在屏上就有一张卡」：用量未知（压缩刚收尾）时它换一行
    // 灰字而不是消失（场景 46/88），所以「这条会话有内容」就等于「这张卡有东西可摆」。
    // 原先这里是 `percent > 0` —— 那时 0 代表卡不渲染，留着它列会为一张看不见的卡
    // 占位（场景 8）；卡改成未知态之后那个闸已经没有意义了。
    hasVisibleMessages;
  // 列里各卡的取数（spec desktop-session-rail.md 故事 2）：都只在列真在屏上时问宿主
  // —— 列收起 / 让位时不该有 git 读取或 RPC 往返；生成结束时再取一次，这一轮的改动
  // 是那时才定下来的。
  //
  // 「真在屏上」= 会话已经开始（新对话页整列不出现，spec 场景 55）+ 没在全屏里
  // （全屏把列整块收起，与行宽无关）+ 偏好开着 + 行宽放得下 + **这个实例真的量到过
  // 行宽**。判据与下面的渲染闸同源，别只改一处。最后一条不能
  // 省：行宽是 `.chat-container` 的实测值，量不到就说明这个实例压根没挂对话列（桌面端
  // root 实例只画 DesktopShell、握手期只画占位），而几何判据把「还没量到」当成放得下
  // （首帧先画出来的取舍）。少了它，每切一次会话宿主就多收一轮 git 读取和一次
  // getMcpServers，屏幕上的列却只有一份（#3206）。
  const sessionRailDataEnabled =
    isDesktop &&
    !previewFullscreen &&
    !showWelcome &&
    sessionRailFits &&
    chatRowWidth !== null;
  // 连接器卡的归属键（spec desktop/desktop-session-rail.md 场景 27–29）：与上下文
  // 卡同源 —— pane 绑定的会话 id，插件端 / 远控页回落到 reducer 里的当前会话。这份
  // 列表是会话维度的（项目级 MCP 按会话起点目录解析），不是主机维度的。
  const railSessionId = boundSessionId ?? state.currentSession?.id;
  const sessionRailConnectors = useSessionRailConnectors(
    railSessionId,
    sessionRailDataEnabled,
    vscode,
  );
  // 「这一列此刻在不在屏上」：判据与列自己的渲染闸同一条（列本身与取数闸都读它）。
  // 放在这里是因为它依赖的两样都在上面：本机侧的内容（`sessionRailLocalContent`）
  // 与连接器 RPC 的产物。
  const sessionRailHasContent =
    sessionRailLocalContent || sessionRailConnectors.length > 0;
  // 这一列只长在桌面端的布局里（插件端 / 远控页没有这条列），所以 `isDesktop` 是
  // 这条闸的一部分：几何判据在插件端的实例上也可能算出「放得下」，而那里根本没有
  // 列 —— 少了这一段，插件端实例会为一条根本不存在的列去取数。
  const showSessionRail =
    isDesktop &&
    !previewFullscreen &&
    !showWelcome &&
    sessionRailHasContent &&
    sessionRailFits;
  // The shared panel slot; its left-edge drag handle (rendered once on the slot,
  // see .panel-slot-drag-handle) anchors on this element's fixed right edge.
  const panelSlotRef = useRef<HTMLDivElement>(null);
  // Desktop drag-and-drop file upload: a counter tracks nested dragenter /
  // dragleave so quick in/out passes don't flicker the overlay. Only real
  // file drags ("Files" in dataTransfer) raise the overlay — session/pane
  // split drags carry custom MIME types and are highlighted by
  // DesktopShell's insertion indicators instead.
  const [dragActive, setDragActive] = useState(false);
  const dragCounterRef = useRef(0);
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    dragCounterRef.current += 1;
    setDragActive(true);
  }, []);
  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    // Visual "copy" cursor hint. Some engines expose `dropEffect` as read-only
    // (older WebViews / third-party DataTransfer shims) and a rejected write
    // would abort the whole drop handler, so the write stays guarded.
    try {
      e.dataTransfer.dropEffect = "copy";
    } catch {
      // ignore: dropEffect is only a cursor hint
    }
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setDragActive(false);
    }
  }, []);
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setDragActive(false);
    const dropped = dropContents(e.dataTransfer);
    // 纯文件夹拖入（0 个文件）也要往下走：输入框要能告诉用户「文件夹没被添加」，
    // 而不是松开鼠标后什么都不发生（spec desktop-file-panel.md 场景 8）。
    if (dropped.files.length === 0 && dropped.folders.length === 0) return;
    messageInputRef.current?.uploadFiles(dropped);
  }, []);
  const panelWidthRef = useRef(panelWidth);
  const panelWidthManualRef = useRef(panelWidthManual);
  // Mirrors so the stable message listener can reach the panel logic (defined
  // below) without re-subscribing.
  const togglePanelRef = useRef<(kind: DesktopPanelKind) => void>(() => {});
  const ensureTabRef = useRef<(kind: DesktopPanelKind) => string | null>(
    () => null,
  );
  // Same TDZ pattern for the "open this panel" routing: `handleSendMessage` is
  // declared earlier than `tryOpenPanel`, and a `useCallback` dependency array
  // is evaluated at call time — referencing it directly there would throw.
  const tryOpenPanelRef = useRef<(kind: DesktopPanelKind) => boolean>(
    () => false,
  );
  // Same TDZ pattern for "open the background-task surface, optionally focused
  // on one task": the `/tasks` / `/workflows` routes and the transcript's tool
  // rows reach it before `openTasksSurface` is defined (spec
  // multi-agent/task-background-execution.md「从工具行进入后台任务详情」).
  const openTasksSurfaceRef = useRef<(taskId?: string) => void>(() => {});
  const panelDisabledRef = useRef<DesktopPanelKind[]>([]);
  const messageInputRef = useRef<MessageInputHandle>(null);

  const messageListRef = useRef<{
    scrollToBottom: (behavior?: ScrollBehavior) => void;
    pinToBottom: (behavior?: ScrollBehavior) => void;
    /** 取回一页之后落位（大纲点到还没加载的刻度，spec 场景 17）。 */
    jumpToMessage: (id: string) => void;
  }>(null);
  // 「回到最新」入口的定位锚（portal 宿主）：零高度、紧贴输入区上沿的一格。
  // 那颗按钮属于「输入框上方」这一层，不进消息流的布局（缘由见 MessageList 里
  // `jumpToBottomHost` 的注释）；用 state 而不是 ref，是为了节点挂上后能重渲染
  // 一次，把 portal 的目标交给 MessageList。
  const [jumpToBottomAnchor, setJumpToBottomAnchor] =
    useState<HTMLDivElement | null>(null);
  const stateRef = useRef(state);
  // 「最近目录」那条请求的 requestId：回执只认最后一次问出去的那条。远控页每开
  // 一次弹窗问一次，两次点击挨得近时先后两条回执会乱序到达，陈旧的那条会把整份
  // 列表覆盖回旧值（它是整份快照，不是增量）。
  const recentWorkdirsRequestRef = useRef<string | undefined>(undefined);
  // The pane this instance renders; undefined = the root instance (sidebar +
  // shell). Ref mirror for use inside stable callbacks.
  const paneIdRef = useRef<string | undefined>(paneId);
  // Latest mirrors for the once-registered message listener: whether this root
  // instance currently renders the pane rows (vs. the settings page / plugin
  // market / artifacts full page, which replace the rows and unmount the pane
  // ChatApps).
  const rowsVisibleRef = useRef(!settingsOpen && !pluginMarketOpen);
  rowsVisibleRef.current =
    !settingsOpen && !pluginMarketOpen && !artifactsOpen && !scheduledTasksOpen;

  // Keep stateRef in sync with state
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // 回滚回填的图片字节只服务于那一份草稿（它不会进宿主草稿）：换会话就当它没
  // 发生过，别让上一会话的图片留在内存里等一次文本巧合。
  const [rewindSource, setRewindSource] = useState(state.currentSession?.id);
  if (rewindSource !== state.currentSession?.id) {
    setRewindSource(state.currentSession?.id);
    setRewindDraft(null);
  }

  // 建议的前提是「一轮没在跑、草稿是空的」：开跑或换会话之后它就不成立了，
  // 留着会让用户按 Tab 把上一轮的建议填进新一轮的输入框。
  const [suggestionSource, setSuggestionSource] = useState({
    streaming: state.isStreaming,
    sessionId: state.currentSession?.id,
  });
  if (
    suggestionSource.streaming !== state.isStreaming ||
    suggestionSource.sessionId !== state.currentSession?.id
  ) {
    const startedStreaming = !suggestionSource.streaming && state.isStreaming;
    const switchedSession =
      suggestionSource.sessionId !== state.currentSession?.id;
    setSuggestionSource({
      streaming: state.isStreaming,
      sessionId: state.currentSession?.id,
    });
    if (startedStreaming || switchedSession) setModSuggestion(null);
  }

  useEffect(() => {
    effectiveWorkdirRef.current = effectiveWorkdir;
  }, [effectiveWorkdir]);

  useEffect(() => {
    settingsWorkdirRef.current = settingsWorkdir;
  }, [settingsWorkdir]);

  useEffect(() => {
    effectiveHostRef.current = effectiveHost;
  }, [effectiveHost]);

  useEffect(() => {
    paneHasContentRef.current = paneHasContent;
  }, [paneHasContent]);

  useEffect(() => {
    planContentRef.current = planContent;
  }, [planContent]);

  useEffect(() => {
    panelWidthRef.current = panelWidth;
  }, [panelWidth]);

  useEffect(() => {
    panelWidthManualRef.current = panelWidthManual;
  }, [panelWidthManual]);

  // Cache the whole panel group under the current session so it survives this
  // ChatApp being unmounted/remounted (pane moved across window rows) and so a
  // later session switch can restore it. Skipped on the render where the key
  // flips — the swap effect below re-seeds the state from the new key first.
  useEffect(() => {
    if (!groupKey || groupKey !== stateGroupKey) return;
    const snapshot: SessionUiState = {
      // 打底保留本 effect 不管的字段（上下文卡的构成报告按会话存，见
      // `ContextBreakdownSnapshot`）—— 全量写入不能把它们抹掉。
      ...sessionUi.get(groupKey),
      checked: tabs,
      panelWidth,
      panelWidthManual,
      activePanel: activeTabId,
      panelExpanded,
      planContent,
      diffTreeVisible,
      fileTreeVisible,
      fileTreeWidth,
      diffSelection,
      forward: currentForward,
      forwardError: previewForwardError,
      btwPanel,
    };
    sessionUi.set(groupKey, snapshot);
  }, [
    groupKey,
    stateGroupKey,
    tabs,
    panelWidth,
    panelWidthManual,
    activeTabId,
    panelExpanded,
    planContent,
    diffTreeVisible,
    fileTreeVisible,
    fileTreeWidth,
    diffSelection,
    currentForward,
    previewForwardError,
    btwPanel,
  ]);

  // Session switch **without a snapshot**: swap in the incoming session's
  // remembered panel group (empty when it has none — panels never leak across
  // sessions). Only the layout/check state is restored; panel content rebuilds
  // for the new context (diff refetches, preview reloads, terminal respawns). A
  // pane's new-session bucket migrates to the session id once the first message
  // binds one, keeping the setup made before sending it.
  //
  // 有快照的切换不归这里：消息处理器（activatePanelGroup）会先认领它，把组键
  // 提前写到 groupKeyRef，于是下面的守卫让本 effect 早退——播种、新会话桶迁移与
  // 停靠都在那一次提交里做完了。留下这个 effect 是为了「绑定变了但没有快照」
  // 的路径（会话被删/被释放、主机切换、恢复取消），它们的播种口径与
  // activatePanelGroup 共用 derivePanelState，两条路不会分叉。
  useEffect(() => {
    if (!paneId || !groupKey || groupKey === groupKeyRef.current) return;
    const prevKey = groupKeyRef.current;
    groupKeyRef.current = groupKey;
    // First try the incoming session's own entry; when this switch is the
    // first message binding a session to a `new:<paneId>` bucket, that bucket
    // migrates to the session id (move) so the pre-send setup survives.
    let group = sessionUi.get(groupKey);
    if (
      !group &&
      prevKey?.startsWith("new:") &&
      !groupKey.startsWith("new:") &&
      sentFromNewSessionRef.current
    ) {
      group = sessionUi.move(prevKey, groupKey);
    }
    sentFromNewSessionRef.current = false;
    // Fullscreen belongs to the outgoing session's preview tab — switching
    // sessions must always exit it (a pane rebinding away would otherwise carry
    // a stale true over and hide the conversation column + panel slot for good;
    // PM bug 3465519197988352「预览全屏叉掉后对话框消失」). Switching is the
    // universal escape hatch even if a close path ever misses its own reset.
    setPreviewFullscreen(false);
    // 新会话的 tabs 一起换掉，stateGroupKey 必须跟着同一个批换（见其声明处）——
    // 慢一个批就会在中间那一个提交里「新组名 + 旧 tabs」。
    setStateGroupKey(groupKey);
    // 与 activatePanelGroup 同一个归约入口（这里没有回放的 plan）。
    applyPanelGroup(derivePanelState(group, null, [], 0).group);
    // 切走的会话：它的 preview guest 不销毁，登记为停靠组保活（无上限、不逐出，
    // 见 utils/previewGuestKeep.ts）。登记必须落在这一个提交里——晚一个提交，槽位
    // 已按新会话重建，guest 会被连同销毁，「切走再切回不重载」就失效了。
    if (prevKey) {
      parkGroup(
        guestOwnerRef.current,
        prevKey,
        previewTabCount(sessionUi.get(prevKey)?.checked),
      );
    }
  }, [paneId, groupKey]);

  // /btw 面板随会话换：换到别的会话就换成它自己那份（没有就是 null —— 面板从不
  // 串对话），换回来则恢复离开时的样子，加载中的那份照样接着跑（spec 场景 14）。
  // 与上面的面板组同一套编排：本实例在会话切换时不重挂载（桌面 pane 按 paneId
  // 挂载、插件端 / 远控页连 id 都不变），只有 effect 能换掉本地镜像。
  useEffect(() => {
    if (btwKey === btwKeyRef.current) return;
    btwKeyRef.current = btwKey;
    setBtwStateKey(btwKey);
    setBtwPanel(btwKey ? (sessionUi.get(btwKey)?.btwPanel ?? null) : null);
  }, [btwKey]);

  // 本地镜像回写会话快照：流式每个分片都写一次，于是「切走那一刻的快照」就是
  // 当时屏幕上的样子，切回来原样播种。换键的那一个提交跳过——此时 btwStateKey
  // 还是上一个会话的、btwKeyRef 已指向新会话，写下去就把旧面板塞进新会话了。
  useEffect(() => {
    if (!btwStateKey || btwStateKey !== btwKeyRef.current) return;
    sessionUi.patch(btwStateKey, { btwPanel });
  }, [btwStateKey, btwPanel]);

  // 切到的会话重新成为前台：把它从保活台账里摘掉（guest 改由本实例的可见分支渲
  // 染）。必须等 state 真的换过去（stateGroupKey 与 tabs 同批切换）——在 swap
  // effect 里立刻摘掉的话，「新会话 tabs 还没进 state」的那一两个提交会既没有 live
  // 条目也没有停靠条目，常驻层整个消失，<webview> 被摘掉重建（保活失效）。重叠的
  // 那一个提交由 previewGuestEntries 的 key 去重兜住（两边 key 相同 → React 原地
  // 复用）。
  useEffect(() => {
    if (stateGroupKey) unparkGroup(stateGroupKey);
  }, [stateGroupKey]);

  // 实例卸载（分屏关闭 / 窗口关闭）：名下的停靠 guest 随之销毁。
  useEffect(() => {
    const owner = guestOwnerRef.current;
    return () => releaseParkedGroups(owner);
  }, []);

  // ── 会话激活：面板组在哪一批里换 ──────────────────────────────────────
  //
  // 宿主把「这个 pane 现在绑哪条会话」放在 `desktopPanes` 里推，把会话快照（含
  // 待恢复的 ExitPlanMode plan）放在 `setInitialState` 里推。两条消息可能落进
  // 同一个 React 提交（宿主背靠背发），也可能各占一个提交。此前「从缓存播种整个
  // 面板组」写在 swap effect 里、「把 plan 打开成标签」写在另一个 effect 里，靠
  // 「后者声明在前者之后」仲裁——正确性押在 React 保证同一次提交内 effect 按声明
  // 顺序执行上，改一次声明顺序就会静默丢掉刚打开的 plan 标签。
  //
  // 现在不押顺序：快照的消息处理器自己认领这次切换——从绑定的同步镜像
  // （utils/paneBindings.ts）取出即将生效的组键、按纯函数（utils/panelState.ts）
  // 归约出整份面板状态、连同 plan 路由一次提交；同时把 groupKeyRef 先指到新键，
  // 于是 groupKey 变化触发的 swap effect 自然早退（它只剩「没有快照的绑定变化」
  // 这一种情形）。
  /** 把一整组面板状态应用到本地镜像（React 会把这一批 setState 合成一次提交）。 */
  const applyPanelGroup = (group: DerivedPanelGroup): void => {
    setTabs(group.tabs);
    setActiveTabId(group.activeTabId);
    setPanelExpanded(group.panelExpanded);
    setPlanContent(group.planContent);
    setPanelWidth(group.panelWidth);
    setPanelWidthManual(group.panelWidthManual);
    setDiffTreeVisible(group.diffTreeVisible);
    setFileTreeVisible(group.fileTreeVisible);
    setFileTreeWidth(group.fileTreeWidth);
    setDiffSelection(group.diffSelection);
    setCurrentForward(group.forward);
    setPreviewForwardError(group.forwardError);
  };

  /**
   * 认领一次会话激活：换组键 + 播种面板组 + 路由回放的 plan，全在同一批里。
   * 调用方是 setInitialState 的消息处理器（`nextKey` 来自绑定镜像、且确实换了组）。
   */
  const activatePanelGroup = (
    nextKey: string,
    replayPlan: string | null,
  ): void => {
    const prevKey = groupKeyRef.current;
    // 先指到新键：`groupKey` 随 `desktopPanes` 变成新会话的那次渲染之后，
    // swap effect 看到两者相等就直接早退——播种已经在这里做完了。
    groupKeyRef.current = nextKey;
    // 与 swap effect 同一套缓存读取/迁移：新会话桶 `new:<paneId>` 在首个消息
    // 绑定会话那一次搬到 sessionId 名下。
    let group = sessionUi.get(nextKey);
    if (
      !group &&
      prevKey?.startsWith("new:") &&
      !nextKey.startsWith("new:") &&
      sentFromNewSessionRef.current
    ) {
      group = sessionUi.move(prevKey, nextKey);
    }
    sentFromNewSessionRef.current = false;
    const derived = derivePanelState(
      group,
      replayPlan,
      tabsRef.current,
      tabSeqRef.current.plan,
    );
    tabSeqRef.current.plan = derived.planSeq;
    // 切走的会话：它的 preview guest 不销毁，登记为停靠组保活（无上限、不逐出，
    // 见 utils/previewGuestKeep.ts）。同步调用、与下面的 setState 同一批——比放在
    // swap effect 里更直接，也不再有「登记晚一个提交，槽位已按新会话重建、guest
    // 被连同销毁」的窗口。
    if (prevKey) {
      parkGroup(
        guestOwnerRef.current,
        prevKey,
        previewTabCount(sessionUi.get(prevKey)?.checked),
      );
    }
    // 全屏属于上一条会话的预览 tab：换会话一律退出（理由见 swap effect）。
    setPreviewFullscreen(false);
    // `stateGroupKey` 必须与上面那批 state 同批切换（见其声明处）。
    setStateGroupKey(nextKey);
    applyPanelGroup(derived.group);
    if (derived.planRoute === "guarded") {
      // 目标组缓存里没有 plan 标签、屏幕上也没有：走带守卫的打开路径（标签上限
      // + 空间守卫）。它追加到上面刚排队的播种结果之后。
      ensureTabRef.current("plan");
    }
  };

  /**
   * 把快照带回来的 ExitPlanMode plan 落到面板上。三条规则在
   * {@link derivePanelState} 里；这里只负责选目标组并把结果应用掉。
   */
  const routeReplayPlan = (replayPlan: string): void => {
    const prevKey = groupKeyRef.current;
    // 即将生效的组键 = 宿主最后一次推来的绑定（utils/paneBindings.ts 的同步
    // 镜像）。不用快照里的 session id：宿主是「先推绑定、再推快照」，快照到达
    // 时绑定已经是新的，但两次推送可能落进同一个提交，此刻 props 还是旧的。
    // 恢复途中（快照带着恢复目标、绑定还没换）镜像里也还是旧绑定，于是这里算
    // 出的就是旧键——正是那条路要的「plan 落在屏幕上这一组」，不需要额外判据。
    const nextKey = paneId ? paneSessionKey(paneId) : undefined;
    if (nextKey && nextKey !== prevKey) {
      activatePanelGroup(nextKey, replayPlan);
      return;
    }
    // 没有换会话（或者根本不是 pane 实例）：plan 落在屏幕上这一组上。
    setPlanContent(replayPlan);
    if (!groupKey) {
      // 插件端 / 远控页没有面板组、也没有 swap effect 会播种 tabs：committed
      // 列表就是当前这一份，缺 plan 标签就走带守卫的打开路径。（远控页本来就
      // 不显示 plan 面板，isRemotePage 在消息处理器里已拦掉。）
      if (!tabsRef.current.some((t) => t.kind === "plan")) {
        ensureTabRef.current("plan");
      }
      return;
    }
    const derived = derivePanelState(
      sessionUi.get(groupKey),
      replayPlan,
      tabsRef.current,
      tabSeqRef.current.plan,
    );
    tabSeqRef.current.plan = derived.planSeq;
    if (derived.planRoute === "flip") {
      // 缓存落后于屏幕（没有 plan 标签、屏幕上却有）：按归约结果整体替换。
      setTabs(derived.group.tabs);
      setActiveTabId(derived.group.activeTabId);
      setPanelExpanded(derived.group.panelExpanded);
    } else if (derived.planRoute === "guarded") {
      ensureTabRef.current("plan");
    }
  };

  useEffect(() => {
    paneIdRef.current = paneId;
  }, [paneId]);

  // Auto-dismiss the queue-edit warning banner
  useEffect(() => {
    if (!queueEditWarning) return;
    const timer = setTimeout(() => setQueueEditWarning(null), 4000);
    return () => clearTimeout(timer);
  }, [queueEditWarning]);

  // Desktop: reset the worktree *branch* when the branch list changes (i.e. the
  // workdir was re-queried). Default to the new repo's current branch — but the
  // checked state is the user's device-level memory, so switching directories
  // must not touch it (spec desktop/desktop-sessions.md 场景 13).
  const [worktreeSource, setWorktreeSource] = useState<unknown>(undefined);
  if (worktreeSource !== gitBranches) {
    setWorktreeSource(gitBranches);
    setWorktreeBranch(gitBranches?.current ?? "");
  }

  // Handle messages from VS Code extension. The listener is registered once
  // via useHostMessage (stable listener, latest handler per render); every
  // mutable capture below is a ref or a stable setState, so per-render
  // recreation is behavior-identical to the previous once-registered closure.
  //
  // The pane this instance consumes a message when it is tagged with its own
  // id; messages tagged for a sibling pane are ignored here.
  //
  // The root instance (myPane === undefined) consumes window-global UNTAGGED
  // messages (workdir/sessions/panes/account/toast…) — the sidebar's data.
  // Pane-tagged pushes go to the pane that owns the session; the root only
  // consumes them while the pane rows are hidden (settings page / session
  // board replace the rows and unmount the pane ChatApps), because the host
  // still tags those replies (project settings, hooks/mcp config) to the
  // focused pane. While the rows are visible the target pane is mounted and
  // owns its tagged pushes — the root must not ALSO consume them or the same
  // dialog/toast would render twice, once over the shell and once inside the
  // pane (spec「启动即单个分屏」).
  const myPane = paneIdRef.current;
  const forThisPane = (message: { paneId?: string }): boolean => {
    if (myPane !== undefined) return message.paneId === myPane;
    if (message.paneId === undefined) return true;
    // While the rows are visible, tagged pushes belong to the mounted pane
    // instance; once the rows are hidden the target pane is unmounted and
    // only the root can take the reply (see the rationale above).
    return !rowsVisibleRef.current;
  };
  // 保活结束是全局广播（没有 paneId），每块 pane 都会收到：分屏时由各 pane 自
  // 己持有、渲染期再按 sessionId 只显示匹配的那一条，root 只在没有分屏、或行
  // 被设置页/插件市场替换掉（pane 已卸载）时代持（spec desktop-keep-awake 故事 4）。
  const ownsKeepAwakeNotice = (sessionId?: string): boolean => {
    if (myPane !== undefined) {
      // 带 sessionId：每块 pane 都可以持有，渲染期按会话过滤（同一时刻只有对得
      // 上的那一块真显示）。不带：谁都对得上，只能让聚焦的那块弹。
      if (sessionId !== undefined) return true;
      return myPane === (host?.focusedPaneId ?? host?.panes?.[0]?.paneId);
    }
    return (host?.panes?.length ?? 0) === 0 || !rowsVisibleRef.current;
  };
  // /btw 回包的归属路由（spec commands/btw-command.md「Webview 端继续提问」）：
  // 回包带 requestId，归属会话按它反查——在途的那轮可能在用户切走之后才回来，
  // 它得落回自己那个会话的快照，而不是屏幕上的这一个。落到当前会话走本地
  // setState（回写 effect 负责入快照），落到别的会话直接 patch 快照。
  // 宿主没回填 requestId 时退回「在途 + 问题文本相同」（老版本宿主）。
  // 查不到归属时按「就是屏幕上的这份」处理：可能快照还没写进那一条 loading 轮，
  // 而 fold 只动匹配的轮次，误伤不了别的侧聊。
  const routeBtwReply = (
    requestId: string | undefined,
    question: string,
    fold: (turns: BtwTurn[]) => BtwTurn[],
  ) => {
    const owner = sessionUi.keyByBtwReply(requestId, question);
    if (!owner || owner === btwKeyRef.current) {
      // 归属就是这个会话（或快照还没来得及写、暂时查不到）：作用在本地镜像上，
      // 回写 effect 负责入快照。fold 只动匹配的轮次，所以查不到归属时也不会
      // 误伤屏幕上的别的侧聊。
      setBtwPanel((panel) =>
        panel ? { ...panel, turns: fold(panel.turns) } : panel,
      );
      return;
    }
    const cached = sessionUi.get(owner)?.btwPanel;
    if (cached)
      sessionUi.patch(owner, {
        btwPanel: { ...cached, turns: fold(cached.turns) },
      });
  };
  // 上翻取更早（spec ui/message-rendering-system.md「首屏一页，上翻按需取更早」）：
  // 「还有没有更早」由宿主的回包决定，页面只负责在滚到顶时开口要、把回来的一页接在
  // 列表前面。归属键是 requestId——用户在顶部停留会连续翻页，晚到的旧页必须丢弃。
  const [hasEarlier, setHasEarlier] = useState(false);
  /**
   * 会话转录超过宿主能读的上限（SDK 的 `TRANSCRIPT_BYTES_MAX`）：更早那段取不
   * 出来。跟着每次取页回包走——截断是**这条会话**的属性，换会话时按新回包重置。
   */
  const [earlierTruncated, setEarlierTruncated] = useState(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const earlierRequestRef = useRef<string | undefined>(undefined);
  const earlierSeqRef = useRef(0);
  // anchorLost 的退让：换已加载列表里的下一个 id 再试，最多这么多次。
  const earlierAnchorAttemptsRef = useRef(0);
  const messagesRef = useRef(state.messages);
  messagesRef.current = state.messages;

  const sendLoadEarlier = (before: string, limit?: number) => {
    const requestId = `earlier-${++earlierSeqRef.current}`;
    earlierRequestRef.current = requestId;
    setIsLoadingEarlier(true);
    const pid = paneIdRef.current;
    const payload = {
      command: "loadEarlierMessages",
      before,
      requestId,
      // 填窗一次多要几页的量（800），上翻一页 200（MessageList 的 EARLIER/FILL_PAGE_SIZE）。
      // 不带 = 宿主按默认页大小给，老宿主不看这个字段。
      ...(limit === undefined ? {} : { limit }),
    };
    vscode.postMessage(
      pid === undefined ? payload : { ...payload, paneId: pid },
    );
  };

  // 滚动条大纲的两个数据面（spec ui/transcript-outline.md「刻度覆盖整条会话」）：
  // 刻度本身的索引来自宿主的一次转录查询；点在**还没加载进窗口**的刻度上时，再按
  // 「以它为起点的一页」取那一页、整表替换窗口后落位。两者都只带 requestId 归属，
  // 晚到的回包（已经点了下一条 / 换了会话）直接丢弃。
  const [outlineEntries, setOutlineEntries] = useState<
    TranscriptOutlineEntry[]
  >([]);
  // 窗口停在历史里（这一页之后还有内容）：底部入口改成「回到最新一页」（场景 18）。
  const [hasLater, setHasLater] = useState(false);
  // 正在为哪条刻度取页（刻度上的进行中指示），以及取页失败时的提示（场景 17）。
  const [pendingJumpId, setPendingJumpId] = useState<string | undefined>(
    undefined,
  );
  const [failedJumpId, setFailedJumpId] = useState<string | undefined>(
    undefined,
  );
  const outlineRequestRef = useRef<string | undefined>(undefined);
  const outlineSeqRef = useRef(0);
  const pageRequestRef = useRef<string | undefined>(undefined);
  const pageSeqRef = useRef(0);
  const pageAnchorAttemptsRef = useRef(0);
  // 这一次取页是为了什么：「跳到这一条」还是「回到最新一页」。回包落库之后由下面
  // 那个 effect 兑现——落位要读刚提交的新窗口，不能在 dispatch 同一个事件里做。
  const pageIntentRef = useRef<
    { kind: "jump"; id: string } | { kind: "latest" } | undefined
  >(undefined);
  const pageLandedRef = useRef(false);
  const failedJumpTimerRef = useRef<number | undefined>(undefined);

  const sendTranscriptOutline = () => {
    const requestId = `outline-${++outlineSeqRef.current}`;
    outlineRequestRef.current = requestId;
    const pid = paneIdRef.current;
    const payload = { command: "getTranscriptOutline", requestId };
    vscode.postMessage(
      pid === undefined ? payload : { ...payload, paneId: pid },
    );
  };

  /**
   * 取一页：带 `from` = 以这条刻度为起点（含它）的一页；不带 = 尾页（「回到最新
   * 一页」，场景 18）。页大小由宿主按自己的上限给，页面不传。
   */
  const sendMessagePage = (from?: string) => {
    const requestId = `page-${++pageSeqRef.current}`;
    pageRequestRef.current = requestId;
    pageIntentRef.current = from
      ? { kind: "jump", id: from }
      : { kind: "latest" };
    setPendingJumpId(from);
    setFailedJumpId(undefined);
    if (failedJumpTimerRef.current !== undefined) {
      window.clearTimeout(failedJumpTimerRef.current);
      failedJumpTimerRef.current = undefined;
    }
    const pid = paneIdRef.current;
    const payload = {
      command: "loadMessagePage",
      ...(from === undefined ? {} : { from }),
      requestId,
    };
    vscode.postMessage(
      pid === undefined ? payload : { ...payload, paneId: pid },
    );
  };

  /**
   * 锚点丢了（那条消息已经被 rewind / clear 删掉）：换成索引里**下一条仍然存在**
   * 的刻度重试，最多三次；仍失败就停在原地、保留当前窗口，并给一次失败提示 ——
   * 不清空列表，也不假装「这条会话到这里就结束了」（场景 17）。
   */
  const retryPageAnchor = (lost: string | undefined) => {
    const attempt = pageAnchorAttemptsRef.current + 1;
    pageAnchorAttemptsRef.current = attempt;
    const at = outlineEntries.findIndex((entry) => entry.id === lost);
    const next =
      at >= 0 && at + 1 < outlineEntries.length
        ? outlineEntries[at + 1].id
        : undefined;
    if (next && attempt <= EARLIER_ANCHOR_RETRY_LIMIT) {
      sendMessagePage(next);
      return;
    }
    pageIntentRef.current = undefined;
    setPendingJumpId(undefined);
    setFailedJumpId(lost);
    if (failedJumpTimerRef.current !== undefined) {
      window.clearTimeout(failedJumpTimerRef.current);
    }
    failedJumpTimerRef.current = window.setTimeout(() => {
      failedJumpTimerRef.current = undefined;
      setFailedJumpId(undefined);
    }, 4000);
  };

  // 取回的一页提交之后兑现意图：跳到那一条（落位 + 钉住高亮）或回到最新（钉底）。
  // 挂在 `state.messages` 上而不是 dispatch 之后直接调——jumpToMessage 要读到刚
  // 替换进来的窗口，否则它找的还是旧列表。
  useEffect(() => {
    if (!pageLandedRef.current) return;
    pageLandedRef.current = false;
    const intent = pageIntentRef.current;
    pageIntentRef.current = undefined;
    setPendingJumpId(undefined);
    pageAnchorAttemptsRef.current = 0;
    if (intent?.kind === "jump") {
      messageListRef.current?.jumpToMessage?.(intent.id);
    } else if (intent?.kind === "latest") {
      // 尾页到手之后才敢钉底：历史窗口里的「底」不是会话的底（场景 18）。
      messageListRef.current?.pinToBottom?.("auto");
    }
  }, [state.messages]);

  // 「对话框占着键」：这几类弹层此刻压在输入区上（回滚 / 清空 / 换模型 / 插件
  // 变更 / 草稿丢弃 / 选目录），用户填进去看不见，所以 `$.prompt.fill` 与
  // `prompt.suggest` 按「接不了」作答 —— 两处共用同一份判据，免得两条通道对
  // 「界面现在能不能接」给出不同答案。
  // 确认卡不在名单里：它已经挪进消息流（spec ui/confirm-ui.md「确认卡长在消息流
  // 里」），确认期间输入框照常挂着、照常能打能发，把它算成「占着键」只会对着一个
  // 明明能用的输入框回 `{ filled: false }`。
  const composerBlockedByDialog = () =>
    sessionFolderMissing ||
    pendingRewindId !== null ||
    pendingClearConfirm ||
    pendingModelSwitch !== null ||
    pluginChangePending ||
    draftDiscardOpen;

  const handleMessage = (message: MessageEvent["data"]) => {
    // Desktop plan panel: route an ExitPlanMode plan to the plan pane (opens
    // it on the first plan, then keeps the latest plan until the user closes
    // the pane). Shared by showConfirmation and the setInitialState replay.
    const routePlanToPanel = (planContent: unknown) => {
      if (typeof planContent !== "string" || planContent.trim() === "") return;
      setPlanContent(planContent);
      // The plan tab is unique — only open it when none is open yet, so an
      // updated plan never yanks the active tab away mid-conversation.
      if (!tabsRef.current.some((t) => t.kind === "plan")) {
        ensureTabRef.current("plan");
      }
    };

    switch (message.command) {
      case "updateMessages":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_MESSAGES", payload: message.messages });
        // 整表替换之后，上翻的开关回到宿主说的那一份（缺省 = 老宿主，不提供上翻）。
        setHasEarlier(message.hasEarlier === true);
        // 截断是**这条会话的转录**属性，不是这一份列表的属性：压缩兜底那条
        // `updateMessages` 只带列表、不带这个字段，缺席就保持原状（与
        // `hasEarlier` 缺省按 false 不同——那里缺席确实意味着「不支持上翻」）。
        if (message.truncated !== undefined) {
          setEarlierTruncated(message.truncated);
        }
        setIsLoadingEarlier(false);
        earlierAnchorAttemptsRef.current = 0;
        // 换会话 / 回滚 / 清理之后窗口就是整份会话，不再是历史里的那一页。
        setHasLater(false);
        // 刻度按新会话重建：先丢掉上一份索引（否则新会话会短暂挂着旧刻度，
        // 违场景 12），再要一份新的——取不到就按已加载的消息画（场景 20）。
        setOutlineEntries([]);
        sendTranscriptOutline();
        break;
      case "transcriptOutline":
        if (!forThisPane(message)) break;
        // 晚到的索引（已经换了会话、或又发了一次）丢弃。
        if (message.requestId !== outlineRequestRef.current) break;
        setOutlineEntries(message.items);
        break;
      case "messagePage":
        if (!forThisPane(message)) break;
        if (message.requestId !== pageRequestRef.current) break;
        if (message.anchorLost) {
          // 那条消息已经被 rewind / clear 删掉：换下一条仍在的刻度重试，别把
          // 「锚点没了」当成「到顶了」（场景 17）。
          retryPageAnchor(message.from);
          break;
        }
        // 整表替换：这一页就是全窗口（不是插在前面），「还有没有更早」按回包里
        // 那份走 —— 跳转成功后的窗口以跳转为准（场景 17 / 边界情况）。
        dispatch({ type: "SET_MESSAGES", payload: message.messages });
        setHasEarlier(message.hasMore === true);
        setHasLater(message.hasLater === true);
        setEarlierTruncated(message.truncated === true);
        pageLandedRef.current = true;
        break;
      case "earlierMessages":
        if (!forThisPane(message)) break;
        // 晚到的旧页（用户已经翻走 / 会话已换）丢弃。
        if (message.requestId !== earlierRequestRef.current) break;
        if (message.anchorLost) {
          // 锚点在转录里没了（rewind / 截断 / 换会话）：换成已加载列表里的下一个
          // id 再试，**不要**当成「没有更早」——判错这段历史就再也翻不出来。
          const attempt = earlierAnchorAttemptsRef.current + 1;
          const next = messagesRef.current[attempt]?.id;
          earlierAnchorAttemptsRef.current = attempt;
          if (next && attempt <= EARLIER_ANCHOR_RETRY_LIMIT) {
            sendLoadEarlier(next);
          } else {
            setIsLoadingEarlier(false);
            setHasEarlier(false);
          }
          break;
        }
        earlierAnchorAttemptsRef.current = 0;
        if (message.truncated) setEarlierTruncated(true);
        dispatch({ type: "PREPEND_MESSAGES", payload: message.messages });
        setHasEarlier(message.hasMore);
        setIsLoadingEarlier(false);
        break;
      case "updateTasks":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_TASKS", payload: message.tasks });
        if (message.isTaskListCollapsed !== undefined) {
          dispatch({
            type: "SET_TASK_LIST_COLLAPSED",
            payload: message.isTaskListCollapsed,
          });
        }
        break;
      // 机器侧最近打开的工作目录（远控 Web 页「新建会话」）：每开一次弹窗问一次，
      // 宿主回整份列表。它与会话列表无关——会话全删光之后仍然有内容，这正是它
      // 存在的理由（spec core/recent-workdirs.md）。
      case "recentWorkdirsResponse":
        if (!forThisPane(message)) break;
        if (message.requestId !== recentWorkdirsRequestRef.current) break;
        dispatch({
          type: "SET_RECENT_WORKDIRS",
          payload: message.dirs,
        });
        break;
      // 会话列表的标记（远控 Web 页）：远程 shim 在每次重读后整组重发，四个集合
      // 一次给全（见 SET_SESSION_STATUS）。**四个都要原样搬过去**——reducer 是整组
      // 替换，少搬一个就等于把它清空：`worktrees` 丢了，删除确认卡就不说工作树、
      // `removeWorktree` 变成 false（目录留在磁盘上）；`background` 丢了，「有后台
      // 任务在跑」的蓝点永远不亮。打开列表页本身就会重读一次并收到这条报文，所以
      // 漏一个字段是必现的，不是偶发。
      case "updateSessionStatus":
        if (!forThisPane(message)) break;
        dispatch({
          type: "SET_SESSION_STATUS",
          payload: {
            waiting: message.waiting,
            running: message.running,
            background: message.background,
            worktrees: message.worktrees,
          },
        });
        break;
      // Web Push 开关的状态（远控 Web 页）：页面挂载时问一次，之后开 / 关各答一次，
      // 每次都把四个事实整组发回来 —— 菜单照**当前事实**渲染，不做乐观猜测（spec
      // remote/remote-pwa.md「锁屏也能知道」场景 6/7）。
      case "pushState":
        if (!forThisPane(message)) break;
        setPushState({
          supported: message.supported,
          subscribed: message.subscribed,
          needsHomeScreen: message.needsHomeScreen,
          reason: message.reason,
        });
        break;
      case "updateBackgroundTasks":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_BACKGROUND_TASKS", payload: message.tasks });
        break;
      case "updateWorkflowRuns":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_WORKFLOW_RUNS", payload: message.runs });
        break;
      // ---- 开发服务器（spec desktop/desktop-dev-servers.md）----------------------
      // 快照与日志都是**广播**（不带 requestId）：晚到 = 新事实，收到就覆盖/追加。
      // pane 归属不在这里判 —— 每个工作根各自按 `entry.workdir` 过滤，多分屏里
      // 各看各的会话。
      case "devServersChange": {
        const servers = (message.servers ?? []) as DevServerEntry[];
        const prev = devServersPrevRef.current;
        devServersPrevRef.current = servers;
        setDevServers(servers);
        if (message.unavailableByWorkdir) {
          setDevServerUnavailable(
            message.unavailableByWorkdir as Record<string, number>,
          );
        }
        // 新一轮（starting）清掉上一轮日志（场景 18：重跑即清空）。宿主的环形缓冲
        // 已经换了，这里不跟着丢的话，先打开的日志区会一直显示上一次运行的内容。
        const restarted = servers.filter(
          (entry) =>
            entry.status === "starting" &&
            prev.find((p) => p.id === entry.id)?.status !== "starting",
        );
        if (restarted.length > 0) {
          setDevServerLogs((cur) => {
            let changed = false;
            const next = { ...cur };
            for (const entry of restarted) {
              if (next[entry.id] !== undefined) {
                delete next[entry.id];
                changed = true;
              }
            }
            return changed ? next : cur;
          });
        }
        // 失败自动展开日志（场景 8）：先补一份历史缓冲 —— 失败通常发生在用户打开
        // 面板之前，只靠随后的追加只能看到半截。
        // 根实例与每个 pane 实例都会收到这条广播（它没有 paneId 可归属）。快照各自
        // 留一份是必须的，但「自动展开日志区 + 补拉历史」是**可见副作用**，只能由
        // 当前真正在显示界面的那个实例做，判据与 forThisPane 注释里的
        // rowsVisibleRef 同源（pane 行可见时根实例是隐藏的）。
        const visibleInstance = myPane !== undefined || !rowsVisibleRef.current;
        const newlyFailed = visibleInstance
          ? servers.find(
              (entry) =>
                entry.status === "failed" &&
                prev.find((p) => p.id === entry.id)?.status !== "failed",
            )
          : undefined;
        if (newlyFailed) {
          setDevServerLogsOpenId(newlyFailed.id);
          devServerRequestRef.current += 1;
          vscode.postMessage({
            command: "desktopDevServerLogs",
            ...(paneIdRef.current ? { paneId: paneIdRef.current } : {}),
            id: newlyFailed.id,
            requestId: `dev-server-${devServerRequestRef.current}`,
          });
        }
        break;
      }
      case "devServerLogAppend": {
        // 广播、带 serverId 不带 paneId：按 id 落进各自的缓冲即可，晚到即新事实。
        const serverId = message.serverId as string;
        const lines = (message.lines ?? []) as DevServerLogLine[];
        if (lines.length === 0) break;
        setDevServerLogs((cur) => {
          const merged = [...(cur[serverId] ?? []), ...lines];
          // 宿主已按 1000 行切过环；这里再兜一层，防止一次晚到的追加把渲染量推爆。
          return {
            ...cur,
            [serverId]:
              merged.length > 1000
                ? merged.slice(merged.length - 1000)
                : merged,
          };
        });
        break;
      }
      case "desktopDevServerLogsResult": {
        // 回包带 paneId（宿主原样回带请求的那个）⇒ 按归属过滤，别让别的分屏的
        // 日志落进来。
        if (!forThisPane(message)) break;
        // 打开日志区时补的那份历史：整份替换（宿主给的就是当前环形缓冲）。
        const serverId = message.serverId as string;
        setDevServerLogs((cur) => ({
          ...cur,
          [serverId]: (message.lines ?? []) as DevServerLogLine[],
        }));
        break;
      }
      case "desktopDevServerStartResult":
      case "desktopDevServerStopResult":
      case "desktopDevServerStopAllResult":
      case "desktopDevServerAddResult": {
        if (!forThisPane(message)) break;
        // 这几种动作只可能由用户当面触发，失败必须给一句 top toast —— 静默失败读
        // 起来就是「点了没反应」（场景 8/21 的提示都从这里出口）。
        if (message.ok === false) {
          devServerToastRef.current += 1;
          setToasts((prev) => [
            ...prev,
            {
              id: `dev-server-toast-${devServerToastRef.current}`,
              message: (message.error as string) || "操作失败",
              type: "error",
            },
          ]);
        }
        break;
      }
      case "desktopDevServersDiscoverResult": {
        if (!forThisPane(message)) break;
        const target = devServerDiscoverTargetRef.current;
        // 晚到的旧请求（用户已经切走再进来）直接丢：它也带着自己的 requestId。
        if (target === null || target.requestId !== message.requestId) break;
        devServerDiscoverTargetRef.current = null;
        setDevServerCandidates({
          workdir: target.workdir,
          list: (message.candidates ?? []) as DevServerCandidate[],
        });
        break;
      }
      case "updateSelection":
        if (!forThisPane(message)) break;
        dispatch({ type: "UPDATE_SELECTION", payload: message.selection });
        break;
      case "updatePermissionMode":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_PERMISSION_MODE", payload: message.mode });
        break;
      case "updateWorkdir":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_WORKDIR", payload: message.workdir });
        break;
      case "desktopScheduledTasks":
        // 页面自己会用这份快照渲染列表；这里只挑出徽标那三档（见 state 注释）。
        setScheduledTasksBadge(
          scheduledTasksBadgeOf(
            (message.tasks ?? []) as ScheduledTaskView[],
            (message.runs ?? []) as ScheduledTaskRunView[],
          ),
        );
        break;
      case "desktopGitBranches":
        // 带 host 的回执是定时任务表单的问题（宿主按任务那台主机问的），不是
        // 分屏选择器的那一份：它不进按 workdir 键控的分屏缓存，否则同一路径在
        // 另一台主机上的结论会覆盖这里（spec automation/scheduled-tasks.md）。
        if (message.host !== undefined) break;
        // Per-pane branch list reply (FR-052). Routed by paneId so a sibling
        // pane's reply never overwrites this pane's selector. The result is
        // keyed by the workdir it was queried for (null = not a git repo), so
        // a stale reply for a directory the user has since switched away from
        // is quarantined instead of shown over the current directory.
        if (!forThisPane(message)) break;
        setPaneGitBranches((cur) => ({
          ...cur,
          [message.workdir]: message.result
            ? {
                branches: message.result.branches ?? [],
                current: message.result.current ?? "",
                // 宿主说「git 根本没起来」时这组控件不消失、只是不可操作
                // （spec desktop/desktop-sessions.md 场景 4）；普通非仓库目录
                // 仍是 result: null ⇒ 整行隐藏。
                gitUnavailable: message.result.reason === "git-unavailable",
                platform: message.result.platform,
              }
            : null,
        }));
        // Clear the loading state only for the workdir this reply is for — a
        // late reply for a directory the user already switched away from must
        // not hide the placeholder of the in-flight query for the new one.
        setBranchesOverdueFor((cur) => (cur === message.workdir ? null : cur));
        // 回执也可能落在阈值**之前**（本地非 git 目录：git 立刻报错），那时
        // `branchesOverdueFor` 还是 null，上面这行什么也没清，计时器照样在
        // 300ms 后点亮占位行、而不会再有一次回执把它收掉。所以这里还要拆掉
        // 本次查询的计时器。
        const pendingQuery = branchQueryTimerRef.current;
        if (pendingQuery && pendingQuery.workdir === message.workdir) {
          clearTimeout(pendingQuery.timer);
          branchQueryTimerRef.current = null;
        }
        break;
      case "desktopWorktreeCreated":
        // Worktree creation finished (success or failure) — clear the
        // "worktree 创建中" indicator.
        if (!forThisPane(message)) break;
        setWorktreeCreating(false);
        break;
      case "desktopResumeSessions":
        // Reply to /resume's disk scan (one-shot: a newer request supersedes
        // this one). An error reply means the host could not be read — the
        // host already explained why via toast, so close instead of showing an
        // empty list that would read as "no history".
        if (String(message.requestId) !== resumeRequestIdRef.current) break;
        setResumeLoading(false);
        if (message.error) {
          setResumePickerOpen(false);
          break;
        }
        setResumeSessions(message.sessions ?? []);
        break;
      case "resumeDiskSessions": {
        // Reply to the remote page's `/resume` scan. One-shot like the desktop
        // one: a newer request (or a closed page, which clears the ref)
        // supersedes it. An error reply keeps the page open with the reason —
        // unlike the desktop path there is no toast on this side, so closing
        // would leave the user with nothing.
        const reply = message as unknown as {
          requestId?: string;
          sessions?: SessionMetadata[];
          error?: string;
        };
        if (String(reply.requestId) !== resumeDiskRequestIdRef.current) break;
        resumeDiskRequestIdRef.current = "";
        setResumeDiskLoading(false);
        setResumeDiskSessions(reply.sessions ?? []);
        setResumeDiskError(reply.error ?? null);
        break;
      }
      case "resumeDiskSessionResult": {
        const reply = message as unknown as {
          requestId?: string;
          sessionId?: string;
          error?: string;
        };
        if (String(reply.requestId) !== resumeDiskSessionRequestIdRef.current) {
          break;
        }
        resumeDiskSessionRequestIdRef.current = "";
        setResumeDiskRestoring(false);
        if (reply.error) {
          // 恢复失败就停在列表上（规格场景 5）：目录被删掉时 shim 已把宿主的
          // ENOENT 翻成「该会话的工作目录已不存在」，其余错误原样展示。
          setResumeDiskError(reply.error);
          break;
        }
        // shim 已经切到新会话并拉了首屏快照，这里只收尾（与「新建对话」同一条
        // 收尾路径：关掉覆盖层，让用户落在那条会话上）。
        setResumeDiskOpen(false);
        setResumeDiskError(null);
        break;
      }
      case "desktopForwardPortResult":
        // Remote preview port-forward reply (scenario 15/16). The forward is
        // session-scoped, so the reply is matched against the session whose
        // cached forward carries this requestId — a reply that lands after
        // the pane rebinds to another session still updates the owning
        // session's cached forward instead of being dropped. The forwarded
        // URL is applied to the preview TAB that requested the tunnel (map in
        // forwardTabIdRef) so a sibling preview tab's URL is never clobbered.
        if (!forThisPane(message)) break;
        {
          const targetKey = sessionUi.keyByForwardRequestId(message.requestId);
          if (targetKey === undefined) break;
          const tabId = message.requestId
            ? forwardTabIdRef.current.get(message.requestId)
            : undefined;
          const patchCachedTabUrl = (url: string) => {
            // Keep the cached group's tabs in sync for remounts/session
            // switches even when this pane is not the current one — via the
            // store's patch (direct cache mutation is banned).
            const cached = sessionUi.get(targetKey);
            if (!cached) return;
            sessionUi.patch(targetKey, {
              checked: cached.checked.map((t) =>
                t.id === tabId ? { ...t, previewUrl: url } : t,
              ),
            });
          };
          if (message.error) {
            sessionUi.patch(targetKey, {
              forwardError: String(message.error),
            });
            if (targetKey === groupKeyRef.current)
              setPreviewForwardError(String(message.error));
          } else {
            sessionUi.patch(targetKey, { forwardError: null });
            if (targetKey === groupKeyRef.current) {
              setPreviewForwardError(null);
              if (tabId) {
                const prevUrl = tabsRef.current.find(
                  (t) => t.id === tabId,
                )?.previewUrl;
                setTabs((prev) =>
                  prev.map((t) =>
                    t.id === tabId
                      ? { ...t, previewUrl: message.url as string }
                      : t,
                  ),
                );
                patchCachedTabUrl(message.url as string);
                // Same URL as before (re-acquire after a guest load failure):
                // remount so the webview actually reloads instead of the [url]
                // effect early-returning on an unchanged prop.
                if (message.url === prevUrl) bumpPreviewEpoch();
              }
            } else if (tabId) {
              // A reply for a session this pane is NOT bound to only touches
              // that session's cached tabs — never this pane's live tabs.
              patchCachedTabUrl(message.url as string);
            }
          }
        }
        break;
      case "desktopModPanelUpdate": {
        // 插件 mod 面板的**元信息**（spec ecosystem/plugin-mods.md「架构约束」）：
        // 不带树。mod 跑在 CLI 进程里，什么时候过期由它自己的钩子决定，所以这是
        // 一条推送；`stale` 表示这一帧要重新拉，这时**由 surface 自己发请求**
        // （宿主不缓存树、也不主动推）。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModPanelUpdatePayload })
          .payload;
        if (!payload?.modId || !payload.paneId) break;
        // 带不是 pane：`paneId === above-prompt` 时只重拉带，不建 tab、不抢面板。
        // 这是只画带的 mod 唯一的重画通道（spec「用户交互的结果」）。
        if (payload.paneId === MOD_BAND_INSTANCE_ID) {
          if (payload.stale) postModBandRender();
          break;
        }
        const tabId = `mod:${payload.modId}:${payload.paneId}`;
        const existed = tabsRef.current.some((t) => t.id === tabId);
        setTabs((prev) => {
          const existing = prev.find((t) => t.id === tabId);
          if (payload.closed) {
            return existing ? prev.filter((t) => t.id !== tabId) : prev;
          }
          if (existing) {
            // 元信息只改标题与错误条；树仍是上一次回包那份（还没到的帧由
            // `modTree === undefined` 表示）。
            return prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    modTitle: payload.title || t.modTitle,
                    modError: payload.error,
                  }
                : t,
            );
          }
          const created: PanelTab = {
            id: tabId,
            kind: "mod",
            modId: payload.modId,
            modPaneId: payload.paneId,
            modTitle: payload.title,
            modError: payload.error,
            // `modTree` 有意留空：它只由 `desktopModPanelRender` 回包填。
          };
          return [...prev, created];
        });
        if (!payload.closed && payload.stale) {
          postToHost({
            command: "modPanelRender",
            payload: {
              modId: payload.modId,
              paneId: payload.paneId,
              // 摆法只在 IDE 聊天面板要报（spec「在 IDE 插件里画」）：桌面端只有
              // 右侧面板槽一种放法，报了也只有一个值。`placement` 进 `ui.render`
              // 的 `e.props`，`isFullscreen` 进 `e.viewport`。
              ...(isDesktop ? {} : modPaneLayout()),
            },
          });
          // 带也跟着这一次 stale 重拉（spec「状态带、状态行与提示」：surface 每次
          // 拿到「这个 mod 的画变了」都对每个注册了 `ui.render` 的 mod 拉一次）。
          postModBandRender();
        }
        if (!existed && !payload.closed && !payload.stale) {
          // 不会再有回包的面板（mod 加载失败那一类）现在就展开；等第一帧树的
          // 那些在回包里展开（spec「用户交互的结果」）。
          setActiveTabId(tabId);
          setPanelExpanded(true);
        }
        break;
      }
      case "desktopModPanelRender": {
        // `modPanelRender` 的回包：这一帧的树（spec「架构约束」）。归属键是
        // tab —— tab 已经关了就丢弃；同一 tab 上按 revision 判旧。
        if (!forThisPane(message)) break;
        const reply = message as {
          tabId?: string;
          revision?: number;
          tree?: ModPanelTree | null;
          error?: string;
        };
        if (!reply.tabId || typeof reply.revision !== "number") break;
        const tab = tabsRef.current.find((t) => t.id === reply.tabId);
        if (!tab) break;
        if (
          typeof tab.modRevision === "number" &&
          reply.revision < tab.modRevision
        ) {
          break; // 晚到的旧帧
        }
        const firstFrame = tab.modTree === undefined;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === reply.tabId
              ? {
                  ...t,
                  modRevision: reply.revision,
                  modTree: reply.tree ?? null,
                  modError: reply.error,
                }
              : t,
          ),
        );
        if (firstFrame) {
          // mod 自己申请的面板必须让用户看见：第一帧到达就激活并展开槽，与用户
          // 从「＋」菜单打开同一个效果。后续帧只更新内容，不抢当前焦点。
          setActiveTabId(reply.tabId);
          setPanelExpanded(true);
        }
        break;
      }
      case "desktopModBand": {
        // `modBandRender` 的回包：整条带的**快照**（spec「状态带、状态行与
        // 提示」）。归属键是 mod —— 同一个 mod 可能有多笔在途请求，按 `revision`
        // 判旧；整表替换，所以这次没返回的 mod 的带会随之消失（它这一帧没内容）。
        if (!forThisPane(message)) break;
        const bands = (message as { bands?: ModBandRenderResult[] }).bands;
        if (!Array.isArray(bands)) break;
        const previous = new Map(modBandsRef.current.map((b) => [b.modId, b]));
        setModBands(
          bands.map((band) => {
            const shown = previous.get(band.modId);
            // 晚到的旧帧：保留已显示的版本，不把它画回去。
            if (shown && band.revision < shown.revision) return shown;
            return {
              modId: band.modId,
              plugin: band.plugin,
              revision: band.revision,
              tree: band.tree,
              error: band.error,
            };
          }),
        );
        break;
      }
      case "desktopModPromptHint": {
        // `modPromptHintRender` 的回包（spec「`PromptHint`：输入框那行提示」）：
        // 一行纯文本，整个替换上一帧 —— 这次没有 mod 说话就回到空串，行随之消失。
        // 归属键是 `requestId`：草稿态连着来回时会有两笔在途，晚到的那笔即弃
        // （画回去等于把提示停在用户已经离开的状态上）。
        if (!forThisPane(message)) break;
        const reply = message as { requestId?: unknown; text?: unknown };
        if (String(reply.requestId) !== String(modHintSeqRef.current)) break;
        setModPromptHint(typeof reply.text === "string" ? reply.text : "");
        break;
      }
      case "desktopModStatus": {
        // 每个插件一条常驻行（spec「状态带、状态行与提示」）：后一次调用替换前
        // 一次，`text: null` 清除。只推不拉 —— 没请求可归属，也不进对话上下文。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModStatusPayload }).payload;
        if (!payload?.modId) break;
        setModStatuses((prev) => {
          const index = prev.findIndex((line) => line.modId === payload.modId);
          if (payload.text === null) {
            return index === -1
              ? prev
              : prev.filter((line) => line.modId !== payload.modId);
          }
          const line: ModStatusFrame = {
            modId: payload.modId,
            plugin: payload.plugin,
            text: payload.text,
          };
          // 原地替换，保住插件首次出现的位置（否则每更新一次就跳到末尾）。
          if (index === -1) return [...prev, line];
          return prev.map((old, i) => (i === index ? line : old));
        });
        break;
      }
      case "desktopModToast": {
        // 短暂提示：到点自己消失（spec「状态带、状态行与提示」）。排队上限与
        // agent 侧同一份限额；溢出丢**最旧**的一条 —— 用户最该看到的是刚发生的
        // 那条，不是十分钟前的。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModToastPayload }).payload;
        if (!payload?.text) break;
        const id = ++modToastSeqRef.current;
        const toast: ModToastFrame = {
          id,
          plugin: payload.plugin,
          text: payload.text,
        };
        setModToasts((prev) => {
          const next = [...prev, toast];
          return next.length > MOD_LIMITS.toastQueueMax
            ? next.slice(next.length - MOD_LIMITS.toastQueueMax)
            : next;
        });
        const timer = window.setTimeout(
          () => {
            modToastTimersRef.current.delete(id);
            setModToasts((prev) => prev.filter((t) => t.id !== id));
          },
          Math.max(0, payload.timeoutMs),
        );
        modToastTimersRef.current.set(id, timer);
        break;
      }
      case "desktopModPromptFill": {
        // 唯一要作答的 mod 消息（spec「把草稿填进输入框」）：把文本放进输入框当
        // 草稿、不发送，然后回 `modPromptFillResult`。**填不上也必须作答** ——
        // 沉默只会让 mod 等到 5 秒超时，还分不清「界面没接」与「界面卡住」。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModPromptFillRequest }).payload;
        if (!payload?.requestId) break;
        // 有弹层压在输入区上时（回滚 / 清空 / 换模型 / 插件变更 / 草稿丢弃 /
        // 选目录）此刻填进去用户看不见 —— 按「填不上」作答，与 Claude Code 的
        // 「对话框占着键时 `{ filled: false }`」同一口径。确认卡不在此列：它在
        // 消息流里，输入框全程可用。
        const filled =
          !composerBlockedByDialog() &&
          (messageInputRef.current?.fillDraft({
            text: payload.text,
            mode: payload.mode,
          }) ??
            false);
        vscode.postMessage({
          command: "modPromptFillResult",
          requestId: payload.requestId,
          filled,
        });
        break;
      }
      case "desktopModPromptRead": {
        // `$.prompt.read`（spec「输入框里现在有什么」）：把输入框此刻的内容与
        // 光标位置报回去。读不到也必须作答 —— 沉默只会让 mod 等到 3 秒超时。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModPromptReadRequest }).payload;
        if (!payload?.requestId) break;
        const draft = messageInputRef.current?.readDraft() ?? null;
        vscode.postMessage({
          command: "modPromptReadResult",
          requestId: payload.requestId,
          text: draft?.text ?? "",
          cursor: draft?.cursor ?? 0,
        });
        break;
      }
      case "desktopModPromptSuggest": {
        // `prompt.suggest`（spec「输入框里的建议与焦点」）：把建议摆成输入框里的
        // 暗字，等用户按 Tab 采纳。**摆不上也必须作答** —— 沉默只会让 mod 等到
        // 超时，还分不清「界面没接」与「界面拒绝了」。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModPromptSuggestRequest })
          .payload;
        if (!payload?.requestId) break;
        // 摆不上的四种确定原因（spec 同段）：一轮正在跑、对话框占着键、输入框里
        // 已有字、建议文本是空白；没有输入框（headless / 未挂载）由 `readDraft`
        // 返回 `null` 表达。
        const draft = messageInputRef.current?.readDraft() ?? null;
        const canShow =
          !state.isStreaming &&
          !inputDisabled &&
          !composerBlockedByDialog() &&
          draft !== null &&
          draft.text.trim() === "" &&
          payload.text.trim() !== "";
        setModSuggestion(
          canShow ? { requestId: payload.requestId, text: payload.text } : null,
        );
        vscode.postMessage({
          command: "modPromptSuggestResult",
          requestId: payload.requestId,
          isShown: canShow,
        });
        break;
      }
      case "modPromptEditResult": {
        // 插件改写的结果（`prompt.edit`，spec「输入框里的建议与焦点」）：交给输入框
        // 自己判定要不要套用（只认最后一次编辑的回执，原文不动就不重建 DOM）。
        if (!forThisPane(message)) break;
        const reply = message as {
          requestId?: string;
          text?: string;
          cursor?: number;
        };
        if (typeof reply.requestId !== "string") break;
        messageInputRef.current?.applyPromptEdit({
          requestId: reply.requestId,
          text: typeof reply.text === "string" ? reply.text : "",
          cursor: typeof reply.cursor === "number" ? reply.cursor : 0,
        });
        break;
      }
      case "desktopModCopy": {
        // `$.ui.copy`（spec「剪贴板」）：写进本端剪贴板后回执。浏览器拒绝
        // （没有剪贴板权限 / 非安全上下文）也要作答，`reason` 用协议里那两个词。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModCopyRequest }).payload;
        if (!payload?.requestId) break;
        void copyTextToClipboard(payload.text).then((ok) => {
          vscode.postMessage({
            command: "modCopyResult",
            requestId: payload.requestId,
            isCopied: ok,
            ...(ok ? {} : { reason: "no-clipboard" }),
          });
        });
        break;
      }
      case "desktopModNotice": {
        // 工具行下面那一行（spec「工具行下面的一行」）：按 tool_use id 落一份，
        // `text: null` 撤掉。
        if (!forThisPane(message)) break;
        const payload = (message as { payload?: ModNoticePayload }).payload;
        if (!payload?.toolUseId) break;
        setModNotices((prev) => {
          if (payload.text === null) {
            if (!(payload.toolUseId in prev)) return prev;
            const next = { ...prev };
            delete next[payload.toolUseId];
            return next;
          }
          return { ...prev, [payload.toolUseId]: payload.text };
        });
        break;
      }
      case "desktopFileContent":
        // File panel content reply (file panel spec scenario 1/2). Routed by
        // paneId so a sibling pane's reply never overwrites this pane's view;
        // within the pane it lands on the file tab showing the same path — that
        // tab IS the file's identity now (one file per tab).
        if (!forThisPane(message)) break;
        {
          const fv = message.fileView as FileViewState;
          setTabs((prev) =>
            patchFileByPath(prev, fv.path, (f) => {
              // 「路径已不在」是状态不是错误（spec desktop-file-panel.md 场景
              // 13）：tab 保留、标为已删除并给出关闭动作，内容区显示「文件已不
              // 存在」。内容留着（可能是之前读到的那份），下次读成功时连同
              // deleted 一起清掉。
              if (fv.missing) {
                return {
                  ...f,
                  deleted: true,
                  fileView: {
                    ...(f.fileView ?? fv),
                    missing: true,
                    error: undefined,
                  },
                };
              }
              // 草稿在身时这份重读不回填（spec desktop-file-panel.md「文件面板
              // 内编辑与保存」场景 8）：自动刷新、再次点开同一路径都会走到这里，
              // 直接替换就把用户没保存的修改吞了。只把「磁盘变了」告诉面板，
              // 由用户选「覆盖」还是「重新加载」；内容没变则什么都不做。
              if (f.fileView?.draft !== undefined) {
                if (fv.error || fv.content === f.fileView.content) return f;
                return {
                  ...f,
                  fileView: { ...f.fileView, diskChanged: true },
                };
              }
              return { ...f, deleted: undefined, fileView: fv };
            }),
          );
        }
        break;
      case "desktopFileSaveResult":
        // 面板内保存的回包（spec desktop-file-panel.md「文件面板内编辑与保存」场
        // 景 4/7/10）。按 requestId 归到发起保存的那个文件（多标签下 tab 已不再
        // 唯一对应一个文件）：回包落地时用户可能已经取消编辑，甚至已经切到别的
        // 文件——状态一律以那个文件此刻的样子为准。
        if (!forThisPane(message)) break;
        {
          const path = fileSaveRequestsRef.current.get(message.requestId);
          if (!path) break;
          fileSaveRequestsRef.current.delete(message.requestId);
          const patchSaving = (patch: (fv: FileViewState) => FileViewState) =>
            setTabs((prev) =>
              patchFileByPath(prev, path, (f) =>
                f.fileView ? { ...f, fileView: patch(f.fileView) } : f,
              ),
            );
          if (message.status === "saved") {
            patchSaving((fileView) => ({
              ...fileView,
              // 保存成功 = 磁盘此刻就是草稿内容：只读正文换成草稿那份、
              // 并发校验的基准换成回包里的哈希，编辑态退出。
              content: fileView.draft ?? fileView.content,
              contentHash: message.contentHash ?? fileView.contentHash,
              draft: undefined,
              saving: undefined,
              saveError: undefined,
              diskChanged: undefined,
            }));
            // 轻量反馈（本 pane 自己的 toast 栈）。连存两次（保存 → 冲突 →
            // 覆盖）只留一条「已保存」，不叠成一摞同样的痕。
            setToasts((prev) => [
              ...prev.filter((t) => t.message !== "已保存"),
              {
                id: `file-saved-${Date.now()}`,
                message: "已保存",
                type: "success",
              },
            ]);
            break;
          }
          patchSaving((fileView) => {
            if (message.status === "conflict") {
              // 磁盘被改过：草稿原样留着、不退出编辑态，回包里的磁盘哈希落到
              // contentHash 上——用户点「覆盖」就是按它再写一次；点「重新加载」
              // 则丢弃草稿重读。
              return {
                ...fileView,
                saving: undefined,
                saveError: undefined,
                diskChanged: true,
                contentHash: message.contentHash ?? fileView.contentHash,
              };
            }
            // denied / error：草稿完整保留、仍在编辑态，用户可重试或取消。
            return {
              ...fileView,
              saving: undefined,
              saveError: message.message ?? "保存失败，请重试",
            };
          });
        }
        break;
      case "desktopPreviewFileResult":
        // Local .html preview reply (spec: desktop-preview.md「本地 HTML 文件
        // 预览」). Matched by requestId against the pending preview request —
        // a URL fills the requesting tab (remount via epoch when the tab
        // already shows it), an error closes the placeholder tab and falls
        // back to the file panel's normal open flow (scenario 4).
        if (!forThisPane(message)) break;
        {
          const req = previewFileRequestsRef.current.get(message.requestId);
          if (!req) break;
          previewFileRequestsRef.current.delete(message.requestId);
          if (message.url) {
            setTabs((prev) =>
              prev.map((t) =>
                t.id === req.tabId
                  ? { ...t, previewUrl: message.url as string }
                  : t,
              ),
            );
            const tab = tabsRef.current.find((t) => t.id === req.tabId);
            if (!tab) {
              // The tab was closed while the acquire was in flight — the host
              // just registered a reference nothing will release; cancel it.
              pendingPreviewFallbackRef.current.delete(req.tabId);
              postToHost({
                command: "desktopPreviewFileRelease",
                path: req.path,
              });
            } else if (tab.previewUrl === message.url) {
              // Re-acquire returned the same URL: bump the epoch so the
              // PreviewPane remounts and actually reloads.
              bumpPreviewEpoch();
            }
          } else {
            // Preview refused (missing/oversized/unpreviewable): drop the
            // placeholder tab and open the file panel on the source path.
            setTabs((prev) => prev.filter((t) => t.id !== req.tabId));
            if (tabsRef.current.length <= 1) setPanelExpanded(false);
            const pending = pendingPreviewFallbackRef.current.get(req.tabId);
            pendingPreviewFallbackRef.current.delete(req.tabId);
            if (pending) openFileInPanelRef.current(pending.path);
          }
        }
        break;
      case "updateQueue":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_QUEUED_MESSAGES", payload: message.queue });
        break;
      case "updateQueuedMessageMissing":
        if (!forThisPane(message)) break;
        // The edited queue message no longer exists. Keep input content, exit editing.
        dispatch({ type: "SET_EDITING_QUEUED_ID", payload: null });
        setQueueEditWarning("编辑的队列消息已不存在！");
        break;
      case "updateCommandRunning":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_COMMAND_RUNNING", payload: message.running });
        break;
      case "rewindCheckpoints":
        if (!forThisPane(message)) break;
        setRewindCheckpoints(message.checkpoints || []);
        setRewindCheckpointsLoading(false);
        break;
      case "rewindResult": {
        if (!forThisPane(message)) break;
        const requestId = String(message.requestId);
        const anchor = pendingRewindsRef.current.get(requestId);
        // Unknown / already-consumed reply, or one for a different anchor:
        // dropping it is the whole point of carrying the attribution key.
        if (anchor === undefined || message.messageId !== anchor) break;
        pendingRewindsRef.current.delete(requestId);
        // The host reports success only after the session file was rewritten;
        // the list is cut locally rather than re-sent (rewind carries no
        // payload). A failure leaves the list exactly as it was.
        if (message.ok === true) {
          // 回填正文里的 `[imageN]` 要靠被回滚那条消息的图片块（字节不在草稿
          // 字符串里）：截断之前按锚点 id 取出来交给输入框，宿主与协议都不变。
          setRewindDraft(rewindDraftFor(messagesRef.current, anchor));
          dispatch({
            type: "TRUNCATE_MESSAGES",
            payload: { messageId: anchor },
          });
          // 回执里带回的是**被回滚那条消息自己的草稿**（spec
          // commands/rewind-command.md 场景 9「回滚后改一改再发」）。桌面端与
          // IDE 端没有这个字段——它们的草稿本来就在宿主手里，随下一次快照按
          // `inputContent` 回放；远控页没有宿主草稿通道，所以只有它会带来。
          // 谁带来就落进同一份 `inputContent`（`MessageInput` 按
          // `renderDraftContent` 把引用标记还原成标签），并像其余三端一样把焦点
          // 交回输入框。
          if (typeof message.inputContent === "string") {
            dispatch({
              type: "SET_INPUT_CONTENT",
              payload: { content: message.inputContent },
            });
            messageInputRef.current?.focus();
          }
        }
        break;
      }
      case "forkResult": {
        // 回执只做一件事：把这颗按钮从「在飞」放下来（失败时宿主自己报原因，
        // 与回滚那条同口径）。迟到的旧回执按 requestId 丢弃。
        if (!forThisPane(message)) break;
        const request = forkRequestRef.current;
        if (request === null || request.id !== message.requestId) break;
        forkRequestRef.current = null;
        if (forkTimerRef.current !== null) {
          window.clearTimeout(forkTimerRef.current);
          forkTimerRef.current = null;
        }
        setForkPending(null);
        // 成功时说一句「换到哪条、原对话还在、去哪儿找」——spec
        // commands/branch-command.md 场景 5 / 7。`title` 是这次新加的字段，旧宿主
        // 不带，所以缺了就只说成功、不编一个标题出来。
        //
        // 只有 `/branch` 这一条入口弹（发起时写进 `announce`）：操作条上那颗
        // Fork 切完会话，侧边栏 / 历史对话列表里多一条就是反馈，spec 也只对
        // `/branch` 要求这句话。
        //
        // 远控页不走这一条：那一端的承载物是页面顶部的状态条（同样是场景 7 的
        // 「承载物按端」），由 shim 在拿到回包时自己写，这里再弹一个 toast 会重复。
        const title = typeof message.title === "string" ? message.title : "";
        if (!isRemotePage && request.announce && message.ok === true && title) {
          // 入口按端说：桌面端是侧边栏的对话列表，插件端是顶栏那颗「历史对话」。
          pushToast(
            isDesktop
              ? `已复制为「${title}」，源对话还在对话列表里，随时可以切回去。`
              : `已复制为「${title}」，源对话还在「历史对话」里，随时可以切回去。`,
            "success",
          );
        }
        break;
      }
      case "configuredModels":
        if (!forThisPane(message)) break;
        setConfiguredModels(message.models || []);
        setCurrentModel(message.currentModel);
        break;
      case "btwStream": {
        if (!forThisPane(message)) break;
        // Streaming chunks from the askBtw RPC (spec scenario 6): thinking
        // chunks show live while they stream, but once the first content
        // chunk arrives the accumulated thinking text is discarded and only
        // content is kept (user decision: thinking is not shown after the
        // thinking phase ends). 归属见 routeBtwReply——在途请求可能在用户切走
        // 之后才流完，它照旧往自己那个会话的快照里写，切回来连同流式尾部一起恢复。
        routeBtwReply(message.requestId, message.question, (turns) =>
          applyBtwChunk(
            turns,
            message.requestId,
            message.question,
            typeof message.content === "string" ? message.content : "",
            message.type,
          ),
        );
        break;
      }
      case "btwResponse":
        if (!forThisPane(message)) break;
        // 迟到回包落在它所属的轮次上；找不到归属（那段侧聊已关闭、或从没发起）
        // 就整条丢弃（「继续提问」场景 7）。
        routeBtwReply(message.requestId, message.question, (turns) =>
          applyBtwReply(turns, message.requestId, message.question, (turn) => ({
            ...turn,
            answer: message.answer ?? "",
            loading: false,
          })),
        );
        break;
      case "btwError":
        if (!forThisPane(message)) break;
        routeBtwReply(message.requestId, message.question, (turns) =>
          applyBtwReply(turns, message.requestId, message.question, (turn) => ({
            ...turn,
            answer: `(API error: ${message.error ?? "unknown"})`,
            loading: false,
            failed: true,
          })),
        );
        break;
      // Test-only handlers
      case "startStreaming":
        if (!forThisPane(message)) break;
        dispatch({ type: "START_STREAMING" });
        break;
      case "endStreaming":
        if (!forThisPane(message)) break;
        dispatch({ type: "END_STREAMING" });
        break;
      case "ensureUIReset":
        if (!forThisPane(message)) break;
        dispatch({ type: "END_STREAMING" });
        break;
      // 首次启动 / 恢复的进度文案（spec ui/stdio-transport.md）：宿主说这一步在
      // 干什么，加载动画下方就显示什么；`null` = 阶段流结束，立刻清掉。
      case "loadingStage":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_LOADING_STAGE", payload: message.text });
        break;
      case "updateSessions": {
        dispatch({ type: "SET_SESSIONS", payload: message.sessions });
        // /btw 面板按会话存在快照里（场景 14），所以非桌面端也要有失效收口：
        // 桌面端由 DesktopApp 在会话树更新时统一 prune，插件端 / 远控页没有那一层，
        // 就在这里把已删除会话的那份扔掉——否则内存里会堆着再也回不去的答案。
        if (!isDesktop) {
          const sessions = Array.isArray(message.sessions)
            ? message.sessions
            : [];
          const keep = new Set<string>(
            sessions.map((s: { id: string }) => s.id),
          );
          if (btwKeyRef.current) keep.add(btwKeyRef.current);
          sessionUi.prune(keep);
        }
        break;
      }
      case "updateCurrentSession":
        if (!forThisPane(message)) break;
        // Same synchronous conversation-scoped usage clear as setInitialState:
        // the desktop host pushes updateCurrentSession when an agent's session
        // id changes (onSessionIdChange rekey) while this pane stays mounted.
        {
          const nextSessionId = message.session?.id;
          if (
            usageSessionRef.current !== undefined &&
            usageSessionRef.current !== nextSessionId
          ) {
            setContextUsage(undefined);
          }
          usageSessionRef.current = nextSessionId;
        }
        dispatch({ type: "SET_CURRENT_SESSION", payload: message.session });
        break;
      case "showConfirmation":
        if (!forThisPane(message)) break;
        // Plan panel (desktop): the ExitPlanMode plan full text lives in the
        // plan pane, not the (compact) confirmation dialog — mirror the VSCE
        // claudePlanPreview panel and the JB editor column. The dialog gets
        // the plan stripped so it stays small.
        //
        // Exception — the remote-control Web page: it has no editor column and
        // no pane system, so the dialog IS the plan's carrier
        // (spec core/plan-mode.md 场景 13 / remote/remote-web.md 场景 19). This
        // is the single place that decides it; ConfirmationDialog just renders
        // whatever plan arrived.
        const planStrippedToPanel =
          message.toolName === EXIT_PLAN_MODE_TOOL_NAME && !isRemotePage;
        if (planStrippedToPanel) {
          routePlanToPanel(message.planContent);
        }
        dispatch({
          type: "SHOW_CONFIRMATION",
          payload: {
            confirmationId: message.confirmationId,
            toolName: message.toolName,
            confirmationType: message.confirmationType,
            toolInput: message.toolInput,
            planContent: planStrippedToPanel ? undefined : message.planContent,
            suggestedPrefix: message.suggestedPrefix,
            hidePersistentOption: message.hidePersistentOption,
            outsideSafeZoneDirectory: message.outsideSafeZoneDirectory,
            oldContent: message.oldContent,
            permissionMode: message.permissionMode,
            warning: message.warning,
          },
        });
        // 卡片是否要跟到视口里不在这里决定：它是消息流的最后一行，MessageList
        // 按「读者钉着底部没有」自己判（spec 场景 4「已上翻时一动不动」）。这里
        // 无条件滚会把正在读历史的用户拽回尾部。
        break;
      case "hideConfirmation":
        // 这条审批已经被**别处**答完了（手机上那一页 / 另一个宿主窗口），
        // 宿主据此撤掉还开着的那张卡。同一条请求只有一份、审批卡却每个客户端
        // 各挂一份 —— 不撤的话，用户从手机答完回到桌面端会看到一叠已经答过的卡
        // （spec ui/confirm-ui.md「同一条审批只有一份，谁答都算数」）。
        // 本端自己点的批准/拒绝已经摘过这张卡，此时收到一条队列里没有的 id 是
        // 正常情况（那条通知随后才到），reducer 的过滤天然幂等。
        if (!forThisPane(message)) break;
        dispatch({
          type: "HIDE_CONFIRMATION",
          payload: message.confirmationId,
        });
        break;
      case "planContent":
        // Desktop /plan display: host pushes the current plan file contents
        // to the shared Plan pane (same routing as an ExitPlanMode plan).
        if (!forThisPane(message)) break;
        routePlanToPanel(message.content);
        break;
      case "planFileUpdated":
        // Plan panel live refresh (spec: 计划文件更新后刷新计划面板): the model
        // wrote the plan file. Only the content updates — a closed pane must
        // NOT open here (unlike planContent / ExitPlanMode).
        if (!forThisPane(message)) break;
        setPlanContent(message.content);
        break;
      case "configurationResponse":
        dispatch({
          type: "SET_CONFIGURATION_DATA",
          payload: message.configurationData,
        });
        break;
      case "projectSettings":
        // Project settings (.wave/settings.json merged enabledPlugins) are
        // per-workdir, so on Desktop each pane may hold a different value —
        // must be pane-guarded (unlike the shared global configurationResponse).
        // The reply carries its own workdir (host 归属键)：归属目录已不是当前
        // 目录（切目录/切会话后才落地）的慢回复直接丢弃（过期即弃），不再按
        // 到达时目录盖章（a3043966 土办法会把上个项目的数据标成当前项目）。
        if (!forThisPane(message)) break;
        // 归属比对用本实例的「当前项目」：pane 实例 = 其会话目录（effectiveWorkdir）；
        // root 全页设置实例 = host.workdir（聚焦 pane 目录，host 权威）——以窗口
        // recents 头作比对会让聚焦会话已切项目后的回包被误判过期而丢弃（见
        // settingsWorkdir 注释），设置页将一直显示上一项目快照。
        if (message.workdir !== settingsWorkdirRef.current) break;
        // workdir 键控快照存 SessionUiStore；reducer 只镜像本次接受的值供
        // 项目设置视图渲染（镜像自身的归属守卫见 SettingsPage）。
        sessionUi.setProjectSettings(message.workdir, {
          enabledPlugins: message.enabledPlugins,
        });
        dispatch({
          type: "SET_PROJECT_SETTINGS",
          payload: {
            enabledPlugins: message.enabledPlugins,
            workdir: message.workdir,
          },
        });
        break;
      case "setInitialState":
        if (!forThisPane(message)) break;
        // 聚焦视图的持久默认值（settings.json 顶层 `viewMode`）：桌面端/插件端
        // 走 configurationData 快照，只有远控页靠这条 —— 那一页没有设置页的
        // 数据源，值是 shim 在 pullSnapshot 里单独问宿主要的。不放在快照的
        // `session` 里：它是**机器级偏好**，换会话不该把它算成「会话变了」。
        // 没带这条字段只说明「这一份快照没带上」——老机器没有 `getViewMode`
        // （回 `-32601`，shim 那边吞成 undefined），换会话那份乐观快照也未必带。
        // 无条件写入就等于把「不知道」当成「用户切回了普通模式」，手机上一换会话
        // 聚焦视图就静默没了。台面上的真相仍由撑得起的那份快照说。
        if (message.viewMode !== undefined) {
          setRemoteViewMode(message.viewMode);
        }
        // The context-usage percentage is conversation-scoped (spec「上下文用量
        // 指示器」场景 6 + session isolation), and desktop panes key ChatApp by
        // paneId, so a session switch must drop the previous session's number
        // here — synchronously in the message handler, NOT in a passive
        // useEffect. The desktop host posts setInitialState and its cached
        // usage replay (activateAgentInPane) as consecutive IPC messages; a
        // passive effect flushing after that replay would wipe the number just
        // posted and leave an empty ring until the next turn (race — the ring
        // intermittently stays blank when flipping between two remote-host
        // conversations). Semantics kept: clear only on a real session change,
        // keep on same-session refreshes, initial mount is a no-op.
        {
          const nextSessionId = message.session?.id;
          if (
            usageSessionRef.current !== undefined &&
            usageSessionRef.current !== nextSessionId
          ) {
            setContextUsage(undefined);
          }
          usageSessionRef.current = nextSessionId;
        }
        // Desktop plan panel: replayed pending confirmations (pane rebind to a
        // session whose ExitPlanMode fired while the conversation was in the
        // background) carry the plan as well, so the plan pane must open for it
        // — and the reducer gets a copy WITHOUT it, otherwise a re-activated
        // session shows the whole plan inside the dialog while the pane opens
        // next to it (the dialog is meant to stay compact).
        //
        // 路由就在这条消息的处理器里做，不另起一个 effect：消息到达时「这个 pane
        // 现在绑哪条会话」与「有一个 plan 要显示」都是已知的（前者读
        // utils/paneBindings.ts 的同步镜像），于是整份面板状态（含 plan 路由）在
        // 同一批里归约、同一次提交里落地，与 effect 的声明顺序无关（见
        // routeReplayPlan 与 utils/panelState.ts）。
        //
        // Skipped on the remote-control Web page: there the plan is rendered
        // inside the confirmation dialog itself, so routing it to the pane
        // system would open a second carrier for the same plan.
        const replayedConfirmations =
          message.pendingConfirmations ||
          (message.pendingConfirmation ? [message.pendingConfirmation] : []);
        let replayedPlan: string | null = null;
        for (const c of replayedConfirmations) {
          if (
            !isRemotePage &&
            c.toolName === EXIT_PLAN_MODE_TOOL_NAME &&
            typeof c.planContent === "string" &&
            c.planContent.trim() !== ""
          ) {
            // 同一份快照里只可能有一条待批准的 plan；多条时取最后一条（与旧的
            // 「后写覆盖前写」一致，但只路由一次，不会开出两个 plan 标签）。
            replayedPlan = c.planContent;
          }
        }
        if (replayedPlan !== null) routeReplayPlan(replayedPlan);
        setHasEarlier(message.hasEarlier === true);
        setEarlierTruncated(message.truncated === true);
        setIsLoadingEarlier(false);
        earlierAnchorAttemptsRef.current = 0;
        // 快照就是「这一页的历史窗口」：首屏（或换会话）都从最新一页开始，
        // 刻度也按这条会话重新要一份（spec ui/transcript-outline.md 场景 12）。
        setHasLater(false);
        setOutlineEntries([]);
        sendTranscriptOutline();
        // 快照带上来的 isCompacting 只说明「这个会话还在压缩」，说不出摘要块是否
        // 已经落地：按未落地处理，提示块照常显示（与切换前一致的观感）。
        setCompactionLanded(false);
        dispatch({
          type: "SET_INITIAL_STATE",
          payload: {
            messages: message.messages,
            // Rewind snapshots ship an empty list + this flag: the webview cut
            // its own copy and must keep it. Without forwarding the flag the
            // reducer would take the empty list at face value and blank the
            // conversation.
            keepMessages: message.keepMessages,
            tasks: message.tasks,
            isStreaming: message.isStreaming,
            isCommandRunning: message.isCommandRunning,
            // Compaction state is conversation-scoped and the host replays the
            // activated session's own value (desktop: pushPaneSessionState) —
            // forward it or the reducer's `?? false` default swallows it and the
            // hint vanishes when switching back to a still-compacting session.
            isCompacting: message.isCompacting,
            isTaskListCollapsed: message.isTaskListCollapsed,
            isRestoring: message.isRestoring,
            sessions: message.sessions,
            currentSession: message.session,
            // 仅插件端随快照带全局配置；desktop 改走窗口级
            // configurationResponse（渲染设置页的 root 实例不消费带 paneId
            // 的快照）。窗口级数据（主题/更新通道）一律不进快照。
            configurationData: message.configurationData,
            // 计划正文已由上面的 staging 路由进 plan 面板，落进 reducer 的这份
            // 确认请求要剔掉它 —— 与 showConfirmation 同口径（远控 Web 页例外：
            // 那里对话框是唯一载者）。
            pendingConfirmations: replayedConfirmations.map(
              (c: ConfirmationRequest): ConfirmationRequest =>
                !isRemotePage && c.toolName === EXIT_PLAN_MODE_TOOL_NAME
                  ? { ...c, planContent: undefined }
                  : c,
            ),
            selection: message.selection,
            inputContent: message.inputContent,
            permissionMode: message.permissionMode,
            attachedImages: message.attachedImages,
            queuedMessages: message.queuedMessages,
            isAuthenticated: message.isAuthenticated,
            credential: message.credential,
            workdir: message.workdir,
            // Hosts (VSCE messageHandler / Desktop desktopHost) include the
            // running background tasks + workflow runs in the snapshot so a
            // webview re-init / pane switch does not wipe them. Without this
            // the reducer falls back to [] and /tasks shows "暂无后台任务"
            // until the next incremental updateBackgroundTasks (e.g. stop).
            backgroundTasks: message.backgroundTasks,
            workflowRuns: message.workflowRuns,
            // 会话列表的两类标记随快照一起下发（远控 Web 页）：列表与标记来自
            // 同一次读，所以能一次上屏。其余宿主不携带 —— 缺席时保留现值，见
            // reducer 里那行的注释。
            sessionStatus: message.sessionStatus,
          },
        });
        break;
      case "desktopThemeChange":
        document.documentElement.setAttribute("data-theme", message.effective);
        break;
      case "desktopThemeSource":
        // Theme preference broadcast — keeps the settings selection in sync
        // on every instance after 跟随系统/浅色/深色 is picked (the theme
        // itself was already applied by the desktopThemeChange above).
        setThemeSource(message.source);
        break;
      case "desktopKeepAwakeSettings":
        // 保活三开关的全量快照（窗口级、未打 paneId）——设置页三行的选中态与
        // 置灰状态都读它。
        setKeepAwakeSettings({
          enabled: message.enabled,
          whileWorking: message.whileWorking,
          onBattery: message.onBattery,
        });
        break;
      case "keepAwakeEnded":
        // 只有该持有它的实例写状态（见 ownsKeepAwakeNotice），否则同一句话会
        // 在每块分屏各弹一条。提示挂回那个会话（故事 4 场景 1）；对不上就是
        // 当前视图显示的那一个。
        if (!ownsKeepAwakeNotice(message.sessionId)) break;
        setKeepAwakeNotice({
          minutes: message.minutes,
          sessionId: message.sessionId,
        });
        break;
      case "desktopUpdateChannel":
        // Update-channel broadcast — keeps the 设置页「接收 Beta 版更新」开关
        // 选中态 in sync on every instance after the toggle is flipped.
        if (message.channel === "beta" || message.channel === "stable") {
          setUpdateChannel(message.channel);
        }
        break;
      case "desktopNotificationSettings":
        // 系统通知设置广播（全量快照）——设置页「系统通知」分组的四行据此对齐。
        // 三个类别的值都必须合法（idle 只认两档）、sound 必须是两档之一、
        // drawAttention 必须是 boolean 才写：半截载荷会让分组以残缺状态渲染
        // （某行回落到第一项），宁可保持上一份。
        if (
          isNotificationLevelFor("permission", message.levels?.permission) &&
          isNotificationLevelFor("question", message.levels?.question) &&
          isNotificationLevelFor("idle", message.levels?.idle) &&
          (message.sound === "system" || message.sound === "none") &&
          typeof message.drawAttention === "boolean"
        ) {
          setNotificationLevels({
            permission: message.levels.permission,
            question: message.levels.question,
            idle: message.levels.idle,
          });
          setNotificationSound(message.sound);
          setNotificationDrawAttention(message.drawAttention);
        }
        break;
      case "showToast":
        // Toasts are window-global (no paneId) — only the root instance (the
        // one that renders the shell/sidebar, never a split-view pane) tracks
        // them, so a multi-pane desktop never stacks duplicates.
        if (myPane !== undefined) break;
        setToasts((prev) => [
          ...prev.filter((t) => t.id !== message.toast.id),
          message.toast,
        ]);
        break;
      case "pluginChangePending":
        // 同上：窗口级事件，只有根实例弹一次（多分屏不叠加）。
        if (myPane !== undefined) break;
        setPluginChangePending(true);
        break;
      case "desktopAccountInfo":
        // Sidebar account card — window-global like showToast (the sidebar
        // renders on the root instance only), so pane instances ignore it.
        if (myPane !== undefined) break;
        // 创作集入口只对已登录企业账号的侧栏出现（spec desktop/desktop-artifacts.md
        // 场景 14）：快照落到「没有企业账号」时（退出登录 / 换到网关凭据 / token
        // 失效），正开着的整页要一起关掉 —— 入口随即消失，停在「请先登录」会让
        // 返回路径和侧栏对不上。判据读这条快照本身，不等 setAccountInfo 之后的值。
        if (
          resolveCredentialKind(
            message.credential,
            message.isAuthenticated === true,
          ) !== "sso"
        ) {
          setArtifactsOpen(false);
        }
        setAccountInfo({
          isAuthenticated: message.isAuthenticated === true,
          credential: message.credential,
          user: message.user ?? null,
          billing: message.billing ?? null,
          apiQuota: message.apiQuota ?? null,
          update: message.update ?? null,
        });
        // 发送入口的禁用判据读 `state.credential`（reducer），账户快照是桌面端
        // 凭据变化最频繁的那条推送（切聚焦主机 / 登录 / 退出 / 又点了一次刷新）
        // —— 只写卡片状态会让输入框停在旧凭据上。
        dispatch({ type: "SET_CREDENTIAL", payload: message.credential });
        break;
      case "desktopTogglePanel":
        if (!forThisPane(message)) break;
        togglePanelRef.current(message.kind as DesktopPanelKind);
        break;
      case "showDialog":
        if (!forThisPane(message)) break;
        dispatch({
          type: "SHOW_DIALOG",
          payload: { type: message.dialogType },
        });
        break;
      case "configurationUpdated":
        dispatch({ type: "HIDE_DIALOG" });
        break;
      case "statusResponse":
        if (!forThisPane(message)) break;
        if (message.configurationData) {
          dispatch({
            type: "SET_CONFIGURATION_DATA",
            payload: message.configurationData,
          });
        }
        break;
      case "configurationError":
        if (!forThisPane(message)) break;
        dispatch({ type: "SET_CONFIGURATION_ERROR", payload: message.error });
        break;
      case "prefillPrompt":
        if (!forThisPane(message)) break;
        // 插件端设置页（settings-preview-entry）「新建/编辑」经 host 转发：
        // 关闭设置 tab 后向聊天 webview 下发预填提示词（spec：AI 对话框
        // 在当前会话继续，预填文本可编辑）。
        //
        // 不直接 loadDraft：这条命令可能早于本视图的权威快照到达（webview 刚
        // 建/重挂载时输入框还没挂载，或已挂载但随后会被 setInitialState 重置），
        // 直接写的可选链/快照重置都会把提示词静默丢掉。一律进 pending 队列，由
        // 下方 effect 在「输入框就绪」后写入（与 desktop 的 prefillRequest 同一条
        // 重放路径）。
        if (typeof message.prompt === "string") {
          setPendingPrefill({
            prompt: message.prompt,
            nonce: ++prefillNonceRef.current,
          });
        }
        break;
      case "focusInput":
        if (!forThisPane(message)) break;
        // When the rewind modal is open in this pane, focus its primary action
        // instead of the message input: the modal covers the input, and landing
        // focus on the dialog lets the user act on it immediately (Enter to
        // confirm, Esc to cancel) right after the pane switch. The confirmation
        // card is not in this set — it lives in the message flow and never
        // hides the composer (spec ui/confirm-ui.md「确认卡长在消息流里」).
        // Falls back to the message input when no dialog is open.
        {
          const root = chatContainerRef.current ?? document;
          const rewindBtn = root.querySelector<HTMLElement>(
            ".confirm-dialog-btn-confirm:not([disabled])",
          );
          if (rewindBtn) {
            rewindBtn.focus();
            break;
          }
          const applyBtn = root.querySelector<HTMLElement>(
            ".confirmation-btn-apply:not([disabled])",
          );
          if (applyBtn) {
            applyBtn.focus();
            break;
          }
          if (
            messageInputRef.current &&
            typeof messageInputRef.current.focus === "function"
          ) {
            messageInputRef.current.focus();
          }
        }
        break;
      case "triggerShortcut":
        if (!forThisPane(message)) break;
        // Forwarded IDE keymap shortcut (JetBrains): the component-scoped AnAction
        // intercepts the IDE action and forwards the intended operation here, since
        // registerCustomShortcutSet consumes the AWT event before CEF can see it.
        if (
          messageInputRef.current &&
          typeof messageInputRef.current.triggerShortcut === "function"
        ) {
          messageInputRef.current.triggerShortcut(message.name);
        }
        break;
      case "scrollToBottom":
        if (!forThisPane(message)) break;
        // Scroll the message list to bottom
        if (
          messageListRef.current &&
          typeof messageListRef.current.scrollToBottom === "function"
        ) {
          messageListRef.current.scrollToBottom("smooth");
        }
        break;
      // Incremental update commands for streaming optimization
      case "appendMessage":
        if (!forThisPane(message)) break;
        dispatch({ type: "APPEND_MESSAGE", payload: message.message });
        // 压缩摘要块就是随 appendMessage 进来的那条助手消息：临时压缩块让位。
        const appended = message.message as unknown as Message | undefined;
        if (appended?.blocks?.some((b) => b.type === "compact")) {
          setCompactionLanded(true);
          setCompactionStream("");
        }
        break;
      case "discardMessage":
        // The streamed attempt that produced this message failed mid-body and
        // the host is re-issuing it non-streaming — drop the half message.
        if (!forThisPane(message)) break;
        dispatch({
          type: "REMOVE_MESSAGE",
          payload: { messageId: message.messageId },
        });
        break;
      case "compactionStateChange":
        if (!forThisPane(message)) break;
        dispatch({
          type: "SET_COMPACTING",
          payload: message.isCompacting === true,
        });
        // 新一轮压缩开始：上一轮「已落地」的标志作废，临时块重新可显示。
        setCompactionLanded(false);
        if (!message.isCompacting) setCompactionStream("");
        break;
      case "compactionContentUpdate":
        if (!forThisPane(message)) break;
        // Delta of newly produced compaction text — appended, then the hint
        // renders only its last 30 characters (streaming tail). The buffer is
        // cleared when compaction ends (stateChange false above).
        setCompactionStream((prev) => prev + message.content);
        break;
      case "updateStreamingContent":
        if (!forThisPane(message)) break;
        dispatch({
          type: "UPDATE_STREAMING_CONTENT",
          payload: {
            messageId: message.messageId,
            chunk: message.chunk,
            stage: message.stage,
          },
        });
        break;
      case "updateStreamingReasoning":
        if (!forThisPane(message)) break;
        dispatch({
          type: "UPDATE_STREAMING_REASONING",
          payload: {
            messageId: message.messageId as string,
            chunk: message.chunk as string,
            stage: message.stage as "end" | "streaming",
          },
        });
        break;
      case "updateToolBlock":
        if (!forThisPane(message)) break;
        dispatch({
          type: "UPDATE_TOOL_BLOCK",
          payload: message.params as ToolBlockUpdateCallbackParams,
        });
        break;
      case "updateNoticeBlock":
        if (!forThisPane(message)) break;
        dispatch({
          type: "APPEND_NOTICE_BLOCK",
          payload: { level: message.level, content: message.content },
        });
        break;
      case "authStatusResponse":
        dispatch({
          type: "SET_AUTHENTICATED",
          payload: message.isAuthenticated || false,
        });
        // 凭据形态与登录态同源（CLI getAuthStatus）。单独立一个 action：网关形态
        // 下 isAuthenticated 恒为 false，用登录态变化当触发条件会漏掉「两种都是
        // false、但形态从无凭据变成网关」的那次切换。
        dispatch({ type: "SET_CREDENTIAL", payload: message.credential });
        // The account card mirrors the host's per-host auth state; the user
        // came along with the response (desktop host forwards it).
        setAccountInfo((prev) => ({
          ...(prev ?? { isAuthenticated: false }),
          isAuthenticated: message.isAuthenticated === true,
          credential: message.credential,
          user: message.user ?? prev?.user ?? null,
        }));
        // 服务地址来自 CLI 的 getAuthStatus（宿主只缓存/转发）：企业控制台 /
        // 帮助文档按钮与桌面端「接收 Beta 版更新」开关都读它。未登录/查询失败
        // 时宿主省略该字段 —— 保留上一次的值（不是"没有服务地址"）。
        if (message.serverUrl) setServerUrl(message.serverUrl);
        break;
      case "contextUsage":
        // Context-window usage push (batch 2 上下文用量指示器). Session-scoped
        // on desktop (each pane's session reports its own usage), so the reply
        // is pane-routed like the other per-session pushes.
        if (!forThisPane(message)) break;
        // 整份落地，只对 percent 夹一次上下界（宿主已按窗口算好，这里不重算）。
        // tokens / window 原样带着：卡要拿它们画「已用 / 窗口」，缺了就是老宿主
        // 只发了百分比（那时卡照常画百分比、不画这一行）。
        setContextUsage(
          typeof message.percent === "number"
            ? {
                percent: Math.min(100, Math.max(0, message.percent)),
                tokens: message.tokens,
                window: message.window,
              }
            : undefined,
        );
        break;
      case "contextBreakdownResponse": {
        // 上下文卡自己那一笔（浮层有它自己的一条监听，两边各自按 requestId 认领，
        // 互不串台）。
        if (!forThisPane(message)) break;
        const pending = railContextRequestRef.current;
        if (!pending || pending.requestId !== message.requestId) break;
        railContextRequestRef.current = null;
        // 取不到（旧宿主没有这条 RPC / RPC 失败）时**不清**已有的报告（场景 86）：
        // 失败只决定下一次什么时候再取，卡上照旧画手上那份（卡里不再标注它是什么时候
        // 取的，见场景 87）。从来没有过报告的会话自然还是单色用量条 + tokens 行
        // （场景 79）—— 不报错、不占位、整卡也不消失。
        if (!message.breakdown) break;
        const snapshot = { breakdown: message.breakdown };
        if (pending.sessionId) {
          sessionUi.patch(pending.sessionId, { contextBreakdown: snapshot });
        }
        setRailContextBreakdown({ sessionId: pending.sessionId, ...snapshot });
        break;
      }
      case "agentsContentResponse":
        // AGENTS.md editor contents (settings 记忆 view). Requested by the
        // settings page (root instance only), so replies are untagged — the
        // pane guard below would drop them in a split-view pane, which is
        // correct: panes never render the settings page.
        // 三档分流：project = 项目级 <workdir>/AGENTS.md、local = 个人级
        // <workdir>/AGENTS.local.md、其余（user）= 用户级 ~/.wave/AGENTS.md。
        // 落到别档就会把个人档内容显示在项目级编辑器里，故必须逐档显式判定。
        {
          // 读状态（exists / readable / hash）与内容同一帧落地：编辑器据此决定
          // 能否写、保存带什么 expectedHash（spec memory-management 场景 8–13）。
          const scope: AgentsScope =
            message.scope === "project"
              ? "project"
              : message.scope === "local"
                ? "local"
                : "user";
          const content =
            typeof message.content === "string" ? message.content : "";
          if (scope === "project") setProjectAgentsContent(content);
          else if (scope === "local") setLocalAgentsContent(content);
          else setUserAgentsContent(content);
          setAgentsReadState((prev) => ({
            ...prev,
            [scope]: agentsReadStateFromMessage(message),
          }));
        }
        break;
      case "agentsContentSaved":
        // AGENTS.md save outcome push (setAgentsContent RPC reply), untagged
        // like agentsContentResponse — resets the save-in-progress flag (结果
        // toast 由宿主在发出本消息时一并推送).
        setAgentsSaving(false);
        // 并发保护被触发（文件在编辑器打开期间被外部改过）：**不覆盖**磁盘。
        // 把该档内容置回 null（= 未加载）让设置页的加载 effect 重读这一档，设置页
        // 随即显示磁盘上的最新内容、把用户刚才的编辑留成可恢复的草稿并给出提示
        // （spec memory-management 场景 12）。
        if (message.conflict === true) {
          const scope: AgentsScope =
            message.scope === "project"
              ? "project"
              : message.scope === "local"
                ? "local"
                : "user";
          if (scope === "project") setProjectAgentsContent(null);
          else if (scope === "local") setLocalAgentsContent(null);
          else setUserAgentsContent(null);
          setAgentsReadState((prev) => ({ ...prev, [scope]: null }));
          agentsConflictTokenRef.current += 1;
          setAgentsConflict({
            scope,
            token: agentsConflictTokenRef.current,
          });
        }
        break;
      case "loginResponse":
        if (message.success) {
          dispatch({ type: "SET_AUTHENTICATED", payload: true });
          // 登录成功即企业账号形态（SSO 在 `resolveGatewayConfig` 里恒优先）。
          // 不能只置 isAuthenticated：状态里可能还留着登录前的 `gateway`，而
          // 归一函数优先读 credential，卡片会停在网关形态。`gateway` 照旧带上
          // ——它现在是「退出登录后会落到的那份」。
          const nextCredential = credentialAfterLogin(state.credential);
          dispatch({ type: "SET_CREDENTIAL", payload: nextCredential });
          setAccountInfo((prev) => ({
            isAuthenticated: true,
            credential: nextCredential,
            user: message.user ?? prev?.user ?? null,
            billing: prev?.billing ?? null,
            apiQuota: prev?.apiQuota ?? null,
          }));
        }
        break;
      case "logoutResponse":
        if (message.success) {
          dispatch({ type: "SET_AUTHENTICATED", payload: false });
          // 落到网关形态还是无凭据，取决于本机有没有网关凭据 —— `sso` 形态的
          // `credential.gateway` 正是「退出后会用的那份」（宿主随后推送的真值
          // 会覆盖这次预测）。不能留着旧的 `sso`：那一帧会渲染成「已登录但没
          // 名字」的空壳（spec「认证方式」场景 4：不经过无凭据中间态）。
          const nextCredential = credentialAfterLogout(state.credential);
          dispatch({ type: "SET_CREDENTIAL", payload: nextCredential });
          // 创作集入口随登录态消失（spec desktop/desktop-artifacts.md 场景 14）：
          // 退出登录那一刻就把整页收回会话视图，不等宿主推送的账户快照 —— 否则
          // 中间那几帧会出现「入口已消失、页面还停在创作集」的错位。
          setArtifactsOpen(false);
          // 登出即清空用量 —— host 随后会推 desktopAccountInfo 全量快照。
          setAccountInfo({
            isAuthenticated: false,
            credential: nextCredential,
            user: null,
            billing: null,
            apiQuota: null,
          });
        }
        break;
    }
  };

  useHostMessage(handleMessage);

  // Desktop multi-pane (FR-032): session-scoped commands carry this pane's id
  // so the host routes them to the agent bound to this pane. Untagged when
  // paneId is undefined (plugin hosts) — those backends ignore the field.
  const postToHost = useCallback(
    (message: Record<string, unknown>) => {
      const pid = paneIdRef.current;
      vscode.postMessage(
        pid === undefined ? message : { ...message, paneId: pid },
      );
    },
    [vscode],
  );

  // ── 告诉引擎「这一端摊开的是哪个 mod 面板、键盘在哪个」 ──
  // `$.ui.panes()` 的 `isShown` / `isFocused` 是**这一端的事实**，只有 surface
  // 知道（spec「面板的显示与焦点」）。发全量快照、内容没变就不发：切 tab、面板槽
  // 展开收起、键盘进出面板各触发一次。
  //
  // 这两个值在 render 里现算（下面两条 effect 共用：一条发快照，一条在焦点真的
  // 变了之后补拉一帧，见 `requestModPaneRender`）。
  const activeModTab = tabs.find((tab) => tab.id === activeTabId);
  const activeModPane: ModPaneRef | null =
    activeModTab?.kind === "mod" && activeModTab.modId && activeModTab.modPaneId
      ? { modId: activeModTab.modId, paneId: activeModTab.modPaneId }
      : null;
  // 桌面端：槽收起时面板没有画出来，就不算「正被看着」；IDE 端只要 tab 激活
  // 就在画（dock 在右侧或落到输入框上方）。
  const shownModPane =
    activeModPane && (isDesktop ? panelExpanded : true) ? activeModPane : null;
  // 焦点永远落在正显示着的那块上：切走 tab 时浏览器会把焦点交回，blur 已清，
  // 这里再收敛一次，避免一条晚到的上报把焦点记在隐藏的面板上。
  const focusedModPane =
    shownModPane && activeModTab && modFocusedTabId === activeModTab.id
      ? activeModPane
      : null;
  const modPaneViewRef = useRef<string>("");
  useEffect(() => {
    const key = JSON.stringify({
      shown: shownModPane,
      focused: focusedModPane,
    });
    if (key === modPaneViewRef.current) return;
    modPaneViewRef.current = key;
    postToHost({
      command: "modPaneView",
      payload: { shown: shownModPane, focused: focusedModPane },
    });
  }, [shownModPane, focusedModPane, postToHost]);

  // 输入框上方那条带由本实例**主动拉取**（spec「状态带、状态行与提示」）：宿主
  // 不缓存树，每次请求都真跑一遍每个 mod 的 `ui.render`。带和面板一样要报这一端
  // 多大：`columns` / `rows` 是视口，`bodyColumns` 是带自己那列（IDE 端就是
  // `mod-ide-stack`，带、状态行、提示同宽）。桌面端不报，走缺省值。
  const postModBandRender = useCallback(() => {
    postToHost({
      command: "modBandRender",
      ...(isDesktop ? {} : { payload: measureModSurface(".mod-ide-stack") }),
    });
  }, [postToHost, isDesktop]);

  // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：来由是输入框自己
  // （草稿态只它有），这里只负责把它送到宿主。视口与带同口径 —— 桌面端由宿主
  // 的输入卡决定宽度，不报；插件端报 `mod-ide-stack` 那列。
  //
  // 带 `requestId` 是因为「草稿空 ↔ 非空」可以连着来回：一笔 hook 慢的时候两笔
  // 请求会在途，回包只认最新那一笔（模数在 `modHintSeqRef` 里）。
  const modHintSeqRef = useRef(0);
  const requestModPromptHint = useCallback(
    (props: { isDraft: boolean; isWorking: boolean }) => {
      modHintSeqRef.current += 1;
      postToHost({
        command: "modPromptHintRender",
        requestId: String(modHintSeqRef.current),
        payload: {
          ...props,
          ...(isDesktop ? {} : measureModSurface(".mod-ide-stack")),
        },
      });
    },
    [postToHost, isDesktop],
  );

  // 头部标题就地编辑（spec session-management.md「会话重命名入口：CLI 与插件端」场景 8/9）：乐观更新走 reducer（sessions 列表 + currentSession 一起
  // 改，头部立即变），失败时 useSessionRename 回滚，头部就地给出可见提示。
  const applyRenamedTitle = useCallback((sessionId: string, title: string) => {
    dispatch({ type: "RENAME_SESSION", payload: { sessionId, title } });
  }, []);
  const renameSessionFromHeader = useSessionRename(vscode, applyRenamedTitle);

  // Desktop: query this pane's own workdir for its git branches (FR-052). Each
  // pane asks independently so a new-session pane keeps its workdir/branch even
  // when focus moves to a sibling pane (which would otherwise rewire the host's
  // global workdir). No clearing happens here: the gitBranches workdir key
  // already hides a stale result the moment pickerWorkdir changes (render-time
  // check), so an in-flight query for the previous directory can never render
  // under the current one.
  //
  // Depend ONLY on pickerWorkdir (a primitive string) — never on the host
  // object reference, and never on host.workdir. Rationale: when a new pane
  // boots, activateAgentInPane sends desktopWorkdirState to update the host's
  // global workdir from the previously-focused sibling's path to this pane's
  // repo root. That changes host.workdir even though THIS pane's
  // effectiveWorkdir is unchanged (spawn-before = recents[0] fallback; spawn-after
  // = state.workdir = agent.cwd = the same recents[0]). Re-querying on a
  // host.workdir change would flash the selector twice. A genuine user workdir
  // switch changes recents[0] (and thus pickerWorkdir), which is the only
  // re-query signal we want. Likewise a worktree creation must not re-query:
  // the spawned session's cwd is the worktree path, which is not a user-chosen
  // directory (not in recents), so pickerWorkdir stays on the user's repo — and
  // the query signal never fires before the first message hides the pickers.
  useEffect(() => {
    if (!isDesktop || !pickerWorkdir) return;
    // The placeholder only becomes visible if the delay elapses without a reply
    // (see branchesOverdue). Written from the timer, never synchronously.
    const timer = setTimeout(
      () => setBranchesOverdueFor(pickerWorkdir),
      BRANCH_LIST_LOADING_DELAY_MS,
    );
    branchQueryTimerRef.current = { workdir: pickerWorkdir, timer };
    postToHost({
      command: "desktopListGitBranches",
      workdir: pickerWorkdir,
      paneId,
    });
    return () => {
      clearTimeout(timer);
      if (branchQueryTimerRef.current?.timer === timer) {
        branchQueryTimerRef.current = null;
      }
    };
  }, [pickerWorkdir, isDesktop, postToHost, paneId]);

  // 环境卡「分支」行单独一问（spec desktop-session-rail.md 场景 42）：不与选择器
  // 那条合并 —— 那条的占位、计时器、依赖全按 `pickerWorkdir` 定，多挂一个目录会
  // 把它反复触发。两个目录相同时上面那条已经问过了，这里不重复发；只在列真在屏上
  // 时问（列收起 / 让位时不该有 git 读取）。
  useEffect(() => {
    if (!isDesktop || !sessionRailDataEnabled) return;
    if (!sessionBranchWorkdir || sessionBranchWorkdir === pickerWorkdir) return;
    postToHost({
      command: "desktopListGitBranches",
      workdir: sessionBranchWorkdir,
      paneId,
    });
  }, [
    sessionBranchWorkdir,
    pickerWorkdir,
    sessionRailDataEnabled,
    isDesktop,
    postToHost,
    paneId,
  ]);

  // 上下文卡的构成明细（spec desktop-session-rail.md 场景 77–80）：与列里其它卡同
  // 一条闸 —— 列收起 / 让位 / 还停在新对话页时都不发请求。节奏是「这条会话进屏取一
  // 次、这一轮结束再取一次」：进屏那一次**不看**这一轮跑没跑（场景 80 记了为什么不能
  // 拿空闲当前提）；生成中取到的那份会落后于这一轮（卡里不标注它新不新，见场景 87），
  // `railContextIdle` 翻回 true 时再取一次把它换成新的。
  // 「哪条会话的构成」读宿主权威的 `boundSessionId`（desktopPanes 推送），不是
  // 晚一拍的 `state.currentSession`：切换会话时新会话的消息先到、元数据后到，用后者
  // 判归属会在那一拍里把报告认成上一条会话的（场景 85）。
  const railContextSessionId = boundSessionId ?? state.currentSession?.id;
  const railContextIdle = !state.isStreaming && !state.isCompacting;
  /**
   * 上一次是「因为哪条会话」发的取数（场景 80）。必须记着它，否则「生成中不取」
   * 会被当成取数的前提：切到一条正在跑的会话时 isStreaming 一落地就是 true，
   * 全程没有空闲帧，这张卡就整天只剩单色条；而刚发起、恰好撞上「消息已到、流式
   * 未起」那一帧的会话又能立刻显示明细 —— 同一个操作两种结果。
   */
  const railContextFetchedForRef = useRef<string | null>(null);
  useEffect(() => {
    // 列收起 / 让位 / 还在新对话页：不取，并把「取过哪条」清掉 —— 列重新出现
    // 也算这条会话重新进屏，要再取一次。
    if (!sessionRailDataEnabled) {
      railContextFetchedForRef.current = null;
      return;
    }
    // 判据是「这一份报告归谁」。`null` 表示这一次会话还没取过 —— 与「整列都还
    // 没有会话 id」那一档（`""`）也要分开，否则第一帧就会被当成「已经取过」。
    const railContextKey = railContextSessionId ?? "";
    // 这一条会话上一次取过没有。取过之后：生成中不重取（这一轮还没定下来），空闲
    // 也得等那一笔回来再谈刷新 —— 切会话时宿主先推 panes、后推快照，两拍之间
    // `isStreaming` 还是上一条会话的 true，于是「进屏取一次」刚发出去、快照落地又
    // 把 idle 翻真，同一条会话就被取第二次（后一笔还会按 requestId 把前一笔的回包
    // 丢掉，等于白跑一次 RPC）。失败也走这条线：回包一到 pending 就清空，下一个
    // 空闲点照常重试。
    // 注意别写成 `railContextRequestRef.current?.sessionId === ...`：没有在飞那笔时
    // 左边是 `undefined`，与「整列还没有会话 id」那一档撞上会被当成「还在飞」。
    const railContextPending =
      railContextRequestRef.current !== null &&
      railContextRequestRef.current.sessionId === railContextSessionId;
    if (railContextFetchedForRef.current === railContextKey) {
      if (!railContextIdle) return;
      if (railContextPending) return;
    }
    railContextFetchedForRef.current = railContextKey;
    const requestId = `rail-context-${++railContextSeqRef.current}`;
    railContextRequestRef.current = {
      requestId,
      sessionId: railContextSessionId,
    };
    postToHost({ command: "getContextBreakdown", requestId });
  }, [
    sessionRailDataEnabled,
    railContextIdle,
    railContextSessionId,
    postToHost,
  ]);

  // 卡上该画哪一份报告（场景 85）：当前会话刚取到的那份优先，其次这条会话在会话
  // 快照里存着的那份 —— 切回一条看过构成的会话，先把上次那份显示出来，同时照常再
  // 取一次（拿到就替换，拿不到就留着那份，见场景 86）。
  const railContextCardBreakdown = useMemo(() => {
    if (railContextBreakdown?.sessionId === railContextSessionId) {
      return railContextBreakdown;
    }
    if (!railContextSessionId) return undefined;
    return sessionUi.get(railContextSessionId)?.contextBreakdown;
  }, [railContextSessionId, railContextBreakdown]);

  // 「原地守卫」：清空（`/clear`）或原地恢复替换当前会话会把正在跑的这一轮生成、
  // 正在进行的压缩、正在跑的后台任务打断，或让它们与 UI 脱离 —— streaming / 压缩
  // / 后台任务三态共用这一个守卫位（spec session-management.md 场景 2 / 6 / 7、
  // message-compact.md「压缩期间的会话保护」）。
  //
  // 它只对「原地」动作成立，所以远控页**不套用**：页面上的「新建对话」在机器上
  // 另起一条会话（initialize）、「会话」入口只改页面自己这份 sessionId 与视图，
  // 两条都不触动电脑侧正在跑的那条会话（spec remote/remote-web.md「Web 端也能发起
  // 新会话」场景 10 与「Web 页作为第五种宿主」场景 10；桌面端多会话并行模型同样
  // 不吃这条守卫）。
  const inPlaceBusy =
    state.isStreaming ||
    state.isCompacting ||
    hasRunningBackgroundTask(state.backgroundTasks);
  const inPlaceGuard = !isRemotePage && inPlaceBusy;

  const handleClearChat = useCallback(() => {
    // /clear 斜杠命令 + ChatHeader「新建对话」按钮：原地清空当前会话，streaming、
    // 压缩进行中或存在正在运行的后台任务（后台终端工具/子代理/workflow）期间
    // 忽略——后两者防原地清空把正在跑的任务中断/与 UI 脱离；压缩中清空还会
    // 让压缩摘要写进清空后的新会话（spec message-compact「压缩期间的会话保护」）。
    // 仅插件端可达（桌面端 /clear 已整端移除 2026-09-05，「新建对话」按钮也被
    // hideSessionButtons={isDesktop} 隐藏 —— 见 handleSendMessage）。
    // 这里的守卫**不**收窄成上面的 inPlaceGuard：`/clear` 无论从哪一端触发都是
    // 真正的原地清空，将来若在远控页可达也照旧该被挡住。
    if (
      stateRef.current.isStreaming ||
      stateRef.current.isCompacting ||
      hasRunningBackgroundTask(stateRef.current.backgroundTasks)
    )
      return;

    postToHost({
      command: "clearChat",
    });
  }, [postToHost]);

  // 远控页顶栏「新建对话」：不是 clearChat —— 它打开弹窗，经 shim 发
  // initialize 在远端机器上建一个全新会话（spec remote/remote-web.md「Web 端也能
  // 发起新会话」）。它是新建、不是原地清空，所以页面上不吃那条忙闲守卫——电脑侧
  // 那条会话照旧跑着（同故事场景 10）。
  const handleRemoteNewSession = useCallback(() => {
    dispatch({ type: "SHOW_DIALOG", payload: { type: "remoteNewSession" } });
    // 最近目录跟着机器走（spec core/recent-workdirs.md）：每次开弹窗都问一次，
    // 而不是把上次打开时的列表留在 reducer 里——期间电脑侧可能又用过别的目录。
    // 读不到（旧版电脑 / 通道拒绝）就什么都不发生，弹窗仍列出活会话派生的那些。
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    recentWorkdirsRequestRef.current = requestId;
    postToHost({
      command: "getRecentWorkdirs",
      requestId,
    });
  }, [dispatch, postToHost]);

  // 弹窗「最近目录」：**两段合并**（spec core/recent-workdirs.md）。
  //
  // 前一段是当前进程跑过的会话按工作目录去重（sessions 列表本身按最近活跃
  // 排序，直接沿用其顺序）；后一段是这台机器持久化的最近打开目录（宿主读
  // `~/.wave/recent-workdirs.json`，与桌面端共用同一份）——会话全删光时前者为空，
  // 后者正是「仍然记得上次用过哪个目录」的来源。没有会话、也读不到机器列表时
  // （旧版电脑）只留「浏览…」。
  //
  // 归并键是**主仓库根目录**：worktree 会话的 workdir 是它自己的工作树路径，
  // 但选目录是为了「在这个仓库里再开一条会话」，把工作树当目录列出来既重复又
  // 违反直觉（桌面端最近目录同口径：worktree 会话只记仓库根，新建会话时也不
  // 把工作树写进去）。宿主已经给了这份事实（`listDaemonSessions` 每行按
  // createdWorkdir 推导出的 `worktree.repoRoot`，fs-only、不跑 git），推导不出来
  // 就按原目录列——不确定不等于可以猜。sessions 里的 workdir 本身不改写：`@`
  // 文件提及拼绝对路径靠的是那条会话真实的 cwd。
  const remoteRecentDirs = useMemo(() => {
    const seen = new Set<string>();
    for (const s of state.sessions) {
      const dir = s.repoRoot ?? s.workdir;
      if (dir) seen.add(dir);
    }
    for (const dir of state.recentWorkdirs) {
      if (dir) seen.add(dir);
    }
    return [...seen];
  }, [state.sessions, state.recentWorkdirs]);

  const handleToastDismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // 渲染进程自己发起的轻提示（宿主没参与的动作，如文件面板「复制路径」）：
  // 走同一条顶部 toast 栈与同一套自动消失规则（无 action ⇒ 8s 后自己收）。
  // id 用自增前缀，避免与宿主下发的 toast 撞号。
  const localToastSeqRef = useRef(0);
  const pushToast = useCallback((message: string, kind: ToastKind = "info") => {
    localToastSeqRef.current += 1;
    const id = `local-toast-${localToastSeqRef.current}`;
    setToasts((prev) => [
      ...prev.filter((t) => t.id !== id),
      { id, message, type: kind },
    ]);
  }, []);

  const handleToastAction = useCallback(
    (toast: UpdateToast) => {
      if (!toast.action) return;
      postToHost({
        command: "toastAction",
        toastId: toast.id,
        action: toast.action,
      });
      // 动作语义在宿主（目前只有「聚焦后台会话」）——回传后即关闭 toast。
      setToasts((prev) => prev.filter((t) => t.id !== toast.id));
    },
    [postToHost],
  );

  // Desktop split-view: when the focused session changes (Ctrl+Tab, clicking a
  // pane, selecting a sidebar session), drop toasts pointing at the newly
  // focused session — their job (nudge the user over) is done, the confirmation
  // dialog pops now that the session is visible, and the toast would otherwise
  // linger as a duplicate prompt (spec「后台会话活动通知」scenario 12).
  const focusedSessionKey =
    host?.type === "desktop"
      ? (() => {
          const focusedPane = host.panes?.find(
            (p) => p.paneId === (host.focusedPaneId ?? host.panes?.[0]?.paneId),
          );
          return focusedPane?.sessionId
            ? `${focusedPane.host ?? "local"}:${focusedPane.sessionId}`
            : null;
        })()
      : null;

  // 切到某条会话后，指向它的「打开会话」提示就没有意义了。删（而不是渲染时过滤）
  // 是对的：切走之后再切回来也不该让它复活。首次渲染不用清——那时还没有提示。
  const [toastFocusSource, setToastFocusSource] = useState(focusedSessionKey);
  if (toastFocusSource !== focusedSessionKey) {
    setToastFocusSource(focusedSessionKey);
    if (focusedSessionKey) {
      setToasts((prev) => {
        const next = prev.filter(
          (t) =>
            !(
              t.action?.type === "focusSession" &&
              `${t.action.host}:${t.action.sessionId}` === focusedSessionKey
            ),
        );
        return next.length === prev.length ? prev : next;
      });
    }
  }

  const handleLogin = useCallback(() => {
    vscode.postMessage({ command: "login" });
  }, [vscode]);

  const handleOpenSettings = useCallback(
    (nav?: NavKey, mcpFocus?: McpSettingsFocus) => {
      if (isDesktop) {
        if (paneId !== undefined && onOpenSettingsFromPane) {
          // Pane layout (single or split, spec agent-config.md 场景 5): this
          // instance only renders its chat container — the full-page settings
          // live on the root instance's DesktopShell. Delegate so /config、
          // /agents、/skills、/mcp 在任一对话（含发过消息的）都能打开设置页。
          onOpenSettingsFromPane(nav, mcpFocus);
          return;
        }
        // Batch 2: desktop opens the settings full-page (spec 场景 1). Load the
        // configuration on entry; the settings page requests the AGENTS.md
        // editor contents itself (its own mount effect pulls each scope while
        // the value is null — user immediately, project / local（个人级）各在
        // 自己的 tab 首次激活时)。 /agents、/skills、/hooks 斜杠命令携带 nav
        // (subagents/skills/hooks) 选中对应选项卡（spec agents-command.md /
        // hooks-command.md）。
        //
        // 重置 AGENTS.md 编辑器缓存：缓存不按 workdir 键控、只随首次加载填充
        // 且从不失效——关闭设置 → 切换项目/会话 → 再打开会继续显示上一份加载
        // 的（旧值/别项目）文件。每次打开置 null 后由设置页按需重新读取当前
        // 项目的文件（host 按聚焦 pane 解析 workdir，见 desktopHost
        // handleGetAgentsContent）。
        setUserAgentsContent(null);
        setProjectAgentsContent(null);
        setLocalAgentsContent(null);
        // 读状态与冲突提示同样逐次作废：缓存内容既然重读，hash 也必须跟着重取
        // （否则会拿上一轮打开时的 hash 去校验这一轮的写入）。
        setAgentsReadState({});
        setAgentsConflict(null);
        setAgentsSaving(false);
        setSettingsOpen(true);
        if (nav) setSettingsNav(nav);
        // 只有「MCP 服务」有落点上下文；别的视图带进来的一律丢掉，免得下次从
        // 侧栏点进 MCP 却沿用上一次那台服务器的 Tab。
        setMcpSettingsFocus(nav === "mcp" ? mcpFocus : undefined);
        vscode.postMessage({ command: "getConfiguration" });
        return;
      }
      // plugin hosts (VSCE/JetBrains): the host opens the settings tab webview in
      // the editor area (spec 场景 10) and serves the shared SettingsPage there.
      // nav 随 openSettings 透传，host 经 settingsState 下发给设置页。
      vscode.postMessage({ command: "openSettings", ...(nav ? { nav } : {}) });
    },
    [vscode, isDesktop, paneId, onOpenSettingsFromPane],
  );

  // Remote-control Web page: the host has no `openExternal` to route to (the page
  // IS a browser), so these two open a plain browser tab instead of a dead
  // request — same URL, native behaviour (spec remote/remote-web.md 场景 21).
  const openInBrowser = useCallback((url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  }, []);

  const handleOpenEnterpriseConsole = useCallback(() => {
    if (serverUrl) {
      if (isRemotePage) {
        openInBrowser(serverUrl);
        return;
      }
      vscode.postMessage({ command: "openExternal", url: serverUrl });
    }
  }, [vscode, serverUrl, isRemotePage, openInBrowser]);

  // 账户卡片的「帮助文档」：serverUrl + /docs 走系统浏览器（spec 场景 4）.
  const handleOpenHelpDocs = useCallback(() => {
    if (serverUrl) {
      const url = `${serverUrl.replace(/\/+$/, "")}/docs/`;
      if (isRemotePage) {
        openInBrowser(url);
        return;
      }
      vscode.postMessage({
        command: "openExternal",
        url,
      });
    }
  }, [vscode, serverUrl, isRemotePage, openInBrowser]);

  const handleLogout = useCallback(() => {
    vscode.postMessage({ command: "logout" });
  }, [vscode]);

  // 更新按钮状态机（交互设计 §4）：下载由宿主在后台自动完成，webview 只负责一个
  // 用户动作——在重启确认框点「立即重启」时通知宿主安装并重启（S3）。
  const handleRestartApp = useCallback(() => {
    vscode.postMessage({ command: "desktopUpdateRestart" });
  }, [vscode]);

  // 用量刷新（spec desktop-account「用量刷新时机」场景 4）：头是主源，打开用量
  // 浮层时再向账户接口核对一次全量（到期日 / 企业池 / 余额）。一次打开只发一次，
  // 由 AccountCard 在「收起 → 打开」那一刻调用。
  const handleRefreshAccountUsage = useCallback(() => {
    vscode.postMessage({ command: "desktopRefreshAccountUsage" });
  }, [vscode]);

  // Batch 2 settings full-page (desktop): close returns to the conversation
  // view; the next 设置 click re-opens it (spec 场景 1/11). The AGENTS.md
  // editor contents are re-fetched on open so unsaved edits are discarded.
  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  // 设置页「新建/编辑」→ 关闭设置页并预填 AI 对话框提示词（desktop）。设置页
  // 打开期间 chatContainer 卸载（settingsOpen 替换视图），MessageInput 重挂载
  // 后才能写入——用 prefillRequest + effect 在渲染后写入并聚焦。
  //
  // openFile（编辑操作附带的配置文件路径）随同一请求下行：目标 ChatApp 在写入
  // 提示词的同时把该文件打开到右侧文件面板（对齐消息路径点击同款面板），使
  // 「编辑 = 回到会话视图预填 + 对照配置文件」一次完成。
  //
  // FR-032 桌面 pane 布局：设置页全页挂在 root 实例（paneId undefined），而各
  // pane 的输入框在 DesktopShell 内的 pane-scoped ChatApp（ref 各自独立），root
  // 的 messageInputRef 恒 null——直接写会静默丢 prompt。此时捕获点击瞬间的
  // focused pane 作 targetPaneId，把请求留给 DesktopShell 下行到匹配 pane。
  const handlePrefillPrompt = useCallback(
    (prompt: string, openFile?: string) => {
      setSettingsOpen(false);
      const panes = host?.panes;
      if ((panes?.length ?? 0) > 0) {
        setPendingPrefill({
          prompt,
          openFile,
          nonce: ++prefillNonceRef.current,
          targetPaneId: host?.focusedPaneId ?? panes?.[0]?.paneId,
        });
      } else {
        setPendingPrefill({
          prompt,
          openFile,
          nonce: ++prefillNonceRef.current,
        });
      }
    },
    [host?.focusedPaneId, host?.panes],
  );

  // root 单布局（无 pane）：chatContainer 重挂载完成后把待填提示词写入本地输入框
  // （编辑请求另把 openFile 经 openFileRef 打开到本实例的右侧文件面板）。pane
  // 布局的请求带 targetPaneId，改由 pane ChatApp 写回并回调清除，这里跳过。
  //
  // 就绪闸门：**权威快照落地**（state.initialStateReceived）且输入框真的挂载了。
  // 只等「认证状态」不够——宿主 pushInitialState 先发 authStatusResponse（它就
  // 把 initialized 置真、输入区挂载）再发 setInitialState，在两者之间写入的草案会
  // 被紧接着的快照按 inputContent 重置成空（线上缺陷：桌面端「新增钩子」跳回会话
  // 首屏看不到预填文本，切走再切回才有）。未就绪时保留 pending、等下一次渲染重跑，
  // 绝不在这里清空请求。
  useEffect(() => {
    if (settingsOpen || pendingPrefill === null) return;
    if (pendingPrefill.targetPaneId !== undefined) return;
    if (!state.initialStateReceived || state.isRestoring) return;
    const input = messageInputRef.current;
    if (!input) return;
    input.loadDraft(pendingPrefill.prompt);
    if (pendingPrefill.openFile) openFileRef.current(pendingPrefill.openFile);
    setPendingPrefill(null);
  }, [
    settingsOpen,
    pendingPrefill,
    state.initialStateReceived,
    state.isRestoring,
  ]);

  // DesktopShell 下行 prefillRequest 到 pane 后清除 root pending。pane ChatApp
  // 应用时回调（带 nonce）——nonce 不匹配则忽略（防旧回执清掉更新的请求）。
  const handlePrefillApplied = useCallback((nonce: number) => {
    setPendingPrefill((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);

  // 2026-10-23 评论（点 `button.desktop-sidebar-new-chat.is-active`「创作集」）：
  // 「创作集选中后，还能同时选中插件市场是不对的」——侧栏两个整页入口（插件市场 /
  // 创作集）必须互斥（后开者优先）：只开一个、侧栏也只亮一个。
  // 插件市场整页（desktop，spec ecosystem/plugin.md「插件市场」场景 1/2）：侧边栏
  // 入口是开关——未打开则打开，已打开则关闭；与设置页、创作集互斥
  // （后开者优先）。返回当前会话与再次点击入口同效（场景 2）。
  const handleTogglePluginMarket = useCallback(() => {
    setPluginMarketOpen((prev) => !prev);
    setSettingsOpen(false);
    setArtifactsOpen(false);
    setScheduledTasksOpen(false);
  }, []);

  const handleClosePluginMarket = useCallback(() => {
    setPluginMarketOpen(false);
  }, []);

  const handleToggleArtifacts = useCallback(() => {
    setArtifactsOpen((prev) => !prev);
    setSettingsOpen(false);
    setPluginMarketOpen(false);
    setScheduledTasksOpen(false);
  }, []);

  const handleCloseArtifacts = useCallback(() => {
    setArtifactsOpen(false);
  }, []);

  const handleToggleScheduledTasks = useCallback(() => {
    setScheduledTasksOpen((prev) => !prev);
    setSettingsOpen(false);
    setPluginMarketOpen(false);
    setArtifactsOpen(false);
  }, []);

  const handleCloseScheduledTasks = useCallback(() => {
    setScheduledTasksOpen(false);
  }, []);

  /**
   * 创作集「添加作品 → 任一类型」：关掉页面、请宿主**新开一个对话**（目录沿用左侧
   * 选中的文件夹），再把模板提示词预填进那个新对话（`desktopArtifactsNewFromTemplate`
   * 由宿主建会话后下发 prefillPrompt）。设计师 2026-11-06 口径：不再填进当前对话。
   */
  const handleNewFromTemplate = useCallback(
    (prompt: string) => {
      setArtifactsOpen(false);
      vscode?.postMessage({
        command: "desktopArtifactsNewFromTemplate",
        prompt,
      });
    },
    [vscode],
  );

  /** 打开（不切换）插件市场整页——供 pane 委派路径调用：pane 实例本身不渲染整页，
   *  且整页覆盖 pane 行后输入框已不可达，故「打开」与「切换」在用户层面是同一个
   *  动作。 */
  const handleOpenPluginMarket = useCallback(() => {
    setPluginMarketOpen(true);
    setSettingsOpen(false);
    setArtifactsOpen(false);
    setScheduledTasksOpen(false);
  }, []);

  /**
   * 提出一轮旁路提问（spec commands/btw-command.md「Webview 端继续提问」）。
   * 主输入框的 `/btw <问题>` 与面板输入框共用这一条路径：把这一轮以 loading
   * 状态压进面板 → 立刻落进会话快照（首个流式分片按 requestId 必须查得到）→
   * 带上本段此前**已完成**的最近 10 轮作为历史、以及段标识发给宿主。
   *
   * 面板不在就是「新开一段」（spec「侧聊分段与上下文冻结」场景 1）：新段有新的
   * `segmentId`，宿主侧据此从此刻的主对话重新 fork 一份冻结前缀。
   */
  const askBtw = useCallback(
    (rawQuestion: string) => {
      const question = rawQuestion.trim();
      if (!question) return;
      const current = btwPanelRef.current;
      const previousTurns = current?.turns ?? [];
      const segmentId = current?.segmentId ?? makeBtwSegmentId();
      const requestId = makeBtwRequestId();
      const turn: BtwTurn = {
        requestId,
        question,
        answer: "",
        loading: true,
        contentStarted: false,
        failed: false,
      };
      const panel: BtwPanelState = {
        segmentId,
        turns: [...previousTurns, turn],
        draft: "",
      };
      setBtwPanel(panel);
      if (btwKeyRef.current)
        sessionUi.patch(btwKeyRef.current, { btwPanel: panel });
      const history = btwHistory(previousTurns);
      postToHost({
        command: "askBtw",
        question,
        requestId,
        segmentId,
        ...(history.length > 0 ? { history } : {}),
      });
    },
    [postToHost],
  );

  /** 当前弹层类型的最新值：环的 toggle 判定要在回调里读（不能靠 state 闭包）。 */
  const activeDialogRef = useRef(state.activeDialog);
  activeDialogRef.current = state.activeDialog;

  /**
   * 打开 `/context` 浮层（spec commands/context-command.md 场景 1）：点用量环与
   * 跑 `/context` 走同一个入口，形态完全一致。锚点现取一次 —— 环没渲染（新会话
   * 首轮之前）时 MessageInput 退回整条底栏，浮层不会飘到视口角落（场景 2）。
   */
  const openContextPanel = useCallback(() => {
    setContextAnchorRect(
      messageInputRef.current?.getContextAnchorRect() ?? null,
    );
    dispatch({ type: "SHOW_DIALOG", payload: { type: "context" } });
  }, []);

  /**
   * 上下文卡里的「压缩对话」（spec desktop-session-rail.md 场景 80/81）：发的是与
   * 输入框里敲 `/compact`（不带附加指令）**完全相同**的那条请求 —— 卡不自己改用量
   * 数字、不自己起进度，压缩过程与结果仍由宿主已有的压缩消息驱动。生成中照常可点：
   * 判据与 /compact 一致，界面不自己发明禁用条件。
   */
  const handleCompactSession = useCallback(() => {
    postToHost({ command: "compact" });
  }, [postToHost]);

  /**
   * 环的点击：浮层已经开着就收起。点环本身不算「点外部」（`ContextDialog` 的
   * `anchorRef` 豁免），所以收起只能靠这里 —— 否则用户点了环想收起来，得去点
   * 别处。`/context` 命令仍走 `openContextPanel`，重复执行不会把已开的浮层关掉。
   */
  const toggleContextPanel = useCallback(() => {
    if (activeDialogRef.current === "context") {
      dispatch({ type: "HIDE_DIALOG" });
      return;
    }
    openContextPanel();
  }, [openContextPanel]);

  /**
   * 发一笔 Fork 请求。两个入口共用这一份「在飞」状态、超时与回执：
   *  - 操作条上那颗 Fork：给切点，复制到**该条消息所在轮**的末尾；
   *  - `/branch`：不给切点，从**末尾**整段复制（spec
   *    commands/branch-command.md「在界面里也能整段另开一条」场景 1）。
   *
   * 宿主回的 `forkResult` 按 requestId 认领（`forkRequestRef`），所以两条入口
   * 连着来时也不会互相放开对方的置灰。
   */
  const requestFork = useCallback(
    (messageId?: string, options?: { announce?: boolean }) => {
      const requestId = `fork-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      // `announce` 跟着这笔请求走到回执里：见 `case "forkResult"` 那句「只有
      // `/branch` 弹」。
      forkRequestRef.current = {
        id: requestId,
        announce: options?.announce === true,
      };
      setForkPending({ sessionId: state.currentSession?.id });
      if (forkTimerRef.current !== null) {
        window.clearTimeout(forkTimerRef.current);
      }
      forkTimerRef.current = window.setTimeout(() => {
        forkTimerRef.current = null;
        // 回执先到（或已经换了另一笔）：这轮超时不碰当前状态。
        const current = forkRequestRef.current;
        if (current === null || current.id !== requestId) return;
        forkRequestRef.current = null;
        setForkPending(null);
      }, FORK_PENDING_TIMEOUT_MS);
      // 不带切点时**不要**带这个键：宿主按「有没有 messageId」分辨两种派生。
      postToHost({
        command: "forkSession",
        ...(messageId !== undefined ? { messageId } : {}),
        requestId,
      });
    },
    [postToHost, state.currentSession?.id],
  );

  const handleSendMessage = useCallback(
    (
      text: string,
      images?: Array<{ data: string; mediaType: string }>,
      force: boolean = false,
    ) => {
      const trimmedText = text.trim();
      if (!trimmedText && (!images || images.length === 0)) return;

      // 宿主本地的斜杠命令：**剩下的**那些（设置页 / 插件市场 / 钩子 / 技能 /
      // 子代理 / MCP / 计划 / 远程控制自身）远程控制 Web 页一律不拦
      // （spec remote/remote-web.md 场景 21）：它们背后要么是宿主的**界面**能力，
      // 要么只有宿主侧才有意义，拦下来只会打开一个永远加载中的死弹窗；页面不拦 =
      // 文本按普通消息发给宿主。服务端真能做的两条（/compact、/status）不受影响。
      //
      // 第二批解禁（2026-10-17）之后，`/clear` `/rewind` `/tasks` `/workflows`
      // 不在这条守卫里了：宿主侧方法已在白名单里、shim 有回执，
      // 页面这一侧也没有宿主 UI 依赖（弹窗都长在本组件里），所以远端照常拦截
      // ——见下面各自的注释与 spec「页面能执行的那批宿主命令」。
      //
      // `/btw` 同样在守卫之外（spec「Web 页也能用 /btw 旁路提问」）：它的面板长在
      // 本组件的输入区上方，不在宿主界面里，所以那条「宿主界面能力」的判据对它是
      // 例外——远端照常拦截，否则这句 `/btw 问题` 会作为正文进主对话、还能触发工具。
      const interceptHostLocalCommand = !isRemotePage;

      // `/focus [on|off]`（spec ui/focus-view.md 场景 1）：**会话级**开关，不落盘
      // ——所以它跟宿主界面无关，四端（含远控页）都拦，且不改 `viewMode`。裸
      // `/focus` 取反；切到别的会话即回到 `viewMode` 的持久默认（见上面 focusView
      // 的推导）。带别的参数（如 `/focus maybe`）按普通消息放行，不猜用户意思。
      const focusCommand = /^\/focus(?:\s+(on|off))?$/i.exec(trimmedText);
      if (focusCommand) {
        const arg = focusCommand[1]?.toLowerCase();
        setFocusOverride({
          sessionId: focusSessionId,
          value: arg === "on" ? true : arg === "off" ? false : !focusView,
        });
        return;
      }

      // Intercept local slash commands — open dialogs instead of sending to agent
      // Desktop: /clear 已整端移除（2026-09-05 拍板），不再拦截 —— 手动敲 /clear
      // 作为普通消息发送（SDK 从未注册 clear，发给模型无害）；插件端保留拦截。
      // 远控页现在也拦截（第二批解禁）：`clearMessages` 已在白名单里，但它是**写**
      // 操作（换绑新 sessionId + 跑 Session hooks），所以页面上先确认一次再发
      // ——见 `pendingClearConfirm` 与下面那个 ConfirmDialog。
      if (!isDesktop && trimmedText === "/clear") {
        if (isRemotePage) setPendingClearConfirm(true);
        else handleClearChat();
        return;
      }
      if (trimmedText === "/compact" || trimmedText.startsWith("/compact ")) {
        const customInstructions =
          trimmedText.slice("/compact".length).trim() || undefined;
        postToHost({
          command: "compact",
          customInstructions,
        });
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/config") {
        // 不再弹窗：与点击头部设置按钮一致，打开设置页「全局设置」选项卡
        // （2026-08-29 用户拍板，对齐 /agents → subagents、/skills → skills；
        // 见 SettingsPage 全局设置视图）。
        handleOpenSettings();
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/plugin") {
        // 桌面端在设置页里不再有「插件市场」入口（spec ecosystem/plugin.md 场景 3、
        // A-016），视图只由侧边栏整页承载，故 /plugin 也落到整页；插件端没有
        // 侧边栏整页，仍唤起设置页并选中「插件市场」选项卡（对齐 /mcp、/skills）。
        if (isDesktop) {
          if (paneId !== undefined && onOpenPluginMarketFromPane) {
            // pane 实例只渲染自己的会话区，整页在 root 的 DesktopShell 上
            onOpenPluginMarketFromPane();
            return;
          }
          setPluginMarketOpen(true);
          setSettingsOpen(false);
          // 侧栏两个整页入口互斥：/plugin 打开插件市场时也要收起创作集，
          // 否则会同时亮两个入口（2026-10-23 评论）。
          setArtifactsOpen(false);
          return;
        }
        handleOpenSettings("plugins");
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/reload-plugins") {
        // 插件变更的就地重载：不重建会话、不进对话，只让宿主把磁盘上的插件状态
        // 换装进当前进程内的 live 会话（docs/specs/ecosystem/plugin.md）。
        postToHost({ command: "reloadPlugins" });
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/mcp") {
        // 不再弹窗：唤起设置页并选中「MCP 服务」选项卡（2026-08-29 用户拍板，
        // 弹窗内容已迁移到设置页，见 SettingsMcpView）。
        handleOpenSettings("mcp");
        return;
      }
      if (trimmedText === "/status") {
        dispatch({ type: "SHOW_DIALOG", payload: { type: "status" } });
        return;
      }
      // `/context`：上下文窗口构成浮层（spec commands/context-command.md）。浮层
      // 锚在输入框旁的用量环上（点环同入口），数据由宿主的 `getContextBreakdown`
      // 转发它自己 agent 的结果，不是把 `/context` 当消息发给模型。
      if (trimmedText === "/context") {
        openContextPanel();
        return;
      }
      // `/tasks` 与 `/workflows`：数据由 shim 补齐（`backgroundTasksChange` /
      // `getSessionInfo.backgroundTasks` 与 `getWorkflowRuns`），所以远端照旧拦截
      // ——这两条是只读弹窗，不需要确认。
      //
      // 桌面端例外：后台任务是右侧面板的一个 tab（spec
      // desktop/desktop-right-panel.md「后台任务面板」），复用面板的单实例 /
      // 空间守卫 / 逐会话记忆，不再弹居中对话框盖住会话。插件端与远控页没有
      // 面板机制，保持对话框。
      if (trimmedText === "/tasks") {
        openTasksSurfaceRef.current();
        return;
      }
      // `/workflows` 与 `/tasks` 是同一承载的别名（2026-11-18：工作流就是后台
      // 任务的一种，任务 id 即 runId，独立工作流面板已删除——spec
      // multi-agent/workflow.md「工作流管理入口」）。命令本身没有作用对象，
      // 所以停在列表；要直达某个运行，走工具行上的那个入口。
      if (trimmedText === "/workflows" || trimmedText === "/workflows ") {
        openTasksSurfaceRef.current();
        return;
      }
      // `/diff` 只列给桌面端（见 `hostSlashCommands.ts`）：差异面板就是右侧面板
      // 的一个 tab（spec desktop/desktop-diff-panel.md），复用它的单实例 / 空间
      // 守卫 / 逐会话记忆。插件端与远控页没有面板机制，手打不拦 —— 按普通消息
      // 处理，与桌面端 `/clear` 同口径，不报错。
      if (isDesktop && trimmedText === "/diff") {
        tryOpenPanelRef.current("diff");
        return;
      }
      // `/export` 只列给桌面端（见 `hostSlashCommands.ts`）：导出的是 `tar.gz`
      // 归档，需要主进程的原生「保存」对话框和 `shell.showItemInFolder`
      // （spec commands/export-command.md「桌面端」）。插件端与远控页手打不拦
      // —— 按普通消息处理，与桌面端 `/clear` 同口径。
      //
      // 页面这边不发任何状态：读转录、渲染、打包、提示全在主进程，回包走
      // `showToast`（窗口级，不需要 pane 归属）。
      if (isDesktop && trimmedText === "/export") {
        postToHost({ command: "desktopExportSessionTranscript" });
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/remote-control") {
        // 手机接管本机会话（远端控制面）：不再弹窗，而是唤起设置页并选中
        // 「远程控制」选项卡（2026-10-17 用户拍板，与 /agents → subagents、
        // /skills → skills 同一条既有语义；对话框内容整块搬进了
        // SettingsRemoteControlView）。桌面端与插件端都放行 —— 各自的会话就在
        // 自己那个 stdio 子进程里，手机要在哪套会话上做审批，就得由那台进程去连
        // relay。远控网页本身不拦（`interceptHostLocalCommand`）：那一页就是二维码
        // 指向的东西，在页面上给自己开一个「远程控制」入口是自我指涉。
        handleOpenSettings("remoteControl");
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/agents") {
        // 不再弹窗：唤起设置页并选中「子代理」选项卡（2026-08-29 用户拍板，
        // 弹窗内容已迁移到设置页，见 SettingsSubagentsView）。
        handleOpenSettings("subagents");
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/skills") {
        // 不再弹窗：唤起设置页并选中「技能」选项卡（见 SettingsSkillsView）。
        handleOpenSettings("skills");
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/hooks") {
        // 唤起设置页并选中「钩子」选项卡（对齐 /agents → subagents、/skills →
        // skills 的现有模式；见 SettingsHooksView）。
        handleOpenSettings("hooks");
        return;
      }
      if (interceptHostLocalCommand && trimmedText === "/memory") {
        // 记忆的编辑面在设置页左导航「记忆」（三档 AGENTS.md + 自动记忆规则），
        // 所以这条与 /agents /skills /hooks 同一范式：唤起设置页并选中该视图
        // （spec memory-management.md「`/memory` 唤起设置页的记忆视图」）。
        handleOpenSettings("personalization");
        return;
      }
      // `/rewind`：检查点由宿主回（远端的 shim 转发 `listRewindCheckpoints`）。
      // 选中一条之后与消息上的回滚按钮走**同一个**确认框（`pendingRewindId`）。
      if (trimmedText === "/rewind") {
        if (stateRef.current.isStreaming) return;
        setRewindPopupOpen(true);
        setRewindCheckpointsLoading(true);
        postToHost({ command: "listRewindCheckpoints" });
        return;
      }
      // `/branch`（spec commands/branch-command.md「在界面里也能整段另开一条」）：
      // 与操作条上的 Fork **同一条链路**，只是不带切点——整段带走。四端都拦，包括
      // 远控页：这一条没有宿主界面依赖，页面只发一条命令、切会话全在宿主那侧。
      //
      // 只认裸 `/branch`（`trimmedText` 已经 trim 过，所以尾随空白也算裸）；带参数
      // 的 `/branch 实验` 按普通消息放行，与 `/focus maybe` 同一条规则：不猜用户意思，
      // 界面上也不提供「先填名字再执行」那一步（改名走 /rename）。
      //
      // 两种「这次不做」都得说一句。CLI 那条在流式期间是静默忽略，界面里静默等于
      // 「点了没反应」，所以这一端必须给说明（同一故事场景 3 / 4）。
      if (trimmedText === "/branch") {
        if (stateRef.current.isStreaming) {
          pushToast("回复完成后才能 branch。");
          return;
        }
        // 判据与 `isNewSessionState` 的后半段同一把尺子：隐藏的 meta 消息不算内容。
        const hasVisibleMessages = stateRef.current.messages.some(
          (message) => !(message.role === "user" && message.isMeta),
        );
        if (!hasVisibleMessages) {
          pushToast("还没有可复制的对话。");
          return;
        }
        requestFork(undefined, { announce: true });
        return;
      }
      if (trimmedText === "/resume") {
        // Desktop: scan the current conversation's host's disk (all projects),
        // so sessions this app never created are reachable. plugin hosts: reopen
        // the header popup over the already-loaded list — same scope as the
        // 「历史对话」 button, which the plugin cannot widen (no workspace switch).
        if (isDesktop) {
          const requestId = String(Date.now());
          resumeRequestIdRef.current = requestId;
          setResumeSessions([]);
          setResumeLoading(true);
          setResumePickerOpen(true);
          postToHost({ command: "desktopListResumeSessions", requestId });
        } else if (isRemotePage) {
          // 远控页：向承接进程要**这台机器磁盘上**的历史会话（host 级读），打开
          // 整页列表。`limit` 是按帧预算定的上限（规格场景 2）——宿主照单截取，
          // 这一端不分页也不重试。
          const requestId = String(Date.now());
          resumeDiskRequestIdRef.current = requestId;
          setResumeDiskSessions([]);
          setResumeDiskError(null);
          setResumeDiskLoading(true);
          setResumeDiskOpen(true);
          postToHost({ command: "listResumeSessions", requestId, limit: 200 });
        } else {
          setResumePickerOpen(true);
        }
        return;
      }
      // /btw side question — answered out-of-band via askBtw, never enters the chat.
      // Not behind `interceptHostLocalCommand`: the panel is this component's own UI,
      // so the remote page serves it too (route: shim → bridge `askBtw`).
      // 带问题 = 在当前这一段上追问一轮（没有面板就是新开一段，从最新的主对话
      // fork）；裸 `/btw` = 打开面板（没有轮次时显示用法说明，可直接在面板输入框
      // 里问）——见 spec「Webview 端继续提问」场景 8/9 与「侧聊分段与上下文冻结」场景 1。
      if (trimmedText === "/btw" || trimmedText.startsWith("/btw ")) {
        const question = trimmedText.slice("/btw".length).trim();
        if (!question) {
          // 没有面板 = 建立新的一段（spec「侧聊分段与上下文冻结」场景 1）：段标识
          // 现在就生成，第一问发出时引擎按那一刻的主对话 fork 冻结前缀。
          const opened: BtwPanelState = btwPanelRef.current ?? {
            segmentId: makeBtwSegmentId(),
            turns: [],
            draft: "",
          };
          setBtwPanel(opened);
          if (btwKeyRef.current)
            sessionUi.patch(btwKeyRef.current, { btwPanel: opened });
          return;
        }
        askBtw(question);
        return;
      }
      // /plan — host-local command (CLI Ink overlay / IDE plan preview /
      // desktop Plan panel). Forwarded to the host instead of being sent to the
      // agent; the host switches to plan mode or shows the current plan. Not on
      // the remote page: there is no plan preview there and no place to show
      // the current plan except the ExitPlanMode card.
      if (
        interceptHostLocalCommand &&
        (trimmedText === "/plan" || trimmedText.startsWith("/plan "))
      ) {
        const args = trimmedText.slice("/plan".length).trim() || undefined;
        postToHost({ command: "planCommand", args });
        return;
      }

      // Desktop worktree flow (FR-023): on the first message of a new session
      // with the worktree checkbox on, create the worktree first — the main
      // process switches into it and forwards this message.
      if (paneId && groupKeyRef.current?.startsWith("new:"))
        sentFromNewSessionRef.current = true;
      // 判据见 isNewSessionState：`/rewind` 回到第一条、`/clear` 之后列表也是空
      // 的，但那条会话已经在跑（有 sessionId、在侧边栏、可能已有 worktree），
      // 此时发送必须走普通发送、在同一会话里继续，不得按新会话规则建 worktree。
      if (
        host?.type === "desktop" &&
        isNewSessionState(
          paneHasContentRef.current,
          stateRef.current.messages,
        ) &&
        worktreeChecked &&
        effectiveWorkdirRef.current &&
        gitBranches &&
        // git 不可用时宿主回的是一条真值回执（只是 branches 为空 + reason），
        // 不能当「有分支可建」用：那样会去建 worktree、失败后把用户这条消息
        // 丢掉，而界面上勾选框画的是「未勾选」（spec 场景 4）。
        !gitBranches.gitUnavailable
      ) {
        setWorktreeCreating(true);
        postToHost({
          command: "desktopCreateWorktree",
          workdir: effectiveWorkdirRef.current,
          baseBranch: worktreeBranch || gitBranches.current,
          text: trimmedText,
          images: images,
        });
        return;
      }

      // Send to extension
      postToHost({
        command: "sendMessage",
        text: trimmedText,
        images: images,
        force: force,
      });
    },
    [
      isDesktop,
      isRemotePage,
      handleClearChat,
      handleOpenSettings,
      host,
      worktreeChecked,
      worktreeBranch,
      postToHost,
      paneId,
      gitBranches,
      onOpenPluginMarketFromPane,
      askBtw,
      openContextPanel,
      focusView,
      focusSessionId,
      requestFork,
      pushToast,
    ],
  );

  const handleAbortMessage = useCallback(() => {
    if (!state.isStreaming) return;

    postToHost({
      command: "abortMessage",
    });
  }, [state.isStreaming, postToHost]);

  const handleDeleteQueuedMessage = useCallback(
    (id: string) => {
      // Optimistically update local state (filter by id)
      const newQueue = state.queuedMessages.filter((qm) => qm.id !== id);
      dispatch({ type: "SET_QUEUED_MESSAGES", payload: newQueue });

      // If the deleted one is being edited, exit editing mode
      if (state.editingQueuedId === id) {
        dispatch({ type: "SET_EDITING_QUEUED_ID", payload: null });
      }

      // Notify extension to delete from SDK's queue by id
      postToHost({
        command: "deleteQueuedMessageById",
        id,
      });
    },
    [state.queuedMessages, state.editingQueuedId, postToHost],
  );

  const handleEditQueuedMessage = useCallback(
    (id: string) => {
      const qm = state.queuedMessages.find((m) => m.id === id);
      if (!qm) return;

      const text = qm.content || qm.text || "";

      // Load content into this pane's input via the imperative ref (scoped to this
      // pane only; window.postMessage would be received by all split-view panes).
      messageInputRef.current?.loadQueuedEditContent(text);
      dispatch({ type: "SET_EDITING_QUEUED_ID", payload: id });
    },
    [state.queuedMessages],
  );

  const handleSendQueuedMessage = useCallback(
    (id: string) => {
      const qm = state.queuedMessages.find((m) => m.id === id);
      if (!qm) return;

      const text = qm.content || qm.text || "";
      const images = qm.images?.map((img) => ({
        data: img.path || "",
        mediaType: img.mimeType || "",
      }));

      // force=true: terminate current conversation and send this message immediately
      handleSendMessage(text, images, true);

      // Optimistically remove from queue + notify backend (and exit editing if applicable)
      handleDeleteQueuedMessage(id);
    },
    [state.queuedMessages, handleSendMessage, handleDeleteQueuedMessage],
  );

  const handleSubmitQueuedEdit = useCallback(
    (
      id: string,
      text: string,
      images?: Array<{ data: string; mediaType: string }>,
    ) => {
      postToHost({
        command: "updateQueuedMessage",
        id,
        text,
        images,
      });
      dispatch({ type: "SET_EDITING_QUEUED_ID", payload: null });
    },
    [postToHost],
  );

  const handleCancelQueuedEdit = useCallback(() => {
    dispatch({ type: "SET_EDITING_QUEUED_ID", payload: null });
  }, []);

  // 「打开后台任务面并定位到这个任务」的一次性请求：桌面端挂在 tab 上
  // （`PanelTab.tasksFocus`），这里给没有面板机制的宿主（插件端 / 远控页）用。
  // 消费即清，关掉对话框也清——下次打开该是列表态。
  const [tasksDialogFocus, setTasksDialogFocus] =
    useState<BackgroundTasksFocus | null>(null);
  const handleTasksFocusConsumed = useCallback(() => {
    setTasksDialogFocus(null);
  }, []);

  const handleDialogClose = useCallback(() => {
    setTasksDialogFocus(null);
    dispatch({ type: "HIDE_DIALOG" });
  }, []);

  // 设置页提交用户偏好（全局设置 / 记忆）：**没有保存按钮**，每个控件改动时
  // 自己提交自己那一键，这里只负责转发 updateConfiguration。失败回执
  // （configurationError）由设置页用于回滚；成功/失败 toast 由宿主全局提示，
  // 设置页不渲染页面内反馈（见 spec agent-config「设置页控件的保存时机」与
  // desktop-settings「设置页反馈语义」）。
  const handleConfigurationSave = useCallback(
    (configData: ConfigurationData) => {
      vscode.postMessage({
        command: "updateConfiguration",
        configurationData: configData,
      });
    },
    [vscode],
  );

  // 设置「记忆」AGENTS.md 编辑器保存：经 setAgentsContent RPC 写回文件（用户级
  // ~/.wave/AGENTS.md / 项目级 <workdir>/AGENTS.md / 个人级
  // <workdir>/AGENTS.local.md），host 回发 agentsContentSaved 复位 agentsSaving
  // （成功/失败 toast 由宿主在回发时一并发出）。除用户级外（项目级 / 个人级）都
  // 落在某个项目目录里，必须携带当前 workdir 供 host 解析目标文件——个人级漏带
  // 会被 host 拒绝。
  //
  // `expectedHash` 是编辑器打开时读到的那份内容的 hash（`null` = 当时文件不存在）：
  // 宿主拿它和磁盘现状比对，不一致就拒绝写入（spec memory-management 场景 12）。
  // `undefined`（宿主没给读状态）时**整个字段不发**，保持老的「不校验」行为
  // （场景 13：不带 hash 的调用方不得因此保存失败）。
  const handleSaveAgentsContent = useCallback(
    (scope: AgentsScope, content: string, expectedHash?: string | null) => {
      setAgentsSaving(true);
      vscode.postMessage({
        command: "setAgentsContent",
        scope,
        content,
        workdir: scope === "user" ? undefined : effectiveWorkdir,
        ...(expectedHash === undefined ? {} : { expectedHash }),
      });
    },
    [vscode, effectiveWorkdir],
  );

  // Welcome page shows only when there are no visible messages yet. An
  // unauthenticated user who sends a message must still see the chat, not the
  // welcome page.（`hasVisibleMessages` / `showWelcome` 定义在上面那一列几何判据
  // 之前：这条判据同时管着欢迎页、桌面端新会话的目录选择器与工作树触发，以及
  // 对话信息栏的显隐。）
  // Withhold the welcome page until the initial state (incl. auth status) has
  // arrived, otherwise logged-in users see the login CTA flash before
  // setInitialState updates isAuthenticated to true.
  const showWelcomeReady = showWelcome && state.initialized;
  // MessageInput 是否已挂载（输入区在欢迎页就绪或已有消息时渲染）。pane-scoped
  // ChatApp 在设置页关闭后重挂载，初始收不到 snapshot（LoadingLogo 无输入框），
  // 需等宿主 webviewReady 回放 setInitialState 后才真正挂载输入框。
  const inputAreaMounted = showWelcomeReady || !showWelcome;
  // 远控页此刻**一条会话都没有**（电脑侧全被删光 / 刚开机还没建）：页面手里既没有
  // sessionId、也没有任何 workdir，而「新建一条」必须先选目录——规格明确不允许
  // 「不选目录直接创建」（隐式落到服务进程的 cwd，spec remote/remote-web.md「Web 端
  // 也能发起新会话」场景 2）。所以这种状态下没有可发出去的会话：见 `inputDisabledReason`。
  const remotePageWithoutSession = isRemotePage && !state.currentSession;
  // 发送入口的禁用原因。三条原因互斥、同一时刻只有一条生效，**登录优先**：
  // 未登录必然发不出消息（实测：无凭据时既无模型请求、也不报错，只是静默挂住），
  // 而「桌面还没选目录」「远控页还没建会话」只是本地还没定位到项目——同时成立时先说
  // 更根本的那条。
  // 文案由本处派生、经 MessageInput 的 `placeholder` 口子传入（组件不硬编码原因），
  // 未禁用时传 undefined ⇒ 组件回落到默认的 /快捷指令 提示。
  // 复用 MessageInput 既有的 disabled 语义（contentEditable=false ＋ 发送/附件/
  // 快捷指令/权限模式按钮置灰）；禁用原因只写在输入框占位文案里——不新增提示行、
  // 不在输入区放登录按钮、不写「请去某处登录」的指路文案（登录入口用户自己能看见：
  // 插件端欢迎页 / 桌面左侧账户卡）。
  // 「无可用凭据」而不是「未登录」：配了 WAVE_API_KEY 却没登录企业账号的用户能
  // 正常发消息（网关形态），用 isAuthenticated 反推会把这个人的输入框锁死——
  // 命令行还能跑、桌面端卡住的那类失效（spec desktop/desktop-account.md
  // 「认证方式」故事；sso-auth.md 场景 8）。文案不变。
  const noUsableCredential = !hasUsableCredential(
    state.credential,
    state.isAuthenticated,
  );
  const inputDisabledReason = noUsableCredential
    ? "请先登录后再发送消息"
    : host?.type === "desktop" && !effectiveWorkdir
      ? "请先选择项目目录"
      : remotePageWithoutSession
        ? "请先新建对话并选择工作目录"
        : undefined;
  const inputDisabled = inputDisabledReason !== undefined;

  // pane-scoped ChatApp（paneId 非空，DesktopShell 内）：收到指向本 pane 的
  // prefillRequest（settings 关闭、pane 行重挂载后随行下发）→ 输入框就绪后
  // loadDraft 并回调 root 清除；编辑请求附带的 openFile 同时在右侧文件面板
  // 打开（与单布局 root effect 同一路径，仅落点为本 pane 自己的面板）。
  // effect 以 nonce 变化识别新请求；仅匹配 pane 收到请求（DesktopShell 过滤
  // targetPaneId），故此 effect 无跨 pane 竞态。若请求到达时输入框尚未挂载
  // （宿主 snapshot 未回放），pending 保持不下发、待 inputAreaMounted 翻转后
  // 本 effect 重跑补写。
  //
  // 闸门里必须有 `initialStateReceived`：pane 行重挂载后宿主先发 authStatusResponse
  // （initialized 置真 ⇒ inputAreaMounted 就为 true），随后才发 setInitialState；
  // 只等 inputAreaMounted 会在两条消息之间写入，写好的草案被快照按 inputContent
  // 重置成空（线上缺陷：设置页「新增钩子」跳回会话首屏看不到预填文本）。
  const prefillRequestNonce = prefillRequest?.nonce;
  const paneInitialStateReceived = state.initialStateReceived;
  useEffect(() => {
    if (paneId === undefined) return;
    if (!prefillRequest || prefillRequestNonce === undefined) return;
    if (!inputAreaMounted || !paneInitialStateReceived) return;
    if (state.isRestoring) return;
    const input = messageInputRef.current;
    if (!input) return;
    input.loadDraft(prefillRequest.prompt);
    if (prefillRequest.openFile) {
      openFileRef.current(prefillRequest.openFile);
    }
    onPrefillApplied?.(prefillRequest.nonce);
  }, [
    prefillRequest,
    prefillRequestNonce,
    paneId,
    onPrefillApplied,
    inputAreaMounted,
    paneInitialStateReceived,
    state.isRestoring,
  ]);

  // Initialize webview and load sessions on component mount
  useEffect(() => {
    dispatch({ type: "SET_SESSIONS_LOADING", payload: true });
    vscode.postMessage({
      command: "webviewReady",
    });
  }, [vscode]);

  const handleSessionSelect = useCallback(
    (sessionId: string) => {
      // 原地守卫（streaming / 压缩中 / 正在跑的后台任务）：恢复替换当前会话会把
      // 后台任务中断或与 UI 脱离，压缩中切换还会让压缩摘要写进切换后的会话
      // （spec message-compact「压缩期间的会话保护」）。远控页的「会话」入口不在
      // 此列——它只改页面自己这份视图，电脑侧那条会话照旧跑着（spec
      // remote/remote-web.md「Web 页作为第五种宿主」场景 10）。
      if (inPlaceGuard) return;

      const restore = () => {
        // 清空当前任务列表：避免恢复期间残留旧会话的任务，
        // 并让新会话任务从空状态进入（若全部已完成则直接保持隐藏）
        dispatch({ type: "SET_TASKS", payload: [] });

        postToHost({
          command: "restoreSession",
          sessionId,
        });
      };
      // 换会话会把 tabs 整份换掉，带草稿的 file tab 随之离开视野：先问（spec
      // desktop-file-panel.md「文件面板内编辑与保存」场景 6）。
      if (!hasDirtyDraft()) {
        restore();
        return;
      }
      void askDiscardUnsavedDraft().then((discard) => {
        if (!discard) return;
        discardAllDrafts();
        restore();
      });
    },
    [inPlaceGuard, postToHost, hasDirtyDraft, discardAllDrafts],
  );

  const handleInputCleared = useCallback(() => {
    dispatch({ type: "INPUT_CLEARED" });
  }, []);

  /**
   * `/resume` picker selection. plugin hosts go through handleSessionSelect so the
   * restore path and its streaming/background-task guard are exactly the ones
   * the 「历史对话」 list uses. Desktop picks arrive from the disk scan, which
   * carries the session's own workdir — the host switches the pane to that
   * session (spawning/activating it) after verifying the directory exists.
   */
  const handleResumeSelect = useCallback(
    (sessionId: string) => {
      setResumePickerOpen(false);
      if (!isDesktop) {
        handleSessionSelect(sessionId);
        return;
      }
      const session = resumeSessions.find((s) => s.id === sessionId);
      if (!session?.workdir) return;
      const resume = () =>
        postToHost({
          command: "desktopResumeSession",
          sessionId,
          workdir: session.workdir,
        });
      // 桌面端的 `/resume` 是宿主侧换会话（同 handleSessionSelect 的离开语义）。
      if (!hasDirtyDraft()) {
        resume();
        return;
      }
      void askDiscardUnsavedDraft().then((discard) => {
        if (!discard) return;
        discardAllDrafts();
        resume();
      });
    },
    [
      isDesktop,
      resumeSessions,
      handleSessionSelect,
      postToHost,
      hasDirtyDraft,
      discardAllDrafts,
    ],
  );

  const handleResumeClose = useCallback(() => {
    setResumePickerOpen(false);
    // Drop the correlation so a scan still in flight cannot repopulate a
    // closed picker.
    resumeRequestIdRef.current = "";
  }, []);

  // Desktop panel comments (preview element picks, diff-line comments) land in
  // this pane's input (not sent), so several can be batched and edited before
  // sending.
  //
  // 2026-09-16 需求八起，预览全屏里这块输入框以**浮动对话框**形态留在视野内
  // （见下方 desktop-chat-body 的 preview-fullscreen 分支），所以评论不再需要先
  // 退出全屏才能被看到：在全屏里点元素加评论，标注就直接出现在右下角的对话框里。
  //
  // 仍然入队而不是同一个 tick 里直接 appendText：输入区可能还没挂载（欢迎页等
  // snapshot 落地的半就绪窗口），同一个 tick 写会落空。队列由紧随其后的 effect 在
  // 「输入区已挂载」后再写入（与 #2496 预填提示词同一条「就绪后写入」路径）。
  // 队列是**追加**语义（分隔符与 MessageInput.appendText 保持一致）：用户连点几个
  // 元素攒评论，绝不能覆盖已经攒下的内容。
  const [pendingCommentAppend, setPendingCommentAppend] = useState<
    string | null
  >(null);
  const handleAddComment = useCallback((text: string) => {
    setPendingCommentAppend((prev) => (prev ? `${prev}\n\n${text}` : text));
  }, []);

  // 评论排队等输入框就绪。闸门只有「输入区已挂载 + 不在恢复态 + ref 拿得到」——
  // 比预填提示词（#2496）那道闸门少一个 `initialStateReceived`，理由是这个窗口里
  // 不存在「写入被快照重置」的风险：预填是**程序化**地在刚挂载的输入框里灌一个草稿，
  // 会撞上 authStatusResponse 与 setInitialState 之间的半就绪窗口；而评论追加发生在
  // 面板已经用起来的时段（快照早落地），写进去的文本同时经 updateInputContent 回到
  // 宿主草稿，迟到的快照拿到的是同一份内容。把快照也当闸门反而有害：宿主没回放快照
  // 的路径（老 demo / 无快照宿主）会让评论卡在队列里不发。
  useEffect(() => {
    if (pendingCommentAppend === null) return;
    if (!inputAreaMounted || state.isRestoring) return;
    const input = messageInputRef.current;
    if (!input) return;
    input.appendText(pendingCommentAppend);
    setPendingCommentAppend(null);
  }, [pendingCommentAppend, inputAreaMounted, state.isRestoring]);

  // Re-focus input when command finishes running (e.g., after bang execution)
  useEffect(() => {
    if (!state.isCommandRunning && messageInputRef.current) {
      messageInputRef.current.focus();
    }
  }, [state.isCommandRunning]);

  const handleConfirmation = useCallback(
    (confirmationId: string, decision?: ConfirmationDecision) => {
      postToHost({
        command: "confirmationResponse",
        confirmationId,
        approved: true,
        decision,
      });
      dispatch({ type: "HIDE_CONFIRMATION", payload: confirmationId });
      // 作答即用户主动把对话推下去：视口回到底部并恢复跟随，与发新消息同一条
      // 路（spec ui/message-rendering-system.md 场景 6）。弹窗自己出现不算——
      // 那条仍只是「请求」，不覆盖阅读位置。
      messageListRef.current?.pinToBottom("smooth");
    },
    [postToHost],
  );

  const handleRejection = useCallback(
    (confirmationId: string) => {
      postToHost({
        command: "confirmationResponse",
        confirmationId,
        approved: false,
      });
      dispatch({ type: "HIDE_CONFIRMATION", payload: confirmationId });
      // 拒绝与批准同等：也是作答，也把视口交回对话末尾。
      messageListRef.current?.pinToBottom("smooth");
    },
    [postToHost],
  );

  const handleRewindToMessage = useCallback(
    (messageId: string) => {
      if (state.isStreaming) return;
      setPendingRewindId(messageId);
    },
    [state.isStreaming],
  );

  /**
   * 从这条消息 Fork 出一条新会话（spec `ui/message-actions.md` 故事 3）。
   *
   * 页面只发一条命令：复制转录到「这一轮结束」为止、切到新会话都是宿主那侧的事
   * （SDK 的 `branchSession`）。切过去之后宿主按「换了一条会话」把新会话的首屏
   * 整份推回来 —— 与回滚同一条「宿主重推、页面不自裁」的路（回滚回执也不带
   * 列表，但那边宿主会补一次快照）。所以这里既不改消息列表、也不动草稿：
   * 它们都随那次快照重放。
   */
  const handleForkFromMessage = useCallback(
    (messageId: string) => {
      // 生成回复期间照常可点（spec ui/message-actions.md 故事 3 场景 8）：派生之后
      // 原对话那一轮停不停由宿主按自己的会话承载能力决定，页面不在这里挡。
      // 聚焦视图里渲染的是片段（`a2:b0`），切点得按转录里的原消息 id 找。
      requestFork(sourceMessageId(messageId));
    },
    [requestFork],
  );

  // 「把本轮转到后台」：与输入框里的 Ctrl/Cmd+B 是同一条命令、同一段宿主逻辑
  // （`backgroundCurrentTask`），这里只是把它做成一个可见入口——四个 GUI 宿主
  // 都已注册，远控页亦然（spec: task-background-execution.md「前台工具后台化」）。
  // 不弹确认：它不杀任务、不删文件、不动会话，只是把执行位置换到后台。
  const handleBackgroundCurrentTask = useCallback(() => {
    postToHost({ command: "backgroundCurrentTask" });
  }, [postToHost]);

  // Web Push 通知开关（spec remote/remote-pwa.md「锁屏也能知道」）：手机页是唯一跑在
  // 浏览器里、能持有推送订阅的宿主，所以这段只有它有。页面侧 shim 才是两个事实的
  // 持有者（浏览器能力位、中继登记的订阅 id），这里不问就不猜：挂载时问一次，之后
  // 每次开 / 关都由 shim 把四个事实整组发回来（见 `pushState` 那条 case）。
  const [pushState, setPushState] = useState<PushState | undefined>(undefined);
  useEffect(() => {
    if (!isRemotePage) return;
    vscode.postMessage({ command: "getPushState" });
  }, [isRemotePage, vscode]);
  const pushNotifications = useMemo<PushNotificationControl | undefined>(
    () =>
      isRemotePage && pushState
        ? {
            state: pushState,
            onEnable: () =>
              vscode.postMessage({ command: "enablePushNotifications" }),
            onDisable: () =>
              vscode.postMessage({ command: "disablePushNotifications" }),
          }
        : undefined,
    [isRemotePage, pushState, vscode],
  );

  // /rewind popup selection reuses the same ConfirmDialog flow as the
  // per-message rewind button.
  const handleRewindCheckpointSelect = useCallback((messageId: string) => {
    setRewindPopupOpen(false);
    setPendingRewindId(messageId);
    messageInputRef.current?.focus();
  }, []);

  const handleRewindPopupClose = useCallback(() => {
    setRewindPopupOpen(false);
    messageInputRef.current?.focus();
  }, []);

  // 底栏选中一个模型：即时回显新模型名（不等宿主回执——setModel 在会话内是同步
  // 生效的），再让宿主落盘。远控页先落进 `pendingModelSwitch`：`setModel` 写的是
  // 用户级配置文件，换的是这台机器上所有会话（以及此后新开的）的模型，值得在手机
  // 上问一次（spec remote/remote-web.md「页面能执行的那批宿主命令」）。
  const handleModelSelect = useCallback(
    (model: string) => {
      if (isRemotePage) {
        setPendingModelSwitch(model);
        return;
      }
      setCurrentModel(model);
      postToHost({ command: "setModel", model });
      messageInputRef.current?.focus();
    },
    [isRemotePage, postToHost],
  );

  // 对话信息栏「后台任务」卡行内那颗「停止」：与右侧面板同一个 hook —— 同一条命令、
  // 同一套「停止中...」的置位与解除（spec 场景 57–60）。通道走 `postToHost`（带
  // `paneId`，多窗格时这条会话级别的命令要落到本窗格的那个 agent 上）。
  const { stoppingId: stoppingTaskId, handleStop: handleStopBackgroundTask } =
    useBackgroundTaskStop({ tasks: state.backgroundTasks, post: postToHost });

  // 关闭（关闭按钮 / Esc）= 丢弃这一段侧聊（spec「侧聊分段与上下文冻结」场景 6）：
  // 轮次清空、宿主侧释放冻结的父对话前缀并中止在途的那一轮。此后迟到的回包按
  // requestId 查不到归属，自然丢弃。再打开（裸 `/btw`）是新的一段。
  const handleBtwClose = useCallback(() => {
    const panel = btwPanelRef.current;
    setBtwPanel(null);
    if (btwKeyRef.current)
      sessionUi.patch(btwKeyRef.current, { btwPanel: null });
    if (panel) postToHost({ command: "closeBtw", segmentId: panel.segmentId });
    messageInputRef.current?.focus();
  }, [postToHost]);

  // 面板输入框的草稿随会话保留（切走再回来还写着），所以它进会话快照而不是组件
  // 本地 state。写快照这步不必另做——上面的回写 effect 以 btwPanel 为依赖。
  const handleBtwDraftChange = useCallback((draft: string) => {
    setBtwPanel((panel) => (panel ? { ...panel, draft } : panel));
  }, []);

  // Preview fullscreen is conversation-scoped: switching to another
  // conversation always exits it (unlike the /btw panel, which is retained per
  // conversation — see the btw swap/sync effects near the panel-group ones).
  // ChatApp stays mounted across sidebar session switches, so the local
  // fullscreen state would otherwise survive into the next conversation.
  // Fullscreen belongs to the outgoing session's preview tab — a stale true
  // hides the conversation column and the panel slot with no UI left to
  // restore it (关闭全屏预览后对话框消失, PM bug 3465519197988352). Switching
  // conversations is the universal escape hatch. `previous !== undefined`
  // keeps the initial mount a no-op.
  const fullscreenSessionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const sessionId = state.currentSession?.id;
    const previous = fullscreenSessionRef.current;
    fullscreenSessionRef.current = sessionId;
    if (previous !== undefined && previous !== sessionId) {
      setPreviewFullscreen(false);
    }
  }, [state.currentSession?.id]);

  // 插件 mod 的三样输出都跟着会话走（spec「状态带、状态行与提示」）：换会话时
  // 整组清空并重拉一次带。清空是因为它们描述「此刻这个会话的界面」，上一个会话
  // 的 mod 状态画在新会话里就是错的；重拉是因为带是**拉取式**的，新会话就绪后
  // 不问就永远不会出现（mod 的 `$.state` 才是真相，它自己不会推树过来）。
  const [modSourceSession, setModSourceSession] = useState(
    state.currentSession?.id,
  );
  if (modSourceSession !== state.currentSession?.id) {
    setModSourceSession(state.currentSession?.id);
    setModBands([]);
    setModStatuses([]);
    setModToasts([]);
  }
  useEffect(() => {
    for (const timer of modToastTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    modToastTimersRef.current.clear();
    // 挂载时也要拉一次：新建会话还没有 id（`currentSession` 为空），带一样得出现
    // —— 它是「还没开口就先看到状态」的那条路（spec「不开面板也能把信息放在用户
    // 眼前」）。
    postModBandRender();
  }, [state.currentSession?.id, postModBandRender]);

  // 卸载时把还在计时的 toast 计时器清掉（ChatApp 会随会话/设置页整块卸载）。
  useEffect(
    () => () => {
      for (const timer of modToastTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      modToastTimersRef.current.clear();
    },
    [],
  );

  // 模型清单与当前模型由宿主解析（settings.json / env 链），底栏要随时显示，所以
  // 挂载时拉一次、会话一换再拉一次（每个会话的 agent 可以带自己的 `--model`）。
  // 远端页也拉（shim 已转发 `getConfiguredModels`），否则手机上的选择器没有候选。
  // 宿主没有 agent 时回空清单 → 选择器自己隐藏；首个会话建好后再拉就有值了。
  const modelSessionId = state.currentSession?.id;
  useEffect(() => {
    postToHost({ command: "getConfiguredModels" });
  }, [modelSessionId, postToHost]);

  const handleClearConfirm = useCallback(() => {
    setPendingClearConfirm(false);
    handleClearChat();
  }, [handleClearChat]);

  const handleModelSwitchConfirm = useCallback(() => {
    const model = pendingModelSwitch;
    setPendingModelSwitch(null);
    if (model) {
      setCurrentModel(model);
      postToHost({ command: "setModel", model });
    }
    messageInputRef.current?.focus();
  }, [pendingModelSwitch, postToHost]);

  /** 插件变更强引导弹窗的确认：走既有 `reloadPlugins` 命令（与 `/reload-plugins`
   *  同一条就地重载路径，不重建会话、不打断正在生成的回合）。 */
  const handlePluginReloadConfirm = useCallback(() => {
    setPluginChangePending(false);
    postToHost({ command: "reloadPlugins" });
  }, [postToHost]);

  const handleRewindConfirm = useCallback(() => {
    const messageId = pendingRewindId;
    setPendingRewindId(null);
    if (messageId) {
      // The host replies with `rewindResult` on this requestId; the list itself
      // is never re-sent — the reply is what authorizes the local cut below.
      const requestId = `rewind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      pendingRewindsRef.current.set(requestId, messageId);
      postToHost({
        command: "rewindToMessage",
        messageId,
        requestId,
      });
    }
  }, [pendingRewindId, postToHost]);

  const showPanelHint = useCallback(
    (text: string) => {
      // Route local validations (panel min-width refusals, preview URL checks)
      // through the host's global toast so desktop hints share one presentation
      // with host failures instead of a second hint style.
      postToHost({ command: "desktopShowHint", text });
    },
    [postToHost],
  );

  // Desktop remote sessions: request an ssh port forward for the clicked
  // localhost URL (scenario 15). The main process picks a local port, starts
  // `ssh -N -L` and replies with the rewritten 127.0.0.1 address, which the
  // preview pane then loads. Repeated clicks on the SAME link while the forward
  // is established or connecting are no-ops — the tunnel is reused, not rebuilt.
  const acquireForward = useCallback(
    (host: string, url: string, tabId?: string) => {
      // The forward is keyed by the session's panel-group key; without one (a
      // pane-less desktop view) there is nothing to cache the reference under.
      if (!groupKey) return;
      let remotePort: number;
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          showPanelHint("仅支持 http/https 链接");
          return;
        }
        remotePort = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
      } catch {
        showPanelHint("无效的预览链接");
        return;
      }
      const requestId = `fwd-${++forwardSeqRef.current}`;
      const fwd = { host, remotePort, originalUrl: url, requestId };
      setCurrentForward(fwd);
      // Remember which preview tab asked for this tunnel so the port-forward
      // reply lands on that tab (a sibling preview tab keeps its own URL).
      if (tabId) forwardTabIdRef.current.set(requestId, tabId);
      // Keep the reference in the session's cached group immediately (not via the
      // state-sync effect below) so a desktopForwardPortResult reply — which may
      // arrive on the very next event-loop turn — can match this forward even if
      // the effect hasn't flushed yet. A pane rebinding to another session then
      // keeps THIS session's forward cached for when it comes back.
      sessionUi.patch(groupKey, { forward: fwd });
      // The session id scopes the tunnel's lifetime on the host — it stays alive
      // across UI actions and is only released when the session is deleted
      // (scenario 18).
      postToHost({
        command: "desktopForwardPort",
        host,
        url,
        requestId,
        sessionId: groupKey,
      });
    },
    [postToHost, showPanelHint, groupKey],
  );

  // Desktop: idle-preload the lazily injected xterm chunk so the first
  // terminal open doesn't pay the fetch+parse cost.
  useEffect(() => {
    if (!isDesktop) return;
    const id = window.requestIdleCallback?.(() => prefetchTerminalLib());
    return () => {
      if (id !== undefined) window.cancelIdleCallback?.(id);
    };
  }, [isDesktop]);

  // Tabbed layout: opening a panel no longer auto-replaces existing panels
  // (the old multi-select side-by-side model is gone — see spec
  // desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与欢迎页共存」): the shared
  // slot space guard below refuses with a hint when the conversation column
  // cannot keep its minimum width, and never closes existing tabs.
  // Generates a fresh tab id (kind-prefixed, monotonically increasing per kind).
  const genTabId = useCallback((kind: DesktopPanelKind): string => {
    tabSeqRef.current[kind] += 1;
    return `${kind}-${tabSeqRef.current[kind]}`;
  }, []);

  // Auto 40/60 split (spec desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与
  // 欢迎页共存」场景 7-9): a slot width the user has never manually dragged
  // re-splits the row whenever the panel opens — the conversation keeps ~40%
  // (floor CHAT_MAIN_MIN_WIDTH), the slot takes the remainder. A manual drag
  // (handlePanelWidthChange) marks the slot and locks its width from then on
  // (「手动拖宽后锁定」). Reads the live container width, so a window resize is
  // reflected on the next open/expand.
  const autoFillPanelWidth = useCallback((): void => {
    if (panelWidthManualRef.current) return;
    const containerW = chatContainerRef.current?.getBoundingClientRect().width;
    if (!containerW) return;
    setPanelWidth(autoPanelWidth(containerW));
  }, []);

  // Expanding the panel — from collapsed, from the empty state, or on first
  // mount with restored tabs — re-applies the auto 40/60 split so the slot
  // tracks the space currently available, unless the user dragged the width by
  // hand. (Opening a NEW tab runs its own auto-split through
  // ensurePanelSpace below.)
  const prevPanelExpandedRef = useRef<boolean | null>(null);
  useEffect(() => {
    const was = prevPanelExpandedRef.current;
    prevPanelExpandedRef.current = panelExpanded;
    if (panelExpanded && was !== true) autoFillPanelWidth();
  }, [panelExpanded, autoFillPanelWidth]);

  // Shared space guard: the conversation column must keep its minimum width
  // next to the panel; a shrunken window clamps the shared slot width before
  // the panel shows. Refuses (with a hint) when even that cannot fit.
  const ensurePanelSpace = useCallback((): boolean => {
    const containerW = chatContainerRef.current?.getBoundingClientRect().width;
    if (containerW) {
      // Tabbed layout: one slot, so the only space guard is whether the
      // conversation column keeps its minimum width next to the panel.
      if (containerW - PANEL_MIN_WIDTH < CHAT_MAIN_MIN_WIDTH) {
        showPanelHint("空间不足，无法开启面板");
        return false;
      }
      // Never-dragged slots re-apply the 40/60 auto split (spec
      // desktop-right-panel.md「右侧面板 · 展开/折叠」场景 7-9); manual ones keep their
      // width and are only clamped when the window shrank past them.
      if (!panelWidthManualRef.current) {
        setPanelWidth(autoPanelWidth(containerW));
      } else if (panelWidthRef.current > containerW - CHAT_MAIN_MIN_WIDTH) {
        setPanelWidth(containerW - CHAT_MAIN_MIN_WIDTH);
      }
    }
    return true;
  }, [showPanelHint]);

  // Append a NEW tab instance and activate it. Multi-instance kinds (preview /
  // diff / file) call this for every open action; single-instance kinds route
  // through ensureUniqueTab instead. Returns the new id, or null when a guard
  // refuses (the tab cap, or the space guard) — nothing is opened in that case.
  // A file tab is the exception: its tier evicts the least recently opened file
  // tab instead of refusing (spec desktop-right-panel.md 场景 15/16).
  const addTab = useCallback(
    (tab: Omit<PanelTab, "id">): string | null => {
      // 上限分两档：绑定文件的 tab 交给 appendFileTab 淘汰最久未打开的那个，其余
      // 这一档满了就拒绝新建。判定放在纯状态这一步——下面的 space guard 会顺带
      // 重分槽宽，一次拒绝不该有副作用。
      const fileTab = tab.kind === "file" && tab.file !== undefined;
      if (!fileTab) {
        const others = tabsRef.current.filter((t) => fileOf(t) === undefined);
        if (others.length >= PANEL_MAX_TABS) {
          showPanelHint(
            `面板标签已达上限（${PANEL_MAX_TABS} 个），请先关闭一个`,
          );
          return null;
        }
      }
      if (!ensurePanelSpace()) return null;
      const id = genTabId(tab.kind);
      const added: PanelTab = { ...tab, id };
      setTabs((prev) =>
        fileTab
          ? appendFileTab(prev, added, activeTabIdRef.current)
          : [...prev, added],
      );
      setActiveTabId(id);
      // Opening a tab via any path (link, file path, "＋", empty-state entry)
      // brings the panel back if it was collapsed — the raised tab wins over
      // the previously viewed one (「除非用户通过其他方式调起新的 tab 那么以调起
      // 时候的 tab 为优先」).
      setPanelExpanded(true);
      return id;
    },
    [ensurePanelSpace, genTabId, showPanelHint],
  );

  // Open-or-activate a single-instance kind (plan / diff / terminal / tasks):
  // the existing tab is activated, never duplicated.
  const ensureUniqueTab = useCallback(
    (kind: DesktopPanelKind): string | null => {
      const existing = tabsRef.current.find((t) => t.kind === kind);
      if (existing) {
        setActiveTabId(existing.id);
        setPanelExpanded(true);
        return existing.id;
      }
      return addTab({ kind });
    },
    [addTab],
  );

  useEffect(() => {
    ensureTabRef.current = ensureUniqueTab;
  }, [ensureUniqueTab]);

  // "＋" tab-bar menu: preview adds a fresh blank tab every time (its address
  // bar lets the user type a new URL); file opens/activates the one file **list**
  // tab. The rest (plan/diff/terminal/tasks) are single-instance: open-or-
  // activate the unique tab, never duplicating.
  const tryOpenPanel = useCallback(
    (kind: DesktopPanelKind): boolean => {
      if (kind === "preview") {
        return addTab({ kind }) !== null;
      }
      // 文件：打开的是**清单 tab**（同一个 kind、没有 file，至多一个），已有就
      // 只激活它。具体文件走 openFileInPanel（按路径 open-or-activate）。
      if (kind === "file") {
        const existing = tabsRef.current.find(
          (t) => t.kind === "file" && !t.file,
        );
        if (existing) {
          setActiveTabId(existing.id);
          setPanelExpanded(true);
          return true;
        }
        return addTab({ kind: "file" }) !== null;
      }
      return ensureUniqueTab(kind) !== null;
    },
    [ensureUniqueTab, addTab],
  );

  useEffect(() => {
    tryOpenPanelRef.current = tryOpenPanel;
  }, [tryOpenPanel]);

  // 面板上的一次性定位请求消费掉：留着它，切走会话再切回来会又跳一次详情
  // （spec desktop/desktop-right-panel.md 场景 15 要求回来时是列表态）。
  const clearTabTasksFocus = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && t.tasksFocus ? { ...t, tasksFocus: undefined } : t,
      ),
    );
  }, []);

  // 后台任务面只有一个承载：桌面端是右侧面板的 tab，其余宿主是对话框
  // （插件端与远控页没有面板机制）。带 id 打开时直接进那个任务的详情——对话里
  // 已后台化的工具行、Workflow 工具行都从这里进来（spec
  // multi-agent/task-background-execution.md「从工具行进入后台任务详情」）。
  const openTasksSurface = useCallback(
    (taskId?: string) => {
      // 不带 id = 「打开列表」：显式发 `{ list: true }`，否则面板会停在用户上次看的
      // 那条详情上（卡底的「N 个已完成」就是这么进来的，场景 85）。
      const focus: BackgroundTasksFocus = taskId ? { taskId } : { list: true };
      if (isDesktop) {
        // 单实例：已有 tab 就激活并换掉它上面的定位请求（新对象 = 新请求，
        // 因此再点一次同一行也有效）。
        const tabId = ensureUniqueTab("tasks");
        if (tabId && focus) {
          setTabs((prev) =>
            prev.map((t) => (t.id === tabId ? { ...t, tasksFocus: focus } : t)),
          );
        }
        return;
      }
      setTasksDialogFocus(focus);
      dispatch({ type: "SHOW_DIALOG", payload: { type: "tasks" } });
    },
    [isDesktop, ensureUniqueTab],
  );

  useEffect(() => {
    openTasksSurfaceRef.current = openTasksSurface;
  }, [openTasksSurface]);

  // 「这个任务还在不在本会话的任务列表里」——工具行尾那颗入口按它显隐。
  // 按 id 集合的字符串 memo：任务状态每帧都在推（工作流的进度事件尤其密），
  // 但 id 集合只在任务增删时变，所以这条判据不会把消息列表拖进每帧重渲。
  const backgroundTaskIdKey = useMemo(
    () => state.backgroundTasks.map((t) => t.id).join("\u0000"),
    [state.backgroundTasks],
  );
  const backgroundTaskIds = useMemo(
    () =>
      new Set(backgroundTaskIdKey ? backgroundTaskIdKey.split("\u0000") : []),
    [backgroundTaskIdKey],
  );
  const hasBackgroundTask = useCallback(
    (taskId: string) => backgroundTaskIds.has(taskId),
    [backgroundTaskIds],
  );
  const handleOpenBackgroundTask = useCallback(
    (taskId: string) => openTasksSurfaceRef.current(taskId),
    [],
  );

  // Close a set of tabs (the × on one tab, and the tab-bar context menu's
  // 关闭其他 / 关闭右侧 / 全部关闭). Closing the active tab falls back to the
  // neighbour left of the first closed tab (browser-tab semantics); closing the
  // LAST tab takes the slot down with it (spec desktop-right-panel.md 场景 10:
  // 关闭最后一个 tab 时右侧面板随之一并收起，不显示空态). Closing destroys the
  // instance — re-opening creates a fresh one (terminal PTYs / preview guests do
  // not survive close).
  const closeTabs = useCallback(
    (ids: string[]) => {
      const idSet = new Set(ids);
      const current = tabsRef.current;
      const closing = current.filter((t) => idSet.has(t.id));
      if (closing.length === 0) return;
      const at = current.findIndex((t) => idSet.has(t.id));
      const next = current.filter((t) => !idSet.has(t.id));
      setTabs(next);
      if (activeTabIdRef.current && idSet.has(activeTabIdRef.current)) {
        setActiveTabId(next.length ? next[Math.max(0, at - 1)].id : null);
      }
      for (const removed of closing) {
        // Closing a local-.html preview tab releases the pane's re-hosting
        // server reference; with the last reference the host tears the server
        // down (spec desktop-preview.md「本地 HTML 文件预览」 scenario 8). The
        // release is keyed by the tab's file path — other tabs previewing other
        // files (even on the same served root) keep their server alive.
        if (removed.kind === "preview" && removed.previewFilePath) {
          pendingPreviewFallbackRef.current.delete(removed.id);
          postToHost({
            command: "desktopPreviewFileRelease",
            path: removed.previewFilePath,
          });
        }
        // A mod tab going away is the user closing the pane: the host drops the
        // pane snapshot (spec ecosystem/plugin-mods.md). The mod itself is not
        // notified — it has no "panel closed" hook.
        if (removed.kind === "mod" && removed.modId && removed.modPaneId) {
          postToHost({
            command: "modPanelEvent",
            payload: {
              modId: removed.modId,
              paneId: removed.modPaneId,
              key: "",
              kind: "close",
              origin: "person",
            },
          });
        }
      }
      if (closing.some((t) => t.kind === "preview") || next.length === 0) {
        setPreviewFullscreen(false);
      }
      if (next.length === 0) setPanelExpanded(false);
    },
    [postToHost],
  );

  // 关掉带草稿的 file tab 等于丢弃它的草稿：先问（spec desktop-file-panel.md
  // 「文件面板内编辑与保存」场景 6）。批量关（关闭其他/右侧/全部）也只问一次。
  const closeTabsWithConfirm = useCallback(
    (ids: string[]) => {
      const dirty = tabsRef.current.some(
        (t) => ids.includes(t.id) && isFileViewDirty(fileOf(t)?.fileView),
      );
      if (!dirty) {
        closeTabs(ids);
        return;
      }
      void askDiscardUnsavedDraft().then((discard) => {
        if (discard) closeTabs(ids);
      });
    },
    [closeTabs],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => closeTabsWithConfirm([tabId]),
    [closeTabsWithConfirm],
  );

  // Header 面板按钮: expand/collapse the right-hand panel (spec
  // desktop-right-panel.md「右侧面板 · 展开/折叠、空间守卫与欢迎页共存」). Collapsing
  // hides the slot but keeps every tab instance mounted
  // (display:none in the slot JSX) — tabs, the active tab and the dragged width
  // all survive, and the next expand restores them. Fullscreen can't stay on
  // while collapsed (the slot hides the whole chat column), so collapsing
  // exits it; expanding leaves it untouched.
  const handleTogglePanelExpanded = useCallback(() => {
    setPanelExpanded((prev) => {
      const next = !prev;
      if (!next) setPreviewFullscreen(false);
      return next;
    });
  }, []);

  // Clicking a tab: switch the active panel without closing anything. Clicking
  // the already-active file tab re-reads that file (browser-tab habit, tab
  // story scenario 12). Switching away from a tab that holds an unsaved draft
  // asks first (spec「文件面板内编辑与保存」场景 6) — 「继续编辑」cancels the
  // switch instead of silently dropping the draft.
  const handleActivatePanel = useCallback(
    (tabId: string) => {
      const target = tabsRef.current.find((t) => t.id === tabId);
      if (!target) return;
      const activeId = activeTabIdRef.current;
      if (activeId && activeId !== tabId) {
        const current = tabsRef.current.find((t) => t.id === activeId);
        if (isFileViewDirty(fileOf(current)?.fileView)) {
          void askDiscardUnsavedDraft().then((discard) => {
            if (!discard) return;
            discardAllDrafts();
            setActiveTabId(tabId);
          });
          return;
        }
      }
      if (activeId === tabId) {
        const file = fileOf(target);
        if (file) openFileInPanelRef.current(file.path);
        return;
      }
      setActiveTabId(tabId);
    },
    [discardAllDrafts],
  );

  // Header 面板 menu (checkbox per kind). Checking a kind opens it (preview and
  // file add / activate their own tab, the rest open-or-activate); unchecking
  // closes EVERY tab of that kind — the checkbox mirrors "any tab of this kind
  // is open", so a multi-instance kind (preview / file, list tab included) goes
  // away entirely. Clearing the last remaining tab this way collapses the slot
  // too (same rule as the tab close button, spec 场景 10).
  const handleTogglePanel = useCallback(
    (kind: DesktopPanelKind) => {
      if (panelDisabledRef.current.includes(kind)) return;
      if (tabsRef.current.some((t) => t.kind === kind)) {
        closeTabsWithConfirm(
          tabsRef.current.filter((t) => t.kind === kind).map((t) => t.id),
        );
        return;
      }
      tryOpenPanel(kind);
    },
    [tryOpenPanel, closeTabsWithConfirm],
  );

  useEffect(() => {
    togglePanelRef.current = handleTogglePanel;
  }, [handleTogglePanel]);

  // .html / .htm check for the desktop preview routing (spec
  // desktop-preview.md「本地 HTML 文件预览」— scope is exactly these two
  // extensions; .svg keeps its inline-image path in the file panel).
  const isHtmlPath = (p: string) => /\.(html|htm)$/i.test(p);

  // Desktop .html path click → preview tab (spec「本地 HTML 文件预览」).
  // Same file (normalized absolute path) activates its existing tab and
  // re-requests the URL (scenario 2); a different file adds a new preview
  // tab (multi-instance). The tab starts blank (loading shell) and is filled
  // by the desktopPreviewFileResult reply; an error reply closes the
  // placeholder and falls back to the file panel (scenario 4).
  const handlePreviewHtmlFile = useCallback(
    (path: string) => {
      const normalized = toAbsoluteFilePath(path, effectiveWorkdir) ?? path;
      const existing = tabsRef.current.find(
        (t) =>
          t.kind === "preview" &&
          t.previewFilePath !== undefined &&
          t.previewFilePath === normalized,
      );
      const requestId = `preview-file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let tabId: string;
      if (existing) {
        tabId = existing.id;
        setActiveTabId(tabId);
        setPanelExpanded(true);
      } else {
        const id = addTab({
          kind: "preview",
          previewFilePath: normalized,
          previewTitle: normalized.split(/[\\/]/).pop() || normalized,
        });
        if (id === null) return; // space guard refused
        tabId = id;
      }
      previewFileRequestsRef.current.set(requestId, {
        tabId,
        path: normalized,
      });
      pendingPreviewFallbackRef.current.set(tabId, { path: normalized });
      postToHost({
        command: "desktopPreviewFile",
        path: normalized,
        requestId,
      });
    },
    [addTab, effectiveWorkdir, postToHost],
  );

  // 预览面板的「查看源码」（spec desktop-preview.md「HTML 预览的源码视图」）：
  // 读的是**这个 pane 的 host** —— `postToHost` 补 paneId，宿主据此决定读本地
  // fs 还是经该会话的远程 host 读，分屏下不会读成兄弟 pane 的文件。
  const handleReadPreviewSource = useCallback(
    (path: string) => requestPreviewSource(postToHost, path),
    [postToHost],
  );

  // Desktop file panel (spec: 文件面板): a file path clicked in a message or
  // terminal opens here instead of the OS. Show the panel immediately with a
  // loading stub; the host reads the file (local fs or over ssh) and replies
  // with desktopFileContent to fill it in. The host is captured per-pane so a
  // split-view sibling's click never resolves against this pane's host.
  // plugin hosts (VSCE/JetBrains) keep the plain openFile RPC that opens the file
  // in the IDE — only the desktop host intercepts the click for the panel.
  // Desktop .html/.htm paths are previewed instead (desktop-preview.md「本地
  // HTML 文件预览」): the host re-hosts the file on a loopback server and the
  // reply fills a preview tab; errors fall back to the file panel below.
  const openFileInPanelRef = useRef<
    (path: string, startLine?: number, endLine?: number) => void
  >(() => {});

  // The file-panel body of handleOpenFile (no .html routing) — used directly
  // by the preview fallback so a refused preview can never loop back into
  // preview routing.
  // ---- 文件 tab（spec desktop-file-panel.md「文件以一级 Tab 排列」）----------
  // 一个文件一个一级 tab：kind "file" 加它自己的 file。另有一个**清单 tab**（同
  // 一个 kind、没有 file，至多一个）承载对话文件清单。打开文件是 open-or-activate
  // —— 同一条路径已经在 tab 栏上就激活并重读，不在就新增一个 tab；路径就是文件的
  // 身份，所以宿主回包按 path 归属，tab 上没有第二份 id。
  const openFileInPanel = useCallback(
    (path: string, startLine?: number, endLine?: number) => {
      const loadingView = (base?: FileViewState): FileViewState => ({
        ...(base ?? { path, host: effectiveHost }),
        path,
        // 重新读一次就把上一次失败的痕迹清掉（「不存在」也在内）：读的过程中既
        // 不该留着旧错误横幅，也不该留着已删除标记。
        error: undefined,
        missing: undefined,
        loading: true,
        startLine,
        endLine,
      });
      const existing = tabsRef.current.find((t) => fileOf(t)?.path === path);
      if (existing) {
        // 已有这个文件的 tab：激活它并软刷新（旧内容留着直到回包落地）。
        setActiveTabId(existing.id);
        setPanelExpanded(true);
        setTabs((prev) =>
          patchFileByPath(prev, path, (f) => ({
            ...f,
            deleted: undefined,
            startLine,
            endLine,
            fileView: loadingView(f.fileView),
          })),
        );
      } else if (
        addTab({
          kind: "file",
          file: { path, startLine, endLine, fileView: loadingView() },
        }) === null
      ) {
        return; // space / tab-cap guard refused — nothing opened
      }
      postToHost({
        command: "openFile",
        path,
        host: effectiveHost,
        startLine,
        endLine,
      });
    },
    [addTab, effectiveHost, postToHost],
  );
  useEffect(() => {
    openFileInPanelRef.current = openFileInPanel;
  }, [openFileInPanel]);

  // ---- 文件面板内编辑（spec desktop-file-panel.md「文件面板内编辑与保存」）------
  // 草稿落在文件 tab 自己的 `file.fileView.draft` 里，而不是面板组件的内部
  // state：切一级 tab 时面板只是 display:none（组件仍活着），但换会话会把整份
  // tabs 换掉——草稿跟着文件走才谈得上「切回来还在」，也才能被「离开前统一确认」
  // 看见。一份草稿只属于它自己的那个 tab。
  /** 保存请求 → 文件路径（回包按它归到那个文件的 tab 上）。 */
  const fileSaveRequestsRef = useRef<Map<string, string>>(new Map());
  const fileSaveSeqRef = useRef(0);

  /** 本 pane 激活的那个文件：编辑类回调都从这里取，没有第二份状态。 */
  const activeFileCtx = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    const file = fileOf(tab);
    return tab && file ? { tab, file } : null;
  }, []);

  /** Patch whichever file the active tab shows (the edit callbacks' target). */
  const patchActiveFile = useCallback(
    (patch: (f: OpenFileTab) => OpenFileTab) => {
      const ctx = activeFileCtx();
      if (!ctx) return;
      patchFileByPathRef.current(ctx.file.path, patch);
    },
    [activeFileCtx],
  );

  /** Patch one open file by path, wherever its tab sits in this pane's bar. */
  const patchFileByPathInState = useCallback(
    (path: string, patch: (f: OpenFileTab) => OpenFileTab) => {
      setTabs((prev) => patchFileByPath(prev, path, patch));
    },
    [],
  );
  const patchFileByPathRef = useRef(patchFileByPathInState);
  patchFileByPathRef.current = patchFileByPathInState;

  // 登记给窗口级导航（换会话 / 换工作目录 / 新建 / 删除）做守卫：那些动作的入口
  // 在 DesktopApp / DesktopShell，拿不到本 pane 的 tabs。
  useEffect(
    () =>
      registerDraftSource({
        hasDirty: hasDirtyDraft,
        discard: discardAllDrafts,
      }),
    [hasDirtyDraft, discardAllDrafts],
  );

  // 「放弃未保存的修改？」只由窗口根实例渲染（与 showToast 同一条口径：多分屏不
  // 叠层）。pane 实例发起时也走同一个 asker，答案回同一个 Promise。
  useEffect(() => {
    if (myPane !== undefined) return;
    setDiscardAsker(
      () =>
        new Promise<boolean>((resolve) => {
          draftDiscardResolversRef.current.push(resolve);
          setDraftDiscardOpen(true);
        }),
    );
    return () => setDiscardAsker(null);
  }, [myPane]);

  const settleDraftDiscard = useCallback((discard: boolean) => {
    setDraftDiscardOpen(false);
    const resolvers = draftDiscardResolversRef.current;
    draftDiscardResolversRef.current = [];
    for (const resolve of resolvers) resolve(discard);
  }, []);

  /** 退出编辑态：草稿丢弃，正文回到已读到的 `content`。 */
  const exitFileEdit = useCallback(
    (path: string) => {
      patchFileByPathInState(path, (f) =>
        f.fileView
          ? {
              ...f,
              fileView: {
                ...f.fileView,
                draft: undefined,
                saving: undefined,
                saveError: undefined,
                diskChanged: undefined,
              },
            }
          : f,
      );
    },
    [patchFileByPathInState],
  );

  const handleFileStartEdit = useCallback(() => {
    patchActiveFile((f) =>
      f.fileView
        ? {
            ...f,
            fileView: {
              ...f.fileView,
              draft: f.fileView.content ?? "",
              saveError: undefined,
              diskChanged: undefined,
            },
          }
        : f,
    );
  }, [patchActiveFile]);

  /** markdown 的显示档位：落在 tab 上，切 tab / 重读文件都跟着走。 */
  const handleFileMarkdownViewChange = useCallback(
    (view: "preview" | "source") => {
      patchActiveFile((f) => ({ ...f, markdownView: view }));
    },
    [patchActiveFile],
  );

  const handleFileDraftChange = useCallback(
    (value: string) => {
      patchActiveFile((f) =>
        f.fileView?.draft !== undefined
          ? { ...f, fileView: { ...f.fileView, draft: value } }
          : f,
      );
    },
    [patchActiveFile],
  );

  const handleFileCancelEdit = useCallback(() => {
    const ctx = activeFileCtx();
    if (!ctx) return;
    if (!isFileViewDirty(ctx.file.fileView)) {
      exitFileEdit(ctx.file.path);
      return;
    }
    void askDiscardUnsavedDraft().then((discard) => {
      if (discard) exitFileEdit(ctx.file.path);
    });
  }, [activeFileCtx, exitFileEdit]);

  const handleFileSave = useCallback(
    (content: string) => {
      const ctx = activeFileCtx();
      const fileView = ctx?.file.fileView;
      if (!fileView || fileView.draft === undefined || fileView.saving) return;
      const path = ctx.file.path;
      // 与读到的内容一致 = 没做修改：不写盘，直接退出编辑态（场景 4）。磁盘期间
      // 变过的话顺手重读一次，让正文回到磁盘内容。
      if (content === fileView.content) {
        if (fileView.diskChanged) openFileInPanelRef.current(fileView.path);
        exitFileEdit(path);
        return;
      }
      // 没有哈希就没有乐观并发校验的基准，不能写（可写性由宿主判定，这里只是兜底）。
      if (!fileView.contentHash) return;
      const requestId = `${Date.now()}-${++fileSaveSeqRef.current}`;
      fileSaveRequestsRef.current.set(requestId, path);
      patchFileByPathInState(path, (f) =>
        f.fileView
          ? {
              ...f,
              fileView: {
                ...f.fileView,
                // 以编辑器此刻的全文为准（onChange 与保存是两次事件）。
                draft: content,
                saving: true,
                saveError: undefined,
              },
            }
          : f,
      );
      postToHost({
        command: "desktopSaveFile",
        path: fileView.path,
        content,
        contentHash: fileView.contentHash,
        requestId,
      });
    },
    [activeFileCtx, exitFileEdit, patchFileByPathInState, postToHost],
  );

  /** 「重新加载」：丢弃草稿并按既有 openFile 链路重读磁盘（场景 7）。 */
  const handleFileReload = useCallback(() => {
    const ctx = activeFileCtx();
    if (!ctx?.file.fileView) return;
    exitFileEdit(ctx.file.path);
    openFileInPanelRef.current(ctx.file.fileView.path);
  }, [activeFileCtx, exitFileEdit]);

  /**
   * 自动刷新（spec「文件面板自动刷新」）落在带草稿的文件上时的替代动作：不重读
   * （重读会把还没保存的修改吞掉），只把「磁盘变了」告诉面板，由用户选覆盖还是
   * 重新加载（场景 8）。
   */
  const handleFileAutoRefresh = useCallback(
    (path: string) => {
      const hit = allOpenFiles(tabsRef.current).find((f) => f.path === path);
      if (!hit) return;
      if (hit.fileView?.draft === undefined) {
        openFileInPanelRef.current(path);
        return;
      }
      patchFileByPathInState(hit.path, (f) =>
        f.fileView
          ? { ...f, fileView: { ...f.fileView, diskChanged: true } }
          : f,
      );
    },
    [patchFileByPathInState],
  );

  const handleOpenFile = useCallback(
    (path: string, startLine?: number, endLine?: number) => {
      if (!path) return;
      // 相对路径在进面板之前就解析成绝对路径（基准=会话工作目录，与消息里点
      // 路径、.html 预览同一口径）。宿主的 `openFile` 是按**它自己的进程 cwd**
      // stat 文件的，不是按会话目录：对话信息栏「改动」卡给的是 git diff 的
      // **相对仓库根**路径，原样交过去只会 stat 到 `app.asar/…` 或另一个仓库，
      // 回包 `missing`，面板于是把刚点开的文件判成「已不存在」。
      const target = toAbsoluteFilePath(path, effectiveWorkdir) ?? path;
      if (!isDesktop) {
        vscode.postMessage({
          command: "openFile",
          path: target,
          startLine,
          endLine,
        });
        return;
      }
      if (isHtmlPath(target)) {
        handlePreviewHtmlFile(target);
        return;
      }
      // 打开另一个文件不会丢草稿：一个文件一个一级 tab，原 tab 连同它的草稿都
      // 还在条上（spec desktop-file-panel.md「文件以一级 Tab 排列」）。同一条路径
      // 再点时 openFileInPanel 走软刷新，回包按草稿优先处理。
      openFileInPanel(target, startLine, endLine);
    },
    [
      isDesktop,
      vscode,
      effectiveWorkdir,
      handlePreviewHtmlFile,
      openFileInPanel,
    ],
  );

  // prefill 应用 effect（位于本 useCallback 定义之前）经 ref 调用最新
  // handleOpenFile —— 打开编辑请求附带的配置文件到右侧文件面板。
  useEffect(() => {
    openFileRef.current = handleOpenFile;
  }, [handleOpenFile]);

  // Desktop file panel auto-refresh (spec: 文件面板自动刷新): when the agent
  // finishes writing the file currently shown (top-level `Write` / `Edit`, or a
  // `REPL` block whose script wrote it), re-read it (soft refresh
  // via the same openFile → desktopFileContent chain, so the host resolves the
  // path and the panel keeps its old content until the reply lands). Only the
  // FIRST observation of a block's completion triggers a refresh: each block's
  // last-seen stage is remembered, so a repeated end-state update (result
  // enrichment, images) or switching back to a session whose history already
  // contains the block never re-fires.
  // Local .html preview tabs reload through the same trigger (spec
  // desktop-preview.md「本地 HTML 文件预览」 scenario 5): the matching tab
  // re-requests its URL and remounts, so the pane shows the new bytes.
  const fileToolStagesRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    if (!isDesktop) return;
    // 条上每个已打开文件都要重新读一遍（多标签后一次写盘可能命中条上多个文件）。
    const filePaths = allOpenFiles(tabsRef.current).map((f) => f.path);
    const previewFilePaths = tabsRef.current
      .filter((t) => t.kind === "preview" && t.previewFilePath)
      .map((t) => t.previewFilePath)
      .filter((p): p is string => p !== undefined);
    const workdir = effectiveWorkdirRef.current;
    const stages = fileToolStagesRef.current;
    for (const ref of collectWriteBlocks(state.messages)) {
      const key = `${ref.messageId}:${ref.blockId}`;
      const prev = stages.get(key);
      if (prev === undefined) {
        // First observation (history loaded via setInitialState/SET_MESSAGES or
        // the block's earlier stages arrived): record, never fire for a block
        // that is already completed on arrival.
        stages.set(key, ref.settled);
        continue;
      }
      if (!prev && ref.settled) {
        // Re-read every open file tab the block touched — a REPL block may have
        // written several. A tab with an unsaved draft is not re-read — that
        // would swallow the user's edits (spec desktop-file-panel.md「文件面板内
        // 编辑与保存」场景 8); it only gets the 「磁盘变了」marker instead.
        for (const targetPath of ref.targetPaths) {
          for (const path of filePaths) {
            if (pathsMatch(targetPath, path, workdir)) {
              handleFileAutoRefresh(path);
            }
          }
          // Reload every preview tab previewing that .html file.
          for (const path of previewFilePaths) {
            if (pathsMatch(targetPath, path, workdir)) {
              handlePreviewHtmlFile(path);
            }
          }
        }
      }
      stages.set(key, ref.settled);
    }
  }, [state.messages, isDesktop, handleFileAutoRefresh, handlePreviewHtmlFile]);

  // 交付路径里「其它类型」那一档有没有入口：只有会话的文件真在这台机器上时才
  // 交给系统默认程序（spec core/send-user-file-tool.md 用户故事「非本机会话不给
  // 「其它」档点击」）。宿主把 host 的类型写进 hostOptions（local / wsl / ssh），
  // webview 不靠 id 前缀猜 —— SSH 连接表在宿主手里。老宿主没有 hostOptions 时
  // 只认本地这一档，其余（含 WSL）宁可不给入口。
  const canOpenWithSystemApp = useMemo(() => {
    if (!isDesktop) return false;
    const option = host?.hostOptions?.find(
      (entry) => entry.id === effectiveHost,
    );
    return option ? option.kind !== "ssh" : effectiveHost === "local";
  }, [isDesktop, host?.hostOptions, effectiveHost]);

  // Local sessions only: leave the panel and open the file in the OS default
  // app (remote hosts have no local file — the button is hidden).
  const handleOpenFileExternal = useCallback(
    (path: string) => {
      if (!isDesktop || !path) return;
      postToHost({ command: "desktopOpenFileExternal", path });
    },
    [isDesktop, postToHost],
  );

  // Authoritative clamp at drag time: keep the shared panel slot within
  // [PANEL_MIN_WIDTH, container - conversation minimum]. A drag also marks the slot as
  // manually resized — from then on it never auto-splits again (「手动拖宽后
  // 锁定宽度」, see PanelGroupState.panelWidthManual).
  const handlePanelWidthChange = useCallback((width: number) => {
    setPanelWidthManual(true);
    let clamped = Math.max(width, PANEL_MIN_WIDTH);
    const containerW = chatContainerRef.current?.getBoundingClientRect().width;
    if (containerW) {
      // 行宽装不下两列下限时上界就是下限本身（`max` 兜住负值），窗口缩小后拖拽
      // 不会把记忆宽度写成「行宽 − 360」这种会卡住面板的负空间值。
      clamped = Math.min(
        clamped,
        Math.max(PANEL_MIN_WIDTH, containerW - CHAT_MAIN_MIN_WIDTH),
      );
    }
    setPanelWidth(clamped);
  }, []);

  // Dragging the shared slot's left edge resizes the panel. One handle lives on
  // the slot itself (not inside each pane) so the divider stays draggable in
  // every slot state — open tabs and the empty state alike (spec
  // desktop-right-panel.md「右侧面板 · 空态面板与「＋」新增入口」场景 9). The slot's right edge is fixed for the drag, so width = right − pointer.
  const handleSlotResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      // Cursor lock is global (.is-panel-resizing) so it doesn't flicker as the
      // pointer outruns the 6px handle. The line itself is lit by CSS for the
      // same class (DesktopApp.css: .panel-slot-drag-handle::after), so no
      // inline background is needed here.
      document.body.classList.add("is-panel-resizing");
      const rect = panelSlotRef.current?.getBoundingClientRect();
      // 行宽装不下两列下限时槽位右缘被行级裁切到可视区外，`rect.right` 就不再
      // 是用户看到的右缘 —— 取两者的较小值，拖拽才和可见边界一致。
      const containerRect = chatContainerRef.current?.getBoundingClientRect();
      const right = Math.min(rect?.right ?? 0, containerRect?.right ?? 0);
      const onMove = (ev: MouseEvent) => {
        handlePanelWidthChange(right - ev.clientX);
      };
      const onUp = () => {
        document.body.classList.remove("is-panel-resizing");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [handlePanelWidthChange],
  );

  // Desktop only: clicking a localhost link opens a NEW preview tab ("新链接新
  // tab") instead of navigating the existing one — several addresses can be
  // previewed side by side. Message.tsx gates on waveHostType, so this never
  // fires in plugin hosts.
  const handleOpenPreview = useCallback(
    (url: string) => {
      addTab({ kind: "preview", previewUrl: url });
    },
    [addTab],
  );

  // ---- 开发服务器：命令出口与动作（spec desktop/desktop-dev-servers.md）--------
  // 命令统一 `desktop*` 前缀 ⇒ 契约审计判为桌面专属，插件端两套 switch 不需要登记
  // （那两端也拿不到这张卡，结构上不存在）。
  // 载荷整条传入（而不是「命令名 + 额外字段」两参）：命令字面量必须留在调用点，
  // 否则 `scripts/audit-webview-commands.mjs` 扫不到发送点，这七条全部被它判成
  // 宿主侧死注册（它只认 `command: "X"` 这个形状）。
  const sendDevServerMessage = useCallback(
    (message: Record<string, unknown> & { command: string }) => {
      const workdir = devServerWorkdirRef.current;
      if (workdir === undefined) return undefined;
      devServerRequestRef.current += 1;
      const requestId = `dev-server-${devServerRequestRef.current}`;
      postToHost({ ...message, workdir, requestId });
      return requestId;
    },
    [postToHost],
  );

  // 打开日志区：先要一份历史缓冲（场景 15/18）。同一时刻只显示一个服务的日志，
  // 点另一行即切换。
  const requestDevServerLogs = useCallback(
    (id: string) => {
      setDevServerLogsOpenId(id);
      sendDevServerMessage({ command: "desktopDevServerLogs", id });
    },
    [sendDevServerMessage],
  );

  const openDevServerPane = useCallback(() => {
    // 卡标题与下拉只**开面板**：不新建 tab、不启动任何进程（场景 10/14）。
    const existing = tabsRef.current.find((tab) => tab.kind === "preview");
    if (existing) {
      setActiveTabId(existing.id);
      setPanelExpanded(true);
      return;
    }
    addTab({ kind: "preview" });
  }, [addTab]);

  const handleOpenDevServerLogs = useCallback(
    (id: string) => {
      const entry = devServersRef.current.find((item) => item.id === id);
      requestDevServerLogs(id);
      // 运行中的行：开面板并加载 `localhost:<端口>`（场景 10）。未运行的行只开面板
      // —— 点一下绝不等于启动，启动只在下拉里由用户点。
      if (entry?.status === "running" && entry.port !== undefined) {
        handleOpenPreview(`http://localhost:${entry.port}`);
        return;
      }
      openDevServerPane();
    },
    [handleOpenPreview, openDevServerPane, requestDevServerLogs],
  );

  // 点「运行」= 启动 + 打开预览，是**一个**动作（场景 5）。地址要等它真的 running
  // 才定得下来（端口可能被避让过），所以这里只登记名字，由下面那条 effect 导航。
  const handleStartDevServer = useCallback(
    (name: string) => {
      devServerPendingPreviewRef.current = name;
      sendDevServerMessage({ command: "desktopDevServerStart", name });
    },
    [sendDevServerMessage],
  );

  /** 空页里运行中的配置行点「打开」：口径同卡片行，按**实际端口**开预览（场景 10）。 */
  const handleOpenDevServerPort = useCallback(
    (port: number) => {
      handleOpenPreview(`http://localhost:${port}`);
    },
    [handleOpenPreview],
  );

  const handleStopDevServer = useCallback(
    (id: string) => {
      sendDevServerMessage({ command: "desktopDevServerStop", id });
    },
    [sendDevServerMessage],
  );

  const handleStopAllDevServers = useCallback(() => {
    sendDevServerMessage({ command: "desktopDevServerStopAll" });
  }, [sendDevServerMessage]);

  const handleUseDevServerCandidate = useCallback(
    (candidate: DevServerCandidate) => {
      // 「用这个」= 追加到 configurations 末尾并立刻启动（场景 20）；等它真的 running
      // 了再打开预览（端口可能被避让过，猜测地址会指错），见下面那条 effect。
      devServerPendingPreviewRef.current = candidate.name;
      sendDevServerMessage({ command: "desktopDevServerAdd", candidate });
    },
    [sendDevServerMessage],
  );

  const handleToggleDevServerLogs = useCallback(() => {
    if (devServerLogsEntry !== undefined) {
      setDevServerLogsOpenId(null);
      return;
    }
    const pick =
      devServersForWorkdir.find((entry) => entry.status === "running") ??
      devServersForWorkdir[0];
    if (pick !== undefined) requestDevServerLogs(pick.id);
  }, [devServerLogsEntry, devServersForWorkdir, requestDevServerLogs]);

  // 场景 23：只把提示词**追加到输入框**，由用户自己确认发送 —— 不直接发、不在后台
  // 静默起一轮模型调用，也不替用户写文件。
  const handleAskAiForDevServers = useCallback(() => {
    const prompt = [
      "帮我找出这个项目里的开发服务器：读项目根的 package.json（以及各子包的",
      " package.json 和框架配置），把每条服务的 name、runtimeExecutable、",
      "runtimeArgs、cwd、port 写进 .wave/launch.json 的 configurations 数组；",
      "文件不存在就新建，已经有的条目不要改动。",
    ].join("");
    messageInputRef.current?.appendText(prompt);
    messageInputRef.current?.focus();
  }, []);

  // 每次换工作根（首次挂载 / 切会话 / EnterWorktree）都向宿主重取一次：卡片跟着
  // 当前会话走（场景 13）。上一个会话的服务照旧由宿主托管，切回来时它的状态原样
  // 回到快照里。
  const devServerDiscoverKeyRef = useRef<string | null>(null);
  // 这里只做两件事：镜像工作根（回调要用）与向宿主重取快照。**不清任何 UI 状态**
  // ——「切了会话」由渲染期派生表达：卡片按 `entry.workdir` 过滤、候选带自己的
  // 工作根、日志区按 id 在当前工作根的列表里查（查不到就不渲染）。
  useEffect(() => {
    devServerWorkdirRef.current = devServerWorkdir;
    devServerDiscoverKeyRef.current = null;
    if (devServerWorkdir === undefined) return;
    sendDevServerMessage({ command: "desktopDevServersSync" });
  }, [devServerWorkdir, sendDevServerMessage]);

  // 场景 19：静态发现只在「预览面板空页 + 配置为空」时自动跑 —— 纯本地读文件，
  // 不调模型、不进对话、不需要用户点。**结果不缓存**（规格「静态发现」第 5 条）：
  // 每次重新进入空页都重扫一次，因为用户可能在两次之间才把启动脚本写好。
  const activePanelTab = tabs.find((tab) => tab.id === activeTabId);
  const blankPreviewOpen =
    devServerWorkdir !== undefined &&
    activePanelTab?.kind === "preview" &&
    !activePanelTab.previewUrl;
  // 「这一趟空页扫过了」的闸，键 = 工作根 + 当前预览 tab：同一趟里
  // `setDevServersDiscovering(false)` 会让 effect 重跑，没有它就会变成
  // 发现→回复→再发现的自激循环；换一个**新的**空页就是新的一趟 ⇒ 再扫一次
  // （上面的第 5 条：用户完全可能在两次之间才把启动脚本写好）。
  const devServerDiscoverKey =
    blankPreviewOpen && activePanelTab
      ? `${devServerWorkdir}|${activePanelTab.id}`
      : null;
  useEffect(() => {
    if (devServerDiscoverKey === null) return;
    if (devServersForWorkdir.length > 0) return;
    if (devServerDiscoverKeyRef.current === devServerDiscoverKey) return;
    devServerDiscoverKeyRef.current = devServerDiscoverKey;
    if (devServerWorkdir === undefined) return;
    const requestId = sendDevServerMessage({
      command: "desktopDevServersDiscover",
    });
    // 回包只有 requestId：记下这条结果该落到哪个工作根（用户可能在飞回来的
    // 路上切了会话，凭「当前工作根」落会落错）。
    devServerDiscoverTargetRef.current =
      requestId === undefined || devServerWorkdir === undefined
        ? null
        : { requestId, workdir: devServerWorkdir };
  }, [
    devServerDiscoverKey,
    devServerWorkdir,
    devServersForWorkdir.length,
    sendDevServerMessage,
  ]);

  // 「用这个」之后要等的那个服务真的 running 了再打开预览：端口可能被避让过，
  // 按「配置端口」猜地址会指到别人的服务上（场景 12/20）。
  useEffect(() => {
    const pending = devServerPendingPreviewRef.current;
    if (pending === null) return;
    const entry = devServersForWorkdir.find((item) => item.name === pending);
    if (entry === undefined) return;
    if (entry.status === "running" && entry.port !== undefined) {
      devServerPendingPreviewRef.current = null;
      handleOpenPreview(`http://localhost:${entry.port}`);
      return;
    }
    if (entry.status === "failed" || entry.status === "exited") {
      devServerPendingPreviewRef.current = null;
    }
  }, [devServersForWorkdir, handleOpenPreview]);

  // Remote localhost link handler: open a NEW preview tab and forward. The same
  // URL — under any loopback/all-interfaces host spelling — with the tunnel
  // already established just re-activates the tab that owns it (the tunnel is
  // reused, not rebuilt, scenario 15/16). Every other click — a different path,
  // a different origin, another service entirely — opens a fresh preview tab;
  // tunnels are session-scoped and only die when the session is deleted
  // (scenario 18).
  const handleOpenRemotePreview = useCallback(
    (url: string) => {
      // Read the refs, not the state values: this callback is captured by the
      // memoized Message component at mount, so closing over state would freeze
      // the first render's values and break the same-link dedup below.
      const current = currentForwardRef.current;
      const sameUrl =
        current &&
        canonicalForwardUrl(current.originalUrl) === canonicalForwardUrl(url) &&
        previewForwardErrorRef.current === null;
      const owningTab = current
        ? tabsRef.current.find(
            (t) =>
              t.id === forwardTabIdRef.current.get(current.requestId) &&
              t.kind === "preview",
          )
        : undefined;
      if (sameUrl && owningTab) {
        setActiveTabId(owningTab.id);
        setPanelExpanded(true);
        return;
      }
      const tabId = addTab({ kind: "preview" });
      if (tabId === null) return; // space refused
      setPreviewForwardError(null);
      acquireForward(effectiveHostRef.current, url, tabId);
    },
    [addTab, acquireForward],
  );

  // Retry after a failed forward (scenario 16): re-request the same tunnel.
  // The host treats a failed entry as gone, so a fresh forward is established.
  const handleRemotePreviewRetry = useCallback(() => {
    const fwd = currentForwardRef.current;
    if (!fwd) return;
    setPreviewForwardError(null);
    acquireForward(
      fwd.host,
      fwd.originalUrl,
      forwardTabIdRef.current.get(fwd.requestId),
    );
  }, [acquireForward]);

  const openPreviewHandler =
    effectiveHost !== "local" ? handleOpenRemotePreview : handleOpenPreview;

  // Diff/terminal need a workdir; preview only needs a URL. Remote sessions
  // keep diff/terminal (git and the shell run over ssh) and gain preview via
  // port forwarding (scenario 15); only the workdir requirement remains.
  const panelDisabled: DesktopPanelKind[] = useMemo(
    () => (effectiveWorkdir ? [] : ["diff", "terminal"]),
    [effectiveWorkdir],
  );

  useEffect(() => {
    panelDisabledRef.current = panelDisabled;
  }, [panelDisabled]);

  // Report this pane's toggle state so the desktop app menu's 面板 checkboxes
  // reflect the focused pane (one checkbox per kind — any tab of that kind
  // counts as checked).
  useEffect(() => {
    if (!isDesktop) return;
    postToHost({
      command: "desktopPanelState",
      checked: Array.from(new Set(tabs.map((t) => t.kind))),
    });
  }, [tabs, isDesktop, postToHost]);

  // 桌面端：把自己手里这份消息列表的规模报给宿主（内存曲线用）。宿主对消息内容
  // 零状态（spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候
  // 现取」场景 8），没有数组可数，而这条曲线本来就是关于渲染进程的堆——所以
  // 「这条会话占了多少条 / 多少块」只有屏幕这一份能给。
  //
  // 节流：流式期间列表变化很密，但采样是每分钟一次，按固定窗口把期间的多次变化
  // 合并成一条上报（窗口结束时读最新值，不是窗口开始时的快照）。
  const messageStatsRef = useRef<{ messages: number; blocks: number }>({
    messages: 0,
    blocks: 0,
  });
  const messageStatsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  useEffect(() => {
    if (!isDesktop) return;
    messageStatsRef.current = {
      messages: state.messages.length,
      blocks: state.messages.reduce(
        (sum, message) => sum + (message.blocks?.length ?? 0),
        0,
      ),
    };
    if (messageStatsTimerRef.current) return;
    messageStatsTimerRef.current = setTimeout(() => {
      messageStatsTimerRef.current = null;
      postToHost({
        command: "desktopReportMessageStats",
        ...messageStatsRef.current,
      });
    }, MESSAGE_STATS_REPORT_INTERVAL_MS);
  }, [state.messages, isDesktop, postToHost]);
  // 卸载时清掉定时器：分屏关掉后宿主那份读数由它自己删（bindAgentToPane /
  // handleClosePane），这里只需保证没有定时器在组件消失后还去 postMessage。
  useEffect(
    () => () => {
      if (messageStatsTimerRef.current) {
        clearTimeout(messageStatsTimerRef.current);
        messageStatsTimerRef.current = null;
      }
    },
    [],
  );

  // Esc exits preview fullscreen (spec 场景 2). Registered only while
  // fullscreen is active; pane-level dialogs handle their own Esc first
  // (document capture + stopPropagation), so they close without exiting.
  useEffect(() => {
    if (!isDesktop || !previewFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDesktop, previewFullscreen]);

  // 退出全屏把焦点还给输入框。全屏期间对话列只是 display:none（保持挂载以留住
  // 草稿），浏览器会把隐藏的 contenteditable 上的焦点收走；不还焦点，用户退出
  // 全屏后必须先点一下输入框才能继续打字。改动前靠「对话列重挂载 + 自动聚焦」
  // 顺带解决，现在保持挂载就得显式还。
  const wasPreviewFullscreenRef = useRef(false);
  useEffect(() => {
    const was = wasPreviewFullscreenRef.current;
    wasPreviewFullscreenRef.current = previewFullscreen;
    if (was && !previewFullscreen) messageInputRef.current?.focus();
  }, [previewFullscreen]);

  const renderPanelSlot = (tab: PanelTab) => {
    const { id, kind } = tab;
    const isActive = activeTabId === id;
    const common = {
      width: effectivePanelWidth,
    };

    if (kind === "preview") {
      const url = tab.previewUrl ?? "";
      const isForwardOwner =
        currentForward !== null &&
        forwardTabIdRef.current.get(currentForward.requestId) === id;
      // PreviewPane 的本体不在这里渲染（见 previewGuestEntries 与
      // .preview-guest-layer）：它的 DOM 归属必须与会话/槽位无关，否则切会话时
      // React 摘掉槽位子树就会销毁 <webview>——「切走再切回，预览工具条/主题/位置
      // 全回默认」的根因（spec desktop-right-panel.md「preview guest 跨会话保活」）。
      // 槽位里只留两样：
      //  - 空态外壳（`preview-pane-empty`，全屏宽度覆盖的锚点）；
      //  - remote forward 失败时的重试占位（z-index 10，盖在 guest 之上）。
      if (url) return null;
      return (
        <div
          className="preview-pane-empty-wrap"
          style={{ width: common.width }}
          data-testid="preview-pane-empty"
        >
          {isForwardOwner && previewForwardError && (
            <div
              className="preview-pane-forward-error"
              data-testid="preview-forward-error"
            >
              <span>远程预览加载失败：{previewForwardError}</span>
              <button
                className="preview-pane-button"
                data-testid="preview-forward-retry"
                onClick={handleRemotePreviewRetry}
              >
                重试
              </button>
            </div>
          )}
        </div>
      );
    }
    if (kind === "diff") {
      return (
        <DiffPane
          vscode={vscode}
          paneId={paneId}
          visible={isActive}
          isStreaming={state.isStreaming}
          sessionId={state.currentSession?.id}
          // Same root as the file tree: a bash `cd` must not reset the panel or
          // re-point it at another repo; EnterWorktree is a real relocation and
          // does move it (spec desktop-diff-panel.md「会话变更差异面板」场景 14/15).
          workdir={workspaceRootForPane}
          onAddComment={handleAddComment}
          treeVisible={diffTreeVisible}
          onTreeVisibleChange={setDiffTreeVisible}
          selection={diffSelection}
          onSelectionChange={setDiffSelection}
          // 文件头上的「打开文件」：同一套打开链路（桌面端落到文件面板的一级
          // tab，插件端落到宿主编辑器），spec desktop-diff-panel.md「从差异面板
          // 打开文件」。
          onOpenFile={handleOpenFile}
          {...common}
        />
      );
    }
    if (kind === "file") {
      return (
        <FilePane
          file={fileOf(tab)}
          hasConversationFilePaths={conversationFiles.length > 0}
          onOpenExternal={handleOpenFileExternal}
          workdir={effectiveWorkdir}
          // The tree is rooted at the session's workspace root (`.wave/rules/
          // workdir.md`): a bash `cd` moves the relative-path basis, not the
          // tree the user reads; EnterWorktree does re-root it.
          treeRoot={workspaceRootForPane}
          treeVisible={fileTreeVisible}
          onTreeVisibleChange={setFileTreeVisible}
          treeWidth={fileTreeWidth}
          onTreeWidthChange={setFileTreeWidth}
          paneId={paneId}
          vscode={vscode}
          onOpenFileInPanel={(path) => handleOpenFile(path)}
          onCloseTab={() => handleCloseTab(tab.id)}
          onToast={pushToast}
          onAddComment={handleAddComment}
          onStartEdit={handleFileStartEdit}
          onMarkdownViewChange={handleFileMarkdownViewChange}
          onDraftChange={handleFileDraftChange}
          onSaveDraft={handleFileSave}
          onCancelEdit={handleFileCancelEdit}
          onReloadDraft={handleFileReload}
          {...common}
        />
      );
    }
    if (kind === "plan") {
      return <PlanPane content={planContent} {...common} />;
    }
    if (kind === "mod") {
      // 树已经过宿主校验（节点数/深度/文本量/href 白名单），这里只画。交互回到
      // 宿主再转给 mod：webview 不持有 mod 的任何状态。`modTree === undefined`
      // 表示这一帧还在路上（surface 刚发过请求），别把它画成「没有返回内容」。
      return (
        <div
          className="mod-panel mod-surface"
          style={{ width: common.width }}
          data-testid="mod-panel"
          // 键盘进了面板正文就报「焦点在这块」（spec「面板的显示与焦点」）：
          // `focusout` 会冒泡，焦点在面板内部挪（输入框 → 按钮）不算离开，所以
          // 判断是不是跑到了这块容器外面。
          onFocus={() => setModFocusedTabId(tab.id)}
          onBlur={(event) => {
            if (
              event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              return;
            setModFocusedTabId((current) =>
              current === tab.id ? null : current,
            );
          }}
        >
          {tab.modTree === undefined && !tab.modError ? (
            <div className="mod-panel-empty">正在渲染…</div>
          ) : (
            <ModPanelRenderer
              tree={tab.modTree ?? null}
              error={tab.modError}
              onEvent={(eventKind, key, value) =>
                postToHost({
                  command: "modPanelEvent",
                  payload: {
                    modId: tab.modId,
                    paneId: tab.modPaneId,
                    key,
                    kind: eventKind,
                    ...(value === undefined ? {} : { value }),
                  },
                })
              }
              onOpenLink={(href) =>
                postToHost({ command: "openExternal", url: href })
              }
            />
          )}
        </div>
      );
    }
    if (kind === "tasks") {
      // 数据与插件端对话框完全同源（`backgroundTasksChange` 推送的同一份
      // 列表），面板只换承载方式：列表 / 详情两态、运行中分组、停止与输出
      // 轮询都在组件内部，关 tab 不影响任务本身。
      return (
        <BackgroundTasksPane
          tasks={state.backgroundTasks}
          workflowRuns={state.workflowRuns}
          vscode={vscode}
          focus={tab.tasksFocus}
          onFocusConsumed={() => clearTabTasksFocus(id)}
          {...common}
        />
      );
    }
    return (
      <TerminalPane
        vscode={vscode}
        paneId={paneId}
        visible={isActive}
        sessionId={state.currentSession?.id}
        workdir={effectiveWorkdir}
        onOpenPreview={openPreviewHandler}
        {...common}
      />
    );
  };

  // ---- preview guest 常驻层（spec desktop-right-panel.md「preview guest 跨会话保活」）----
  // guest 的宿主是下面这份清单，而不是槽位里的 tab stack：槽位子树随会话切换整体
  // 重建（tabs / 宽度 / 激活 tab 都按新会话重播种），挂在里面的 `<webview>` 会被
  // 连同销毁——这正是「切走再切回，预览的工具条/主题/位置全回默认」的根因。清单
  // 的 key 与 React 位置在会话切换时都不变，翻转的只有「显示 ↔ 停靠」，于是
  // guest 一直活着，页面自身状态（原型工具条、主题、滚动位置）全部保留。
  type PreviewGuestEntry = {
    /** `${groupKey}#${tabId}`：跨会话稳定，切回时命中同一个 PreviewPane 实例。 */
    key: string;
    group: string;
    tabId: string;
    /** PreviewPane 的 React key：只随该组自己的「重置」代号变（换掉即重挂载重载）。 */
    epoch: number;
    url: string;
    width: number;
    originalUrl?: string;
    onRetry?: () => void;
    onAddComment?: (text: string) => void;
    onTitleChange: (title: string) => void;
    onNavigate: (url: string) => void;
    /** 这个预览 tab 是从哪个文件打开的（`.html/.htm`）——源码视图读它。 */
    filePath?: string;
    /** 读源码（宿主那侧的读盘通道，本地/远程同一套）。停靠的 guest 不接。 */
    onReadSource?: PreviewPaneProps["onReadSource"];
    /** 停靠：保活但不显示（非激活一级 tab / 面板折叠 / 已切走的会话）。 */
    parked: boolean;
    /** 面板级插槽（spec desktop-dev-servers.md）：只有活着的 guest 才接 —— 停靠的
     *  guest 用户点不到，接上去只会让隐藏的 DOM 里多一套按钮。 */
    toolbarExtra?: React.ReactNode;
    footer?: React.ReactNode;
    emptyContent?: React.ReactNode;
  };

  /** 停靠组的事件回落：它的 tab 状态不在本组 state 里（state 已是新会话的），
   *  写回 sessionUi 快照——切回来时由 swap effect 按快照重播种，于是 [url]
   *  effect 认定「已经在要去的地址」、不会再多导航一次。 */
  const patchCachedPreviewTab = useCallback(
    (group: string, tabId: string, patch: Partial<PanelTab>) => {
      const cached = sessionUi.get(group);
      if (!cached) return;
      sessionUi.patch(group, {
        checked: cached.checked.map((t) =>
          t.id === tabId ? { ...t, ...patch } : t,
        ),
      });
    },
    [],
  );
  const setPreviewTabUrl = useCallback(
    (group: string, tabId: string, url: string) => {
      if (group !== (groupKeyRef.current ?? "root")) {
        patchCachedPreviewTab(group, tabId, { previewUrl: url });
        return;
      }
      // Address-bar commits and in-guest navigation become the tab's URL, so the
      // page a session was last showing survives a session switch (kept in the
      // session's cached panel group).
      setTabs((prev) => {
        const cur = prev.find((t) => t.id === tabId);
        if (!cur || cur.previewUrl === url) return prev;
        return prev.map((t) =>
          t.id === tabId ? { ...t, previewUrl: url } : t,
        );
      });
    },
    [patchCachedPreviewTab],
  );
  const setPreviewTabTitle = useCallback(
    (group: string, tabId: string, title: string) => {
      if (group !== (groupKeyRef.current ?? "root")) {
        patchCachedPreviewTab(group, tabId, { previewTitle: title });
        return;
      }
      setTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, previewTitle: title } : t)),
      );
    },
    [patchCachedPreviewTab],
  );

  // ---- 预览面板里的三块服务 UI（spec desktop-dev-servers.md 故事 2/3）--------
  // 做成 props 插槽递进 PreviewPane：面板本身只管「显示一个 URL」，服务状态归这里与
  // 宿主，两者之间只走这三句 props。
  const devServerCandidatesSeen =
    devServerCandidates !== null &&
    devServerCandidates.workdir === devServerWorkdir;
  const devServerCandidatesForWorkdir = devServerCandidatesSeen
    ? (devServerCandidates?.list ?? EMPTY_DEV_SERVER_CANDIDATES)
    : EMPTY_DEV_SERVER_CANDIDATES;
  // 「识别中」是**派生**的，不进 state：空页 + 本工作根还没有任何服务 + 这个工作根
  // 还没收到过发现结果。写成 state 就得在那条 effect 里同步 setState，等于让一次
  // 渲染连锁出第二次渲染（oxlint 的 react/set-state-in-effect 正是拦这个）。
  const devServersDiscovering =
    blankPreviewOpen &&
    devServersForWorkdir.length === 0 &&
    !devServerCandidatesSeen;
  const devServersMenuNode = (
    <DevServersMenu
      servers={devServersForWorkdir}
      logsVisible={
        devServerLogsEntry !== undefined && devServerLogsOpenId !== null
      }
      onStart={handleStartDevServer}
      onStop={handleStopDevServer}
      onStopAll={handleStopAllDevServers}
      onToggleLogs={handleToggleDevServerLogs}
      onAskAi={handleAskAiForDevServers}
    />
  );
  const devServersStartPageNode = (
    <DevServersStartPage
      candidates={devServerCandidatesForWorkdir}
      servers={devServersForWorkdir}
      loading={devServersDiscovering}
      unavailableCount={
        devServerWorkdir === undefined
          ? 0
          : (devServerUnavailable[devServerWorkdir] ?? 0)
      }
      onUse={handleUseDevServerCandidate}
      onStart={handleStartDevServer}
      onOpen={handleOpenDevServerPort}
      onAskAi={handleAskAiForDevServers}
    />
  );
  const devServerLogsNode =
    devServerLogsEntry === undefined ? undefined : (
      <DevServerLogs
        server={devServerLogsEntry}
        lines={devServerLogs[devServerLogsEntry.id] ?? []}
        onClose={() => setDevServerLogsOpenId(null)}
      />
    );
  const previewGuestEntries = (() => {
    const entries: PreviewGuestEntry[] = [];
    const push = (
      group: string,
      tab: PanelTab,
      opts: {
        parked: boolean;
        width: number;
        originalUrl?: string;
        onRetry?: () => void;
        live: boolean;
      },
    ) => {
      // 源码视图只对「从 .html 文件打开的预览 tab」有意义：地址栏手输网址、
      // localhost 链接点进来的预览没有文件可读，那颗切换按钮也就不出现。
      const filePath = tab.previewFilePath;
      entries.push({
        key: `${group}#${tab.id}`,
        group,
        tabId: tab.id,
        // 代号一律取「这个条目所属组自己的」——显示态与停靠态必须同源，否则
        // 停留在某个显示态的组会因为别的组重试而被改名重挂。
        epoch: guestEpochRef.current.get(group) ?? 0,
        url: tab.previewUrl ?? "",
        width: opts.width,
        originalUrl: opts.originalUrl,
        onRetry: opts.onRetry,
        // 停靠的 guest 收不到用户操作（面板不可见），评论也没有归属会话可落：
        // 一律不接（场景 5）。
        onAddComment: opts.live ? handleAddComment : undefined,
        onTitleChange: (title) => setPreviewTabTitle(group, tab.id, title),
        onNavigate: (url) => setPreviewTabUrl(group, tab.id, url),
        filePath,
        // 停靠的 guest 点不到，也不该带着别的会话的读通道（同 onAddComment）。
        onReadSource:
          opts.live && filePath !== undefined
            ? handleReadPreviewSource
            : undefined,
        parked: opts.parked,
        // 三块服务 UI 只挂在活着的 guest 上；停靠态一律不接（同 onAddComment 的理由）。
        toolbarExtra:
          opts.live && !opts.parked ? devServersMenuNode : undefined,
        footer: opts.live && !opts.parked ? devServerLogsNode : undefined,
        emptyContent:
          opts.live && !opts.parked ? devServersStartPageNode : undefined,
      });
    };
    // 当前 state 所属会话的 preview tabs：活动的那个显示，其余停靠（切一级 tab
    // 不重载）。用 stateGuestGroup 而非 liveGuestGroup 的理由见其定义处。
    for (const tab of tabs) {
      if (tab.kind !== "preview") continue;
      push(stateGuestGroup, tab, {
        parked: !panelExpanded || activeTabId !== tab.id,
        width: effectivePanelWidth,
        originalUrl: currentForward?.originalUrl,
        onRetry: currentForward ? handleRemotePreviewRetry : undefined,
        live: true,
      });
    }
    // 停靠会话组的 preview tabs：一律停靠，宽度/URL 取该组自己的快照（不是当前
    // 会话的宽），这样面板宽度变化不会连带改停靠 guest 的缩放基准。
    //
    // 按 key 去重（而不是跳过「当前会话组」）：切回一个保活组的那个提交里，
    // groupKey 已经换了但 tabs 还是上一组的（swap effect 还没跑），此时该组的
    // guest 只能由这条停靠分支提供——少渲染一帧就会把 <webview> 摘掉，保活
    // 前功尽弃。下一个提交 tabs 换成该组自己的快照，key 相同 → React 原地复用。
    const seenGuestKeys = new Set(entries.map((e) => e.key));
    for (const group of retainedPreviewGroups) {
      const cached = sessionUi.get(group);
      for (const tab of cached?.checked ?? []) {
        if (tab.kind !== "preview") continue;
        const key = `${group}#${tab.id}`;
        if (seenGuestKeys.has(key)) continue;
        seenGuestKeys.add(key);
        push(group, tab, {
          parked: true,
          width: cached?.panelWidth ?? PANEL_DEFAULT_WIDTH,
          originalUrl: cached?.forward?.originalUrl,
          live: false,
        });
      }
    }
    for (const entry of entries) {
      if (!guestOrderRef.current.has(entry.key)) {
        guestOrderRef.current.set(entry.key, guestSeqRef.current++);
      }
    }
    // 稳定次序（见 guestOrderRef 注释）：绝不因保活组的增减而重排——同一父节点
    // 内重排 keyed 子节点会让 React 移动 <webview> DOM 节点，等于重新挂载。
    return entries.sort(
      (a, b) =>
        (guestOrderRef.current.get(a.key) ?? 0) -
        (guestOrderRef.current.get(b.key) ?? 0),
    );
  })();

  // ── IDE 插件端的 mod 面板（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）──
  // 数据源与桌面端同一个（`tabs` 里的 mod tab，由 `desktopMod*` 那套消息喂进来），
  // 只是摆法不同：宽面板 dock 在对话右侧、窄面板落到输入框上方；桌面端由右侧面板
  // 槽画，不走这里。
  const modPaneWide = useMediaQuery(MOD_PANE_DOCK_QUERY);
  const modPanes: ModIdePaneFrame[] = isDesktop
    ? []
    : tabs
        .filter((tab) => tab.kind === "mod" && tab.modId && tab.modPaneId)
        .map((tab) => ({
          id: tab.id,
          modId: tab.modId as string,
          paneId: tab.modPaneId as string,
          title: tab.modTitle || (tab.modPaneId as string),
          tree: tab.modTree,
          error: tab.modError,
        }));

  // 面板挂上之后才量得到它多宽（spec「`ui.render` 的 `e.props`」的
  // `bodyColumns`）：量到宽度变了就对每个开着的 pane 再拉一帧，`e.props` 里
  // 的列数跟着变，mod 的断行/分页才对得上用户眼下看到的那块地方。
  //
  // **只看 `columns`**：行数随内容涨落，跟着它重拉会「拉一帧 → 变高 → 再拉」
  // 转圈；宽度是 CSS 定的（`clamp(240px, 32%, 360px)` / `100%`），只有窗口或
  // dock/inline 切换才会变。
  const modPaneCellsRef = useRef<{ columns: number; rows: number } | null>(
    null,
  );
  /** 向宿主要一块 pane 的一帧树（`e.props` / `e.viewport` 里的版面事实随行带上）。 */
  const requestModPaneRender = useCallback(
    (modId: string, paneId: string) => {
      postToHost({
        command: "modPanelRender",
        payload: {
          modId,
          paneId,
          // 摆法只在 IDE 聊天面板要报（spec「在 IDE 插件里画」）：桌面端只有右侧
          // 面板槽一种放法。
          ...(isDesktop ? {} : modPaneLayout()),
        },
      });
    },
    [isDesktop, postToHost],
  );
  const handleModPaneMeasure = useCallback(
    (cells: { columns: number; rows: number }) => {
      const previous = modPaneCellsRef.current;
      modPaneCellsRef.current = cells;
      if (isDesktop) return;
      if (previous && previous.columns === cells.columns) return;
      const open = tabsRef.current.filter(
        (tab) => tab.kind === "mod" && tab.modId && tab.modPaneId,
      );
      for (const tab of open) {
        requestModPaneRender(tab.modId as string, tab.modPaneId as string);
      }
    },
    [isDesktop, requestModPaneRender],
  );

  // 键盘真的翻进 / 翻出某块 mod 面板时，给那（最多两块）补拉一帧：`e.props.isFocused`
  // 是**拉这一帧那一刻**算的（spec「`ui.render` 的 `e.props`」），不补拉的话 mod 要等
  // 下一次无关的重画才看到新值 —— Claude Code 那边 props 一变就重画，这里补的是同一
  // 个语义。只跟「真的变了」走（同一个快照按值比），所以点按钮、打字这类不翻焦点的
  // 动作不会多发一次往返；上面那条上报 effect 在同一次提交里先跑，引擎收到快照之后
  // 才处理这次拉取。
  const modFocusPullRef = useRef<string>("null");
  useEffect(() => {
    const key = JSON.stringify(focusedModPane);
    if (key === modFocusPullRef.current) return;
    const previous = JSON.parse(modFocusPullRef.current) as ModPaneRef | null;
    modFocusPullRef.current = key;
    for (const pane of [previous, focusedModPane]) {
      if (pane) requestModPaneRender(pane.modId, pane.paneId);
    }
  }, [focusedModPane, requestModPaneRender]);

  const modPaneHost = {
    onActivate: handleActivatePanel,
    onClose: handleCloseTab,
    onMeasure: handleModPaneMeasure,
    onFocusChange: setModFocusedTabId,
    onEvent: (
      pane: ModIdePaneFrame,
      kind: "press" | "input" | "select",
      key: string,
      value?: string,
    ) =>
      postToHost({
        command: "modPanelEvent",
        payload: {
          modId: pane.modId,
          paneId: pane.paneId,
          key,
          kind,
          ...(value === undefined ? {} : { value }),
        },
      }),
    onOpenLink: (href: string) =>
      postToHost({ command: "openExternal", url: href }),
  };

  // 输入框上方那条带（spec「状态带、状态行与提示」）：一个 mod 一条，树由本实例
  // 拉取。交互回宿主再转给 mod，webview 不持有 mod 状态。
  const modBandList = (
    <ModBandList
      bands={modBands}
      onEvent={(modId, kind, key, value) =>
        postToHost({
          command: "modPanelEvent",
          payload: {
            modId,
            // 带不是 pane：`paneId` 用站点自己的固定值，mod 侧在 `e.requestId`
            // 里读到它，靠它区分「这次渲染/交互来自哪条带」。
            paneId: MOD_BAND_INSTANCE_ID,
            key,
            kind,
            ...(value === undefined ? {} : { value }),
          },
        })
      }
      onOpenLink={(href) => postToHost({ command: "openExternal", url: href })}
    />
  );

  // IDE 聊天面板的「输入框上方那个栈」（spec「在 IDE 插件里画」）：窄面板、带、
  // 状态行、提示行、toast 收成一处 —— 桌面端把前三样放在输入卡上沿、toast 挂
  // 右下角，这一端只有一道缝可用。有审批或对话弹窗时整栈收起（它们会盖住输入区）。
  // 面板只在**窄**的时候落在这里：宽的时候它自己占对话右侧那一列，同一个组件
  // 挂两处会让树画两遍、非激活草稿丢一份。
  const modIdeStack =
    state.activeDialog === null ? (
      <div className="mod-ide-stack" data-testid="mod-ide-stack">
        {!modPaneWide && (
          <ModIdePanes
            panes={modPanes}
            activePaneId={activeTabId}
            placement="inline"
            {...modPaneHost}
          />
        )}
        {modBandList}
        <ModStatusLines lines={modStatuses} variant="stack" />
        <ModPromptHint hint={modPromptHint} variant="stack" />
        <ModToastStack
          toasts={modToasts}
          onDismiss={dismissModToast}
          maxChars={IDE_TOAST_TEXT_MAX}
        />
      </div>
    ) : null;

  const chatBodyContent = state.isRestoring ? (
    // Desktop restore in progress: the pane already switched to the target
    // session — show the sweep animation over the message + input area until
    // the host finishes connecting and replaying the transcript (spec 场景 7).
    <div
      className="chat-restoring-overlay"
      data-testid="chat-restoring-overlay"
    >
      <LoadingLogo stage={state.loadingStage} />
    </div>
  ) : (
    <>
      {showWelcomeReady ? (
        <WelcomeView
          isDesktop={isDesktop}
          isAuthenticated={state.isAuthenticated}
          credential={state.credential}
          onLogin={handleLogin}
        />
      ) : showWelcome ? (
        <LoadingLogo stage={state.loadingStage} />
      ) : (
        <MessageList
          // 按会话 id 重挂载：切换会话是全新上下文，初始加载强制滚到底，
          // 并重置上一会话遗留的 userScrolledUp（否则在旧会话向上翻过历史后
          // 点开长会话，force 滚动被否决、停在新列表中间——见 longchat-switch e2e）。
          key={state.currentSession?.id}
          ref={messageListRef}
          messages={state.messages}
          jumpToBottomHost={jumpToBottomAnchor}
          focusView={focusView}
          expandedFolds={expandedFolds}
          onToggleFold={toggleFold}
          onExpandFolds={expandFolds}
          queuedMessages={state.queuedMessages}
          isStreaming={state.isStreaming}
          // 摘要块一落地就不再显示临时块（见 compactionLanded）。
          isCompacting={state.isCompacting && !compactionLanded}
          compactionStream={compactionStream}
          vscode={vscode}
          // 远端也能回滚了（第二批解禁）：宿主侧就是桌面端那条链路
          // （`truncateHistory` + `revertTo` 还原电脑侧工作区文件），页面上先确认
          // 一次再发——文案由 `pendingRewindId` 那个 ConfirmDialog 按端切。
          onRewindToMessage={handleRewindToMessage}
          onForkFromMessage={handleForkFromMessage}
          forkDisabled={
            forkPending !== null &&
            forkPending.sessionId === state.currentSession?.id
          }
          onBackgroundCurrentTask={handleBackgroundCurrentTask}
          onOpenBackgroundTask={handleOpenBackgroundTask}
          hasBackgroundTask={hasBackgroundTask}
          // 上翻取更早：滚到顶时这里会拿到一条「要一页更早的」请求，锚点是当前
          // 已加载的第一条（spec ui/message-rendering-system.md「首屏一页，上翻按需
          // 取更早」）。
          hasEarlier={hasEarlier}
          earlierTruncated={earlierTruncated}
          isLoadingEarlier={isLoadingEarlier}
          onLoadEarlier={sendLoadEarlier}
          // 大纲的刻度覆盖整条会话（spec ui/transcript-outline.md 场景 9）：索引
          // 来自宿主，点还没加载的刻度时先取那一页，回来再落位（场景 17）。
          outlineEntries={outlineEntries}
          pendingJumpId={pendingJumpId}
          failedJumpId={failedJumpId}
          onJumpToMessage={sendMessagePage}
          // 窗口停在历史里时底部入口变成「回到最新一页」（场景 18）。
          hasLater={hasLater}
          onReturnToLatest={() => sendMessagePage()}
          workdir={state.workdir}
          onOpenPreview={openPreviewHandler}
          onOpenFile={handleOpenFile}
          // 消息里那份清单卡的动作（「应用修复」/「重新审查」）就发一条普通消息，
          // 与用户敲进输入框同一个入口（spec ui/findings-card.md）。
          onSendMessage={handleSendMessage}
          onOpenFileExternal={
            canOpenWithSystemApp ? handleOpenFileExternal : undefined
          }
          // 插件贴在工具块下面的一行（`$.ui.notice`，spec「工具行下面的一行」）。
          modNotices={modNotices}
          // 待确认卡是消息流的最后一行（spec ui/confirm-ui.md「确认卡长在消息流
          // 里」）。渲染权在列表那边，这里只把卡片节点与它的 id 递过去 —— id 换了
          // 列表才知道要跟到新卡。
          confirmationRow={
            state.pendingConfirmations.length > 0 ? (
              <ConfirmationDialog
                key={state.pendingConfirmations[0].confirmationId}
                data-confirmation-id={
                  state.pendingConfirmations[0].confirmationId
                }
                confirmation={state.pendingConfirmations[0]}
                onConfirm={handleConfirmation}
                onReject={handleRejection}
              />
            ) : undefined
          }
          pendingConfirmationId={state.pendingConfirmations[0]?.confirmationId}
        />
      )}

      {/* 「回到最新」入口的定位锚：零高度、紧贴输入区上沿，MessageList 把那一层
          portal 到这里（`jumpToBottomHost`）。不挂在 `.input-area-container` 里面
          —— 那个容器在确认卡模式下是 `overflow: hidden`，会把这一层裁掉。

          空态不渲染：零高度也是一个 flex item，会照样吃掉父级（`.ide-chat-main` /
          `.desktop-chat-main`）的 `gap`，把品牌标与输入卡之间撑成两倍间距、整组
          重心连带下移。欢迎页没有 MessageList，也就没有人往这里 portal。 */}
      {!showWelcome && (
        <div
          className="jump-to-bottom-anchor"
          ref={setJumpToBottomAnchor}
          aria-hidden="true"
        />
      )}

      {/* 扫光加载动画期间（初始状态尚未就绪且无消息）不展示输入区域，
          只让 LoadingLogo 单独占据主体；就绪后由欢迎页/消息列表带出输入框。 */}
      {showWelcomeReady || !showWelcome ? (
        <div className="input-area-container">
          {showFolderRecovery ? (
            /* 目录缺失：composer 整块不挂载（连 `/` 面板、附件、模型选择的入口
               一起消失），换恢复提示。占的是同一个流内槽位，消息列表高度与滚动
               位置都不动，提示也不会盖住消息。 */
            <SessionFolderRecovery
              workdir={state.currentSession?.workdir ?? state.workdir}
              onChooseFolder={() =>
                postToHost({
                  command: "desktopRelocateSession",
                  sessionId: state.currentSession?.id,
                })
              }
              onDelete={() =>
                postToHost({
                  command: "desktopDeleteSession",
                  sessionId: state.currentSession?.id,
                })
              }
            />
          ) : (
            <>
              <div>
                <TaskList
                  // 按会话 id 重挂载：切换会话时重置“观察过未完成任务”的跟踪，
                  // 使全部已完成的新会话立即隐藏，而不是沿用上一会话的 5 秒宽限
                  key={state.currentSession?.id}
                  tasks={state.tasks}
                  isCollapsed={state.isTaskListCollapsed}
                  onToggleCollapse={() =>
                    dispatch({ type: "TOGGLE_TASK_LIST_COLLAPSE" })
                  }
                />
                <QueuedMessageList
                  queuedMessages={state.queuedMessages}
                  isCollapsed={state.isQueueCollapsed}
                  onToggleCollapse={() =>
                    dispatch({ type: "TOGGLE_QUEUE_COLLAPSE" })
                  }
                  onEdit={handleEditQueuedMessage}
                  onSend={handleSendQueuedMessage}
                  onDelete={handleDeleteQueuedMessage}
                  editingQueuedId={state.editingQueuedId}
                  vscode={vscode}
                />
              </div>

              <div>
                {/* 输入框上沿那一块（spec「状态带、状态行与提示」）：桌面端是带 →
                状态行 → 提示行，后两样跟 Claude Code 一样叠在输入卡上沿（提示在
                状态下面、左对齐）；IDE 聊天面板把窄面板、带、状态行、提示行与
                toast 收进同一个栈（spec「在 IDE 插件里画」）。 */}
                {isDesktop ? (
                  <>
                    {modBandList}
                    <ModStatusLines lines={modStatuses} />
                    <ModPromptHint hint={modPromptHint} />
                  </>
                ) : (
                  modIdeStack
                )}
                <MessageInput
                  ref={messageInputRef}
                  onSendMessage={handleSendMessage}
                  isStreaming={state.isStreaming}
                  hasPendingConfirmation={state.pendingConfirmations.length > 0}
                  onAbortMessage={handleAbortMessage}
                  onSubmitQueuedEdit={handleSubmitQueuedEdit}
                  editingQueuedId={state.editingQueuedId}
                  onCancelQueuedEdit={handleCancelQueuedEdit}
                  shouldClearInput={state.shouldClearInput}
                  onInputCleared={handleInputCleared}
                  vscode={vscode}
                  selection={state.selection}
                  inputContent={state.inputContent}
                  rewindDraft={rewindDraft}
                  sessionId={state.currentSession?.id}
                  permissionMode={state.permissionMode}
                  models={configuredModels}
                  currentModel={currentModel}
                  onSelectModel={handleModelSelect}
                  initialAttachedImages={state.attachedImages}
                  paneId={paneId}
                  contextUsage={contextUsage?.percent}
                  showContextUsage={hasVisibleMessages}
                  // 环上写不写百分比：桌面端**恒定不写**，环只画环 —— CC 桌面端的环
                  // 本来就不带数字（数字在气泡、rail 卡头与 /context 浮层里）。曾按
                  // 「rail 在屏才不写」判过一版，结果 rail 一出现数字就消失、收起又
                  // 回来，看着像读数丢了（2026-12-12 现场反馈）。插件端与远控页没有
                  // rail，环是那一屏上唯一的读数，照旧写。
                  showContextUsagePercent={!isDesktop}
                  onOpenContextPanel={toggleContextPanel}
                  contextPanelOpen={state.activeDialog === "context"}
                  contextRingRef={contextRingRef}
                  disabled={inputDisabled}
                  placeholder={inputDisabledReason}
                  modSuggestion={modSuggestion}
                  onModSuggestionDismiss={() => setModSuggestion(null)}
                  onRequestModHint={requestModPromptHint}
                  workdirSelector={
                    host?.type === "desktop" &&
                    isNewSessionState(paneHasContent, state.messages) ? (
                      <>
                        <DesktopHostSelector
                          host={effectiveHost}
                          hosts={host.hosts}
                          hostOptions={host.hostOptions}
                          sshConnections={host.sshConnections}
                          hostLabel={effectiveHostLabel}
                          onSelectHost={host.onSelectHost}
                          onSaveSshConnection={host.onSaveSshConnection}
                          onDeleteSshConnection={host.onDeleteSshConnection}
                        />
                        <DesktopWorkdirSelector
                          host={effectiveHost}
                          workdir={pickerWorkdir}
                          recentWorkdirs={host.recentWorkdirs}
                          onSelectWorkdir={host.onSelectWorkdir}
                          onSelectRemotePath={(path) =>
                            host.onSelectRemotePath(path, effectiveHost)
                          }
                          onListRemoteDir={(path, requestId) =>
                            host.onListRemoteDir(path, effectiveHost, requestId)
                          }
                          onSelectRecentWorkdir={host.onSelectRecentWorkdir}
                          onRemoveRecentWorkdir={host.onRemoveRecentWorkdir}
                          guide={
                            // 只在**还没有目录**的新会话里引导选目录（用户 2026-10-13 口径：
                            // 已有目录时不再多一次确认——宿主自动带出的最近目录直接可用，
                            // 不打扰；自己选的目录更是明确意图）。选到目录后 guide 因
                            // effectiveWorkdir 非空自动消失。
                            !workdirGuideDismissed && !effectiveWorkdir
                              ? {
                                  text: "请先选择要开发的文件夹",
                                  onDismiss: () =>
                                    setWorkdirGuideDismissed(true),
                                }
                              : undefined
                          }
                        />
                        {gitBranches ? (
                          <DesktopWorktreeControls
                            branches={gitBranches.branches}
                            branch={worktreeBranch || gitBranches.current || ""}
                            /* git 不可用时勾选项按「未勾选」画，但**不**改写设备级
                               记忆里的偏好（装好 git 重启后照旧沿用，spec 场景 4）。 */
                            worktreeChecked={
                              gitBranches.gitUnavailable
                                ? false
                                : worktreeChecked
                            }
                            creating={worktreeCreating}
                            gitUnavailable={gitBranches.gitUnavailable}
                            gitPlatform={gitBranches.platform}
                            onBranchChange={setWorktreeBranch}
                            onWorktreeChange={(checked) => {
                              setWorktreeChecked(checked);
                              // 拨动即写设备级记忆：新建对话沿用，不随目录重置。
                              writeWorktreePreference(checked);
                            }}
                          />
                        ) : branchesLoading ? (
                          // 分支查询在等的是「主机连上」（首次连远程主机要建隧道、推
                          // 运行时与 CLI，几十秒），所以宿主报了阶段进度就照它说，别
                          // 把这段等待说成 git 的事（spec ui/stdio-transport.md 场景 9）。
                          // 位置、行数、高度都不变：文案换字而已；宿主收口时给 null，
                          // 这一行退回「分支加载中…」。
                          <div
                            className="desktop-branches-loading"
                            data-testid="desktop-branches-loading"
                          >
                            {state.loadingStage ?? "分支加载中…"}
                          </div>
                        ) : null}
                      </>
                    ) : undefined
                  }
                  rewindPopup={
                    <RewindPopup
                      isVisible={rewindPopupOpen}
                      isLoading={rewindCheckpointsLoading}
                      checkpoints={rewindCheckpoints}
                      onSelect={handleRewindCheckpointSelect}
                      onClose={handleRewindPopupClose}
                    />
                  }
                  btwPopup={
                    btwPanel ? (
                      <BtwPanel
                        turns={btwPanel.turns}
                        draft={btwPanel.draft}
                        onDraftChange={handleBtwDraftChange}
                        onSubmit={askBtw}
                        onClose={handleBtwClose}
                      />
                    ) : undefined
                  }
                />
                {/* 输入框下方的短暂提示（spec「状态带、状态行与提示」）：只推不拉、
                纯文本、不进对话上下文，每个插件一签。它是右下角固定浮层，不占
                输入区布局。IDE 聊天面板把这一样也收进输入框上方的栈（见
                `modIdeStack`）。 */}
                {isDesktop && (
                  <ModToastStack
                    toasts={modToasts}
                    onDismiss={dismissModToast}
                  />
                )}
              </div>
            </>
          )}
        </div>
      ) : null}
    </>
  );

  /**
   * 保活开关改动（设置页三行与保活提示条的两个按钮共用）：先乐观合并本实例，
   * 再交给 host 持久化并重判占用（关总开关要立刻放开休眠，spec
   * desktop-keep-awake.md 故事 1 场景 5）；host 回广播全量快照对齐。
   */
  const handleKeepAwakeSettingsChange = (
    patch: Partial<DesktopKeepAwakeSettings>,
  ) => {
    setKeepAwakeSettings((prev) => (prev ? { ...prev, ...patch } : prev));
    postToHost({ command: "setKeepAwakeSettings", ...patch });
  };

  // Batch 2 settings full-page (desktop): rendered in place of chatContainer
  // when settingsOpen. Settings and the whole-page entries (plugin market /
  // artifacts) are mutually exclusive — opening one closes the other.
  const settingsPage = isDesktop ? (
    <SettingsPage
      configurationData={state.configurationData ?? null}
      serverUrl={serverUrl}
      onSave={handleConfigurationSave}
      themeSource={themeSource}
      onThemeChange={(source) => {
        // 乐观更新本实例选中态；host 持久化后回广播 desktopThemeSource（幂等）。
        setThemeSource(source);
        postToHost({ command: "setThemeSource", source });
      }}
      updateChannel={updateChannel}
      onUpdateChannelChange={(channel) => {
        // 乐观更新本实例选中态；host 持久化后回广播 desktopUpdateChannel（幂等）。
        setUpdateChannel(channel);
        postToHost({ command: "setUpdateChannel", channel });
      }}
      keepAwakeSettings={keepAwakeSettings}
      onKeepAwakeChange={handleKeepAwakeSettingsChange}
      notificationLevels={notificationLevels}
      notificationSound={notificationSound}
      notificationDrawAttention={notificationDrawAttention}
      onNotificationLevelsChange={(patch) => {
        // 乐观合并本实例选中态；host 持久化后回全量广播 desktopNotificationSettings。
        // 分组只在收到过快照（prev 已定义）后才渲染，`prev &&` 只是把这个前提
        // 写给类型看。
        setNotificationLevels((prev) => prev && { ...prev, ...patch });
        postToHost({ command: "setNotificationSettings", levels: patch });
      }}
      onNotificationSoundChange={(sound) => {
        setNotificationSound(sound);
        postToHost({ command: "setNotificationSettings", sound });
      }}
      onNotificationDrawAttentionChange={(on) => {
        setNotificationDrawAttention(on);
        postToHost({
          command: "setNotificationSettings",
          drawAttention: on,
        });
      }}
      onClose={handleCloseSettings}
      userAgentsContent={userAgentsContent}
      projectAgentsContent={projectAgentsContent}
      localAgentsContent={localAgentsContent}
      onLoadAgentsContent={(scope) =>
        vscode.postMessage({
          command: "getAgentsContent",
          scope,
          // desktop host 按聚焦 pane 自行解析项目目录（见 desktopHost
          // handleGetAgentsContent），此处 workdir 仅作插件端备用一致性字段——
          // 用与归属守卫同一「当前项目」身份，避免往线上传 recents 头的旧路径。
          // 项目级与个人级都落在项目目录里，只有用户级不带 workdir。
          workdir: scope === "user" ? undefined : settingsWorkdir,
        })
      }
      onSaveAgentsContent={handleSaveAgentsContent}
      agentsReadState={agentsReadState}
      agentsConflict={agentsConflict}
      agentsSaving={agentsSaving}
      workdir={settingsWorkdir}
      // 聚焦 pane 的项目变了（settingsWorkdir 变化）：项目级 / 个人级缓存按归属键
      // 作废，由设置页按新项目重读（spec memory-management 场景 6）；用户级与项目
      // 无关，保持原值。读状态跟着一起作废——旧项目的 hash 不能用来校验新项目的写入。
      onResetProjectAgentsContent={() => {
        setProjectAgentsContent(null);
        setLocalAgentsContent(null);
        setAgentsReadState((prev) => ({
          ...prev,
          project: null,
          local: null,
        }));
        setAgentsConflict(null);
      }}
      configurationError={state.configurationError}
      initialNav={settingsNav}
      mcpFocus={mcpSettingsFocus}
      onMcpFocusConsumed={() => setMcpSettingsFocus(undefined)}
      vscode={vscode}
      projectSettings={state.projectSettings}
      projectSettingsWorkdir={state.projectSettingsWorkdir}
      onLoadProjectSettings={() =>
        postToHost({ command: "getProjectSettings" })
      }
      onToggleBuiltinPlugin={(pluginId, enabled) =>
        postToHost({
          command: "setBuiltinPluginEnabled",
          pluginId,
          enabled,
          scope: "project",
        })
      }
      onPrefillPrompt={handlePrefillPrompt}
      configuredModels={configuredModelNames}
      onLoadConfiguredModels={() =>
        postToHost({ command: "getConfiguredModels" })
      }
    />
  ) : null;

  // 插件市场整页（desktop，spec ecosystem/plugin.md「插件市场」场景 1/2）：侧边栏
  // 保留，只替换 pane rows。复用设置页的插件市场视图，两个入口渲染同一
  // 视图、能力不分叉（同 A-016）。
  const pluginMarket = isDesktop ? (
    <PluginMarketPage
      onBack={handleClosePluginMarket}
      collapsed={sidebarCollapsed}
      onExpandSidebar={() => setSidebarCollapsed(false)}
      macTrafficSpacer={macTrafficSpacer}
      vscode={vscode}
    />
  ) : null;

  // 创作集整页（desktop，spec desktop/desktop-artifacts.md）：侧边栏保留，只替换
  // pane 行（同插件市场）。账号级数据由宿主经 CLI 进程 RPC 取，分类写本机。
  const artifacts = isDesktop ? (
    <ArtifactsPage
      onBack={handleCloseArtifacts}
      collapsed={sidebarCollapsed}
      onExpandSidebar={() => setSidebarCollapsed(false)}
      macTrafficSpacer={macTrafficSpacer}
      vscode={vscode}
      serverUrl={serverUrl}
      onLogin={handleLogin}
      onNewFromTemplate={handleNewFromTemplate}
    />
  ) : null;

  // 定时任务整页（desktop，spec automation/scheduled-tasks.md）：任务表与调度器都
  // 在主进程，页面只收宿主推来的快照；表单的默认工作位置取「当前项目」。
  const scheduledTasks = isDesktop ? (
    <ScheduledTasksPage
      onBack={handleCloseScheduledTasks}
      collapsed={sidebarCollapsed}
      onExpandSidebar={() => setSidebarCollapsed(false)}
      macTrafficSpacer={macTrafficSpacer}
      vscode={vscode}
      defaultHost={effectiveHost}
      defaultWorkdir={settingsWorkdir ?? ""}
      models={configuredModelNames}
    />
  ) : null;
  // Dialogs render at the component root — not inside chatContainer — so they
  // stay visible in every layout, including the desktop split-view shell.
  const dialogs = (
    <>
      {/* 远控页的「会话」整页列表（spec remote/remote-web.md「手机端的会话列表与删除」）。
          覆盖在对话之上而不是替换它：对话仍在挂载状态，输入草稿、滚动位置、正在
          跑的那一轮都不因为「去看一眼列表」而丢。 */}
      {isRemotePage && sessionPageOpen && (
        <RemoteSessionListPage
          sessions={state.sessions}
          currentSession={state.currentSession}
          sessionStatus={state.sessionStatus}
          loading={state.sessionsLoading}
          vscode={vscode}
          // 点一行 = 切会话 + 自动回对话页（spec 场景 3）。切会话本身走
          // `handleSessionSelect`，与原先下拉点一行完全同一套本地动作。
          onSelect={(sessionId) => {
            handleSessionSelect(sessionId);
            setSessionPageOpen(false);
          }}
          onBack={() => setSessionPageOpen(false)}
          onRename={renameSessionFromHeader}
        />
      )}
      {/* Remote page `/resume`: the整页 list of disk sessions (spec
          remote/remote-web.md「手机端也能接着磁盘上的历史会话聊」). Same form as
          the 「会话」 page, different data source — transcripts on the machine,
          not live sessions. */}
      {isRemotePage && resumeDiskOpen && (
        <RemoteResumeListPage
          sessions={resumeDiskSessions}
          loading={resumeDiskLoading}
          busy={resumeDiskRestoring}
          error={resumeDiskError ?? undefined}
          onSelect={(session) => {
            if (resumeDiskLoading || resumeDiskRestoring) return;
            const requestId = String(Date.now());
            resumeDiskSessionRequestIdRef.current = requestId;
            setResumeDiskError(null);
            setResumeDiskRestoring(true);
            postToHost({
              command: "resumeDiskSession",
              requestId,
              sessionId: session.id,
              workdir: session.workdir,
            });
          }}
          onBack={() => {
            setResumeDiskOpen(false);
            setResumeDiskLoading(false);
            setResumeDiskRestoring(false);
            setResumeDiskError(null);
            resumeDiskRequestIdRef.current = "";
            resumeDiskSessionRequestIdRef.current = "";
          }}
        />
      )}
      {/* Desktop `/resume`: centered modal at the pane's root (the desktop chat
          header has no session buttons, and the pane root keeps it usable in
          split view). Its list spans every project on the current host. */}
      {isDesktop && resumePickerOpen && (
        <SessionListPopup
          variant="modal"
          title="恢复对话"
          sessions={resumeSessions}
          currentSession={state.currentSession}
          onSessionSelect={handleResumeSelect}
          loading={resumeLoading}
          showProject
          onClose={handleResumeClose}
        />
      )}
      {state.activeDialog === "status" && (
        <StatusDialog onClose={handleDialogClose} vscode={vscode} />
      )}
      {state.activeDialog === "context" && (
        <ContextDialog
          onClose={handleDialogClose}
          busy={state.isStreaming}
          vscode={vscode}
          anchorRect={contextAnchorRect}
          anchorRef={contextRingRef}
        />
      )}
      {/* 后台任务：桌面端走右侧面板（上面的 renderPanelSlot），对话框只留给
          没有面板机制的插件端与远控页（spec desktop-right-panel.md
          「后台任务面板」）。 */}
      {state.activeDialog === "tasks" && !isDesktop && (
        <BackgroundTaskManager
          tasks={state.backgroundTasks}
          workflowRuns={state.workflowRuns}
          vscode={vscode}
          onClose={handleDialogClose}
          focus={tasksDialogFocus}
          onFocusConsumed={handleTasksFocusConsumed}
        />
      )}
      {state.activeDialog === "remoteNewSession" && (
        <RemoteNewSessionDialog
          recentDirs={remoteRecentDirs}
          vscode={vscode}
          onClose={handleDialogClose}
        />
      )}
      {pendingRewindId && (
        <ConfirmDialog
          title="确定要回滚到此消息吗？"
          // 远端的文案必须点明「电脑侧工作区」：这条路与桌面端完全同源
          // （`truncateHistory` → `reversionManager.revertTo`），除了截断对话还会按
          // 每条消息的 `file_history` 快照把**被控那台机器**上的文件还原——手机上
          // 是一次误触代价最高的动作，不能只说「删除消息」。
          description={
            isRemotePage
              ? "这将删除之后的所有消息，并把电脑侧工作区的文件恢复到回滚点的内容（回滚点之后对文件的改动会被撤销）。"
              : "这将删除之后的所有消息并撤销相关的文件更改。"
          }
          destructive
          onConfirm={handleRewindConfirm}
          onCancel={() => setPendingRewindId(null)}
        />
      )}
      {pendingClearConfirm && (
        <ConfirmDialog
          title="确定要清空当前对话吗？"
          // 忙的时候把话说明白并挡住确认：`handleClearChat` 自带那道原地守卫
          // （streaming / 压缩中 / 有后台任务在跑），此时点「确定」会静默什么都不做
          // —— 在手机上那就成了「按了没反应」。
          description={
            inPlaceBusy
              ? "这台电脑上的会话正在生成或压缩（或有后台任务在跑），等它结束后再清空。"
              : "清空后电脑侧这条会话会换绑成一条新会话（并触发会话钩子），当前对话的消息不会再出现在这里。"
          }
          confirmDisabled={inPlaceBusy}
          destructive
          onConfirm={handleClearConfirm}
          onCancel={() => setPendingClearConfirm(false)}
        />
      )}
      {pendingModelSwitch && (
        <ConfirmDialog
          title={`切换到 ${pendingModelSwitch}？`}
          description="切换会写入这台电脑的用户级配置（~/.wave/settings.json），本机所有会话以及此后新开的会话都会使用这个模型。"
          onConfirm={handleModelSwitchConfirm}
          onCancel={() => {
            setPendingModelSwitch(null);
            messageInputRef.current?.focus();
          }}
        />
      )}
      {pluginChangePending && (
        <ConfirmDialog
          title="插件已变更，重新加载后生效"
          description="重新加载会把磁盘上最新的插件状态应用到当前对话，新插件的命令、技能与子代理随后即可使用；正在生成的回复不会被打断。"
          confirmText="立即重新加载"
          cancelText="稍后"
          onConfirm={handlePluginReloadConfirm}
          onCancel={() => setPluginChangePending(false)}
        />
      )}
      {/* 文件面板的未保存草稿（spec desktop-file-panel.md「文件面板内编辑与保存」
          场景 5/6）：「继续编辑」= 什么都不变，草稿原样留着；「放弃」才让发起方
          继续执行那个离开动作。 */}
      {draftDiscardOpen && (
        <ConfirmDialog
          title="放弃未保存的修改？"
          description="这个文件在面板里有还没保存的修改，继续操作会丢弃它们。"
          confirmText="放弃"
          cancelText="继续编辑"
          destructive
          onConfirm={() => settleDraftDiscard(true)}
          onCancel={() => settleDraftDiscard(false)}
        />
      )}
      <ToastStack
        toasts={toasts}
        onDismiss={handleToastDismiss}
        onAction={handleToastAction}
        // 水平锚点：设置页打开 = 内容列中心（避开 240px 左导航）；普通桌面 =
        // 工作区中心（避开会话侧栏）。使 toast 始终落在用户操作的「右侧界面」。
        anchorSelector={
          isDesktop
            ? settingsOpen
              ? ".settings-page .settings-content"
              : ".desktop-pane-rows"
            : null
        }
      />
    </>
  );

  // ---- 对话信息栏的各张卡（spec desktop-session-rail.md 故事 2）-----------------
  // 顺序就是列里的顺序：先说「我在哪」（环境），再说「这一轮在干什么」
  // （进度 / 后台任务 / 产出），最后是上下文与连接。每张卡自己判空 ——
  // 没数据的那张返回 null，Children.toArray 会把它丢掉，整列跟着「一张都不剩」
  // 一起消失，不会留下空列或分隔线。
  // 「这一列现在有没有内容」按**数据**判，不按节点判：七张卡都是无条件挂上去的
  // 元素（各自内部返回 null），Children.toArray 永远非空，用它判会让一张卡都没
  // 内容时也画出一条空列。判据与各卡自己那条判空逐条对应。
  const sessionRailChildren = [
    <EnvironmentCard
      key="environment"
      id="environment"
      // 「文件夹」行给会话**起点目录**、工作树只在分支行尾当一枚标注（spec 环境卡
      // 各行）：起点没下发时退回工作根，绝不兜到 `recentWorkdirs[0]`（#3225 现象 1）。
      workdir={paneSessionRoot ?? ""}
      hostKind={effectiveHostKind}
      hostLabel={effectiveHostLabel}
      worktree={paneWorktreePath}
      branch={sessionBranch}
    />,
    <ProgressCard
      id="progress"
      key="progress"
      todos={sessionRailProgress(state.tasks)}
    />,
    <BackgroundTasksCard
      id="backgroundTasks"
      key="backgroundTasks"
      tasks={state.backgroundTasks}
      onOpenTask={(taskId) => openTasksSurface(taskId)}
      // 卡底那行「N 个已完成」：打开面板的任务列表（列表态）—— 逐条详情还是
      // 点那条任务才进（场景 79 / 85）。
      onOpenFinished={() => openTasksSurface()}
      onStop={handleStopBackgroundTask}
      stoppingId={stoppingTaskId}
    />,
    <ServersCard
      id="servers"
      key="servers"
      // 已按当前会话工作根过滤（场景 13）：切会话时卡片跟着换，别的会话的
      // 服务不会混进来；它们照旧在跑，切回时状态原样出现。
      servers={devServersForWorkdir}
      unavailableCount={
        devServerWorkdir === undefined
          ? 0
          : (devServerUnavailable[devServerWorkdir] ?? 0)
      }
      // 行尾只有停止；点行才开日志（场景 1/10/14）；卡头不挂入口（场景 81）。
      onOpenLogs={handleOpenDevServerLogs}
      onStop={handleStopDevServer}
    />,
    <OutputsCard
      id="outputs"
      key="outputs"
      items={conversationFiles
        .filter((file) => file.written)
        .map((file) => ({
          path: file.path,
          label: file.name,
          lines: file.lines,
        }))}
      onOpen={handleOpenFile}
    />,
    <ContextCard
      id="context"
      key="context"
      // 三样全读宿主推来的**同一个对象**：百分比与 tokens 行出自同一次推送，
      // 分母都是上下文窗口（宿主用 `ringPercentOf` 算 percent，卡里是
      // `tokens / window`）—— 不拿第二条 RPC 的数字来凑，也就没有「两半各
      // 自刷新、一个 57% 一个 47%」这种漂移。
      usedPercent={contextUsage?.percent}
      usedTokens={contextUsage?.tokens}
      windowTokens={contextUsage?.window}
      // 构成明细只认「这份报告是哪条会话的」（场景 85–86）：当前会话有刚取到的镜像
      // 就用它，否则读这条会话自己那一格（切回看过的会话先看上次那份）；两者都没有
      // 才退回单色条 —— 宁可少画，也不把上一场会话的构成贴到这一场。
      breakdown={railContextCardBreakdown?.breakdown}
      // 用量未知（压缩刚收尾）时那行灰字按这个分档：这一轮还在跑 →「下一次响应后
      // 显示新的用量。」，空闲 →「发送一条消息后显示用量。」（场景 46）。
      turnRunning={!railContextIdle}
      onCompact={handleCompactSession}
    />,
    <ConnectorsCard
      id="connectors"
      key="connectors"
      servers={sessionRailConnectors}
      // 点卡里那一行 → 设置页的「MCP 服务」一节（spec 场景 26）：授权 / 重连 /
      // 连接断开都在那儿，卡里只当入口，不自己做动作。带上被点的这一行 ——
      // 设置页据此直接选中它的来源 Tab 并描一下那一行（ecosystem/mcp.md 场景 36），
      // 不然一路落在「用户级 MCP」，服务器在别的 Tab 里就等于点了没反应。
      onOpenMcpSettings={(server) =>
        handleOpenSettings("mcp", { name: server.name, scope: server.scope })
      }
    />,
  ];
  // 保活提示条单独一份 JSX：pane 实例把它内联渲染在会话区顶部，root 实例在
  // 设置页 / 插件市场 / 创作集占满窗口（pane 已卸载）时用浮层代持同一份。
  //
  // matchSession 只在 pane 内为 true：那一块确实代表某条会话，提示得跟着它走。
  // root 代持时（设置页 / 插件市场 / 创作集占满窗口）两个会话相关的条件都不判：
  // 窗口是全窗口的，root 的 currentSession 在分屏下并不可靠（会话属于各 pane），
  // 而它的 showWelcome 恒成立（root 自己没有消息）—— 照判只会把这条邀功静默吃掉。
  const keepAwakeBanner = (matchSession: boolean) => (
    <>
      {/* 长时间保活结束后的反悔入口（spec desktop-keep-awake.md 故事 4）：只在
          host 推来的那次里出现，挂回触发它的会话；两个按钮分别把「总开关」与
          「电池项」关掉，X 只是收起提示、不改设置（场景 5-7）。 */}
      {keepAwakeNotice !== null &&
        // 新对话页不显示：那一页的顶栏是 absolute 浮层
        // （.chat-container--welcome > .chat-header，z-index 5），会盖住提示条、
        // 让它变成点不到的装饰；而且刚跑完长任务的会话不可能还停在空白页。
        (!matchSession || !showWelcomeReady) &&
        // 远控页（手机）不显示：它的两个按钮要改的是**那台电脑**的本地偏好，
        // 而 shim 没有这条中继（它不渲染设置页，也从不发 set*Settings），点了
        // 只会落到「这个操作在 Web 端还没有接通」。
        !isRemotePage &&
        (!matchSession ||
          keepAwakeNotice.sessionId === undefined ||
          keepAwakeNotice.sessionId === state.currentSession?.id) && (
          <div
            className="keep-awake-banner"
            role="status"
            aria-live="polite"
            data-testid="keep-awake-banner"
          >
            <span className="keep-awake-banner-text">
              {/* 整句写成模板字符串：JSX 折行会在中文字之间留下空格。 */}
              {`刚为你保持了 ${keepAwakeNotice.minutes} 分钟，长任务才能跑完；现在可以正常休眠了。`}
            </span>
            <div className="keep-awake-banner-actions">
              <button
                type="button"
                className="keep-awake-banner-action"
                onClick={() => {
                  handleKeepAwakeSettingsChange({ enabled: false });
                  setKeepAwakeNotice(null);
                }}
              >
                不要再保持
              </button>
              <button
                type="button"
                className="keep-awake-banner-action"
                onClick={() => {
                  handleKeepAwakeSettingsChange({ onBattery: false });
                  setKeepAwakeNotice(null);
                }}
              >
                仅插电时保持
              </button>
              <button
                type="button"
                className="keep-awake-banner-close"
                aria-label="关闭"
                onClick={() => setKeepAwakeNotice(null)}
              >
                <CloseIcon className="keep-awake-banner-close-icon" />
              </button>
            </div>
          </div>
        )}
    </>
  );

  const chatContainer = (
    <div
      className={`chat-container${
        showWelcomeReady
          ? isDesktop
            ? " chat-container--welcome"
            : " chat-container--welcome-ide"
          : ""
      }${dragActive ? " drag-active" : ""}`}
      data-testid="chat-container"
      ref={isDesktop ? attachChatContainer : undefined}
      onDragEnter={isDesktop ? handleDragEnter : undefined}
      onDragOver={isDesktop ? handleDragOver : undefined}
      onDragLeave={isDesktop ? handleDragLeave : undefined}
      onDrop={isDesktop ? handleDrop : undefined}
    >
      {dragActive && (
        <div className="chat-drag-overlay" data-testid="chat-drag-overlay">
          <i className="codicon codicon-cloud-upload"></i>
          <span className="chat-drag-overlay-title">释放以上传文件</span>
          <span className="chat-drag-overlay-sub">
            支持多文件，上传到当前对话
          </span>
        </div>
      )}
      {queueEditWarning && (
        <div
          className="queue-edit-warning-banner"
          role="alert"
          data-testid="queue-edit-warning"
        >
          <span className="queue-edit-warning-text">{queueEditWarning}</span>
          <button
            className="queue-edit-warning-close"
            onClick={() => setQueueEditWarning(null)}
            aria-label="关闭"
          >
            <CloseIcon className="queue-edit-warning-close-icon" />
          </button>
        </div>
      )}
      {keepAwakeBanner(true)}
      <ChatHeader
        leading={collapsedLeading(expandBtn)}
        macTrafficSpacer={macTrafficSpacer}
        windowDrag={windowDragHeader}
        onNewSession={isRemotePage ? handleRemoteNewSession : handleClearChat}
        // 禁用态只属于插件端那个原地清空语义（见 inPlaceGuard）；远控页重绑为
        // 「在远端机器上另起一条会话」，忙时不置灰。
        newSessionDisabled={inPlaceGuard}
        onAbortMessage={handleAbortMessage}
        messages={state.messages}
        sessions={state.sessions}
        currentSession={state.currentSession}
        onSessionSelect={handleSessionSelect}
        sessionsLoading={state.sessionsLoading}
        // 会话列表的「待确认 / 运行中」标记：只有远控 Web 页有这两组数据（它没有
        // 侧栏，会话列表就是它唯一能标记状态的地方）；其余四端传 undefined，列表
        // 照旧只渲染标题与时间（spec remote/remote-web.md「待确认只在它自己的对话里
        // 弹，对话状态在会话列表标出来」）。
        sessionStatus={isRemotePage ? state.sessionStatus : undefined}
        // `/resume` (plugin hosts) opens this very popup — one list, one scope, no
        // second implementation to drift.
        sessionListOpen={!isDesktop && resumePickerOpen}
        onSessionListClose={handleResumeClose}
        onOpenSettings={handleOpenSettings}
        onOpenEnterpriseConsole={handleOpenEnterpriseConsole}
        onOpenHelpDocs={handleOpenHelpDocs}
        onLogin={handleLogin}
        onLogout={handleLogout}
        isAuthenticated={state.isAuthenticated}
        credential={state.credential}
        // Desktop: 会话新建/历史按钮回归 DesktopSidebar（revert #2021 移除
        // 聊天顶栏「历史对话」跨目录弹窗入口后，顶栏不再渲染会话按钮）。
        // Remote Web page: 「历史对话」同口径隐藏、改单个「会话」入口；
        // 「新建对话」例外放行（ChatHeader 按 sessionSwitchButton 渲染），
        // 重绑到远端建新会话（initialize，非 clearChat）。
        hideSessionButtons={isDesktop || isRemotePage}
        sessionSwitchButton={isRemotePage}
        // 远控页专属：顶栏「会话」打开整页列表（不再是借来的下拉）。其余四端不传，
        // 那一端仍是原来的弹窗/侧栏（spec remote/remote-web.md「手机端的会话列表与
        // 删除」场景 1）。
        onOpenSessionPage={
          isRemotePage
            ? () => {
                setSessionPageOpen(true);
                // 打开列表顺带对齐一拍（spec remote/remote-web.md「手机端的会话
                // 列表与删除」场景 15）：列表数据只在快照里下发，所以「新建完又
                // 发了第一条消息」的那一行，否则一直停在新建时的「新对话」。
                postToHost({ command: "refreshSessionList" });
              }
            : undefined
        }
        // 远控页专属：「更多」菜单里的「切换电脑」，路由是页面 shim
        // （REMOTE_PAGE_GATED）。
        onSwitchMachine={
          isRemotePage
            ? () => vscode.postMessage({ command: "openMachinePicker" })
            : undefined
        }
        // 远控页专属：Web Push 通知开关，路由是页面 shim（REMOTE_PAGE_GATED）。
        // 状态还没回来时给 undefined —— 菜单不渲染入口，而不是先画一个会自打脸的
        // 「开启通知」。
        pushNotifications={pushNotifications}
        hideMoreButton={isDesktop}
        panelToggle={
          isDesktop
            ? {
                expanded: panelExpanded,
                onToggle: handleTogglePanelExpanded,
              }
            : undefined
        }
        // 对话信息栏的开/关：紧跟面板那颗（右起第二颗），位置与屏幕上的顺序一致
        // （面板在列左边）。只在桌面端 —— 插件端与远控页没有这一列；新对话页
        // （还没有可见消息）这颗也不挂：列此刻不可能出现，留着就是一颗点下去没
        // 任何变化的按钮（spec 场景 55）。
        railToggle={
          isDesktop && !showWelcome
            ? {
                expanded: sessionRailEnabled,
                onToggle: handleToggleSessionRail,
                // 偏好开着却看不到时，唯一的解释入口：列在窄窗里自动让位、
                // 或全屏里整块收起时，点这颗当下都不会有任何变化。两档按「这一刻
                // 到底被谁挡住」分，且互斥：行宽不够时一律指向行宽 —— 退出全屏并
                // 不改善几何，说了「退出后显示」也兑现不了；行宽够、只是被全屏收起
                // 时才是全屏那一档，那时「窗口放不下」是假话（spec
                // desktop-session-rail.md 场景 6/7）。
                // 两档都不改按钮语义：它记的仍是偏好，点它照旧把偏好关掉。
                blockedHint:
                  sessionRailEnabled && !sessionRailFits
                    ? "窗口放不下，拉宽后显示"
                    : sessionRailEnabled && previewFullscreen
                      ? "全屏中，退出全屏后显示"
                      : undefined,
              }
            : undefined
        }
        headerActions={headerActions}
        // 头部标题就地改名只给插件端（spec session-management.md「会话重命名
        // 入口：CLI 与插件端」场景 8/9/10）。桌面端不传 —— 桌面端的改名入口是
        // 侧边栏会话行菜单的「重命名」弹窗（spec session-management.md 平台边界、
        // desktop-sessions.md「会话重命名」场景 1/2）。设计师 2026-10-30 预览评论：
        // 「这里的重命名功能可以拿掉」。不传 ⇒ `canRename` 为假 ⇒ 标题退回纯展示
        // （无 role/tabIndex/hover 高亮，也不再是 tab 停靠点），标题文字不变。
        onRenameSession={isDesktop ? undefined : renameSessionFromHeader}
      />
      {isDesktop ? (
        <div
          className={`desktop-chat-body${
            previewFullscreen ? " preview-fullscreen" : ""
          }${previewFullscreen && turnRunning ? " preview-working" : ""}`}
        >
          {/* 全屏时对话列**保持挂载**，靠 CSS 缩成底部居中的浮动对话框（见
              DesktopApp.css 的 preview-fullscreen 规则）：整块不渲染会连坐卸载
              <MessageInput>，退出全屏重挂载只能按 state.inputContent（上次宿主快照）
              回填，最后一段输入随之丢失，滚动位置也归零（spec desktop-preview.md
              场景 7）；而自 2026-09-16 需求八起，全屏里这个浮动对话框就是标注与
              发消息的落点（场景 6/8/9），更不能是另一个输入框实例。消息列表与
              任务/队列区在全屏里由 CSS 隐藏。 */}
          <div className="desktop-chat-main">{chatBodyContent}</div>
          {/* 本轮运行中（生成 / 斜杠命令）：输入卡让位给「正在工作」药丸，落在
              浮动对话框同一位置——全屏里也能看出「标注已经发出去、agent 正在执行」
              （spec desktop-preview.md 场景 9）。 */}
          {previewFullscreen && turnRunning && (
            <div
              className="preview-floating-working"
              role="status"
              aria-live="polite"
              data-testid="preview-floating-working"
            >
              <span
                className="preview-floating-working-dots"
                aria-hidden="true"
              >
                <i />
                <i />
                <i />
                <i />
              </span>
              <span className="preview-floating-working-text">正在工作</span>
            </div>
          )}
          {/* preview guest 常驻层：guest 的 DOM 归属与会话/槽位无关，这是「切会
              话不销毁预览」的机制基础。可见态用 CSS 盖在面板 body 的位置上，停
              靠态保留自身尺寸但不显示；槽位里对应的位置只留占位（renderPanelSlot）。 */}
          {previewGuestEntries.length > 0 && (
            <div
              className="preview-guest-layer"
              data-testid="preview-guest-layer"
            >
              {previewGuestEntries.map((entry) => (
                <div
                  key={entry.key}
                  className="preview-guest"
                  data-parked={entry.parked ? "true" : "false"}
                  data-testid="preview-guest"
                  style={{ width: entry.width }}
                >
                  <PreviewPane
                    // 只随该组的「重置」代号重挂载（重新加载 guest）。
                    key={entry.epoch}
                    url={entry.url}
                    originalUrl={entry.originalUrl}
                    onRetry={entry.onRetry}
                    vscode={vscode}
                    onAddComment={entry.onAddComment}
                    onTitleChange={entry.onTitleChange}
                    onNavigate={entry.onNavigate}
                    filePath={entry.filePath}
                    onReadSource={entry.onReadSource}
                    parked={entry.parked}
                    width={entry.width}
                    toolbarExtra={entry.toolbarExtra}
                    footer={entry.footer}
                    emptyContent={entry.emptyContent}
                  />
                </div>
              ))}
            </div>
          )}
          {panelExpanded || tabs.length > 0 ? (
            <div
              ref={panelSlotRef}
              className="desktop-panel-slot"
              data-testid="desktop-panel-slot"
              style={{
                width: effectivePanelWidth,
                // Collapsed: keep the slot mounted (display:none) so preview
                // guests / terminal PTYs survive; the next expand restores it
                // instantly with tabs, active tab and width intact. When there
                // is nothing to keep mounted (no tabs) the slot is simply not
                // rendered above.
                display: panelExpanded ? undefined : "none",
              }}
            >
              <div
                className="panel-slot-drag-handle"
                data-testid="panel-slot-drag-handle"
                onMouseDown={handleSlotResizeStart}
              />
              {tabs.length > 0 ? (
                <>
                  <DesktopPanelTabs
                    tabs={tabs}
                    activeTabId={activeTabId}
                    disabled={panelDisabled}
                    onActivate={handleActivatePanel}
                    onClose={handleCloseTab}
                    onCloseOthers={(tabId) =>
                      closeTabsWithConfirm(
                        tabsRef.current
                          .filter((t) => t.id !== tabId)
                          .map((t) => t.id),
                      )
                    }
                    onCloseRight={(tabId) => {
                      const at = tabsRef.current.findIndex(
                        (t) => t.id === tabId,
                      );
                      closeTabsWithConfirm(
                        at < 0
                          ? []
                          : tabsRef.current.slice(at + 1).map((t) => t.id),
                      );
                    }}
                    onCloseAll={() =>
                      closeTabsWithConfirm(tabsRef.current.map((t) => t.id))
                    }
                    workdir={effectiveWorkdir}
                    onAdd={tryOpenPanel}
                    fullscreen={previewFullscreen}
                    onToggleFullscreen={() => setPreviewFullscreen((v) => !v)}
                  />
                  <div className="desktop-panel-body">
                    {tabs.map((tab) => (
                      <div
                        key={tab.id}
                        className="desktop-panel-stack"
                        style={{
                          display: activeTabId === tab.id ? undefined : "none",
                        }}
                      >
                        {renderPanelSlot(tab)}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <PanelEmptyState
                  disabled={panelDisabled}
                  onOpen={tryOpenPanel}
                />
              )}
            </div>
          ) : null}
          {/* 对话信息栏（spec desktop-session-rail.md）：常驻在面板槽位右侧 —— 面板
              开着时它在最右，面板关掉时顶到行右缘。七张卡在 `sessionRailChildren`
              里装配（各自判空），列本身只管宽度、滚动与收起。 */}
          {showSessionRail && <SessionRail>{sessionRailChildren}</SessionRail>}
        </div>
      ) : (
        // plugin hosts: the chat body always renders inside two flex wrappers.
        // Outside the welcome page they are plain flex-column pass-throughs
        // (layout equivalent to the old flat fragment); on the welcome page the
        // CSS switches them to group-centering (brand + input card together,
        // same as the desktop welcome scene). The wrappers are always present
        // so entering/leaving the welcome page never unmounts the input card
        // (e.g. the abort button must survive clearing the chat while
        // streaming).
        <div
          className="ide-chat-wrap"
          // 宽面板且真有 mod 面板时才转成一行（对话 + 右侧 dock）：
          // 没有面板时保持原来的 flex-column，欢迎页的居中依赖它。
          data-mod-dock={
            modPaneWide && modPanes.length > 0 ? "true" : undefined
          }
        >
          <div className="ide-chat-main">{chatBodyContent}</div>
          {/* dock 那一列（spec「在 IDE 插件里画」）：窄面板时不画这里，面板落到
              输入框上方的 `modIdeStack` 里 —— 同一个组件两处只挂一处。 */}
          {modPaneWide && modPanes.length > 0 && (
            <ModIdePanes
              panes={modPanes}
              activePaneId={activeTabId}
              placement="dock"
              {...modPaneHost}
            />
          )}
        </div>
      )}
    </div>
  );

  if (host?.type === "desktop") {
    // FR-032 split-view: the host pushes a pane layout at desktopReady (spec
    // desktop-split-pane.md「启动即单个分屏」), so a paneId-scoped instance only
    // contributes its chatContainer while the root instance delegates to
    // DesktopShell. The pre-pane root layout is gone.
    if ((host.panes?.length ?? 0) > 0 && paneId === undefined) {
      return (
        <>
          <DesktopShell
            vscode={vscode}
            host={host}
            onOpenSettings={handleOpenSettings}
            onOpenEnterpriseConsole={handleOpenEnterpriseConsole}
            onOpenHelpDocs={handleOpenHelpDocs}
            onLogin={handleLogin}
            onLogout={handleLogout}
            onRestartApp={handleRestartApp}
            onRefreshAccountUsage={handleRefreshAccountUsage}
            account={accountInfo}
            settingsOpen={settingsOpen}
            onCloseSettings={handleCloseSettings}
            settingsPage={settingsPage}
            pluginMarketOpen={pluginMarketOpen}
            onClosePluginMarket={handleClosePluginMarket}
            pluginMarket={pluginMarket}
            pluginMarketActive={pluginMarketOpen}
            onTogglePluginMarket={handleTogglePluginMarket}
            onOpenPluginMarket={handleOpenPluginMarket}
            artifactsOpen={artifactsOpen}
            onCloseArtifacts={handleCloseArtifacts}
            artifacts={artifacts}
            artifactsActive={artifactsOpen}
            onToggleArtifacts={handleToggleArtifacts}
            scheduledTasksOpen={scheduledTasksOpen}
            onCloseScheduledTasks={handleCloseScheduledTasks}
            scheduledTasks={scheduledTasks}
            scheduledTasksActive={scheduledTasksOpen}
            // 页面开着就能直接看到状态，徽标这时是重复信息。
            scheduledTasksBadge={
              scheduledTasksOpen ? null : scheduledTasksBadge
            }
            onToggleScheduledTasks={handleToggleScheduledTasks}
            prefillRequest={pendingPrefill}
            onPrefillApplied={handlePrefillApplied}
          />
          {/* 设置页 / 插件市场 / 创作集占满窗口时 pane 已卸载，提示条由 root
              浮层代持（spec desktop-keep-awake 故事 4：换个界面不该吃掉这条）。 */}
          {!rowsVisibleRef.current && (
            <div className="keep-awake-banner-layer">
              {keepAwakeBanner(false)}
            </div>
          )}
          {dialogs}
        </>
      );
    }
    // Inside DesktopShell each pane renders only its own chatContainer; the
    // sidebar / preview pane live in the shell.
    if (paneId !== undefined) {
      return (
        <>
          {chatContainer}
          {dialogs}
        </>
      );
    }
    // Handshake window before the host's first `desktopPanes` lands: show a
    // bare loading placeholder — never the old non-split layout (spec
    // desktop-split-pane.md「启动即单个分屏」场景 3).
    return <div className="desktop-loading" data-testid="desktop-loading" />;
  }

  return (
    <>
      {chatContainer}
      {dialogs}
    </>
  );
};
