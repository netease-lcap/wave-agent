/**
 * DesktopHost — the Electron counterpart of ChatSession + MessageHandler.
 *
 * Owns the shared StdioClient, the per-workdir StdioAgent and the full
 * webview↔agent message protocol. All webview commands arrive via
 * handleWebviewMessage(); agent notifications are translated back into the
 * exact message shapes the webview already understands (ported from
 * packages/vscode/src/session/{chatSession,messageHandler}.ts).
 */

import {
  app,
  dialog,
  shell,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  type BrowserWindow,
} from "electron";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { createHash } from "crypto";
import type {
  Message,
  Task,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  QueuedMessage,
  McpServerStatus,
  PermissionMode,
  PermissionDecision,
  ToolPermissionContext,
  SessionMetadata,
  Scope,
  UserPreferenceSettings,
  UserPreferenceSettingsView,
  PluginReloadResult,
  StdioAgentCallbacks,
  RemoteControlSnapshot,
  RequestMethod,
  ConfiguredModel,
  MessageWindow,
  MessageWindowResult,
  StartupStage,
  BtwHistoryTurn,
  TranscriptOutlineEntry,
  ContextUsage,
} from "wave-agent-sdk/host";
import {
  EDIT_TOOL_NAME,
  WRITE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
  isShellToolName,
  isBlockedExecutablePath,
  PLUGIN_RELOADED_MESSAGE,
  StdioAgent,
  NotificationRouter,
  MESSAGE_PAGE_SIZE,
  describeUserPreferencePatch,
  startupStageText,
  type ModPanelUpdatePayload,
  type ModPanelEventPayload,
  type ModPaneViewPayload,
  type ModPromptFillRequest,
  type ModPromptReadRequest,
  type ModPromptSuggestRequest,
  type ModCopyRequest,
  type ModNoticePayload,
  type ModStatusPayload,
  type ModToastPayload,
} from "wave-agent-sdk/host";
import { StdioClient } from "./stdio/stdioClient";
import {
  defaultSessionArchivePath,
  writeSessionArchive,
} from "./exportSessionArchive";
import { primeLoginShellEnv } from "./loginShellEnv";
import type { JsonRpcClient } from "./stdio/jsonRpcClient";
import {
  ensureCliUpToDate,
  loadBundledCliSource,
} from "./stdio/binaryResolver";
import {
  ConfigStore,
  NOTIFICATION_CHANNELS,
  isNotificationLevelFor,
  type DesktopConfigData,
  type KeepAwakeSettings,
  type SessionIndexEntry,
  type ThemeSource,
  type UpdateChannel,
} from "./configStore";
import {
  LOCAL_HOST,
  findSshConnection,
  getSshConnections,
  isSshConnectionId,
  newSshConnectionId,
  parseSshConfigHosts,
  setSshConnections as installSshConnections,
  validateSshConnectionInput,
  type SshConnection,
  type SshConnectionInput,
} from "./sshHosts";
import {
  FlapTracker,
  FLAP_PARK_AFTER,
  IDLE_BACKOFF_MS,
  MAX_SLEEP_INTERRUPTS,
  POST_RESUME_SETTLE_MS,
  PRESENCE_POLL_MS,
  RECONNECT_PROLONGED_MS,
  SLEEP_SPAN_MS,
  backoffForFailure,
  flapDelayMs,
} from "./sshReconnect";
import {
  RemoteHostUnreachableError,
  readRemoteFile,
  ensureRemoteDaemon,
  connectRemoteDaemon,
  ensureRemoteCliUpToDate,
  getRemoteHomeDir,
  REMOTE_FILE_MAX_LINES,
  REMOTE_FILE_MAX_BYTES,
} from "./remoteCli";
import {
  assertWslDistroReady,
  buildWslCliSpawnSpec,
  hostDisplayLabel,
  isWslHost,
  isWslSupportedPlatform,
  listWslDistros,
  parseWslHostId,
  wslHostId,
  wslUncPath,
  type WslDistro,
} from "./wslHosts";
import type {
  ToastAction,
  UpdateToast,
  AccountBillingInfo,
  AccountApiQuotaInfo,
  AccountCredential,
  ArtifactGalleryItem,
  ArtifactShareMode,
  DesktopHostOption,
  FileTreeEntry,
  DevServerCandidate,
  DevServerEntry,
} from "wave-webview-fixtures";
import { DevServerManager } from "./devServers/manager";
import {
  appendDevServerConfig,
  readDevServersConfig,
} from "./devServers/launchConfig";
import {
  discoverDevServers,
  validateDevServerCandidate,
} from "./devServers/discovery";
import { type ChildProcess } from "child_process";
import { execFileAsyncHidden } from "wave-agent-sdk/host";

import { hostLog } from "./hostLog";
import { KeepAwakeService, type KeptAwakeNotice } from "./keepAwake";
import { type SessionMessageStat, type MessageStats } from "./memorySampler";
import {
  NotificationService,
  oneLine,
  type NotificationChannel,
  type NotificationLevel,
  type NotificationSessionRef,
} from "./notificationService";
import {
  parseCloneDeepLink,
  repoDirectoryName,
  type CloneDeepLink,
} from "./deepLink";
import { TerminalManager } from "./terminal";
import { ScheduledTasksStore } from "./scheduledTasks/store";
import {
  MAX_RUNS_PER_TASK,
  RUN_FAILURE_REASON_MAX,
} from "./scheduledTasks/types";
import {
  ScheduledTaskScheduler,
  type RunRequest,
  type RunResult,
  type ScheduledTaskInput,
} from "./scheduledTasks/scheduler";
import {
  PortForwardManager,
  mcpAuthorizationCallbackPort,
  type AuthCallbackForward,
} from "./portForward";
import { HtmlPreviewServer } from "./htmlPreviewServer";
import { AutoUpdaterService } from "./updateAutoUpdater";
import { normalizeReleaseNotes, type ReleaseNoteEntry } from "./releaseNotes";
import { usageFromQuotaHeaders } from "./accountUsage";
import { parseVersion, compareVersions } from "./version";
import { HOST_CHANNEL } from "./channels";
import type { PanelKind } from "./menu";

/**
 * The mutations the settings page can trigger, spelled out here instead of
 * taking the caller's `string`. These two helpers forward the method straight
 * to the CLI (and key a toast off it), so the set is closed on this side too:
 * the `request(method, …)` call inside each helper is what ties these aliases
 * back to `RequestMethod`, and a typo at the call site is a compile error
 * rather than an -32601 at runtime.
 */
type PluginMutationMethod =
  | "installPlugin"
  | "enablePlugin"
  | "disablePlugin"
  | "uninstallPlugin"
  | "updatePlugin";
type MarketplaceMutationMethod = "addMarketplace" | "removeMarketplace";

interface PendingConfirmation {
  /** `undefined` = 这条请求已经被别处答完了（手机那页 / 另一处入口），本端不再回包。 */
  resolve: (decision?: PermissionDecision) => void;
  /** Remote daemon requestId — used to dedup re-attached snapshots and to
   *  send the response back over the daemon client for re-surfaced entries. */
  requestId: string;
  agent: StdioAgent;
  toolName: string;
  confirmationType: string;
  toolInput: unknown;
  planContent?: string;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  permissionMode?: PermissionMode;
  warning?: string;
  outsideSafeZoneDirectory?: string;
  /** Write 覆盖已有文件时的原文，用来在确认卡里渲染真实差异。 */
  oldContent?: string;
}

interface WorktreeInfo {
  path: string;
  branch: string;
  /**
   * Branch the worktree was created from. Absent for a session this app did not
   * create (a `/resume` pick): the engine knows the tree and its branch, not the
   * base, so the change check falls back to the repo's default branch.
   */
  baseBranch?: string;
  repoRoot: string;
  hookBased?: boolean;
}

/**
 * 「换文件夹继续」的搬迁 RPC（CLI 侧把转录搬到新目录并改写转录头，见
 * `packages/code/src/stdio/agentBridge.ts`）。类型标成 `RequestMethod`，调用处
 * 不需要断言、方法名写错就是编译错误。
 */
const RELOCATE_SESSION_TRANSCRIPT_RPC: RequestMethod =
  "relocateSessionTranscript";

/** `relocateSessionTranscript` 的成功回执（CLI 侧 `RelocateSessionResult`）。 */
interface RelocateSessionResult {
  /** 真的搬了文件（`from` 与 `to` 不同且源存在）。 */
  relocated: boolean;
  /** 搬过去的文件数（正常 1；源不存在 0）。 */
  copiedFiles: number;
  /** 源转录的绝对路径（找不到时为 undefined）。 */
  from?: string;
  /** 目标转录的绝对路径。 */
  to: string;
  /** 转录头的 workdir 是否已改写成新目录。老转录没有 metadata 头时为 false —
   *  调用方据此告警「历史可能无法在重启后保留」。 */
  headerUpdated: boolean;
}

/** 三种**预期内**的拒绝（不是异常）：目标目录不在、会话还活着、转录找不到。 */
interface RelocateSessionRefusal {
  ok: false;
  reason: "target_missing" | "busy" | "not_found";
}

/** 拒绝原因 → 人话（toast 文案里用，不把 `snake_case` 直接抛给用户）。 */
const RELOCATE_REFUSAL_TEXT: Record<RelocateSessionRefusal["reason"], string> =
  {
    target_missing: "目标文件夹不可用",
    busy: "该会话仍在运行中，请稍后再试",
    not_found: "找不到该会话的会话记录",
  };

function relocateRefusalText(reason: RelocateSessionRefusal["reason"]): string {
  // 写的是 `??`：wire 上的 reason 只是本端的一份约定，真收到没登记的值时宁可
  // 把原文抛出来，也不要显示 "undefined"。
  return RELOCATE_REFUSAL_TEXT[reason] ?? reason;
}

/** Upper bound on a deep-link clone before the child is killed. Generous: a
 *  large repository over a slow link is normal, a hung one is not. */
const DEEP_LINK_CLONE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * How long an identical link stays "already seen". A double-click sends two
 * platform events for one URL (spec: 同一条链接被重复触发不得产生重复的 clone),
 * while a genuine second attempt — sdd re-posting after a failure, or the user
 * clicking again minutes later — is well outside this window.
 */
const DEEP_LINK_DEDUPE_MS = 3_000;

/**
 * How long a workspace-diff reply may be reused for the same
 * (host, workdir, commit, scope).
 *
 * Switching back and forth asks again for a workspace that has not changed.
 * The answer costs one CLI RPC plus
 * a dozen `git` processes wherever the session runs (1.3–1.4 s measured in this
 * repo, ~170 ms per git invocation), so the reply is memoised in the host and
 * dropped at turn boundaries, which is where the worktree actually goes dirty.
 * Claude Code's desktop host memoises the same query for 30 s and invalidates it
 * from a git watcher; ours is shorter because the invalidation signal is coarser
 * (turn edges, not file events).
 */
const WORKSPACE_DIFF_MEMO_TTL_MS = 10_000;

/**
 * Pull the useful part out of a failed `git` invocation: the last few stderr
 * lines carry the real reason (auth rejected, host unreachable, no space), the
 * first line usually just names the command.
 */
function formatGitError(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) {
      return stderr.trim().split("\n").slice(-3).join("\n");
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** True when `child` is `parent` itself or lives under it. Both paths must
 *  already be absolute and resolved (no symlinks left to follow). */
export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 字节数换成 MB（一位小数）——只用于「原始转录 62.3 MB」这类提示文案。 */
function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** Node fs errors read as "EACCES: permission denied, open '…'" — keep the
 *  human part, drop the syscall path (the panel already shows the path). */
function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "EACCES" || code === "EPERM") return "没有写入权限";
    if (code === "EROFS") return "文件所在磁盘为只读";
    if (code === "ENOSPC") return "磁盘空间不足";
    if (code === "EISDIR") return "目标是一个目录";
    if (message) return message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The file panel's read failed because the path is gone. That is a state, not an
 * error: the webview keeps the tab, marks it unavailable and offers to close it
 * (spec desktop-file-panel.md 场景 13). Two producers, one phrase — the local
 * read throws `MissingPathError`, the ssh probe turns its exit-3 into
 * `远端文件不存在：…` (remoteCli.ts).
 */
class MissingPathError extends Error {}

function isMissingPathError(error: unknown): boolean {
  if (error instanceof MissingPathError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("文件不存在");
}

interface Pane {
  paneId: string;
  agent: StdioAgent | null;
  /** Width as a ratio of its row (sidebar/preview excluded); undefined = equal split. */
  width?: number;
  /** Pane row: 0 = top, 1 = bottom. Undefined = row 0. At most two rows. */
  row?: 0 | 1;
  /**
   * Parked by the layout reflow, not by the user: the window (or the chat area,
   * with the preview pane open) no longer fits this pane, so it gives up its
   * slot until there is room again (spec desktop-split-pane.md「窗口变窄时分屏
   * 让位」). Everything the pane owns is kept — session binding, width ratio,
   * row — and the webview does not render it. A pane the user closed is removed
   * from `panes` instead, which is how the two stay distinguishable.
   */
  parked?: boolean;
}

interface PaneThrottle {
  streamingContentTimer?: NodeJS.Timeout;
  pendingStreamingContent?: { messageId: string; chunk: string };
  streamingReasoningTimer?: NodeJS.Timeout;
  pendingStreamingReasoning?: { messageId: string; chunk: string };
}
/** Minimum chat-pane width — mirrors the webview DesktopShell MIN_PANE_WIDTH. */
const MIN_PANE_WIDTH_PX = 360;
/** Minimum height of a pane row — mirrors the webview DesktopShell MIN_ROW_HEIGHT. */
const MIN_PANE_ROW_HEIGHT_PX = 280;
/** Fixed sidebar width — mirrors DesktopApp.css .desktop-sidebar. */
const SIDEBAR_WIDTH_PX = 240;
/** Float tolerance for ratio-vs-minimum comparisons. */
const WIDTH_EPSILON = 1e-9;

/** Union two target lists by pane (the newest binding for a pane wins). */
function mergeReconnectTargets(
  a: ReconnectTarget[],
  b: ReconnectTarget[],
): ReconnectTarget[] {
  const byPane = new Map(a.map((t) => [t.paneId, t]));
  for (const t of b) byPane.set(t.paneId, t);
  return [...byPane.values()];
}

/** A pane-bound session a dropped host must re-attach once it is reachable. */
interface ReconnectTarget {
  paneId: string;
  sessionId: string;
  /** The session's stable root (index cwd), never the `cd`-drifted one. */
  workdir: string;
}

/**
 * One host's reconnect sequence. Timers live here so the loop can be woken —
 * by a fresh drop, by the user taking over, or by dispose.
 */
interface HostReconnectState {
  targets: ReconnectTarget[];
  /** Attempts started (drives the idle three-step limit). */
  attempts: number;
  /** Consecutive failures (drives the doubling backoff). */
  failStreak: number;
  /** Sleep-interrupted attempts in this round (capped, see MAX_SLEEP_INTERRUPTS). */
  sleepInterrupts: number;
  startedAt: number;
  prolongedAnnounced: boolean;
  cancelled: boolean;
  timer: NodeJS.Timeout | null;
  wake: (() => void) | null;
}

/** `artifactShareView` 回包里分享弹层要用的字段（其余字段宿主不关心）。 */
interface ArtifactShareViewPayload {
  slug: string;
  version: number;
  title: string;
  mode: ArtifactShareMode;
  pinnedVersion: number | null;
  sharedUsers: Array<{ userId: string; email: string }>;
  versions: Array<{
    version: number;
    label?: string | null;
    title?: string | null;
  }>;
}

/**
 * listPlugins 回包里的插件行。插件变更成功后要按 `pluginId` 反查显示名与版本
 * 拼提示文案（spec plugin「插件市场操作提示」），故只声明用到的字段。
 */
interface PluginListRow {
  id?: string;
  name?: string;
  version?: string;
  latestVersion?: string;
}

/**
 * 「新建对话」的结果。调用方只在「还要不要接着做下一步」时需要区分成败，
 * 而两种失败要给用户的话不同，所以不是 boolean：
 * - `"ok"`：新 agent 已激活进 pane（后续动作可以继续，例：创作集往它预填提示词）；
 * - `"no-workdir"`：本机还没选过文件夹，pane 退回空白新会话态，要靠用户去左侧
 *   选目录（可操作、要提示）；
 * - `"failed"`：spawn / 激活失败、或 spawn 期间 pane 被别的会话抢走 —— 原因已在
 *   pane 里报过（`新建对话失败: …`），调用方只需别接着往下做。
 */
type NewSessionOutcome = "ok" | "no-workdir" | "failed";

/**
 * 定时任务快照里的工作位置表（与 webview 的 ScheduledTaskHostOption 同形）。
 * 两个包各留一份：宿主不该为了一个类型去 import webview 的组件模块。
 */
interface ScheduledHostOption {
  id: string;
  label: string;
  /** 任务还引用着、但这台机器上已经没有的位置。 */
  missing?: "connection" | "distro";
}

export class DesktopHost {
  /**
   * Timing knobs the reconnect tests shrink so one round does not need real
   * minutes. Production keeps the defaults from sshReconnect.ts.
   */
  static reconnectTimeScale = 1;
  static reconnectSleepSpanMs = SLEEP_SPAN_MS;

  private mainWindow: BrowserWindow | null = null;

  /**
   * Serializes `wave://` deep links. Each one runs a user-gated flow (confirm →
   * pick a directory → clone), so two links arriving at once — a double click,
   * or the cold-start queue draining — must queue up rather than stack two
   * dialogs on top of each other.
   */
  private deepLinkChain: Promise<void> = Promise.resolve();

  /** Last deep link accepted, for the double-click guard (see DEEP_LINK_DEDUPE_MS). */
  private lastDeepLink: { url: string; at: number } | undefined;

  /**
   * Memoised `getWorkspaceDiff` replies, keyed by host + workdir + commit +
   * scope (see WORKSPACE_DIFF_MEMO_TTL_MS). The value is the in-flight promise,
   * so a rail card and a diff panel asking in the same frame share one RPC.
   */
  private readonly workspaceDiffMemo = new Map<
    string,
    { at: number; reply: Promise<unknown> }
  >();

  // stdio infrastructure
  private client: StdioClient | null = null;
  private router: NotificationRouter | null = null;
  private initPromise: Promise<void> | null = null;

  /**
   * 上一条已弹过的宿主提示文案（`hostNotice`：license 拦截 / 登录过期 /
   * 配置解析失败）。本地 / WSL / 远端各有自己的 CLI 进程，同一条提示会被每个
   * 连上的主机各报一次；窗口级 toast 只留一条，文案相同就不再弹。SDK 侧已按各自
   * 的来源去重、在自己的成功路径上重新武装，故这里只做跨进程去重。
   */
  private lastHostNoticeToast: string | null = null;

  // Remote (ssh) host infrastructure: host name → its own shared JSON-RPC
  // client. Each remote host runs a `wave --daemon` (nohup, survives this app),
  // reached through a unix-socket ssh tunnel — so sessions on different hosts
  // never share a process, and remote sessions outlive the desktop app (spec
  // scenario 9 + SSH 后台模式). The tunnel is a plain `ssh -N -L` child.
  private remoteHosts = new Map<
    string,
    {
      client: JsonRpcClient | null;
      router: NotificationRouter | null;
      tunnel: ChildProcess | null;
      initPromise: Promise<void>;
    }
  >();

  /**
   * Live reconnect sequences for a dropped ssh tunnel (spec
   * desktop-remote.md「SSH 远程会话断线自动重连」). Keyed by host; one sequence
   * per host keeps dialing until every pane it was restoring is gone, the user
   * takes over, or a give-up condition lands.
   */
  private hostReconnects = new Map<string, HostReconnectState>();
  /** Unexpected-close counters per host (flapping detection). */
  private hostFlaps = new Map<string, FlapTracker>();
  /** Hosts already told "this connection is unstable" (one toast per episode). */
  private flappingAnnounced = new Set<string>();
  /** When the system last woke up — the network needs a moment after that. */
  private lastResumeAt = 0;
  /** Set by dispose: no reconnect sequence may be started or continued. */
  private disposed = false;
  private readonly onSystemResume = () => {
    this.lastResumeAt = Date.now();
    // 睡眠会打断保活的连续性：按当前电源与设置重判（spec desktop-keep-awake
    // 故事 3 场景 5）。
    this.keepAwake.noteSystemResumed();
  };

  private readonly onSystemSuspend = () => {
    // 这一次保活期间系统睡过了——结束后不弹「刚才为你保持了」（故事 4 场景 2）。
    this.keepAwake.noteSystemSuspended();
  };

  private readonly onPowerSourceChange = () => {
    this.keepAwake.refresh();
  };

  // agent pool (multi-session parallel): `${host}\u0000${sessionId}` → live
  // StdioAgent (composite key keeps sessions from different hosts distinct).
  // No capacity limit — agents live until their session is deleted or the app
  // exits. Panes bind agents for display; unbound agents keep streaming in
  // background.
  private agents = new Map<string, StdioAgent>();
  /** Side table: agent → host (local or an ssh config host name). */
  private agentHosts = new Map<StdioAgent, string>();
  /**
   * 侧栏「有后台任务在跑」蓝点（spec desktop-sessions.md 场景 26）的账本：这些
   * agent 名下此刻还有 running 的后台任务（后台化的 shell / 子代理 / 工作流）。
   * 只有 `onBackgroundTasksChange` 维护它——它推的正是「这个会话当前的任务清单」，
   * 而且与 agent 同生命周期（任务活不过它所属的进程）。
   *
   * 与 SDK `Agent.hasRunningBackgroundWork` 的差别：那边还把「活跃子代理实例」
   * 算进来，这里只有进了后台任务清单的那些。侧栏要回答的是「前台空下来了、还有
   * 活在跑」，清单口径足够，也省掉每会话一次 RPC。
   */
  private backgroundWorkAgents = new Set<StdioAgent>();
  /**
   * Agents that have delivered at least one message event (user / assistant /
   * compact summary block / background-task notification).
   *
   * This is the whole of what this host remembers about a conversation's
   * content (spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候
   * 现取」): the list itself is pulled per use and dropped. The mark answers the
   * one question that cannot be answered by a pull — "is this agent a brand-new
   * session's scaffolding (never had a message) or a real conversation whose
   * list happens to hold nothing right now?" — see `hasMessageContent`.
   */
  private everReceivedMessage = new WeakSet<StdioAgent>();
  /**
   * Per-pane message volume as reported by the renderer (`desktopReportMessageStats`),
   * sampled alongside the renderer memory reading (memorySampler.ts). The host has
   * no array of its own to count any more, and the renderer's heap is what the
   * reading is about — so the number comes from the process that holds it.
   */
  private reportedMessageStats = new Map<string, MessageStats>();
  /**
   * Last context-usage percent each agent reported, cached regardless of pane
   * binding. The restore/attach-time replay typically arrives while the agent
   * is still mid-restore (no pane yet, see runPaneRestore) or never fires for a
   * pool-resident agent re-activated in place, so activateAgentInPane replays
   * this once the pane binds — the usage ring shows the session's real usage
   * right after a conversation switch instead of staying empty until the next
   * turn (spec「上下文用量指示器」场景 6). Weak keys: entries die with the agent.
   */
  // 缓存的是**整份**用量快照（percent + tokens + window），不是单个百分比：
  // 切会话时的重放要把上下文卡的百分比与 tokens 行一起补回来，两个数必须出自
  // 同一次推送（spec desktop/desktop-session-rail.md「上下文卡」）。
  private contextUsageByAgent = new WeakMap<StdioAgent, ContextUsage>();
  /**
   * Tail of the agent-recreation promise chain (see updateAgentConfig). Config
   * and plugin applies destroy + recreate every live session on the CLI, and
   * the bridge removes a session while it is being recreated — an overlapping
   * run on the same session would hit "Session not found" and leave the entry
   * permanently missing (the same race the VSCE host guards in
   * updateAllSessionsConfig). Chaining makes recreates strictly serial.
   */
  private configRecreateTail: Promise<unknown> = Promise.resolve();
  /**
   * How many agent recreations are in flight (see updateAgentConfig). The
   * bridge removes a session's registry entry while it rebuilds it, so a read
   * aimed at that session during the rebuild answers "Session not found" — the
   * same string a session deleted by another client answers. While this is
   * non-zero, such an error must NOT be read as "the session is gone"
   * (that would drop a live entry from the sidebar mid-reload).
   */
  private configRecreateInFlight = 0;
  /** Pending host selected in each pane's new-session workdir picker. */
  private hostState = new Map<string, string>();
  /**
   * This machine's WSL distros, as of the last probe (spec
   * docs/specs/desktop/desktop-wsl.md). Cached because `pushWorkdirState` is
   * synchronous and called from a dozen paths, while `wsl.exe --list` is a
   * process spawn; refreshed when the webview comes up (the list is stable for
   * the life of a launch) and re-pushed afterwards. Empty on non-Windows.
   */
  private wslDistros: WslDistro[] = [];
  /**
   * Recent workdirs last pushed per host. Re-pushing the picker (the WSL probe
   * landing) must not re-read them from the host — that round trip runs
   * `ensureClientFor`, which would dial a host that is down/reconnecting.
   */
  private pushedRecentWorkdirs = new Map<string, string[]>();

  // Split panes, ordered left→right. Each pane binds at most one agent (none
  // in the new-session state); the focused pane receives sidebar clicks and
  // the 新对话 action. Always at least one pane.
  private panes: Pane[] = [{ paneId: "pane-1", agent: null }];
  private focusedPaneId = "pane-1";
  private paneCounter = 1;
  // Preview-pane width as last reported by the webview (0 = closed). Used to
  // deduct the preview from the chat area in min-pane-width checks.
  private previewWidthPx = 0;
  /** Top row's height as a fraction of the pane area; undefined while there is a single row. */
  private topRowHeight?: number;
  private inputDrafts = new Map<string, string>(); // keyed by `session:<sessionId>` or `new:<paneId>`
  private agentWorktreeInfo = new Map<StdioAgent, WorktreeInfo>();
  private workdir: string | undefined;
  /**
   * 插件视图的锚点工程（spec ecosystem/plugin A-018）：最近一次 listPlugins 时
   * 的当前工程。`scope` 呈现与写操作（安装 / 更换作用域 / 卸载）都必须用同一个
   * 锚点——写操作读「此刻的当前工程」会在用户切走对话后写进别的工程。
   */
  private pluginAnchorWorkdir: string | undefined;

  // Per-pane view state. messages/tasks/backgroundTasks/queuedMessages/isStreaming/
  // isCommandRunning/sessionId are derived from the pane's bound agent (its
  // StdioAgent cache); only fields the agent does not cache live here.
  private workflowRuns = new Map<string, SerializableWorkflowRun[]>(); // keyed by paneId
  private sessionTree: Array<{
    host: string;
    hostLabel: string;
    workdir: string;
    sessions: Array<{
      sessionId: string;
      title: string;
      lastActiveAt: number;
      hasWorktree: boolean;
      running: boolean;
      /** 前台回合结束、后台任务还在跑（侧栏蓝点）。只按需带 true，见 tree 构建处。 */
      runningBackgroundWork?: boolean;
      waitingConfirmation: boolean;
      newCompleted: boolean;
      /** 探测结果（只有本地会话才下结论）：目录已不存在，行上标「目录缺失」。 */
      folderMissing?: boolean;
    }>;
  }> = [];
  /** 正在导出的会话 id（`/export`）：同一会话再点一次直接拒，避免两个 `tar` 并发写同一个路径。 */
  private exportingSessionIds = new Set<string>();
  private pendingConfirmations = new Map<string, PendingConfirmation>();
  /** Agents whose waiting-for-confirmation toast has been shown this wait cycle
   *  (spec「后台会话确认提醒」scenario 4): cleared once the agent has no pending
   *  confirmations left, so a later request starts a fresh cycle. */
  private confirmationToastAgents = new WeakSet<StdioAgent>();
  /**
   * 保活（spec docs/specs/desktop/desktop-keep-awake.md）：会话在工作时用
   * `powerSaveBlocker.start("prevent-app-suspension")` 阻止系统**空闲休眠**——
   * 不阻止显示器关闭、也不阻止合盖。三层开关与三道安全阀都在 KeepAwakeService
   * 里，这里只负责把「哪个 agent 正在工作」喂进去，并把结束统计转成提示条。
   */
  private readonly keepAwake: KeepAwakeService;
  /** agent → 保活来源 key。sessionId 会随新会话变化（首条消息前后不同），用对象身份稳定指代。 */
  private readonly keepAwakeKeys = new WeakMap<StdioAgent, string>();
  private keepAwakeKeySeq = 0;
  /** 反查：保活来源 key → agent，提示条据此挂回会话（故事 4 场景 1）。 */
  private readonly keepAwakeAgentByKey = new Map<string, StdioAgent>();

  /**
   * 系统通知（spec desktop-notifications.md 故事 1 / 2）：上面那条 toast、确认
   * 框、侧边栏状态点与「已完成未读」绿点都要窗口在眼前才看得见，用户切走后
   * 同时失效 —— 窗口不可见 / 失焦 / 最小化时，确认请求与回合结束各再走一条
   * OS 通知。应用内通道的规则一个字不变，这是它们盖不到的那段的补充通道。
   * 窗口还没建 / 已销毁按「没人在看」处理，判在 service 里。
   */
  private readonly notifications = new NotificationService({
    getWindow: () =>
      this.mainWindow && !this.mainWindow.isDestroyed()
        ? this.mainWindow
        : null,
    isSessionLive: (session) => this.isSessionLive(session),
    // 等级与提示音每次发通知时现读本地偏好（故事 3 场景 6「即时生效」）：设置页
    // 改完不用再通知 service 一声，下一条通知自然按新值走。
    getLevel: (channel) => this.configStore.getNotificationLevels()[channel],
    // 设置里是「系统提示音 / 无」两档，service 只认布尔：映射在这一层做。
    getSound: () => this.configStore.getNotificationSound() === "system",
    // 「通知时提醒我」：关着就不闪 / 弹（故事 3 场景 6、故事 4 场景 2）。
    getDrawAttention: () => this.configStore.getNotificationDrawAttention(),
    // 故事 4：任务栏闪烁 / Dock 弹跳 / 角标。service 对每个调用都单独 try/catch
    // （场景 6「静默降级」），这里不包；窗口已销毁 / 没有 dock 按没事处理。
    attention: {
      flashFrame: (on) => {
        const win = this.mainWindow;
        if (win && !win.isDestroyed()) win.flashFrame(on);
      },
      bounce: () => {
        this.dockBounceId = app.dock?.bounce("informational");
      },
      cancelBounce: () => {
        if (this.dockBounceId === undefined) return;
        app.dock?.cancelBounce(this.dockBounceId);
        this.dockBounceId = undefined;
      },
      setBadgeCount: (count) => {
        app.setBadgeCount(count);
      },
    },
  });
  /**
   * macOS Dock 弹跳的请求 id：`app.dock.bounce()` 返回它，`cancelBounce(id)` 才
   * 停得掉那一次弹跳。service 只看见 `bounce()` / `cancelBounce()` 两个无参
   * 函数，id 是这边的实现细节；Linux / Windows 上 `app.dock` 不存在，恒为
   * undefined。informational 弹跳一秒自停，所以 service 每个事件都调 `bounce()`，
   * 这里直接覆盖上一个 id：旧请求在应用激活时自然结束，不用逐个撤。
   */
  private dockBounceId: number | undefined;
  /** Agents whose current turn the user aborted (stop button / denied a
   *  confirmation). Consumed by onLoadingChange(false): an aborted turn never
   *  lights the sidebar「已完成未读」green dot. */
  private userAbortedAgents = new WeakSet<StdioAgent>();
  /** Agents that streamed at least once (loading:true observed). Only their
   *  loading:false can be a real turn finishing — restore re-attach replays
   *  the settled loading state as a snapshot (agentBridge.restoreSession
   *  re-attach branch), and for an idle session that snapshot is loading:false
   *  without a preceding loading:true. Treating the snapshot as a completion
   *  lights the sidebar green dot for every historical session the user clicks.
   *  Consumed (deleted) by each loading:false; a fresh loading:true re-adds for
   *  the next turn. */
  private streamedAgents = new WeakSet<StdioAgent>();
  /**
   * Agents whose **current** turn ended in an error: `noticeAdded` with
   *  `level: "error"` **and** `scope: "turn"`. An error notice without that
   *  scope is non-blocking (a hook or a compaction failed; the turn ran on)
   *  and must not turn 已完成 into 任务出错 (spec desktop-notifications.md 故事 2
   *  场景 3). Same lifecycle as the two sets above: set from onNoticeAdded,
   *  cleared when a new turn starts (an earlier turn's error is stale),
   *  consumed (deleted) by onLoadingChange(false). A user abort (AbortError)
   *  also ends the turn and its notice carries `scope: "turn"` too, so this
   *  set alone cannot tell the two apart — `userAbortedAgents` is read
   *  alongside it and wins (an aborted turn is never reported as 任务出错).
   */
  private erroredTurnAgents = new WeakSet<StdioAgent>();
  /**
   * Agents whose last real turn finished while no pane displayed the session —
   * drives the sidebar「已完成未读」green dot (DesktopSessionEntry.newCompleted,
   * Figma 13656:5470) — 2026-09-10 拍板后这是「已完成」的唯一提醒通道（不再弹
   * toast）。Set in onLoadingChange(false) on exactly the background-completion
   * boundary: a real finished turn (loading: true observed), not an abort or a
   * restore-replayed idle snapshot. Cleared
   * once the session is opened/focused in a pane (bindAgentToPane — the single
   * path that brings a session into view) or starts a new turn, so a session
   * the user already viewed never re-lights just because they switched away.
   * Weak keys: entries die with the agent.
   */
  private newCompletedAgents = new WeakSet<StdioAgent>();
  /**
   * Optimistic session restores in flight (spec「历史会话即时进入与恢复加载动画」):
   * keyed by paneId, holding the target session + a monotonic token. While an
   * entry exists the pane's webview already shows the target session (header +
   * sidebar highlight) behind the sweep loading overlay; the old agent stays
   * bound underneath until the restore finishes. A newer selection/activation/
   * close bumps the token, which the in-flight restore detects and aborts.
   */
  private pendingRestores = new Map<
    string,
    { sessionId: string; workdir: string; token: number }
  >();
  /**
   * 用户在**还没有会话**的分屏里选过的权限档位（paneId → mode）。
   *
   * `setPermissionMode` 那条命令只能打在活的 agent 上，没有 agent 时以前是静默
   * 丢弃：新对话里先切「跳过权限确认」、再发第一条消息，会话却是按配置默认档建
   * 起来的（用户上报的现象）。这里按分屏记着，会话绑上来时补上
   * （`applyPendingPermissionMode`）。
   */
  private pendingPermissionModes = new Map<string, PermissionMode>();
  private restoreToken = 0;
  /**
   * 每个分屏那一行进度文案（spec ui/stdio-transport.md「首次启动的进度文案」）。
   * paneId → 文案。
   *
   * 为什么要存一份而不是只转发：阶段是**主机级**的（同一台主机的连接、运行时、
   * CLI 只做一次），而文案是**分屏级**的。归属靠这张表 + `hostState` 反查「此刻
   * 绑在这台主机上的分屏」。
   *
   * 文案有两个落点（同一份值）：恢复中分屏由扫光动画下方那行用，新会话分屏由
   * 「分支加载中…」那一行用。所以**生灭也跟着两个落点**：恢复走
   * `pushPaneSessionState` 的收口（`isRestoring` 为假时清），新会话走
   * `handleListGitBranches` 回包与 `ensureClientFor` 的连接收口。
   */
  private paneStages = new Map<string, string>();

  // Throttling state, per pane so concurrently streaming panes update
  // independently (same cadence as vsce ChatSession).
  private paneThrottles = new Map<string, PaneThrottle>();

  private updateCheckTriggered = false;
  /**
   * Once-per-launch fresh-launch auto new-session (spec desktop-sessions.md
   * 「会话管理」scenario 2): the very first time the UI reports ready this app
   * run, when the launch is still pristine (no workdir chosen, no pane binds an
   * agent) the host behaves exactly as if the user clicked 新对话 once. With
   * recents that spawns a conversation in the most recent directory instead of
   * the look-alike blank welcome; without recents it stays on the blank
   * choose-a-directory state. Set unconditionally on the first webviewReady so
   * later ones (webview reload, a new pane mounting, settings round-trips
   * remounting ChatApp) never spawn a second automatic agent.
   */
  private autoNewSessionOnLaunchDone = false;
  private lastIsAuthenticated = false;
  /** electron-updater path, created lazily once a serverUrl is configured. */
  private autoUpdaterService: AutoUpdaterService | null = null;
  /**
   * 更新按钮状态机 (spec desktop-account.md「账户卡片 · 更新按钮状态机
   * S0–S3」) 的宿主侧状态：**只有下载完成才存在**。null = 卡片不出现按钮
   * (S0：无更新 / 后台下载中 / 下载失败静默等下次检查)；非 null = 已就绪待
   * 重启 (S1「更新」按钮 → S2 确认框 → S3 复位)。App-global，不跟随聚焦主机。
   */
  private updateState: {
    version: string;
    /** 本次更新包含的变更记录，已按「已装版本」过滤并按版本倒序；空则不带
     *  （spec desktop-distribution.md「更新内容（Release Notes）」场景 5）。 */
    releaseNotes?: ReleaseNoteEntry[];
  } | null = null;
  /**
   * 检查阶段拿到的 UpdateInfo 里与本轮更新有关的信息。下载中卡片不出现任何
   * 按钮，所以这里不推快照——只留着给 `update-downloaded` 兜底：那次事件万一
   * 不带 `releaseNotes`，重启确认框就会在唯一该展示记录的那一屏上把它丢掉。
   */
  private pendingUpdate: {
    version: string;
    releaseNotes?: ReleaseNoteEntry[];
  } | null = null;

  /**
   * 本次退出是更新重启（S4「立即重启」→ quitAndInstall）发起的：用户刚刚在
   * 对话框里知情确认过，退出保护不再问第二遍（spec desktop-shell.md 边界
   * 「确认框与更新重启同时到达」）。一次性标记，由退出路径取走。
   */
  private updateRestartQuit = false;

  /**
   * 账户卡片快照 per host (登录态 + 用量), 跟随聚焦分屏的主机 (spec 场景 8)。
   * 用量有两个刷新源（spec「用量刷新时机」）：每次模型调用响应里的额度头（主源，
   * 见 `applyQuotaHeaders`）与打开用量浮层时的一次 `getAccountInfo` 核对
   * （`desktopRefreshAccountUsage`）。**没有定时轮询**（2026-11-06 删除 60s 轮询）。
   * 刷新失败保留上次成功数据 (spec 场景 9)。
   */
  private accountCache = new Map<
    string,
    {
      isAuthenticated: boolean;
      /** 凭据形态（spec desktop-account「认证方式」）：卡片三形态的判据。 */
      credential?: AccountCredential;
      user?: { id: string; email?: string } | null;
      billing?: AccountBillingInfo | null;
      apiQuota?: AccountApiQuotaInfo | null;
    }
  >();
  /**
   * 用户偏好（语言 / 上下文长度 / 自动记忆）per host：真源是会话所在进程的用户级
   * `~/.wave/settings.json`，经 `getUserSettings` RPC 读取。缓存只为 `getStatus`
   * 这类同步回包路径服务（设置页展示值走 `getConfiguration` 的实时读取）。
   */
  private userPreferencesByHost = new Map<string, UserPreferenceSettingsView>();
  /** 1h 更新检查轮询 (spec desktop-distribution「桌面端自动更新」场景 11): 应用长期
   *  运行也能发现新版本。Static so tests can shrink or disable it. */
  private static updatePollIntervalMs = 60 * 60 * 1000;
  private updatePollTimer: NodeJS.Timeout | null = null;

  /** 待清理 worktree 的重试周期（spec desktop-sessions.md「删除 worktree 会话失败后的
   *  自动回收」场景 5/6）：启动后跑一次，之后每 30 分钟。Static so tests can shrink it. */
  private static worktreeRecoveryIntervalMs = 30 * 60 * 1000;
  /** 同一条记录两次重试之间的最短间隔（场景 6）。 */
  private static worktreeRecoveryBackoffMs = 24 * 60 * 60 * 1000;
  private worktreeRecoveryTimer: NodeJS.Timeout | null = null;

  /** Latest panel toggle state reported by each pane's webview (drives the 面板 menu). */
  private panePanelState = new Map<string, PanelKind[]>();

  /** Fired when the focused pane's panel state (or the focus itself) changes — rebuilds the app menu. */
  onPanelStateChanged: ((checked: PanelKind[]) => void) | null = null;

  /** PTY terminals keyed by webview termId (one per pane). */
  private terminalManager = new TerminalManager({
    onData: (termId, data) =>
      this.postMessage({ command: "desktopTerminalData", termId, data }),
    onExit: (termId, info) =>
      this.postMessage({ command: "desktopTerminalExit", termId, ...info }),
  });

  /**
   * 开发服务器（spec desktop/desktop-dev-servers.md）：进程托管在本机、按会话工作
   * 根归属。状态与日志都**广播**给所有 pane（不带 paneId）—— 每个 webview 按
   * `entry.workdir` 自己过滤，宿主不需要维护 pane→工作根的反查表。
   */
  private devServers = new DevServerManager({
    onServersChange: (servers) => this.pushDevServers(servers),
    onLogAppend: (serverId, lines) =>
      this.postMessage({ command: "devServerLogAppend", serverId, lines }),
  });
  /** 工作根 → 被跳过的坏配置条目数（随快照下发，卡片底部灰字）。 */
  private devServerUnavailable = new Map<string, number>();
  /** 工作根 → 停止轮询配置文件（场景 24 热更新：改完 launch.json 自动生效）。 */
  private devServerWatchers = new Map<string, () => void>();

  /** SSH tunnels serving remote preview URLs, refcounted per (host, remote port). */
  private portForwardManager = new PortForwardManager();

  /** Loopback static server re-hosting local .html files for the preview pane
   *  (spec: desktop-preview.md「本地 HTML 文件预览」); dies with its last tab. */
  private htmlPreviewServer = new HtmlPreviewServer();

  /** One-shot SSO callback tunnels per host — closed when that host's login settles. */
  private pendingAuthTunnels = new Map<string, AuthCallbackForward>();

  /** Focused pane's agent — the default target for unscoped webview commands. */
  private get activeAgent(): StdioAgent | null {
    return (
      this.panes.find((p) => p.paneId === this.focusedPaneId)?.agent ?? null
    );
  }

  /** Agent bound to a specific pane; no paneId resolves to the focused pane. */
  private agentForPane(paneId?: string): StdioAgent | null {
    if (paneId === undefined) return this.activeAgent;
    return this.panes.find((p) => p.paneId === paneId)?.agent ?? null;
  }

  /**
   * A session's *project* directory: the stable root captured at CLI
   * initialize time (`sessionCwd`; the worktree path for a worktree session).
   * Session metadata pushed to the webview describes the conversation, so it
   * must carry this and not `agent.currentWorkdir` — that one drifts into a
   * subdirectory as soon as the agent bash-`cd`s, which would make the pushed
   * metadata claim a nested directory as the conversation's project.
   */
  private sessionRootOf(agent: StdioAgent): string | undefined {
    return agent.sessionCwd ?? agent.currentWorkdir;
  }

  /**
   * The working tree the session works in *right now* — what the panels that
   * show "the project the user is looking at" resolve against (file-panel tree
   * root, diff panel, `@` search). Equal to `sessionRootOf` until the session
   * itself relocates into a worktree (EnterWorktree / ExitWorktree); unlike
   * `currentWorkdir` it never follows a bash `cd`, so an agent that `cd`s into
   * a sibling repo or a worktree inside the session leaves these panels alone.
   */
  private workspaceRootOf(agent: StdioAgent): string | undefined {
    return agent.workspaceRoot ?? this.sessionRootOf(agent);
  }

  /**
   * A pane's *project* root — its session's stable root (the cwd at CLI
   * initialize time; the worktree path for a worktree session), falling back to
   * the focused workdir before any session is bound.
   *
   * Project-scoped configuration (AGENTS.md / project settings / hooks / MCP)
   * must resolve against this, never against `currentWorkdir`: a bash `cd`
   * inside the session drifts that field into a subdirectory, so the settings
   * panel would read and write a nested directory's config instead of the
   * project's. The "the project the user is looking at" panels (file tree /
   * diff / `@` search) are a different case again: they follow the session's
   * workspace (`workspaceRootOf`, which moves only on EnterWorktree /
   * ExitWorktree); the terminal keeps following `currentWorkdir`.
   */
  private projectRootForPane(paneId?: string): string | undefined {
    const agent = this.agentForPane(paneId);
    return (agent ? this.sessionRootOf(agent) : undefined) ?? this.workdir;
  }

  /**
   * A pane's live session id — the JSON-RPC envelope field that routes a request
   * to one specific session inside the host's `wave --stdio` process.
   *
   * Session-scoped-but-account-level RPCs (the settings page's AGENTS.md
   * read/write) go out through `utilityClientFor(host)` rather than through the
   * pane's `StdioAgent`, but that is **the same process**: `agentForPane` returns
   * a `StdioAgent` built on `clientFor(host).client` (createAgent), i.e. exactly
   * the object `utilityClientFor` hands back. So passing this id makes the CLI
   * resolve the request against that session's live agent — which is what
   * invalidates its memory cache on save (spec memory-management 场景 3). Without
   * it the CLI takes the no-session branch and writes the file only, leaving the
   * running session injecting the old content until it is recreated.
   *
   * `undefined` before the pane has a session (or before initialize answers) —
   * then the CLI's own direct-file fallback applies, same as before.
   */
  private sessionIdForPane(paneId?: string): string | undefined {
    return this.agentForPane(paneId)?.sessionId;
  }

  /**
   * Key for a pane's input draft. Drafts are per-session (desktop-sessions.md
   * 「会话管理」scenario 11/12): typed-but-unsent text must not leak across
   * sessions shown in the same pane, and follows the session between panes.
   * A pane targeting an in-flight restore resolves to the pending session
   * (its webview already shows that session behind the overlay); a pane with
   * no session yet (welcome state / blank new-session agent) falls back to a
   * pane-scoped key so each split's fresh input stays independent.
   */
  private draftKeyForPane(paneId: string): string {
    const sessionId =
      this.pendingRestores.get(paneId)?.sessionId ??
      this.agentForPane(paneId)?.sessionId ??
      undefined;
    return sessionId ? `session:${sessionId}` : `new:${paneId}`;
  }

  /** Pane currently showing the given agent, if any. */
  private paneIdForAgent(agent: StdioAgent): string | undefined {
    return this.panes.find((p) => p.agent === agent)?.paneId;
  }

  /** Session display title for toast copy; falls back to a neutral label. */
  private sessionTitleFor(agent: StdioAgent): string {
    const sessionId = agent.sessionId;
    if (!sessionId) return "会话";
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    return entry?.title || "会话";
  }

  /**
   * 系统通知标题：会话标题，缺失时回退为**项目名**（spec
   * desktop-notifications.md 故事 1 场景 1）。与 `sessionTitleFor` 分开：那个
   * 给 toast 文案用，回退是「会话」（desktop-sessions.md），不跟着改。
   *
   * 空标题这条路可达：索引首次登记写的是 `title || existing?.title || ""`，
   * 模型生成标题前就来的确认请求标题还是空串 —— 恰好是用户刚开会话就切走、
   * 最需要知道是哪个项目的场景。项目名取索引里的 `workdir`（侧边栏分组键，
   * worktree 会话也是原仓库目录）；远端是 POSIX 路径，本地按平台分隔符，与
   * `searchFiles` 那处分叉同一口径。
   */
  private notificationTitleFor(agent: StdioAgent): string {
    const sessionId = agent.sessionId;
    const entry = sessionId
      ? this.configStore
          .getSessionIndex()
          .find((e) => e.sessionId === sessionId)
      : undefined;
    if (entry?.title) return entry.title;
    const workdir = entry?.workdir;
    if (workdir) {
      const projectName =
        this.hostForAgent(agent) === LOCAL_HOST
          ? path.basename(workdir)
          : path.posix.basename(workdir);
      if (projectName) return projectName;
    }
    return "会话";
  }

  /** Composite agent registry key — keeps hosts' sessionId namespaces apart. */
  private agentKey(host: string, sessionId: string): string {
    return `${host}\u0000${sessionId}`;
  }

  /** Host an agent runs on (local or an ssh config host name). */
  private hostForAgent(agent: StdioAgent | null): string {
    if (!agent) return LOCAL_HOST;
    return this.agentHosts.get(agent) ?? LOCAL_HOST;
  }

  /** Host in effect for a pane: its bound agent's host, else its pending picker host. */
  private hostForPane(paneId?: string): string {
    const agent = this.agentForPane(paneId);
    if (agent) return this.hostForAgent(agent);
    return this.hostState.get(paneId ?? this.focusedPaneId) ?? LOCAL_HOST;
  }

  /**
   * Host in effect for the whole host selector: the focused pane's agent host
   * (a live session pins the picker to its host), else the focused pane's
   * pending picker host. Defaults to 本地.
   */
  private get currentHost(): string {
    if (this.activeAgent) return this.hostForAgent(this.activeAgent);
    return this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
  }

  private throttleFor(paneId: string): PaneThrottle {
    let t = this.paneThrottles.get(paneId);
    if (!t) {
      t = {};
      this.paneThrottles.set(paneId, t);
    }
    return t;
  }

  // Derived views over the active agent — the agent's own fields are the single
  // source of truth, so these are read-only getters (no duplicated host state).
  // Message content is deliberately absent: see `everReceivedMessage`.
  private get tasks(): Task[] {
    return this.activeAgent?.tasks ?? [];
  }
  private get backgroundTasks(): BackgroundTaskSummary[] {
    return this.activeAgent?.backgroundTasks ?? [];
  }
  private get messageQueue(): QueuedMessage[] {
    return this.activeAgent?.queuedMessages ?? [];
  }
  private get sessionId(): string | undefined {
    return this.activeAgent?.sessionId;
  }
  private get isStreaming(): boolean {
    return this.activeAgent?.isStreaming ?? false;
  }
  private get isCommandRunning(): boolean {
    return this.activeAgent?.isCommandRunning ?? false;
  }

  /**
   * Posted to the renderer whenever the effective appearance flips so it can
   * swap the `data-theme` attribute and the inlined `--vscode-*` variable set
   * without a reload (FR-018). The appearance is either the OS appearance
   * ("system") or the user's fixed preference from the settings page
   * (浅色/深色) — both resolve through nativeTheme.themeSource.
   */
  private readonly onNativeThemeUpdated = () => {
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
  };

  /**
   * 定时任务（spec automation/scheduled-tasks.md）：调度器自己持有任务表、计时器
   * 与「同一时刻只跑一个」的锁，宿主只给它两条腿 —— 起会话、把变化推给界面。
   *
   * 为什么不复用会话里的 /loop：那个排在 CLI 会话里，会话一关就没了；定时任务
   * 要跨会话、跨工作位置活着。反过来，这也正是规格说的「应用没在运行的那段时间
   * 不会触发」—— 计时器在桌面主进程里，进程没了就没有 tick。
   */
  private scheduledTasks: ScheduledTaskScheduler | null = null;
  /**
   * 定时任务起的会话 → 那次运行记录。那个会话要权限 / 要答问时靠它把「等你处理」
   * 写回任务列表（规格故事「到点执行」场景 11）：会话没被打开时确认框不弹，
   * 列表是唯一说得清「它卡住了」的地方。
   */
  private readonly scheduledRunBySession = new Map<string, string>();

  constructor(private readonly configStore: ConfigStore) {
    // Apply the persisted appearance preference (system/light/dark) before
    // anything reads nativeTheme, so the first frame and initial snapshots
    // already match the user's choice (no flash, FR-019).
    nativeTheme.themeSource = configStore.getThemeSource();
    nativeTheme.on("updated", this.onNativeThemeUpdated);
    // A drop caused by a system sleep is not a failure: the sequence reads the
    // resume mark to hold the first dial until the network is back (spec
    // scenarios 5/6).
    powerMonitor.on("resume", this.onSystemResume);
    powerMonitor.on("suspend", this.onSystemSuspend);
    // 插拔电要立刻重判保活（spec desktop-keep-awake 故事 3 场景 3/4）。
    powerMonitor.on("on-battery", this.onPowerSourceChange);
    powerMonitor.on("on-ac", this.onPowerSourceChange);
    this.keepAwake = new KeepAwakeService({
      // 开关每次现读：设置页改完不需要重启服务，下一次判定就是新值。
      getSettings: () => this.configStore.getKeepAwakeSettings(),
      startBlocker: () => powerSaveBlocker.start("prevent-app-suspension"),
      stopBlocker: (id) => powerSaveBlocker.stop(id),
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
      getSystemIdleMs: () => powerMonitor.getSystemIdleTime() * 1000,
      log: (event, detail) => {
        hostLog.info("[desktop] keep-awake", event, detail);
      },
      onStayedAwake: (notice) => this.showStayedAwakeNotice(notice),
    });
    // 连接库要在任何 ssh 调用之前就位：sshHosts 按 id 解析端口/私钥。
    this.loadSshConnections();
  }

  /**
   * Load the saved SSH connection entries, and once — on the first launch after
   * upgrading — import the hosts the old build used to read from
   * `~/.ssh/config` (spec scenario 32).
   *
   * Imported entries reuse the alias as their `id`: that alias is what旧版本
   * wrote into pane bindings, the session index and the recent-workdir list, so
   * the sessions of an upgrading user stay attached instead of turning into
   * 「主机已删除」. After this the file is never read again — the app manages its
   * own library and leaves the user's ssh config alone.
   */
  private loadSshConnections(): void {
    let connections = this.configStore.getSshConnections();
    if (!this.configStore.getSshConnectionsMigrated()) {
      const known = new Set(connections.map((connection) => connection.id));
      for (const alias of parseSshConfigHosts()) {
        if (known.has(alias)) continue;
        connections.push({ id: alias, name: alias, host: alias });
      }
      // 条目与迁移标记必须同一次落盘：标记先落而条目没落，下次启动就不会再
      // 导入，这些主机名会永久消失。
      this.configStore.setSshConnections(connections, true);
    }
    installSshConnections(connections);
  }

  /**
   * 主窗口接进来（index.ts 建完窗口调一次；macOS 关窗后点 Dock 图标重建时会是
   * 一个新窗口，监听随旧窗口销毁一起走）。顺手挂上「用户回到前台」：任务栏
   * 闪烁 / Dock 弹跳到此为止（spec desktop-notifications.md 故事 4 场景 3）；
   * 角标不动 —— 等确认真的处理完才经 `close` 清零。
   */
  setMainWindow(win: BrowserWindow): void {
    this.mainWindow = win;
    win.on("focus", () => this.notifications.stopAttention());
    // 窗口尺寸变化后重新分配可见分屏（spec desktop-split-pane.md「窗口变窄时
    // 分屏让位」）：放不下的分屏整体收起，变宽后原样放回。只改可见集合，不动
    // 会话、agent 与用户设的比例。
    win.on("resize", () => this.reflowPanes());
  }

  /**
   * Menu enablement hook — index.ts assigns this to reflect pane/streaming
   * state in the application menu (新对话 / 关闭分屏).
   */
  onMenuStateChange?: (state: {
    canNewSession: boolean;
    canClosePane: boolean;
  }) => void;

  /** 对话 → 新对话 (CmdOrCtrl+N): new session in the focused pane, same as the sidebar button. */
  async newSessionInFocusedPane(): Promise<void> {
    await this.handleNewSession(this.focusedPaneId);
  }

  /** 对话 → 并排新对话 (CmdOrCtrl+Shift+N): new session in a fresh pane. */
  async newSessionInNewPane(): Promise<void> {
    await this.handleNewSessionInNewPane();
  }

  /**
   * 对话 → 关闭分屏 (CmdOrCtrl+W): close the focused pane. With multiple panes
   * this matches the pane close button; on the sole pane it resets that pane
   * to a fresh session. The detached agent is never destroyed — the session
   * keeps running in the background and stays in the sidebar.
   */
  async closeFocusedPane(): Promise<void> {
    // 「还能不能关」看的是**看得见**的分屏：被收起的分屏不能再被关掉，否则
    // 分屏区会空出来（spec desktop-split-pane.md「窗口变窄时分屏让位」场景 5）。
    if (this.visiblePanes().length > 1) {
      this.handleClosePane(this.focusedPaneId);
      return;
    }
    const pane = this.panes[0];
    // Closing a sole empty session is a no-op — it already is the fresh
    // session that closing would reset to (and 新对话 / Cmd+N always spawn
    // instead, so the button is never a dead click).
    if (pane?.agent && this.hasMessageContent(pane.agent)) {
      await this.handleNewSession(pane.paneId);
    }
  }

  /**
   * Effective theme for the preload's sync IPC — applied to <html data-theme>
   * before first paint so the initial frame already matches the resolved
   * appearance (OS or the user's fixed preference, FR-019, no flash on launch).
   */
  getInitialEffectiveTheme(): "light" | "dark" {
    return this.getCurrentEffectiveTheme();
  }

  /**
   * Conversation volume each pane's **renderer** is holding, sampled alongside
   * the renderer memory reading (memorySampler.ts).
   *
   * Reported by the webview (`desktopReportMessageStats`) on every list change:
   * this host keeps no messages of its own (spec ui/message-rendering-system.md
   * 「宿主不保留消息内容，用的时候现取」), so it has nothing to count — and the
   * reading is about the renderer's heap anyway. A pane that has not reported yet
   * is left out (its count is unknown, not zero).
   */
  getMessageStats(): SessionMessageStat[] {
    const stats: SessionMessageStat[] = [];
    for (const pane of this.panes) {
      const agent = pane.agent;
      const reported = this.reportedMessageStats.get(pane.paneId);
      if (!agent || !reported) continue;
      stats.push({
        paneId: pane.paneId,
        sessionId: agent.sessionId,
        messages: reported.messages,
        blocks: reported.blocks,
        tokens: agent.latestTotalTokens,
      });
    }
    return stats;
  }

  // ------------------------------------------------------------------
  // Dev servers (spec desktop/desktop-dev-servers.md)
  // ------------------------------------------------------------------

  /**
   * 快照广播。**不带 paneId** —— 每个 webview 只留 `entry.workdir` 等于自己工作根
   * 的那几条，所以多分屏各自看各自的，宿主不需要 pane→工作根反查表。
   */
  private pushDevServers(servers: DevServerEntry[]): void {
    this.postMessage({
      command: "devServersChange",
      servers,
      unavailableByWorkdir: Object.fromEntries(this.devServerUnavailable),
    });
  }

  /**
   * webview 送来的工作根归一成绝对路径。manager 内部也 `path.resolve`，两边的 key
   * 必须是同一个字符串，否则卡片按 workdir 过滤会拿到空数组。
   */
  private devServerWorkdirOf(value: unknown): string | undefined {
    return typeof value === "string" && value !== ""
      ? path.resolve(value)
      : undefined;
  }

  /** 读一次配置 → 记下不可用条数 → 挂上文件轮询（第一次问某个工作根时顺手做掉）。 */
  private async refreshDevServers(workdir: string): Promise<void> {
    let unavailableCount = 0;
    try {
      const snapshot = await this.devServers.refresh(workdir);
      unavailableCount = snapshot.unavailableCount;
    } catch (error) {
      hostLog.warn("[desktop] dev servers refresh failed:", error);
    }
    this.devServerUnavailable.set(workdir, unavailableCount);
    this.watchDevServerConfig(workdir);
    // manager.refresh 自己已经推过一次，但它推的时候这个 map 还是旧值；再推一次把
    // `N 条配置不可用` 带下去。两次内容几乎总是相同，webview 收到即整表覆盖。
    this.pushDevServers(this.devServers.listAll());
  }

  /**
   * 配置文件热更新（场景 24）：用户在编辑器里改完 launch.json 保存，卡片与下拉要
   * 自己跟上；正在跑的服务不受影响（manager 按 name 沿用运行态）。
   *
   * 用 `fs.watchFile` 轮询而不看目录：`.wave/` 此刻可能还不存在（用户第一次点
   * 「用这个」之前），watchFile 对「之后才出现的文件」同样生效；目录级 watch 在
   * Windows 上还会因为权限和整棵子树扫描报错。
   */
  private watchDevServerConfig(workdir: string): void {
    if (this.devServerWatchers.has(workdir)) return;
    const files = [".wave/launch.json", ".claude/launch.json"].map((rel) =>
      path.join(workdir, rel),
    );
    const reload = (): void => {
      void this.refreshDevServers(workdir);
    };
    for (const file of files) fs.watchFile(file, { interval: 1000 }, reload);
    this.devServerWatchers.set(workdir, () => {
      for (const file of files) fs.unwatchFile(file, reload);
    });
  }

  /** 某个工作根不再有用它的会话了：把 1s 轮询收掉（否则访问过 N 个项目就有 N 组）。 */
  private unwatchDevServerConfig(workdir: string): void {
    this.devServerWatchers.get(workdir)?.();
    this.devServerWatchers.delete(workdir);
    this.devServerUnavailable.delete(workdir);
  }

  /** 退出/更新重启时的收尾：SIGTERM 整棵进程树，宽限期后 SIGKILL（场景 26）。 */
  private async disposeDevServers(): Promise<void> {
    for (const stopWatching of this.devServerWatchers.values()) stopWatching();
    this.devServerWatchers.clear();
    // 退出流程总共只有 5 秒预算（quitHandler 的 SHUTDOWN_TIMEOUT_MS），manager 的
    // 宽限期是 3 秒，不能让它把整个退出拖爆：信号已经全部发出，这里只等有限时间，
    // 剩下的交给已经排好的 SIGKILL 计时器。
    await Promise.race([
      this.devServers.dispose(),
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]);
  }

  /** 「用这个」：校验候选 → 追加进 .wave/launch.json → 立刻启动（场景 20/22）。 */
  private async handleDevServerAdd(
    workdir: string | undefined,
    raw: DevServerCandidate | undefined,
    paneId: string,
    requestId: string,
  ): Promise<void> {
    const name = raw?.name ?? "";
    let ok = false;
    let error: string | undefined;
    if (workdir === undefined || raw === undefined) {
      error = "缺少工作根或候选";
    } else if (validateDevServerCandidate(raw).blockedReason !== undefined) {
      // 候选来自页面，落盘前必须自己再验一遍：不可用的候选绝不能一键启动，
      // 也不能写进配置文件。
      error =
        "这条候选不可用：" + validateDevServerCandidate(raw).blockedReason;
    } else {
      const candidate = validateDevServerCandidate(raw);
      const appended = await appendDevServerConfig(workdir, {
        name: candidate.name,
        runtimeExecutable: candidate.runtimeExecutable,
        runtimeArgs: candidate.runtimeArgs,
        port: candidate.port,
      });
      if (!appended.ok) {
        error = appended.error;
      } else {
        ok = true;
        await this.refreshDevServers(workdir);
        // 写进配置就立刻启动。启动失败不算这一笔失败（配置已经写好了）：卡片会
        // 显示「启动失败」并自动展开日志，用户改配置即可。
        const started = await this.devServers.start(workdir, candidate.name);
        if (!started.ok) {
          hostLog.warn(
            "[desktop] dev server start after add failed:",
            started.error,
          );
        }
      }
    }
    this.postMessage({
      command: "desktopDevServerAddResult",
      paneId,
      requestId,
      name,
      ok,
      ...(error === undefined ? {} : { error }),
    });
  }
  /** Graceful shutdown for app quit (FR-015): destroy every live agent. */
  async dispose(): Promise<void> {
    nativeTheme.off("updated", this.onNativeThemeUpdated);
    powerMonitor.off("resume", this.onSystemResume);
    powerMonitor.off("suspend", this.onSystemSuspend);
    powerMonitor.off("on-battery", this.onPowerSourceChange);
    powerMonitor.off("on-ac", this.onPowerSourceChange);
    // 退出即释放空闲休眠的占用，不留下跨进程的 blocker（故事 2 场景 8）。
    this.keepAwake.dispose();
    // The app is quitting — that is not an accidental drop, so no reconnect
    // sequence may outlive this call (spec scenario 13).
    this.disposed = true;
    this.notifications.closeAll();
    for (const host of [...this.hostReconnects.keys()]) {
      this.cancelHostReconnect(host);
    }
    this.terminalManager.killAll();
    this.portForwardManager.dispose();
    this.htmlPreviewServer.dispose();
    // 开发服务器是**托管进程**：退出必须先收（场景 26），否则窗口没了、端口还
    // 占着。放在 agent 销毁之前 —— 它只跟 launch.json 和工作根有关，不依赖会话。
    await this.disposeDevServers();
    for (const t of this.paneThrottles.values()) {
      for (const timer of [
        t.streamingContentTimer,
        t.streamingReasoningTimer,
      ]) {
        if (timer) clearTimeout(timer);
      }
    }
    this.paneThrottles.clear();
    // Local agents die with the app; remote agents run on a daemon that must
    // survive this quit, so their sessions are left running (真后台).
    await Promise.allSettled(
      [...this.agents.values()]
        .filter((agent) => this.hostForAgent(agent) === LOCAL_HOST)
        .map((agent) => agent.destroy()),
    );
    this.agents.clear();
    this.agentHosts.clear();
    this.reportedMessageStats.clear();
    this.panes = [{ paneId: "pane-1", agent: null }];
    this.focusedPaneId = "pane-1";
    this.hostState.clear();
    for (const { client, tunnel } of this.remoteHosts.values()) {
      client?.dispose();
      tunnel?.kill();
    }
    this.remoteHosts.clear();
    this.client?.dispose();
    this.client = null;
    this.router = null;
    this.initPromise = null;
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    if (this.worktreeRecoveryTimer) {
      clearInterval(this.worktreeRecoveryTimer);
      this.worktreeRecoveryTimer = null;
    }
  }

  /** Resolved appearance: the OS colors under nativeTheme.themeSource, honoring
   *  a fixed 浅色/深色 preference when set ("system" follows the OS). */
  private getCurrentEffectiveTheme(): "light" | "dark" {
    try {
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    } catch {
      return "dark";
    }
  }

  // ------------------------------------------------------------------
  // Outbound helpers
  // ------------------------------------------------------------------

  private postMessage(message: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(HOST_CHANNEL, message);
    }
  }

  /** Toggle a panel on the focused pane — menu items and shortcuts share this path. */
  toggleFocusedPanePanel(kind: PanelKind): void {
    this.postMessage({
      command: "desktopTogglePanel",
      paneId: this.focusedPaneId,
      kind,
    });
  }

  /**
   * Open the permission-mode dropdown in the focused pane. Triggered by the
   * 对话 → 权限模式… menu item and the Cmd/Ctrl+Shift+M shortcut; the webview
   * renders the existing dropdown via its triggerShortcut bridge.
   */
  openPermissionModeMenu(): void {
    this.postMessage({
      command: "triggerShortcut",
      paneId: this.focusedPaneId,
      name: "open-permission-mode",
    });
  }

  private emitPanelState(): void {
    this.onPanelStateChanged?.(
      this.panePanelState.get(this.focusedPaneId) ?? [],
    );
  }

  /**
   * Surface an event as a non-modal in-app toast (VS Code-style, bottom-right).
   * Window-global: the webview shows it on the root instance only, so it never
   * becomes a chat message and never flips the pane out of the new-session
   * picker state.
   *
   * A caller that keeps a toast **up to date** passes a stable `id`: the webview
   * replaces a toast with the same id in place, which is how a long operation
   * ("正在导出…") turns into its result without stacking two rows.
   */
  private showToast(toast: Omit<UpdateToast, "id"> & { id?: string }): void {
    this.postMessage({
      command: "showToast",
      toast: {
        ...toast,
        id:
          toast.id ??
          `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
    });
  }

  /**
   * 把一段错误原因压成能塞进 toast 的一句话：折掉换行与连续空白（Node 的
   * `Error.stack` 与 RPC 报错常常多行），过长时**保留尾部** —— 原因通常写在
   * 最后（`... Caused by: ECONNREFUSED`），从前截断只会留下「是什么操作失败」
   * 而丢掉「为什么失败」。
   */
  private errorSummary(text: string, limit = 200): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length <= limit ? flat : `…${flat.slice(-limit)}`;
  }

  /**
   * 打开外部链接失败（没有可用的浏览器、默认浏览器注册损坏等）时告知用户。
   * 系统层面打不开时不提示的话，点击看起来就是「毫无反应」——失败与「已在后台
   * 打开但没抢到焦点」无法区分。所有打开外部链接的入口都走这里。
   */
  reportExternalOpenFailure(error: unknown): void {
    this.showToast({
      message: `打开外部链接失败：${error instanceof Error ? error.message : String(error)}`,
      type: "error",
    });
  }

  /**
   * 推送 macOS 窗口全屏状态 (desktopFullScreen, spec「macOS 隐藏标题栏」场景 7)。
   * Window-global，无 paneId；webview 据此在全屏（红绿灯隐藏）时收起红绿灯让位。
   */
  notifyFullScreen(fullScreen: boolean): void {
    this.postMessage({ command: "desktopFullScreen", fullScreen });
  }

  /**
   * 真正在跑的**本地**会话数：退出确认的判据（spec desktop-shell.md「退出时
   * 保护运行中的会话」场景 1/6）。
   *
   * 取 `agents` 池里的实时运行态而非侧栏树快照——快照是上一次推送的留影，
   * 「刚结束还没推」「刚启动还没推」都会数错。运行中口径：正在流式生成、正在
   * 执行工具（两者都在 `isStreaming` 里，工具执行本身属于一个 turn），或正等待
   * 用户确认。空白会话没有 turn 在跑，自然不计（场景 5）；远端会话跑在远端
   * daemon 上，退出应用不会打断（场景 6）。同一会话显示在两个分屏时是同一个
   * agent 对象，只计一次（边界情况「多分屏」）。
   */
  countRunningLocalSessions(): number {
    const waiting = new Set(
      [...this.pendingConfirmations.values()].map((pending) => pending.agent),
    );
    let running = 0;
    for (const agent of this.agents.values()) {
      if (this.hostForAgent(agent) !== LOCAL_HOST) continue;
      if (agent.isStreaming || waiting.has(agent)) running += 1;
    }
    return running;
  }

  /**
   * 推侧边栏账户卡片快照 (desktopAccountInfo)。Window-global — 不加 paneId，
   * 由 webview 根实例消费。数据 = 聚焦分屏所属主机的缓存。
   */
  private pushAccountInfo(): void {
    const entry = this.accountCache.get(this.currentHost);
    this.postMessage({
      command: "desktopAccountInfo",
      isAuthenticated: entry?.isAuthenticated ?? false,
      // 缺失（还没查过该主机）时不下发：webview 回落 isAuthenticated，与旧行为一致。
      ...(entry?.credential ? { credential: entry.credential } : {}),
      user: entry?.user ?? null,
      billing: entry?.billing ?? null,
      apiQuota: entry?.apiQuota ?? null,
      // 应用更新状态（S0–S3 按钮状态机输入）。App-global：不管侧边栏当前显示
      // 哪个主机，新版本都属于本机应用本身。非 null 即「已就绪可重启」——
      // 后台下载中与下载失败都不带该字段（卡片因此不出现按钮）。
      update: this.updateState
        ? {
            available: true,
            version: this.updateState.version,
            // 记录随快照一起推；过滤后为空就不带该字段 —— webview 据此不渲染记录块。
            ...(this.updateState.releaseNotes
              ? { releaseNotes: this.updateState.releaseNotes }
              : {}),
          }
        : null,
    });
  }

  /**
   * 把一次 getAuthStatus 结果写入账户缓存（登录态跟随聚焦主机）。复用既有
   * getAuthStatus 查询 — 不新增 RPC；用量字段保留旧值，由 refreshUsageForHost 刷新。
   */
  private seedAccountFromAuth(
    host: string,
    authResult: {
      isAuthenticated: boolean;
      credential?: AccountCredential;
      user?: { id: string; email?: string } | null;
    },
  ): void {
    const prev = this.accountCache.get(host);
    this.accountCache.set(host, {
      isAuthenticated: authResult.isAuthenticated,
      // 凭据形态随认证结果一起落地：卡片三形态、发送门控与「退出登录」副标题都读它。
      credential: authResult.credential ?? prev?.credential,
      user: authResult.user ?? prev?.user ?? null,
      billing: prev?.billing ?? null,
      apiQuota: prev?.apiQuota ?? null,
    });
  }

  /**
   * 拉取一个已登录主机的用量（GET /api/v1/account）。这是**低频核对**路径
   * （spec「用量刷新时机」）：只在登录/切主机/webview 就绪/打开用量浮层时调用，
   * 主源是模型响应头（见 `applyQuotaHeaders`）。失败保留上次成功数据
   * (spec 场景 9)；未登录无用量可拉。若该主机当前聚焦则推送。
   */
  private async refreshUsageForHost(host: string): Promise<void> {
    const prev = this.accountCache.get(host);
    if (!prev) {
      // 还没查过该主机（升级后第一次接触远端、首次查询恰好撞上 daemon 重启）：
      // 「未知」不能直接渲染成登录按钮，而 60s 轮询已经删掉——这里先走一次
      // 带登录态的查询（内含 seedAccountFromAuth + pushAccountInfo +
      // refreshUsageForHost），让每个「核对」入口都能自愈这条路径。
      await this.refreshAuthStatus(host);
      return;
    }
    if (!prev.isAuthenticated) return;
    let billing = prev.billing ?? null;
    let apiQuota = prev.apiQuota ?? null;
    try {
      const account = (await this.utilityClientFor(host).request(
        "getAccountInfo",
      )) as {
        billing?: AccountBillingInfo | null;
        apiQuota?: AccountApiQuotaInfo | null;
      };
      billing = account.billing ?? null;
      apiQuota = account.apiQuota ?? null;
    } catch (error) {
      console.warn(
        `[DesktopHost] Account usage query failed for host ${host}:`,
        error,
      );
    }
    this.accountCache.set(host, { ...prev, billing, apiQuota });
    if (host === this.currentHost) this.pushAccountInfo();
  }

  /**
   * 模型响应带的额度头 → 账户卡片用量（spec「用量刷新时机」场景 2-6）。
   * 头是每次调用都在变的读数，所以这是热路径上的主源：不额外发请求、不落盘。
   * 头里一个 `x-codechat-quota-*` 都没有时 `usageFromQuotaHeaders` 返回 null ——
   * 不更新、也不算「查询失败」（老服务端/私有化本来就不发这些头）。
   */
  private applyQuotaHeaders(
    host: string,
    headers: Record<string, string>,
  ): void {
    const prev = this.accountCache.get(host);
    if (!prev?.isAuthenticated) return;
    const next = usageFromQuotaHeaders(headers, {
      billing: prev.billing ?? null,
      apiQuota: prev.apiQuota ?? null,
    });
    if (!next) return;
    this.accountCache.set(host, { ...prev, ...next });
    if (host === this.currentHost) this.pushAccountInfo();
  }

  /** 聚焦分屏切换后同步账户卡片：推缓存 + 后台刷新用量（auth 由 refreshAuthStatus 处理）。 */
  private syncAccountCard(): void {
    const host = this.currentHost;
    // 缓存里没有该主机的条目 = 「还没查过」，不等于未登录：卡片把缺失渲染成
    // 登录按钮（pushAccountInfo 的 `?? false`），而这条路（点开远端会话 →
    // bindAgentToPane）不会先查一次该主机 ⇒ 左下角永久停在登录按钮。改为查一次
    // 该主机 —— refreshAuthStatus 内含 seedAccountFromAuth + pushAccountInfo，与
    // handleSelectHost / handleFocusPane 同一模式（spec 场景 8：卡片跟随聚焦分屏
    // 所属主机）。
    if (!this.accountCache.has(host)) {
      void this.refreshAuthStatus(host);
    } else {
      this.pushAccountInfo();
      // 登录完成 / 切换主机是一次「状态变化」：先推缓存，再取一次用量
      // （spec「用量刷新时机」场景 5 的三个触发源之一）。打开的浮层若正显示，
      // 这次核对的回包会直接刷新它。
      void this.refreshUsageForHost(host);
    }
    // 用户偏好按 host 分属不同会话进程（远端有自己的 ~/.wave/settings.json），
    // 切换聚焦后重读，避免用上一个 host 的缓存值回包。
    void this.readUserPreferences(host);
  }

  /**
   * 每 1h 轮询更新（spec desktop-distribution「桌面端自动更新」场景 11）：应用持续
   * 运行（不退出/不重启）也能发现新版本。复用自动检查路径
   * handleCheckForUpdates(false) —— 只查，命中后由 electron-updater 自己的
   * autoDownload 在后台下载（下载中卡片不出现按钮）；已下载时它的 downloadPromise
   * 是幂等的，重复检查不会重启下载。失败与启动自动检查一样静默。与启动那次
   * 「只跑一次」检查（updateCheckTriggered）相互独立。
   */
  private startUpdatePolling(): void {
    if (this.updatePollTimer) return;
    this.updatePollTimer = setInterval(() => {
      this.handleCheckForUpdates(false).catch((err) => {
        console.warn("[DesktopHost] Update check failed:", err);
      });
    }, DesktopHost.updatePollIntervalMs);
  }

  /** Insert a host-generated system message into a pane's chat stream (focused pane by default). */
  private pushSystemMessage(content: string, paneId?: string): void {
    const targetPaneId = paneId ?? this.focusedPaneId;
    const message = {
      id: `host-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: "assistant",
      blocks: [{ type: "text", content }],
      timestamp: new Date().toISOString(),
    } as unknown as Message;
    // Renderer-only: this row exists nowhere else (not in the CLI's thread, not
    // in the host — the host holds no list), so it lives as long as the
    // renderer's copy does and disappears on the next full push. Accepted: it
    // is a transient notice about an action that just failed, not history.
    this.postMessage({
      command: "appendMessage",
      paneId: targetPaneId,
      message,
    });
  }

  /**
   * Pull the authoritative message list and push it to the pane's webview as
   * `updateMessages`. The array is discarded right after the post (spec
   * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」).
   *
   * The only caller left is a fallback: a CLI too old to carry the compact
   * block's message. Everything else (first screen, session switch, reload,
   * `/rewind`) goes through `pushPaneSessionState`, which pulls the same way but
   * also rebuilds the rest of the snapshot. Binding is re-checked after the RPC
   * — the agent may have been rebound while the request was in flight.
   */
  private async pullAndPushMessages(
    agent: StdioAgent,
    paneId: string,
  ): Promise<void> {
    const { page } = await this.pullMessages(agent);
    // A failed pull must not arrive as an empty list: the pane would read it as
    // "this conversation is gone" and blank the screen.
    if (!page) return;
    if (this.agentForPane(paneId) === agent) {
      this.postMessage({
        command: "updateMessages",
        paneId,
        messages: page.messages,
        hasEarlier: page.hasMore === true,
      });
    }
  }

  /**
   * 现取一页（默认首屏那一页：最近 `MESSAGE_PAGE_SIZE` 条 + 还有没有更早）。
   * 调用方用完即弃，宿主不留引用；失败时回 `{ error }`，由调用方维持界面现状
   * （绝不推空列表）。错误原样带出是因为「会话在托管进程里已经不存在」这一种
   * 失败要触发清理（见 pushPaneSessionState），与暂时的读失败分开处理。
   */
  private async pullMessages(
    agent: StdioAgent,
    window: MessageWindow = { limit: MESSAGE_PAGE_SIZE },
  ): Promise<{ page?: MessageWindowResult; error?: unknown }> {
    try {
      // 带窗口取数走分页回包（`messages` + `hasMore`）；宿主只转手，不留引用。
      return { page: (await agent.getMessages(window)) as MessageWindowResult };
    } catch (error) {
      console.warn("[DesktopHost] getMessages failed:", error);
      return { error };
    }
  }

  /**
   * 上翻取更早的一页（spec ui/message-rendering-system.md「首屏一页，上翻按需
   * 取更早」）：SDK 从转录读，宿主原样转给页面。失败时回空页 + `hasMore: false`
   * 之外的信号——页面据此**停止**再要，而不是把一次读盘抖动当成「没有更早」之后
   * 永远翻不动（下一次滚到顶会重试）。
   */
  private async handleLoadEarlierMessages(
    before: string,
    requestId: string,
    limit: number | undefined,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let messages: Message[] = [];
    let hasMore = false;
    let anchorLost = false;
    let truncated = false;
    if (agent) {
      try {
        const page = (await agent.getMessages({
          before,
          // 填窗一次要几页的量（800），上翻一页 200：页面给多少就用多少，不给
          // 按默认页大小。SDK 侧 `normaliseLimit` 会收到 1..1000 之间。
          limit: limit ?? MESSAGE_PAGE_SIZE,
        })) as MessageWindowResult;
        messages = page.messages;
        hasMore = page.hasMore === true;
        anchorLost = page.anchorLost === true;
        truncated = page.truncated === true;
      } catch (error) {
        console.warn("[DesktopHost] 取更早的消息失败:", error);
      }
    }
    // 绑定可能在这期间变了：那一页属于另一条会话，不能接到当前列表前面。
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "earlierMessages",
      paneId: pid,
      requestId,
      messages,
      hasMore,
      ...(anchorLost ? { anchorLost: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  /**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每条
   * 带文本用户消息的 id 与文本首段。
   *
   * 失败不报错、给空数组：页面拿不到索引时会退回到「只列已加载的消息」（场景
   * 20），把一次读盘抖动升级成「大纲整个消失」比少画几个刻度糟糕得多。
   */
  private async handleGetTranscriptOutline(
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let items: TranscriptOutlineEntry[] = [];
    if (agent) {
      try {
        items = await agent.getTranscriptOutline();
      } catch (error) {
        console.warn("[DesktopHost] 取会话消息大纲失败:", error);
      }
    }
    // 读盘期间可能换了绑定：那份索引属于上一个会话，不能画进当前这条。
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "transcriptOutline",
      paneId: pid,
      requestId,
      items,
    });
  }

  /**
   * 大纲点了一条**还没加载**的刻度（场景 17）：从锚点往后取一页（锚点含在这一
   * 页里）。回包带着 `hasLater`——页面据此知道窗口停在了历史里，底部入口要按
   * 「回到最新一页」处理（场景 18）。
   */
  private async handleLoadMessagePage(
    from: string | undefined,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let messages: Message[] = [];
    let hasMore = false;
    let hasLater = false;
    let anchorLost = false;
    let truncated = false;
    if (agent) {
      try {
        // 不带 `from` = 尾页（「回到最新一页」，场景 18）：它和首屏取的是同一页，
        // 只是这一次由页面主动要，而不是等宿主推快照。
        const page = (await agent.getMessages({
          ...(from === undefined ? {} : { from }),
          limit: MESSAGE_PAGE_SIZE,
        })) as MessageWindowResult;
        messages = page.messages;
        hasMore = page.hasMore === true;
        hasLater = page.hasLater === true;
        anchorLost = page.anchorLost === true;
        truncated = page.truncated === true;
      } catch (error) {
        console.warn("[DesktopHost] 跳转到历史消息失败:", error);
      }
    }
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "messagePage",
      paneId: pid,
      requestId,
      ...(from === undefined ? {} : { from }),
      messages,
      hasMore,
      hasLater,
      ...(anchorLost ? { anchorLost: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  private sendWorkdirState(): void {
    const host = this.currentHost;
    // 本地缓存那份先发：它是同步可得的，且是旧版机器（没有 `getRecentWorkdirs`）
    // 唯一的来源。机器侧那份读到后紧跟着补一次，晚到的旧主机结果即弃（spec
    // core/recent-workdirs.md）。
    this.pushWorkdirState(
      host,
      this.configStore.getRecentWorkdirsForHost(host),
    );
    void this.readRecentWorkdirsFromHost(host).then((dirs) => {
      if (!dirs) return;
      if (this.currentHost !== host) return;
      this.pushWorkdirState(host, dirs);
    });
  }

  private pushWorkdirState(host: string, recentWorkdirs: string[]): void {
    this.pushedRecentWorkdirs.set(host, recentWorkdirs);
    const connections = getSshConnections();
    this.postMessage({
      command: "desktopWorkdirState",
      workdir: this.workdir,
      host,
      // SSH 主机 id 列表（不含「本地」，渲染端的旧回退路径自己补）：SSH 那边
      // 就是连接库条目的 id（spec desktop-remote.md 场景 1/5；老版本这里是
      // `~/.ssh/config` 的 Host 名）。
      hosts: connections.map((connection) => connection.id),
      // Ordered option list for the picker: 本地 → WSL 发行版 → SSH 主机 (spec
      // docs/specs/desktop/desktop-wsl.md 场景 1). The labels live host-side so
      // the trigger, the menu and the sidebar groups can never disagree (场景 17).
      hostOptions: this.hostOptions(),
      // 完整条目供连接弹窗编辑（name/host/port/key）：菜单只需要 label，
      // 表单要能回填每个字段，所以在列表之外再下发一份。
      sshConnections: connections,
      recentWorkdirs,
    });
  }

  /**
   * Selectable hosts in display order. WSL 1 distros are listed but disabled
   * (场景 2): the session runs a Linux Node inside the distro, which WSL 1
   * cannot be relied on to provide — hiding them outright would look like a
   * missing install.
   */
  private hostOptions(): DesktopHostOption[] {
    const options: DesktopHostOption[] = [
      { id: LOCAL_HOST, label: hostDisplayLabel(LOCAL_HOST), kind: "local" },
    ];
    for (const distro of this.wslDistros) {
      const id = wslHostId(distro.name);
      options.push({
        id,
        // 菜单条目只写发行版名：它上面就有「WSL」分组标题，再挂一遍 `(WSL)` 是
        // 重复。脱离分组上下文的地方（主机选择按钮 / 侧栏分组 / 登录项后缀）走
        // `displayLabelForHost` → `hostDisplayLabel`，仍带 `(WSL)`（场景 17）。
        label: distro.name,
        kind: "wsl",
        ...(distro.version === 2
          ? {}
          : { disabled: true, hint: "WSL 1：不支持" }),
      });
    }
    // SSH 主机 = 连接库条目（顺序即添加顺序），显示名用条目名，`host` 是交给
    // ssh 的目标（可以是 `~/.ssh/config` 别名）。
    for (const connection of getSshConnections()) {
      options.push({ id: connection.id, label: connection.name, kind: "ssh" });
    }
    return options;
  }

  /** Probe the distro list, then re-push the picker state with it. */
  private async refreshWslDistros(): Promise<void> {
    if (!isWslSupportedPlatform()) {
      this.wslDistros = [];
      return;
    }
    this.wslDistros = await listWslDistros();
    this.repushHostState();
  }

  /**
   * Re-push the picker state (host list, labels, recents) **without dialing a
   * host**: `sendWorkdirState` re-reads the recents from the machine, which
   * would connect to a host that is unreachable or mid-reconnect just to
   * refresh a list. Used after a WSL probe and after the SSH connection library
   * changes.
   */
  private repushHostState(): void {
    const host = this.currentHost;
    this.pushWorkdirState(
      host,
      this.pushedRecentWorkdirs.get(host) ??
        this.configStore.getRecentWorkdirsForHost(host),
    );
    // 定时任务快照里的主机表也来自这里（本机 + WSL + SSH）：探测完成、连接被
    // 删/改之后必须整份重推，否则界面还拿着旧表去判「这条任务的位置还能不能用」。
    // 任务还没启动时它自己会 return。
    this.postScheduledTasks();
  }

  /**
   * 这台机器自己的最近打开目录（`~/.wave/recent-workdirs.json`，与远控 Web 页
   * 共用同一份）。问不到就返回 `undefined` —— 调用方保留本地缓存那份，而不是
   * 把列表清空（旧版机器没有这个方法）。
   */
  private async readRecentWorkdirsFromHost(
    host: string,
  ): Promise<string[] | undefined> {
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "getRecentWorkdirs",
        {},
      )) as { dirs?: unknown } | null;
      const dirs = result?.dirs;
      if (!Array.isArray(dirs)) return undefined;
      const list = dirs.filter((dir): dir is string => typeof dir === "string");
      // 机器那份是真相（含它自己的归一口径：工作树路径读出来就是仓库根），
      // 顺手把本地回退缓存对齐，避免主机再次不可达时显示一份过期的路径。
      this.configStore.setRecentWorkdirsForHost(host, list);
      return list;
    } catch {
      return undefined;
    }
  }

  /** 把用户选定的目录记到**那台机器**上；失败静默（记不住不影响开会话）。 */
  private async rememberWorkdirOnHost(
    host: string,
    dir: string,
  ): Promise<void> {
    try {
      await this.ensureClientFor(host);
      await this.utilityClientFor(host).request("rememberRecentWorkdir", {
        workdir: dir,
      });
    } catch {
      // 旧版机器没有这个方法；本地缓存那份仍然记着（见 activateWorkdir）。
    }
  }

  /**
   * 从最近打开列表里删掉一个目录（spec core/recent-workdirs.md 场景 6）。
   *
   * 必须**先落在那台机器上**：只删本地回退缓存的话，紧跟其后的
   * `sendWorkdirState` 重读机器那份就把条目带回来了——这正是「删不掉」。
   * 旧版机器没有 `forgetRecentWorkdir` 时降级为只清本地缓存（条目可能在下一次
   * 读取时重现，不报错）；主机不可达时按既有约束保留条目。
   */
  private async forgetRecentDir(host: string, dir: string): Promise<void> {
    try {
      await this.ensureClientFor(host);
      await this.utilityClientFor(host).request("forgetRecentWorkdir", {
        workdir: dir,
      });
    } catch (error) {
      if (error instanceof RemoteHostUnreachableError) {
        this.showToast({
          message: `无法连接主机 ${host}，最近目录已保留`,
          type: "error",
        });
        return;
      }
      // 旧版机器：没有这个方法，只能清本地那份。
    }
    // Picker-only hygiene: removing a recent dir never touches the
    // index-derived session tree (FR-006), so no refreshSessionTree here.
    this.configStore.removeRecentWorkdir({ host, path: dir });
    this.sendWorkdirState();
  }

  // ------------------------------------------------------------------
  // Client lifecycle (binary install → upgrade check → spawn → router)
  // ------------------------------------------------------------------

  private ensureClient(): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      // The bundled CLI (resources/wave-cli) is copied into ~/.wave/cli by the
      // host runtime on first use (no system Node/npm). Its wave-code version
      // is decoupled from the GUI version, so no version target is needed.
      let binaryPath: string;
      try {
        // The copy is content-compared, i.e. usually a no-op — the stage fires
        // only when it actually happens (first install / app upgrade), so a
        // cache hit never shows a "syncing" line (spec `ui/stdio-transport.md`
        // 场景 3).
        binaryPath = await ensureCliUpToDate(undefined, () =>
          this.reportStartupStage(LOCAL_HOST, "syncingCli"),
        );
      } catch (error) {
        this.showToast({
          message: `wave CLI 获取失败：${error instanceof Error ? error.message : String(error)}`,
          type: "error",
        });
        throw error;
      }

      // The CLI child is spawned with `{ ...process.env }` and every shell
      // command, MCP server and hook below it inherits that same environment —
      // so the login-shell probe has to have landed before the very first
      // spawn (spec `core/bash-tools.md`「登录 shell 环境注入」场景 1/2). It was
      // fired when the app became ready, so this await normally resolves
      // instantly; it is bounded by the SDK module's timeout + retry budget
      // and never rejects — a failure just logs once and the child starts with
      // the inherited environment (场景 3).
      await primeLoginShellEnv();

      const client = new StdioClient(binaryPath, ["--stdio"]);
      this.client = client;
      this.router = new NotificationRouter(client);
      this.router.registerGlobal("authUrl", (params) => {
        const p = params as { url?: string };
        if (p?.url) {
          void shell
            .openExternal(p.url)
            .catch((error) => this.reportExternalOpenFailure(error));
        }
      });
      this.registerHostGlobalHandlers(this.router, LOCAL_HOST);
      this.router.attach();
      client.onClosed((reason) => this.onLocalClientClosed(reason));
    })();

    this.initPromise.catch(() => {
      // Allow retry after a failed init.
      this.initPromise = null;
      this.client = null;
      this.router = null;
    });
    return this.initPromise;
  }

  /**
   * 本地 `wave --stdio` 退出了（崩溃、被 OOM 干掉、被用户 kill）。没有人在等
   * 它，所以不处理的话用户要等到下一次发消息才看到「发送消息失败」。
   *
   * 这里只做三件事：把本地主机的 agent 全部解绑（进程没了，它们也都没了）、把
   * 客户端三件套清掉 —— `initPromise = null` 正是既有那条懒重启路径的开关，下一次
   * 访问本地会话时 `ensureClient()` 会重新 spawn，不另造重启循环 —— 以及告诉用户
   * 发生了什么。stderr 尾巴只进日志：它可能很长（而且常常是 CLI 自己的堆栈），
   * toast 只留退出摘要。文案里不提「重启编辑器 / 重装 CLI」：本地进程由这个宿主
   * 自己重启，那两句话只在没有自动重启机制的 IDE 宿主里才对。
   */
  private onLocalClientClosed(reason: string): void {
    // 退出应用时 dispose() 会主动关掉子进程 —— 那不是意外退出，不该弹提示。
    if (this.disposed) return;
    hostLog.error("[DesktopHost] 本地 wave 进程已退出:", reason);
    this.dropHostAgents(LOCAL_HOST);
    this.initPromise = null;
    this.client = null;
    this.router = null;
    // 完整原因（含 stderr 尾巴）已经进日志；toast 只取退出摘要那份。
    const exit = /wave --stdio process exited \(([^)]*)\)/.exec(reason)?.[1];
    this.showToast({
      message: exit
        ? `wave 进程已退出（${exit}），重新打开该会话将自动重启`
        : "wave 进程已退出，重新打开该会话将自动重启",
      type: "error",
    });
  }

  /**
   * 订阅 CLI 侧的进程级事件：它们是这件事**只在这个进程里知道**、且早于任何会话
   * 绑定的，通知不带 sessionId，走全局处理器。
   *
   * - `startupStage`（spec ui/stdio-transport.md）：工具依赖下载与「正在启动
   *   会话…」；宿主管不了 CLI 报什么，只负责按主机归属到分屏。
   * - `hostNotice`（spec enterprise/server-managed-config.md「私有化未授权时给出
   *   一次性提示」以及登录过期、settings 解析失败）：三类提示共用这一条通道，各自
   *   都已由 SDK 去重，桌面端只再按文案去重一次（本地 / WSL / 远端各有自己的 CLI
   *   进程，同一句会被各报一次）。文案取 SDK 给的原文、不自造，也不按 kind 挑。
   */
  private registerHostGlobalHandlers(
    router: NotificationRouter,
    host: string,
  ): void {
    router.registerGlobal("startupStage", (params) => {
      const stage = (params as { stage?: string })?.stage;
      if (typeof stage !== "string") return;
      this.reportStartupStage(host, stage as StartupStage);
    });
    router.registerGlobal("hostNotice", (params) => {
      const p = params as { kind?: string; message?: string };
      const message = typeof p?.message === "string" ? p.message.trim() : "";
      if (!message) return;
      if (this.lastHostNoticeToast === message) return;
      this.lastHostNoticeToast = message;
      this.showToast({ message, type: "error" });
    });
  }

  /**
   * Ensure the shared stdio client for a host exists (local, WSL or remote).
   *
   * 连接收口就是这台主机阶段流的终点（spec ui/stdio-transport.md 场景 9）：所有
   * 等它的人（分支查询、目录浏览、恢复、起会话）都从这条 promise 上醒来，所以清
   * 文案也挂在这里，而不是每个调用点各清一次。**不改返还的 promise**：旁挂一个
   * then 去清，等它的人拿到的还是原来那条链（多包一层 async 会让紧随其后的代码
   * 多让出一个微任务，启动期的时序因此变过）。
   */
  private ensureClientFor(host: string): Promise<void> {
    const ready =
      host === LOCAL_HOST
        ? this.ensureClient()
        : (() => {
            const distro = parseWslHostId(host);
            return distro
              ? this.ensureWslClient(host, distro)
              : this.ensureRemoteHostClient(host);
          })();
    const settle = () => this.clearPaneStagesForHost(host);
    void ready.then(settle, settle);
    return ready;
  }

  /**
   * WSL distro host (spec: docs/specs/desktop/desktop-wsl.md). The distro lives
   * on this machine, so the transport is a plain stdio child spawned through
   * `wsl.exe` — no daemon, no `ssh -N -L` tunnel, and the distro's
   * `127.0.0.1` is already this machine's `localhost`. Everything above the
   * transport (JSON-RPC, notification routing, session index) is identical to
   * the ssh path, which is why the CLI provisioning below reuses
   * `ensureRemoteCliUpToDate` unchanged: only the process carrying the command
   * differs.
   *
   * The client entry lives in `remoteHosts` (keyed by host id) so `clientFor` /
   * `utilityClientFor` / `dispose` need no new branch. Closing it (distro shut
   * down with `wsl --shutdown`, machine sleep) drops the entry and the pool
   * agents bound to it — the next access respawns the distro's CLI and the
   * session is restored from its transcript, so nothing is ever deleted.
   */
  private ensureWslClient(host: string, distro: string): Promise<void> {
    const existing = this.remoteHosts.get(host);
    if (existing) return existing.initPromise;

    const entry: {
      client: JsonRpcClient | null;
      router: NotificationRouter | null;
      tunnel: ChildProcess | null;
      initPromise: Promise<void>;
    } = {
      client: null,
      router: null,
      tunnel: null,
      initPromise: Promise.resolve(),
    };
    this.remoteHosts.set(host, entry);

    entry.initPromise = (async () => {
      // 首次启动的进度文案（spec ui/stdio-transport.md 场景 1）：WSL 用发行版名，
      // 后面每个阻塞步骤各自报一次，界面上是一行向前推进的文案。
      this.reportStartupStage(host, "connecting", distro);
      await assertWslDistroReady(distro);
      this.reportStartupStage(host, "checkingEnvironment");
      const homeDir = await getRemoteHomeDir(host);
      // Same provisioning as an ssh host: the managed runtime is pushed in first
      // (the distro needs no Node.js of its own) and it is what runs the CLI.
      const { binaryPath, runtimePath } = await ensureRemoteCliUpToDate(
        host,
        loadBundledCliSource(),
        homeDir,
        (stage) => this.reportStartupStage(host, stage),
      );
      const spawnSpec = await buildWslCliSpawnSpec(
        distro,
        binaryPath,
        runtimePath,
      );
      // `shell: false`: wsl.exe takes the distro command as a plain argv array;
      // routing it through cmd.exe would re-split the quoted login-shell
      // command line.
      const client = new StdioClient(
        spawnSpec.file,
        spawnSpec.args,
        undefined,
        (line) => hostLog.warn("[wsl-stdio]", line),
        { shell: false },
      );
      const router = new NotificationRouter(client);
      router.registerGlobal("authUrl", (params) => {
        const p = params as { url?: string };
        // Same-machine: the callback server on the distro's 127.0.0.1 is
        // reachable as this machine's localhost, so the URL opens as-is — no
        // port forward (unlike the ssh path's handleRemoteAuthUrl).
        if (p?.url) {
          void shell
            .openExternal(p.url)
            .catch((error) => this.reportExternalOpenFailure(error));
        }
      });
      this.registerHostGlobalHandlers(router, host);
      router.attach();
      entry.client = client;
      entry.router = router;
      client.onClosed(() => this.onWslClientClosed(host, distro));
    })();

    entry.initPromise.catch(() => {
      // Allow retry after a failed init (distro started later, runtime download
      // failed, CLI push failed…).
      this.remoteHosts.delete(host);
    });
    return entry.initPromise;
  }

  /**
   * The distro's CLI child died. Unlike ssh there is nothing to redial — the
   * distro either runs or does not — so drop the entry (the next access
   * respawns) and release the agents bound to it. Sessions themselves are
   * untouched: their transcripts are on disk and the sidebar keeps showing
   * them (spec 场景 15).
   */
  private onWslClientClosed(host: string, distro: string): void {
    if (this.disposed) return;
    this.remoteHosts.delete(host);
    this.dropHostAgents(host);
    this.showToast({
      message: `WSL 发行版「${distro}」连接已断开，重新打开该会话将自动重连`,
    });
  }

  /**
   * Ensure the remote host's wave daemon is running, then attach to it through
   * a unix-socket ssh tunnel. The daemon is launched detached (nohup) and
   * survives this app's quit — pending approvals and running sessions live
   * there and are re-attached on the next launch. Failed init deletes the
   * entry so a later attempt can retry.
   */
  private ensureRemoteHostClient(host: string): Promise<void> {
    const existing = this.remoteHosts.get(host);
    if (existing) return existing.initPromise;

    const entry: {
      client: JsonRpcClient | null;
      router: NotificationRouter | null;
      tunnel: ChildProcess | null;
      initPromise: Promise<void>;
    } = {
      client: null,
      router: null,
      tunnel: null,
      initPromise: Promise.resolve(),
    };
    this.remoteHosts.set(host, entry);

    entry.initPromise = (async () => {
      // 首次启动的进度文案（spec ui/stdio-transport.md 场景 1）：ssh 链路每一步
      // 各自报一次，界面上就是动画下方那一行向前推进的文字。
      this.reportStartupStage(host, "connecting", host);
      // Remote hosts run THIS app's bundled CLI, pushed over ssh when stale
      // (spec: desktop-distribution.md 「CLI 版本保障」). The upgrade target is the
      // bundled CLI's own wave-code version — decoupled from the GUI version,
      // which may bump without a matching npm wave-code release.
      const daemonSocket = await ensureRemoteDaemon(
        host,
        loadBundledCliSource(),
        (msg) => this.showToast({ message: msg, type: "info" }),
        (stage) => this.reportStartupStage(host, stage),
      );
      const { client, tunnel } = await connectRemoteDaemon(host, daemonSocket);
      const router = new NotificationRouter(client);
      router.registerGlobal("authUrl", (params) => {
        const p = params as { url?: string };
        // The daemon's SSO callback server listens on the remote 127.0.0.1 —
        // forward the callback port to this machine's loopback before opening
        // the browser (spec: SSO 登录 scenario 8).
        if (p?.url) void this.handleRemoteAuthUrl(host, p.url);
      });
      this.registerHostGlobalHandlers(router, host);
      router.attach();
      entry.client = client;
      entry.router = router;
      entry.tunnel = tunnel;
      // The ssh tunnel dropped (network blip, host reboot) — the daemon keeps
      // running remotely, so release the local host entry + pool agents and
      // start the reconnect sequence, which re-attaches the sessions those
      // panes were showing (spec「SSH 远程会话断线自动重连」). Detach, never
      // destroy: the remote session must survive until the user deletes it
      // (真后台).
      client.onClosed(() => {
        this.remoteHosts.delete(host);
        tunnel.kill();
        // Collect the pane bindings BEFORE dropHostAgents unbinds them.
        const targets = this.collectReconnectTargets(host);
        this.dropHostAgents(host);
        this.beginHostReconnect(host, targets);
      });
    })();

    entry.initPromise.catch(() => {
      // Allow retry after a failed init.
      this.remoteHosts.delete(host);
    });
    return entry.initPromise;
  }

  /** Resolve the (client, router) pair for a host, throwing if not initialized. */
  private clientFor(host: string): {
    client: JsonRpcClient;
    router: NotificationRouter;
  } {
    if (host === LOCAL_HOST) {
      if (!this.client || !this.router)
        throw new Error("StdioClient not initialized");
      return { client: this.client, router: this.router };
    }
    const entry = this.remoteHosts.get(host);
    if (!entry?.client || !entry.router)
      throw new Error(`StdioClient not initialized for host ${host}`);
    return { client: entry.client, router: entry.router };
  }

  /** Utility (non-session-scoped) client for a host — auth, plugins, git RPCs. */
  private utilityClientFor(host: string): JsonRpcClient {
    return this.clientFor(host).client;
  }

  /**
   * 创作集的一套账号级 RPC 调用：把「CLI 侧返回 `{ ok: false }`」与「RPC 本身
   * 抛错」收敛成同一个结果形状，命令分支只负责把它翻译成一条 host→webview
   * 消息。`authRequired` / `notFound` 原样透传 —— 页面据此渲染「请先登录」与
   * 「该创作已被撤销」，而不是冒充空列表。
   */
  private async requestArtifact<T>(
    method: RequestMethod,
    params?: Record<string, unknown>,
  ): Promise<
    | { ok: true; data: T }
    | {
        ok: false;
        error: string;
        authRequired?: boolean;
        notFound?: boolean;
      }
  > {
    try {
      return (await this.utilityClientFor(this.currentHost).request(
        method,
        params,
      )) as
        | { ok: true; data: T }
        | {
            ok: false;
            error: string;
            authRequired?: boolean;
            notFound?: boolean;
          };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ------------------------------------------------------------------
  // Agent pool lifecycle (multi-session parallel, FR-031)
  // ------------------------------------------------------------------

  /**
   * Callback factory: builds a StdioAgent whose view callbacks are routed to
   * the pane currently bound to this agent. While the agent is unbound
   * (background session), its incremental events never reach the webview, so
   * sessions never cross-talk. Tree/index callbacks run unconditionally
   * because the sidebar is a global view reflecting all sessions.
   */
  private createAgent(opts: {
    host: string;
    workdir?: string;
    worktreeInfo?: WorktreeInfo;
  }): StdioAgent {
    const { client, router } = this.clientFor(opts.host);
    // The callbacks close over agentRef but only run after the constructor
    // returns, so the const binding is always initialized by call time.
    const paneIdOf = () => this.paneIdForAgent(agentRef);

    const callbacks: StdioAgentCallbacks = {
      // NOTE: no full-list push here either. `messagesChange` is a content-free
      // signal (no `messages` field, not on the message stream's beat) and the
      // host keeps no list at all (spec ui/message-rendering-system.md「宿主不
      // 保留消息内容，用的时候现取」). Every message callback below is a pure
      // forward: the payload it posts to the renderer is the one the SDK gave
      // it, nothing is appended, merged or truncated here — the renderer's
      // reducers do that with the same rules they always did. Full-list pushes
      // happen only through pushPaneSessionState (setInitialState, which pulls)
      // and pullAndPushMessages (updateMessages, the old-CLI compact fallback).
      onCompactBlockAdded: (content: string, message?: Message) => {
        const paneId = paneIdOf();
        // Compaction only folds the API context; the display stream just gained
        // the summary block, so append it like any other new message instead of
        // pulling and replacing the whole list. Hosts too old to carry the
        // message fall back to the pull.
        if (message) {
          this.noteContentReceived(agentRef);
          if (paneId)
            this.postMessage({ command: "appendMessage", paneId, message });
          return;
        }
        if (!paneId) return;
        void this.pullAndPushMessages(agentRef, paneId);
      },
      onCompactionStateChange: (isCompacting: boolean) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "compactionStateChange",
            isCompacting,
            paneId,
          });
      },
      onCompactionContentUpdate: (content: string) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "compactionContentUpdate",
            content,
            paneId,
          });
      },
      onPlanFileUpdated: (content: string) => {
        // Plan panel live refresh (spec: 计划文件更新后刷新计划面板) — the pane
        // updates only if it is already open on the webview side.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "planFileUpdated", content, paneId });
      },
      onUserMessageAdded: (message: Message) => {
        const firstContent = this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "appendMessage", paneId, message });
        if (firstContent && paneId) this.pushPanes();
        // FR-024 title: a brand-new session's summary has not been pulled yet,
        // so the title falls back to this message (the event carries it).
        this.ensureSessionRegistered(agentRef, message);
      },
      onAssistantMessageAdded: (message: Message) => {
        const firstContent = this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "appendMessage", paneId, message });
        if (firstContent && paneId) this.pushPanes();
      },
      onAssistantMessageDiscarded: (messageId: string) => {
        // The streamed attempt died mid-body and was re-issued without
        // streaming (spec: 流式响应正文中途断连时降级为非流式重发). The renderer
        // drops its half message; the next pull simply will not contain it.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "discardMessage", paneId, messageId });
      },
      onAssistantContentUpdated: (params) => {
        // 流式增量也是进展（spec desktop-keep-awake 故事 2 场景 5）：一个连续
        // 输出很久、期间既没有新消息也没有工具块的回合不该被判停滞。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.throttledStreamingContentUpdate(
            paneId,
            params.messageId,
            params.chunk,
            params.stage,
          );
      },
      onAssistantReasoningUpdated: (params) => {
        // Reasoning block timestamps come from the SDK notification; the host
        // no longer synthesizes startTime/endTime (spec 场景 10 — it does not
        // merge deltas any more).
        // 长时间思考同样是在干活（与正文增量同一判据）。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.throttledStreamingReasoningUpdate(
            paneId,
            params.messageId,
            params.chunk,
            params.stage,
          );
      },
      onToolBlockUpdated: (params) => {
        // 工具执行也是进展（spec desktop-keep-awake 故事 2 场景 5）：一个只调
        // 工具、不产新消息的长回合同样不该被判停滞。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateToolBlock", paneId, params });
      },
      onNoticeAdded: ({ level, content, scope }) => {
        // `updateNoticeBlock` carries the level and the text only; the renderer
        // places the block (APPEND_NOTICE_BLOCK: onto the last message if it is
        // an assistant one, otherwise a new assistant message below the latest
        // user message). Same rule this host used to apply to its own copy,
        // and the rule VS Code / JetBrains have always relied on.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "updateNoticeBlock",
            paneId,
            level,
            content,
          });
        // An error notice scoped to the turn = this turn ended in that error;
        // remember it so the turn-end system notification says so instead of
        // 已完成 (spec desktop-notifications.md 故事 2 场景 3). An error notice
        // with no scope / `scope: "event"` is non-blocking — a hook or a
        // compaction failed and the turn ran on — so it must not. Recorded
        // regardless of pane / window state — the window probe is read when
        // the turn ends.
        if (level === "error" && scope === "turn")
          this.erroredTurnAgents.add(agentRef);
      },
      onTasksChange: (tasks: Task[]) => {
        const paneId = paneIdOf();
        if (paneId) this.postMessage({ command: "updateTasks", paneId, tasks });
      },
      onBackgroundTasksChange: (tasks: BackgroundTaskSummary[]) => {
        // 后台任务在跑 = 无人操作也能自行继续：宽限可以顺延、停滞判定放宽
        // （spec desktop-keep-awake 故事 2 场景 3/5）。与有没有 pane 无关，但
        // 只算本机的会话（远端执行不算，故事 2 场景 9），且按会话记来源——
        // 这份列表只含这个会话的任务。
        const hasRunningBackgroundWork = tasks.some(
          (task) => task.status === "running",
        );
        if (this.isLocalWorkAgent(agentRef)) {
          this.keepAwake.setBackgroundWork(
            this.keepAwakeKeyFor(agentRef),
            hasRunningBackgroundWork,
          );
        }
        // 侧栏蓝点（spec desktop-sessions.md 场景 26）：**只在翻转时**重推会话树。
        // 这份回调在任务每次产出输出时都会来，无条件刷新会让整棵树跟着 stdout 抖。
        // 放在 pane 判断之前：没有 pane 的会话正是蓝点最该出现的那些。
        if (
          this.backgroundWorkAgents.has(agentRef) !== hasRunningBackgroundWork
        ) {
          if (hasRunningBackgroundWork) this.backgroundWorkAgents.add(agentRef);
          else this.backgroundWorkAgents.delete(agentRef);
          this.refreshSessionTree();
        }
        const paneId = paneIdOf();
        if (!paneId) return;
        this.postMessage({ command: "updateBackgroundTasks", paneId, tasks });
        void this.refreshWorkflowRuns(paneId);
      },
      onSessionIdChange: (sessionId: string) => {
        this.rekeyAgent(agentRef, sessionId);
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "updateCurrentSession",
            paneId,
            session: {
              id: sessionId,
              sessionType: "main",
              workdir: this.sessionRootOf(agentRef),
              lastActiveAt: new Date(),
              latestTotalTokens: agentRef.latestTotalTokens ?? 0,
              firstMessage:
                this.configStore
                  .getSessionIndex()
                  .find((e) => e.sessionId === sessionId)?.title || undefined,
              ...(this.folderMissingFor(
                this.hostForAgent(agentRef),
                this.sessionRootOf(agentRef),
              ) === true
                ? { folderMissing: true }
                : {}),
            } as SessionMetadata,
          });
          this.pushPanes();
        }
        // sessionId 换新后仍是空会话（无消息）时不进索引（否则侧边栏出现空
        // 标题条目）；与品牌新会话一致，待首条用户消息时由 ensureSessionRegistered
        // 登记。判据是「这条 agent 收到过消息事件」，不是数组长度（宿主不留消息）。
        if (this.everReceivedMessage.has(agentRef)) {
          this.registerSessionInIndex(agentRef, sessionId);
          this.refreshSessionTree();
        }
      },
      onPermissionModeChange: (mode: PermissionMode) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updatePermissionMode", paneId, mode });
      },
      onWorkdirChange: (workdir: string) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateWorkdir", paneId, workdir });
      },
      onWorkspaceRootChange: () => {
        // EnterWorktree / ExitWorktree: the session now works in another
        // working tree, so the panes' `workspaceRoot` (file tree root, diff
        // panel, `@` search) has to be re-pushed. A bash `cd` never lands here.
        this.pushPanes();
      },
      onLoadingChange: (loading: boolean) => {
        // A turn edge is when the worktree goes dirty (the agent's edits land
        // during `loading`), so it is where the memoised diff replies stop
        // being trustworthy. The rail card and the panel both re-ask after this
        // edge; without the drop they would render the pre-turn file list.
        this.workspaceDiffMemo.clear();
        // StdioAgent already wrote isStreaming on the agent; refresh the sidebar
        // running-dot for every session, not just the visible ones.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: loading ? "startStreaming" : "endStreaming",
            paneId,
          });
        if (loading) {
          // A new turn starts — any earlier abort marker is stale (the user may
          // have aborted the previous turn, then sent a fresh prompt), and so
          // is an earlier turn's error notice.
          this.userAbortedAgents.delete(agentRef);
          this.erroredTurnAgents.delete(agentRef);
          this.streamedAgents.add(agentRef);
          // Activity supersedes an unread-completion dot: the session is no
          // longer "completed & unviewed", it is producing again.
          this.newCompletedAgents.delete(agentRef);
          // 回合开始 = 这个会话在工作（spec desktop-keep-awake 故事 2 场景 1）。
          if (this.isLocalWorkAgent(agentRef)) {
            this.keepAwake.setSessionWorking(
              this.keepAwakeKeyFor(agentRef),
              true,
            );
          }
        } else {
          this.touchSessionInIndex(agentRef);
          // Whether this turn ended in an error — consumed here, alongside the
          // two markers below (one reading per loading:false).
          const erroredTurn = this.erroredTurnAgents.delete(agentRef);
          // A real background turn finished on its own — flag it unread for the
          // sidebar「已完成未读」green dot. Only for sessions shown in no pane (a
          // session displayed in a pane, focused or not, is directly visible)
          // and never an aborted one (spec「后台会话确认提醒」). 2026-09-10 拍板：
          // 已完成不再弹 toast，侧边栏绿点是唯一提醒通道。A loading:false
          // without a preceding loading:true is not a turn finishing: restore
          // re-attach replays the settled loading state as a snapshot, so
          // clicking a historical session must not light the dot.
          const aborted = this.userAbortedAgents.delete(agentRef);
          const finishedTurn = this.streamedAgents.delete(agentRef);
          // 只有真的跑过回合才算「工作结束」：restore 重放会把已 settled 的
          // loading:false 再放一次，那不是一次工作结束（与上面绿点同一判据）。
          // 结束后不是立刻放开休眠——KeepAwakeService 自己走 30 秒宽限。
          if (finishedTurn && this.isLocalWorkAgent(agentRef)) {
            this.keepAwake.setSessionWorking(
              this.keepAwakeKeyFor(agentRef),
              false,
            );
          }
          if (!paneId && !aborted && finishedTurn && agentRef.sessionId) {
            this.newCompletedAgents.add(agentRef);
          }
          // 系统通知（spec desktop-notifications.md 故事 2）：一个回合真的结束
          // 了（loading:true 观察过，不是 restore 重放的快照）、不是用户亲手停
          // 的（场景 2），窗口不在眼前时叫一声。与上面的绿点是两条独立通道：
          // 绿点只给没有 pane 的会话、且窗口在眼前才看得见；通知不分有没有
          // pane（分屏里的会话用户也看不见了）、窗口在眼前时 service 自己判
          // 「不发」（场景 4）。该会话还有待确认请求时让路 —— 模型在等人点头，
          // 确认通知已经挂在屏幕上，不能被「已完成」顶掉（场景 5）。
          if (
            finishedTurn &&
            !aborted &&
            agentRef.sessionId &&
            !this.disposed &&
            ![...this.pendingConfirmations.values()].some(
              (p) => p.agent === agentRef,
            )
          ) {
            const host = this.hostForAgent(agentRef);
            const sessionId = agentRef.sessionId;
            this.notifications.notifyTurnEnd({
              session: { host, sessionId },
              title: this.notificationTitleFor(agentRef),
              body: erroredTurn ? "任务出错，需要你查看" : "已完成",
              onClick: () => {
                void this.focusSessionFromToast(host, sessionId);
              },
            });
          }
        }
        this.refreshSessionTree();
      },
      onContextUsage: (usage: ContextUsage) => {
        // Cache before the pane check: the replay that follows a session
        // restore typically lands while the agent is still mid-restore — not
        // yet bound to any pane (runPaneRestore restores, then activates) — so
        // forwarding alone would drop it. activateAgentInPane replays the cache
        // once the pane binds (spec「上下文用量指示器」场景 6: the ring shows the
        // session's usage right after the switch, no need to wait for a turn).
        this.contextUsageByAgent.set(agentRef, usage);
        const paneId = paneIdOf();
        // 整份转发（percent + tokens + window）：环只读 percent、上下文卡三样全读，
        // 两边都是同一个对象，不存在「卡里的 tokens 比百分比晚一轮」。
        if (paneId)
          this.postMessage({ command: "contextUsage", paneId, ...usage });
      },
      onCommandRunningChange: (running: boolean) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "updateCommandRunning",
            paneId,
            running,
          });
      },
      onQueuedMessagesChange: (messages: QueuedMessage[]) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateQueue", paneId, queue: messages });
      },
      onMcpServersChange: (servers: McpServerStatus[]) => {
        const paneId = paneIdOf();
        // 归属会话取自**推这份状态的 agent**，不是当前 pane 的那一条：切会话的瞬间
        // 两者可能不是同一个，按 pane 现取会把旧 agent 的状态记到新会话头上（spec
        // desktop/desktop-session-rail.md 场景 27–29）。
        const sessionId = agentRef.sessionId;
        if (paneId)
          this.postMessage({
            command: "mcpServersUpdate",
            paneId,
            ...(sessionId ? { sessionId } : {}),
            servers,
          });
      },
      onModPanelUpdate: (payload: ModPanelUpdatePayload) => {
        // 插件 mod 面板的**元信息**（spec ecosystem/plugin-mods.md「架构约束」）：
        // 不带树。`stale` 表示这个 pane 的树过期了，webview 收到后自己发
        // `modPanelRender` 来要 —— 宿主不缓存树，也不主动推。
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModPanelUpdate",
            paneId,
            payload,
          });
        }
      },
      // 状态行与短暂提示（spec「状态带、状态行与提示」）：只推不拉，不产生树、
      // 不进对话上下文，webview 收到就画。
      onModStatus: (payload: ModStatusPayload) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({ command: "desktopModStatus", paneId, payload });
        }
      },
      onModToast: (payload: ModToastPayload) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({ command: "desktopModToast", paneId, payload });
        }
      },
      // 唯一一条「mod 提问、界面作答」的通道（spec「把草稿填进输入框」）：
      // 填输入框的是 webview，所以这里只把请求转下去，回执走
      // `modPromptFillResult` 命令（见 handleMessage）。
      onModPromptFill: (payload: ModPromptFillRequest) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModPromptFill",
            paneId,
            payload,
          });
        }
      },
      // `$.prompt.suggest`（spec「输入框里的建议与焦点」）：与 fill 同一条往返，
      // 摆没摆上由输入框说了算，回执走 `modPromptSuggestResult`。
      onModPromptSuggest: (payload: ModPromptSuggestRequest) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModPromptSuggest",
            paneId,
            payload,
          });
        }
      },
      // `$.prompt.read`（spec「输入框里现在有什么」）：同一条往返的另一头 ——
      // 输入框的内容只有 webview 知道，回执走 `modPromptReadResult`。
      onModPromptRead: (payload: ModPromptReadRequest) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModPromptRead",
            paneId,
            payload,
          });
        }
      },
      // `$.ui.copy`（spec「剪贴板」）：剪贴板在渲染进程手里，回执走
      // `modCopyResult`。没有 pane 就等于没人接 —— Agent 那边按 `no-surface` 收口。
      onModCopy: (payload: ModCopyRequest) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModCopy",
            paneId,
            payload,
          });
        }
      },
      // 工具行下面那一行（spec「工具行下面的一行」）：只推不拉，与状态行同一
      // 条纪律 —— 没有绑定 pane 就没人看，直接不发。
      onModNotice: (payload: ModNoticePayload) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "desktopModNotice",
            paneId,
            payload,
          });
        }
      },
      onQuotaHeaders: (headers: Record<string, string>) => {
        // 账户卡片的主刷新源：每次模型调用响应都带当时的额度读数
        // (spec desktop-account「用量刷新时机」)。只在出现这批头时触发，
        // 没有头的部署（私有化 / 自定义网关）在这里完全静默。
        this.applyQuotaHeaders(this.hostForAgent(agentRef), headers);
      },
      onNotificationMessageAdded: (params) => {
        // The notification itself is filtered out of the rendered stream (role
        // user + isMeta, spec background-task-notification 场景 6); the renderer
        // still needs it on its list because it moves the "last message" the
        // error block attaches to. Mark the session as having content even
        // while no pane is bound — that is a state flag, not message content.
        const message = params.message;
        if (message) this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId && message) {
          this.postMessage({
            command: "appendMessage",
            paneId,
            message,
          });
        }
      },
      onPermissionRequest: (requestId, context) => {
        void this.handleToolPermissionRequest(
          agentRef,
          context,
          requestId,
        ).then((decision) => {
          // `undefined` = 别处（手机那页）答完了：那一条 `permissionResponse`
          // 已经由答话方发过，这里再发一次只会是一条 requestId 已消失的帧。
          if (decision) agentRef.sendPermissionResponse(requestId, decision);
        });
      },
      // 同一条请求被别处答掉（spec ui/confirm-ui.md「同一条审批只有一份」）：
      // 撤掉本端那片卡，否则手机上答完几条、回到桌面端就压着几张已经答过的卡。
      onPermissionResolved: (requestId) => {
        this.handlePermissionResolved(requestId);
      },
      onBtwContent: (params) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "btwStream",
            paneId,
            question: params.question,
            requestId: params.requestId,
            content: params.content,
            type: params.type,
          });
        }
      },
    };

    const agentRef = new StdioAgent(client, router, callbacks);
    this.agentHosts.set(agentRef, opts.host);
    if (opts.worktreeInfo)
      this.agentWorktreeInfo.set(agentRef, opts.worktreeInfo);
    return agentRef;
  }

  /** Create + initialize a fresh agent and register it in the pool. */
  private async spawnAgent(opts: {
    host?: string;
    workdir?: string;
    worktreeInfo?: WorktreeInfo;
    worktreeName?: string;
    isNewWorktree?: boolean;
    sessionId?: string;
  }): Promise<StdioAgent> {
    const host = opts.host ?? LOCAL_HOST;
    await this.ensureClientFor(host);
    const agent = this.createAgent({ ...opts, host });
    await agent.initialize({
      workdir: opts.workdir,
      // Restoring an existing session (e.g. re-attaching to a remote daemon
      // session): the daemon reuses the live agent instead of forking a second
      // one writing to the same transcript. Fresh sessions omit the field.
      ...(opts.sessionId ? { restoreSessionId: opts.sessionId } : {}),
      worktreeName: opts.worktreeName,
      isNewWorktree: opts.isNewWorktree,
      // Whatever child this lands in (a local `wave --stdio` or a remote
      // daemon over the tunnel), the front end asking for the session is this
      // desktop window.
      entrypoint: "desktop",
    });
    if (agent.sessionId) {
      this.agents.set(this.agentKey(host, agent.sessionId), agent);
    }
    return agent;
  }

  /**
   * Does this agent serve a conversation that has content? The host holds no
   * message list to measure (spec ui/message-rendering-system.md「宿主不保留
   * 消息内容，用的时候现取」), so the three cheap state signals stand in:
   *
   * - `everReceivedMessage` — it delivered at least one message event, so it is
   *   a real conversation even if the list it would pull is empty right now
   *   (just compacted, or the host simply has not pulled yet);
   * - `isStreaming` — a turn is in flight;
   * - a session index entry — the sidebar can bring it back, so it is never
   *   scaffolding (this is what covers a restored session: it has content in
   *   its transcript but has delivered no event yet).
   */
  /**
   * Mark the agent as having produced content and answer "was this the first
   * time?". `hasMessageContent` is what the renderer receives as
   * `desktopPanes[].hasContent`, so the first flip has to be pushed — otherwise
   * a session created in this run keeps the stale `false` from its spawn, and a
   * later `/rewind` back to the first message (empty list) would still look like
   * a brand-new session there.
   */
  private noteContentReceived(agent: StdioAgent): boolean {
    const first = !this.everReceivedMessage.has(agent);
    this.everReceivedMessage.add(agent);
    // 有新内容 = 这个会话在推进，不是卡住了（spec desktop-keep-awake 故事 2
    // 场景 5 的停滞判定从这里算）。
    this.noteLocalProgress(agent);
    return first;
  }

  private hasMessageContent(agent: StdioAgent): boolean {
    if (agent.isStreaming) return true;
    if (this.everReceivedMessage.has(agent)) return true;
    const sessionId = agent.sessionId;
    if (!sessionId) return false;
    return this.configStore
      .getSessionIndex()
      .some((e) => e.sessionId === sessionId);
  }

  /**
   * A content-less, non-streaming agent is new-session scaffolding: no session
   * index entry, so the sidebar can never bring it back. Such agents must be
   * destroyed when their pane releases them, or the pool accumulates orphans.
   *
   * The empty case is NOT "the list is empty" — a background conversation that
   * never delivered an event while off-screen has an empty *view* but is still
   * a live conversation (`hasMessageContent`). Treating the two the same would
   * delete a live session on the next rebind.
   */
  private isBlankAgent(agent: StdioAgent): boolean {
    return !this.hasMessageContent(agent);
  }

  /** Bind an agent to a pane (replacing whatever it showed) and focus the pane. */
  private bindAgentToPane(paneId: string, agent: StdioAgent | null): void {
    const pane = this.panes.find((p) => p.paneId === paneId);
    if (!pane) return;
    // Panel groups follow the session, so the outgoing session's PTY dies with
    // the switch — the webview respawns one when the incoming session's group
    // has the terminal checked. A same-agent rebind keeps it alive.
    if (pane.agent !== agent) {
      this.terminalManager.killForPane(paneId);
      // The cached workflow runs belong to the outgoing session — drop them so
      // the incoming session never flashes a stale list.
      this.workflowRuns.delete(paneId);
      // The reported volume belongs to the outgoing session too.
      this.reportedMessageStats.delete(paneId);
    }
    const outgoing = pane.agent;
    this.clearThrottleState(paneId);
    pane.agent = agent;
    this.focusedPaneId = paneId;
    if (agent) {
      // The session is now displayed in a pane — its unread-completion dot is
      // cleared for real (not merely hidden by the webview's current/visible
      // filter), so switching away later does not re-light it without a fresh
      // completion.
      this.newCompletedAgents.delete(agent);
    }
    // The pane may now run on a different host — the sidebar account card
    // follows the focused pane's host (spec 场景 8).
    this.syncAccountCard();
    // Replacing or releasing a blank agent (worktree/workdir/host switch)
    // would otherwise leak it in the pool until the app quits. A real
    // conversation keeps streaming in the background; nothing to drop here —
    // the host never held its messages.
    if (outgoing && outgoing !== agent && this.isBlankAgent(outgoing)) {
      void this.discardAgent(outgoing);
    }
  }

  /**
   * 把「会话建起来之前选过的档位」落到刚绑上来的会话上，并清掉这份记账。
   *
   * 只给**新会话**用：恢复出来的会话的档位来源是它自己的（CLI 选项 > 配置默认
   * 档），不该被空白态里的选择覆盖，所以有内容的会话直接放弃这次补写。
   */
  private async applyPendingPermissionMode(
    paneId: string,
    agent: StdioAgent,
  ): Promise<void> {
    const mode = this.pendingPermissionModes.get(paneId);
    if (!mode) return;
    this.pendingPermissionModes.delete(paneId);
    if (this.hasMessageContent(agent)) return;
    try {
      await agent.setPermissionMode(mode);
    } catch (error) {
      // 会话已经能用，只是档位没设上：如实提示，别把绑定一起搞失败
      // （agent 自己的 `permissionModeChange` 会让界面回到真实档位）。
      this.pushSystemMessage(`设置权限模式失败: ${error}`, paneId);
    }
  }

  /** Point a pane at an agent: sync workdir context, refresh sidebar, push its state. */
  private async activateAgentInPane(
    paneId: string,
    agent: StdioAgent,
  ): Promise<void> {
    // Any fresh activation supersedes an in-flight restore for this pane — the
    // restore's token check later discards its half-spawned agent.
    this.pendingRestores.delete(paneId);
    this.bindAgentToPane(paneId, agent);
    // 用户在会话建起来之前选过的档位在这里补上（见 pendingPermissionModes）：
    // 那条 `setPermissionMode` 当时没有 agent 可写，只剩这份记账。
    await this.applyPendingPermissionMode(paneId, agent);
    this.hostState.set(paneId, this.hostForAgent(agent));
    const dir = agent.currentWorkdir;
    if (dir && dir !== this.workdir) {
      // this.workdir follows the focused pane's real cwd (used by the file
      // list / diff / terminal panels). It is NOT the source for new-session
      // spawn cwd — that comes exclusively from the user's recents (see
      // handleNewSession). Session activation must never write recents: the
      // list reflects only directories the user deliberately opened, so a
      // session whose cwd drifted into a worktree path (e.g. bash cd) can't
      // pollute it. See desktop-sessions.md「会话管理」scenario 9.
      this.workdir = dir;
    }
    this.sendWorkdirState();
    this.refreshSessionTree();
    this.pushPanes();
    await this.pushPaneSessionState(paneId);
    // Replay the session's last known usage now that this pane shows the agent.
    // Without it the webview — which clears the ring on every conversation
    // switch to stay isolated (ChatApp usage-session effect) — stays empty
    // until the next turn reports fresh tokens. The cache covers both switch
    // paths: a pool-resident agent re-activated in place (no CLI round trip
    // fires a usage push at all) and a mid-restore replay that arrived before
    // the pane bound (spec「上下文用量指示器」场景 6). Must follow
    // pushPaneSessionState so the setInitialState lands first and the push is
    // attributed to the incoming session.
    const usage = this.contextUsageByAgent.get(agent);
    if (usage !== undefined) {
      this.postMessage({ command: "contextUsage", paneId, ...usage });
    }
    this.postMessage({ command: "scrollToBottom", paneId });
    this.postMessage({ command: "focusInput", paneId });
  }

  // -- 窗口变窄时分屏让位（spec desktop-split-pane.md「窗口变窄时分屏让位」） ----

  /** 此刻真正占着布局的分屏（被收起的不算）。 */
  private visiblePanes(): Pane[] {
    return this.panes.filter((p) => p.parked !== true);
  }

  /**
   * 一行能并排放几个分屏：聊天区宽度（窗口内容宽 − 侧边栏 − 预览面板）按最小宽度
   * 360px 取整，至少 1 个（最后一个分屏不能被收成 0 个）。
   *
   * 与 canAddPane 同一个口径；侧边栏收起时这里仍按 240px 扣，偏保守（既有行为）。
   */
  private paneColumnCapacity(): number {
    if (!this.mainWindow) return Number.POSITIVE_INFINITY;
    const [windowWidth] = this.mainWindow.getContentSize();
    if (!windowWidth) return Number.POSITIVE_INFINITY;
    const chatArea = windowWidth - SIDEBAR_WIDTH_PX - this.previewWidthPx;
    return Math.max(
      1,
      Math.floor((chatArea + WIDTH_EPSILON) / MIN_PANE_WIDTH_PX),
    );
  }

  /**
   * 按当前窗口尺寸重排可见分屏：放不下的从所在行右端收起，放得下的放回来。
   * 返回这次被放回来的分屏 —— 它们的 ChatApp 在收起期间已卸载，要重新推一次
   * 会话快照（转录 / 草稿 / 排队消息）才能显示。
   *
   * `park: false` 只放回、不收起：插入与移动是用户的显式动作，不做宽度拒绝
   * （行内容量不足时横向滚动，见 insertNewPane / handleMovePane），只有窗口或
   * 内容区尺寸变化才允许把放不下的分屏收起来。
   */
  private applyPaneFits(park: boolean): {
    changed: boolean;
    restored: string[];
  } {
    const columns = this.paneColumnCapacity();
    const rows = this.canSplitRows() ? 2 : 1;
    const used = [0, 0];
    const restored: string[] = [];
    let changed = false;
    for (const pane of this.panes) {
      const row = pane.row ?? 0;
      const fits = row < rows && used[row] < columns;
      if (fits) used[row] += 1;
      const shouldPark = !fits;
      const wasParked = pane.parked === true;
      if (wasParked === shouldPark) continue;
      // 只放回，不收起的调用方：跳过「该收起」的分屏。
      if (shouldPark && !park) continue;
      pane.parked = shouldPark ? true : undefined;
      changed = true;
      if (wasParked) restored.push(pane.paneId);
    }
    return { changed, restored };
  }

  /** 尺寸变化后把布局对齐到新尺寸，并把被收起的会话重新推给渲染端。 */
  private reflowPanes(): void {
    const { changed, restored } = this.applyPaneFits(true);
    if (!changed) return;
    // 焦点不能停在被收起的分屏上（场景 3）。
    this.keepFocusOnVisiblePane();
    this.pushPanes();
    this.emitPanelState();
    this.reseedPanes(restored);
  }

  /**
   * 关闭 / 挪动分屏后把腾出来的位置还给被收起的分屏（只放回、不收起）。
   */
  private restoreParkedPanes(): void {
    const { changed, restored } = this.applyPaneFits(false);
    if (!changed) return;
    this.reseedPanes(restored);
  }

  /**
   * 焦点所在分屏被收起时，把焦点交给仍可见的分屏：优先它左边那个，没有就取
   * 第一个可见分屏。
   */
  private keepFocusOnVisiblePane(): void {
    if (this.visiblePanes().some((p) => p.paneId === this.focusedPaneId))
      return;
    const index = this.panes.findIndex((p) => p.paneId === this.focusedPaneId);
    const left = this.panes
      .slice(0, Math.max(0, index))
      .filter((p) => p.parked !== true);
    const next = left[left.length - 1] ?? this.visiblePanes()[0];
    if (!next) return;
    this.focusedPaneId = next.paneId;
    const dir = next.agent?.currentWorkdir;
    if (dir) this.workdir = dir;
    this.sendWorkdirState();
  }

  /**
   * 被收起过又重新显示的分屏：ChatApp 是重挂载的，宿主不下发就一直是空会话
   * （spec desktop-split-pane.md 场景 2）。用法量指示同样按缓存补一次。
   */
  private reseedPanes(paneIds: string[]): void {
    for (const paneId of paneIds) {
      const agent = this.agentForPane(paneId);
      const usage = agent ? this.contextUsageByAgent.get(agent) : undefined;
      void this.pushPaneSessionState(paneId).then(() => {
        if (usage === undefined) return;
        this.postMessage({ command: "contextUsage", paneId, ...usage });
      });
    }
  }

  /**
   * 一条会话只在一个分屏显示：被收起的分屏不算「看得见」，它上面的绑定在这里
   * 解掉，好让会话落到用户真正看得见的分屏里（场景 7）。不动焦点、不销毁
   * agent —— 会话继续在后台跑。
   */
  private releaseParkedBinding(sessionId: string): void {
    for (const pane of this.panes) {
      if (pane.parked !== true || pane.agent?.sessionId !== sessionId) continue;
      this.terminalManager.killForPane(pane.paneId);
      this.clearThrottleState(pane.paneId);
      this.workflowRuns.delete(pane.paneId);
      this.reportedMessageStats.delete(pane.paneId);
      pane.agent = null;
    }
  }

  /** Push the pane layout (rows, order, session bindings, widths, focus) to the webview. */
  private pushPanes(): void {
    // 被收起的分屏不占可见布局，所以宽度要按**各自可见行**重新归一化——行里剩下
    // 的分屏才会铺满整行；被收起那些的原比例留在宿主的 `width` 里，放回时原样
    // 还原（spec desktop-split-pane.md「窗口变窄时分屏让位」场景 1/2）。
    const visibleWidthSums = [0, 0];
    for (const pane of this.panes) {
      if (pane.parked === true) continue;
      visibleWidthSums[pane.row ?? 0] += pane.width ?? 0;
    }
    this.postMessage({
      command: "desktopPanes",
      panes: this.panes.map((p) => {
        const host = p.agent
          ? this.hostForAgent(p.agent)
          : (this.hostState.get(p.paneId) ?? LOCAL_HOST);
        const rowWidthSum = visibleWidthSums[p.row ?? 0];
        // 收起的分屏原样带上它收起前的比例（渲染端不渲染它，但契约说的是
        // 「收起前的比例」，除以可见行和会把它算成 1）。
        const width =
          p.parked !== true && p.width != null && rowWidthSum > WIDTH_EPSILON
            ? p.width / rowWidthSum
            : p.width;
        return {
          paneId: p.paneId,
          sessionId: p.agent?.sessionId,
          host,
          // Display form of the same host (WSL distros read as「Ubuntu (WSL)」,
          // a deleted connection is marked as such). Shipped alongside the raw
          // id so the renderer never has to parse one.
          hostLabel: this.displayLabelForHost(host),
          width,
          row: p.row ?? 0,
          // 让位收起（不是用户关闭）：渲染端不渲染它，宿主变宽时自动放回。
          parked: p.parked === true ? true : undefined,
          // 「这条会话有没有产生过消息」的唯一权威口径：渲染端据此区分「新会话」与
          // 「被 /rewind 打回第一条（或 /clear）后列表为空的老会话」——后者不能再走
          // 新会话规则（建 worktree、另开会话），见 `hasMessageContent`。
          hasContent: p.agent ? this.hasMessageContent(p.agent) : false,
          // 文件面板目录树的根、差异面板与 `@` 搜索的锚点：会话的工作根 ——
          // 起点是会话目录，agent 用 EnterWorktree/ExitWorktree 切工作树时随之
          // 切换，但 bash `cd` 不改变它（见 rules/workdir.md）。
          sessionCwd: p.agent ? this.sessionRootOf(p.agent) : undefined,
          workspaceRoot: p.agent ? this.workspaceRootOf(p.agent) : undefined,
          // 起点本身是工作树时（勾 worktree 新建 / 恢复的会话，CLI 起手就在工作树
          // 里）它 fork 出来的主仓：环境卡靠它认「起点目录」，否则会把工作树自己
          // 当成起点、工作树行整行不出现（spec desktop-session-rail.md 场景 39）。
          repoRoot: p.agent?.sessionRepoRoot,
        };
      }),
      // 行高只在可见布局真的有第二行时下发：整行被收起时界面只剩一行，
      // 行高比例留在宿主里等它放回来。
      rowHeights:
        this.topRowHeight != null &&
        this.visiblePanes().some((p) => p.row === 1)
          ? [this.topRowHeight, 1 - this.topRowHeight]
          : undefined,
      focusedPaneId: this.focusedPaneId,
    });
    this.emitMenuState();
  }

  /** Menu enablement — index.ts reflects this in the application menu. */
  private emitMenuState(): void {
    this.onMenuStateChange?.({
      // 新对话 is always available (like the sidebar button) — a streaming
      // session keeps generating in the background while the pane switches.
      canNewSession: true,
      // Multiple panes: close removes one. Sole pane: close resets it, which
      // is only meaningful while it still shows a session.
      canClosePane:
        this.visiblePanes().length > 1 || this.visiblePanes()[0]?.agent != null,
    });
  }

  /** Focus a pane: it becomes the target for sidebar clicks and 新对话. */
  private handleFocusPane(paneId: string): void {
    // 被让位收起的分屏看不见，也不能成为焦点（专题：桌面端分屏「窗口变窄时
    // 分屏让位」场景 3）。
    if (!this.visiblePanes().some((p) => p.paneId === paneId)) return;
    if (this.focusedPaneId === paneId) return;
    this.focusedPaneId = paneId;
    const dir = this.activeAgent?.currentWorkdir;
    if (dir) this.workdir = dir;
    // Always push: switching panes may also switch the pane's host, and the
    // workdir picker must reflect the newly focused pane's recents.
    this.sendWorkdirState();
    this.pushPanes();
    this.emitPanelState();
    // The newly focused pane may run on a different host — re-query that
    // host's auth status so the sidebar 更多 menu's 登录/退出登录 entry shows
    // the new host's state, not the previous pane's cached value (spec SSO
    // scenario 6). Same pattern as handleSelectHost.
    const host = this.hostForPane(paneId);
    this.ensureClientFor(host)
      .then(() => this.refreshAuthStatus(host))
      .catch((error) => {
        this.showToast({
          message: `连接主机 ${host} 失败：${error instanceof Error ? error.message : String(error)}`,
          type: "error",
        });
      });
  }

  /**
   * Open a session in a new pane (the session row's 并排打开 menu item, or a
   * sidebar drag-drop). A session already visible in a pane focuses that pane
   * instead of duplicating it. Pane placement/overflow rules live in
   * insertNewPane; a drag drop passes an explicit target row/position and is
   * always honored — the row scrolls horizontally below the min width, same
   * as pane moves.
   */
  private async handleOpenPane(
    workdir: string,
    sessionId: string,
    opts?: unknown,
  ): Promise<void> {
    if (!sessionId) return;
    // 「已经在某个分屏里」只算看得见的：被收起的那个不算（用户看不见它，
    // 聚焦过去等于点了没反应，spec「窗口变窄时分屏让位」场景 7）。
    const existing = this.visiblePanes().find(
      (p) => p.agent?.sessionId === sessionId,
    );
    if (existing) {
      this.handleFocusPane(existing.paneId);
      this.postMessage({ command: "focusInput", paneId: existing.paneId });
      return;
    }
    this.releaseParkedBinding(sessionId);
    const o = (opts ?? {}) as {
      insertionIndex?: unknown;
      row?: unknown;
      newRow?: unknown;
    };
    const insertionIndex =
      typeof o.insertionIndex === "number" && Number.isFinite(o.insertionIndex)
        ? Math.trunc(o.insertionIndex)
        : undefined;
    const optRow = o.row === 0 || o.row === 1 ? o.row : undefined;
    const newRow =
      o.newRow === "above" || o.newRow === "below" ? o.newRow : undefined;
    const paneId = this.insertNewPane({ insertionIndex, row: optRow, newRow });
    if (!paneId) return;
    await this.bindSessionToPane(paneId, workdir, sessionId);
  }

  /**
   * Insert a fresh (unbound) pane into the layout and focus it. Shared by
   * the session-open path (handleOpenPane) and new-session-in-pane.
   * `opts.insertionIndex` inserts at a position within the target row;
   * `opts.row` picks the row (default: the focused pane's row); `opts.newRow`
   * ('above'|'below') splits the single row into two and puts the new pane
   * alone in the fresh row. Without an explicit target the pane spills into
   * the other row (or a fresh second row) when the focused row is full, and
   * the insertion is refused only when nothing fits. Existing panes in the
   * target row shrink proportionally so the layout keeps the user's manual
   * ratios. Returns the new paneId, or null when refused (a lightweight
   * system message has already been shown).
   */
  private insertNewPane(
    opts: {
      insertionIndex?: number;
      row?: 0 | 1;
      newRow?: "above" | "below";
    } = {},
  ): string | null {
    const { insertionIndex, row: optRow, newRow } = opts;
    // 只有可见布局里的第二行才算「已有两行」：整行被收起（高度不够）时再往里
    // 加分屏等于加到一个看不见的行里。
    const hasSecondRow = this.visiblePanes().some((p) => p.row === 1);
    const paneId = `pane-${++this.paneCounter}`;

    if (newRow && !hasSecondRow) {
      // Split the single row into two; the new pane is alone in its fresh row.
      if (!this.canSplitRows()) {
        this.showToast({
          message: "窗口高度不足，无法拆分为两行",
          type: "info",
        });
        return null;
      }
      if (newRow === "above")
        this.panes.forEach((p) => {
          p.row = 1;
        });
      this.panes.push({ paneId, agent: null, row: newRow === "above" ? 0 : 1 });
    } else {
      // A drag drop names its target row and skips the width gate; a click
      // overflows into the other row, a fresh second row, or a refusal.
      const named = optRow !== undefined;
      let targetRow =
        optRow ??
        (newRow === "above"
          ? 0
          : newRow === "below"
            ? 1
            : this.rowOfPane(this.focusedPaneId));
      if (!named && !this.canAddPane(targetRow)) {
        const otherRow = targetRow === 0 ? 1 : 0;
        if (hasSecondRow && this.canAddPane(otherRow)) {
          targetRow = otherRow;
        } else if (!hasSecondRow && this.canSplitRows()) {
          targetRow = 1;
        } else {
          this.showToast({
            message: hasSecondRow
              ? "窗口宽度不足，无法添加更多分屏"
              : "空间不足，无法添加更多分屏",
            type: "info",
          });
          return null;
        }
      }
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === targetRow);
      // 只有看得见的分屏让出宽度：被收起的保留原比例，放回来时还是它自己那份。
      const shown = rowPanes.filter((p) => p.parked !== true);
      const count = shown.length;
      const widths = shown.map((p) => p.width ?? 1 / count);
      shown.forEach((p, i) => {
        p.width = widths[i] * (count / (count + 1));
      });
      const at =
        insertionIndex === undefined
          ? rowPanes.length
          : this.rowInsertIndex(rowPanes, shown, insertionIndex);
      rowPanes.splice(at, 0, {
        paneId,
        agent: null,
        width: 1 / (count + 1),
        row: targetRow,
      });
      const others = this.panes.filter((p) => (p.row ?? 0) !== targetRow);
      this.panes =
        targetRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    }
    this.focusedPaneId = paneId;
    this.normalizePaneRows();
    this.pushPanes();
    this.emitPanelState();
    return paneId;
  }

  /**
   * Min-width gate for adding a pane to a row: every pane in that row (current
   * + new) must fit at MIN_PANE_WIDTH_PX within the chat area (window minus
   * sidebar and the preview pane). The webview applies the same rule on its
   * measured row, so this is the authoritative backstop.
   */
  private canAddPane(row: 0 | 1): boolean {
    if (!this.mainWindow) return true;
    const [windowWidth] = this.mainWindow.getContentSize();
    if (!windowWidth) return true;
    const chatArea = windowWidth - SIDEBAR_WIDTH_PX - this.previewWidthPx;
    // 只数看得见的分屏：被收起的那些不占位置（有分屏被收起时这一行必然已经
    // 满了，所以准入判断的语义一个字没变，spec 场景 6）。
    const rowCount = this.panes.filter(
      (p) => (p.row ?? 0) === row && p.parked !== true,
    ).length;
    return chatArea / (rowCount + 1) >= MIN_PANE_WIDTH_PX - WIDTH_EPSILON;
  }

  /** Min-height gate for splitting into two rows (each at least MIN_PANE_ROW_HEIGHT_PX). */
  private canSplitRows(): boolean {
    if (!this.mainWindow) return true;
    const [, windowHeight] = this.mainWindow.getContentSize();
    if (!windowHeight) return true;
    return windowHeight / 2 >= MIN_PANE_ROW_HEIGHT_PX;
  }

  /**
   * 把「该行第 n 个**可见**分屏的位置」翻成整份行列表里的下标 —— 渲染端的插入
   * 指示与拖拽下标数的都是看得见的分屏，被收起的不该参与（它们原地不动）。
   */
  private rowInsertIndex(
    rowPanes: Pane[],
    shown: Pane[],
    visibleIndex: number,
  ): number {
    const anchor = shown[Math.max(0, Math.min(shown.length, visibleIndex))];
    if (!anchor) return rowPanes.length;
    return rowPanes.indexOf(anchor);
  }

  /** The row a pane sits in; unknown panes report the top row. */
  private rowOfPane(paneId: string): 0 | 1 {
    return this.panes.find((p) => p.paneId === paneId)?.row ?? 0;
  }

  /**
   * Keep the layout invariant: panes sequenced row-major (row 0 first), a row
   * 1 without any row-0 pane is promoted to row 0, and the top-row height
   * fraction exists exactly while two rows do.
   */
  private normalizePaneRows(): void {
    let row0 = this.panes.filter((p) => (p.row ?? 0) === 0);
    const row1 = this.panes.filter((p) => p.row === 1);
    if (row0.length === 0 && row1.length > 0) {
      row1.forEach((p) => {
        p.row = 0;
      });
      row0 = row1;
    }
    this.panes = row1.length > 0 && row1 !== row0 ? [...row0, ...row1] : row0;
    if (this.panes.some((p) => p.row === 1)) {
      if (this.topRowHeight == null) this.topRowHeight = 0.5;
    } else {
      this.topRowHeight = undefined;
    }
  }

  /** Redistribute a row's widths so they sum to 1 (after a pane leaves it). */
  private renormalizeRowWidths(row: 0 | 1): void {
    // 只重排看得见的分屏：被收起的保留原比例，放回来时才知道自己原本多宽。
    const rowPanes = this.panes.filter(
      (p) => (p.row ?? 0) === row && p.parked !== true,
    );
    if (rowPanes.length === 0 || rowPanes.every((p) => p.width === undefined))
      return;
    const sum = rowPanes.reduce<number>(
      (total, p) => total + (p.width ?? 0),
      0,
    );
    if (sum > WIDTH_EPSILON)
      rowPanes.forEach((p) => {
        p.width = (p.width ?? 0) / sum;
      });
  }

  /**
   * Move a pane (drag the pane header). `toRow`+`toIndex` inserts it at a
   * position within the target row (cross-row moves shrink the target row and
   * re-expand the source row proportionally); `newRow` ('above'|'below')
   * splits the single row into two with the pane alone in the fresh row.
   */
  private handleMovePane(
    paneId: string,
    opts: { toRow?: unknown; toIndex?: unknown; newRow?: unknown },
  ): void {
    const from = this.panes.findIndex((p) => p.paneId === paneId);
    if (from === -1) return;
    const fromRow = this.panes[from].row ?? 0;
    const newRow =
      opts.newRow === "above" || opts.newRow === "below"
        ? opts.newRow
        : undefined;
    const toRow = opts.toRow === 0 || opts.toRow === 1 ? opts.toRow : undefined;
    const toIndex =
      typeof opts.toIndex === "number" && Number.isFinite(opts.toIndex)
        ? Math.trunc(opts.toIndex)
        : undefined;
    // 行是否存在看**看得见**的分屏：整行被收起（高度不够）时，往里移等于把分屏
    // 移到一个看不见的行里。
    const visible = this.visiblePanes();
    const hasSecondRow = visible.some((p) => p.row === 1);

    // Split into two rows: the moved pane becomes the sole member of its row.
    const wantsSplit =
      (newRow != null && !hasSecondRow) ||
      (toRow != null &&
        toRow !== fromRow &&
        !visible.some((p) => (p.row ?? 0) === toRow));
    if (wantsSplit) {
      if (this.panes.length <= 1) return;
      if (!this.canSplitRows()) {
        this.showToast({
          message: "窗口高度不足，无法拆分为两行",
          type: "info",
        });
        return;
      }
      const targetRow = newRow != null ? (newRow === "above" ? 0 : 1) : toRow!;
      const [moved] = this.panes.splice(from, 1);
      moved.row = targetRow;
      moved.width = undefined;
      this.panes.forEach((p) => {
        p.row = targetRow === 0 ? 1 : 0;
      });
      this.renormalizeRowWidths(targetRow === 0 ? 1 : 0);
      this.panes.push(moved);
      this.normalizePaneRows();
      this.pushPanes();
      return;
    }
    if (toIndex === undefined) return;

    const targetRow = toRow ?? fromRow;
    const [moved] = this.panes.splice(from, 1);
    if (targetRow === fromRow) {
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === fromRow);
      const shown = rowPanes.filter((p) => p.parked !== true);
      const at = this.rowInsertIndex(rowPanes, shown, toIndex);
      rowPanes.splice(at, 0, moved);
      const others = this.panes.filter((p) => (p.row ?? 0) !== fromRow);
      this.panes =
        fromRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    } else {
      this.renormalizeRowWidths(fromRow);
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === targetRow);
      // 只有看得见的分屏让出宽度（被收起的保留原比例）。
      const shown = rowPanes.filter((p) => p.parked !== true);
      const count = shown.length;
      shown.forEach((p) => {
        p.width = (p.width ?? 1 / count) * (count / (count + 1));
      });
      moved.row = targetRow;
      moved.width = 1 / (count + 1);
      const at = this.rowInsertIndex(rowPanes, shown, toIndex);
      rowPanes.splice(at, 0, moved);
      const others = this.panes.filter((p) => (p.row ?? 0) !== targetRow);
      this.panes =
        targetRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    }
    this.restoreParkedPanes();
    this.pushPanes();
  }

  /** Apply separator-drag widths for one row (ratios in that row's order, normalized here). */
  private handleResizePanes(widths: unknown, row: unknown): void {
    const r = row === 1 ? 1 : 0;
    // 渲染端拖的是看得见的分屏之间的分隔条，宽度列表也只含它们。
    const rowPanes = this.panes.filter(
      (p) => (p.row ?? 0) === r && p.parked !== true,
    );
    if (!Array.isArray(widths) || widths.length !== rowPanes.length) return;
    if (
      widths.some((w) => typeof w !== "number" || !Number.isFinite(w) || w <= 0)
    )
      return;
    const sum = widths.reduce((total: number, w: number) => total + w, 0);
    if (sum <= WIDTH_EPSILON) return;
    rowPanes.forEach((p, i) => {
      p.width = widths[i] / sum;
    });
    this.pushPanes();
  }

  /** Apply row-separator drag heights ([top, bottom] px or ratios, normalized here). */
  private handleResizePaneRows(heights: unknown): void {
    if (!Array.isArray(heights) || heights.length !== 2) return;
    if (
      heights.some(
        (h) => typeof h !== "number" || !Number.isFinite(h) || h <= 0,
      )
    )
      return;
    if (!this.visiblePanes().some((p) => p.row === 1)) return;
    const sum = heights[0] + heights[1];
    this.topRowHeight = heights[0] / sum;
    this.pushPanes();
  }

  /**
   * Close a pane. The bound agent is never destroyed — the session keeps
   * running in the background and stays in the sidebar. The last remaining
   * pane cannot be closed.
   */
  private handleClosePane(paneId: string): void {
    if (this.panes.length <= 1) return;
    const idx = this.panes.findIndex((p) => p.paneId === paneId);
    if (idx === -1) return;
    this.terminalManager.killForPane(paneId);
    this.clearThrottleState(paneId);
    const closedAgent = this.panes[idx].agent;
    const closedRow = this.panes[idx].row ?? 0;
    this.panes.splice(idx, 1);
    // Only the pane-scoped new-session draft dies with the pane — session
    // drafts belong to the conversation, which keeps running in the background.
    this.inputDrafts.delete(`new:${paneId}`);
    this.workflowRuns.delete(paneId);
    this.hostState.delete(paneId);
    this.reportedMessageStats.delete(paneId);
    // An in-flight restore for the closed pane is dead — its token check
    // discards the half-spawned agent.
    this.pendingRestores.delete(paneId);
    // A blank agent has no session to keep running in the background — destroy
    // it instead of leaving it orphaned in the pool. A real conversation keeps
    // running in its CLI process; nothing to release here.
    if (closedAgent && this.isBlankAgent(closedAgent)) {
      void this.discardAgent(closedAgent);
    }
    // The closed pane's width returns to its row-mates proportionally; an
    // untouched equal-split row (no explicit widths) stays equal-split.
    this.renormalizeRowWidths(closedRow);
    this.normalizePaneRows();
    this.panePanelState.delete(paneId);
    if (this.focusedPaneId === paneId) {
      // 邻居必须是**看得见**的分屏：右边那个（原位置之后）优先，没有就取左边
      // 最近的一个。被收起的分屏不能接手焦点（spec 场景 3）。
      const after = this.panes.slice(idx).find((p) => p.parked !== true);
      const before = this.panes
        .slice(0, idx)
        .reverse()
        .find((p) => p.parked !== true);
      const neighbor = after ?? before ?? this.panes[0];
      if (neighbor) {
        this.focusedPaneId = neighbor.paneId;
        const dir = neighbor.agent?.currentWorkdir;
        if (dir) this.workdir = dir;
        this.sendWorkdirState();
        this.postMessage({ command: "focusInput", paneId: neighbor.paneId });
        this.emitPanelState();
        // The account card follows the newly focused neighbor's host.
        this.syncAccountCard();
      }
    }
    // 腾出来的位置先还给被收起的分屏，再整份推布局。
    this.restoreParkedPanes();
    this.keepFocusOnVisiblePane();
    this.pushPanes();
  }

  /**
   * Bind an existing session to a pane: reuse a live agent from the pool when
   * possible, otherwise start an optimistic restore (the pane switches to the
   * target behind the sweep overlay while the agent spawns + replays).
   */
  private async bindSessionToPane(
    paneId: string,
    workdir: string,
    sessionId: string,
  ): Promise<void> {
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const agent = this.agents.get(this.agentKey(host, sessionId));
    if (agent) {
      this.hostState.set(paneId, host);
      await this.activateAgentInPane(paneId, agent);
      return;
    }
    // Worktree sessions are grouped under the repo root in the sidebar, but
    // their session files live at the worktree path — resolve the real
    // directory the same way handleSelectSession does, otherwise restore
    // looks in the wrong project store and the pane stays a new session.
    const targetDir = entry?.worktree ? entry.cwd : workdir;
    this.startPaneRestore(paneId, { sessionId, workdir: targetDir, host });
    void this.runPaneRestore(paneId, {
      sessionId,
      workdir: targetDir,
      host,
      entry,
    });
  }

  /**
   * Mark a pane as "restoring a session": the webview immediately switches to
   * the target session (header + sidebar highlight + sweep overlay) while the
   * old agent stays bound underneath. pushPaneSessionState reads this entry to
   * override the session + set isRestoring. Returns the restore token, which
   * runPaneRestore uses to detect superseding actions.
   */
  private startPaneRestore(
    paneId: string,
    opts: { sessionId: string; workdir: string; host: string },
  ): void {
    this.pendingRestores.set(paneId, {
      sessionId: opts.sessionId,
      workdir: opts.workdir,
      token: ++this.restoreToken,
    });
    this.hostState.set(paneId, opts.host);
    // Refresh the pane's host label immediately — the pane is switching to the
    // target host while the restore (possibly a slow SSH connect) runs behind
    // the sweep overlay.
    this.pushPanes();
    void this.pushPaneSessionState(paneId);
  }

  /**
   * 上报一个启动阶段（spec ui/stdio-transport.md「首次启动的进度文案」）。
   *
   * 阶段是**主机级**的（连接、运行时、CLI 同步一台主机只做一次），文案却是
   * **分屏级**的：只推给此刻绑在这台主机上的分屏，别的分屏（另一台主机）收不到。
   * 用户中途换点别的会话时，`pendingRestores` 已经换成新目标，先前那次连接的进度
   * 自然落不到当前分屏（场景 5：文案归属最新的目标，与加载态同一条归属规则）。
   *
   * 两个落点共用这条流（场景 2 / 9）：恢复中的分屏显示在扫光动画下方，新会话分屏
   * 显示在「分支加载中…」那一行——后者也在等同一个连接（分支查询要先等主机连上），
   * 只说「分支加载中」等于把几十秒的连接/安装时间说成了 git 的错。
   */
  private reportStartupStage(
    host: string,
    stage: StartupStage,
    target?: string,
  ): void {
    const text = startupStageText(stage, target);
    if (!text) return;
    for (const pane of this.panes) {
      if ((this.hostState.get(pane.paneId) ?? LOCAL_HOST) !== host) continue;
      this.setPaneStage(pane.paneId, text);
    }
  }

  /**
   * 推一行阶段文案给分屏；`null` = 这条阶段流结束了（收口时清，避免文案停在
   * 最后一步上）。同一个值不重复推。
   */
  private setPaneStage(paneId: string, text: string | null): void {
    if (text === null) {
      if (!this.paneStages.delete(paneId)) return;
    } else {
      if (this.paneStages.get(paneId) === text) return;
      this.paneStages.set(paneId, text);
    }
    this.postMessage({ command: "loadingStage", paneId, text });
  }

  /**
   * 一台主机的连接收口 = 这条阶段流的终点：把这台主机下**没在恢复**的分屏文案清掉。
   * 恢复中的分屏不在这里清（它的流跟着恢复走，由 `pushPaneSessionState` 收口）——
   * 提前清会让扫光动画下方那行提前空掉。
   */
  private clearPaneStagesForHost(host: string): void {
    for (const pane of this.panes) {
      if ((this.hostState.get(pane.paneId) ?? LOCAL_HOST) !== host) continue;
      if (this.pendingRestores.has(pane.paneId)) continue;
      this.setPaneStage(pane.paneId, null);
    }
  }

  /**
   * Background half of startPaneRestore: connect the host, spawn + restore the
   * agent, then activate it in the pane. Every step re-checks the restore
   * token — a newer selection, activation or pane close supersedes this
   * restore, in which case the freshly spawned agent is discarded.
   *
   * Returns true when the pane is settled (restored, or superseded by a newer
   * action), false when the restore failed and the caller should try again.
   * `silent` is set by the auto-reconnect sequence: a failed attempt is
   * retried in the background, so it must not write an error row into the
   * conversation (spec「SSH 远程会话断线自动重连」场景 2/14).
   */
  private async runPaneRestore(
    paneId: string,
    opts: {
      sessionId: string;
      workdir: string;
      host: string;
      entry?: SessionIndexEntry;
    },
    { silent = false }: { silent?: boolean } = {},
  ): Promise<boolean> {
    const token = this.pendingRestores.get(paneId)?.token;
    let agent: StdioAgent | undefined;
    try {
      agent = await this.spawnAgent({
        host: opts.host,
        workdir: opts.workdir,
        worktreeInfo: opts.entry?.worktree,
        sessionId: opts.sessionId,
      });
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      await agent.restoreSession(opts.sessionId);
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      // Restore is a bare RPC — the daemon does not deliver the transcript, and
      // this host keeps none. The list is pulled by the setInitialState push
      // that follows activation (`pushPaneSessionState`), so there is nothing
      // to pre-load here; the token check just has to stay after the last
      // await, and handleDeleteSession cancels a restore of a deleted session
      // by removing its pendingRestores entry — so re-check here, otherwise the
      // restore would re-register a conversation the user deleted mid-flight
      // (spec「恢复加载期间删除会话」: 会话索引以删除为准).
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      this.rekeyAgent(agent, opts.sessionId);
      // activateAgentInPane clears the pending entry — the pane is now live.
      await this.activateAgentInPane(paneId, agent);
      this.ensureSessionRegistered(agent);
      this.touchSessionInIndex(agent);
      this.refreshSessionTree();
      // Re-attach approvals the daemon held while no client was connected —
      // they resurface as the same dialogs a live session would show.
      if (opts.host !== LOCAL_HOST) {
        void this.attachPendingPermissionsForSession(
          opts.host,
          opts.sessionId,
          agent,
        );
      }
      return true;
    } catch (error) {
      console.error("[DesktopHost] 恢复会话失败:", error);
      // A superseded restore already cleaned up via its token checks.
      if (this.pendingRestores.get(paneId)?.token !== token) return true;
      this.pendingRestores.delete(paneId);
      // A failed restore leaves the previous agent bound (or nothing for a
      // fresh pane) — push that state so the overlay disappears. An agent
      // that never made it into a pane is destroyed.
      if (agent && this.paneIdForAgent(agent) !== paneId) {
        void this.discardAgent(agent);
      }
      await this.pushPaneSessionState(paneId);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      if (this.isUnrecoverableSessionError(errorMessage)) {
        // The transcript is gone from disk (missing file, or a corrupt
        // transcript the CLI treats as nonexistent) — nothing can restore it.
        // Do NOT leave a permanently broken entry that re-fails on every
        // click, and do NOT dump the raw engine error into the chat stream
        // (spec「会话记录在磁盘上不存在或中段损坏」): drop the index entry +
        // its input draft, refresh the sidebar, and surface a toast. The
        // pane already fell back to its previous/new-session state above.
        // Recent workdirs are untouched — the directory itself is fine.
        this.configStore.removeSession(opts.sessionId);
        this.inputDrafts.delete(`session:${opts.sessionId}`);
        this.refreshSessionTree();
        this.showToast({
          message: "会话记录在磁盘上不存在或已损坏，无法恢复，已从列表移除",
          type: "error",
        });
      } else if (!silent) {
        this.pushSystemMessage(`恢复会话失败: ${errorMessage}`, paneId);
      }
      return false;
    }
  }

  /**
   * True when the error message means the session cannot be recovered from
   * disk (missing file / corrupt transcript — the CLI reports both as "not
   * found on disk"). Mirrors agentBridge's isSessionRecoveryError. Anything
   * else (network, config validation, …) keeps the index entry for a retry.
   */
  private isUnrecoverableSessionError(errorMessage: string): boolean {
    return (
      errorMessage.includes("not found on disk") ||
      errorMessage.startsWith("Session not found")
    );
  }

  /**
   * Destroy a session agent, reporting a teardown that never completed.
   *
   * `StdioAgent.destroy()` already retries the engine's "is being reconfigured"
   * refusal (config-reload rebuild in progress) and throws only if the retry
   * window runs out. By then the reference is gone everywhere — pool, router,
   * and for a delete also the sidebar index — so the only thing left to do is
   * say it out loud instead of hiding a process tree that nothing can reap
   * (issue #2758; spec ecosystem/mcp.md 边界情况「销毁请求被拒必须有兜底」).
   */
  private async destroyAgent(
    agent: StdioAgent,
    context: string,
  ): Promise<void> {
    // 销毁是每一条 agent 退场的必经之路，蓝点账本就收在这里：它是**强引用**
    // （同族那些台账用的是 WeakSet），漏一处就有一份 StdioAgent 活到进程退出。
    // 销毁后那个 agent 的 onBackgroundTasksChange 也不会再来，没人能替它删。
    this.backgroundWorkAgents.delete(agent);
    const keepAwakeKey = this.keepAwakeKeys.get(agent);
    if (keepAwakeKey !== undefined) {
      // 会话被销毁 = 它不再工作，且这次是用户主动关掉的：先摘掉来源（spec
      // desktop-keep-awake 故事 2 场景 4 的反面），并且不让这次关闭去「宣示」
      // 一次保活（故事 4 场景 3）。key→agent 的反查一起删，免得那个 Map 强引用
      // 住已销毁的 agent。
      this.keepAwake.forgetSession(keepAwakeKey);
      this.keepAwakeKeys.delete(agent);
      this.keepAwakeAgentByKey.delete(keepAwakeKey);
    }
    try {
      await agent.destroy();
    } catch (error) {
      console.error(
        `[DesktopHost] ${context}: destroy did not complete (${
          error instanceof Error ? error.message : String(error)
        }) — its process tree may outlive the app`,
      );
    }
  }

  /**
   * Remove a spawned-but-unbound agent from the pool and destroy it. The
   * shared stdio client survives (other sessions may still use it); the
   * router entry dies with the agent.
   */
  private async discardAgent(agent: StdioAgent): Promise<void> {
    const host = this.hostForAgent(agent);
    for (const [key, a] of this.agents) {
      if (a === agent) this.agents.delete(key);
    }
    this.agentHosts.delete(agent);
    this.agentWorktreeInfo.delete(agent);
    if (agent.sessionId) {
      try {
        this.clientFor(host).router.unregister(agent.sessionId);
      } catch {
        // Client may already be gone; best-effort
      }
    }
    await this.destroyAgent(agent, "discardAgent");
  }

  /**
   * 一条会话在**托管进程**里已经不存在了（手机 / 远控页把它删了，或其它客户端
   * destroy 了它），但本端 pool 里还挂着它的 agent、会话索引里还留着条目。
   *
   * 发现点只有一处：给分屏拉首屏消息时 bridge 回 `Session not found`——pool
   * 里的 agent 是僵尸，`handleSelectSession` 的「活 agent 直接切」分支因此不会
   * 走历史会话的恢复路径（那条路本就有「不可恢复即移除条目」的收尾，见
   * runPaneRestore），点它只会得到一次失败的读 + keepMessages，界面上看不出
   * 任何反应。这里把桌面端自己删除会话时的**本地善后**补上：条目、草稿、分屏
   * 绑定一起作废，sole 分屏回落新会话态并 toast 说明。
   *
   * 不碰工作树：远控页删除时勾没勾「删除会话与工作树」本地无从得知，工作树的
   * 删除已经在远端做过（或用户明确没有删），本地再删一次可能删掉正在用的目录。
   */
  private async forgetVanishedSession(agent: StdioAgent): Promise<void> {
    const sessionId = agent.sessionId;
    if (!sessionId) return;
    const host = this.hostForAgent(agent);
    const boundPaneIds = this.panes
      .filter((p) => p.agent === agent || p.agent?.sessionId === sessionId)
      .map((p) => p.paneId);

    // 与 handleDeleteSession 同样的两条僵尸引用：Ctrl+Tab 的冻结顺序，以及
    // 还在路上的恢复（它落地后会把自己重新登记回索引，见 spec「恢复加载期间
    // 删除会话」）。
    this.sessionCycleSnapshot = null;
    this.sessionCycleIndex = -1;
    for (const pane of this.panes) {
      if (this.pendingRestores.get(pane.paneId)?.sessionId === sessionId) {
        this.pendingRestores.delete(pane.paneId);
      }
    }

    // 先同步摘掉 pool 里的引用，再解绑分屏：否则 bindAgentToPane 会把僵尸
    // agent 当「无内容的新会话」再 discard 一次，重复 destroy。
    for (const [key, a] of this.agents) {
      if (a === agent) this.agents.delete(key);
    }
    this.agentHosts.delete(agent);
    this.agentWorktreeInfo.delete(agent);
    try {
      this.clientFor(host).router.unregister(sessionId);
    } catch {
      // Client may already be gone; best-effort
    }

    this.configStore.removeSession(sessionId);
    // 与 handleDeleteSession 同一条收尾：会话没了，屏幕上那条系统通知与角标
    // 计数里的一席都得跟着走（spec desktop-notifications.md 故事 1 场景 7 / 故事
    // 4 场景 1「不得残留」）。
    this.notifications.close({ host, sessionId });
    this.inputDrafts.delete(`session:${sessionId}`);
    this.portForwardManager.releaseSession(sessionId);
    this.refreshSessionTree();
    this.showToast({ message: "该会话已被删除，已从会话列表移除" });

    let resetSolePane = false;
    for (const paneId of boundPaneIds) {
      this.terminalManager.killForPane(paneId);
      if (this.panes.length > 1) {
        this.handleClosePane(paneId);
      } else {
        this.bindAgentToPane(paneId, null);
        resetSolePane = true;
      }
    }
    // destroy 慢（transcript 落盘、子代理 / MCP 清理），后台跑；解绑已经在
    // 上面做完，不会挡住下面的回落推送。
    void this.destroyAgent(agent, `forget vanished session ${sessionId}`);
    // sole 分屏回落新会话态（关闭多出来的分屏时 handleClosePane 自己会推
    // panes，不需要再补一刀）。
    if (resetSolePane) {
      await this.handleNewSession(boundPaneIds[0], true);
    }
  }

  /**
   * Detach every agent of a host from the pool WITHOUT destroying it — the
   * session keeps running on the remote daemon (真后台) and is re-attached
   * through a fresh tunnel on the next access. Pane bindings are released to
   * the new-session state (the picker stays on the remote host); sidebar
   * running/waiting markers vanish because a disconnected host cannot report
   * live state, which is also what a dead daemon looks like (spec scenario 10).
   */
  private dropHostAgents(host: string): void {
    const released = new Set<StdioAgent>();
    for (const [key, agent] of this.agents) {
      if (this.hostForAgent(agent) === host) {
        this.agents.delete(key);
        released.add(agent);
      }
    }
    for (const agent of released) {
      // 这个 host 上的会话本机已经够不着了，不该再为它保活（spec
      // desktop-keep-awake 故事 2 场景 9：远端执行不算本机工作）。与
      // destroyAgent 同一套清理：摘来源、不宣示、删反查表里的强引用。
      const keepAwakeKey = this.keepAwakeKeys.get(agent);
      if (keepAwakeKey !== undefined) {
        this.keepAwake.forgetSession(keepAwakeKey);
        this.keepAwakeKeys.delete(agent);
        this.keepAwakeAgentByKey.delete(keepAwakeKey);
      }
      this.agentHosts.delete(agent);
      this.agentWorktreeInfo.delete(agent);
      // 宿主断连：本机再也收不到它的任务状态，蓝点跟 running/waiting 一起消失。
      this.backgroundWorkAgents.delete(agent);
      this.confirmationToastAgents.delete(agent);
      for (const [confirmationId, p] of this.pendingConfirmations) {
        if (p.agent === agent) this.pendingConfirmations.delete(confirmationId);
      }
    }
    for (const pane of this.panes) {
      if (pane.agent && released.has(pane.agent)) {
        this.bindAgentToPane(pane.paneId, null);
        this.workflowRuns.delete(pane.paneId);
      }
    }
    if (released.size > 0) {
      // 这个 host 上的会话此刻都够不着了，它们的通知留着只会把人叫到一个
      // 连不上的会话（service 的 `closeHost` 正是为这条准备的）。
      this.notifications.closeHost(host);
      this.refreshSessionTree();
      this.pushPanes();
    }
  }

  // -- automatic reconnect after a dropped ssh tunnel --------------------------
  // Spec: desktop-remote.md「SSH 远程会话断线自动重连」. Whether a sequence
  // keeps dialing is decided by "is there still a pane-bound session to bring
  // back": with work it backs off 1s→2s→…→60s (slowing to one attempt every
  // few minutes once the streak is long) and does not give up on its own;
  // without work it walks the three idle steps and hands the host back to the
  // lazy path — the next access reconnects.

  /** Sessions the dropped host must re-attach, taken from the pane bindings. */
  private collectReconnectTargets(host: string): ReconnectTarget[] {
    const index = this.configStore.getSessionIndex();
    const targets: ReconnectTarget[] = [];
    for (const pane of this.panes) {
      const agent = pane.agent;
      const sessionId = agent?.sessionId;
      if (!agent || !sessionId) continue;
      if (this.hostForAgent(agent) !== host) continue;
      // The session's stable root, never the `cd`-drifted one: a session that
      // bash-cd'd into a subdirectory must come back rooted at the project.
      const workdir =
        index.find((e) => e.sessionId === sessionId)?.cwd ??
        agent.sessionCwd ??
        agent.currentWorkdir ??
        "";
      targets.push({ paneId: pane.paneId, sessionId, workdir });
    }
    return targets;
  }

  /** Start (or fold into) a host's reconnect sequence after a drop. */
  private beginHostReconnect(host: string, targets: ReconnectTarget[]): void {
    if (this.disposed) return;
    const flap = this.hostFlaps.get(host) ?? new FlapTracker();
    this.hostFlaps.set(host, flap);
    this.noteFlapping(host, flap.recordClose(Date.now()));
    const existing = this.hostReconnects.get(host);
    if (existing && !existing.cancelled) {
      // The host dropped again mid-sequence: fold the new bindings in and
      // retry right away instead of running two loops against one host.
      existing.targets = mergeReconnectTargets(existing.targets, targets);
      existing.failStreak++;
      existing.wake?.();
      return;
    }
    const state: HostReconnectState = {
      targets: [...targets],
      attempts: 0,
      failStreak: 0,
      sleepInterrupts: 0,
      startedAt: Date.now(),
      prolongedAnnounced: false,
      cancelled: false,
      timer: null,
      wake: null,
    };
    this.hostReconnects.set(host, state);
    void this.runHostReconnect(host, state);
  }

  /**
   * Tell the user once per flapping episode that the connection is unstable.
   * The counter is windowed (FLAP_WINDOW_MS), so a host that stays up long
   * enough falls back to a single close in the window — that ends the episode
   * and arms the notice again (scenario 8).
   */
  private noteFlapping(host: string, closeCount: number): void {
    if (closeCount >= FLAP_PARK_AFTER) {
      if (this.flappingAnnounced.has(host)) return;
      this.flappingAnnounced.add(host);
      this.showToast({
        message: `与 ${host} 的连接不稳定（短时间内多次断开），已放慢自动重连；连接恢复后会自动接回会话。`,
      });
      return;
    }
    if (closeCount <= 1) this.flappingAnnounced.delete(host);
  }

  /** Dial → re-attach every still-wanted pane binding, then settle. */
  private async runHostReconnect(
    host: string,
    state: HostReconnectState,
  ): Promise<void> {
    while (!state.cancelled && !this.disposed) {
      if (!this.reconnectHostStillConfigured(host)) {
        this.finishHostReconnect(
          host,
          state,
          "unrecoverable",
          "该主机的连接条目已被删除",
        );
        return;
      }
      const hasWork = this.liveReconnectTargets(host, state).length > 0;
      if (!hasWork && state.attempts >= IDLE_BACKOFF_MS.length) {
        this.finishHostReconnect(host, state, "nothing-to-restore");
        return;
      }
      const flapCount = this.hostFlaps.get(host)?.count(Date.now()) ?? 0;
      const delay = hasWork
        ? backoffForFailure(state.failStreak) + flapDelayMs(flapCount)
        : IDLE_BACKOFF_MS[Math.min(state.attempts, IDLE_BACKOFF_MS.length - 1)];
      // Nobody at the computer: dialing now would burn attempts against a
      // network nobody is watching and can raise an auth prompt at an empty
      // desk (scenario 9). Park here until somebody is back; any user action
      // in the app re-enters through the lazy path, which dials immediately.
      while (
        !state.cancelled &&
        !this.disposed &&
        hasWork &&
        !this.userPresentHere()
      ) {
        await this.waitForReconnectDelay(state, PRESENCE_POLL_MS);
      }
      await this.waitForReconnectDelay(state, delay);
      if (state.cancelled || this.disposed) return;
      // A wake-up from sleep leaves the network stack unassociated for a
      // while — do not spend the first attempt on dead air (scenario 6).
      const sinceResume = Date.now() - this.lastResumeAt;
      if (sinceResume >= 0 && sinceResume < POST_RESUME_SETTLE_MS) {
        await this.waitForReconnectDelay(
          state,
          POST_RESUME_SETTLE_MS - sinceResume,
        );
        if (state.cancelled || this.disposed) return;
      }
      state.attempts++;
      const attemptStartedAt = Date.now();
      try {
        await this.ensureRemoteHostClient(host);
      } catch (error) {
        if (state.cancelled || this.disposed) return;
        const message = error instanceof Error ? error.message : String(error);
        if (this.isUnrecoverableSshError(message)) {
          this.finishHostReconnect(host, state, "unrecoverable", message);
          return;
        }
        // An attempt that spanned a suspend is not a failure: the OS froze
        // this process mid-dial (scenario 5).
        if (Date.now() - attemptStartedAt >= DesktopHost.reconnectSleepSpanMs) {
          state.sleepInterrupts++;
          if (state.sleepInterrupts <= MAX_SLEEP_INTERRUPTS) continue;
        }
        state.failStreak++;
        this.announceProlongedIfDue(state);
        continue;
      }
      state.failStreak = 0;
      state.sleepInterrupts = 0;
      await this.restoreReconnectTargets(host, state);
      if (state.cancelled || this.disposed) return;
      if (this.liveReconnectTargets(host, state).length > 0) {
        // The host answers but a binding is still unattached (its restore
        // failed, or the host dropped again mid-restore) — go around.
        state.failStreak++;
        this.announceProlongedIfDue(state);
        continue;
      }
      this.finishHostReconnect(host, state, "restored");
      return;
    }
  }

  /**
   * Drop targets that are no longer wanted: pane closed, the user bound
   * another session there, the host switched, or the session was deleted while
   * detached (scenario 16 — a deleted session must never come back).
   */
  private liveReconnectTargets(
    host: string,
    state: HostReconnectState,
  ): ReconnectTarget[] {
    const index = this.configStore.getSessionIndex();
    state.targets = state.targets.filter((target) => {
      if (!index.some((e) => e.sessionId === target.sessionId)) return false;
      return this.canRestoreReconnectTarget(host, target);
    });
    return state.targets;
  }

  /** Per-attempt pre-check: the pane must still be the empty restore target. */
  private canRestoreReconnectTarget(
    host: string,
    target: ReconnectTarget,
  ): boolean {
    const pane = this.panes.find((p) => p.paneId === target.paneId);
    if (!pane) return false; // pane closed
    if (pane.agent) return false; // the user bound a session themselves
    if ((this.hostState.get(target.paneId) ?? LOCAL_HOST) !== host)
      return false;
    const pending = this.pendingRestores.get(target.paneId);
    if (pending && pending.sessionId !== target.sessionId) return false;
    return true;
  }

  /** Re-attach every live target through the normal restore path. */
  private async restoreReconnectTargets(
    host: string,
    state: HostReconnectState,
  ): Promise<void> {
    for (const target of [...state.targets]) {
      if (state.cancelled || this.disposed) return;
      const entry = this.configStore
        .getSessionIndex()
        .find((e) => e.sessionId === target.sessionId);
      if (!entry || !this.canRestoreReconnectTarget(host, target)) {
        this.dropReconnectTarget(state, target);
        continue;
      }
      // Exactly what a sidebar click does: the pane switches behind the sweep
      // overlay, the agent spawns and re-attaches, held approvals resurface.
      this.startPaneRestore(target.paneId, {
        sessionId: target.sessionId,
        workdir: target.workdir,
        host,
      });
      const settled = await this.runPaneRestore(
        target.paneId,
        {
          sessionId: target.sessionId,
          workdir: target.workdir,
          host,
          entry,
        },
        { silent: true },
      );
      this.dropReconnectTarget(state, target);
      // Not settled = the host dropped again underneath the restore; the loop
      // retries from the top once it is back.
      if (!settled) return;
    }
  }

  private dropReconnectTarget(
    state: HostReconnectState,
    target: ReconnectTarget,
  ): void {
    state.targets = state.targets.filter(
      (t) => !(t.paneId === target.paneId && t.sessionId === target.sessionId),
    );
  }

  /** Stop a host's sequence (app quit, unrecoverable, user took over). */
  private cancelHostReconnect(host: string): void {
    const state = this.hostReconnects.get(host);
    if (!state) return;
    this.hostReconnects.delete(host);
    state.cancelled = true;
    const wake = state.wake;
    state.wake = null;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    wake?.();
  }

  /** Close out a sequence and, when it gave up, tell the affected panes. */
  private finishHostReconnect(
    host: string,
    state: HostReconnectState,
    reason: "restored" | "nothing-to-restore" | "unrecoverable",
    detail?: string,
  ): void {
    if (this.hostReconnects.get(host) === state) {
      this.hostReconnects.delete(host);
    }
    state.cancelled = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.wake = null;
    if (reason !== "unrecoverable") return;
    for (const target of state.targets) {
      const pane = this.panes.find((p) => p.paneId === target.paneId);
      if (!pane || pane.agent) continue;
      this.pushSystemMessage(
        `与 ${host} 的连接无法自动恢复${detail ? `（${detail}）` : ""}，会话仍在远端运行，请检查连接后从侧边栏重新进入。`,
        target.paneId,
      );
    }
  }

  /** Once, per round: the sequence has been failing long enough to say so. */
  private announceProlongedIfDue(state: HostReconnectState): void {
    if (state.prolongedAnnounced) return;
    if (Date.now() - state.startedAt < RECONNECT_PROLONGED_MS) return;
    state.prolongedAnnounced = true;
    for (const target of state.targets) {
      this.pushSystemMessage(
        "仍未连上远程主机，仍在后台重试；可稍后从侧边栏重新进入该会话。",
        target.paneId,
      );
    }
  }

  /** A cancellable wait; `cancelHostReconnect` resolves it early. */
  private waitForReconnectDelay(
    state: HostReconnectState,
    ms: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (state.cancelled || this.disposed || ms <= 0) {
        resolve();
        return;
      }
      const done = () => {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.wake = null;
        resolve();
      };
      state.timer = setTimeout(done, ms * DesktopHost.reconnectTimeScale);
      state.wake = done;
    });
  }

  /**
   * Whether somebody is at this computer. Hold back dialing while the app is
   * locked or in the background: a reconnect nobody is waiting for can raise
   * an auth prompt at an empty desk (scenario 9).
   */
  private userPresentHere(): boolean {
    try {
      const win = this.mainWindow;
      if (win && !win.isDestroyed() && win.isFocused()) return true;
      return (
        powerMonitor.getSystemIdleState(Math.ceil(PRESENCE_POLL_MS / 1000)) ===
        "active"
      );
    } catch {
      return true; // no focus/idle API available — assume present
    }
  }

  /**
   * The host was deleted from the connection library while we were retrying
   * (spec scenario 31：删除后停止自动重连). A renamed/re-pointed entry keeps its
   * id, so editing never trips this.
   */
  private reconnectHostStillConfigured(host: string): boolean {
    return isSshConnectionId(host);
  }

  /** Failures that retrying cannot fix (scenario 13). */
  private isUnrecoverableSshError(message: string): boolean {
    return (
      message.includes("Permission denied") ||
      message.includes("Host key verification failed")
    );
  }

  /** Lazily-created per-pane throttle state. */
  private paneThrottle(paneId: string): PaneThrottle {
    let t = this.paneThrottles.get(paneId);
    if (!t) {
      t = {};
      this.paneThrottles.set(paneId, t);
    }
    return t;
  }

  /** Clear a pane's throttle timers/pending slots (before rebind or close). */
  private clearThrottleState(paneId: string): void {
    const t = this.paneThrottles.get(paneId);
    if (!t) return;
    for (const timer of [t.streamingContentTimer, t.streamingReasoningTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.paneThrottles.delete(paneId);
  }

  private tasksForPane(paneId: string): Task[] {
    return this.agentForPane(paneId)?.tasks ?? [];
  }

  private backgroundTasksForPane(paneId: string): BackgroundTaskSummary[] {
    return this.agentForPane(paneId)?.backgroundTasks ?? [];
  }

  /** Re-register an agent under a new sessionId (keys are host-scoped). */
  private rekeyAgent(agent: StdioAgent, newSessionId: string): void {
    const host = this.hostForAgent(agent);
    let oldKey: string | undefined;
    for (const [key, a] of this.agents) {
      if (a === agent) {
        oldKey = key;
        break;
      }
    }
    const newKey = this.agentKey(host, newSessionId);
    if (oldKey && oldKey !== newKey) {
      this.agents.delete(oldKey);
    }
    this.agents.set(newKey, agent);
  }

  /**
   * Open a directory as a new session (FR-031). Existing agents are never
   * destroyed — every live session keeps running in the background — but this
   * always spawns a fresh agent: picking a directory means "start a new
   * conversation here", never "go back to the one already open in this
   * directory" (returning to an existing conversation is the sidebar's job).
   * See desktop-sessions.md「会话管理」scenario 22.
   */
  private async activateWorkdir(opts: {
    host?: string;
    dir: string;
    paneId?: string;
  }): Promise<void> {
    const { dir } = opts;
    const host = opts.host ?? LOCAL_HOST;
    const paneId = opts.paneId ?? this.focusedPaneId;
    this.workdir = dir;
    // 两份都记：本地这份是旧版机器（没有 `getRecentWorkdirs`）的回退，机器那份
    // 才是桌面端与远控 Web 页共用的真相（spec core/recent-workdirs.md）。
    this.configStore.addRecentWorkdir({ host, path: dir });
    void this.rememberWorkdirOnHost(host, dir);

    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      await this.activateAgentInPane(paneId, agent);
    } catch (error) {
      this.showToast({
        message: `初始化失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
    }
  }

  // ------------------------------------------------------------------
  // Tool permission flow
  // ------------------------------------------------------------------

  /**
   * 会话是否还在：池子里有它的 agent，或会话索引里还有它。两者都没有 = 已
   * 归档 / 已删除 / 通知到达时就不在了 —— 这种会话的通知一律跳过（spec
   * desktop-notifications.md 故事 1 场景 7）。
   */
  private isSessionLive(session: NotificationSessionRef): boolean {
    if (this.agents.has(this.agentKey(session.host, session.sessionId))) {
      return true;
    }
    return this.configStore
      .getSessionIndex()
      .some(
        (e) => e.sessionId === session.sessionId && e.host === session.host,
      );
  }

  /**
   * 系统通知正文：待确认类别 + 一句关键内容（命令首行 / 文件路径 / 首个
   * 问题），压成一行截断 —— 不得整段倾泻（spec desktop-notifications.md 故事
   * 1 场景 1/2）。
   */
  private confirmationNotificationBody(
    confirmationType: string,
    context: ToolPermissionContext,
  ): string {
    const input = context.toolInput ?? {};
    let detail: unknown;
    if (isShellToolName(context.toolName)) {
      detail =
        typeof input.command === "string"
          ? input.command.split("\n")[0]
          : undefined;
    } else if ([EDIT_TOOL_NAME, WRITE_TOOL_NAME].includes(context.toolName)) {
      detail = input.file_path;
    } else if (context.toolName === ASK_USER_QUESTION_TOOL_NAME) {
      const questions = input.questions as
        | Array<{ question: string }>
        | undefined;
      detail = questions?.[0]?.question;
    }
    const summary = typeof detail === "string" ? oneLine(detail) : "";
    return summary ? `${confirmationType}：${summary}` : confirmationType;
  }

  /** 等待周期结束（该 agent 已无待确认）：撤掉它的系统通知（spec 场景 4/5）。 */
  private closeConfirmationNotification(agent: StdioAgent): void {
    this.notifications.close({
      host: this.hostForAgent(agent),
      sessionId: agent.sessionId ?? "",
    });
  }

  private handleToolPermissionRequest(
    agent: StdioAgent,
    context: ToolPermissionContext,
    requestId: string,
  ): Promise<PermissionDecision | undefined> {
    return new Promise((resolve) => {
      this.pushPendingConfirmation(agent, context, requestId, resolve);
    });
  }

  /** Record a pending tool confirmation and pop its dialog when the session is visible. */
  private pushPendingConfirmation(
    agent: StdioAgent,
    context: ToolPermissionContext,
    requestId: string,
    resolve: (decision?: PermissionDecision) => void,
  ): void {
    const confirmationId = `confirmation_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    let confirmationType: string;
    if ([EDIT_TOOL_NAME, WRITE_TOOL_NAME].includes(context.toolName)) {
      confirmationType = "代码修改待确认";
    } else if (isShellToolName(context.toolName)) {
      confirmationType = "命令执行待确认";
    } else if (
      context.toolName === EXIT_PLAN_MODE_TOOL_NAME ||
      context.toolName === ENTER_PLAN_MODE_TOOL_NAME
    ) {
      confirmationType = "计划待确认";
    } else if (context.toolName === ASK_USER_QUESTION_TOOL_NAME) {
      confirmationType = "问题待回答";
    } else {
      confirmationType = "操作待确认";
    }

    this.pendingConfirmations.set(confirmationId, {
      resolve,
      requestId,
      agent,
      toolName: context.toolName,
      confirmationType,
      toolInput: context.toolInput,
      planContent: context.planContent,
      suggestedPrefix: context.suggestedPrefix,
      hidePersistentOption: context.hidePersistentOption,
      permissionMode: context.permissionMode,
      warning: context.warning,
      outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
      oldContent: context.oldContent,
    });
    this.refreshSessionTree();

    // 定时任务起的会话在等人点头：任务列表的状态从「运行中」变「等你处理」
    // （规格故事「到点执行」场景 11）。确认框只在会话被打开时弹，所以这一笔必须
    // 由状态回传兜住，否则无人值守的任务看起来一直在跑。
    const waitingRunId = agent.sessionId
      ? this.scheduledRunBySession.get(agent.sessionId)
      : undefined;
    if (waitingRunId) this.scheduledTasks?.noteNeedsInput(waitingRunId);

    const paneId = this.paneIdForAgent(agent);
    // Toast the request only when the session isn't shown in any pane — the
    // sidebar amber waiting dot alone is easy to miss (spec「后台会话确认提醒」
    // scenario 1/5). A session displayed in a pane, focused or not, already
    // pops its dialog where the user can see it, so no toast (scenario 2). One
    // toast per wait cycle: a burst of follow-up requests while the first is
    // still pending must not re-announce (scenario 4).
    // position: "bottomRight" — 后台会话确认 toast 保持既有右下角通知形态，
    // 不并入应用级全局 toast 的顶部居中新形态（2026-09-10 拍板）。
    if (!paneId && !this.confirmationToastAgents.has(agent)) {
      this.confirmationToastAgents.add(agent);
      this.showToast({
        position: "bottomRight",
        message: `会话「${this.sessionTitleFor(agent)}」需要确认：${confirmationType}`,
        actionLabel: "查看",
        action: {
          type: "focusSession",
          host: this.hostForAgent(agent),
          sessionId: agent.sessionId ?? "",
        },
      });
    }

    // 系统通知（spec desktop-notifications.md 故事 1）：上面那条 toast 与下面
    // 的确认框都要窗口在眼前，用户切走后同时失效 —— 窗口不可见 / 失焦 / 最
    // 小化时再走一条 OS 通知。与 toast 的条件互不相干：分屏里的会话不弹
    // toast（它有确认框），但窗口在后台时照样要叫人；用户在场时 service
    // 自己判「不发」。点击 = 与 toast 的「查看」走同一条定位链路；标题走
    // `notificationTitleFor`（缺标题回退项目名），不是 toast 那个「会话」。
    // dispose 之后到达的请求不再发：`closeAll` 已经撤过一轮，等 agent
    // destroy 期间再来一条就是没人会撤的僵尸（边界「应用正在退出过程中：
    // 不再发出新通知」）。
    if (!this.disposed) {
      const host = this.hostForAgent(agent);
      const sessionId = agent.sessionId ?? "";
      this.notifications.notifyConfirmation({
        session: { host, sessionId },
        channel:
          context.toolName === ASK_USER_QUESTION_TOOL_NAME
            ? "question"
            : "permission",
        title: this.notificationTitleFor(agent),
        body: this.confirmationNotificationBody(confirmationType, context),
        onClick: () => {
          void this.focusSessionFromToast(host, sessionId);
        },
      });
    }

    // Only a visible session pops the dialog; a background session's request
    // stays pending and is surfaced when the user switches back to it.
    if (paneId) {
      this.postMessage({
        command: "showConfirmation",
        paneId,
        confirmationId,
        toolName: context.toolName,
        confirmationType,
        toolInput: context.toolInput,
        planContent: context.planContent,
        suggestedPrefix: context.suggestedPrefix,
        hidePersistentOption: context.hidePersistentOption,
        permissionMode: context.permissionMode,
        warning: context.warning,
        outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
        oldContent: context.oldContent,
      });
    }
  }

  /**
   * Re-attach a remote session's pending approvals after a disconnect
   * (spec scenario 4/5): the daemon holds them while no client is connected,
   * and a fresh tunnel snapshot surfaces them as the same confirmation dialogs
   * a live session would show. Re-surfaced entries resolve straight back to
   * the daemon client — there is no in-process wait for them.
   */
  private async attachPendingPermissionsForSession(
    host: string,
    sessionId: string,
    agent: StdioAgent,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(host).request(
        "listPendingPermissions",
      )) as {
        requests: Array<{
          requestId: string;
          sessionId?: string;
          context: ToolPermissionContext;
        }>;
      };
      for (const req of result.requests ?? []) {
        if (req.sessionId && req.sessionId !== sessionId) continue;
        if (
          [...this.pendingConfirmations.values()].some(
            (p) => p.requestId === req.requestId,
          )
        )
          continue;
        this.pushPendingConfirmation(
          agent,
          req.context,
          req.requestId,
          (decision) => {
            // 补读出来的这条到答话时可能已被别处答掉（`permissionResolved`
            // 会在本端 resolve 成 `undefined`）：那就不再回包。
            if (decision) agent.sendPermissionResponse(req.requestId, decision);
          },
        );
      }
    } catch (error) {
      console.error("[DesktopHost] 恢复待确认审批失败:", error);
    }
  }

  /**
   * 一条待审批请求已经被**别处**答完了（`permissionResolved`，源头是持有
   * 会话的那个 `wave --stdio` 进程）：把本端那片卡撤掉。
   *
   * 为什么桌面端要在这儿动手：审批卡是每个客户端各挂一份的，请求只有一份。
   * 用户从桌面端开了远程控制、在手机上把几条审批点完，桌面窗口这边一张都没
   * 撤——回到电脑前是一叠已经答过的卡，点它只会发一条 requestId 已消失的
   * `permissionResponse`（桥静默忽略），于是「全部重新点一遍」白点一遍。
   *
   * 三条收尾与本端自己答话（`handleConfirmationResponse`）一致，只差没有答复
   * 要发：删掉待确认记录（顺带让 `listPendingPermissions` 的补读与「后台会话
   * 确认」toast 的等待周期收尾）、在卡片所在的 pane 里撤卡、把那条 promise 用
   * `undefined` 了结——答复方已经发过 `permissionResponse`，本端不能再发一次。
   */
  private handlePermissionResolved(requestId: string): void {
    for (const [confirmationId, pending] of this.pendingConfirmations) {
      if (pending.requestId !== requestId) continue;
      this.pendingConfirmations.delete(confirmationId);
      const paneId = this.paneIdForAgent(pending.agent);
      if (paneId) {
        this.postMessage({
          command: "hideConfirmation",
          paneId,
          confirmationId,
        });
      }
      pending.resolve(undefined);
      // The wait cycle ends once the agent has no pending confirmations left —
      // 与 `handleConfirmationResponse` 同一条口径。
      if (
        ![...this.pendingConfirmations.values()].some(
          (p) => p.agent === pending.agent,
        )
      ) {
        this.confirmationToastAgents.delete(pending.agent);
        // 通知是按会话合并的：还有别的请求在等就留着，最后一条答完才撤
        //（spec desktop-notifications.md 故事 1 场景 4/5）。
        this.closeConfirmationNotification(pending.agent);
      }
      this.refreshSessionTree();
    }
  }

  /**
   * 停止按钮 / 确认卡拒绝：回合被用户终结，挂着的确认请求一并作废。
   *
   * 为什么得由桌面端动手：用户在确认框还挂着时点「停止」，SDK 侧不会发
   * `permissionResolved`（桥只在用户答话时发），这条记录就永久留在
   * `pendingConfirmations` 里 —— 之后该会话每个回合的「已完成」通知都被
   * `onLoadingChange(false)` 的守卫压住、侧边栏「等待确认」一直亮、那条确认
   * 系统通知一直挂在屏幕上撤不掉。
   *
   * 收尾与 `handlePermissionResolved` 同一套，只是按 agent 整批：删记录、在卡片
   * 所在 pane 撤卡、把 promise 用 `undefined` 了结 —— 语义仍是「本端不再回包」
   * （回合都没了，没有答复可发；桥那边的 `pendingPermissions` 条目是既有行为，
   * 不动）。全部删完才算等待周期结束：撤 toast 周期标记 + 关系统通知。
   *
   * **必须在 `abortMessage()` 之前调**：abort 会触发 `loading:false`，桌面端在
   * 那一刻读这张 Map 判要不要发完成通知。
   */
  private dropPendingConfirmationsFor(agent: StdioAgent): void {
    let dropped = false;
    for (const [confirmationId, pending] of this.pendingConfirmations) {
      if (pending.agent !== agent) continue;
      this.pendingConfirmations.delete(confirmationId);
      const paneId = this.paneIdForAgent(pending.agent);
      if (paneId) {
        this.postMessage({
          command: "hideConfirmation",
          paneId,
          confirmationId,
        });
      }
      pending.resolve(undefined);
      dropped = true;
    }
    if (!dropped) return;
    this.confirmationToastAgents.delete(agent);
    this.closeConfirmationNotification(agent);
    // 侧边栏「等待确认」跟着灭：不等 abort 带来的那次 loading:false 再刷。
    this.refreshSessionTree();
  }

  private handleConfirmationResponse(
    confirmationId: string,
    approved: boolean,
    decision?: PermissionDecision,
  ): void {
    const pending = this.pendingConfirmations.get(confirmationId);
    if (!pending) {
      console.warn("[DesktopHost] 收到未知确认响应:", confirmationId);
      return;
    }
    this.pendingConfirmations.delete(confirmationId);
    // The wait cycle ends once the agent has no pending confirmations left —
    // a later request may announce again (spec「后台会话确认提醒」scenario 4).
    if (
      ![...this.pendingConfirmations.values()].some(
        (p) => p.agent === pending.agent,
      )
    ) {
      this.confirmationToastAgents.delete(pending.agent);
      // 用户回到应用里点掉也算解决：窗口失焦时发出的那条通知不能留着指向
      // 一张已经消失的对话框（spec desktop-notifications.md 场景 4）。
      this.closeConfirmationNotification(pending.agent);
    }
    this.refreshSessionTree();
    if (approved) {
      pending.resolve(
        decision ?? ({ behavior: "allow" } as PermissionDecision),
      );
    } else {
      // A denied confirmation ends the turn on the user's terms — it must never
      // light the sidebar「已完成未读」green dot (the completion boundary below
      // excludes aborted turns).
      this.userAbortedAgents.add(pending.agent);
      pending.resolve({
        behavior: "deny",
        message: "用户拒绝了操作",
      } as PermissionDecision);
      // 拒绝与停止按钮同一语义：同一会话其余挂着的确认一并作废，且必须先于
      // abortMessage（它触发的 loading:false 要读这张 Map）。
      this.dropPendingConfirmationsFor(pending.agent);
      void pending.agent.abortMessage();
    }
    const paneId = this.paneIdForAgent(pending.agent) ?? this.focusedPaneId;
    this.postMessage({ command: "focusInput", paneId });
    this.postMessage({ command: "scrollToBottom", paneId });
  }

  // ------------------------------------------------------------------
  // Initial state / sessions
  // ------------------------------------------------------------------

  private async pushInitialState(): Promise<void> {
    // Prime the user-preference cache before the first config push: settings-page
    // values for language / contextLength / auto-memory come from the session
    // process's ~/.wave/settings.json, not from the local config store.
    await this.readUserPreferences(this.currentHost);
    const configurationData = this.cachedConfigurationData();
    let isAuthenticated = false;
    let authCredential: AccountCredential | undefined;
    let authUser: { id: string; email?: string } | undefined;
    try {
      const authResult = (await this.utilityClientFor(this.currentHost).request(
        "getAuthStatus",
      )) as {
        isAuthenticated: boolean;
        credential?: AccountCredential;
        user?: { id: string; email?: string };
        serverUrl: string;
      };
      isAuthenticated = authResult.isAuthenticated;
      authCredential = authResult.credential;
      authUser = authResult.user;
      if (authResult.serverUrl) {
        this.configStore.setConfiguration({ serverUrl: authResult.serverUrl });
      }
      // 服务地址随认证响应下发（窗口级，与 refreshAuthStatus 同一条链路）：
      // webview 的企业控制台 / 帮助文档按钮与「接收 Beta 版更新」开关都读它，
      // 配置回包不再携带 serverUrl。
      this.postMessage({
        command: "authStatusResponse",
        isAuthenticated: authResult.isAuthenticated,
        credential: authResult.credential,
        user: authResult.user,
        serverUrl: authResult.serverUrl,
      });
    } catch (error) {
      console.error(
        "[DesktopHost] Failed to get auth status on webview ready:",
        error,
      );
    }
    this.lastIsAuthenticated = isAuthenticated;
    // Seed the account card from the same auth query, then fetch usage in the
    // background (the card renders immediately with plan/apiQuota still null).
    this.seedAccountFromAuth(this.currentHost, {
      isAuthenticated,
      credential: authCredential,
      user: authUser ?? null,
    });
    this.pushAccountInfo();
    void this.refreshUsageForHost(this.currentHost);
    await this.pushPaneSessionState(this.focusedPaneId);
    this.pushAppLevelState(configurationData);
  }

  /**
   * 窗口级（应用级）状态的启动下发——**不打 paneId**，与用户操作时的广播同一条
   * 通道：桌面端的 root 实例渲染窗口壳/侧边栏/设置页，而 root 在分屏 rows 可见时
   * 不消费带 paneId 的 setInitialState（forThisPane），所以这些值放进 pane 快照
   * 就永远送不到真正使用它们的实例（症状=重启后「接收 Beta 版更新」开关回落到
   * 默认关闭、主题选中项回落到跟随系统，spec desktop-distribution「接收 Beta 版更新」
   * 场景 3 /「主题设置」场景 1）。因此 theme/updateChannel/通知设置/全局配置一律
   * 走窗口级：desktopThemeChange / desktopThemeSource / desktopUpdateChannel /
   * desktopNotificationSettings / configurationResponse。
   */
  private pushAppLevelState(
    configurationData: DesktopConfigData = this.cachedConfigurationData(),
  ): void {
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
    this.postMessage({
      command: "desktopThemeSource",
      source: this.configStore.getThemeSource(),
    });
    this.postMessage({
      command: "desktopUpdateChannel",
      channel: this.configStore.getUpdateChannel(),
    });
    this.postMessage({
      command: "desktopNotificationSettings",
      levels: this.configStore.getNotificationLevels(),
      sound: this.configStore.getNotificationSound(),
      drawAttention: this.configStore.getNotificationDrawAttention(),
    });
    this.broadcastKeepAwakeSettings();
    this.postMessage({
      command: "configurationResponse",
      configurationData,
    });
  }

  /**
   * Push one pane's cached state to the webview (tagged with paneId). Unlike
   * pushInitialState this does NOT re-query auth/config — used on session,
   * workdir and pane switches where only the view changes.
   *
   * Only pane-scoped data belongs here. Window-level state (theme / update
   * channel / global configuration) is pushed untagged via pushAppLevelState,
   * because the instances that render the shell, sidebar and settings page are
   * not the ones that consume this pane-tagged snapshot.
   */
  private async pushPaneSessionState(paneId: string): Promise<void> {
    const agent = this.agentForPane(paneId);
    // Workflow runs refresh in the background — a live remote session's RPC
    // round trip (SSH hop) must not delay the session switch. The cache shows
    // immediately; refreshWorkflowRuns supersedes it when the response lands.
    if (agent) {
      void this.refreshWorkflowRuns(paneId);
    }
    // 现取首屏那一页（spec ui/message-rendering-system.md「首屏一页，上翻按需
    // 取更早」）——回包直接进快照，宿主不留引用。更早的历史由用户上翻时按游标
    // 再来要（`loadEarlierMessages`）。
    //
    // 恢复还在路上（pending）时不拉：这一刻界面被遮罩盖着、绑定的是旧 agent，
    // 多一次 RPC 只会拖慢遮罩出现，而且这次快照的列表随后会被恢复落地那次整份
    // 替换 —— 所以让界面先留着现状（keepMessages）。
    //
    // 拉取失败同样让界面维持现状、**不推空列表**（那会被读成"这条会话没了"），
    // 恢复态也不清：下一次推送再试。
    const pending = this.pendingRestores.get(paneId);
    const pullTarget = pending ? undefined : agent;
    // 首屏只取一页（spec「首屏一页，上翻按需取更早」）：更早的内容由页面滚到顶时
    // 用 `loadEarlierMessages` 一页页往前面接。
    const pulled = pullTarget ? await this.pullMessages(pullTarget) : undefined;
    const page = pulled?.page;
    let messages = pullTarget ? page?.messages : pending ? undefined : [];
    let hasEarlier = page?.hasMore === true;
    // 转录超过上限时更早那段读不出来：界面据此在历史顶端说明一句（见
    // `MessageWindowResult.truncated`）。
    let truncated = page?.truncated === true;
    // The pane binding may have changed while the pull was in flight (a restore
    // completed / a new session selected). Re-read everything at send time so
    // the pushed message is self-consistent; the pending entry is also resolved
    // here so a stale overlay can never clobber a completed restore.
    const current = this.agentForPane(paneId);
    // 会话在托管进程里已经不存在（手机 / 远控页把这条删了，或其它客户端
    // destroy 了它）：pool 里那个 agent 是僵尸，这条会话的条目与分屏绑定都得
    // 作废——否则每次点它都只是「读消息失败 → keepMessages」，界面看不出任何
    // 反应，条目还永远留在侧边栏。清理后由下面的新会话推送收尾。
    if (
      pullTarget &&
      pullTarget === current &&
      pulled?.error !== undefined &&
      !this.configRecreateInFlight &&
      this.isUnrecoverableSessionError(
        pulled.error instanceof Error
          ? pulled.error.message
          : String(pulled.error),
      )
    ) {
      await this.forgetVanishedSession(pullTarget);
      return;
    }
    // The pull came from an agent this pane no longer shows: sending that list
    // would paint the incoming conversation with the outgoing one's history.
    // Leave the list out (keepMessages) instead — the rebind that won the race
    // pushes the right one.
    if (pullTarget && current !== pullTarget) {
      messages = undefined;
      hasEarlier = false;
      truncated = false;
    }
    const keepMessages = messages === undefined;
    const pendingConfirmations = Array.from(this.pendingConfirmations.entries())
      .filter(([, p]) => p.agent === current)
      .map(([confirmationId, p]) => ({
        confirmationId,
        toolName: p.toolName,
        confirmationType: p.confirmationType,
        toolInput: p.toolInput,
        planContent: p.planContent,
        suggestedPrefix: p.suggestedPrefix,
        permissionMode: p.permissionMode,
        outsideSafeZoneDirectory: p.outsideSafeZoneDirectory,
        oldContent: p.oldContent,
      }));

    const credential = this.accountCache.get(this.currentHost)?.credential;
    this.postMessage({
      command: "setInitialState",
      paneId,
      // keepMessages: the list is left out of the payload and the renderer keeps
      // what it already has — only for the two cases above (a restore in
      // flight, or a failed pull). Every other caller sends the real list.
      messages: messages ?? [],
      hasEarlier,
      truncated,
      ...(keepMessages ? { keepMessages: true } : {}),
      tasks: current?.tasks ?? [],
      backgroundTasks: current?.backgroundTasks ?? [],
      workflowRuns: this.workflowRuns.get(paneId) ?? [],
      inputContent: this.inputDrafts.get(this.draftKeyForPane(paneId)) ?? "",
      isStreaming: current?.isStreaming ?? false,
      isCommandRunning: current?.isCommandRunning ?? false,
      isCompacting: current?.isCompacting ?? false,
      // While a restore is pending the pane already shows the target session,
      // so the session override comes from the pending target, not the
      // still-bound old agent (which only feeds the overlay's underlying view).
      isRestoring: !!pending,
      session: pending
        ? {
            id: pending.sessionId,
            sessionType: "main",
            workdir: pending.workdir,
            lastActiveAt: new Date(),
            latestTotalTokens: 0,
            // The restored transcript isn't loaded yet — backfill the header title
            // from the session index like the post-restore push does.
            firstMessage:
              this.configStore
                .getSessionIndex()
                .find((e) => e.sessionId === pending.sessionId)?.title ||
              undefined,
            // 恢复落地前就要把「目录缺失」带给渲染端：点进一条目录没了的
            // 会话时，扫光遮罩下面/落地之后都该是恢复提示，而不是一个能打字的
            // 输入框（spec「会话目录缺失后的恢复」场景 3）。
            ...(this.folderMissingFor(
              this.hostState.get(paneId) ?? LOCAL_HOST,
              pending.workdir,
            ) === true
              ? { folderMissing: true }
              : {}),
          }
        : current?.sessionId
          ? {
              id: current.sessionId,
              sessionType: "main",
              workdir: this.sessionRootOf(current),
              lastActiveAt: new Date(),
              latestTotalTokens: current.latestTotalTokens,
              // Backfill the header title from the session index: after compaction
              // the pushed messages start at the compact boundary, so the webview
              // can no longer derive the first user message itself.
              firstMessage:
                this.configStore
                  .getSessionIndex()
                  .find((e) => e.sessionId === current.sessionId)?.title ||
                undefined,
              ...(this.folderMissingFor(
                this.hostForAgent(current),
                this.sessionRootOf(current),
              ) === true
                ? { folderMissing: true }
                : {}),
            }
          : undefined,
      pendingConfirmations,
      permissionMode: current?.getPermissionMode(),
      queuedMessages: current?.queuedMessages ?? [],
      isAuthenticated: this.lastIsAuthenticated,
      // 凭据形态（spec desktop-account「认证方式」）：发送入口的禁用判据读它。
      // 还没查过该主机（accountCache 无条目）时不带 —— webview 回落 isAuthenticated。
      ...(credential ? { credential } : {}),
      workdir: current?.currentWorkdir,
    });

    // 恢复已经收口（这一次推送里 isRestoring 为假）——启动进度文案到此为止。显式
    // 清一次，覆盖「最后一步没报成 / 工具依赖失败但加载态还在」的窗口：界面上的
    // 那行文字不能跟着停在 100% 之前的某一步。
    if (!pending) this.setPaneStage(paneId, null);

    // 插件 mod 面板不走 setInitialState：它有自己的一条旁路通道（spec
    // ecosystem/plugin-mods.md）。webview 重建 / 切到另一个 pane 后靠这份元信息
    // 恢复 mod tab，否则用户得等 mod 下一次 `$.ui.invalidate` 才能再看到面板。
    // 回放的都是 `stale` 帧（新 surface 手里没有树），由 webview 自己来要。
    if (current) {
      const agent = current;
      void agent
        .getModPanels()
        .then((panels) => {
          // 取元信息期间 pane 可能已换绑（恢复落地 / 切会话），旧 agent 的面板
          // 不能画到新会话上。
          if (panels.length === 0 || this.agentForPane(paneId) !== agent)
            return;
          for (const payload of panels) {
            this.postMessage({
              command: "desktopModPanelUpdate",
              paneId,
              payload,
            });
          }
        })
        .catch(() => {});
    }
  }

  /**
   * Refresh the sidebar session tree (FR-020). Data comes entirely from the
   * desktop session index (FR-024) — no stdio listSessions calls and no
   * recent-workdirs involvement. Groups are derived by clustering index
   * entries on `workdir`, ordered by each group's latest `createdAt`
   * descending; sessions within each group are sorted by `createdAt`
   * descending. The order is stable — only creating or deleting a session
   * moves entries — so the keyboard cycle order always matches what the
   * sidebar shows.
   */
  /**
   * 会话目录是否已经不在了 —— **只有本机会话才下这个结论**。
   *
   * 远端主机探测不到（隧道断了 / daemon 没起来）与「目录确实不存在」在传输层是
   * 两件事，而这里只能同步判一次；远端一律返回 `undefined`（= 不置字段），
   * 免得把「主机不可达」渲染成「目录缺失」并给出恢复入口
   * （desktop-sessions.md「会话目录缺失后的恢复（换文件夹继续）」场景 1 末句、
   * desktop-remote.md「远端主机不可达时不得删除会话」）。
   */
  private folderMissingFor(
    host: string,
    dir: string | undefined,
  ): boolean | undefined {
    if (host !== LOCAL_HOST || !dir) return undefined;
    return !fs.existsSync(dir);
  }

  private refreshSessionTree(): void {
    const index = this.configStore.getSessionIndex();
    // Sessions on different hosts never share a group, even at the same path.
    const byGroup = new Map<string, SessionIndexEntry[]>();
    for (const entry of index) {
      const key = `${entry.host}\u0000${entry.workdir}`;
      const list = byGroup.get(key);
      if (list) {
        list.push(entry);
      } else {
        byGroup.set(key, [entry]);
      }
    }
    if (byGroup.size === 0) {
      if (this.sessionTree.length > 0) {
        this.sessionTree = [];
        this.postMessage({ command: "desktopSessionTree", groups: [] });
      }
      return;
    }
    const sortedGroups = [...byGroup.values()].map((entries) => {
      const sorted = entries.sort((a, b) => b.createdAt - a.createdAt);
      return { host: sorted[0].host, workdir: sorted[0].workdir, sorted };
    });
    sortedGroups.sort((a, b) => b.sorted[0].createdAt - a.sorted[0].createdAt);
    const agentsWithPendingConfirmation = new Set(
      [...this.pendingConfirmations.values()].map((p) => p.agent),
    );
    this.sessionTree = sortedGroups.map(({ host, workdir, sorted }) => ({
      host,
      // Group-level probe: 分组目录自己还在不在 —— 侧栏标题行尾那颗「新建对话」
      // 按它决定渲不渲染（用的是 group.workdir，不是会话的 cwd，所以不能用
      // 下面逐会话的 folderMissing 反推：worktree 会话的 cwd 是 worktree 路径）。
      ...(this.folderMissingFor(host, workdir) === true
        ? { folderMissing: true }
        : {}),
      // Sidebar group header: 「Ubuntu (WSL)」 / the connection name rather than
      // the raw host id (spec docs/specs/desktop/desktop-wsl.md 场景 16/17).
      hostLabel: this.displayLabelForHost(host),
      workdir,
      sessions: sorted.map((s) => {
        const agent = this.agents.get(this.agentKey(s.host, s.sessionId));
        // The directory this session actually lives in — the worktree path for a
        // worktree session, not its grouping key.
        const missing = this.folderMissingFor(host, s.cwd ?? s.workdir);
        return {
          sessionId: s.sessionId,
          title: s.title,
          lastActiveAt: s.lastActiveAt,
          // 侧栏「创建日期」筛选按创建时间分档（不是最后活跃时间）。老索引条目
          // 在 configStore 读取时已回填为 lastActiveAt（见 backfillCreatedAt）。
          createdAt: s.createdAt,
          hasWorktree: !!s.worktree,
          running: agent?.isStreaming ?? false,
          // 侧栏蓝点（spec desktop-sessions.md 场景 26）。只置 true —— `false`
          // 与「没有 agent」在渲染端同义，与 folderMissing 同一个取舍。
          ...(agent && this.backgroundWorkAgents.has(agent)
            ? { runningBackgroundWork: true }
            : {}),
          waitingConfirmation: agent
            ? agentsWithPendingConfirmation.has(agent)
            : false,
          newCompleted: agent ? this.newCompletedAgents.has(agent) : false,
          // 只置 true：`false` 与「没探过（远端）」在渲染端同义，没必要多一个字段。
          ...(missing === true ? { folderMissing: true } : {}),
        };
      }),
    }));
    this.postMessage({
      command: "desktopSessionTree",
      groups: this.sessionTree,
    });
  }

  /** Upsert an agent's session into the desktop-owned session index (FR-024). */
  private registerSessionInIndex(
    agent: StdioAgent,
    sessionId: string,
    title = "",
  ): void {
    // Anchor to the session's stable root (initialize-time cwd), not
    // `currentWorkdir` — the CLI broadcasts workdirChange when the agent
    // bash-cd's into a subdir, and that transient cwd must never become the
    // (host, workdir) group key, or the conversation "promotes" itself into a
    // new subdir-named sidebar group on the next re-registration (rename).
    const cwd = agent.sessionCwd ?? agent.currentWorkdir;
    if (!cwd || !this.configStore) return;
    const existing = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    // An agent without worktree context must never clobber the persisted
    // worktree info of an existing entry. `sessionWorktree` is the last resort
    // for a session this app never created — a `/resume` pick off disk, which
    // has no entry until now: without it, deleting that conversation would
    // leave its worktree and branch on disk (and its confirmation would not
    // mention them). A hook-based tree names no branch (its removal belongs to
    // the `WorktreeRemove` hook), so it is recorded as an empty one.
    const engineWorktree = agent.sessionWorktree;
    const worktreeInfo =
      this.agentWorktreeInfo.get(agent) ??
      existing?.worktree ??
      (engineWorktree
        ? { ...engineWorktree, branch: engineWorktree.branch ?? "" }
        : undefined);
    // Worktree sessions group under the original repo root (workdir) while the
    // agent's actual working directory (cwd) stays the worktree path (FR-024).
    // `sessionRepoRoot` covers the sessions this app has no worktree record for
    // — a `/resume` pick off disk (CLI-created worktree session) or a re-attach
    // of a live one: the CLI derives it from the session root, so the group is
    // the repo root instead of a worktree path.
    this.configStore.upsertSession({
      sessionId,
      host: this.hostForAgent(agent),
      // An established title wins; a re-registration must never wipe it.
      title: title || existing?.title || "",
      workdir: worktreeInfo?.repoRoot ?? agent.sessionRepoRoot ?? cwd,
      cwd,
      // First registration pins the creation time; re-registrations keep it so
      // sidebar order only changes when a session is created or deleted.
      createdAt: existing?.createdAt ?? Date.now(),
      lastActiveAt: Date.now(),
      worktree: worktreeInfo,
    });
  }

  /**
   * FR-024: the CLI assigns the sessionId during initialize() without emitting
   * sessionIdChange, so a brand-new session never reaches the index through
   * that notification. Register it once real content exists (first user
   * message / restored history), deriving the sidebar title from the first
   * user message — the same 30-char rule the webview header uses.
   *
   * 标题来源只有两处（宿主不再有数组可翻）：SDK 的 `threadSummary.firstUserText`
   * （线程首条，列表从压缩点开始、里面可能已经没有它了），以及触发登记的那条
   * 用户消息事件载荷——新会话的第一条消息到达时 summary 还没被拉到，只能用它。
   */
  private ensureSessionRegistered(agent: StdioAgent, message?: Message): void {
    const sessionId = agent.sessionId;
    if (!sessionId || !this.configStore) return;
    const existing = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    if (existing?.title) return;
    this.registerSessionInIndex(
      agent,
      sessionId,
      sessionTitleFrom(
        agent.threadSummary?.firstUserText ?? firstUserTextOf(message),
      ),
    );
    this.refreshSessionTree();
  }

  /** Bump lastActiveAt after streaming settles. */
  private touchSessionInIndex(agent: StdioAgent): void {
    if (!agent.sessionId || !this.configStore) return;
    this.configStore.touchSession(agent.sessionId, Date.now());
  }

  /**
   * `/remote-control` 弹窗：把「这个分屏的会话是否正被手机接管」查出来/连上/断开。
   *
   * 目标 agent 是**这个分屏自己的** `wave --stdio` 子进程 `agentForPane(pid)`，
   * 不是常驻 daemon：手机要在哪套会话上做审批，就得由持有那套会话的进程去连
   * relay（见 `remoteControlSink` 头注）。桌面端每个分屏一个子进程，所以连/断
   * 的作用域是「这个分屏的那台子进程」，与「哪个分屏点了按钮」一致。
   *
   * 回复不带 paneId、按 requestId 归属（同 `sessionRenamed`）：被问的是进程级
   * 的 relay 链路，不是某个分屏的渲染状态，弹窗用 requestId 丢弃晚到的旧快照。
   */
  private async handleRemoteControl(
    action: string,
    name: string | undefined,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const reply = (payload: {
      snapshot?: RemoteControlSnapshot;
      error?: string;
    }): void =>
      this.postMessage({
        command: "remoteControlResponse",
        requestId,
        ...payload,
      });
    try {
      const agent = this.agentForPane(paneId);
      if (!agent) throw new Error("会话尚未就绪，请稍后再试");
      reply({
        snapshot:
          action === "connect"
            ? await agent.remoteControlConnect(name)
            : action === "disconnect"
              ? await agent.remoteControlDisconnect()
              : await agent.remoteControlStatus(),
      });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * 会话重命名（spec session-management.md「会话自定义标题（重命名）」/
   * desktop-sessions.md 同故事）。
   *
   * 权威存储是会话自己的 JSONL 文件里的 `custom-title` 保留条目，因此写盘必须
   * 经**拥有该会话的主机**执行（远端会话走 ssh 那侧的 `wave --stdio`，本地会话走
   * 本地）——标题因此对 CLI、插件端、桌面端一致可见。桌面同时把标题写进会话索引
   * （侧边栏、恢复后的头部都读它）；写盘失败一律回 `ok:false`，界面据
   * 此回滚乐观标题，绝不「只写了本地索引」就报成功。
   */
  private async handleRenameSession(
    sessionId: string,
    title: string,
    requestId: string,
  ): Promise<void> {
    const trimmed = title.trim();
    const reply = (ok: boolean, error?: string): void =>
      this.postMessage({
        command: "sessionRenamed",
        requestId,
        sessionId,
        title: trimmed,
        ok,
        error,
      });
    if (!trimmed) {
      // 空标题不是「清除标题」的信号（spec session-management.md 场景 7）。
      reply(false, "标题不能为空");
      return;
    }
    const entry = this.configStore
      ?.getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const agent = this.agents.get(this.agentKey(host, sessionId));
    // 会话文件所在项目目录：worktree 会话的文件在 worktree 路径（cwd）下，不是
    // 仓库根（workdir）；尚未登记的会话用绑定 agent 的稳定根（同 registerSessionInIndex
    // —— bash cd 会把 currentWorkdir 漂移到子目录，绝不能用它定位会话文件）。
    const workdir =
      entry?.cwd ??
      agent?.sessionCwd ??
      agent?.currentWorkdir ??
      entry?.workdir;
    if (!workdir) {
      reply(false, "找不到该会话的工作目录");
      return;
    }
    try {
      await this.utilityClientFor(host).request("renameSession", {
        sessionId,
        workdir,
        title: trimmed,
      });
    } catch (error) {
      reply(false, error instanceof Error ? error.message : String(error));
      return;
    }
    // 索引标题与文件里的自定义标题必须一起更新（否则重启后侧边栏又变回旧标题）。
    if (agent) {
      this.registerSessionInIndex(agent, sessionId, trimmed);
    } else if (entry && this.configStore) {
      this.configStore.upsertSession({ ...entry, title: trimmed });
    }
    this.pushSessionTitle(sessionId, trimmed);
    reply(true);
  }

  /**
   * 重命名成功后把新标题推到所有显示它的界面：每个绑定了该会话的 pane 头部
   * （pane-tagged `updateCurrentSession`）与侧边栏（`desktopSessionTree`）。
   */
  private pushSessionTitle(sessionId: string, title: string): void {
    for (const pane of this.panes) {
      const agent = pane.agent;
      if (!agent || agent.sessionId !== sessionId) continue;
      this.postMessage({
        command: "updateCurrentSession",
        paneId: pane.paneId,
        session: {
          id: sessionId,
          sessionType: "main",
          workdir: this.sessionRootOf(agent),
          lastActiveAt: new Date(),
          latestTotalTokens: agent.latestTotalTokens,
          customTitle: title,
          // 标题更新不能顺带把「目录缺失」抹掉：渲染端按这个字段决定要不要显示
          // 恢复提示，缺字段等于「目录正常」。
          ...(this.folderMissingFor(
            this.hostForAgent(agent),
            this.sessionRootOf(agent),
          ) === true
            ? { folderMissing: true }
            : {}),
        } as SessionMetadata,
      });
    }
    this.refreshSessionTree();
  }

  /**
   * FR-025: destroy the live agent (if any), remove from index, best-effort
   * worktree+branch cleanup. Deleting the active session moves to a fresh page
   * — back to the repo root for a worktree session, otherwise a new session.
   */
  private async handleDeleteSession(sessionId: string): Promise<void> {
    if (!this.configStore) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const target = this.agents.get(this.agentKey(host, sessionId));
    const boundPaneIds = this.panes
      .filter(
        (p) =>
          p.agent !== null &&
          (p.agent === target || p.agent.sessionId === sessionId),
      )
      .map((p) => p.paneId);

    if (target) {
      this.agents.delete(this.agentKey(host, sessionId));
      this.agentHosts.delete(target);
      this.agentWorktreeInfo.delete(target);
    }

    // A deleted session must never come back. Two stale references can still
    // point at it and would re-register it on the next action:
    //  1. The frozen Ctrl+Tab cycle order (sessionCycleSnapshot) — its only
    //     invalidation is the current-session comparison in
    //     activateAdjacentSession, which does NOT fire when the deleted
    //     session is not the focused pane's current one. Drop the whole
    //     snapshot so the next press re-derives from the refreshed tree.
    //  2. An in-flight restore still heading for the deleted id (spec
    //     「恢复加载期间删除会话」) — runPaneRestore re-registers on landing.
    //     Cancelling the pending entry makes its token checks discard the
    //     half-spawned agent instead.
    this.sessionCycleSnapshot = null;
    this.sessionCycleIndex = -1;
    for (const pane of this.panes) {
      if (this.pendingRestores.get(pane.paneId)?.sessionId === sessionId) {
        this.pendingRestores.delete(pane.paneId);
        // Drop the sweep overlay and fall back to the pane's previous agent.
        void this.pushPaneSessionState(pane.paneId);
      }
    }

    // Every pane showing the deleted session closes; a sole pane resets to a
    // fresh session below instead. Detach before the reset and destroy in the
    // background: Agent.destroy() is slow (telemetry shutdown, MCP/LSP
    // cleanup), and awaiting it here would let the replacement view below
    // clobber a session the user selects in the meantime.
    let resetSolePane = false;
    for (const paneId of boundPaneIds) {
      // Kill the pane's PTY before any worktree cleanup below — a shell still
      // sitting in the worktree directory would break its removal.
      this.terminalManager.killForPane(paneId);
      if (this.panes.length > 1) {
        this.handleClosePane(paneId);
      } else {
        this.bindAgentToPane(paneId, null);
        resetSolePane = true;
      }
    }
    // Write-ahead intent for the session's own worktree (spec desktop-sessions.md
    //「删除 worktree 会话失败后的自动回收」场景 1): written BEFORE the index entry
    // disappears and before the (slow) destroy, so quitting mid-flight leaves a
    // ledger record instead of a directory nothing names. Dropped again below
    // when the probe finds nothing left to clean.
    const worktree = entry?.worktree;
    if (worktree) {
      this.configStore.beginPendingWorktreeRemoval({
        host,
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
        hookBased: worktree.hookBased,
      });
    }

    // Destroy the agent BEFORE removing its worktree directory. The agent's
    // cwd is the worktree path, and Agent.destroy() flushes the session file
    // (which resolves the worktree path via realpath). Previously destroy and
    // removeWorktree raced as independent fire-and-forget calls — the fast
    // `git worktree remove` deleted the directory before the slow destroy
    // reached saveSession, leaving it failing ENOENT and losing the trailing
    // messages. Keep both backgrounded (no UI block) but sequence them:
    // removeWorktree runs only after destroy resolves. destroy() does not
    // dispose the shared stdio client, so the connection stays alive for
    // removeWorktree to reuse.
    const destroyPromise = target
      ? this.destroyAgent(target, `delete session ${sessionId}`)
      : Promise.resolve();

    this.configStore.removeSession(sessionId);
    // 已经发出去的系统通知一并撤掉：会话没了，不能留一条点进去指向空的通知
    // （spec desktop-notifications.md 故事 1 场景 7 管「发出前跳过」，这里是
    // 「发出后删除」那一侧）。
    this.notifications.close({ host, sessionId });
    // The conversation (and its per-session draft) is gone.
    this.inputDrafts.delete(`session:${sessionId}`);
    // The session is gone — release every tunnel it referenced. Tunnels are
    // session-scoped (scenario 18): deleting a session is one of the only ways
    // a physical ssh forward closes, alongside the process dying on its own and
    // the app quitting.
    this.portForwardManager.releaseSession(sessionId);
    // Update the sidebar right away — the worktree cleanup below runs in the
    // background and must not hold back the tree refresh.
    this.refreshSessionTree();
    // 删会话顺手停掉它在**这个工作根**上起的服务（场景 27）。服务按工作根归属、
    // 不是按会话，所以同目录下还有别的会话就一条都不能停。工作根取索引里的
    // `cwd`（worktree 会话就是工作树路径），与卡片按会话工作根过滤的口径一致；
    // 会话中途 EnterWorktree 搬过家的，索引不追这个转变，那种情况留给退出时收尾。
    const devServerRoot = entry?.cwd;
    if (
      devServerRoot !== undefined &&
      !this.configStore
        .getSessionIndex()
        .some((e) => e.sessionId !== sessionId && e.cwd === devServerRoot)
    ) {
      void this.devServers.stopForWorkdir(path.resolve(devServerRoot));
      // 这个工作根已经没有会话在用了：连 1s 的配置文件轮询一起收掉，否则浏览过
      // 的每个项目都会永久挂一组轮询（下次该目录再有会话时 sync 会重新挂上）。
      this.unwatchDevServerConfig(path.resolve(devServerRoot));
    }

    if (resetSolePane) {
      let repoRootExists = false;
      const repoRoot = entry?.worktree?.repoRoot;
      if (repoRoot) {
        try {
          repoRootExists = await this.pathExistsOn(host, repoRoot);
        } catch (error) {
          // Host unreachable — never navigate into a dead host's repo root;
          // fall back to a fresh session (the worktree cleanup below fails
          // best-effort, which is fine: the session is already deleted).
          if (!(error instanceof RemoteHostUnreachableError)) throw error;
          console.warn(
            `[DesktopHost] 删除会话后无法连接主机 ${host}，跳过回到仓库目录`,
          );
        }
      }
      if (repoRootExists && repoRoot) {
        await this.activateWorkdir({ host, dir: repoRoot });
      } else {
        await this.handleNewSession(undefined, true);
      }
    }

    if (worktree) {
      // `git worktree remove` on a directory that is already gone fails with
      // "not a working tree" and leaves nothing to clean — the common case
      // since「换文件夹继续」: the user deletes a worktree session whose
      // directory was removed by hand (spec desktop-sessions.md 边界情况
      // 「删除 worktree 会话时 worktree 已被外部删除：git 清理命令失败不得
      // 阻塞删除流程」). Probe first and skip the doomed cleanup entirely; an
      // unreachable host is not a verdict about the directory, so it keeps the
      // attempt (removeWorktree reports the failure).
      let worktreeExists = true;
      try {
        worktreeExists = await this.pathExistsOn(host, worktree.path);
      } catch (error) {
        if (!(error instanceof RemoteHostUnreachableError)) throw error;
        console.warn(
          `[DesktopHost] 删除会话时无法连接主机 ${host}，仍尝试清理 worktree ${worktree.path}`,
        );
      }
      if (worktreeExists) {
        void destroyPromise.then(() =>
          this.removeWorktree(host, {
            path: worktree.path,
            branch: worktree.branch,
            repoRoot: worktree.repoRoot,
            hookBased: worktree.hookBased,
          }),
        );
      } else {
        // Nothing on disk to clean (场景 10): the intent above has no leftover
        // to point at, so it must not stay behind as an eternal retry.
        this.configStore.dropPendingWorktreeRemoval(host, worktree.path);
      }
    }
  }

  /**
   * 「换文件夹继续」（spec desktop-sessions.md「会话目录缺失后的恢复（换文件夹
   * 继续）」场景 4/5/6）：把一条本地会话的转录搬进新目录、把它重新锚定到那儿，
   * 再在新目录里重新拉起这条会话。
   *
   * 顺序是有意的：先拆活 agent（CLI 的 `busy` 拒绝判的就是它还握着旧路径、会继续
   * 往旧转录追加），再让 CLI 搬文件，**最后**才动索引并 respawn。任何一步失败都
   * 停在那儿 —— 索引不改、不 respawn，会话仍是那条能进入、历史读得到的缺目录会话。
   */
  private async handleRelocateSession(
    sessionId: string,
    workdir?: string,
  ): Promise<void> {
    if (!this.configStore || !sessionId) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    if (!entry) {
      // 不在索引里 = 还没产生过任何消息的「新对话」（首条消息到达时才登记，见
      // ensureSessionRegistered）。这种会话没有转录要搬，但它是分屏里真实存在
      // 的一场会话：最近目录被删掉之后新开的那一场就长这样，恢复提示的「选择
      // 文件夹」必须能把它救出来，而不是报「找不到该会话」（用户上报的现象）。
      await this.relocateBlankSession(sessionId, workdir);
      return;
    }
    const host = entry.host;
    // 会话文件所在的目录：worktree 会话在 worktree 路径（cwd）下，不是分组用的
    // 仓库根（workdir）。
    const fromDir = entry.cwd ?? entry.worktree?.path ?? entry.workdir;
    if (host !== LOCAL_HOST) {
      // 本期范围：远端会话的目录缺失检测与恢复都不做（spec 边界情况如实记为
      // 限制）—— 给一条明确的拒绝，别让按钮静默失败。
      this.showToast({ message: "远端会话暂不支持更换目录", type: "error" });
      return;
    }

    let newDir = workdir;
    if (!newDir) {
      if (!this.mainWindow) return;
      const picked = await dialog.showOpenDialog(this.mainWindow, {
        title: "选择新的工作目录",
        properties: ["openDirectory", "createDirectory"],
      });
      // 取消是用户改主意，不是失败：不提示、不动任何状态。
      if (picked.canceled || !picked.filePaths[0]) return;
      newDir = picked.filePaths[0];
    }
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(newDir)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      this.showToast({
        message: `目标文件夹不存在：${newDir}`,
        type: "error",
      });
      return;
    }
    // 已经就是这个目录：没有要搬的东西，也不算失败。
    if (path.resolve(newDir) === path.resolve(fromDir)) return;

    // 活 agent 必须先拆掉——CLI 的 `busy` 拒绝判的就是它。销毁路径与
    // handleDeleteSession 一致（池子 + 工作树记录 + 终端），但**不删索引、不关
    // pane**：这条会话马上要在新目录里被重新拉起来。
    const live = this.agents.get(this.agentKey(host, sessionId));
    // 正在生成 / 挂着待确认时不许搬：下一步是「先拆掉活 agent」，那一轮的输出与
    // 用户还没答的确认会被静默扔掉。等这一轮收尾再搬（比 CLI 的 `busy` 拒绝更靠
    // 前——桌面端自己先拆，CLI 那层根本见不到 busy）。
    const waitingConfirmation =
      live !== undefined &&
      [...this.pendingConfirmations.values()].some((p) => p.agent === live);
    if (live && (live.isStreaming || waitingConfirmation)) {
      this.showToast({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      });
      return;
    }
    const paneIds = this.panes
      .filter(
        (p) =>
          p.agent !== null &&
          (p.agent === live || p.agent.sessionId === sessionId),
      )
      .map((p) => p.paneId);
    const pid = paneIds[0] ?? this.focusedPaneId;
    // 还有一次恢复在飞的话，它指向旧目录、落地后会把会话按旧目录重新登记回来 ——
    // 清掉，让下面这次 respawn 独占这个分屏。
    if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
      this.pendingRestores.delete(pid);
    }
    if (live) {
      this.agents.delete(this.agentKey(host, sessionId));
      this.agentHosts.delete(live);
      this.agentWorktreeInfo.delete(live);
      for (const paneId of paneIds) {
        // 终端跟着会话走：新绑定的会话组会自己重开一个（同 handleDeleteSession）。
        this.terminalManager.killForPane(paneId);
        this.bindAgentToPane(paneId, null);
      }
      await this.destroyAgent(live, `relocate session ${sessionId}`);
    }
    // 失败时把刚才拆掉的活会话按原目录还回去：会话必须仍是「能进入、历史读得到」
    // 的缺目录态（spec 场景 6），而不是被这次失败的搬迁留在空分屏里。
    const putBackLiveSession = (): void => {
      if (!live) return;
      this.startPaneRestore(pid, { sessionId, workdir: fromDir, host });
      void this.runPaneRestore(pid, {
        sessionId,
        workdir: fromDir,
        host,
        entry,
      });
    };

    let reply: RelocateSessionResult | RelocateSessionRefusal;
    try {
      reply = (await this.utilityClientFor(host).request(
        RELOCATE_SESSION_TRANSCRIPT_RPC,
        { sessionId, fromWorkdir: fromDir, toWorkdir: newDir },
      )) as RelocateSessionResult | RelocateSessionRefusal;
    } catch (error) {
      putBackLiveSession();
      this.showToast({
        message: `更换目录失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }
    // 判别口径：成功回执**没有** `ok` 字段，只有拒绝回执才带 `ok: false`
    // （别写成 `ok !== true`，那会把每一次成功都当拒绝）。
    if ("ok" in reply && reply.ok === false) {
      putBackLiveSession();
      this.showToast({
        message: `更换目录失败：${relocateRefusalText(reply.reason)}`,
        type: "error",
      });
      return;
    }
    const result = reply as RelocateSessionResult;

    // 索引跟着搬：分组键（workdir）与实际工作目录（cwd）都换成新目录。worktree
    // 记录作废——那棵树已经不在原来那个仓库里了，留着只会让「删除会话」去清理
    // 一个不存在的 worktree。
    const moved: SessionIndexEntry = {
      ...entry,
      workdir: newDir,
      cwd: newDir,
      worktree: undefined,
    };
    this.configStore.upsertSession(moved);

    // 在新目录里重新拉起这条会话，回到它原来的分屏：startPaneRestore 先让界面
    // 切到目标会话（扫光遮罩），runPaneRestore 在后台 spawn + restore。
    this.startPaneRestore(pid, { sessionId, workdir: newDir, host });
    void this.runPaneRestore(pid, {
      sessionId,
      workdir: newDir,
      host,
      entry: moved,
    });
    this.refreshSessionTree();

    if (result.headerUpdated === false) {
      // 老转录没有 metadata 头：「重启后靠头里的 workdir 选目录」那步会退回调用
      // 方目录，历史不一定还找得到（spec 场景 5 要求的告警）。
      this.showToast({
        message: "会话已在新目录，但历史可能无法在重启后保留。",
        type: "info",
      });
      return;
    }
    this.showToast({
      message: `会话已移到 ${newDir}，已复制 ${result.copiedFiles} 个文件`,
      type: "success",
    });
  }

  /**
   * 空白「新对话」的换目录（`handleRelocateSession` 开头那条分支）：它不在会话
   * 索引里（首条消息才登记）、磁盘上也没有转录，所以没有东西要搬——要做的只是把
   * 分屏里这场空会话按新目录重新开一个。
   *
   * 为什么会走到这儿：新对话的目录取自最近目录（这一侧不探测存在性，CLI 也不校验
   * workdir），目录被删掉之后分屏就成了「空白会话 + 目录缺失」，输入框被恢复提示
   * 顶掉。这条分支就是那个提示里「选择文件夹」的落点（spec desktop-sessions.md
   * 「会话目录缺失后的恢复（换文件夹继续）」场景 3/4 对空白会话的等价物）。
   *
   * 判据是分屏里挂着的那个 agent，不是索引：空白会话只以这个形态存在。查不到它、
   * 或者它其实已经有内容（正常流程不会出现：首条消息到达时就登记了）就保持原来那句
   * 错误提示，不去猜。
   */
  private async relocateBlankSession(
    sessionId: string,
    workdir?: string,
  ): Promise<void> {
    const live = this.panes.find(
      (p) => p.agent?.sessionId === sessionId,
    )?.agent;
    if (!live) {
      this.showToast({ message: "找不到该会话", type: "error" });
      return;
    }
    // 搬迁要拆掉这个 agent，正在生成的那一轮会被静默扔掉 —— 与索引那条路同一口径。
    if (live.isStreaming) {
      this.showToast({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      });
      return;
    }
    // 有内容却没登记的会话正常流程不会出现（首条消息到达时就登记了）——不猜。
    if (this.hasMessageContent(live)) {
      this.showToast({ message: "找不到该会话", type: "error" });
      return;
    }
    const host = this.hostForAgent(live);
    if (host !== LOCAL_HOST) {
      this.showToast({ message: "远端会话暂不支持更换目录", type: "error" });
      return;
    }
    const fromDir = this.sessionRootOf(live);
    // 下面这段与 handleRelocateSession 里取目标目录那几步一致（宿主自己弹对话框、
    // 校验目录、同目录当作无事发生）；空白会话没有转录要搬，所以只走到这里。
    let newDir = workdir;
    if (!newDir) {
      if (!this.mainWindow) return;
      const picked = await dialog.showOpenDialog(this.mainWindow, {
        title: "选择新的工作目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || !picked.filePaths[0]) return;
      newDir = picked.filePaths[0];
    }
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(newDir)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      this.showToast({
        message: `目标文件夹不存在：${newDir}`,
        type: "error",
      });
      return;
    }
    if (fromDir && path.resolve(newDir) === path.resolve(fromDir)) return;
    const paneId = this.panes.find((p) => p.agent === live)?.paneId;
    if (!paneId) return;

    let agent: StdioAgent;
    try {
      agent = await this.spawnAgent({ host, workdir: newDir });
    } catch (error) {
      // 旧 agent 没动过：会话仍是那条可进入的缺目录会话（恢复提示还在，可重试）。
      this.showToast({
        message: `更换目录失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }
    // spawn 期间用户可能切走 / 分屏被关：丢掉刚拉起的 agent，别抢别人的分屏
    // （与 handleNewSession 同一条收尾）。旧 agent 由 bindAgentToPane 按「空白
    // agent」规则丢弃。
    if (this.panes.find((p) => p.paneId === paneId)?.agent !== live) {
      await this.discardAgent(agent);
      return;
    }
    // 用户为这场会话刚挑了这个目录：记进「最近目录」，下一次点「新对话」就落在这儿
    // （与 activateWorkdir 同口径；上面的失败路径一律不写）。
    this.configStore.addRecentWorkdir({ host, path: newDir });
    void this.rememberWorkdirOnHost(host, newDir);
    await this.activateAgentInPane(paneId, agent);
  }

  /**
   * FR-022/FR-023: create worktree via stdio, then switch into it. When the
   * caller passed a first message (worktree checkbox + send in one go), forward
   * it after the switch so the session starts in the worktree. `paneId` routes
   * the completion ack back to the pane that started the creation.
   */
  private async handleCreateWorktree(
    workdir: string,
    baseBranch?: string,
    name?: string,
    text?: string,
    images?: Array<{ data: string; mediaType: string }>,
    host?: string,
    paneId?: string,
  ): Promise<void> {
    const h = host ?? this.currentHost;
    // Success and failure both end the "worktree 创建中" state in the webview
    // (failure surfaces an error message / toast instead). One-shot so the
    // success path can ack early without the finally duplicating it.
    let acked = false;
    const ackCreated = (): void => {
      if (acked) return;
      acked = true;
      this.postMessage({ command: "desktopWorktreeCreated", paneId });
    };
    try {
      let result: {
        name: string;
        path: string;
        branch: string;
        baseBranch: string;
        repoRoot: string;
        isNew: boolean;
        hookBased: boolean;
      };
      try {
        result = (await this.utilityClientFor(h).request("createWorktree", {
          workdir,
          baseBranch,
          name,
        })) as typeof result;
      } catch (error) {
        this.pushSystemMessage(
          `创建 worktree 失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      let agent: StdioAgent;
      try {
        agent = await this.spawnAgent({
          host: h,
          workdir: result.path,
          // Only a genuinely new worktree fires the WorktreeCreate hook during
          // agent initialization (same as `wave -w`).
          worktreeName: result.name,
          isNewWorktree: result.isNew,
          worktreeInfo: {
            path: result.path,
            branch: result.branch,
            baseBranch: result.baseBranch,
            repoRoot: result.repoRoot,
            hookBased: result.hookBased,
          },
        });
        await this.activateAgentInPane(this.focusedPaneId, agent);
      } catch (error) {
        this.showToast({
          message: `初始化失败：${error instanceof Error ? error.message : String(error)}`,
          type: "error",
        });
        return;
      }
      // Ack now — the worktree exists and the session is live in the pane.
      // Forwarding the first message must not delay it: the sendMessage RPC
      // resolves only when the whole AI turn finishes (InteractionService
      // awaits sendAIMessage), so awaiting it first would keep the webview's
      // "worktree 创建中…" indicator stuck for the entire first response —
      // and a pane switched to a new session meanwhile inherits that stale
      // state until the ack finally lands.
      ackCreated();
      if (text) {
        await this.handleSendMessage(text, images);
      }
    } finally {
      ackCreated();
    }
  }

  /**
   * One `getWorkspaceDiff` RPC, memoised for WORKSPACE_DIFF_MEMO_TTL_MS.
   *
   * The reply is the promise itself, so callers that ask in the same frame (the
   * rail's changes card and a visible diff panel) share one round trip. `fresh`
   * — a user-pressed refresh — skips and replaces the entry; a rejected reply is
   * never kept, so the next caller retries instead of inheriting the error for
   * the rest of the window.
   */
  private workspaceDiffReply(
    host: string,
    workdir: string,
    commit: string | undefined,
    scope: string | undefined,
    fresh: boolean,
  ): Promise<unknown> {
    const key = `${host}\0${workdir}\0${commit ?? ""}\0${scope ?? ""}`;
    const now = Date.now();
    const memo = fresh ? undefined : this.workspaceDiffMemo.get(key);
    if (memo && now - memo.at <= WORKSPACE_DIFF_MEMO_TTL_MS) return memo.reply;

    const reply = (async () => {
      // A fresh launch's first query can land before the client exists.
      await this.ensureClientFor(host);
      return this.utilityClientFor(host).request("getWorkspaceDiff", {
        workdir,
        ...(commit ? { commit } : {}),
        ...(scope ? { scope } : {}),
      });
    })();
    this.workspaceDiffMemo.set(key, { at: now, reply });
    reply.catch(() => {
      if (this.workspaceDiffMemo.get(key)?.reply === reply)
        this.workspaceDiffMemo.delete(key);
    });
    this.pruneWorkspaceDiffMemo(now);
    return reply;
  }

  /** Drop entries past the window: a long session must not grow the map. */
  private pruneWorkspaceDiffMemo(now: number): void {
    for (const [key, entry] of this.workspaceDiffMemo) {
      if (now - entry.at > WORKSPACE_DIFF_MEMO_TTL_MS)
        this.workspaceDiffMemo.delete(key);
    }
  }

  /** FR-052 proxy: branch list for the new-session worktree selector. The
   * reply carries paneId so each pane consumes only its own branch list — a
   * sibling pane focusing and re-querying must not overwrite this pane. */
  private async handleListGitBranches(
    workdir: string,
    paneId?: string,
    /**
     * 指定主机：定时任务表单要按**任务**绑的那台主机问（任务可能跑在 WSL / SSH
     * 上，跟当前 pane 无关），回执也带回这个字段 —— 分屏的分支缓存按 workdir
     * 键控，表单的探测不能被它吃掉，同一路径在另一台主机上的结论也不该互相污染。
     */
    host?: string,
  ): Promise<void> {
    const h = host ?? this.hostForPane(paneId);
    const scope = host ? { host } : {};
    try {
      // A fresh launch's first query (webview mount) can land before
      // webviewReady has spawned the stdio client. Await the client instead of
      // replying null — the webview never re-queries on a null reply, which
      // would leave the branch/worktree controls hidden until the user
      // re-picks a workdir.
      await this.ensureClientFor(h);
      const result = await this.utilityClientFor(h).request("listGitBranches", {
        workdir,
      });
      this.postMessage({
        command: "desktopGitBranches",
        workdir,
        paneId,
        ...scope,
        result,
      });
    } catch {
      this.postMessage({
        command: "desktopGitBranches",
        workdir,
        paneId,
        ...scope,
        result: null,
      });
    } finally {
      // 这次等待结束 = 「分支加载中…」那一行上阶段文案的终点（spec
      // ui/stdio-transport.md 场景 9）：不留到下一次查询冒出来。恢复中的分屏由
      // 恢复自己收口（它还盖着扫光动画，文案另有归属）。
      if (paneId && !this.pendingRestores.has(paneId)) {
        this.setPaneStage(paneId, null);
      }
    }
  }

  /**
   * `/export` 的桌面端实现（spec commands/export-command.md「桌面端」）。
   *
   * 五步：取会话 → 原生保存对话框 → 让拥有转录的子进程读并渲染 → 主进程暂存打包
   * → 在文件管理器里揭示 + toast。第三步是这套方案的关键结构约束：远端 / WSL
   * 会话的转录在那台机器的 `~/.wave/projects/…` 里，主进程**读不到**，所以内容
   * 一律经 RPC 取回，主进程只落盘。
   *
   * 同一会话连点两次直接拒：第二次会拿到同一个按钮、同一个默认路径，真跑起来就是
   * 两个 `tar` 并发写同一个文件。
   */
  private async handleExportSessionTranscript(paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    const sessionId = agent?.sessionId;
    if (!agent || !sessionId) {
      this.showToast({ message: "没有可导出的会话", type: "error" });
      return;
    }
    if (this.exportingSessionIds.has(sessionId)) {
      this.showToast({ message: "这个会话正在导出，请稍候", type: "info" });
      return;
    }

    const now = new Date();
    const title = this.sessionTitleOf(sessionId) ?? "会话";
    const picked = await dialog.showSaveDialog({
      title: `导出会话「${title}」`,
      defaultPath: defaultSessionArchivePath(now, sessionId),
      filters: [{ name: "会话归档", extensions: ["tar.gz"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    // 用户取消：什么都不留（不弹 toast —— 他自己摁的取消）。
    if (picked.canceled || !picked.filePath) return;
    const target = picked.filePath;

    this.exportingSessionIds.add(sessionId);
    // 对话框之后还有「取回 + 打包」两段等待，大会话要好几秒。先挂一个带 spinner
    // 的中间态，再用**同一个 id** 把它换成结果（webview 按 id 原地覆盖）。
    const toastId = `session-export-${sessionId}`;
    this.showToast({
      id: toastId,
      message: "正在导出会话…",
      type: "info",
      loading: true,
    });
    try {
      const payload = await agent.exportTranscriptArchive({
        appVersion: app.getVersion(),
        platform: process.platform,
      });
      await writeSessionArchive(target, {
        jsonl:
          payload.jsonlBase64 === undefined
            ? null
            : Buffer.from(payload.jsonlBase64, "base64"),
        markdown: payload.markdown,
        manifestJson: payload.manifestJson,
      });
      shell.showItemInFolder(target);
      this.showToast({
        id: toastId,
        type: "success",
        message: payload.jsonlTooLarge
          ? `已只导出可读版（原始转录 ${megabytes(payload.jsonlBytes)} MB，超过导出上限，归档里没有 transcript.jsonl）：${target}`
          : `会话已导出：${target}`,
      });
    } catch (error) {
      // 「转录已被清理」与「读不了」是两句不同的话，由 CLI 侧按 reason 换好
      // （`missing` 那句会点名 `cleanupPeriodDays`）。这里原样展示，不自己拼一句
      // 笼统的「导出失败」把它盖掉。
      this.showToast({
        id: toastId,
        type: "error",
        message: this.errorSummary(
          error instanceof Error ? error.message : String(error),
        ),
      });
    } finally {
      this.exportingSessionIds.delete(sessionId);
    }
  }

  /** 会话标题（侧栏的那一份）；没有就 undefined，调用方自己兜底。 */
  private sessionTitleOf(sessionId: string): string | undefined {
    const title = this.configStore
      ?.getSessionIndex()
      .find((entry) => entry.sessionId === sessionId)
      ?.title?.trim();
    return title || undefined;
  }
  /**
   * What deleting this session's worktree would destroy — the counts shown in
   * the sidebar's delete confirmation. Inspected on the entry's own host: a
   * remote worktree must be counted remotely (spec 「删除 worktree 会话前提示
   * 将丢失的改动」scenario 6). An unreachable host or failed RPC answers
   * `changes: null` — the webview then warns generically instead of deleting
   * silently, and the delete itself is never blocked by this probe.
   */
  private async handleGetWorktreeChanges(
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    const entry = this.configStore
      ?.getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const worktree = entry?.worktree;
    let changes: { files: number; commits: number } | null = null;
    if (worktree) {
      try {
        await this.ensureClientFor(host);
        changes = (await this.utilityClientFor(host).request(
          "getWorktreeChanges",
          { path: worktree.path, baseBranch: worktree.baseBranch },
        )) as { files: number; commits: number } | null;
      } catch (error) {
        console.warn(
          `[DesktopHost] worktree 改动检查失败 host=${host} path=${worktree.path}:`,
          error,
        );
      }
    }
    this.postMessage({
      command: "desktopWorktreeChanges",
      sessionId,
      requestId,
      changes,
    });
  }

  /**
   * Best-effort worktree removal via stdio (FR-053), routed to the entry's host.
   *
   * `removed: false` — the RPC answered, the directory is still there (a held
   * file, a permission problem) — is the case that used to vanish without a
   * trace: nothing throws, and the index entry that named this path is already
   * gone. Both failure shapes now land in the pending-removal ledger and are
   * retried by `retryPendingWorktreeRemovals()` (spec desktop-sessions.md
   * 「删除 worktree 会话失败后的自动回收」场景 2/3).
   */
  private async removeWorktree(
    host: string,
    params: {
      path: string;
      branch: string;
      repoRoot: string;
      hookBased?: boolean;
    },
  ): Promise<void> {
    try {
      // An older daemon omits `removed`; then "it did not report a survivor" is
      // the most this side can honestly say — the same reading
      // `daemon destroy --remove-worktree` uses for its own reply.
      const reply = (await this.utilityClientFor(host).request(
        "removeWorktree",
        params,
      )) as { removed?: boolean } | undefined;
      if (reply?.removed === false) {
        this.failWorktreeRemoval(host, params, "目录仍在磁盘上");
        return;
      }
      this.configStore.dropPendingWorktreeRemoval(host, params.path);
    } catch (error) {
      // The session is already gone, so this is the ledger's problem, not the
      // user's: no blocking error, just a record that outlives the failure.
      this.failWorktreeRemoval(
        host,
        params,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** One failed attempt: keep the record, count it, and hold it back (场景 6). */
  private failWorktreeRemoval(
    host: string,
    params: { path: string },
    reason: string,
  ): void {
    console.warn(
      `[DesktopHost] worktree 清理未完成，已记入待清理列表 host=${host} path=${params.path}: ${reason}`,
    );
    this.configStore.failPendingWorktreeRemoval(
      host,
      params.path,
      reason,
      DesktopHost.worktreeRecoveryBackoffMs,
    );
  }

  /**
   * Startup + periodic retry of worktree removals that did not go through
   * (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」场景 5/6).
   */
  startWorktreeRecovery(): void {
    // Sweep on every call, arm the interval only once: the webview may report
    // ready more than once, and a repeat must not stack timers — but a repeat
    // is also the cheapest moment to pick up a record written since the last
    // pass.
    void this.retryPendingWorktreeRemovals();
    if (this.worktreeRecoveryTimer) return;
    this.worktreeRecoveryTimer = setInterval(() => {
      void this.retryPendingWorktreeRemovals();
    }, DesktopHost.worktreeRecoveryIntervalMs);
  }

  /**
   * One pass over the ledger.
   *
   * - `nextAttemptAt` in the future = backoff, skip (场景 6).
   * - State "removing" = the previous attempt never reported back (quit or crash
   *   mid-flight), so it is retried like a failure (场景 7).
   * - A remote host that is not connected right now is skipped **without**
   *   counting an attempt: connecting from a background sweep would surface a
   *   connect prompt/progress for a host the user is not looking at, and an
   *   unreachable host is not a verdict about the directory (场景 8).
   */
  private async retryPendingWorktreeRemovals(): Promise<void> {
    const records = this.configStore.listPendingWorktreeRemovals();
    if (records.length === 0) return;
    const now = Date.now();
    for (const record of records) {
      if (record.nextAttemptAt !== undefined && record.nextAttemptAt > now) {
        continue;
      }
      if (record.host !== LOCAL_HOST && !this.remoteHosts.has(record.host)) {
        continue;
      }
      let leftover: boolean;
      try {
        // Unlike the RPC, this distinguishes "directory gone" from "host
        // unreachable" — the two answers the sweep must treat differently.
        leftover = await this.pathExistsOn(record.host, record.path);
      } catch (error) {
        console.warn(
          `[DesktopHost] 待清理 worktree 本轮跳过（主机不可达）host=${record.host} path=${record.path}:`,
          error,
        );
        continue;
      }
      if (!leftover) {
        // Worth the call even with the directory gone: the branch it was
        // created on can outlive it, and removal is idempotent by contract.
        console.info(
          `[DesktopHost] 待清理 worktree 目录已不在，只回收临时分支 host=${record.host} path=${record.path}`,
        );
      }
      await this.removeWorktree(record.host, {
        path: record.path,
        branch: record.branch,
        repoRoot: record.repoRoot,
        hookBased: record.hookBased,
      });
    }
  }

  private async refreshWorkflowRuns(paneId: string): Promise<void> {
    const agent = this.agentForPane(paneId);
    if (!agent) return;
    let runs: Awaited<ReturnType<typeof agent.getWorkflowRuns>>;
    try {
      runs = await agent.getWorkflowRuns();
    } catch (error) {
      // Best-effort refresh: both callers fire this without awaiting (a
      // background-task notification and a session switch), so a rejection
      // here used to surface as an unhandled promise rejection — fatal under
      // Node's default policy, and reachable on every config write, which
      // recreates the agents and kills the in-flight RPC's session
      // ("Session not found"). The cached runs stay as the last known state.
      console.warn("[DesktopHost] 获取工作流运行失败:", error);
      return;
    }
    // The pane may have switched to another session while the RPC was in
    // flight — never write a stale session's runs into the new one.
    if (this.agentForPane(paneId) !== agent) return;
    this.workflowRuns.set(paneId, runs);
    this.postMessage({ command: "updateWorkflowRuns", paneId, runs });
  }

  // ------------------------------------------------------------------
  // 定时任务（spec automation/scheduled-tasks.md）
  // ------------------------------------------------------------------

  /** 第一次用到时建调度器：任务表在构造期读盘，文件缺失按空表起步。 */
  private ensureScheduledTasks(): ScheduledTaskScheduler {
    if (!this.scheduledTasks) {
      this.scheduledTasks = new ScheduledTaskScheduler({
        store: new ScheduledTasksStore(),
        run: (request) => this.runScheduledTask(request),
        // 任务 / 运行记录一变就整份推给界面：列表、状态、下一次时间都由这一份
        // 推导，界面不另存状态。
        onChange: () => this.postScheduledTasks(),
      });
    }
    return this.scheduledTasks;
  }

  private startScheduledTasks(): void {
    this.ensureScheduledTasks().start();
    this.postScheduledTasks();
  }

  private postScheduledTasks(): void {
    const snapshot = this.scheduledTasks?.list();
    if (!snapshot) return;
    this.postMessage({
      command: "desktopScheduledTasks",
      ...snapshot,
      // 主机名随快照下发：webview 拿到的 host id 是 `local` / `wsl:<distro>` /
      // SSH 连接 id，后者是 uuid，界面不能自己拼出人话（也不能按 id 反查）。
      hosts: this.scheduledHostOptions(snapshot.tasks),
      // 运行历史的保留上限：裁剪在调度器里，页面只负责把这件事说出来（规格
      // 「列表与历史的杂项」）。两边读同一个常量，别让页面自己写死一个 50。
      maxRunsPerTask: MAX_RUNS_PER_TASK,
    });
  }

  /**
   * 工作位置表：本机 + WSL distro + SSH 连接，**再加上任务里引用、但已经不在
   * 这台机器上的主机**（SSH 连接被删 / distro 不认识）。
   *
   * 后者不能省：界面要说明「这条任务原来的位置为什么不能用了」，而它手上只有
   * 一个 host id（SSH 连接 id 是 uuid，前端不能反查）。理由与显示名都在宿主侧
   * 算好（Claude Code 桌面端同样把等待原因算在宿主侧），界面只按 missing 渲染。
   */
  private scheduledHostOptions(
    tasks: readonly { host: string }[],
  ): ScheduledHostOption[] {
    const options: ScheduledHostOption[] = [{ id: LOCAL_HOST, label: "本机" }];
    for (const distro of this.wslDistros) {
      const id = wslHostId(distro.name);
      options.push({ id, label: hostDisplayLabel(id) });
    }
    for (const connection of getSshConnections()) {
      options.push({
        id: connection.id,
        label: connection.name || connection.host || connection.id,
      });
    }
    const known = new Set(options.map((option) => option.id));
    for (const task of tasks) {
      const host = task.host || LOCAL_HOST;
      if (known.has(host)) continue;
      known.add(host);
      options.push({
        id: host,
        label: this.displayLabelForHost(host),
        missing: isWslHost(host) ? "distro" : "connection",
      });
    }
    return options;
  }

  /**
   * 真正跑一次：在一个**新会话**里把任务指令发出去。与用户手动开新对话走同一
   * 条 spawnAgent 路径（模型、权限模式、worktree 元数据都取自任务字段），区别
   * 只有两点：这个会话不绑 pane（它是后台会话，靠运行历史回去看），以及
   * sendMessage 的 promise 就是「这一轮结束了」—— SDK 一直在整轮（含工具循环）
   * 之后才 resolve，正好当运行完成的判据。
   */
  private async runScheduledTask(request: RunRequest): Promise<RunResult> {
    const { task, runId } = request;
    const host = task.host || LOCAL_HOST;

    // 工作位置被移除（SSH 连接删了 / distro 不认识了）：条目保留、这次不跑，
    // 改绑之后下一个时间点照常（规格「工作位置被移除」）。
    if (
      host !== LOCAL_HOST &&
      !parseWslHostId(host) &&
      !findSshConnection(host)
    ) {
      return { skipReason: "host_unavailable" };
    }

    try {
      await this.ensureClientFor(host);
    } catch (error) {
      // 连不上这台主机的这一次是「未运行」而不是「失败」：任务本身没问题，下一次
      // 时间点照常尝试（规格故事「任务跑在 WSL / SSH 主机上」场景 2、边界情况
      // 「没跑的那一次」）。具体原因照实写进运行记录。
      return {
        skipReason: "host_unavailable",
        error: `连不上这台主机：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
      };
    }

    let workdir = task.workdir;
    let worktreeName: string | undefined;
    let isNewWorktree: boolean | undefined;
    let worktreeInfo: WorktreeInfo | undefined;
    if (task.useWorktree) {
      try {
        const created = (await this.utilityClientFor(host).request(
          "createWorktree",
          { workdir: task.workdir, baseBranch: task.sourceBranch },
        )) as {
          name: string;
          path: string;
          branch: string;
          baseBranch: string;
          repoRoot: string;
          isNew: boolean;
          hookBased: boolean;
        };
        workdir = created.path;
        worktreeName = created.name;
        // 只有真正新建出来的那棵树会跑 WorktreeCreate hook（与 wave -w 同一口径）。
        isNewWorktree = created.isNew;
        worktreeInfo = {
          path: created.path,
          branch: created.branch,
          baseBranch: created.baseBranch,
          repoRoot: created.repoRoot,
          hookBased: created.hookBased,
        };
      } catch (error) {
        // 建不出来就**不跑**：退回主工作副本会把本该隔离的改动落到用户的目录里
        // （规格故事「让每次运行在自己的 worktree 里」场景 2）。原因单独记一档
        // `worktree_failed`：它和「指令跑错了」不是一回事，用户改完基线分支就能
        // 直接重试（详情页那颗「立即运行」）。
        return {
          skipReason: "worktree_failed",
          error: `新建 worktree 失败：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
        };
      }
    }

    let agent: StdioAgent;
    try {
      agent = await this.spawnAgent({
        host,
        workdir,
        worktreeName,
        isNewWorktree,
        worktreeInfo,
      });
    } catch (error) {
      // 起会话失败（CLI 起不来、远端 daemon 拒连）同样记「跳过」——「启动失败」
      // 是规格边界情况里的一条原因，不是任务跑错了（那才是「失败」）。
      return {
        skipReason: "start_failed",
        error: `起会话失败：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
      };
    }

    const sessionId = agent.sessionId;
    if (sessionId) this.scheduledRunBySession.set(sessionId, runId);
    try {
      // 任务的模型与权限模式在会话起来之后再设：远端 daemon 上的设置文件可能不认
      // 这个模型名，设不上只记日志，别让它挡住整轮运行（规格「权限模式」）。
      if (task.permissionMode) {
        await agent
          .setPermissionMode(task.permissionMode as PermissionMode)
          .catch((error: unknown) =>
            console.warn("[DesktopHost] 定时任务设置权限模式失败:", error),
          );
      }
      if (task.model) {
        await agent
          .setModel(task.model)
          .catch((error: unknown) =>
            console.warn("[DesktopHost] 定时任务设置模型失败:", error),
          );
      }
      await agent.sendMessage(task.prompt, undefined, false);
    } catch (error) {
      return {
        sessionId,
        error: oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX),
      };
    } finally {
      // 跑完就把映射撤掉：会话之后可能被用户接着用，那已经不是「这次运行」了。
      if (sessionId) this.scheduledRunBySession.delete(sessionId);
    }

    return {
      sessionId,
      worktreePath: worktreeInfo?.path,
      branch: worktreeInfo?.branch,
    };
  }

  // ------------------------------------------------------------------
  // Webview message handling
  // ------------------------------------------------------------------

  async handleWebviewMessage(message: Record<string, unknown>): Promise<void> {
    const msg = message;
    // Pane the webview command targets (defaults to the focused pane).
    const pid = (msg.paneId as string) || this.focusedPaneId;
    switch (msg.command as string) {
      // -- 定时任务（spec automation/scheduled-tasks.md）------------------
      // 读是**推**的：任务表一变宿主就发一条 desktopScheduledTasks 快照，界面
      // 不轮询、也不另存一份状态；List 只用于页面刚打开时补一份。
      //
      // 写失败（重名、空指令、已经在跑）只弹一条 toast：这些判定只在提交这一刻
      // 成立，为传一句话再占一个 reply 契约位不值得 —— 界面看的是随后的快照。
      case "desktopScheduledTasksList":
        this.startScheduledTasks();
        break;

      case "desktopScheduledTasksCreate":
      case "desktopScheduledTasksUpdate": {
        const scheduler = this.ensureScheduledTasks();
        const input = msg.input as ScheduledTaskInput;
        const result =
          msg.command === "desktopScheduledTasksCreate"
            ? scheduler.create(input)
            : scheduler.update(msg.id as string, input);
        if (!result.ok)
          this.showToast({ message: result.error, type: "error" });
        break;
      }

      // 任务文件读不出来之后的重试：用户改好 / 移走文件再点「重新读取」，
      // 读到什么就推什么（读不出来还是那一条报错，不会把空表当成没任务）。
      case "desktopScheduledTasksReload":
        this.ensureScheduledTasks().reload();
        break;

      case "desktopScheduledTasksDelete":
        if (!this.ensureScheduledTasks().remove(msg.id as string)) {
          this.showToast({
            message: "这条定时任务已经不存在了。",
            type: "error",
          });
        }
        break;

      case "desktopScheduledTasksSetEnabled":
        this.ensureScheduledTasks().setEnabled(
          msg.id as string,
          msg.enabled === true,
        );
        break;

      case "desktopScheduledTasksRunNow": {
        const result = await this.ensureScheduledTasks().runNow(
          msg.id as string,
        );
        if (!result.ok && result.error) {
          this.showToast({ message: result.error, type: "error" });
        }
        break;
      }

      // 运行历史里点一行 = 打开那次运行的会话（规格故事「到点执行」场景 1）。
      // 与 toast 的「查看」同一条定位链路，所以远端主机上的会话也能切过去。
      case "desktopScheduledTasksOpenRun":
        await this.focusSessionFromToast(
          (msg.host as string) || LOCAL_HOST,
          msg.sessionId as string,
        );
        break;
      // -- dev servers (spec desktop/desktop-dev-servers.md) -------------
      // 全部 `desktop*` 前缀：契约审计判为桌面专属，插件端两套 switch 不必登记。
      // webview 每次带上自己的**会话工作根**（不是会随 `cd` 漂的 workdir），宿主
      // 只做归一 + 转发，不维护 pane→目录的反查表。
      case "desktopDevServersSync": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        if (workdir !== undefined) await this.refreshDevServers(workdir);
        break;
      }

      case "desktopDevServersDiscover": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        let candidates: DevServerCandidate[] = [];
        let unavailableCount = 0;
        if (workdir !== undefined) {
          try {
            candidates = await discoverDevServers(workdir);
            // 现有配置文件里被跳过的坏条目数：空页发现区也要如实提示，否则用户
            // 会以为「没扫到」而不是「写了但写坏了」。
            const snapshot = await readDevServersConfig(workdir);
            unavailableCount = snapshot.unavailableCount;
            this.devServerUnavailable.set(workdir, unavailableCount);
            this.watchDevServerConfig(workdir);
          } catch (error) {
            hostLog.warn("[desktop] dev servers discover failed:", error);
          }
        }
        this.postMessage({
          command: "desktopDevServersDiscoverResult",
          paneId: pid,
          requestId: msg.requestId,
          candidates,
          unavailableCount,
        });
        break;
      }

      case "desktopDevServerAdd":
        await this.handleDevServerAdd(
          this.devServerWorkdirOf(msg.workdir),
          msg.candidate as DevServerCandidate | undefined,
          pid,
          msg.requestId as string,
        );
        break;

      case "desktopDevServerStart": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        const name = msg.name as string;
        const result =
          workdir === undefined
            ? { ok: false, error: "缺少工作根" }
            : await this.devServers.start(workdir, name);
        this.postMessage({
          command: "desktopDevServerStartResult",
          paneId: pid,
          requestId: msg.requestId,
          name,
          ...result,
        });
        break;
      }

      case "desktopDevServerStop": {
        const id = msg.id as string;
        const result = await this.devServers.stop(id);
        this.postMessage({
          command: "desktopDevServerStopResult",
          paneId: pid,
          requestId: msg.requestId,
          id,
          ...result,
        });
        break;
      }

      case "desktopDevServerStopAll": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        const result =
          workdir === undefined
            ? { ok: false, error: "缺少工作根" }
            : await this.devServers.stopAll(workdir);
        this.postMessage({
          command: "desktopDevServerStopAllResult",
          paneId: pid,
          requestId: msg.requestId,
          ...result,
        });
        break;
      }

      case "desktopDevServerLogs": {
        // 打开日志区时补的那份历史：整份替换（这里给的就是当前环形缓冲）。
        const serverId = msg.id as string;
        this.postMessage({
          command: "desktopDevServerLogsResult",
          paneId: pid,
          requestId: msg.requestId,
          serverId,
          lines: this.devServers.logs(serverId),
        });
        break;
      }

      // -- desktop lifecycle & workdir management (FR-001/002/003) -----
      case "desktopReady":
        // The welcome / empty state lives inside the split layout now (spec
        // desktop-split-pane.md「启动即单个分屏」) — push the single unbound pane
        // first so the webview never renders the pre-pane layout, then report
        // the workdir (per-launch only, never persisted — a fresh launch always
        // starts at the placeholder until the user picks a directory).
        this.pushPanes();
        this.sendWorkdirState();
        break;

      case "desktopSelectWorkdir":
        await this.handleSelectWorkdir();
        break;

      case "desktopSelectHost":
        await this.handleSelectHost(msg.host as string);
        break;

      case "desktopShowHint":
        // Webview-side local validations (pane/panel min-size refusals, preview
        // URL checks) route through the same global toast so desktop hints share
        // one presentation with host failures instead of a second hint style.
        this.showToast({ message: msg.text as string, type: "info" });
        break;

      case "desktopSaveSshConnection":
        await this.handleSaveSshConnection(
          (msg.input ?? {}) as SshConnectionInput,
          msg.requestId as string,
        );
        break;

      case "desktopDeleteSshConnection":
        await this.handleDeleteSshConnection(
          msg.id as string,
          msg.requestId as string,
        );
        break;

      case "desktopSelectRemotePath":
        await this.handleSelectRemotePath(
          msg.host as string,
          msg.path as string,
        );
        break;

      case "desktopListRemoteDir":
        await this.handleListRemoteDir(
          msg.host as string,
          msg.path as string,
          msg.requestId as string,
        );
        break;

      case "desktopSelectRecentWorkdir":
        await this.handleSelectRecentWorkdir(
          msg.path as string,
          msg.host as string | undefined,
        );
        break;

      case "desktopRemoveRecentWorkdir":
        await this.forgetRecentDir(
          (msg.host as string) ?? this.currentHost,
          msg.path as string,
        );
        break;

      // 渲染进程自己那份消息列表的规模（内存曲线用）。宿主不留消息内容、也没有
      // 数组可数，所以「这条会话占了多少条/多少块」只能由屏幕这一份上报；这里只
      // 存两个数字（不是消息），按 paneId 归档，随分屏关闭 / 换绑清除。
      case "desktopReportMessageStats": {
        const messages = Number(msg.messages);
        const blocks = Number(msg.blocks);
        if (Number.isFinite(messages) && Number.isFinite(blocks)) {
          this.reportedMessageStats.set(pid, { messages, blocks });
        }
        break;
      }

      case "desktopSelectSession":
        await this.handleSelectSession(
          msg.workdir as string,
          msg.sessionId as string,
        );
        break;

      // -- chat lifecycle ----------------------------------------------
      case "webviewReady":
        await this.handleWebviewReady();
        break;

      case "sendMessage":
        await this.handleSendMessage(
          msg.text as string,
          msg.images as Array<{ data: string; mediaType: string }> | undefined,
          msg.force as boolean | undefined,
          pid,
        );
        break;

      case "abortMessage": {
        // The stop button — the turn ends on the user's terms, so its finish
        // must never light the sidebar 已完成未读 green dot.
        const agent = this.agentForPane(pid);
        if (agent) {
          this.userAbortedAgents.add(agent);
          // 挂着的确认请求随回合一起作废；必须先于 abortMessage（它触发的
          // loading:false 要读这张 Map）。
          this.dropPendingConfirmationsFor(agent);
        }
        await agent?.abortMessage();
        break;
      }

      case "remoteControl":
        await this.handleRemoteControl(
          msg.action as string,
          msg.name as string | undefined,
          msg.requestId as string,
          pid,
        );
        break;

      case "newSession":
        await this.handleNewSession(pid);
        break;

      case "compact":
        try {
          await this.agentForPane(pid)?.compact(
            (msg.customInstructions as string) || undefined,
          );
        } catch (error) {
          this.pushSystemMessage(`压缩对话失败: ${error}`, pid);
        }
        break;

      case "rewindToMessage":
        await this.handleRewindToMessage(
          msg.messageId as string,
          msg.requestId as string | undefined,
          pid,
        );
        break;

      case "forkSession":
        await this.handleForkSession(
          // 不带切点 = 输入框里的 `/branch`（整段复制）；带了就是消息上那颗
          // Fork（复制到该条所在轮的末尾）。
          msg.messageId as string | undefined,
          msg.requestId as string | undefined,
          pid,
        );
        break;

      case "listRewindCheckpoints":
        await this.handleListRewindCheckpoints(pid);
        break;

      case "loadEarlierMessages":
        await this.handleLoadEarlierMessages(
          msg.before as string,
          msg.requestId as string,
          msg.limit as number | undefined,
          pid,
        );
        break;

      // 大纲的两个入口（spec ui/transcript-outline.md）：先问「整条会话有哪些
      // 问句」，再从某个问句往后取一页。前者是只读索引，后者是普通取页，两个都
      // 不动上下文。
      case "getTranscriptOutline":
        await this.handleGetTranscriptOutline(msg.requestId as string, pid);
        break;

      case "loadMessagePage":
        await this.handleLoadMessagePage(
          msg.from as string | undefined,
          msg.requestId as string,
          pid,
        );
        break;

      case "getConfiguredModels":
        await this.handleGetConfiguredModels(pid);
        break;

      case "setModel":
        await this.handleSetModel(msg.model as string, pid);
        break;

      case "askBtw":
        await this.handleAskBtw(
          msg.question as string,
          msg.requestId as string | undefined,
          msg.history as BtwHistoryTurn[] | undefined,
          pid,
          msg.segmentId as string | undefined,
        );
        break;

      // 关闭一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景
      // 6）：让引擎释放该段冻结的父对话前缀，并中止仍在途的那一轮。没有回执——界面
      // 已经丢弃了这段，迟到的回包按 requestId 找不到归属自然丢弃。
      case "closeBtw": {
        await this.agentForPane(pid)?.closeBtw(msg.segmentId as string);
        break;
      }

      case "confirmationResponse":
        this.handleConfirmationResponse(
          msg.confirmationId as string,
          msg.approved as boolean,
          msg.decision as PermissionDecision | undefined,
        );
        break;

      case "setPermissionMode": {
        const mode = msg.mode as PermissionMode;
        const paneAgent = this.agentForPane(pid);
        if (!paneAgent) {
          // 这个分屏还没有会话（新对话的空白态 / 会话还在 spawn）：记住这次选择，
          // 会话绑上来时补上；同时回一条，输入框上的档位立刻跟着变 —— 否则用户
          // 看不到自己点过，而这正是本次上报里「切换没带过去」的那一半。
          this.pendingPermissionModes.set(pid, mode);
          this.postMessage({
            command: "updatePermissionMode",
            paneId: pid,
            mode,
          });
          break;
        }
        try {
          await paneAgent.setPermissionMode(mode);
        } catch (error) {
          this.pushSystemMessage(`设置权限模式失败: ${error}`, pid);
        }
        break;
      }

      // -- message queue -------------------------------------------------
      case "deleteQueuedMessage":
        await this.agentForPane(pid)?.removeQueuedMessage(msg.index as number);
        break;

      case "updateQueuedMessage": {
        const ok = await this.agentForPane(pid)?.updateQueuedMessageById(
          msg.id as string,
          {
            content: msg.text as string,
            images: msg.images as
              | Array<{ path: string; mimeType: string }>
              | undefined,
          },
        );
        if (!ok) {
          this.postMessage({
            command: "updateQueuedMessageMissing",
            paneId: pid,
            id: msg.id,
          });
        }
        break;
      }

      case "deleteQueuedMessageById":
        await this.agentForPane(pid)?.removeQueuedMessageById(msg.id as string);
        break;

      // -- sessions -------------------------------------------------------
      case "desktopDeleteSession":
        await this.handleDeleteSession(msg.sessionId as string);
        break;

      // 「换文件夹继续」：会话所属目录没了之后，把它搬到用户新选的文件夹继续
      // （spec desktop-sessions.md「会话目录缺失后的恢复（换文件夹继续）」）。
      // 不传 workdir 时宿主自己弹目录选择框。
      case "desktopRelocateSession":
        await this.handleRelocateSession(
          msg.sessionId as string,
          msg.workdir as string | undefined,
        );
        break;

      case "renameSession":
        await this.handleRenameSession(
          msg.sessionId as string,
          msg.title as string,
          msg.requestId as string,
        );
        break;

      // `/resume`: list this conversation's host's on-disk sessions (all
      // projects, including ones this app never created) and switch to one.
      case "desktopListResumeSessions":
        await this.handleListResumeSessions(msg.requestId as string, pid);
        break;

      case "desktopResumeSession":
        await this.handleResumeDiskSession(
          msg.sessionId as string,
          msg.workdir as string,
          pid,
        );
        break;

      case "desktopGetWorktreeChanges":
        await this.handleGetWorktreeChanges(
          msg.sessionId as string,
          msg.requestId as string,
        );
        break;

      // 导出会话转录（spec commands/export-command.md「桌面端」）：保存对话框 +
      // 归档都在这里做，正文与原始字节由拥有转录的那个 `wave --stdio` 子进程
      // 经 RPC 回给主进程 —— 远端会话的转录在远端盘上，主进程读不到。
      case "desktopExportSessionTranscript":
        await this.handleExportSessionTranscript(pid);
        break;

      case "desktopCreateWorktree":
        await this.handleCreateWorktree(
          msg.workdir as string,
          msg.baseBranch as string | undefined,
          msg.name as string | undefined,
          msg.text as string | undefined,
          msg.images as Array<{ data: string; mediaType: string }> | undefined,
          msg.host as string | undefined,
          pid,
        );
        break;

      case "desktopListGitBranches":
        await this.handleListGitBranches(
          msg.workdir as string,
          msg.paneId as string | undefined,
          msg.host as string | undefined,
        );
        break;

      // Read-only workspace diff for the diff panel. Answered by the CLI on
      // the host that owns the repository — the same RPC the other git
      // queries use, so a remote session does the work in its remote daemon
      // instead of the desktop shelling out over ssh once per git command and
      // once per changed file (spec desktop-remote.md scenario 14).
      case "desktopGetWorkspaceDiff": {
        const paneAgent = this.agentForPane(pid);
        const host = this.hostForAgent(paneAgent);
        // The session's workspace root, not its live cwd: a bash `cd` must not
        // re-point the panel at another repository (spec desktop-diff-panel.md
        // 「会话变更差异面板」场景 14), while EnterWorktree does (场景 15).
        const cwd =
          (paneAgent ? this.workspaceRootOf(paneAgent) : undefined) ??
          this.workdir;
        const commit = msg.commit as string | undefined;
        // Viewing range: "uncommitted" measures against HEAD, anything else
        // (or absent) keeps the fork-point base.
        const scope = msg.scope as string | undefined;
        // The panel's refresh button (and a range re-selection that lands on the
        // same range) must reach git even if a reply is still fresh — otherwise
        // the affordance silently does nothing.
        const fresh = msg.fresh === true;
        let result: unknown = { kind: "not-a-repo" };
        if (cwd) {
          try {
            result = await this.workspaceDiffReply(
              host,
              cwd,
              commit,
              scope,
              fresh,
            );
          } catch {
            // Host unreachable / daemon gone / not a repo — the panel falls
            // back to its "非 git 仓库" placeholder, exactly as it did when the
            // main process ran git itself.
            result = { kind: "not-a-repo" };
          }
        }
        this.postMessage({
          command: "desktopWorkspaceDiff",
          paneId: pid,
          // Echoed back so the panel can drop a reply that was superseded by a
          // newer request (commit switches and refreshes race).
          requestId: msg.requestId,
          result,
        });
        break;
      }

      // -- terminal panel ---------------------------------------------------
      case "desktopTerminalCreate": {
        const paneAgent = this.agentForPane(pid);
        const cwd = paneAgent?.currentWorkdir ?? this.workdir;
        if (!cwd) {
          this.postMessage({
            command: "desktopTerminalExit",
            termId: msg.termId,
            error: "无法确定终端工作目录",
          });
          break;
        }
        await this.terminalManager.create(
          msg.termId as string,
          cwd,
          (msg.cols as number) || 80,
          (msg.rows as number) || 24,
          pid,
          this.hostForAgent(paneAgent),
        );
        break;
      }

      case "desktopTerminalInput":
        this.terminalManager.write(msg.termId as string, msg.data as string);
        break;

      case "desktopTerminalResize":
        this.terminalManager.resize(
          msg.termId as string,
          msg.cols as number,
          msg.rows as number,
        );
        break;

      case "desktopTerminalKill":
        this.terminalManager.kill(msg.termId as string);
        break;

      // Remote preview: forward a localhost URL over ssh and load the
      // rewritten loopback address (spec scenario 15-18). The webview sends
      // the host it computed (effectiveHost); defaults to the pane's host. The
      // session id scopes the tunnel's lifetime — it survives UI actions and is
      // only released when the session is deleted (scenario 18).
      case "desktopForwardPort": {
        const host = (msg.host as string) || this.hostForPane(pid);
        const distro = parseWslHostId(host);
        if (distro) {
          // Same machine: WSL2 forwards the distro's loopback ports to Windows
          // localhost, so this machine's browser/iframe reaches them directly.
          // No tunnel, no rewrite (spec docs/specs/desktop/desktop-wsl.md 场景 11).
          this.postMessage({
            command: "desktopForwardPortResult",
            paneId: pid,
            requestId: msg.requestId,
            url: msg.url as string,
            originalUrl: msg.url as string,
          });
          break;
        }
        try {
          const result = await this.portForwardManager.acquire(
            host,
            msg.url as string,
            msg.sessionId as string | undefined,
          );
          this.postMessage({
            command: "desktopForwardPortResult",
            paneId: pid,
            requestId: msg.requestId,
            url: result.url,
            originalUrl: result.originalUrl,
          });
        } catch (error) {
          this.postMessage({
            command: "desktopForwardPortResult",
            paneId: pid,
            requestId: msg.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }

      // Pane panel toggle state — drives the 面板 menu checkboxes.
      case "desktopPanelState": {
        this.panePanelState.set(pid, (msg.checked as PanelKind[]) ?? []);
        if (pid === this.focusedPaneId) this.emitPanelState();
        break;
      }

      // ── 创作集（Artifacts 画廊，desktop 独有整页）──
      // 账号级数据一律经 utility client 走 RPC：HTTP 与 token 只在 CLI 进程
      // （spec desktop-artifacts.md「数据来源单一」）。分类是本机数据，写
      // configStore，按账号隔离。
      case "desktopArtifactsList": {
        const result = await this.requestArtifact<{
          rows: ArtifactGalleryItem[];
        }>("artifactGalleryList");
        this.postMessage(
          result.ok
            ? {
                command: "desktopArtifactsList",
                requestId: msg.requestId,
                items: result.data.rows,
              }
            : {
                command: "desktopArtifactsList",
                requestId: msg.requestId,
                error: result.error,
                authRequired: result.authRequired,
              },
        );
        break;
      }

      case "desktopArtifactShareView": {
        const slug = msg.slug as string;
        const result = await this.requestArtifact<ArtifactShareViewPayload>(
          "artifactShareView",
          { slug },
        );
        this.postMessage(
          result.ok
            ? {
                command: "desktopArtifactShareView",
                requestId: msg.requestId,
                slug,
                mode: result.data.mode,
                pinnedVersion: result.data.pinnedVersion,
                sharedUsers: result.data.sharedUsers,
                versions: result.data.versions,
              }
            : {
                command: "desktopArtifactShareView",
                requestId: msg.requestId,
                slug,
                error: result.error,
                authRequired: result.authRequired,
                notFound: result.notFound,
              },
        );
        break;
      }

      case "desktopArtifactShareSave": {
        const slug = msg.slug as string;
        const mode = msg.mode as ArtifactShareMode;
        const result = await this.requestArtifact<{ userIds: string[] }>(
          "artifactShareSave",
          {
            slug,
            mode,
            userIds: msg.userIds as string[] | undefined,
            pinnedVersion: msg.pinnedVersion as number | null | undefined,
          },
        );
        this.postMessage(
          result.ok
            ? {
                command: "desktopArtifactShareSave",
                requestId: msg.requestId,
                slug,
                mode,
                userIds: result.data.userIds,
                pinnedVersion: msg.pinnedVersion as number | null | undefined,
              }
            : {
                command: "desktopArtifactShareSave",
                requestId: msg.requestId,
                slug,
                error: result.error,
                authRequired: result.authRequired,
                notFound: result.notFound,
              },
        );
        break;
      }

      case "desktopArtifactMembersSearch": {
        const result = await this.requestArtifact<{
          members: Array<{ userId: string; email: string }>;
        }>("artifactMembersSearch", {
          search: msg.search as string | undefined,
          limit: msg.limit as number | undefined,
        });
        this.postMessage(
          result.ok
            ? {
                command: "desktopArtifactMembersSearch",
                requestId: msg.requestId,
                members: result.data.members,
              }
            : {
                command: "desktopArtifactMembersSearch",
                requestId: msg.requestId,
                error: result.error,
                authRequired: result.authRequired,
              },
        );
        break;
      }

      case "desktopArtifactDelete": {
        const slug = msg.slug as string;
        const result = await this.requestArtifact<Record<string, never>>(
          "artifactDelete",
          { slug },
        );
        this.postMessage(
          result.ok
            ? {
                command: "desktopArtifactDelete",
                requestId: msg.requestId,
                slug,
                ok: true,
              }
            : {
                command: "desktopArtifactDelete",
                requestId: msg.requestId,
                slug,
                error: result.error,
                authRequired: result.authRequired,
                notFound: result.notFound,
              },
        );
        break;
      }

      // 创作集「添加作品 → 任一类型」：从**一个新对话**开始，再把模板提示词预填进
      // 那个新对话的输入框。
      //
      // 设计师 2026-11-06：「选择任意类型后，默认都从新对话框开始，不要填充到当前
      // 对话，默认左侧已选的文件夹」。目录因此走 `handleNewSession` 的同一条规则
      // （最近使用的真实目录 = 左侧选中的文件夹；不跟当前会话的 worktree / bash cd），
      // 与点侧栏「新对话」完全一致。
      //
      // 与更早实现的关系：中间版本是「不建会话、直接 prefill 当前会话」（PM
      // 3500350535448832 嫌 spawn 慢、3500351963339008 嫌落点不对），本轮被这条
      // 设计口径取代——提示词仍要等新 agent 起来，所以 spawn 完再下发 prefill；
      // webview 侧对早到的 prefill 有 pending 重放，不会丢。
      //
      // **预填跟着建会话的成败走**：没建成（本机还没选过文件夹 / spawn 失败 /
      // spawn 期间用户切走了）就一个 prompt 都不发 —— 否则它落进当前那个旧会话的
      // 输入框，正是上面被否掉的「填充到当前对话」。
      case "desktopArtifactsNewFromTemplate": {
        const prompt = msg.prompt as string;
        if (!prompt) break;
        const paneId = this.focusedPaneId;
        const outcome = await this.handleNewSession(paneId);
        if (outcome === "ok") {
          this.postMessage({ command: "prefillPrompt", paneId, prompt });
          break;
        }
        // spawn 失败已经在 pane 里报过原因（`新建对话失败: …`），不再叠一条 toast；
        // 只有「还没选过文件夹」是用户能自己解决、又没有任何提示的，补一句可操作的。
        if (outcome === "no-workdir") {
          this.showToast({
            message: "请先在左侧选择文件夹，再添加作品",
            type: "info",
          });
        }
        break;
      }

      case "desktopOpenPane":
        await this.handleOpenPane(
          msg.workdir as string,
          msg.sessionId as string,
          {
            insertionIndex: msg.insertionIndex,
            row: msg.row,
            newRow: msg.newRow,
          },
        );
        break;

      case "desktopClosePane":
        this.handleClosePane(msg.paneId as string);
        break;

      case "desktopFocusPane":
        this.handleFocusPane(msg.paneId as string);
        break;

      case "desktopMovePane":
        this.handleMovePane(msg.paneId as string, {
          toRow: msg.toRow,
          toIndex: msg.toIndex,
          newRow: msg.newRow,
        });
        break;

      case "desktopResizePanes":
        this.handleResizePanes(msg.widths, msg.row);
        break;

      case "desktopResizePaneRows":
        this.handleResizePaneRows(msg.heights);
        break;

      case "desktopPreviewState":
        // The preview pane reports its width (0 = closed) so the min-pane-width
        // gate can deduct it from the chat area.
        this.previewWidthPx =
          typeof msg.width === "number" && msg.width > 0 ? msg.width : 0;
        // 预览面板开合/调宽改变的是聊天区宽度，让位规则同样适用。
        this.reflowPanes();
        break;

      case "restoreSession":
        await this.handleRestoreSession(msg.sessionId as string);
        break;

      // -- configuration (FR-006) ------------------------------------------
      case "getConfiguration":
        // 展示值 = 桌面本地配置（模型/服务地址/桌面端设置）+ 用户偏好（语言/
        // 上下文长度/自动记忆，真源 = 会话所在进程的用户级 settings.json）。
        this.postMessage({
          command: "configurationResponse",
          configurationData: {
            ...this.cachedConfigurationData(),
            ...(await this.readUserPreferences(this.currentHost)),
          },
        });
        break;

      case "updateConfiguration":
        await this.handleUpdateConfiguration(
          msg.configurationData as DesktopConfigData,
        );
        break;

      // `/reload-plugins`：把磁盘上的插件状态就地换装进 CLI 进程内的全部 live
      // 会话，不重建会话、不打断正在生成的回合（spec「插件变更的就地重载」）。
      case "reloadPlugins":
        await this.handleReloadPlugins();
        break;

      case "setThemeSource":
        // 设置页「全局设置」主题选择（跟随系统/浅色/深色，仅桌面端有 UI）。
        this.handleSetThemeSource(msg.source as string);
        break;

      // -- status / updates (FR-009/010) -------------------------------------
      case "getStatus": {
        const paneAgent = this.agentForPane(pid);
        this.postMessage({
          command: "statusResponse",
          version: app.getVersion(),
          sessionId: paneAgent?.sessionId ?? "",
          // Report the session's workspace root, not the subdir the agent
          // bash-cd'd into — the workdir shown must match what @file searches
          // and the diff panel measure, not the agent's transient cwd.
          workdir:
            (paneAgent ? this.workspaceRootOf(paneAgent) : undefined) ??
            paneAgent?.currentWorkdir ??
            this.workdir ??
            "",
          configurationData: this.cachedConfigurationData(),
        });
        break;
      }

      case "desktopUpdateRestart":
        this.handleDesktopUpdateRestart();
        break;

      case "setUpdateChannel":
        // 设置页「全局设置」「接收 Beta 版更新」开关（仅桌面端 UI）。
        await this.handleSetUpdateChannel(msg.channel as string);
        break;

      case "setNotificationSettings":
        // 设置页「桌面端设置」「系统通知」分组：三类等级 + 提示音（仅桌面端 UI）。
        this.handleSetNotificationSettings(msg);
        break;

      case "setKeepAwakeSettings":
        // 设置页「桌面端设置」「保持电脑唤醒」三行（仅桌面端 UI）。
        this.handleSetKeepAwakeSettings(msg);
        break;

      // -- auth ----------------------------------------------------------------
      case "getAuthStatus":
        await this.handleGetAuthStatus();
        break;

      case "login":
        await this.handleLogin();
        break;

      case "logout":
        await this.handleLogout();
        break;

      // -- account card usage ------------------------------------------------
      case "desktopRefreshAccountUsage":
        // 打开用量浮层时的一次全量核对 (spec desktop-account「用量刷新时机」
        // 场景 4)：主源是响应头，这里只是用户主动查看时的兜底 —— 打开一次发一次，
        // 失败保留上次成功数据（refreshUsageForHost 内部吞错）。
        await this.refreshUsageForHost(this.currentHost);
        break;

      // -- AGENTS.md (memory files) -------------------------------------------
      case "getAgentsContent":
        await this.handleGetAgentsContent(
          pid,
          msg.scope as "user" | "project" | "local",
        );
        break;

      case "setAgentsContent":
        await this.handleSetAgentsContent(
          pid,
          msg.scope as "user" | "project" | "local",
          msg.content as string,
          // 三态：字符串 = 编辑时读到的内容 hash；`null` = 编辑时文件还不存在；
          // 属性缺失 = 不校验（老 webview）。
          msg.expectedHash as string | null | undefined,
        );
        break;

      // -- MCP --------------------------------------------------------------------
      case "getMcpServers": {
        const paneAgent = this.agentForPane(pid);
        const servers = paneAgent ? await paneAgent.getMcpServers() : [];
        // 带上这份列表的**归属会话**（spec desktop/desktop-session-rail.md 场景
        // 27–29）：webview 按会话存、渲染期只读当前会话那一格。数据与身份同源
        // （都取自 paneAgent），所以这条回包即使晚到也不会被错标成新会话的。
        this.postMessage({
          command: "mcpServersResponse",
          paneId: pid,
          ...(paneAgent?.sessionId ? { sessionId: paneAgent.sessionId } : {}),
          servers,
        });
        break;
      }

      case "getSubagentConfigurations": {
        const paneAgent = this.agentForPane(pid);
        const configurations = paneAgent
          ? await paneAgent.getSubagentConfigurations()
          : [];
        this.postMessage({
          command: "subagentConfigurationsResponse",
          paneId: pid,
          configurations,
        });
        break;
      }

      case "getSkillMetadata": {
        const paneAgent = this.agentForPane(pid);
        const skills = paneAgent ? await paneAgent.getSkillMetadata() : [];
        this.postMessage({
          command: "skillMetadataResponse",
          paneId: pid,
          skills,
        });
        break;
      }

      // `/context` 面板（spec commands/context-command.md）：转发该 pane 自己
      // agent 算出的构成。失败回 error —— 空数据会把 0% 画成「你的上下文是空
      // 的」，而真实原因是这次 RPC 没成。
      case "getContextBreakdown": {
        const requestId = (msg.requestId as string) ?? "";
        try {
          const paneAgent = this.agentForPane(pid);
          if (!paneAgent) throw new Error("No active session");
          this.postMessage({
            command: "contextBreakdownResponse",
            paneId: pid,
            requestId,
            breakdown: await paneAgent.getContextBreakdown(),
          });
        } catch (error) {
          this.postMessage({
            command: "contextBreakdownResponse",
            paneId: pid,
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }

      case "connectMcpServer":
        try {
          await this.agentForPane(pid)?.connectMcpServer(
            msg.serverName as string,
          );
        } catch (error) {
          this.showToast({
            type: "error",
            message: `连接 MCP 服务器失败: ${error}`,
          });
        }
        break;

      case "disconnectMcpServer":
        try {
          await this.agentForPane(pid)?.disconnectMcpServer(
            msg.serverName as string,
          );
          // 断开后刷新服务器列表（与 removeMcpServer 同款）：SDK
          // onMcpServersChange 推送可能因提前返回/异常而不发生，刷新保证
          // webview 的「断开中…」进行态必有确定结果，不会无限卡住。
          const paneAgent = this.agentForPane(pid);
          const servers = paneAgent ? await paneAgent.getMcpServers() : [];
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `断开 MCP 服务器失败: ${error}`,
          });
        }
        break;

      case "getMcpConfigPaths": {
        const paths = await this.agentForPane(pid)?.getMcpConfigPaths();
        this.postMessage({
          command: "mcpConfigPathsResponse",
          paneId: pid,
          userPath: paths?.userPath ?? null,
          projectPath: paths?.projectPath ?? null,
        });
        break;
      }

      // 授权交互（spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」场景
      // 28）：粘贴回调 / 重新授权 / 清除授权。三条都落在该 pane 自己的 agent 上
      // ——回调端口属于它，另起一个 McpOAuthService 会拿不到任何待完成的授权。
      case "mcpCompleteAuth": {
        const authAgent = this.agentForPane(pid);
        if (!authAgent) {
          this.showToast({
            type: "error",
            message: "完成授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          const result = await authAgent.completeMcpAuthorization(
            msg.serverName as string,
            msg.value as string,
          );
          if (!result.ok && result.error) {
            this.showToast({
              type: "error",
              message: `授权未完成：${result.error}`,
            });
          }
          const servers = await authAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `完成授权失败: ${error}`,
          });
        }
        break;
      }

      case "mcpReauthorize": {
        const reauthAgent = this.agentForPane(pid);
        if (!reauthAgent) {
          this.showToast({
            type: "error",
            message: "重新授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          await reauthAgent.reauthorizeMcpServer(msg.serverName as string);
          const servers = await reauthAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `重新授权失败: ${error}`,
          });
        }
        break;
      }

      case "mcpClearAuth": {
        const clearAgent = this.agentForPane(pid);
        if (!clearAgent) {
          this.showToast({
            type: "error",
            message: "清除授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          const result = await clearAgent.clearMcpAuthorization(
            msg.serverName as string,
          );
          // 只有授权服务器确认过的撤销才能说「已撤销」；否则这是一句本机事实
          // （见 McpManager.clearAuthorization 与 RFC 7009）。
          this.showToast({
            type: result.ok ? "success" : "error",
            message: !result.ok
              ? `清除授权失败：${result.error ?? "未知错误"}`
              : result.revoked
                ? `已清除 MCP 服务器「${msg.serverName}」的授权，并在授权服务器上撤销了它`
                : (result.note ??
                  `已清除 MCP 服务器「${msg.serverName}」在本机的授权凭据`),
          });
          const servers = await clearAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `清除授权失败: ${error}`,
          });
        }
        break;
      }

      case "removeMcpServer": {
        const removeAgent = this.agentForPane(pid);
        if (!removeAgent) {
          this.showToast({
            type: "error",
            message: "移除 MCP 服务器失败: 智能体未初始化",
          });
          break;
        }
        try {
          await removeAgent.removeMcpServer(
            msg.scope as "user" | "project",
            msg.serverName as string,
          );
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已移除 MCP 服务器「${msg.serverName}」`,
          });
          // 删除后刷新服务器列表
          const servers = await removeAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `移除 MCP 服务器失败: ${error}`,
          });
        }
        break;
      }

      case "deleteSkill": {
        const deleteAgent = this.agentForPane(pid);
        if (!deleteAgent) {
          this.showToast({
            type: "error",
            message: "删除技能失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteAgent.deleteSkill(msg.name as string);
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除技能「${msg.name}」`,
          });
          // 删除后刷新技能列表
          const skills = await deleteAgent.getSkillMetadata();
          this.postMessage({
            command: "skillMetadataResponse",
            paneId: pid,
            skills,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除技能失败: ${error}`,
          });
        }
        break;
      }

      case "deleteSubagent": {
        const deleteAgent2 = this.agentForPane(pid);
        if (!deleteAgent2) {
          this.showToast({
            type: "error",
            message: "删除子代理失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteAgent2.deleteSubagent(msg.name as string);
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除子代理「${msg.name}」`,
          });
          const configurations = await deleteAgent2.getSubagentConfigurations();
          this.postMessage({
            command: "subagentConfigurationsResponse",
            paneId: pid,
            configurations,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除子代理失败: ${error}`,
          });
        }
        break;
      }

      case "getHooksByScope": {
        const paneAgent4 = this.agentForPane(pid);
        const result = paneAgent4
          ? await paneAgent4.getHooksByScope(
              msg.scope as "user" | "project" | "plugin",
            )
          : { hooks: {}, configPath: null };
        this.postMessage({
          command: "hooksResponse",
          paneId: pid,
          // 归属键：请求 scope 恒回带（webview 切 Tab 过期即弃）
          scope: msg.scope as "user" | "project" | "plugin",
          hooks: result.hooks,
          // 钩子所在 settings.json 的绝对路径（文件面板「编辑」打开文件用；
          // 由 CLI 侧解析，远端会话亦为远端绝对路径）
          configPath: result.configPath,
        });
        break;
      }

      case "deleteHook": {
        const deleteHookAgent = this.agentForPane(pid);
        if (!deleteHookAgent) {
          this.showToast({
            type: "error",
            message: "删除钩子失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteHookAgent.deleteHook(
            msg.scope as "user" | "project",
            msg.hookName as string,
          );
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除钩子「${msg.hookName}」`,
          });
          const refreshed = await deleteHookAgent.getHooksByScope(
            msg.scope as "user" | "project",
          );
          this.postMessage({
            command: "hooksResponse",
            paneId: pid,
            // 归属键：请求 scope 恒回带（同 getHooksByScope）
            scope: msg.scope as "user" | "project" | "plugin",
            hooks: refreshed.hooks,
            configPath: refreshed.configPath,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除钩子失败: ${error}`,
          });
        }
        break;
      }

      // -- plugins / marketplace ---------------------------------------------------
      case "listPlugins":
        await this.handleListPlugins();
        break;

      case "installPlugin":
        await this.handlePluginMutation("installPlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;

      case "enablePlugin":
        await this.handlePluginMutation("enablePlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;

      case "disablePlugin":
        await this.handlePluginMutation("disablePlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;

      case "getProjectSettings":
        await this.handleGetProjectSettings(pid);
        break;

      case "getHooksConfig":
        await this.handleGetHooksConfig(pid, msg.scope as string | undefined);
        break;

      case "getMcpConfig":
        await this.handleGetMcpConfig(pid, msg.scope as string | undefined);
        break;

      case "setBuiltinPluginEnabled":
        await this.handleSetBuiltinPluginEnabled(
          pid,
          msg.pluginId as string,
          msg.enabled as boolean,
          msg.scope as Scope | undefined,
        );
        break;

      // 卸载只作用于指定作用域（spec plugin A-015）；scope 缺省时由 SDK 按
      // 当前 workdir 探测生效作用域。
      case "uninstallPlugin":
        await this.handlePluginMutation("uninstallPlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope,
        });
        break;

      case "updatePlugin":
        await this.handlePluginMutation("updatePlugin", {
          pluginId: msg.pluginId,
        });
        break;

      // 设置页插件市场「新建市场 → 本地路径」的系统目录选择器（无副作用，
      // 只把用户选中的路径回给 webview，由 webview 再发 addMarketplace）。
      case "selectPluginMarketFolder":
        await this.handleSelectPluginMarketFolder(msg.requestId as string);
        break;

      case "listMarketplaces":
        await this.handleListMarketplaces();
        break;

      // 打开设置页插件市场视图：后台刷新各市场检出（不升级插件）。
      case "refreshMarketplaces":
        await this.handleRefreshMarketplaces();
        break;

      case "addMarketplace":
        await this.handleMarketplaceMutation("addMarketplace", {
          input: msg.input,
        });
        break;

      case "removeMarketplace":
        await this.handleMarketplaceMutation("removeMarketplace", {
          name: msg.name,
        });
        break;

      case "updateMarketplace":
        await this.handleUpdateMarketplace(msg.name as string | undefined);
        break;

      // -- background tasks / workflows ----------------------------------------------
      case "getBackgroundTaskOutput": {
        const paneAgent = this.agentForPane(pid);
        const output = paneAgent
          ? await paneAgent.getBackgroundTaskOutput(msg.taskId as string)
          : null;
        this.postMessage({
          command: "backgroundTaskOutput",
          paneId: pid,
          taskId: msg.taskId,
          output,
        });
        break;
      }

      case "stopBackgroundTask": {
        const paneAgent = this.agentForPane(pid);
        const success = paneAgent
          ? await paneAgent.stopBackgroundTask(msg.taskId as string)
          : false;
        this.postMessage({
          command: "backgroundTaskStopped",
          paneId: pid,
          taskId: msg.taskId,
          success,
        });
        break;
      }

      case "backgroundCurrentTask": {
        const paneAgent = this.agentForPane(pid);
        await paneAgent?.backgroundCurrentTask();
        break;
      }

      case "getWorkflowRuns": {
        const paneAgent = this.agentForPane(pid);
        const runs = paneAgent ? await paneAgent.getWorkflowRuns() : [];
        this.postMessage({
          command: "workflowRunsResponse",
          paneId: pid,
          runs,
        });
        break;
      }

      case "getWorkflowAgentActivity": {
        const paneAgent = this.agentForPane(pid);
        const runId = msg.runId as string;
        const agentIndex = msg.agentIndex as number;
        const activity = paneAgent
          ? (await paneAgent.getWorkflowAgentActivity(runId, agentIndex))
              .activity
          : "";
        this.postMessage({
          command: "workflowAgentActivity",
          paneId: pid,
          requestId: msg.requestId as string,
          runId,
          agentIndex,
          activity,
        });
        break;
      }

      // -- prompt history --------------------------------------------------------------
      case "requestHistory":
        await this.handleRequestHistory(msg.requestId as string);
        break;

      case "searchHistory":
        await this.handleSearchHistory(
          msg.query as string,
          msg.requestId as string,
        );
        break;

      // -- file suggestions / uploads ---------------------------------------------------
      // IDE 上下文（@终端 / @问题）只在插件端成立：桌面端有 PTY 面板但
      // 不接入本期能力（spec ui/ide-context-mentions.md 非目标）。注册只为四路由
      // 齐备（webview 命令审计），回包一律按「不可用」——正常流程下 webview 不会
      // 发出这条命令（桌面端的 @ 下拉里没有这两个条目）。
      case "requestIdeContext": {
        const providers = Array.isArray(msg.providers)
          ? (msg.providers as string[])
          : [];
        this.postMessage({
          command: "ideContextResponse",
          requestId: msg.requestId as string,
          results: providers.map((provider) => ({
            provider,
            ok: false,
            reason: "桌面端不提供 IDE 上下文",
          })),
        });
        break;
      }

      case "requestFileSuggestions":
        await this.handleFileSuggestions(
          msg.filterText as string,
          msg.requestId as string,
          pid,
        );
        break;

      case "uploadFilesToArtifacts":
        await this.handleUploadFilesToArtifacts(
          msg.files as Array<{ name: string; data: ArrayBuffer }>,
          pid,
        );
        break;

      // -- file panel: paths clicked in messages open here, not the OS ----------
      case "openFile":
        await this.handleFilePanelOpen(
          pid,
          msg.path as string,
          msg.startLine as number | undefined,
          msg.endLine as number | undefined,
        );
        break;

      case "previewImage":
        // Remote images render inline in the panel as base64; local ones too.
        await this.handleFilePanelOpen(pid, msg.path as string);
        break;

      // One level of the file panel's directory tree (desktop only — the panel
      // has no plugin-host counterpart).
      case "desktopListDirectory":
        await this.handleFilePanelListDir(pid, msg.path as string);
        break;

      // Save a draft from the file panel's edit mode (desktop only; the panel is
      // a desktop-only surface, so this command has no plugin-host router counterpart).
      case "desktopSaveFile":
        await this.handleFilePanelSave(
          pid,
          msg.path as string,
          msg.content as string,
          msg.contentHash as string,
          msg.requestId as string,
        );
        break;

      // Local .html paths clicked in messages preview instead of opening as
      // source (spec: desktop-preview.md「本地 HTML 文件预览」). Reply carries
      // the loopback URL to load, or an error → the webview falls back to the
      // file panel.
      case "desktopPreviewFile":
        await this.handlePreviewFile(
          pid,
          msg.path as string,
          msg.requestId as string,
        );
        break;

      case "desktopPreviewFileRelease":
        if (typeof msg.path === "string") {
          this.htmlPreviewServer.release(pid, msg.path);
        }
        break;

      // 预览面板的「查看源码」：面板要的是**文本**（不是转发后的 URL），复刻
      // 文件面板那条读路径（spec desktop-preview.md「HTML 预览的源码视图」）。
      case "desktopPreviewSource":
        await this.handlePreviewSourceFile(
          pid,
          msg.path as string,
          msg.requestId as string,
        );
        break;

      // surface 来要某个 pane 的树（spec ecosystem/plugin-mods.md「架构约束」：
      // 树由 surface 拉取，宿主不缓存）。每一笔请求都真跑一次 mod 的 `ui.render`，
      // 所以这里既不能去重也不能读取缓存 —— 合并只发生在 agent 侧的 stale 通知上。
      case "modPanelRender": {
        const agent = this.agentForPane(pid);
        const payload = msg.payload as
          | { modId?: string; paneId?: string }
          | undefined;
        if (agent && payload?.modId && payload.paneId) {
          const result = await agent.renderModPanel(
            payload.modId,
            payload.paneId,
          );
          this.postMessage({
            command: "desktopModPanelRender",
            paneId: pid,
            // tabId 是这条回包的归属键，与 webview 的 tab id 同一套写法
            // （`mod:<modId>:<paneId>`）：晚到的旧回包只能落回它自己的 tab。
            tabId: `mod:${payload.modId}:${payload.paneId}`,
            revision: result.revision,
            tree: result.tree,
            error: result.error,
          });
        }
        break;
      }

      // 输入框上方那条带（spec「状态带、状态行与提示」）：与面板同一条拉取链路，
      // 每一次请求都真跑一遍每个 mod 的 `ui.render`。
      case "modBandRender": {
        const agent = this.agentForPane(pid);
        if (agent) {
          const bands = await agent.renderModBand();
          this.postMessage({ command: "desktopModBand", paneId: pid, bands });
        }
        break;
      }

      // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：与带同一条拉取
      // 链路，只有一句文本。回包带 `paneId` —— 多栏并排时提示只能落在发它的那
      // 个输入框上。
      case "modPromptHintRender": {
        const agent = this.agentForPane(pid);
        if (agent) {
          const payload = (msg.payload ?? {}) as {
            isDraft?: boolean;
            isWorking?: boolean;
          };
          const text = await agent.renderModPromptHint({
            isDraft: payload.isDraft === true,
            isWorking: payload.isWorking === true,
          });
          this.postMessage({
            command: "desktopModPromptHint",
            paneId: pid,
            // 归属键原样带回：草稿态连着来回时两笔请求会在途，webview 只认最新。
            requestId: msg.requestId,
            text,
          });
        }
        break;
      }

      // 插件 mod 面板里的交互（spec ecosystem/plugin-mods.md）：点按钮 / 提交
      // 输入运到 CLI 进程交给 mod；关面板只是宿主丢掉快照，mod 收不到通知。
      case "modPanelEvent": {
        const agent = this.agentForPane(pid);
        const payload = msg.payload as
          | { modId?: string; paneId?: string; key?: string; kind?: string }
          | undefined;
        if (agent && payload?.modId && payload.paneId) {
          await agent.sendModPanelEvent(payload as ModPanelEventPayload);
        }
        break;
      }

      // 这一端摊开的是哪个 mod 面板、键盘在哪个（spec「面板的显示与焦点」）：
      // 全量快照原样转交，引擎只存一组、后报的生效 —— `$.ui.panes()` 的
      // `isShown` / `isFocused` 就靠这条。
      case "modPaneView": {
        const agent = this.agentForPane(pid);
        const view = msg.payload as ModPaneViewPayload | undefined;
        if (agent && view) {
          await agent.setModPaneView(view);
        }
        break;
      }

      // 用户在输入框里做完一次编辑（spec「输入框里的建议与焦点」）：方向反过来，
      // 宿主把这次编辑运进 CLI，插件可以改写它，回包带改写后的草稿。
      case "modPromptEdit": {
        const agent = this.agentForPane(pid);
        const requestId =
          typeof msg.requestId === "string" ? msg.requestId : undefined;
        const text = typeof msg.text === "string" ? msg.text : "";
        const fallback = {
          command: "modPromptEditResult",
          ...(requestId === undefined ? {} : { requestId }),
          text,
          cursor: typeof msg.cursor === "number" ? msg.cursor : text.length,
        };
        if (!agent) {
          // 没有会话也要回包：输入框在等这一句才决定要不要覆盖。
          this.postMessage({ ...fallback, paneId: pid });
          break;
        }
        try {
          const result = await agent.promptEdit({
            key: msg.key,
            text,
            cursor: typeof msg.cursor === "number" ? msg.cursor : text.length,
            start: typeof msg.start === "number" ? msg.start : text.length,
            end: typeof msg.end === "number" ? msg.end : text.length,
            inputText: typeof msg.inputText === "string" ? msg.inputText : "",
          });
          this.postMessage({
            command: "modPromptEditResult",
            ...(requestId === undefined ? {} : { requestId }),
            paneId: pid,
            text: typeof result?.text === "string" ? result.text : text,
            cursor:
              typeof result?.cursor === "number" ? result.cursor : text.length,
          });
        } catch (error) {
          // 插件挂掉不该让用户打不了字：按「没人改写」回原样。
          console.error("[Wave] prompt.edit 失败", error);
          this.postMessage({ ...fallback, paneId: pid });
        }
        break;
      }

      // webview 对一次 `$.prompt.suggest` 的回答（spec「输入框里的建议与焦
      // 点」）：摆没摆上由渲染进程判定，宿主只把这一句运回 CLI。
      case "modPromptSuggestResult": {
        const agent = this.agentForPane(pid);
        const requestId = msg.requestId as string | undefined;
        if (agent && typeof requestId === "string") {
          await agent.resolveModPromptSuggest(requestId, msg.isShown === true);
        }
        break;
      }

      // webview 对一次 `$.prompt.fill` 的回答（spec「把草稿填进输入框」）：
      // 填上了没有由输入框那边判定，宿主只把这一句运回 CLI 放行在等的 mod。
      case "modPromptFillResult": {
        const agent = this.agentForPane(pid);
        const requestId = msg.requestId as string | undefined;
        if (agent && typeof requestId === "string") {
          await agent.resolveModPromptFill(requestId, msg.filled === true);
        }
        break;
      }

      // webview 对一次 `$.prompt.read` 的回答（spec「输入框里现在有什么」）：
      // 内容与光标位置都是输入框那边量的，宿主原样运回 CLI。
      case "modPromptReadResult": {
        const agent = this.agentForPane(pid);
        const requestId = msg.requestId as string | undefined;
        if (agent && typeof requestId === "string") {
          await agent.resolveModPromptRead(
            requestId,
            typeof msg.text === "string" ? msg.text : "",
            typeof msg.cursor === "number" ? msg.cursor : 0,
          );
        }
        break;
      }

      // webview 对一次 `$.ui.copy` 的回答（spec「剪贴板」）：写没写进去
      // 由渲染进程判定，拒绝也是一种答案。
      case "modCopyResult": {
        const agent = this.agentForPane(pid);
        const requestId = msg.requestId as string | undefined;
        if (agent && typeof requestId === "string") {
          await agent.resolveModCopy(
            requestId,
            msg.isCopied === true,
            typeof msg.reason === "string" ? msg.reason : undefined,
          );
        }
        break;
      }

      // Leave the panel and open in the OS default app. WSL sessions reach
      // their files through the `\\wsl.localhost\` share; ssh 远端 remains
      // local-session-only (its paths exist on another machine).
      case "desktopOpenFileExternal":
        await this.handleOpenPath(msg.path as string, this.hostForPane(pid));
        break;

      case "openExternal": {
        const url = msg.url as string;
        // MCP 授权页（设置页那一行带 `kind: "mcp-auth"` 的打开请求）：远端会话
        // 的回调监听在**远端** 127.0.0.1 上，本机浏览器够不到，得先经 SSH 把
        // 回调端口转出来再打开（spec ecosystem/mcp.md 场景 37）。本机 / WSL 会话
        // 以及没有回环回调的地址照旧直接交给系统浏览器。
        if (msg.kind === "mcp-auth" && typeof url === "string") {
          // 同样的 scheme 门禁，别让这条分支成为绕过白名单的第二条打开路径。
          if (!/^https?:/.test(url)) {
            console.warn(
              "[DesktopHost] Refused to open MCP authorization URL with unexpected scheme:",
              url,
            );
            this.reportExternalOpenFailure("链接无效");
            break;
          }
          await this.openMcpAuthorizationUrl(
            pid,
            url,
            typeof msg.serverName === "string" ? msg.serverName : undefined,
          );
          break;
        }
        if (url && /^(https?|mailto):/.test(url)) {
          try {
            await shell.openExternal(url);
          } catch (error) {
            this.reportExternalOpenFailure(error);
          }
        } else {
          console.warn(
            "[DesktopHost] Refused to open external URL with unexpected scheme:",
            url,
          );
          this.reportExternalOpenFailure("链接无效");
        }
        break;
      }

      case "toastAction":
        this.handleToastAction(msg.action as ToastAction);
        break;

      case "showError":
        console.error("[DesktopHost] Webview error:", msg.message);
        this.pushSystemMessage(`${msg.message as string}`);
        break;

      case "updateInputContent": {
        // The webview tags every update with the session its input belonged to
        // at edit time, so a debounced save arriving after the pane switched
        // sessions still lands on the right conversation (scenario 12). Untagged
        // messages (session-less hosts) fall back to the pane's current session.
        const sessionId = msg.sessionId as string | undefined;
        if (sessionId) {
          this.inputDrafts.set(
            `session:${sessionId}`,
            (msg.content as string) ?? "",
          );
        } else {
          this.inputDrafts.set(
            this.draftKeyForPane(pid),
            (msg.content as string) ?? "",
          );
        }
        break;
      }

      case "requestSlashCommands":
        await this.handleSlashCommandsRequest(msg.filterText as string, pid);
        break;

      case "planCommand":
        await this.handlePlanCommand(msg.args as string | undefined, pid);
        break;

      default:
        console.warn("[DesktopHost] Unhandled webview command:", msg.command);
    }
  }

  // ------------------------------------------------------------------
  // Command handlers
  // ------------------------------------------------------------------

  private async handleWebviewReady(): Promise<void> {
    try {
      const host = this.currentHost;
      // Fresh-launch auto new-session — once per app run, at the first ready.
      // The launch is pristine when no workdir was chosen and no pane binds an
      // agent yet: treat it as one automatic 新对话 click so opening the app
      // lands on a usable new conversation at the most recent directory (when
      // recents exist) instead of a look-alike blank welcome. backOffOnRestore
      // reuses the delete-session guard: a historical session the user clicks
      // while this spawn is still initializing owns the pane, and the
      // just-spawned agent is discarded instead of clobbering their view.
      if (!this.autoNewSessionOnLaunchDone) {
        this.autoNewSessionOnLaunchDone = true;
        if (!this.workdir && this.panes.every((p) => !p.agent)) {
          await this.handleNewSession(this.focusedPaneId, true);
        }
      }
      if (!this.workdir) {
        // No workdir selected yet — ensure the stdio client (so login/auth
        // still work) but skip agent creation until the user picks a workdir
        // from the sidebar dropdown.
        await this.ensureClientFor(host);
      } else if (this.panes.every((p) => !p.agent)) {
        // First-time bootstrap only: spawn at the chosen workdir when NO pane
        // holds an agent yet. A repeat webviewReady (e.g. a new pane mounting
        // while another pane still runs a worktree session) must not re-spawn —
        // this.workdir may be a stale worktree path from the focused pane, and
        // the new pane's agent is already being spawned by handleNewSessionInNewPane.
        const agent = await this.spawnAgent({ host, workdir: this.workdir });
        this.bindAgentToPane(this.focusedPaneId, agent);
      }
      await this.pushInitialState();
      this.refreshSessionTree();
      // 定时任务（spec automation/scheduled-tasks.md）：界面起来、任务表能显示了
      // 之后再开闸。start() 里那一次 tick 就是「应用关着时错过了」的补跑，提前开
      // 的话用户看不到它的「运行中」。
      this.startScheduledTasks();
      // WSL distros (spec docs/specs/desktop/desktop-wsl.md 场景 1): fire and
      // forget — the picker must not wait on a `wsl.exe` spawn. The list is
      // re-pushed through sendWorkdirState once it lands.
      void this.refreshWslDistros().catch(() => {});

      // Periodic update check: keep discovering new versions while the app
      // stays running (spec desktop-shell 场景 11). Idempotent — a repeat
      // webviewReady must not stack timers.
      this.startUpdatePolling();

      // Worktree removals that did not go through are retried from here
      // (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」场景 5).
      this.startWorktreeRecovery();

      // Auto update check: once per app launch after the first agent is ready.
      if (!this.updateCheckTriggered) {
        this.updateCheckTriggered = true;
        this.handleCheckForUpdates(false).catch((err) => {
          console.warn("[DesktopHost] Update check failed:", err);
        });
      }
    } catch (error) {
      console.error("[DesktopHost] 初始化智能体失败:", error);
      this.showToast({
        message: `初始化失败：${error instanceof Error ? error.message : String(error)}。可通过侧边栏切换工作目录重试，或重启应用`,
        type: "error",
      });
    }
  }

  /**
   * Check a directory exists on a host — local via fs, remote via the shared
   * `listDirectories` RPC over the host's daemon tunnel (spec remote-control
   * 「Web 端也能发起新会话」场景 3：桌面远程目录浏览与 Web 页吃同一份实现，ssh
   * shell 路径退役). Success is the verdict "usable directory" — exactly what
   * every caller (typed path, recent entry, repo root, restore) needs.
   *
   * The two failure classes stay distinguishable for callers: a missing or
   * unreadable directory is the bridge's explicit verdict (`false`); anything
   * else — tunnel dropped, daemon gone, client not initialized — is a
   * transport failure and throws `RemoteHostUnreachableError`, where the
   * directory's existence is simply unknown (desktop-remote.md「远端主机不可
   * 达时不得删除会话/最近目录」).
   */
  private async pathExistsOn(host: string, dir: string): Promise<boolean> {
    if (host === LOCAL_HOST) return fs.existsSync(dir);
    try {
      await this.ensureClientFor(host);
      await this.utilityClientFor(host).request("listDirectories", { dir });
      return true;
    } catch (error) {
      // agentBridge.listDirectories answers a missing/unreadable dir with this
      // verdict (the ssh shell it replaced used to say the same); the RPC error
      // code is lost at the client boundary, so the message is the contract.
      if (
        error instanceof Error &&
        error.message.includes("目录不存在或不可读")
      ) {
        return false;
      }
      throw new RemoteHostUnreachableError(host, error);
    }
  }

  /**
   * Re-query the auth status on `host` and push it to the webview. Called when
   * the picker switches to a host: lastIsAuthenticated is cached at
   * webview-ready against the then-current host, so without this the welcome
   * page keeps showing the previous host's 登录 button.
   */
  private async refreshAuthStatus(host: string): Promise<void> {
    try {
      const authResult = (await this.utilityClientFor(host).request(
        "getAuthStatus",
      )) as {
        isAuthenticated: boolean;
        credential?: AccountCredential;
        user?: { id: string; email?: string };
        serverUrl: string;
      };
      if (authResult.serverUrl) {
        this.configStore.setConfiguration({ serverUrl: authResult.serverUrl });
      }
      this.lastIsAuthenticated = authResult.isAuthenticated;
      this.postMessage({
        command: "authStatusResponse",
        isAuthenticated: authResult.isAuthenticated,
        credential: authResult.credential,
        user: authResult.user,
        serverUrl: authResult.serverUrl,
      });
      // The sidebar account card follows the same host (spec 场景 8): seed the
      // cache from this very query (no extra RPC), push the card, fetch usage.
      this.seedAccountFromAuth(host, authResult);
      this.pushAccountInfo();
      void this.refreshUsageForHost(host);
    } catch (error) {
      console.error(
        `[DesktopHost] Failed to get auth status for host ${host}:`,
        error,
      );
    }
  }

  /**
   * 切到某台主机后，若分屏还停在「新对话」状态，就在这台主机的默认目录上把会话建起来
   * （spec desktop/desktop-remote.md 场景 28）。
   *
   * 判据是分屏**没有 agent**。主机的最近目录只是选择器里的默认值，宿主这边并没有
   * 会话，于是分屏处在半残状态：工作目录显示着远端路径，输入 `/` 却拿不到命令
   * （斜杠弹层要过 agent 取命令，见 handleSlashCommandsRequest），直接发送消息会被
   * 「请先选择工作目录」拦下。本地新对话没这个问题——它绑着一个空白 agent；切主机把
   * 空白 agent 解绑之后补一个，两个入口就一致了：命令弹层、直接发送、`@` 文件搜索
   * 都立即可用。
   *
   * 失败静默：主机不可达时连接本身已有 toast，这里再推系统消息反而会把分屏踢出
   * 「新对话」状态（`pushSystemMessage` 算作会话内容），让用户连目录都选不了。
   */
  private async openDefaultSessionOnHost(
    paneId: string,
    host: string,
  ): Promise<void> {
    if (this.agentForPane(paneId) || this.pendingRestores.has(paneId)) return;
    // 目录取本机缓存那份（不额外发 RPC）：切主机本身已经在拉远端那份 recents，
    // 这里再要一次除了多一次往返，还会在隧道刚断开时把「空闲后不再重连」的重连
    // 序列又踢起来。会话一旦激活，`workdir` 就由那个 agent 决定（activateAgentInPane
    // → sendWorkdirState），选择器显示的就是实际工作的目录，不会与这里分叉。
    const dir = this.configStore.getRecentWorkdirsForHost(host)[0];
    if (!dir) return;
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // 建会话期间用户又切了主机、绑了别的会话、开始恢复、或把焦点移到了别的分屏
      // → 丢弃这次的空会话，绝不抢用户当前的视图与焦点。
      if (
        (this.hostState.get(paneId) ?? LOCAL_HOST) !== host ||
        this.focusedPaneId !== paneId ||
        this.agentForPane(paneId) ||
        this.pendingRestores.has(paneId)
      ) {
        await this.discardAgent(agent);
        return;
      }
      await this.activateAgentInPane(paneId, agent);
    } catch {
      // 见上：静默。
    }
  }

  /**
   * Pick a host for the focused pane's new-session workdir picker. Only 本地,
   * a WSL distro, or one of the saved SSH connections is accepted; switching
   * host re-sends workdir state so the picker shows that host's recents (spec
   * scenario 1).
   */
  private async handleSelectHost(host: string): Promise<void> {
    if (host !== LOCAL_HOST && !isWslHost(host) && !isSshConnectionId(host)) {
      this.showToast({ message: `未知主机：${host}`, type: "error" });
      return;
    }
    if (isWslHost(host)) {
      // A distro may have been uninstalled since the list was probed — refuse
      // the switch rather than letting the failure surface at agent spawn.
      const distro = parseWslHostId(host) ?? "";
      if (
        !this.wslDistros.some(
          (d) => d.name.toLowerCase() === distro.toLowerCase(),
        )
      ) {
        this.showToast({
          message: `WSL 发行版「${distro}」不可用`,
          type: "error",
        });
        void this.refreshWslDistros();
        return;
      }
    }
    const pid = this.focusedPaneId;
    const active = this.agentForPane(pid);
    // A content-less agent is still the new-session picker state (新对话 binds a
    // fresh empty agent to the pane). Switching host releases it so the pane's
    // reported host follows the picker — a bound agent would otherwise pin the
    // label to its own host and the selector never leaves the old one. The
    // empty agent has no session yet, so releasing it loses nothing.
    if (
      active &&
      !this.hasMessageContent(active) &&
      this.hostForAgent(active) !== host
    ) {
      this.bindAgentToPane(pid, null);
      void this.pushPaneSessionState(pid);
    }
    this.hostState.set(pid, host);
    // The picker's default workdir is the new host's first recent directory
    // (desktop-remote.md「SSH 远程主机」scenario 23). A released or never-bound pane still holds
    // the previous host's directory in both the host-side current workdir and
    // the webview's state.workdir — clear both so the picker falls back to the
    // new host's recents[0] instead of showing a stale path from another host.
    // A bound agent (real session) pins the pane to its own host, so skip.
    if (!this.agentForPane(pid)) {
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId: pid,
        workdir: undefined,
      });
    }
    // Establish the host's client eagerly, then re-query the auth status on
    // that host — the state cached at webview-ready belongs to the previous
    // host, so without the re-query the welcome page keeps showing the old
    // host's 登录 button. Failures surface as a system message, the picker
    // updates immediately.
    this.ensureClientFor(host)
      .then(async () => {
        await this.refreshAuthStatus(host);
        // 连上之后把「新对话」状态收尾：在该主机的默认目录上建会话，否则分屏会停在
        // 「显示了目录却没有会话」的半残状态（见 openDefaultSessionOnHost）。
        await this.openDefaultSessionOnHost(pid, host);
      })
      .catch((error) => {
        this.showToast({
          message: `连接主机 ${host} 失败：${error instanceof Error ? error.message : String(error)}`,
          type: "error",
        });
      });
    this.sendWorkdirState();
    // The webview's host label reads the pane-bound host from desktopPanes —
    // without a re-push the selector stays on the previous host.
    this.pushPanes();
  }

  /**
   * 连接库保存（新建与编辑同一条命令，spec 场景 5/29/30）。
   *
   * 表单能拼出的东西宿主才存：渲染端也做一遍校验，但那只是为了即时提示，最终
   * 裁决在这里（`validateSshConnectionInput`）。新建成功后自动选中该主机
   * （场景 5：条目出现即成为当前主机）；编辑只改下次连接用的参数，绑定关系、
   * 会话、最近目录一概不动（场景 30）。
   */
  private async handleSaveSshConnection(
    input: SshConnectionInput,
    requestId: string,
  ): Promise<void> {
    const reply = (ok: boolean, id?: string, error?: string): void => {
      this.postMessage({
        command: "desktopSshConnectionResult",
        requestId,
        id,
        ok,
        error,
      });
    };
    const existing = this.configStore.getSshConnections();
    const result = validateSshConnectionInput(input, existing);
    if (!result.ok) {
      // 失败留在弹窗里就地显示，连接库与会话都不变。
      reply(false, input.id, result.error);
      return;
    }
    const draft = result.value;
    // id 不在库里（别处删掉了）按新建处理：不凭空复活一个已删除的条目。
    const editedId =
      draft.id && existing.some((c) => c.id === draft.id)
        ? draft.id
        : undefined;
    const entry: SshConnection = {
      id: editedId ?? newSshConnectionId(),
      name: draft.name,
      host: draft.host,
      ...(draft.port === undefined ? {} : { port: draft.port }),
      ...(draft.identityFile === undefined
        ? {}
        : { identityFile: draft.identityFile }),
    };
    this.configStore.setSshConnections(
      editedId
        ? existing.map((c) => (c.id === editedId ? entry : c))
        : [...existing, entry],
    );
    // `setSshConnections` 落盘失败只打日志（不能让一次写盘异常打挂主进程），
    // 所以回读确认真的存进去了：写失败必须报错且保持原条目不变
    // （spec 边界「连接库写入失败」）。
    const saved = this.configStore.getSshConnections();
    const persisted = saved.some(
      (c) =>
        c.id === entry.id &&
        c.name === entry.name &&
        c.host === entry.host &&
        c.port === entry.port &&
        c.identityFile === entry.identityFile,
    );
    if (!persisted) {
      reply(false, input.id, "保存失败：连接库未能写入磁盘");
      return;
    }
    installSshConnections(saved);
    reply(true, entry.id);
    // Notices surface as a window-global toast — pushing them as chat messages
    // would flip the pane out of the new-session picker state and hide the
    // host/workdir selectors.
    this.showToast({
      message: editedId
        ? `已保存主机：${entry.name}`
        : `已添加主机：${entry.name}`,
      type: "success",
    });
    if (!editedId) {
      // 场景 5：保存后新条目立即出现在列表并被选中；连接与鉴权状态一起走
      // （失败原因由 handleSelectHost 自己 toast）。
      await this.handleSelectHost(entry.id);
      return;
    }
    // 编辑不重连当前连接：端口/私钥改动对下一次连接生效（含断线重连，
    // 场景 30），这里只把新名称与新列表推给界面。
    this.repushHostState();
    this.pushPanes();
  }

  /**
   * 删除连接条目（spec 场景 31）。绑定该主机的分屏不销毁会话、会话索引与
   * 该主机的最近目录也不清理——主机可能只是被临时移除，重新添加回来即可接上；
   * 自动重连由 `reconnectHostStillConfigured` 直接停掉（条目不在了）。
   */
  private async handleDeleteSshConnection(
    id: string,
    requestId: string,
  ): Promise<void> {
    const reply = (ok: boolean, error?: string): void => {
      this.postMessage({
        command: "desktopSshConnectionResult",
        requestId,
        id,
        ok,
        error,
      });
    };
    const existing = this.configStore.getSshConnections();
    const next = existing.filter((connection) => connection.id !== id);
    if (next.length === existing.length) {
      reply(false, "该连接已不存在");
      return;
    }
    this.configStore.setSshConnections(next);
    installSshConnections(next);
    const saved = this.configStore.getSshConnections();
    if (saved.some((connection) => connection.id === id)) {
      reply(false, "删除失败：连接库未能写入磁盘");
      return;
    }
    reply(true);
    this.repushHostState();
    // 分屏与侧栏的 hostLabel 由 `displayLabelForHost` 现算：重推一次布局，绑在
    // 该主机上的分屏立刻显示「连接已删除」。
    this.pushPanes();
    this.refreshSessionTree();
  }

  /**
   * 主机显示名：连接条目的名称；已删除的条目在 id 后标「连接已删除」，让绑在
   * 它上面的分屏与侧栏分组看得出这台主机不能用了（spec 场景 31）。
   */
  private displayLabelForHost(host: string): string {
    const connection = findSshConnection(host);
    if (connection) return connection.name;
    if (host === LOCAL_HOST || isWslHost(host)) {
      return hostDisplayLabel(host);
    }
    return `${host}（连接已删除）`;
  }

  /**
   * Remote workdir via text input (spec scenario 3): validate on the host,
   * then activate. Shared by the picker's typed-path input and the browser
   * panel's 选择此目录 button.
   */
  private async handleSelectRemotePath(
    host: string,
    path: string,
  ): Promise<void> {
    if (host === LOCAL_HOST || !path) return;
    if (!isWslHost(host) && !isSshConnectionId(host)) {
      this.showToast({ message: `未知主机：${host}`, type: "error" });
      return;
    }
    let exists: boolean;
    try {
      exists = await this.pathExistsOn(host, path);
    } catch (error) {
      // Host unreachable — not a "directory missing" verdict, so don't claim
      // the path doesn't exist (desktop-remote.md「远端主机不可达时不得删除会
      // 话/最近目录」).
      if (!(error instanceof RemoteHostUnreachableError)) throw error;
      this.showToast({
        message: `无法连接主机 ${host}，目录未校验`,
        type: "error",
      });
      return;
    }
    if (!exists) {
      this.showToast({ message: `远端目录不存在：${path}`, type: "error" });
      return;
    }
    this.hostState.set(this.focusedPaneId, host);
    await this.activateWorkdir({ host, dir: path });
  }

  /**
   * Remote directory browser (spec scenarios 20/21): list the subdirectories
   * of a remote path and reply with a requestId-matched `desktopRemoteDirList`
   * message. Since the unification (remote-control「Web 端也能发起新会话」场景 3)
   * the listing rides the same host-agnostic `listDirectories` RPC the Web
   * page uses — the remote daemon serves the same bridge as stdio, so the
   * tunnel client asks it directly and no ssh shell runs. Errors (missing dir,
   * dead tunnel, stale CLI without the method) are returned in the reply so
   * the panel can show a retryable error instead of silently entering the
   * session.
   */
  private async handleListRemoteDir(
    host: string,
    path: string,
    requestId: string,
  ): Promise<void> {
    if (host === LOCAL_HOST || !path || !requestId) return;
    try {
      // The browser can open on a fresh launch before webviewReady spawned the
      // client — await it instead of failing the request (same reasoning as
      // handleListGitBranches).
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listDirectories",
        { dir: path },
      )) as { resolvedPath: string; dirs: string[] };
      this.postMessage({
        command: "desktopRemoteDirList",
        host,
        requestId,
        ...result,
      });
    } catch (error) {
      this.postMessage({
        command: "desktopRemoteDirList",
        host,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleSelectWorkdir(): Promise<void> {
    if (!this.mainWindow) return;
    const result = await dialog.showOpenDialog(this.mainWindow, {
      title: "选择工作目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return;
    // The OS dialog only picks local directories — the picker's host is
    // pinned to 本地 after a browse.
    this.hostState.set(this.focusedPaneId, LOCAL_HOST);
    await this.activateWorkdir({ host: LOCAL_HOST, dir: result.filePaths[0] });
  }

  private async handleSelectRecentWorkdir(
    dir: string,
    host?: string,
  ): Promise<void> {
    const h = host ?? this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
    let exists: boolean;
    try {
      exists = await this.pathExistsOn(h, dir);
    } catch (error) {
      // Host unreachable — keep the recent entry; a transient outage must not
      // drop the user's recently-used directories (desktop-sessions.md「远端主
      // 机不可达时不得删除会话/最近目录」).
      if (!(error instanceof RemoteHostUnreachableError)) throw error;
      this.showToast({
        message: `无法连接主机 ${h}，最近目录已保留`,
        type: "error",
      });
      return;
    }
    if (!exists) {
      await this.forgetRecentDir(h, dir);
      this.showToast({
        message: `目录不存在：${dir}，已从最近列表移除`,
        type: "error",
      });
      return;
    }
    await this.activateWorkdir({ host: h, dir });
  }

  // ------------------------------------------------------------------
  // Deep link (`wave://clone`) — spec docs/specs/desktop/desktop-deep-link.md
  // ------------------------------------------------------------------

  /**
   * Handle one `wave://` URL. Called from all three platform receive paths
   * (macOS `open-url`, Windows/Linux cold-start argv, `second-instance`), so it
   * must tolerate being invoked before the window exists.
   *
   * An identical URL arriving twice in quick succession is one intent, not two:
   * a double click on the link would otherwise raise two clone flows (and, once
   * the first clone lands, a "目录已存在" on top of it).
   */
  handleDeepLink(rawUrl: string): Promise<void> {
    const now = Date.now();
    if (
      this.lastDeepLink &&
      this.lastDeepLink.url === rawUrl &&
      now - this.lastDeepLink.at < DEEP_LINK_DEDUPE_MS
    ) {
      return Promise.resolve();
    }
    this.lastDeepLink = { url: rawUrl, at: now };

    this.deepLinkChain = this.deepLinkChain.then(() =>
      this.processDeepLink(rawUrl).catch((error) => {
        // The individual rejection paths already reported themselves; this is
        // the last-resort net so a broken link can never poison the chain and
        // swallow every later one.
        console.error("[DesktopHost] Deep link failed:", error);
        this.showToast({
          message: `打开链接失败：${formatGitError(error)}`,
          type: "error",
        });
      }),
    );
    return this.deepLinkChain;
  }

  private async processDeepLink(rawUrl: string): Promise<void> {
    let link: CloneDeepLink;
    try {
      link = parseCloneDeepLink(rawUrl);
    } catch (error) {
      this.showToast({
        message: `无法打开链接：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }

    const host = LOCAL_HOST;
    await this.ensureClientFor(host);

    // The link carries no credential, so cloning is only possible on top of an
    // existing login — say so before asking to clone (spec「认证只来自本机登录
    // 态」场景 2), never after the user already said yes.
    if (!(await this.isAuthenticated(host))) {
      if (!(await this.promptDeepLinkLogin(host))) return;
    }

    if (!(await this.confirmDeepLinkClone(link))) return;

    const target = await this.pickCloneTarget(link.repo);
    if (!target) return;

    const helper = await this.prepareGitCredentialHelper(host);
    if (!helper) return;

    await this.cloneAndStartSession(link, target, helper);
  }

  /**
   * The ordinary SSO login, run for a deep link on a machine that is not logged
   * in. There is nothing else to authenticate with: the link itself carries no
   * credential (deliberately — any web page can build one), and this login is
   * what later `git push` from the cloned repository will also use.
   */
  private async promptDeepLinkLogin(host: string): Promise<boolean> {
    const win = this.mainWindow;
    if (!win) return false;
    const choice = await dialog.showMessageBox(win, {
      type: "info",
      buttons: ["登录", "取消"],
      defaultId: 0,
      cancelId: 1,
      message: "需要先登录才能克隆该仓库",
      detail: "该仓库的认证使用你的 Wave 登录凭据。",
    });
    if (choice.response !== 0) return false;

    try {
      const result = (await this.utilityClientFor(host).request("login")) as {
        user?: { id: string; email?: string };
      };
      await this.afterLogin(host, result.user);
      return true;
    } catch (error) {
      this.showToast({
        message: `登录失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return false;
    }
  }

  private async isAuthenticated(host: string): Promise<boolean> {
    try {
      const status = (await this.utilityClientFor(host).request(
        "getAuthStatus",
      )) as { isAuthenticated?: boolean };
      return !!status.isAuthenticated;
    } catch {
      // Unreachable CLI reads as "not logged in" — the login prompt below is
      // the honest answer, and it fails visibly instead of proceeding blind.
      return false;
    }
  }

  /**
   * The dialog is the only human checkpoint in this flow. Any web page can
   * build such a link (and on Windows any app can register the scheme), so what
   * is about to happen must be legible before it happens: which repository,
   * which branch, and the prompt — in full — that is about to be sent.
   */
  private async confirmDeepLinkClone(link: CloneDeepLink): Promise<boolean> {
    const win = this.mainWindow;
    if (!win) return false;
    const result = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["继续", "取消"],
      defaultId: 0,
      cancelId: 1,
      title: "从链接克隆仓库",
      message: "是否克隆以下仓库并开始开发？",
      detail: [
        `仓库：${link.repo}`,
        `分支：${link.ref ?? "（默认分支）"}`,
        "",
        "将自动发送的提示词：",
        link.prompt ?? "（无）",
      ].join("\n"),
    });
    return result.response === 0;
  }

  /**
   * Ask for the *parent* directory — VS Code's Git: Clone works the same way —
   * and derive the destination from the repository name, so a link can never
   * name an absolute path. An existing destination is never overwritten; the
   * picker simply reopens.
   */
  private async pickCloneTarget(repo: string): Promise<string | undefined> {
    const win = this.mainWindow;
    if (!win) return undefined;
    const dirName = repoDirectoryName(repo);
    if (!dirName) {
      this.showToast({
        message: `无法从仓库地址推导目录名：${repo}`,
        type: "error",
      });
      return undefined;
    }
    for (;;) {
      const picked = await dialog.showOpenDialog(win, {
        title: "选择仓库克隆位置",
        buttonLabel: "克隆到此处",
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || picked.filePaths.length === 0) return undefined;
      const target = path.join(picked.filePaths[0], dirName);
      if (!fs.existsSync(target)) return target;
      const retry = await dialog.showMessageBox(win, {
        type: "warning",
        buttons: ["重新选择", "取消"],
        defaultId: 0,
        cancelId: 1,
        message: `目录已存在：${target}`,
        detail: "已存在的目录不会被覆盖，请另选一个位置。",
      });
      if (retry.response !== 0) return undefined;
    }
  }

  /** Generate the credential helper script and return its `credential.helper`
   *  value. The script itself is written CLI-side, next to `auth.json` (see
   *  packages/code/src/utils/gitCredentialHelper.ts). */
  private async prepareGitCredentialHelper(
    host: string,
  ): Promise<string | undefined> {
    try {
      const result = (await this.utilityClientFor(host).request(
        "installGitCredentialHelper",
      )) as { command?: string };
      if (!result.command) throw new Error("empty helper command");
      return result.command;
    } catch (error) {
      this.showToast({
        message: `准备 git 凭据失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return undefined;
    }
  }

  /**
   * Clone into `target`, then hand the user to a fresh session there.
   *
   * `credential.helper` is passed as a *pair*: an empty first entry resets
   * whatever the machine's system/global config installed (a store or cache
   * helper would otherwise also run and pin the first credential it saw, so
   * later logins and refreshes would never be picked up), ours second. Both
   * entries are written into the new repository's config by `clone -c`, which
   * is what keeps later `git push`/`pull` authenticated without ever putting a
   * credential on disk.
   */
  private async cloneAndStartSession(
    link: CloneDeepLink,
    target: string,
    helper: string,
  ): Promise<void> {
    this.showToast({
      message: `正在克隆 ${path.basename(target)}…`,
      type: "info",
    });
    try {
      await execFileAsyncHidden(
        "git",
        [
          "clone",
          "-c",
          "credential.helper=",
          "-c",
          `credential.helper=${helper}`,
          ...(link.ref ? ["--branch", link.ref] : []),
          "--",
          link.repo,
          target,
        ],
        {
          cwd: path.dirname(target),
          // Belt to the helper's braces: a missing credential must fail the
          // operation, never park it on an interactive prompt nobody can answer.
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          timeout: DEEP_LINK_CLONE_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // A half-cloned directory must not survive (spec 场景 10). The target was
      // verified absent before the clone started, so removing it can only
      // delete what this clone created.
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (cleanupError) {
        console.warn("[DesktopHost] Failed to clean up", target, cleanupError);
      }
      this.showToast({
        message: `克隆失败：${formatGitError(error)}`,
        type: "error",
      });
      return;
    }

    await this.activateWorkdir({ host: LOCAL_HOST, dir: target });
    if (link.prompt) {
      await this.handleSendMessage(link.prompt);
    }
  }

  /**
   * Open a session from the sidebar tree (FR-020/031) in a pane (FR-032). Three
   * branches: the live agent is activated in place (nothing destroyed); a
   * historical session spawns a fresh agent + restoreSession; clicking the
   * session already shown in that pane is a no-op. A session visible in another
   * pane just refocuses there (one session, one pane). Worktree sessions live
   * at the worktree path (entry.cwd).
   */
  /**
   * `/resume` picker data: every main session on this conversation's host's
   * disk, across all project directories. The point of the picker is reaching
   * sessions the app never created (CLI / another client), so it must not read
   * the desktop session index (FR-024) — only the index is deliberately
   * desktop-owned. Scope follows the current conversation's host, matching the
   * app's other per-host state (login, recents, index).
   */
  private async handleListResumeSessions(
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const host = this.hostForPane(pid);
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listAllSessions",
      )) as { sessions?: SessionMetadata[] };
      const sessions = (result.sessions ?? []).map((session) => {
        // `/resume` 行也标「目录不存在」：与侧栏用同一个字段、同一条判据
        // （只有本机会话才探，远端不置）。行本身必须保留，点它照样进去
        // （desktop-sessions.md「会话目录缺失后的恢复」场景 1/2）。
        const missing = this.folderMissingFor(host, session.workdir);
        return missing === true ? { ...session, folderMissing: true } : session;
      });
      this.postMessage({
        command: "desktopResumeSessions",
        paneId: pid,
        requestId,
        sessions,
      });
    } catch (error) {
      console.error("[DesktopHost] 列出可恢复会话失败:", error);
      // An unreachable host must not render as "no history at all": the
      // webview closes the picker and this toast explains why (spec
      // desktop-sessions.md「跨客户端会话来源」场景 4).
      this.showToast({
        message: `无法读取会话列表：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      this.postMessage({
        command: "desktopResumeSessions",
        paneId: pid,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Resume a session chosen from the `/resume` disk list. Unlike a click in the
   * session tree, the session may have no index entry at all, so the host comes
   * from the conversation's pane and the workdir from the session's own header.
   *
   * The directory is probed up front. A missing folder used to end the switch
   * with a toast; since「换文件夹继续」 a **local** session still enters — its
   * transcript is fine, the pane shows the recovery prompt instead of the
   * composer (desktop-sessions.md「会话目录缺失后的恢复」场景 2/3). Remote
   * sessions keep the old verdict (this release's scope). Registration into
   * the session index happens in runPaneRestore (ensureSessionRegistered) once
   * the transcript is actually restored.
   */
  private async handleResumeDiskSession(
    sessionId: string,
    workdir: string,
    paneId?: string,
  ): Promise<void> {
    if (!sessionId || !workdir) return;
    const pid = paneId ?? this.focusedPaneId;
    if (!this.panes.some((p) => p.paneId === pid)) return;
    const host = this.hostForPane(pid);

    let exists: boolean;
    try {
      exists = await this.pathExistsOn(host, workdir);
    } catch (error) {
      if (!(error instanceof RemoteHostUnreachableError)) throw error;
      // Unreachable says nothing about the directory — never treat it as
      // missing, and never touch the index (desktop-remote.md「远端主机不可
      // 达时不得删除会话」).
      this.showToast({
        message: `无法连接主机 ${host}，会话未切换，可稍后重试`,
        type: "error",
      });
      return;
    }
    if (!exists && host !== LOCAL_HOST) {
      this.showToast({
        message: `该会话的目录已不存在：${workdir}`,
        type: "error",
      });
      return;
    }

    await this.handleSelectSession(workdir, sessionId, pid, host);
  }

  private async handleSelectSession(
    workdir: string,
    sessionId: string,
    paneId?: string,
    hostOverride?: string,
  ): Promise<void> {
    if (!workdir || !sessionId) return;
    const pid = paneId ?? this.focusedPaneId;
    const pane = this.panes.find((p) => p.paneId === pid);
    if (!pane) return;
    if (pane.agent?.sessionId === sessionId) return; // already shown in this pane
    // An older restore for this pane is still heading to the same session —
    // clicking again must not restart the SSH connect + transcript replay.
    if (this.pendingRestores.get(pid)?.sessionId === sessionId) return;

    // One session, one pane — refocus where it's already visible. A pane the
    // layout parked is not visible: clicking the session in the sidebar brings
    // it into the focused pane (the plain-click rule) instead of handing focus
    // to a pane the user cannot see (spec「窗口变窄时分屏让位」场景 7).
    const otherPane = this.visiblePanes().find(
      (p) => p.agent?.sessionId === sessionId,
    );
    if (otherPane) {
      this.handleFocusPane(otherPane.paneId);
      this.postMessage({ command: "focusInput", paneId: otherPane.paneId });
      return;
    }
    this.releaseParkedBinding(sessionId);

    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    // An indexed session's own host is authoritative; a session picked off disk
    // (`/resume`) has no entry and brings its host from the requesting pane.
    const host = entry?.host ?? hostOverride ?? LOCAL_HOST;
    // Where to spawn. An index entry knows the session's real cwd (the worktree
    // path for a worktree session), so it wins over the `workdir` the caller
    // passed: a `/resume` pick carries the session's own metadata off disk,
    // while the index is what this app has been maintaining. `workdir` remains
    // the answer for a session it has never seen (CLI / another client) and for
    // entries persisted before `cwd` existed.
    const targetDir =
      entry?.cwd ?? entry?.worktree?.path ?? entry?.workdir ?? workdir;

    // A live agent activates with zero network round trips — checked before
    // the optimistic switch, so clicking a session that is already running
    // (e.g. streaming in a background pane) never waits for an SSH probe.
    const live = this.agents.get(this.agentKey(host, sessionId));
    if (live) {
      this.hostState.set(pid, host);
      await this.activateAgentInPane(pid, live);
      return;
    }

    // Historical session: switch the pane to the target immediately behind the
    // sweep overlay, then spawn + restore in the background — the SSH connect
    // and transcript replay can take seconds on a remote host. The token guard
    // aborts the restore if the user picks/activates something else first.
    // Carry the entry's worktree info so re-registration keeps the session
    // grouped under the repo root (and recents free of the ephemeral path).
    this.startPaneRestore(pid, { sessionId, workdir: targetDir, host });

    void (async () => {
      // The directory probe rides the host's daemon tunnel (`listDirectories`
      // RPC) — it must run behind the overlay, not in front of the pane
      // switch, or the user waits for the probe before the "selected"
      // feedback (desktop-sessions.md「历史会话即时进入」scenario 2).
      let exists: boolean;
      try {
        exists = await this.pathExistsOn(host, targetDir);
      } catch (error) {
        // Host unreachable — the probe says nothing about whether the
        // worktree/session still exists, so the index entry must NOT be
        // removed (desktop-remote.md「远端主机不可达时不得删除会话/最近目
        // 录」).
        // Drop the overlay, fall back to the previous agent, keep the entry
        // for a retry once the host is back.
        if (!(error instanceof RemoteHostUnreachableError)) throw error;
        if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
          this.pendingRestores.delete(pid);
          await this.pushPaneSessionState(pid);
        }
        this.showToast({
          message: `无法连接主机 ${host}，会话已保留，可稍后重试`,
          type: "error",
        });
        return;
      }
      // 目录没了：**本机会话照样进去**（「换文件夹继续」，desktop-sessions.md
      // 「会话目录缺失后的恢复」场景 2/3）——转录还在 `~/.wave/projects` 下，
      // 历史读得到，界面把输入框换成恢复提示，让用户换个文件夹继续。索引条目、
      // 草稿、最近目录一律不动，也不取消这次 restore。远端会话保持旧行为（本期
      // 范围外）：取消 restore、清索引、提示删除。
      if (!exists && host !== LOCAL_HOST) {
        // Directory gone — cancel the still-in-flight restore so the overlay
        // drops and the previous agent falls back, then auto-clear the stale
        // index entry (worktree or not, per FR-020 stale-directory behavior).
        // For non-worktree dirs the entry is also removed from the
        // recent-workdirs picker list.
        if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
          this.pendingRestores.delete(pid);
          await this.pushPaneSessionState(pid);
        }
        this.configStore.removeSession(sessionId);
        this.inputDrafts.delete(`session:${sessionId}`);
        if (!entry?.worktree) {
          this.configStore.removeRecentWorkdir({ host, path: workdir });
          this.sendWorkdirState();
        }
        this.refreshSessionTree();
        this.showToast({
          message: !entry
            ? // A session picked off disk (`/resume`) was never in the index or
              // the recents, so the toast must not claim it was removed from
              // them (a dir deleted between the pick and the restore).
              `该会话的目录已不存在：${workdir}`
            : entry.worktree
              ? `worktree 目录不存在：${targetDir}，已从会话列表移除`
              : `目录不存在：${workdir}，已从最近列表与会话列表移除`,
          type: "error",
        });
        return;
      }

      // A restore from another pane may have rekeyed this session into the
      // pool while the probe was in flight — activate it rather than spawn a
      // duplicate agent.
      const nowLive = this.agents.get(this.agentKey(host, sessionId));
      if (nowLive) {
        this.hostState.set(pid, host);
        await this.activateAgentInPane(pid, nowLive);
        return;
      }

      await this.runPaneRestore(pid, {
        sessionId,
        workdir: targetDir,
        host,
        entry,
      });
    })();
  }

  /**
   * Cycle the active session through the flattened sidebar tree order (FR-038)
   * — the keyboard/menu counterpart of clicking a session entry, so it
   * delegates to handleSelectSession for identical semantics (FR-020 click
   * behavior; background sessions keep streaming, FR-031). Next/previous wrap
   * around at the edges; when the current session is not in the tree (a fresh
   * unregistered session), next lands on the first entry and previous on the
   * last. Empty tree or cycling onto the current session is a no-op (the
   * handleSelectSession early-return).
   *
   * The order is frozen in a snapshot at cycle start and dropped as soon as
   * anything outside the cycle changes the current session (click, new
   * session, delete…), falling back to a fresh derivation. The tree itself is
   * creation-ordered and stable, so the snapshot only guards against sessions
   * being created or deleted mid-cycle.
   */
  private sessionCycleSnapshot: Array<{
    workdir: string;
    sessionId: string;
  }> | null = null;
  private sessionCycleIndex = -1;

  async activateAdjacentSession(direction: 1 | -1): Promise<void> {
    const currentId = this.activeAgent?.sessionId;
    if (
      !this.sessionCycleSnapshot ||
      this.sessionCycleSnapshot[this.sessionCycleIndex]?.sessionId !== currentId
    ) {
      const flat = this.sessionTree.flatMap((group) =>
        group.sessions.map((s) => ({
          workdir: group.workdir,
          sessionId: s.sessionId,
        })),
      );
      const index = flat.findIndex((s) => s.sessionId === currentId);
      this.sessionCycleSnapshot = flat;
      // An untracked current session sits before the first entry for next and
      // after the last for previous, so the first press lands on an edge.
      this.sessionCycleIndex =
        index === -1 ? (direction === 1 ? -1 : flat.length) : index;
    }
    const snapshot = this.sessionCycleSnapshot;
    if (!snapshot || snapshot.length === 0) return;
    this.sessionCycleIndex =
      (this.sessionCycleIndex + direction + snapshot.length) % snapshot.length;
    const target = snapshot[this.sessionCycleIndex];
    await this.handleSelectSession(target.workdir, target.sessionId);
  }

  private async handleSendMessage(
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
    force?: boolean,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      this.pushSystemMessage("请先选择工作目录", pid);
      return;
    }

    try {
      const processedImages = images?.length
        ? images.map((image) => ({
            path: image.data,
            mimeType: image.mediaType,
          }))
        : undefined;

      if (text.startsWith("!")) {
        await agent.bang(text.slice(1));
      } else {
        await agent.sendMessage(text, processedImages, force ?? false);
      }
    } catch (error) {
      console.error("[DesktopHost] 发送消息失败:", error);
      this.pushSystemMessage(
        `发送消息失败: ${error}。详情见 ~/.wave/logs/cli.log`,
        pid,
      );
    }
  }

  /**
   * 新对话要落在的目录：最近目录里**第一个还在的**那一份。
   *
   * 目录被删掉（或外接盘拔掉）之后 `recents[0]` 仍留在列表里，而 CLI 不校验
   * workdir —— 照旧 spawn 会把分屏变成「空白会话 + 目录缺失」，输入框被恢复提示
   * 顶掉（用户上报的「文件夹被删后，点击新建会有问题」）。这里跳过不存在的那些，
   * 让新对话落在下一个可用的最近目录上；一个都不在就退到「请选择工作目录」的空白
   * 态（spec 场景 10），那份记录也不删 —— 目录可能只是暂时不可见。
   *
   * 远端主机不探测：列表是缓存，探一次要过隧道，而远端的空白会话不会挂恢复提示
   * （`folderMissingFor` 只判本地），落在那儿没有死路。
   */
  private firstExistingRecentWorkdir(host: string): string | undefined {
    const recents = this.configStore?.getRecentWorkdirsForHost(host) ?? [];
    if (host !== LOCAL_HOST) return recents[0];
    return recents.find((dir) => fs.existsSync(dir));
  }

  /**
   * New session in a pane (FR-031/032): spawn a fresh agent and bind it to the
   * pane WITHOUT aborting, clearing or destroying the previous one — background
   * sessions keep generating. No-op when the pane's session is already empty.
   * `backOffOnRestore` is set by the delete-session flow: its automatic
   * replacement must yield to a historical session the user selected while the
   * delete was in flight (the pane's agent is still null during the restore,
   * so the generic stale-guard below cannot see the selection).
   */
  private async handleNewSession(
    paneId?: string,
    backOffOnRestore = false,
  ): Promise<NewSessionOutcome> {
    const pid = paneId ?? this.focusedPaneId;
    const active = this.agentForPane(pid);
    // New session cwd = the most recently user-selected repo root (recents),
    // decoupled from the previous session's state (worktree session, bash cd,
    // etc.). See desktop-sessions.md「会话管理」scenario 8. No fallback to
    // this.workdir — it follows the focused pane and could be a worktree path.
    // The host is the pane's pending picker host (spec scenario 1/9).
    const host = this.hostState.get(pid) ?? LOCAL_HOST;
    const dir = this.firstExistingRecentWorkdir(host);
    if (!dir) {
      // No recents — the user never picked a directory (scenario 10). The 新对话
      // entry must still work: release the pane to the blank new-session state
      // (workdir picker shows the "选择工作目录…" placeholder) instead of
      // silently dropping the click. A real session's agent is not blank, so it
      // stays in the pool and remains re-selectable from the sidebar; only a
      // blank agent is discarded by bindAgentToPane. Sending a message here is
      // still intercepted by handleSendMessage's 请先选择工作目录 guard.
      if (backOffOnRestore && this.pendingRestores.has(pid)) return "failed";
      this.bindAgentToPane(pid, null);
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId: pid,
        workdir: undefined,
      });
      this.sendWorkdirState();
      this.pushPanes();
      await this.pushPaneSessionState(pid);
      return "no-workdir";
    }
    // No no-op guard for an already-empty active session: clicking 新对话 is an
    // explicit intent, and the blank agent is discarded by bindAgentToPane when
    // replaced (delete-sole-session auto-replacement used to make the button a
    // silent dead click — user feedback "点不动").
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // Spawning is slow (agent init) — the user may have selected another
      // session meanwhile; don't clobber their view, and destroy the
      // just-spawned agent so it doesn't linger orphaned in the pool.
      if (this.agentForPane(pid) !== active) {
        await this.discardAgent(agent);
        return "failed";
      }
      if (backOffOnRestore && this.pendingRestores.has(pid)) {
        // The user selected a historical session while the delete was in
        // flight — its restore owns this pane. Destroy the just-spawned
        // agent so it doesn't linger orphaned in the pool.
        await this.discardAgent(agent);
        return "failed";
      }
      await this.activateAgentInPane(pid, agent);
      return "ok";
    } catch (error) {
      console.error("[DesktopHost] 新建对话失败:", error);
      this.pushSystemMessage(`新建对话失败: ${error}`, pid);
      return "failed";
    }
  }

  /**
   * New session in a fresh pane (对话 → 并排新对话, CmdOrCtrl+Shift+N): same
   * workdir rule as 新对话 (most recently used
   * real directory), but the session opens side-by-side instead of replacing
   * the focused pane. An already-empty new-session pane is focused instead of
   * duplicated; placement/overflow follows insertNewPane's rules.
   */
  private async handleNewSessionInNewPane(): Promise<void> {
    const host = this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
    const dir = this.firstExistingRecentWorkdir(host);
    // An already-empty new-session pane is focused instead of duplicated —
    // checked before the dir lookup so an empty recents list can't dead-end
    // the entry (scenario 10): the new pane is still created, just without a
    // bound agent until the user picks a directory.
    // 空分屏也要看得见才复用：收起的那个聚焦不了（场景 3）。
    const empty = this.visiblePanes().find((p) => {
      const a = p.agent;
      return !a || !this.hasMessageContent(a);
    });
    if (empty) {
      this.handleFocusPane(empty.paneId);
      this.postMessage({ command: "focusInput", paneId: empty.paneId });
      return;
    }
    const paneId = this.insertNewPane();
    if (!paneId) return;
    if (!dir) {
      // No recents — the user never picked a directory (scenario 10). Insert a
      // blank new-session pane (workdir picker shows the "选择工作目录…"
      // placeholder) without spawning an agent; sending a message here is still
      // intercepted by handleSendMessage's 请先选择工作目录 guard.
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId,
        workdir: undefined,
      });
      this.sendWorkdirState();
      await this.pushPaneSessionState(paneId);
      return;
    }
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // Spawning is slow (agent init) — the pane may have been closed meanwhile.
      // Destroy the just-spawned agent so it doesn't linger orphaned in the pool.
      if (!this.panes.some((p) => p.paneId === paneId)) {
        await this.discardAgent(agent);
        return;
      }
      await this.activateAgentInPane(paneId, agent);
    } catch (error) {
      console.error("[DesktopHost] 新建分屏对话失败:", error);
      this.pushSystemMessage(`新建对话失败: ${error}`, paneId);
    }
  }

  /**
   * Drop whatever is still queued because the conversation is being replaced
   * (config rebuild) — not because the user pressed Stop: a plain interrupt
   * keeps the queue and drains it afterwards (core/agent-lifecycle.md
   * 中断只中止当前轮).
   */
  private async clearQueue(): Promise<void> {
    for (const pane of this.panes) {
      const agent = pane.agent;
      if (agent && agent.queuedMessages.length > 0) {
        try {
          await agent.abortMessage({ clearQueue: true, resumeQueue: false });
        } catch (error) {
          // The pane's session may be gone (recreate failed above) — one dead
          // session must not fail the rest of the queue drain.
          console.error("[DesktopHost] 中止排队消息失败:", error);
        }
      }
    }
  }

  private async handleRestoreSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const workdir = entry
      ? entry.worktree
        ? entry.cwd
        : entry.workdir
      : this.workdir;
    if (workdir) await this.handleSelectSession(workdir, sessionId);
  }

  private async handleListRewindCheckpoints(paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let checkpoints: Array<{ id: string; content: string }> = [];
    try {
      if (agent) {
        checkpoints = (await agent.listRewindCheckpoints()).checkpoints;
      }
    } catch (error) {
      console.error("[DesktopHost] 获取回滚点失败:", error);
    }
    this.postMessage({
      command: "rewindCheckpoints",
      paneId: pid,
      checkpoints,
    });
  }

  private async handleGetConfiguredModels(paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let models: ConfiguredModel[] = [];
    let currentModel: string | undefined;
    try {
      if (agent) {
        ({ models, currentModel } = await agent.getConfiguredModels());
      }
    } catch (error) {
      console.error("[DesktopHost] 获取模型列表失败:", error);
    }
    this.postMessage({
      command: "configuredModels",
      paneId: pid,
      models,
      currentModel,
    });
  }

  private async handleSetModel(model: string, paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    try {
      await this.agentForPane(pid)?.setModel(model);
    } catch (error) {
      console.error("[DesktopHost] 设置模型失败:", error);
    }
  }

  private async handleAskBtw(
    question: string,
    requestId?: string,
    history?: BtwHistoryTurn[],
    paneId?: string,
    segmentId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      this.postMessage({
        command: "btwError",
        paneId: pid,
        question,
        requestId,
        error: "智能体未初始化",
      });
      return;
    }
    try {
      const answer = await agent.askBtw(question, {
        requestId,
        history,
        segmentId,
      });
      this.postMessage({
        command: "btwResponse",
        paneId: pid,
        question,
        requestId,
        answer,
      });
    } catch (error) {
      console.error("[DesktopHost] 旁路提问失败:", error);
      this.postMessage({
        command: "btwError",
        paneId: pid,
        question,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * `/rewind`：截断完成后重取**首屏那一页**推给界面（spec
   * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」场景 6）——
   * 宿主手里没有数组可定位锚点、也没有可截断的东西，边界的唯一来源是 SDK 的回执与
   * 随之现取的那一页。回滚到很早的消息时，那一页之前的历史由用户上翻再要，不在
   * 这一刻整份构造一遍。`rewindResult` 仍照发：它负责清掉界面那份的乐观态并交代
   * 失败。
   *
   * 客户端没带 `requestId`（旧的远程页 / 旧 webview 包）走同一条重拉路径——它收
   * 不到回执，只能靠快照更新。
   */
  private async handleRewindToMessage(
    messageId: string,
    requestId?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent || !this.mainWindow) return;
    // The webview already showed the confirmation dialog — execute directly.
    try {
      const { inputContent } = await agent.rewindToMessage(messageId);
      this.inputDrafts.set(this.draftKeyForPane(pid), inputContent);
      if (requestId) {
        this.postMessage({
          command: "rewindResult",
          paneId: pid,
          requestId,
          messageId,
          ok: true,
        });
      }
      // pushPaneSessionState 内部现取列表：推出去的就是回滚后的真实边界。
      await this.pushPaneSessionState(pid);
      this.postMessage({ command: "focusInput", paneId: pid });
      this.postMessage({ command: "scrollToBottom", paneId: pid });
    } catch (error) {
      console.error("[DesktopHost] 回滚会话失败:", error);
      if (requestId) {
        this.postMessage({
          command: "rewindResult",
          paneId: pid,
          requestId,
          messageId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.pushSystemMessage(`回滚失败: ${error}`, pid);
    }
  }

  /**
   * Fork 新会话：切点由界面给（spec ui/message-actions.md 故事 3），SDK 会把它
   * 挪到那一轮的末尾再复制，宿主不校验锚点、也不截断什么。**不给切点**就是输入框
   * 里的 `/branch`——从末尾整段复制（spec commands/branch-command.md「在界面里也
   * 能整段另开一条」），两条入口在宿主这一侧是同一次调用。
   *
   * **生成期间照常可 Fork**：桌面端能同时持有两条会话，所以 SDK 那边走 `"detach"`
   * 档——只落一份新转录，原会话那一轮照旧跑完。这边再 `spawnAgent` 把新会话绑到
   * 这个 pane 上（bridge 已按 id 把它注册成 live entry，这一步只是多拉一个 client，
   * 不会重复创建）。列表由 `pushPaneSessionState` 现取首屏那一页 —— 此刻这个 pane
   * 的当前会话已经是新建的那一个。`onSessionIdChange` 登记索引时不带标题，不补的话
   * 侧边栏会多出一条空标题的对话；标题由 SDK 从源会话的标题派生，直接用它。
   *
   * 草稿不用清：草稿按 sessionId 取键，换了会话就是另一格，本来就是空的。
   */
  private async handleForkSession(
    messageId: string | undefined,
    requestId?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: false,
          error: "当前没有可用的会话",
        });
      }
      return;
    }
    try {
      const created = await agent.branchSession(messageId);
      if (!created) {
        // `detach` 档下「正在生成」不再是失败（spec ui/message-actions.md 故事 3
        // 场景 8），剩下的这一种是空对话。
        throw new Error("当前对话还没有可复制的消息");
      }
      // 派生会话另开一路承载：`detach` 档里原 agent 一个字段都没动，它继续跑正在
      // 跑的那一轮（与 `handleNewSession` 的「后台会话照旧生成」同一套）；新会话按
      // 「重挂一条已有会话」绑到这个 pane 上——bridge 那边已经把它注册成 live
      // entry，这里只是再拉一个 client 指向它，不会重复创建。
      const fresh = await this.spawnAgent({
        host: this.hostForAgent(agent),
        workdir: agent.sessionCwd,
        sessionId: created.sessionId,
      });
      this.registerSessionInIndex(fresh, created.sessionId, created.title);
      this.refreshSessionTree();
      await this.activateAgentInPane(pid, fresh);
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: true,
          // 页面用它在提示里点名「已复制为「X」」。
          title: created.title,
        });
      }
      // 走到这里 Fork 已经**成功**：会话换了、索引登记了。下面的收尾（推首屏、
      // 抢焦点）再失败也不能回 ok:false —— 那会让用户以为没切成、再点一次，
      // 于是真的多出一条会话。
      try {
        await this.pushPaneSessionState(pid);
        this.postMessage({ command: "focusInput", paneId: pid });
        this.postMessage({ command: "scrollToBottom", paneId: pid });
      } catch (tailError) {
        console.error("[DesktopHost] Fork 已成功，刷新 pane 失败:", tailError);
      }
    } catch (error) {
      console.error("[DesktopHost] Fork 会话失败:", error);
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.pushSystemMessage(`Fork 失败: ${error}`, pid);
    }
  }

  /**
   * 设置页「全局设置」/「记忆」保存（spec「用户偏好的保存路径与重建时机」）：
   * 用户偏好（语言 / 上下文长度 / 自动记忆开关与频率）写入**会话所在进程**的用户级
   * `~/.wave/settings.json`，由 SDK 实时重载在各会话下一轮开始时生效——不经
   * stdio `updateConfig` 当 `AgentOptions` 覆盖层下发（覆盖层优先级高于
   * settings.json，会永久遮蔽实时值），因此**不重建任何会话**：回执与界面刷新
   * 在落盘后立即给出，流式输出、排队消息、待确认权限都不受影响。无差异保存同样
   * 只落盘回执。用户偏好**不写入** `wave-desktop.json`；反过来设置页也不会送来
   * 本地存储的键（模型选择经 `setModel` RPC、服务地址经 getAuthStatus 写入）。
   *
   * 载荷是**部分更新**：设置页只带用户真正改动过的字段（未设置 / 没改的键不
   * 出现），未提供的键一律保持文件中现值（见 `updateUserPreferences`）。
   */
  private async handleUpdateConfiguration(
    configData: DesktopConfigData,
  ): Promise<void> {
    try {
      const userPrefs = await this.updateUserPreferences(
        this.currentHost,
        configData,
      );
      // 成功**不弹任何提示**（spec「设置页反馈语义」）：控件翻到新状态本身就是
      // 回执，而即时提交下一次交互可能只隔几百毫秒——每次改动弹一条「保存成功」
      // 会把唯一有信息量的失败提示淹掉。configurationResponse 仍回发以刷新设置页
      // 展示值（对比生效视图，纠正被组织配置覆盖的键）。
      this.postMessage({ command: "configurationUpdated" });
      this.postMessage({
        command: "configurationResponse",
        configurationData: {
          ...this.cachedConfigurationData(),
          ...userPrefs,
        },
      });
      this.postMessage({ command: "focusInput" });
      this.postMessage({ command: "scrollToBottom" });
    } catch (error) {
      console.error("[DesktopHost] Failed to save configuration:", error);
      const message = error instanceof Error ? error.message : String(error);
      // 失败提示要**具名**（spec「设置页反馈语义」）：即时提交没有保存动作可
      // 回溯，光说「保存失败」用户不知道是哪个控件没生效。键名取共享标签表
      // （一次写入只含一个键）。**不给「打开设置文件」之类的按钮**：失败原因是
      // 权限/磁盘/远端连接，打开那份文件帮不上忙，真正的补救是界面已经回滚到
      // 生效值（2026-11-04 拍板）。
      this.showToast({
        message: `设置未写入「${describeUserPreferencePatch(
          configData as Record<string, unknown>,
        )}」：${message}`,
        type: "error",
      });
      // configurationError 仅用于复位 webview 的提交中状态（控件重新可用）。
      this.postMessage({
        command: "configurationError",
        error: `Failed to save configuration: ${error}`,
      });
    }
  }

  /** 桌面本地配置 + 最近一次读到的用户偏好（同步，供 getStatus 回包）。 */
  private cachedConfigurationData(): DesktopConfigData {
    // 配置回包只承载**用户偏好**（落 ~/.wave/settings.json）。本地存储里的
    // model / fastModel / serverUrl 不进回包：模型经 `setModel` RPC 管理，服务
    // 地址由 authStatusResponse 下发（webview 侧没有这两个的设置入口）。
    return { ...(this.userPreferencesByHost.get(this.currentHost) ?? {}) };
  }

  /** 读会话所在进程的用户级偏好（写入缓存；RPC 失败保留上次成功值）。 */
  private async readUserPreferences(
    host: string,
  ): Promise<UserPreferenceSettingsView> {
    try {
      const settings = (await this.utilityClientFor(host).request(
        "getUserSettings",
      )) as UserPreferenceSettingsView;
      this.userPreferencesByHost.set(host, settings);
      return settings;
    } catch (error) {
      console.warn(`[DesktopHost] 读取用户偏好失败(${host}):`, error);
      return this.userPreferencesByHost.get(host) ?? {};
    }
  }

  /**
   * 把设置页载荷里的用户偏好写进会话所在进程的用户级 settings.json。
   *
   * 载荷是**部分更新**语义（spec agent-config 边界说明「省略键 = 不改该键」）：
   * 只把设置页真正提供的键放进 RPC patch，未提供的键保持文件中现值——设置页
   * 用「不提供该键」表达「未设置 / 没改」，宿主不得给它补默认值（补默认值会
   * 把「省略」翻译成一次写入，例如把系统环境里的 WAVE_CONTEXT_WINDOW 钉成
   * 200000）。CLI 侧 `updateUserPreferenceSettings` 同样按已提供的键读-改-写。
   *
   * 回包是**生效视图**（值 + 来源层）：保存后设置页仍要看到被组织配置覆盖的键
   * 的生效值，不能回退成用户文件里的值。
   */
  private async updateUserPreferences(
    host: string,
    configData: DesktopConfigData,
  ): Promise<UserPreferenceSettingsView> {
    const patch: UserPreferenceSettings = {};
    if (configData.language !== undefined) patch.language = configData.language;
    if (typeof configData.contextLength === "number") {
      patch.contextLength = configData.contextLength;
    }
    if (configData.autoMemoryEnabled !== undefined) {
      patch.autoMemoryEnabled = configData.autoMemoryEnabled;
    }
    if (typeof configData.autoMemoryFrequency === "number") {
      patch.autoMemoryFrequency = configData.autoMemoryFrequency;
    }
    // 补全模型 / 开关（顶层 `completionModel` / `completionEnabled`，spec
    // ui/code-completion.md 故事 4–5）：与对话模型不同，它们是**配置文件里的用户
    // 偏好键**，故走本载荷（对话模型经底栏模型选择器的 setModel 会话级 RPC）。空串
    // 视作未提供，否则「清空下拉」会被翻译成写一个空模型名。
    if (typeof configData.completionModel === "string") {
      const model = configData.completionModel.trim();
      if (model !== "") patch.completionModel = model;
    }
    if (configData.completionEnabled !== undefined) {
      patch.completionEnabled = configData.completionEnabled;
    }
    // 下一步编辑建议开关（顶层 `nextEditEnabled`，缺省为关）。桌面端没有编辑器、
    // 不渲染该设置行，但键本身照旧可写（命令行/手改 settings.json 同一落点）。
    if (configData.nextEditEnabled !== undefined) {
      patch.nextEditEnabled = configData.nextEditEnabled;
    }
    // 企业知识库开关（顶层 `enableKnowledgeBase`，缺省为关）。三端设置页都渲染
    // 该行（知识库不是编辑器专属能力），故桌面端同样会写入。
    if (configData.enableKnowledgeBase !== undefined) {
      patch.enableKnowledgeBase = configData.enableKnowledgeBase;
    }
    // 核心工具收进 REPL（Code Mode）（顶层 `enableReplCoreTools`，缺省为关）。总开关
    // `enableRepl` 不在本载荷里，设置页也没有它的入口。
    if (configData.enableReplCoreTools !== undefined) {
      patch.enableReplCoreTools = configData.enableReplCoreTools;
    }
    // 视图档位（顶层 `viewMode`，缺省 `focus`，spec ui/focus-view.md 场景 1）：
    // 设置页「视图档位」下拉写的就是这一键，可写的只有这两档（`default`
    // 已退役，读到它按未设置处理，不往盘上写）。
    if (configData.viewMode === "focus" || configData.viewMode === "verbose") {
      patch.viewMode = configData.viewMode;
    }
    const settings = (await this.utilityClientFor(host).request(
      "updateUserSettings",
      patch,
    )) as UserPreferenceSettingsView;
    this.userPreferencesByHost.set(host, settings);
    return settings;
  }

  /**
   * Set the app appearance preference (跟随系统/浅色/深色) from the settings
   * page: persist it, drive Electron's nativeTheme (whose `shouldUseDarkColors`
   * then resolves the effective theme), and broadcast both the applied
   * effective theme (data-theme swap, FR-018) and the preference itself so
   * every instance's settings selection stays in sync. `nativeTheme.themeSource`
   * emits `updated` when it actually changes, but we broadcast unconditionally
   * so re-picking the current value still converges state.
   */
  private handleSetThemeSource(raw: string): void {
    const source: ThemeSource =
      raw === "light" || raw === "dark" ? raw : "system";
    this.configStore.setThemeSource(source);
    nativeTheme.themeSource = source;
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
    this.postMessage({ command: "desktopThemeSource", source });
  }

  /**
   * Server-side destroy + recreate with restored session, applied to every live
   * agent (FR-031). Only login / logout still use it (plugin changes wait for
   * `/reload-plugins` now). Runs are serialized on `configRecreateTail`: the CLI
   * bridge deletes a session entry while its updateConfig recreates it, so two
   * overlapping applies on the same session would make the second fail with
   * "Session not found" and leave the session permanently gone. A session that
   * is already absent on the CLI (stale pool entry) is skipped and logged
   * instead of aborting the whole apply — the operation that triggered the
   * apply has already succeeded.
   */
  private updateAgentConfig(): Promise<void> {
    // Defer starting the run inside the chain: an async body executes
    // synchronously up to its first await, so invoking recreateAgentsForConfig
    // eagerly here would let overlapping calls interleave despite the chain.
    const chained = this.configRecreateTail.then(() =>
      this.recreateAgentsForConfig(),
    );
    this.configRecreateTail = chained.catch(() => {});
    return chained;
  }

  private async recreateAgentsForConfig(): Promise<void> {
    // 桌面不再下发任何会话级配置：应用级设置（模型经底栏模型选择器 / 用户偏好经
    // 用户级 settings.json + 实时重载）各有独立通路（spec「分层职责」）。这里只做
    // 重建，让 agent 重新走一遍初始化（如登录后换 SSO 配置）。
    //
    // configRecreateInFlight 覆盖整个窗口：重建期间 bridge 会先摘掉会话的注册表
    // 项，读到 "Session not found" 是这场重建的一部分，不是「会话已被删除」，
    // 读消息的失败路径据此不清理侧边栏条目。
    this.configRecreateInFlight += 1;
    try {
      for (const [oldSid, agent] of [...this.agents]) {
        const wasStreaming = agent.isStreaming;
        try {
          await agent.updateConfig({});
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            message.startsWith("Session not found") ||
            message.includes("not found on disk")
          ) {
            // The CLI no longer hosts this session (a stale pool entry, or a
            // session destroyed by an earlier failed recreate). Keep applying to
            // the remaining healthy sessions — the pane restores a dead session
            // from disk when it is re-selected. Do NOT surface this as a failed
            // login/logout: that operation itself already succeeded.
            console.error(
              `[DesktopHost] 会话 ${oldSid} 不在 CLI 上，跳过重建:`,
              error,
            );
            continue;
          }
          // Genuine config errors (bad baseURL/model …) still abort the apply so
          // the caller can report them.
          throw error;
        }
        if (agent.sessionId && agent.sessionId !== oldSid) {
          this.rekeyAgent(agent, agent.sessionId);
        }
        if (wasStreaming) {
          agent.isStreaming = false;
          const paneId = this.paneIdForAgent(agent);
          if (paneId) {
            this.postMessage({ command: "endStreaming", paneId });
          }
        }
      }
      await this.clearQueue();
    } finally {
      this.configRecreateInFlight -= 1;
    }
  }

  /**
   * 插件变更（装卸 / 启用禁用 / 更新 / 换作用域 / 内置开关）落盘后：**不重建任何
   * 会话、不弹重建确认框**，只发一次「待应用」信号（docs/specs/ecosystem/plugin.md
   * 「插件变更的就地重载」；重建路径已整体废弃）。
   *
   * 信号的呈现是 webview 里的**强引导**确认框，不是一句 toast：顶部轻提示会被忽略，
   * 插件装完没人运行 `/reload-plugins`，插件就一直不生效（2026-09-23 需求）。用户在
   * 框里点「立即重新加载」回发既有的 `reloadPlugins` 命令，走的就是 `/reload-plugins`
   * 那条就地重载路径；点「稍后」则什么都不做（与改动前一样可以随时手动敲命令）。
   */
  private notifyPluginChange(): void {
    this.postMessage({ command: "pluginChangePending" });
  }

  /**
   * `/reload-plugins`：让 CLI 侧把磁盘上的插件状态就地换装进其进程内的全部 live
   * 会话（不重建会话、不打断正在生成的回合），完成后给一次性提示；有插件加载失败
   * 时如实回显失败清单——不回滚已成功的那部分（spec 场景 11）。
   */
  private async handleReloadPlugins(): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "reloadPlugins",
      )) as PluginReloadResult;
      if (result.failures.length > 0) {
        this.showToast({
          message: `${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：${result.failures
            .map((failure) => `${failure.path}: ${failure.error}`)
            .join("；")}`,
          type: "error",
        });
        return;
      }
      this.showToast({ message: PLUGIN_RELOADED_MESSAGE, type: "info" });
    } catch (error) {
      this.showToast({ message: `插件重载失败: ${error}`, type: "error" });
    }
  }

  /** Lazily create the electron-updater service bound to the S0–S3 state
   *  machine: 下载完全在后台进行——`update-available` 不推快照（卡片不出现
   *  按钮），`update-downloaded` 才推就绪快照（S1「更新」按钮），用户点开
   *  确认框看记录再点「立即重启」（无 toast，spec desktop-account.md
   *  「账户卡片 · 更新按钮状态机 S0–S3」）。 */
  private ensureAutoUpdaterService(): AutoUpdaterService {
    if (this.autoUpdaterService) return this.autoUpdaterService;
    this.autoUpdaterService = new AutoUpdaterService({
      onUpdateAvailable: (info) => {
        // 下载由 electron-updater 自动开始（autoDownload 开启），下载中卡片
        // **不出现任何按钮**（S0），所以这里不推快照，只把这一轮的记录留着
        // 给 update-downloaded 兜底。已就绪时忽略（手动复查不得把就绪降级）。
        if (this.updateState) return;
        this.pendingUpdate = {
          version: info.version,
          releaseNotes: normalizeReleaseNotes(
            info.releaseNotes,
            app.getVersion(),
            info.version,
          ),
        };
      },
      onUpdateDownloaded: (info) => {
        const releaseNotes =
          normalizeReleaseNotes(
            info.releaseNotes,
            app.getVersion(),
            info.version,
          ) ??
          (this.pendingUpdate?.version === info.version
            ? this.pendingUpdate.releaseNotes
            : undefined);
        this.pendingUpdate = null;
        if (this.updateState?.version === info.version) {
          // 已就绪：只有这一轮补到了记录时才再推一次，避免每次轮询都推快照。
          if (!this.updateState.releaseNotes && releaseNotes) {
            this.updateState = { ...this.updateState, releaseNotes };
            this.pushAccountInfo();
          }
          return;
        }
        this.updateState = { version: info.version, releaseNotes };
        this.pushAccountInfo();
      },
      onError: (error) => this.handleAutoUpdaterError(error),
    });
    return this.autoUpdaterService;
  }

  /**
   * electron-updater 出错。下载失败（S0）：下载对用户完全不可见，失败也不推
   * 任何可点状态——清掉待用信息，等下一次检查（运行期轮询 / 下次启动）自动重试
   * 即可（spec 场景 1，无手动下载页 toast）；已就绪后的安装阶段错误不降级
   * （重启时机由用户决定）；检查失败但尚未发现任何更新时静默（手动检查的失败
   * 反馈在 handleCheckForUpdates 给）。
   */
  private handleAutoUpdaterError(error?: unknown): void {
    console.warn(
      "[DesktopHost] Auto updater errored:",
      error instanceof Error ? error.stack : error,
    );
    // The packaged app has no visible console — persist the error so it can be
    // collected from the machine that reproduces the failed download.
    try {
      fs.appendFileSync(
        path.join(app.getPath("userData"), "updater-error.log"),
        `${new Date().toISOString()} ${error instanceof Error ? error.stack : String(error)}\n`,
      );
    } catch (logError) {
      // Logging must never break the fallback flow.
      console.warn(
        "[DesktopHost] Failed to write updater error log:",
        logError,
      );
    }
    this.pendingUpdate = null;
    // 已就绪（按钮已在）不降级：避免把已下载好的更新重置掉、让用户白等一轮。
    if (this.updateState) return;
  }

  /** 立即重启（webview desktopUpdateRestart，S3）→ 复位状态 + quitAndInstall。 */
  private handleDesktopUpdateRestart(): void {
    // 用户在确认框里主动点了「立即重启」，就是知情下的强制重启（对话框正文已说明
    // 会中断正在运行的任务）：宿主照办，不替他再判断一次。
    this.updateState = null;
    this.pushAccountInfo();
    // 这次退出不再走退出确认框——同一个决定不连问两遍
    // （spec desktop-shell.md 边界「确认框与更新重启同时到达」）。
    this.updateRestartQuit = true;
    this.autoUpdaterService?.quitAndInstall();
  }

  /**
   * 取走「本次退出由更新重启发起」的标记（一次性）。退出确认据此跳过提问。
   */
  consumeUpdateRestartQuit(): boolean {
    const pending = this.updateRestartQuit;
    this.updateRestartQuit = false;
    return pending;
  }

  /**
   * `notifyUser` = 这次检查要不要把结果说给用户（toast）。
   * 只有设置页「接收 Beta 版更新」开关的即时重查传 true——那是用户刚做的一个
   * 动作，需要知道「已是最新 / 正式版还没追平 / 检查失败」；启动自动检查与
   * 运行期轮询都传 false，全程静默（spec desktop-distribution「桌面端自动更新」
   * 场景 6/11）。应用里没有任何手动检查入口：状态对话框的「检查更新」按钮已
   * 不再提供（spec editor/plugin-updates.md）。
   */
  private async handleCheckForUpdates(notifyUser: boolean): Promise<void> {
    const serverUrl = this.configStore.getConfiguration().serverUrl;
    const channel = this.configStore.getUpdateChannel();

    // Logged in → the codechat feed (stable or beta per the updateChannel) drives
    // updates via electron-updater. 命中即自动后台下载（下载中卡片无按钮，S0）；
    // 下载完成才出现「更新」，点开确认框再点「立即重启」（S1–S3）。
    if (serverUrl) {
      const result = await this.ensureAutoUpdaterService().checkForUpdates(
        serverUrl,
        channel,
      );
      if (result.outcome === "update") {
        // 发现更新 → 下载已在后台开始，卡片此刻不出现任何按钮（S0）；就绪后
        // 由 update-downloaded 推快照，这里无需额外处理。
        return;
      }
      if (result.outcome === "no-update") {
        if (!notifyUser) return;
        // 已装版本高于 stable feed 最新（切回正式后，正式尚未追平曾接收的
        // 测试版号）→ 提示等待正式发布，不降级、不改查 beta feed（spec
        // desktop-distribution「接收 Beta 版更新」场景 5）；其余情况提示已是最新。
        //
        // 这两条与下面的「检查更新失败」都是**用户刚拨完开关**的回执，2026-11-10
        // 设计师预览评论（锚点 `span.settings-switch-slider`）：「已是最新版本那个
        // 提示用蓝色的信息提示」，随后「可以一起改」⇒ 三条按语义声明 type：告知型
        // 两条 info（蓝色 soft 底 + ⓘ）、失败 error（红色 soft 底 + ×）。改前三条
        // 都是缺省中性面（默认浮层底、不画图标）。语义皮肤在 webview 侧
        // （host-desktop.css 的 .toast--info / .toast--error），宿主只声明语义。
        const installed = parseVersion(app.getVersion());
        const feed = parseVersion(result.feedVersion ?? "");
        if (
          channel === "stable" &&
          installed &&
          feed &&
          compareVersions(feed, installed) < 0
        ) {
          this.showToast({ message: "正式版发布后将自动更新", type: "info" });
        } else {
          this.showToast({ message: "当前已是最新版本", type: "info" });
        }
        return;
      }
      // outcome === 'error'：检查阶段失败（尚未发现任何更新）——开关重查给
      // 反馈；自动检查（启动 / 轮询）静默。
      if (notifyUser) {
        this.showToast({
          message: "检查更新失败，请稍后重试",
          type: "error",
        });
      }
      return;
    }

    // 未登录（无 serverUrl）：不执行任何更新检查（2026-09-09 拍板，spec
    // desktop-distribution「桌面端自动更新」场景 2）——启动自动检查静默；这里也
    // 没有可提示的用户动作（设置页那颗开关在未登录时置灰）。
  }

  /** 设置页「接收 Beta 版更新」开关（webview setUpdateChannel）→ 持久化 +
   *  广播回写 + 按新 feed 即时重查一次（spec desktop-distribution「接收 Beta 版更新」
   *  场景 3：切换即时重查；关闭后正式未追平时给等待提示，见 handleCheckForUpdates）。 */
  private async handleSetUpdateChannel(raw: string): Promise<void> {
    const channel: UpdateChannel = raw === "beta" ? "beta" : "stable";
    this.configStore.setUpdateChannel(channel);
    this.postMessage({ command: "desktopUpdateChannel", channel });
    await this.handleCheckForUpdates(true);
  }

  /**
   * 保活只管**本机**能不能睡（spec desktop-keep-awake 故事 2 场景 9）：远端
   * SSH 主机上的执行不占用本机的空闲休眠；WSL 跑在同一台机器上，算本机。
   */
  private isLocalWorkAgent(agent: StdioAgent): boolean {
    const host = this.hostForAgent(agent);
    return host === LOCAL_HOST || isWslHost(host);
  }

  /** 只有本机会话的进展才算保活进展（见 isLocalWorkAgent）。 */
  private noteLocalProgress(agent: StdioAgent): void {
    if (this.isLocalWorkAgent(agent)) {
      this.keepAwake.noteProgress(this.keepAwakeKeyFor(agent));
    }
  }

  /** 保活来源 key：WeakMap 分配后固定，agent 换 sessionId 也不变。 */
  private keepAwakeKeyFor(agent: StdioAgent): string {
    let key = this.keepAwakeKeys.get(agent);
    if (key === undefined) {
      this.keepAwakeKeySeq += 1;
      key = "agent-" + this.keepAwakeKeySeq;
      this.keepAwakeKeys.set(agent, key);
      this.keepAwakeAgentByKey.set(key, agent);
    }
    return key;
  }

  /**
   * 长时间保活结束（spec desktop-keep-awake 故事 4）：给那个会话推一条提示条。
   * 阈值已在 service 里判过（保活 ≥10 分钟、≥10 分钟无输入、期间没睡、没有别的
   * 来源仍在占用），这里只负责换成分钟数送到界面。
   */
  private showStayedAwakeNotice(notice: KeptAwakeNotice): void {
    const agent = notice.sessionKey
      ? this.keepAwakeAgentByKey.get(notice.sessionKey)
      : undefined;
    const sessionId = agent?.sessionId;
    this.postMessage({
      command: "keepAwakeEnded",
      minutes: Math.max(1, Math.round(notice.heldMs / 60_000)),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  /**
   * 设置页「桌面端设置」「保持电脑唤醒」三行（webview setKeepAwakeSettings）。
   * 三个都是桌面端本地偏好，与主题 / 更新通道同档：落 wave-desktop.json、不进
   * 用户级 settings.json。写盘后广播**全量**三值，再让 service 按新值重判——
   * 关掉总开关要立刻放开休眠，不能等下一次工作变化（故事 1 场景 5）。
   */
  private handleSetKeepAwakeSettings(msg: Record<string, unknown>): void {
    const patch: Partial<KeepAwakeSettings> = {};
    if (typeof msg.enabled === "boolean") patch.enabled = msg.enabled;
    if (typeof msg.whileWorking === "boolean")
      patch.whileWorking = msg.whileWorking;
    if (typeof msg.onBattery === "boolean") patch.onBattery = msg.onBattery;
    this.configStore.setKeepAwakeSettings(patch);
    this.broadcastKeepAwakeSettings();
    this.keepAwake.refresh();
  }

  /** 三个保活开关的全量快照（未打 paneId：渲染设置页的是 root 实例）。 */
  private broadcastKeepAwakeSettings(): void {
    const settings = this.configStore.getKeepAwakeSettings();
    this.postMessage({
      command: "desktopKeepAwakeSettings",
      enabled: settings.enabled,
      whileWorking: settings.whileWorking,
      onBattery: settings.onBattery,
    });
  }

  /**
   * 设置页「桌面端设置」「系统通知」分组（webview setNotificationSettings，spec
   * desktop-notifications.md 故事 3）：三类各一档等级 + 提示音。两项都是**桌面端
   * 本地偏好** —— 与主题 / 「接收 Beta 版更新」同档，落 wave-desktop.json，不进
   * 用户级 `settings.json`、不影响插件端与 CLI（场景 6）。
   *
   * 两项都是可选的部分更新，坏值**忽略整项**、不回退成默认值（设置页不会发出
   * 它们；发了也不能把用户已有的选择抹掉）。持久化后广播**全量** —— 初值推送
   * （pushAppLevelState）与每次改动后都是同一条 desktopNotificationSettings，
   * webview 不必自己合并。
   *
   * 「即时生效」（场景 6）对**下一条**事件不需要额外动作：service 每次发通知都
   * 经 getLevel / getSound 现读 configStore。已经挂在屏幕上的那条需要：类别从
   * 「弹窗」降到「仅标记」/「关闭」时立刻撤掉 —— 用户刚说了不弹窗，屏上那条
   * 留着就是违背意愿。角标与闪烁留给「仅标记」，那正是它的信号（故事 4）。
   */
  private handleSetNotificationSettings(msg: Record<string, unknown>): void {
    const before = this.configStore.getNotificationLevels();
    const levels = parseNotificationLevelsPatch(msg.levels);
    if (levels) this.configStore.setNotificationLevels(levels);
    const after = this.configStore.getNotificationLevels();
    for (const channel of NOTIFICATION_CHANNELS) {
      if (before[channel] === "banner" && after[channel] !== "banner") {
        this.notifications.closeChannel(channel);
      }
    }
    if (msg.sound === "system" || msg.sound === "none") {
      this.configStore.setNotificationSound(msg.sound);
    }
    if (typeof msg.drawAttention === "boolean") {
      this.configStore.setNotificationDrawAttention(msg.drawAttention);
    }
    this.postMessage({
      command: "desktopNotificationSettings",
      levels: this.configStore.getNotificationLevels(),
      sound: this.configStore.getNotificationSound(),
      drawAttention: this.configStore.getNotificationDrawAttention(),
    });
  }

  /** A toast's button was clicked: focus a background session. The webview
   *  sends the opaque action payload back verbatim, so the host stays the
   *  single source of the action semantics. `ToastAction` 现在只有「聚焦后台
   *  会话」一种（更新/重启走账户卡片 S0–S3 状态机；未登录 GitHub 下载页
   *  toast 已随 updateChecker 删除）。 */
  private handleToastAction(action: ToastAction): void {
    void this.focusSessionFromToast(action.host, action.sessionId);
  }

  /**
   * 「查看」 on a background-session toast: bring the session to the front —
   * focus the pane already showing it, else activate/open it in the focused
   * pane, then re-surface any pending confirmation dialog that never popped
   * (spec「后台会话确认提醒」scenario 3).
   */
  private async focusSessionFromToast(
    host: string,
    sessionId: string,
  ): Promise<void> {
    if (!sessionId) return;
    const live = this.agents.get(this.agentKey(host, sessionId));
    if (live) {
      const paneId = this.paneIdForAgent(live);
      if (paneId) {
        this.handleFocusPane(paneId);
      } else {
        await this.activateAgentInPane(this.focusedPaneId, live);
      }
      this.replayPendingConfirmations(live);
    } else {
      const entry = this.configStore
        .getSessionIndex()
        .find((e) => e.sessionId === sessionId);
      if (entry?.workdir) {
        await this.handleSelectSession(entry.workdir, sessionId);
      }
    }
  }

  /** Re-post showConfirmation for every pending request of an agent — a
   *  background/remote session's request may never have popped a dialog. */
  private replayPendingConfirmations(agent: StdioAgent): void {
    for (const [confirmationId, p] of this.pendingConfirmations) {
      if (p.agent !== agent) continue;
      const paneId = this.paneIdForAgent(agent) ?? this.focusedPaneId;
      this.postMessage({
        command: "showConfirmation",
        paneId,
        confirmationId,
        toolName: p.toolName,
        confirmationType: p.confirmationType,
        toolInput: p.toolInput,
        planContent: p.planContent,
        suggestedPrefix: p.suggestedPrefix,
        hidePersistentOption: p.hidePersistentOption,
        permissionMode: p.permissionMode,
        warning: p.warning,
        outsideSafeZoneDirectory: p.outsideSafeZoneDirectory,
        oldContent: p.oldContent,
      });
    }
  }

  /**
   * AGENTS.md settings UI: fetch user (~/.wave/AGENTS.md), project
   * (<workdir>/AGENTS.md) or local / personal (<workdir>/AGENTS.local.md)
   * memory file content.
   *
   * The project and local scopes are resolved against the target pane's session
   * *project* root (projectRootForPane — stable initialize-time cwd), mirroring
   * the other project-scoped settings RPCs (getProjectSettings/getHooksConfig/
   * getMcpConfig) — the webview cannot supply a trustworthy workdir because the
   * desktop settings full-page lives on the root instance, which owns no
   * session of its own and must follow the focused pane. Trusting a
   * webview-sent path made the editor read/write whichever directory happened
   * to sit at the head of the window's recents instead of the current
   * project's file.
   *
   * The pane's session id rides along on the RPC envelope (sessionIdForPane) so
   * the CLI answers/saves through that session's live agent — the read sees the
   * current memory, the save invalidates its cache (spec 场景 3).
   */
  private async handleGetAgentsContent(
    paneId: string,
    scope: "user" | "project" | "local",
  ): Promise<void> {
    try {
      // 只有用户级不带 workdir；项目级与个人级（AGENTS.local.md）都落在当前
      // 项目的根上，同一个 projectRootForPane。
      const workdir =
        scope === "user" ? undefined : this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request(
        "getAgentsContent",
        { scope, workdir },
        this.sessionIdForPane(paneId),
      )) as {
        content: string;
        path?: string;
        exists?: boolean;
        readable?: boolean;
        hash?: string | null;
        error?: string;
      };
      this.postMessage({
        command: "agentsContentResponse",
        scope,
        content: result.content,
        // 读状态原样透传（spec 场景 8/10）：编辑器靠 hash 做并发校验、靠
        // exists/readable 区分「文件不存在」「读失败」与「文件是空的」。宿主不
        // 重算 hash、也不改判定，CLI 给了什么就放什么。
        path: result.path,
        exists: result.exists,
        readable: result.readable,
        hash: result.hash,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      console.error("[DesktopHost] 获取 AGENTS.md 内容失败:", error);
      this.postMessage({
        command: "agentsContentResponse",
        scope,
        content: "",
        // RPC 本身失败 = 读不到。回包形状与 CLI 自己「读不到」（EACCES 等）时
        // 一致：exists 只是占位，真正让编辑器只读并**禁止保存**的是
        // `readable: false`（spec 场景 10）——不能只回一个空串，那会被当成空文件。
        exists: true,
        readable: false,
        hash: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * AGENTS.md settings UI: persist content via the stdio setAgentsContent RPC.
   * The workdir for the project scope (<workdir>/AGENTS.md) and the local /
   * personal scope (<workdir>/AGENTS.local.md) is resolved from the target
   * pane's session project root, same as handleGetAgentsContent (see above).
   * The pane's session id rides along on the envelope (sessionIdForPane) so the
   * CLI writes through the live agent and clears its memory cache — without it
   * the running session keeps injecting the old content (spec 场景 3).
   *
   * Concurrency: the `expectedHash` the webview read with is forwarded verbatim
   * (absence = no check) and the CLI's `conflict` verdict comes back untouched —
   * the host never re-hashes a file nor decides who wins.
   */
  private async handleSetAgentsContent(
    paneId: string,
    scope: "user" | "project" | "local",
    content: string,
    expectedHash?: string | null,
  ): Promise<void> {
    try {
      const workdir =
        scope === "user" ? undefined : this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request(
        "setAgentsContent",
        {
          scope,
          content,
          workdir,
          // 并发保护的期望值原样带给 CLI（spec 场景 12/13）。三态必须区分开：
          // 字符串 = 编辑时读到的内容 hash；`null` = 编辑时文件还不存在（磁盘上
          // 后来**出现**了文件也算冲突）；属性省略 = 不校验（老 webview）。
          ...(expectedHash !== undefined ? { expectedHash } : {}),
        },
        this.sessionIdForPane(paneId),
      )) as { ok?: boolean; conflict?: boolean; error?: string } | undefined;
      const ok = result?.ok !== false;
      // 冲突与失败都是 CLI 的判定（宿主只转述）：成功才提示保存成功，否则把 CLI
      // 给的原因原样带出来 —— 冲突时编辑器的正文还在，用户重载即可再编辑。
      if (ok) {
        this.showToast({ message: "保存成功", type: "success" });
      } else {
        const reason =
          result?.error ?? (result?.conflict ? "文件已被外部改动" : "未知错误");
        this.showToast({ message: `保存失败：${reason}`, type: "error" });
      }
      // AGENTS.md 保存结果经全局 toast 提示（spec「设置页反馈语义」）；
      // agentsContentSaved 仍回发以复位 webview 的保存中状态。
      this.postMessage({
        command: "agentsContentSaved",
        scope,
        ok,
        conflict: result?.conflict,
        error: result?.error,
      });
    } catch (error) {
      console.error("[DesktopHost] 保存 AGENTS.md 失败:", error);
      const message = error instanceof Error ? error.message : String(error);
      this.showToast({ message: `保存失败：${message}`, type: "error" });
      this.postMessage({
        command: "agentsContentSaved",
        scope,
        ok: false,
        error: String(error),
      });
    }
  }

  private async handleGetAuthStatus(): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "getAuthStatus",
      )) as {
        isAuthenticated: boolean;
        credential?: AccountCredential;
        user: { id: string; email?: string } | undefined;
        serverUrl: string;
      };
      if (result.serverUrl) {
        this.configStore.setConfiguration({ serverUrl: result.serverUrl });
      }
      this.postMessage({
        command: "authStatusResponse",
        isAuthenticated: result.isAuthenticated,
        credential: result.credential,
        user: result.user,
        serverUrl: result.serverUrl,
      });
      this.seedAccountFromAuth(this.currentHost, result);
      this.pushAccountInfo();
      void this.refreshUsageForHost(this.currentHost);
      this.postMessage({
        command: "configurationResponse",
        configurationData: this.cachedConfigurationData(),
      });
    } catch (error) {
      console.error("[DesktopHost] 获取认证状态失败:", error);
      this.postMessage({
        command: "authStatusResponse",
        isAuthenticated: false,
        user: null,
      });
    }
  }

  /**
   * Route a remote host's SSO auth URL to the system browser (spec: SSO 登录
   * scenario 8). The daemon's callback server listens on the remote 127.0.0.1
   * and a browser on this machine can't reach it directly — forward the
   * callback port over SSH, rewrite callback_url to the local forwarded port,
   * and only then open the page. The tunnel is kept in pendingAuthTunnels and
   * torn down by handleLogin once the request settles.
   */
  private async handleRemoteAuthUrl(host: string, url: string): Promise<void> {
    try {
      const forward = await this.portForwardManager.forwardAuthCallback(
        host,
        url,
      );
      this.pendingAuthTunnels.set(host, forward);
      void shell
        .openExternal(forward.authUrl)
        .catch((error) => this.reportExternalOpenFailure(error));
    } catch (error) {
      console.error(`[DesktopHost] ${host} 的 SSO 回调端口转发失败:`, error);
      this.pushSystemMessage(
        `登录回调端口转发失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Hand an MCP authorization page to the system browser (spec ecosystem/mcp.md
   * 场景 37).
   *
   * On an ssh host the authorization callback server listens on the REMOTE
   * 127.0.0.1, which this machine's browser cannot reach — so the callback port
   * is forwarded over ssh **first**, and only then is the page opened. The URL
   * is opened unchanged: the loopback port is part of what the authorization
   * server registered and what the remote callback server checks its Host
   * header against (see PortForwardManager.forwardMcpCallback).
   *
   * When the forward cannot be established (local port taken, ssh refused) the
   * row is told — it switches to its paste box instead of waiting out the
   * 5-minute window for a callback that cannot arrive.
   */
  private async openMcpAuthorizationUrl(
    paneId: string | undefined,
    url: string,
    serverName: string | undefined,
  ): Promise<void> {
    const host = this.hostForPane(paneId);
    const needsForward =
      host !== LOCAL_HOST &&
      !isWslHost(host) &&
      mcpAuthorizationCallbackPort(url) !== undefined;
    if (needsForward) {
      try {
        await this.portForwardManager.forwardMcpCallback(host, url);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[DesktopHost] MCP 授权回调端口转发失败:", error);
        this.pushSystemMessage(`授权页没能打开：${message}`);
        this.postMessage({
          command: "mcpAuthForwardFailed",
          paneId,
          serverName,
          // 带上这次没能打开的地址：那一行据此丢掉「针对上一条授权」的迟到回复。
          url,
          error: message,
        });
        return;
      }
    }
    try {
      await shell.openExternal(url);
    } catch (error) {
      this.reportExternalOpenFailure(error);
    }
  }

  /**
   * Post-login bookkeeping shared by the webview's 登录 button and the deep
   * link's auth gate: seed the account card, refresh usage, and rebuild the
   * agent so it picks up the SSO gateway config.
   */
  private async afterLogin(
    host: string,
    user: { id: string; email?: string } | undefined,
  ): Promise<void> {
    this.seedAccountFromAuth(host, {
      isAuthenticated: true,
      // 登录成功即企业账号形态，这里必须显式带 `credential`：缺省时
      // seedAccountFromAuth 会沿用 cache 里登录前那份（未登录 ⇒ `none`），随后
      // 的 pushAccountInfo 把 webview 在 loginResponse 里乐观置上的 `sso`
      // 覆盖回 `none` —— 卡片按凭据形态渲染，于是继续显示「登录」按钮，直到下一次
      // authStatusResponse 才恢复。本机的网关凭据带上：登录后它的语义是「退出登录
      // 后会落到的那份」。
      credential: {
        kind: "sso",
        gateway: this.accountCache.get(host)?.credential?.gateway ?? null,
      },
      user: user ?? null,
    });
    if (host === this.currentHost) this.syncAccountCard();
    // Reinitialize agent to pick up SSO config
    await this.updateAgentConfig();
  }

  /**
   * 登录进行中（点了「登录」到授权回到本地回调之前）。登录要把人送去外部浏览器，
   * 这段时间按钮一直可点：重复点击会各起一套本地回调 server + 浏览器标签，并且
   * 各触发一次 `afterLogin` → 对该 host 上**每个会话**做一轮 `destroy()` +
   * `Agent.create()`（重建是串行的，见 updateAgentConfig）。会话多时「切换账号
   * 登录几次之后就越来越慢」正是这条路径（PM 3500343150983424）。
   */
  private loginInFlight: Promise<void> | null = null;

  private handleLogin(): Promise<void> {
    if (!this.loginInFlight) {
      this.loginInFlight = this.runLogin().finally(() => {
        this.loginInFlight = null;
      });
    }
    return this.loginInFlight;
  }

  private async runLogin(): Promise<void> {
    const host = this.currentHost;
    try {
      const result = (await this.utilityClientFor(host).request("login")) as {
        user: { id: string; email?: string } | undefined;
      };
      this.postMessage({
        command: "loginResponse",
        success: true,
        user: result.user,
      });
      // 登录完成：seed 账户卡片 + 拉用量。登录态进入不弹重启确认（确认框只由
      // 用户点开「更新」按钮时弹出）。
      await this.afterLogin(host, result.user);
    } catch (error) {
      console.error("[DesktopHost] 登录失败:", error);
      const reason = error instanceof Error ? error.message : String(error);
      this.postMessage({
        command: "loginResponse",
        success: false,
        error: reason,
      });
      // webview 只处理 loginResponse 的成功分支，失败分支什么都不做 —— 只回包
      // 的话，点了「登录」的人看到的是一次毫无反应的空转（浏览器关掉、授权被
      // 拒、回调超时都一样），所以这里再给一条 toast。
      this.showToast({
        message: `登录失败：${this.errorSummary(reason)}`,
        type: "error",
      });
    } finally {
      // The code exchange has settled (success or failure) — the callback
      // tunnel's job is done, tear it down so no orphan ssh process lingers
      // (spec: SSO 登录 scenario 8).
      const forward = this.pendingAuthTunnels.get(host);
      if (forward) {
        forward.close();
        this.pendingAuthTunnels.delete(host);
      }
    }
  }

  private async handleLogout(): Promise<void> {
    try {
      await this.utilityClientFor(this.currentHost).request("logout");
      this.postMessage({ command: "logoutResponse", success: true });
      // 登出：清空账户卡片的登录态与用量（spec 场景 8/9）。
      this.accountCache.set(this.currentHost, {
        isAuthenticated: false,
        user: null,
        billing: null,
        apiQuota: null,
      });
      this.pushAccountInfo();
      await this.updateAgentConfig();
    } catch (error) {
      console.error("[DesktopHost] 登出失败:", error);
      this.postMessage({
        command: "logoutResponse",
        success: false,
        error: String(error),
      });
    }
  }

  /**
   * `refreshed` 标记：本次回包是「打开界面触发的后台清单刷新」结束后的补发，
   * webview 据此收起界面内的「检查更新中」提示（spec 插件市场场景 12/13）。
   * 返回插件行供变更后的提示文案反查显示名/版本；拉取失败时已提示，返回 null。
   *
   * 取列表这一刻的当前工程即锚点（spec 插件市场 A-018）：桌面端当前工程跟着
   * 聚焦分屏 / 选中对话走，而插件视图只在挂载时拉一次列表，所以「打开视图时的
   * 当前工程」= 用户看到的那份作用域呈现。锚点钉在这里，随后的写操作沿用同一
   * 个值，不读会被切走的 this.workdir（切换对话会先关闭整页，见场景 2）。
   */
  private async handleListPlugins(
    refreshed = false,
  ): Promise<PluginListRow[] | null> {
    this.pluginAnchorWorkdir = this.workdir;
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "listPlugins",
        {
          workdir: this.pluginAnchorWorkdir,
        },
      )) as { plugins: PluginListRow[] };
      this.postMessage({
        command: "listPluginsResponse",
        plugins: result.plugins,
        ...(refreshed ? { refreshed: true } : {}),
        // 锚点原样回带（场景 12/13/22）：弹窗的 project / local 两档据此标明
        // 写进哪个工程，缺省时 webview 把这两档置灰（锚点为空时 project /
        // local 记录无从判断，写下去也只会落到 CLI 子进程的随机 cwd）
        anchorWorkdir: this.pluginAnchorWorkdir,
      });
      return result.plugins;
    } catch (error) {
      this.showToast({ message: `获取插件列表失败: ${error}`, type: "error" });
      return null;
    }
  }

  /**
   * 插件变更成功后的结果提示（spec 插件「插件市场操作提示」）：文案与原型/
   * 需求文档逐字一致，中性色顶部轻提示。显示名与升级后版本从刷新后的插件列表
   * 里按 `pluginId`（`<name>@<marketplace>`）反查，查不到时退回 id 的名称段。
   * 安装/卸载/更新/更换作用域之外的动作（启用/禁用）在文档口径外，不提示。
   */
  private showPluginMutationToast(
    method: PluginMutationMethod,
    params: Record<string, unknown>,
    plugins: PluginListRow[] | null,
  ): void {
    const pluginId = String(params.pluginId ?? "");
    const hit = (plugins ?? []).find((p) => p.id === pluginId);
    const name = hit?.name ?? pluginId.split("@")[0];
    const scope = params.scope ? String(params.scope) : "user";
    switch (method) {
      case "installPlugin":
        this.showToast({
          message: `已安装「${name}」（作用域：${scope}）`,
          type: "success",
        });
        break;
      case "uninstallPlugin":
        this.showToast({ message: `已卸载「${name}」`, type: "success" });
        break;
      case "updatePlugin": {
        const version = hit?.version ?? hit?.latestVersion;
        this.showToast({
          message: version
            ? `已更新「${name}」至 v${version}`
            : `已更新「${name}」`,
          type: "success",
        });
        break;
      }
      default:
        break;
    }
  }

  private async handlePluginMutation(
    method: PluginMutationMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.utilityClientFor(this.currentHost).request(method, {
        ...params,
        // 用列表那一次的锚点，不用「此刻的当前工程」（spec A-018）——用户可能刚
        // 点了保存就切走对话，那时 this.workdir 已经是另一条对话的工程了。
        workdir: this.pluginAnchorWorkdir ?? this.workdir,
      });
      const plugins = await this.handleListPlugins();
      this.showPluginMutationToast(method, params, plugins);
      // 插件装卸不再重建会话：只提示一次，由用户敲 /reload-plugins 就地生效
      // （docs/specs/ecosystem/plugin.md「插件变更的就地重载」）。
      this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `插件操作失败: ${error}`, type: "error" });
    }
  }

  private async handleGetProjectSettings(paneId: string): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getProjectSettings", { workdir })) as {
        enabledPlugins: Record<string, boolean>;
      };
      this.postMessage({
        command: "projectSettings",
        paneId,
        enabledPlugins: result.enabledPlugins,
        // 归属键：请求所用 workdir 恒回带（webview 据此过期即弃 + 键控缓存）
        workdir,
      });
    } catch (error) {
      this.showToast({ message: `获取项目设置失败: ${error}`, type: "error" });
    }
  }

  private async handleGetHooksConfig(
    paneId: string,
    scope?: string,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getHooksConfig", {
        scope,
        workdir,
        sessionId: this.agentForPane(paneId)?.sessionId,
      })) as { hooks?: Record<string, unknown> };
      this.postMessage({
        command: "hooksConfigResponse",
        paneId,
        scope: scope ?? "user",
        hooks: result.hooks,
      });
    } catch (error) {
      this.showToast({ message: `获取钩子配置失败: ${error}`, type: "error" });
    }
  }

  private async handleGetMcpConfig(
    paneId: string,
    scope?: string,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getMcpConfig", {
        scope,
        workdir,
        sessionId: this.agentForPane(paneId)?.sessionId,
      })) as { mcpServers: Record<string, unknown> };
      this.postMessage({
        command: "mcpConfigResponse",
        paneId,
        scope: scope ?? "user",
        mcpServers: result.mcpServers,
      });
    } catch (error) {
      this.showToast({ message: `获取 MCP 配置失败: ${error}`, type: "error" });
    }
  }

  private async handleSetBuiltinPluginEnabled(
    paneId: string,
    pluginId: string,
    enabled: boolean,
    scope?: Scope,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("setBuiltinPluginEnabled", {
        pluginId,
        enabled,
        scope,
        workdir,
      })) as { enabledPlugins: Record<string, boolean> };
      this.postMessage({
        command: "projectSettings",
        paneId,
        enabledPlugins: result.enabledPlugins,
        // 归属键：请求所用 workdir 恒回带（同 handleGetProjectSettings）
        workdir,
      });
      // 内置插件开关（项目设置 SDD）同样不再重建：只提示一次，由 /reload-plugins
      // 就地生效（spec builtin-sdd-plugin /「插件变更的就地重载」）。
      this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `修改项目设置失败: ${error}`, type: "error" });
    }
  }

  /**
   * 设置页插件市场「新建市场 → 本地路径」：打开系统目录选择器，把选中路径
   * 回给 webview（webview 再发 addMarketplace 走统一的新增/报错路径）。用户
   * 取消时只回 requestId，path 缺省。系统对话框只能选本地目录（与
   * handleSelectWorkdir 同语义，但不激活工作目录、不切主机）。
   */
  private async handleSelectPluginMarketFolder(
    requestId: string,
  ): Promise<void> {
    if (!this.mainWindow || !requestId) return;
    const result = await dialog.showOpenDialog(this.mainWindow, {
      title: "选择插件市场目录",
      properties: ["openDirectory"],
    });
    this.postMessage({
      command: "pluginMarketFolderSelected",
      requestId,
      ...(result.canceled || result.filePaths.length === 0
        ? {}
        : { path: result.filePaths[0] }),
    });
  }

  private async handleListMarketplaces(refreshed = false): Promise<void> {
    try {
      const marketplaces = await this.utilityClientFor(
        this.currentHost,
      ).request("listMarketplaces", { workdir: this.workdir });
      this.postMessage({
        command: "listMarketplacesResponse",
        marketplaces,
        ...(refreshed ? { refreshed: true } : {}),
      });
    } catch (error) {
      this.showToast({ message: `获取市场列表失败: ${error}`, type: "error" });
    }
  }

  /**
   * 打开设置页插件市场视图时的后台清单刷新：只拉各市场检出、不升级任何插件
   * （spec 插件市场 A-013 场景 5）。刷新在后台进行、不阻塞界面，完成后把两份
   * 最新列表推给已打开的视图（场景 2）；失败按场景 9 静默记日志、不打扰用户。
   */
  private async handleRefreshMarketplaces(): Promise<void> {
    try {
      await this.utilityClientFor(this.currentHost).request(
        "refreshMarketplaces",
        { workdir: this.workdir },
      );
    } catch (error) {
      console.error("[DesktopHost] 刷新市场清单失败:", error);
    } finally {
      await this.handleListMarketplaces(true);
      await this.handleListPlugins(true);
    }
  }

  /**
   * 新增 / 移除市场。插件按所属市场组织，市场增减会改变插件集合 → 市场列表与插件
   * 列表都刷新（spec 插件市场场景 15）。更新市场走 [handleUpdateMarketplace]
   * （需要拿到升级数量）。成功后按原型/需求文档逐字提示（新建用 SDK 返回的市场名，
   * 移除用请求里的名字）。
   */
  private async handleMarketplaceMutation(
    method: MarketplaceMutationMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        method,
        {
          ...params,
          workdir: this.workdir,
        },
      )) as { name?: string } | null;
      await this.handleListMarketplaces();
      await this.handleListPlugins();
      if (method === "addMarketplace") {
        this.showToast({
          message: `已添加市场「${result?.name ?? ""}」`,
          type: "success",
        });
      } else if (method === "removeMarketplace") {
        this.showToast({
          message: `已移除市场「${String(params.name ?? "")}」`,
          type: "success",
        });
      }
    } catch (error) {
      this.showToast({ message: `市场操作失败: ${error}`, type: "error" });
    }
  }

  /**
   * 批量更新插件：按当前清单升级该市场内所有已安装且有新版本的插件（升级发生在
   * SDK 侧），不拉取检出——清单刷新由打开插件市场视图时的 refreshMarketplaces
   * 承担（spec 插件市场 A-013/场景 14）。按实际升级数量提示——0 个时提示
   * 「已是最新」（场景 13）。插件版本可能变化 → 两个列表都刷新。
   */
  private async handleUpdateMarketplace(name?: string): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "updateMarketplace",
        { name, workdir: this.workdir },
      )) as { updated?: number };
      await this.handleListMarketplaces();
      await this.handleListPlugins();
      const updated = result?.updated ?? 0;
      const marketLabel = name ? `「${name}」` : "当前市场";
      this.showToast({
        message:
          updated > 0
            ? `${marketLabel}已更新 ${updated} 个插件`
            : `${marketLabel}已是最新`,
        type: "success",
      });
      // 批量更新同属插件变更：只有真的升级了插件才产生「待应用」信号
      // （spec plugin「插件变更的就地重载」场景 1）。
      if (updated > 0) this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `更新市场失败: ${error}`, type: "error" });
    }
  }

  private async handleRequestHistory(requestId: string): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "getPromptHistory",
      )) as { history: unknown[] };
      this.postMessage({
        command: "historyResponse",
        // 归属键：请求 requestId 原样带回（webview 过期即弃）
        requestId,
        history: result.history,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取历史记录失败:", error);
      this.postMessage({
        command: "historyError",
        error: `获取历史记录失败: ${error}`,
      });
    }
  }

  private async handleSearchHistory(
    query: string,
    requestId: string,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "searchPromptHistory",
        { query },
      )) as { history: unknown[] };
      this.postMessage({
        command: "historyResponse",
        // 归属键：请求 requestId 原样带回（webview 过期即弃）
        requestId,
        history: result.history,
      });
    } catch (error) {
      console.error("[DesktopHost] 搜索历史记录失败:", error);
      this.postMessage({
        command: "historyError",
        error: `搜索历史记录失败: ${error}`,
      });
    }
  }

  private async handleFileSuggestions(
    filterText: string,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    try {
      // 子代理条目与文件建议同一条回包：`@` 下拉只有一个列表（spec
      // multi-agent/subagent.md「显式子代理调用」）。
      const [suggestions, agents] = await Promise.all([
        this.findWorkspaceFiles(filterText),
        this.getAgentMentionItems(paneId),
      ]);
      this.postMessage({
        command: "fileSuggestionsResponse",
        suggestions: [...agents, ...suggestions],
        filterText,
        requestId,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取文件建议失败:", error);
      this.postMessage({
        command: "fileSuggestionsError",
        error: `获取文件建议失败: ${error}`,
        requestId,
      });
    }
  }

  /**
   * `@` 下拉里的子代理条目（spec `multi-agent/subagent.md`「显式子代理调用」）。
   * 名字/描述的过滤在 webview 做，宿主只报「这个会话有哪些子代理」；没有可用
   * 会话就返回空——候选增强不该让文件建议整条失败。
   */
  private async getAgentMentionItems(
    paneId?: string,
  ): Promise<Record<string, string | boolean>[]> {
    const agent = this.agentForPane(paneId);
    if (!agent) return [];
    try {
      const configurations = await agent.getSubagentConfigurations();
      return (configurations ?? []).map((configuration) => ({
        path: `agent:${configuration.name}`,
        relativePath: "",
        name: configuration.name,
        extension: "",
        icon: "codicon-hubot",
        isDirectory: false,
        agentName: configuration.name,
        agentDescription: configuration.description ?? "",
      }));
    } catch (error) {
      console.error("[DesktopHost] 获取子代理建议失败:", error);
      return [];
    }
  }

  private async findWorkspaceFiles(
    filterText: string,
  ): Promise<Record<string, string | boolean>[]> {
    const host = this.currentHost;
    // Anchor @file search to the session's stable root (initialize-time cwd):
    // bash cd drifts this.workdir via pane focus, but file suggestions belong
    // to the project the session works in — the workspace root, which moves only
    // when the session itself relocates (EnterWorktree / ExitWorktree). Before
    // any agent activation (fresh launch) this.workdir is unset while the webview
    // already treats recents[0] as the effective workdir — mirror that fallback
    // so @file suggestions work before a directory is picked.
    const workdir =
      (this.activeAgent ? this.workspaceRootOf(this.activeAgent) : undefined) ??
      this.workdir ??
      this.configStore.getRecentWorkdirsForHost(host)[0];
    if (!workdir) return [];
    try {
      // Remote workdirs are POSIX paths; path.join/basename on Windows would mangle them.
      const join =
        host === LOCAL_HOST
          ? path.join.bind(path)
          : path.posix.join.bind(path.posix);
      const basename =
        host === LOCAL_HOST
          ? path.basename.bind(path)
          : path.posix.basename.bind(path.posix);
      const result = (await this.utilityClientFor(host).request("searchFiles", {
        query: filterText || "",
        maxResults: 50,
        workdir,
      })) as { files: Array<{ path: string; type: string }> };

      const allItems = result.files.map((item) => {
        const relativePath = item.path;
        const fullPath = join(workdir, relativePath);
        const normalizedPath = relativePath.endsWith("/")
          ? relativePath.slice(0, -1)
          : relativePath;
        const name = basename(normalizedPath);
        const extensionMatch = name.match(/\.([^.]+)$/);
        const extension = extensionMatch ? extensionMatch[1] : "";
        const isDirectory = item.type === "directory";
        return {
          path: fullPath,
          relativePath,
          name,
          extension,
          icon: isDirectory ? "codicon-folder" : "codicon-file",
          isDirectory,
        };
      });

      allItems.sort((a, b) => {
        const aNameMatch = (a.name as string)
          .toLowerCase()
          .startsWith((filterText || "").toLowerCase());
        const bNameMatch = (b.name as string)
          .toLowerCase()
          .startsWith((filterText || "").toLowerCase());
        if (aNameMatch && !bNameMatch) return -1;
        if (!aNameMatch && bNameMatch) return 1;
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return (a.name as string).localeCompare(b.name as string);
      });

      return allItems;
    } catch (error) {
      console.error("[DesktopHost] 搜索工作区文件失败:", error);
      return [];
    }
  }

  private async handleUploadFilesToArtifacts(
    files: Array<{ name: string; data: ArrayBuffer }>,
    paneId?: string,
  ): Promise<void> {
    try {
      const host = this.currentHost;
      const isRemote = host !== LOCAL_HOST;
      const uploadedFiles: string[] = [];
      const errors: string[] = [];

      for (const file of files) {
        try {
          let finalPath: string;
          if (isRemote) {
            // Remote: write the bytes on the host where the agent runs (via the
            // remote daemon) so the returned path is reachable by its tools —
            // a local path would be invisible to the remote agent.
            const result = (await this.utilityClientFor(host).request(
              "writeArtifactFile",
              {
                name: file.name,
                contentBase64: Buffer.from(file.data).toString("base64"),
              },
            )) as { path: string };
            finalPath = result.path;
          } else {
            const artifactsDir = path.join(os.tmpdir(), "wave-artifacts");
            if (!fs.existsSync(artifactsDir)) {
              fs.mkdirSync(artifactsDir, { recursive: true });
            }
            finalPath = path.join(artifactsDir, file.name);
            let counter = 1;
            while (fs.existsSync(finalPath)) {
              const ext = path.extname(file.name);
              const baseName = path.basename(file.name, ext);
              finalPath = path.join(
                artifactsDir,
                `${baseName}_${counter}${ext}`,
              );
              counter++;
            }
            fs.writeFileSync(finalPath, Buffer.from(file.data));
          }
          uploadedFiles.push(finalPath);
        } catch (error) {
          errors.push(`${file.name}: ${error}`);
        }
      }

      if (uploadedFiles.length > 0) {
        this.postMessage({
          command: "uploadSuccess",
          uploadedFiles,
          message: `成功上传 ${uploadedFiles.length} 个文件到临时目录`,
          ...(paneId !== undefined ? { paneId } : {}),
        });
      }
      if (errors.length > 0) {
        this.postMessage({
          command: "uploadError",
          errors,
          message: `部分文件上传失败: ${errors.length} 个错误`,
          ...(paneId !== undefined ? { paneId } : {}),
        });
        // 回包只到「发起这次上传的那个输入框」的安全网里，别处（例如另一个分屏
        // 的输入框、或是替换掉它的新会话态）看不到 —— 用户面对的仍是「点了上传，
        // 什么都没发生」。所以再给一条窗口级 toast，只带上第一个失败原因。
        this.showToast({
          message: `部分文件上传失败：${errors.length} 个文件，${this.errorSummary(errors[0] ?? "")}`,
          type: "error",
        });
      }
    } catch (error) {
      console.error("[DesktopHost] 文件上传处理失败:", error);
      this.postMessage({
        command: "uploadError",
        error: `文件上传处理失败: ${error}`,
        ...(paneId !== undefined ? { paneId } : {}),
      });
      this.showToast({
        message: `文件上传失败：${this.errorSummary(String(error))}`,
        type: "error",
      });
    }
  }

  private async handleOpenPath(filePath: string, host: string): Promise<void> {
    if (!filePath) return;
    // Executables never reach the OS opener, whoever asks (spec
    // core/send-user-file-tool.md 用户故事「可执行文件不让打开」). The message layer
    // already refuses to route them here, but that entry point is a policy, not a
    // gate — a delivered `.exe` must be unable to launch even if the request
    // arrives anyway.
    if (isBlockedExecutablePath(filePath)) {
      this.pushSystemMessage(`出于安全，不打开可执行文件: ${filePath}`);
      return;
    }
    try {
      // A WSL session's path is POSIX and means nothing to a Windows API — the
      // distro filesystem is reachable through the `\\wsl.localhost\` share, so
      // hand the OS that form instead.
      const distro = parseWslHostId(host);
      const target = (distro && wslUncPath(distro, filePath)) || filePath;
      const err = await shell.openPath(target);
      if (err) {
        this.pushSystemMessage(`打开文件失败: ${err}`);
      }
    } catch (error) {
      this.pushSystemMessage(`打开文件失败: ${error}`);
    }
  }

  /** Image extensions the file panel can inline (local host; remote keys off mime). */
  private readonly FILE_PANEL_IMAGE_EXTS = new Set([
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
    "bmp",
    "ico",
  ]);

  /** Mime per extension for the inline data URL (local images; remote uses `file -b -I`). */
  private readonly IMAGE_MIME_BY_EXT: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
  };

  /**
   * Read a file for the file panel and push desktopFileContent to its pane.
   * Local files are read straight from disk; remote ones over ssh (base64 for
   * images, NUL-detected text otherwise). Failures land in fileView.error and
   * render inside the panel — no chat system message (spec scenarios 14/16).
   */
  private async handleFilePanelOpen(
    paneId: string,
    filePath: string,
    startLine?: number,
    endLine?: number,
  ): Promise<void> {
    if (!filePath) return;
    const host = this.hostForPane(paneId);
    try {
      const fileView =
        host === LOCAL_HOST
          ? await this.readLocalFileForPanel(paneId, filePath)
          : await this.readRemoteFileForPanel(host, filePath);
      this.postMessage({
        command: "desktopFileContent",
        paneId,
        fileView: { ...fileView, startLine, endLine },
      });
    } catch (error) {
      this.postMessage({
        command: "desktopFileContent",
        paneId,
        // `missing` 是「路径已不在」这一种失败：webview 据此把标签标为不可用
        // 而不是给一条错误横幅（spec 场景 13）。
        fileView: {
          path: filePath,
          host,
          error: error instanceof Error ? error.message : String(error),
          missing: isMissingPathError(error),
        },
      });
    }
  }

  /**
   * One level of the file panel's tree (spec desktop-file-panel.md「文件面板
   * 工作区目录树」). The listing itself is the host-agnostic
   * `listDirectoryEntries` RPC: a local pane goes to the local stdio client, a
   * remote pane through that host's daemon tunnel, so both share one
   * implementation of ordering, junk filtering and the per-level cap. Reads
   * (`handleFilePanelOpen`) stay fs/ssh-direct by contrast — a byte stream has
   * no ordering or filtering to agree on.
   *
   * No root containment check here, deliberately: the tree root is chosen
   * host-side (`projectRootForPane`) and this panel can already open any path a
   * message carries, so refusing out-of-root *listings* would add failure modes
   * (symlinked roots, POSIX remote paths through the Windows `path` module)
   * without removing a capability. The webview names a path, never a root.
   */
  private async handleFilePanelListDir(
    paneId: string,
    dirPath: string,
  ): Promise<void> {
    if (!dirPath) return;
    const host = this.hostForPane(paneId);
    const reply = (payload: {
      entries?: FileTreeEntry[];
      total?: number;
      error?: string;
    }) =>
      this.postMessage({
        command: "desktopDirEntries",
        paneId,
        path: dirPath,
        ...payload,
      });
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listDirectoryEntries",
        { dir: dirPath },
      )) as { entries: FileTreeEntry[]; total: number };
      reply({ entries: result.entries, total: result.total });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Re-host a .html file on the loopback preview server and reply with its
   * URL (spec: desktop-preview.md「本地 HTML 文件预览」). Local sessions serve
   * the file's real directory (relative css/js/img references resolve);
   * remote sessions are content-level only — the fetched bytes land in a
   * userData cache dir which becomes the serve root, so missing siblings
   * degrade inside the page (scenario 3). Errors reply with `error` and the
   * webview falls back to the file panel (scenario 4).
   */
  private async handlePreviewFile(
    paneId: string,
    filePath: string,
    requestId: string,
  ): Promise<void> {
    const reply = (payload: { url?: string; error?: string }) =>
      this.postMessage({
        command: "desktopPreviewFileResult",
        paneId,
        requestId,
        ...payload,
      });
    if (!filePath || !requestId) return;
    const host = this.hostForPane(paneId);
    try {
      let rootDir: string;
      let servePath: string;
      if (host === LOCAL_HOST) {
        const stat = await fs.promises.stat(filePath).catch(() => null);
        if (!stat || !stat.isFile()) throw new Error(`文件不存在：${filePath}`);
        rootDir = path.dirname(filePath);
        servePath = filePath;
      } else {
        // Content-level: fetch the bytes once, cache them locally, serve that.
        // The cache path is namespaced by the remote parent directory's hash —
        // same-basename files in different remote dirs must not overwrite each
        // other while both are being previewed.
        const result = await readRemoteFile(host, filePath);
        if (result.type === "binary" || result.type === "image") {
          throw new Error("该文件不是可预览的 HTML 文本");
        }
        const content = Buffer.from(
          result.contentBase64 ?? "",
          "base64",
        ).toString("utf8");
        if (result.truncated) {
          throw new Error("文件过大，无法预览");
        }
        const dirHash = createHash("sha1")
          .update(path.dirname(filePath))
          .digest("hex")
          .slice(0, 10);
        const cacheDir = path.join(
          app.getPath("userData"),
          "html-preview-cache",
          host.replace(/[^A-Za-z0-9._-]+/g, "_"),
          dirHash,
        );
        const fileName = path.basename(filePath) || "index.html";
        await fs.promises.mkdir(cacheDir, { recursive: true });
        servePath = path.join(cacheDir, fileName);
        await fs.promises.writeFile(servePath, content, "utf8");
        rootDir = cacheDir;
      }
      // requestPath (the clicked path) is the release key, not the local
      // servePath — a remote fetch re-homes the bytes, but release comes back
      // with the path the webview tab remembers.
      const url = await this.htmlPreviewServer.acquire(
        paneId,
        rootDir,
        servePath,
        filePath,
      );
      reply({ url });
    } catch (error) {
      reply({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The preview pane's source view (spec desktop-preview.md「HTML 预览的源码
   * 视图」). Deliberately the file panel's own readers, not a second
   * implementation: a local pane reads fs, a remote pane goes through that
   * session's host, and the 2 MB / 2000-line cap is the same one the panel uses —
   * so the code the user reads next to the rendered page is the same code the
   * file panel shows. Images/binaries come back from those readers without a
   * `content` field; that becomes an error the pane can render.
   */
  private async handlePreviewSourceFile(
    paneId: string,
    filePath: string,
    requestId: string,
  ): Promise<void> {
    const reply = (payload: {
      content?: string;
      truncated?: boolean;
      error?: string;
    }) =>
      this.postMessage({
        command: "desktopPreviewSourceResult",
        paneId,
        requestId,
        path: filePath,
        ...payload,
      });
    if (!filePath || !requestId) return;
    const host = this.hostForPane(paneId);
    try {
      const view =
        host === LOCAL_HOST
          ? await this.readLocalFileForPanel(paneId, filePath)
          : await this.readRemoteFileForPanel(host, filePath);
      if (typeof view.content !== "string") {
        throw new Error(
          typeof view.error === "string"
            ? view.error
            : "该文件没有可显示的文本",
        );
      }
      reply({ content: view.content, truncated: view.truncated === true });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * The directory the file panel treats as the session's workdir — what
   * "inside the workdir" means for in-panel editing (spec
   * desktop-file-panel.md「文件面板内编辑与保存」 scenario 1/2). This is the
   * directory the user is looking at (`currentWorkdir`, which follows a bash
   * `cd`), not `projectRootForPane`'s stable project root.
   */
  private currentWorkdirForPane(paneId?: string): string | undefined {
    const agent = this.agentForPane(paneId);
    return (agent ? agent.currentWorkdir : undefined) ?? this.workdir;
  }

  /** Local read: image → base64; text → first 2MB / 2000 lines, NUL-detected. */
  private async readLocalFileForPanel(
    paneId: string,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) throw new MissingPathError(`文件不存在：${filePath}`);
    if (stat.isDirectory()) throw new Error("无法在面板中显示目录");

    const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
    if (this.FILE_PANEL_IMAGE_EXTS.has(ext)) {
      const data = await fs.promises.readFile(filePath);
      const mime = this.IMAGE_MIME_BY_EXT[ext] ?? "application/octet-stream";
      return {
        path: filePath,
        host: LOCAL_HOST,
        imageBase64: `data:${mime};base64,${data.toString("base64")}`,
      };
    }

    // +1 byte probes whether the file exceeds the cap without a second stat.
    const readLen = REMOTE_FILE_MAX_BYTES + 1;
    const buf = Buffer.alloc(readLen);
    const handle = await fs.promises.open(filePath, "r");
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buf, 0, readLen, 0));
    } finally {
      await handle.close();
    }
    if (buf.subarray(0, Math.min(bytesRead, 8192)).includes(0)) {
      return {
        path: filePath,
        host: LOCAL_HOST,
        error: "二进制文件无法在面板中显示",
      };
    }
    const rawContent = buf
      .subarray(0, Math.min(bytesRead, REMOTE_FILE_MAX_BYTES))
      .toString("utf8");
    const allLines = rawContent.split("\n");
    const tooManyLines = allLines.length > REMOTE_FILE_MAX_LINES;
    const truncated = bytesRead > REMOTE_FILE_MAX_BYTES || tooManyLines;
    // Editable in the panel only when the panel holds the WHOLE file *and* the
    // path sits inside the session workdir — writing back a truncated read
    // would destroy the rest of the file (spec desktop-file-panel.md
    // 「文件面板内编辑与保存」 scenario 1/2).
    const wholeFile = !truncated && bytesRead > 0;
    const contentHash = wholeFile
      ? createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex")
      : undefined;
    const editable =
      contentHash !== undefined &&
      (await this.isInsidePaneWorkdir(paneId, filePath));
    return {
      path: filePath,
      host: LOCAL_HOST,
      content: tooManyLines
        ? allLines.slice(0, REMOTE_FILE_MAX_LINES).join("\n")
        : rawContent,
      truncated,
      // Total line count is exact only when the whole file was read (≤ cap).
      totalLines:
        bytesRead <= REMOTE_FILE_MAX_BYTES
          ? allLines.length - (rawContent.endsWith("\n") ? 1 : 0)
          : undefined,
      contentHash,
      editable,
    };
  }

  /** Path containment check for in-panel writes: the resolved path (symlinks
   *  followed, same as the save side) must live under the pane's workdir. Both
   *  ends compare realpaths so a symlink inside the workdir pointing elsewhere
   *  never gets an edit affordance it cannot use. */
  private async isInsidePaneWorkdir(
    paneId: string,
    filePath: string,
  ): Promise<boolean> {
    const workdir = this.currentWorkdirForPane(paneId);
    if (!workdir) return false;
    const realWorkdir = await fs.promises
      .realpath(workdir)
      .catch(() => path.resolve(workdir));
    const realTarget = await fs.promises.realpath(filePath).catch(() => null);
    return realTarget !== null && isPathInside(realTarget, realWorkdir);
  }

  /**
   * Save a file-panel draft (spec desktop-file-panel.md「文件面板内编辑与保存」).
   *
   * Local sessions only — a remote session's panel stays read-only, so a save
   * arriving from there is a stale UI, not an error the user caused. The write
   * is guarded by the session workdir and by the sha256 the panel read: if the
   * disk copy moved on (agent write/edit, external save), nothing is written and
   * the user gets to choose overwrite vs reload.
   */
  private async handleFilePanelSave(
    paneId: string,
    filePath: string,
    content: string,
    contentHash: string,
    requestId: string,
  ): Promise<void> {
    const reply = (
      status: "saved" | "conflict" | "denied" | "error",
      extra: { message?: string; contentHash?: string } = {},
    ) =>
      this.postMessage({
        command: "desktopFileSaveResult",
        paneId,
        requestId,
        status,
        ...extra,
      });

    if (!filePath || contentHash === undefined) {
      reply("denied", { message: "该文件不支持在面板内编辑" });
      return;
    }
    if (this.hostForPane(paneId) !== LOCAL_HOST) {
      reply("denied", { message: "远端会话的文件不能在面板内保存" });
      return;
    }
    const workdir = this.currentWorkdirForPane(paneId);
    if (!workdir) {
      reply("denied", { message: "当前会话没有工作目录，无法保存文件" });
      return;
    }
    if (Buffer.byteLength(content, "utf8") > REMOTE_FILE_MAX_BYTES) {
      reply("error", { message: "文件内容超过 2MB，无法在面板内保存" });
      return;
    }

    // realpath on both sides: a symlink inside the workdir must not become a
    // write path to somewhere else.
    const realWorkdir = await fs.promises
      .realpath(workdir)
      .catch(() => path.resolve(workdir));
    const target = await fs.promises.realpath(filePath).catch(() => null);
    if (!target) {
      reply("conflict", { message: "文件已被删除，无法保存" });
      return;
    }
    if (!isPathInside(target, realWorkdir)) {
      reply("denied", { message: "该文件在会话工作目录之外，不能保存" });
      return;
    }

    let current: Buffer;
    try {
      current = await fs.promises.readFile(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      reply(code === "ENOENT" ? "conflict" : "error", {
        message:
          code === "ENOENT"
            ? "文件已被删除，无法保存"
            : `读取文件失败：${errorMessage(error)}`,
      });
      return;
    }
    const diskHash = createHash("sha256").update(current).digest("hex");
    if (diskHash !== contentHash) {
      reply("conflict", {
        message: "文件已在磁盘上更新",
        contentHash: diskHash,
      });
      return;
    }

    try {
      const mode = (await fs.promises.stat(target)).mode;
      // Same-directory temp + rename: a crash mid-write can't leave a torn file.
      const tmp = path.join(
        path.dirname(target),
        `.${path.basename(target)}.wave-save-${process.pid}-${Date.now()}`,
      );
      try {
        await fs.promises.writeFile(tmp, content, { encoding: "utf8" });
        await fs.promises.chmod(tmp, mode).catch(() => {});
        await fs.promises.rename(tmp, target);
      } catch (error) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw error;
      }
      reply("saved", {
        contentHash: createHash("sha256")
          .update(Buffer.from(content, "utf8"))
          .digest("hex"),
      });
    } catch (error) {
      reply("error", { message: `保存失败：${errorMessage(error)}` });
    }
  }

  /** Remote read via ssh; results mirror the local shape (base64 for images). */
  private async readRemoteFileForPanel(
    host: string,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    const result = await readRemoteFile(host, filePath);
    if (result.type === "image") {
      return { path: filePath, host, imageBase64: result.imageBase64 };
    }
    if (result.type === "binary") {
      return { path: filePath, host, error: "二进制文件无法在面板中显示" };
    }
    return {
      path: filePath,
      host,
      content: Buffer.from(result.contentBase64 ?? "", "base64").toString(
        "utf8",
      ),
      truncated: result.truncated,
      totalLines: result.totalLines,
      // Writes never cross the SSH bridge: remote panels are read-only.
      editable: false,
    };
  }

  private async handleSlashCommandsRequest(
    filterText: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    try {
      const agent = this.agentForPane(pid);
      // 宿主本地命令不在这里维护：服务端（packages/code 的 hostSlashCommands）
      // 有一张按入口过滤的表，`desktop` 就是本入口的标识（spec
      // ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
      const allCommands = agent ? await agent.getSlashCommands("desktop") : [];

      let filteredCommands = allCommands;
      if (filterText && filterText.trim().length > 0) {
        const filter = filterText.toLowerCase();
        filteredCommands = allCommands.filter(
          (command) =>
            command.id.toLowerCase().includes(filter) ||
            command.name.toLowerCase().includes(filter),
        );
      }
      const commands = filteredCommands.map((command) => ({
        id: command.id,
        name: command.name,
        description: command.description,
        // Keep the skill source tag (技能命令 → popup 来源标签), if any.
        ...(command.skillSource ? { skillSource: command.skillSource } : {}),
        // 宿主本地命令的选中即执行也由服务端下发（同一个字段，webview 不再
        // 自带命令名名单）。
        ...(command.runOnSelect ? { runOnSelect: true } : {}),
        // 参数提示：命令插进输入框后画在命令后面的灰字（作者在 frontmatter 里
        // 写的 `argument-hint`，宿主本地命令由服务端那张表给）。
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      }));
      this.postMessage({
        command: "slashCommandsResponse",
        paneId: pid,
        commands,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取指令失败:", error);
      this.postMessage({
        command: "slashCommandsError",
        paneId: pid,
        error: `获取指令失败: ${error}`,
      });
    }
  }

  /**
   * /plan command (spec plan-mode.md):
   * - Outside plan mode: switch to plan mode; with a description (and not the
   *   removed `/plan open`), immediately start the plan query.
   * - Inside plan mode: fetch the current plan file via the stdio getPlanFile
   *   RPC and push its contents to the shared Plan pane.
   */
  private async handlePlanCommand(
    args?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) return;

    const description = args?.trim() ?? "";
    const wantsOpen = description.split(/\s+/)[0] === "open";
    try {
      if (agent.permissionMode !== "plan") {
        await agent.setPermissionMode("plan");
        if (description && !wantsOpen) {
          await agent.sendMessage(description);
          return;
        }
        // Bare /plan outside plan mode: mode switched; the Plan pane opens on
        // its own once ExitPlanMode delivers content via showConfirmation.
        this.showToast({ message: "已启用规划模式", type: "success" });
        return;
      }

      // Already in plan mode — display the current plan file contents.
      const planFile = await agent.getPlanFile();
      if (planFile?.content) {
        this.postMessage({
          command: "planContent",
          paneId: pid,
          content: planFile.content,
        });
      }
    } catch (error) {
      console.error("[DesktopHost] /plan 处理失败:", error);
      this.showToast({
        message: `执行 /plan 失败: ${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
    }
  }

  // ------------------------------------------------------------------
  // Throttled streaming updates (ported from vsce ChatSession)
  // ------------------------------------------------------------------

  private throttledStreamingContentUpdate(
    paneId: string,
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ): void {
    const t = this.paneThrottle(paneId);
    if (stage === "end") {
      if (t.streamingContentTimer) {
        clearTimeout(t.streamingContentTimer);
        t.streamingContentTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (t.pendingStreamingContent) {
        this.postMessage({
          command: "updateStreamingContent",
          paneId,
          ...t.pendingStreamingContent,
          stage: "streaming",
        });
        t.pendingStreamingContent = undefined;
      }
      this.postMessage({
        command: "updateStreamingContent",
        paneId,
        messageId,
        chunk,
        stage,
      });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (t.pendingStreamingContent) {
      t.pendingStreamingContent.chunk += chunk;
    } else {
      t.pendingStreamingContent = { messageId, chunk };
    }
    if (!t.streamingContentTimer) {
      // leading edge: fire the current delta immediately, then reset pending so
      // the trailing edge only carries chunks arriving within this window
      // (otherwise the leading chunk would be appended twice by the reducer).
      this.postMessage({
        command: "updateStreamingContent",
        paneId,
        ...t.pendingStreamingContent,
        stage,
      });
      t.pendingStreamingContent = undefined;
      t.streamingContentTimer = setTimeout(() => {
        if (t.pendingStreamingContent) {
          this.postMessage({
            command: "updateStreamingContent",
            paneId,
            ...t.pendingStreamingContent,
            stage: "streaming",
          });
          t.pendingStreamingContent = undefined;
        }
        t.streamingContentTimer = undefined;
      }, 16);
    }
  }

  private throttledStreamingReasoningUpdate(
    paneId: string,
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ): void {
    const t = this.paneThrottle(paneId);
    if (stage === "end") {
      if (t.streamingReasoningTimer) {
        clearTimeout(t.streamingReasoningTimer);
        t.streamingReasoningTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (t.pendingStreamingReasoning) {
        this.postMessage({
          command: "updateStreamingReasoning",
          paneId,
          ...t.pendingStreamingReasoning,
          stage: "streaming",
        });
        t.pendingStreamingReasoning = undefined;
      }
      this.postMessage({
        command: "updateStreamingReasoning",
        paneId,
        messageId,
        chunk,
        stage,
      });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (t.pendingStreamingReasoning) {
      t.pendingStreamingReasoning.chunk += chunk;
    } else {
      t.pendingStreamingReasoning = { messageId, chunk };
    }
    if (!t.streamingReasoningTimer) {
      // leading edge: fire the current delta immediately, then reset pending so
      // the trailing edge only carries chunks arriving within this window
      // (otherwise the leading chunk would be appended twice by the reducer).
      this.postMessage({
        command: "updateStreamingReasoning",
        paneId,
        ...t.pendingStreamingReasoning,
        stage,
      });
      t.pendingStreamingReasoning = undefined;
      t.streamingReasoningTimer = setTimeout(() => {
        if (t.pendingStreamingReasoning) {
          this.postMessage({
            command: "updateStreamingReasoning",
            paneId,
            ...t.pendingStreamingReasoning,
            stage: "streaming",
          });
          t.pendingStreamingReasoning = undefined;
        }
        t.streamingReasoningTimer = undefined;
      }, 16);
    }
  }
}

/** Trimmed to 30 chars (mirrors the webview header rule). */
function sessionTitleFrom(firstUserText: string | undefined): string {
  if (!firstUserText) return "";
  return firstUserText.length > 30
    ? firstUserText.substring(0, 30) + "..."
    : firstUserText;
}

/**
 * The title a single user-message event can provide — the fallback used when the
 * thread summary has not been pulled yet (see `ensureSessionRegistered`). Meta
 * rows (injected reminders, hook context) and text-less ones (task
 * notifications) cannot label a conversation, so they yield nothing.
 */
function firstUserTextOf(message: Message | undefined): string | undefined {
  if (!message || message.role !== "user" || message.isMeta) return undefined;
  const text = (message.blocks ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.content || "")
    .join(" ")
    .trim();
  return text || undefined;
}

/**
 * webview `setNotificationSettings.levels` 的守卫：在场的类别值都必须是合法
 * 等级，否则整项忽略（undefined）—— 不回退成默认值，那会把用户没碰的两档抹掉。
 * 未在场的类别不进 patch（合并写，保持现值）；未知键丢弃。
 */
function parseNotificationLevelsPatch(
  raw: unknown,
): Partial<Record<NotificationChannel, NotificationLevel>> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const patch: Partial<Record<NotificationChannel, NotificationLevel>> = {};
  for (const channel of NOTIFICATION_CHANNELS) {
    const level = record[channel];
    if (level === undefined) continue;
    if (!isNotificationLevelFor(channel, level)) return undefined;
    patch[channel] = level;
  }
  return patch;
}
