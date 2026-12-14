/**
 * Host → webview message contract.
 *
 * Single authoritative definition of the postMessage channel used by every host
 * (VS Code extension, JetBrains plugin, Electron desktop) against the shared
 * webview. Both host-side tests and webview-side tests consume this type, so a
 * contract change (renamed field, dropped field, changed shape) makes both
 * layers red at the same time instead of one layer passing on mock-defined
 * expectations.
 *
 * `paneId` is optional: the desktop host tags every pane-scoped push with the
 * target pane's id; plugin hosts never send it (untagged messages are consumed by
 * the single webview instance / self-consumed per ChatApp).
 *
 * ## 归属契约（reply-to messages，P3 键控契约）
 *
 * host→webview 消息按归属语义分三类：
 *
 * 1. **快照/广播**（desktopSessionTree、contextUsage、updateStreamingContent、
 *    mcpServersResponse…）：全量状态推送，晚到 = 更新的事实，消费侧无需过期
 *    判断；pane 级推送由 base 的 `paneId` 路由。
 * 2. **请求-响应（reply-to）**：webview 先请求、host 后回复。**必须携带归属
 *    键**（见下方 `ReplyAttribution` 注册表），消费侧按两条标准模式处理：
 *    - 过期即弃：一次性查询比对 `requestId`（MessageInput fileSuggestions）
 *      或比对请求时登记的归属值（btw 面板比对 `question`）；
 *    - 渲染期键控过滤：state 存归属值、渲染期派生比对当前作用域（#2073
 *      desktopGitBranches 按 workdir），晚到的旧回复永不匹配当前作用域——
 *      不在 effect 里清空 state，避免中间帧闪现。
 * 3. **命令事件**（showToast、focusInput、prefillPrompt、triggerShortcut…）：
 *    host 主动命令，无请求-响应配对，不需要归属键。
 *
 * 新增请求-响应消息时：接口把归属键声明为**必填**并把 `command → 键名` 登记
 * 进 `ReplyAttribution`——漏带归属键会在 fixtures 的编译期断言处直接报类型
 * 错误，而不是运行时才暴露「晚到回复覆盖新状态」。
 */

// SDK types come from the light entry (same types the UI consumers import;
// avoids deep dist paths).
import type {
  Message,
  Task,
  PermissionMode,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  SessionMetadata,
  SessionData,
  ToolBlockUpdateCallbackParams,
  NoticeLevel,
  UserPreferenceKey,
  UserPreferenceSource,
  RemoteControlSnapshot,
  ModBandRenderResult,
  ModPanelUpdatePayload,
  ModPanelTree,
  ModPromptFillMode,
  ModPromptFillRequest,
  ModPromptReadRequest,
  ModPromptSuggestRequest,
  ModCopyRequest,
  ModNoticePayload,
  ModStatusPayload,
  ModToastPayload,
  ModSessionUsage,
  ContextBreakdown,
  ContextUsage,
  TranscriptOutlineEntry,
  ViewMode,
} from "wave-agent-sdk/types";

export type {
  Message,
  Task,
  PermissionMode,
  NoticeLevel,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  ToolBlockUpdateCallbackParams,
  SessionMetadata,
  SessionData,
  ModBandRenderResult,
  ModPanelUpdatePayload,
  ModPromptFillMode,
  ModPromptFillRequest,
  ModPromptReadRequest,
  ModPromptSuggestRequest,
  ModCopyRequest,
  ModNoticePayload,
  ModStatusPayload,
  ModToastPayload,
};

// ---- Webview-owned shapes (copied structurally — the fixtures package must
// not depend on the webview package or a dependency cycle forms). ----

export type EffectiveTheme = "light" | "dark";

/** Desktop theme preference (三态，设置页「全局设置」可选，仅 desktop 有 UI）。 */
export type ThemeSource = "system" | "light" | "dark";

/** Desktop update channel（设置页「全局设置」「接收 Beta 版更新」开关，仅
 *  desktop 有 UI）。stable = codechat 正式下载 feed，beta = desktop-beta feed。 */
export type UpdateChannel = "stable" | "beta";

/** 系统通知的类别（设置页「桌面端设置」「系统通知」分组，仅 desktop 有 UI）：
 *  permission = 权限审批请求（Bash / Edit 等工具），question = AskUserQuestion
 *  提问，idle = 回合完成。镜像自 packages/desktop/src/main/notificationService.ts。 */
export type NotificationChannel = "permission" | "question" | "idle";

/** 某类通知的提醒等级：banner = 弹系统通知，mark = 仅标记不弹窗，off = 不提醒。
 *  `mark` 只属于确认类：回合完成（idle）不计角标、也不触发闪烁 / 弹跳，只有
 *  「弹窗提醒」「关闭」两档（spec desktop-notifications.md 故事 3 场景 1）。 */
export type NotificationLevel = "banner" | "mark" | "off";

/** 提示音两档：system = 系统提示音，none = 静音（故事 3 场景 5）。与 CC 桌面端
 *  同名偏好的取值一致。 */
export type NotificationSound = "system" | "none";

/** 三类通知各自的等级（`desktopNotificationSettings` 下发全量）。 */
export type NotificationLevels = Record<NotificationChannel, NotificationLevel>;

/** Desktop conversation-level side panels. VSCE/JetBrains never render these. */
export type DesktopPanelKind =
  | "preview"
  | "diff"
  | "terminal"
  | "file"
  | "plan"
  | "tasks"
  // Plugin MODS (spec ecosystem/plugin-mods.md): one tab per pane a mod opened.
  | "mod";

/** State of the desktop file panel, pushed via `desktopFileContent`. */
export interface FileViewState {
  path: string;
  host: string;
  loading?: boolean;
  error?: string;
  /**
   * The read failed because the path is gone from disk (deleted or moved),
   * which is a state rather than an error: the panel keeps the tab, marks it
   * unavailable and offers to close it (spec desktop-file-panel.md 场景 13).
   * Only set together with `error`.
   */
  missing?: boolean;
  content?: string;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
  totalLines?: number;
  imageBase64?: string;
  /**
   * sha256 of the file's full bytes, present only when the panel holds the whole
   * text (no truncation, not an image/binary) — the optimistic-concurrency token
   * a save sends back. Absent ⇒ the file can't be edited in the panel.
   */
  contentHash?: string;
  /**
   * Host-decided: this file may be edited in the panel. Local session, path
   * inside the session workdir, complete text content. The webview never
   * derives this itself (a remote session or an out-of-workdir file is
   * read-only no matter what the webview can see).
   */
  editable?: boolean;
  /** Draft while the panel's edit mode is open. `undefined` ⇒ read-only view. */
  draft?: string;
  /** A `desktopSaveFile` request is in flight. */
  saving?: boolean;
  /**
   * The disk copy changed while a draft was open (agent write/edit succeeded, or
   * the user saved from an external editor). The draft is untouched; saving will
   * be refused by the host and needs an explicit overwrite.
   */
  diskChanged?: boolean;
  /** Last save failure, shown inside the panel (draft is kept). */
  saveError?: string;
}

export interface QueuedMessage {
  id?: string;
  type?: "message" | "bang";
  content: string;
  images?: Array<{ path: string; mimeType: string }>;
  longTextMap?: Record<string, string>;
  text?: string;
}

export interface SelectionInfo {
  filePath: string;
  fileName: string;
  startLine: number;
  endLine: number;
  lineCount: number;
  selectedText: string;
  isEmpty: boolean;
}

export interface ConfirmationRequest {
  confirmationId: string;
  toolName: string;
  confirmationType: string;
  toolInput?: Record<string, unknown>;
  planContent?: string;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  /** Edit/Write only: directory of an out-of-Safe-Zone target, when the host
   *  wants the dialog to offer adding it to the session Safe Zone. */
  outsideSafeZoneDirectory?: string;
  /** Write only: 被覆盖文件的原文。确认卡出现在执行之前、拿不到工具结果里的
   *  structuredPatch，宿主又不碰文件系统，所以由 SDK 读一次盘带下来；
   *  新建文件 / 读不到 / 文件过大时没有这个字段。 */
  oldContent?: string;
}

export interface AttachedImage {
  id: string;
  data: string;
  mimeType: string;
  filename?: string;
  size?: number;
}

/**
 * 设置页配置载荷：**只有用户偏好键**（落 `~/.wave/settings.json`）。
 *
 * 模型选择（`model` / `fastModel`）不属于这里——它经底栏模型选择器走
 * `getConfiguredModels` / `setModel`。服务端地址同样不属于这里：设置页不提供该
 * 入口（唯一入口是 `env.WAVE_SERVER_URL`，见 spec core/agent-config.md）；宿主的
 * `authStatusResponse.serverUrl` 仍单独下发（由 CLI 的 `getAuthStatus` 解析）。
 */
export interface ConfigurationData {
  language?: string;
  /** Per-model input context window in K tokens (e.g. 200 = 200K), 16–1000 */
  contextLength?: number;
  /** Whether auto-memory extraction is enabled */
  autoMemoryEnabled?: boolean;
  /** Auto-memory extraction turn frequency, 1–100 */
  autoMemoryFrequency?: number;
  /**
   * 行内补全使用的模型（settings.json 顶层 `completionModel`）。未设置时回退快速
   * 模型（spec ui/code-completion.md 故事 4）；候选清单与对话模型同源。
   */
  completionModel?: string;
  /** 是否启用行内补全（settings.json 顶层 `completionEnabled`，缺省为开）。 */
  completionEnabled?: boolean;
  /**
   * 是否启用下一步编辑建议（settings.json 顶层 `nextEditEnabled`，缺省为**关**）。
   * 与补全同一个宿主能力位门禁（spec ui/next-edit-suggestion.md 故事 6）。
   */
  nextEditEnabled?: boolean;
  /**
   * 是否启用企业知识库（顶层 `enableKnowledgeBase`，缺省为**关**）。开启后 AI 可用
   * 三个检索工具回答本企业上传的文档（spec core/agent-config.md「企业知识库开关」）。
   */
  enableKnowledgeBase?: boolean;
  /**
   * 每个用户偏好键的来源层（`remote` = 企业下发的组织配置 / `user` = 用户级
   * `~/.wave/settings.json` / `env` = 机器环境变量 / `default` = 谁都没提供）。
   * 设置为 `remote` 的键，设置页显示生效值 + 置灰 + 「由组织配置管理」。
   */
  preferenceSources?: Partial<Record<UserPreferenceKey, UserPreferenceSource>>;
  [key: string]: unknown;
}

export interface DesktopPaneInfo {
  paneId: string;
  sessionId?: string;
  host: string;
  /**
   * 主机的显示名（`Ubuntu (WSL)`、SSH 主机名、`本地`），由宿主下发 —— 渲染端不得
   * 解析 `host` 里的任何内部编码（WSL 主机的 id 形如 `wsl:<发行版名>`）。
   * 缺省 = 旧宿主，渲染端回落 `host`。见 `desktop/desktop-wsl.md` 场景 17。
   */
  hostLabel?: string;
  width: number;
  row: number;
  /**
   * 让位收起（spec desktop/desktop-split-pane.md「窗口变窄时分屏让位」）：窗口
   * 或聊天区放不下时宿主把它收起来，渲染端不渲染它；会话、比例与所在行都保留，
   * 变宽后自动放回。缺省 = 可见。与用户关闭分屏（从布局里移除、不会回来）区分。
   */
  parked?: boolean;
  /**
   * 这条会话有没有产生过任何消息（宿主口径：正在流式、收到过消息事件、或已在会话
   * 索引里）。渲染端只靠「列表是否为空」分不开「新会话」和「已被 `/rewind` 打回
   * 第一条 / `/clear` 的老会话」，所以由宿主下发：false/缺省 = 还没开始。
   * 见 `desktop/desktop-sessions.md`「基于分支的 worktree 隔离会话」验收场景 1/9。
   */
  hasContent?: boolean;
  /**
   * 这条会话的**稳定起点**目录（`sessionCwd`：会话在 CLI initialize 时捕获的
   * cwd，worktree 会话就是那个 worktree）。会话身份 / 归属 / 会话文件定位用它：
   * bash 里 `cd` 只漂移 `updateWorkdir` 那条（见 `.wave/rules/workdir.md`）。
   * 缺省 = 旧宿主，渲染端回落 `state.workdir`。
   */
  sessionCwd?: string;
  /**
   * 这条会话的**工作根**（`workspaceRoot`）：起点同 `sessionCwd`，agent 用
   * EnterWorktree / ExitWorktree 换工作树时随之切换，而 bash 里 `cd` 不改变它。
   * 文件面板目录树的根及其过滤范围、差异面板的数据源、`@` 文件搜索的锚点用它。
   * 缺省 = 旧宿主，渲染端回落 `sessionCwd`（再回落到 `state.workdir`）。
   */
  workspaceRoot?: string;
  /**
   * 会话起点本身是一个 linked git worktree 时它 fork 出来的主仓（勾 worktree
   * 新建 / 恢复的会话，会话目录就是那个工作树）；否则缺省。环境卡的「文件夹」
   * 行拿它当起点目录，否则会把工作树自己当成起点（spec
   * `desktop/desktop-session-rail.md` 场景 39）。缺省 = 旧宿主，渲染端回落
   * `sessionCwd`。
   */
  repoRoot?: string;
}

/** A session in the desktop sidebar tree, derived from the session index (FR-024). */
export interface DesktopSessionEntry {
  sessionId: string;
  title: string;
  lastActiveAt: number;
  /** 会话创建时间（毫秒）。侧边栏「创建日期」筛选按它分档；宿主恒下发（老索引
   *  条目在宿主侧回填为 lastActiveAt），缺失时筛选回落 lastActiveAt。 */
  createdAt?: number;
  /** True when this session lives in a worktree (delete also cleans up branch+dir). */
  hasWorktree: boolean;
  /** True while this session is generating — drives the per-session running dot (FR-031). */
  running?: boolean;
  /** True when the front turn is over but the session still has background work
   *  running (backgrounded shell / subagent / workflow) — drives the blue dot
   *  (spec desktop-sessions.md 场景 26). Same kind of state fact as `running`:
   *  rendered for every session, including the one open in a pane. */
  runningBackgroundWork?: boolean;
  /** True while a confirmation request (tool/plan/question) awaits the user — drives the waiting dot. */
  waitingConfirmation?: boolean;
  /** True when the session finished with new output the user has not viewed yet —
   *  drives the green dot (Figma 13656:5470「已完成打开后绿点消失」). The desktop
   *  host sets it when a turn ends while no pane shows this session, and clears it
   *  once the session is opened/focused in a pane.  */
  newCompleted?: boolean;
}

export interface DesktopSessionGroup {
  host: string;
  /** 主机显示名（见 `DesktopPaneInfo.hostLabel`）。缺省回落 `host`。 */
  hostLabel?: string;
  workdir: string;
  sessions: DesktopSessionEntry[];
}

/**
 * One selectable host in the picker, in display order. The host owns the order
 * (本地 → WSL 发行版 → SSH 主机) and the labels; the renderer groups by `kind`
 * and must not derive anything from `id` (WSL ids are `wsl:<发行版名>`).
 * See `desktop/desktop-wsl.md` scenario 1/2.
 */
export interface DesktopHostOption {
  id: string;
  /**
   * 菜单**条目**的文案。WSL 条目只有发行版名（`Ubuntu`），因为分组标题已经
   * 说明它是 WSL；主机选择按钮 / 侧栏分组 / 登录项后缀这些脱离分组的地方用
   * 宿主随分屏下发的 `hostLabel`（`Ubuntu (WSL)`），不读这个字段。
   */
  label: string;
  kind: "local" | "ssh" | "wsl";
  /** 不可选（目前只有 WSL 1 发行版）——菜单置灰，`hint` 作为原因文案。 */
  disabled?: boolean;
  hint?: string;
}

/**
 * 一条本机保存的 SSH 连接（spec desktop/desktop-remote.md 场景 5）。
 *
 * `id` 是主机身份（分屏 host、会话索引、最近目录都用它），所以改名或改指向
 * 不会让它绑定的会话掉线；`host` 才是交给 ssh 的目标，可以是
 * `user@hostname`，也可以是 `~/.ssh/config` 里的别名。跨进程只下发列表，
 * 应用从不读写用户自己的 `~/.ssh/config`。
 */
export interface DesktopSshConnection {
  id: string;
  name: string;
  host: string;
  port?: number;
  identityFile?: string;
}

/** One desktop pane's git branch state, pushed via `desktopGitBranches`. */
export interface GitBranchesResult {
  current?: string;
  branches?: string[];
  /**
   * `git-unavailable` = the host answered "the git executable could not be
   * started", not "this directory is not a repo". The webview keeps the
   * branch/worktree row in place but disabled and shows the reason next to it
   * (spec desktop/desktop-sessions.md 场景 4) — a plain non-repo directory is
   * still reported as `result: null` and hides the row entirely.
   */
  reason?: "git-unavailable";
  /**
   * The platform of the machine that answered (the answering wave process's
   * `process.platform`), sent only alongside `reason`.
   *
   * The webview must not sniff its own OS for the install steps: a desktop pane
   * can drive a remote host (SSH / WSL) or a VS Code / JetBrains remote
   * workspace, where git runs on the other machine. Absent on an older host —
   * the webview then falls back to sniffing `navigator`.
   */
  platform?: string;
  error?: unknown;
}

/** Streaming delta types shared by content/reasoning updates. */
export type StreamingStage = "start" | "streaming" | "end";

// ---- The contract union. Every case mirrors a `case` in ChatApp.tsx's
// handleMessage switch (plus host-only commands consumed outside the switch:
// desktopPanes/desktopSessionTree/desktopWorkdirState in DesktopApp.tsx,
// mcpServersResponse in SettingsMcpView.tsx, historyResponse in HistorySearchPopup,
// desktopThemeChange in ChatApp). ----

export interface HostToWebviewMessageBase {
  paneId?: string;
}

export interface UpdateMessagesMessage extends HostToWebviewMessageBase {
  command: "updateMessages";
  /**
   * 整份列表（= 压缩后的上下文）。这份替换过来的就是首屏那一页及其后追加的
   * 内容；更早的历史不在这里，由 `loadEarlierMessages` / `earlierMessages`
   * 一页页往前面接（spec ui/message-rendering-system.md「首屏一页，上翻按需取
   * 更早」）。
   */
  messages: Message[];
  /** 这一页之前还有更早的消息（上翻的开关）。缺席按 false 处理。 */
  hasEarlier?: boolean;
  /**
   * 转录超过上限（SDK 的 `TRANSCRIPT_BYTES_MAX`），首屏这段之前的部分读不出来。
   * 与 `earlierMessages.truncated` 同一个事实：界面据此在历史顶端明说「更早的
   * 消息无法显示」，而不是让 `hasEarlier: false` 安静地冒充「这是会话开头」。
   */
  truncated?: boolean;
}

/**
 * 上翻取更早的一页（回复 `loadEarlierMessages`）。
 *
 * 与 `updateMessages` 的区别是**追加在前面**而不是替换：页面把它 prepend 到已加载
 * 列表之前，并保持视口停在用户刚才看的那一行（spec ui/message-rendering-system.md
 * 「首屏一页，上翻按需取更早」场景 3）。
 */
export interface EarlierMessagesMessage extends HostToWebviewMessageBase {
  command: "earlierMessages";
  /** 归属键：请求生成的 id 原样带回（用户在顶部停留会连续翻页，晚到的旧页丢弃）。 */
  requestId: string;
  messages: Message[];
  /** 这一页之前还有更早的消息；false = 已到这条会话的第一条。 */
  hasMore: boolean;
  /**
   * 锚点已经不在转录里（rewind / clear / 换会话）：页面换一个更早的已加载 id
   * 重试，**不要**当成「到底」——判错这段历史就再也翻不出来。
   */
  anchorLost?: boolean;
  /**
   * 转录超过上限，读到截断点就到底了：这一次 `hasMore: false` 不是「会话开头」，
   * 而是「更早那份读不出来」。界面据此在顶部说明一次（参考物的
   * `transcriptTruncated` 同一语义）。
   */
  truncated?: boolean;
}

/**
 * 会话消息大纲的索引（回复 `getTranscriptOutline`，spec ui/transcript-outline.md
 * 场景 16）：整份转录里每条带文本用户消息的 `id` 与文本首段。
 *
 * 它是「哪几轮可以跳」的唯一来源——页面据此画刻度，**不**要求这些消息的正文
 * 已经加载（首屏只有最近一页，索引覆盖整条会话）。
 */
export interface TranscriptOutlineMessage extends HostToWebviewMessageBase {
  command: "transcriptOutline";
  /** 归属键：每次问索引发一笔（打开会话、补页后、rewind 后），晚到的旧索引即弃。 */
  requestId: string;
  items: TranscriptOutlineEntry[];
}

/**
 * 大纲点了一条**还没加载**的刻度（回复 `loadMessagePage`，spec 场景 17）。
 *
 * 到达后页面**整表替换**当前消息窗口再落位——这是与 `earlierMessages`（往前
 * prepend）最本质的区别：跳转换的是整个窗口，不是往上面接一页。
 */
export interface MessagePageMessage extends HostToWebviewMessageBase {
  command: "messagePage";
  requestId: string;
  /**
   * 起点锚点（含），原样带回：页面据此确认这是它要的那一次跳转。**缺席** = 这一次
   * 要的是尾页（「回到最新一页」，场景 18），不是从某条刻度往后取。
   */
  from?: string;
  messages: Message[];
  /** 这一页之前还有更早的消息（窗口内继续上翻用）。 */
  hasMore: boolean;
  /**
   * 这一页之后还有更新的消息：为真说明窗口停在历史里，底部入口要按「回到最新
   * 一页」处理（场景 18），不能当成「已经在最新位置」。
   */
  hasLater: boolean;
  /**
   * 锚点已经不在转录里（被 rewind / clear 删掉）：页面换下一条仍存在的刻度重试，
   * **不要**当成「这条会话到底了」，也不许静默清空列表（场景 17）。
   */
  anchorLost?: boolean;
  /** 同 `EarlierMessagesMessage.truncated`：这一页之前的历史读不出来。 */
  truncated?: boolean;
}

export interface UpdateTasksMessage extends HostToWebviewMessageBase {
  command: "updateTasks";
  tasks: Task[];
  isTaskListCollapsed?: boolean;
}

/**
 * 会话列表的状态标记：哪些对话**在等用户确认**、哪些**正在生成**（spec
 * remote/remote-web.md「待确认只在它自己的对话里弹，对话状态在会话列表标出来」）。
 *
 * 两个 id 集合、而不是每会话一条元数据上的字段，因为它们来自两次不同的读且
 * 覆盖面不同：`listPendingPermissions` 报告**全部**会话的待确认（正因如此才能
 * 标记页面没在看的那条），`listDaemonSessions` 报告每条会话的忙闲。两者都是
 * **状态**（每条重新对齐路径都重读），不是可监听的过渡——宿主推的
 * `loadingChange` 只描述当前这条会话。
 *
 * 只有远控 Web 页（shim）发这条消息：它是唯一没有侧栏的宿主，会话列表就是它
 * 唯一能标记状态的地方；其余四端各有自己的会话行呈现（桌面端侧栏、插件端的会话
 * 面板），不需要第二份实现。
 */
export interface UpdateSessionStatusMessage
  extends HostToWebviewMessageBase,
    SessionListStatus {
  command: "updateSessionStatus";
}

/** 会话列表的状态标记（远控 Web 页专用）。每个集合都**含当前会话**，列表侧对
 *  每一条都渲染——待确认 / 运行中 / 有后台任务在跑都是「这条此刻是什么状态」的
 *  事实，不是未读提醒（2026-12-16 拍板；只有桌面端的绿点是未读语义，远控页不做）。
 *  同一组值既有广播（`updateSessionStatus`）也随快照下发（`setInitialState` 的
 *  `sessionStatus`）：快照重建列表时搭车、不重建时靠广播。 */
export interface SessionListStatus {
  /** 有待确认请求的会话 id。 */
  waiting: string[];
  /** 正在生成的会话 id。 */
  running: string[];
  /** 前台空闲、但还有后台任务在跑的会话 id（同一个注册表读出来的第三条事实：
   *  「看起来静止、其实还在干活」不能显示成静止）。缺席 = 这个宿主/这版构建不说。 */
  background?: string[];
  /** 建在 linked worktree 里的会话 id。**只**用来决定删除确认卡说不说工作树那段
   *  警告、按钮写「删除会话」还是「删除会话与工作树」——改动计数不在这里（那是按需
   *  现读的，见 `sessionWorktreeChanges`）。缺席 = 宿主不说 = 页面按「不是 worktree」
   *  处理，与旧宿主的行为一致。 */
  worktrees?: string[];
}

/**
 * Web Push 通知开关在页面上的四个事实（spec remote/remote-pwa.md「锁屏也能知道——
 * 会话等着我、或者跑完了」）。
 *
 * 页面不做本地推断：能力位来自浏览器（有没有 Service Worker / `PushManager`），
 * 订阅位来自页面自己记的订阅 id，两者都随每次动作重发一遍，于是菜单渲染的永远是
 * **当前**事实而不是乐观猜测。`needsHomeScreen` 单独一档是因为 iOS 那种情况说
 * 「不支持」既正确又没用：能力缺失的原因是页面还没被添加到主屏幕（iOS 16.4 起
 * `PushManager` 只对主屏 web app 存在）。
 */
export interface PushState {
  /** 这个浏览器能不能用 Web Push。 */
  supported: boolean;
  /** 已经在中继登记了订阅——也就是「开关是开的」。 */
  subscribed: boolean;
  /** iOS 普通标签页：`supported: false` 的原因是「还没添加到主屏幕」。 */
  needsHomeScreen: boolean;
  /** 上一次动作的结果，空串表示没有异常要报（`denied` / `failed` 是两种失败）。 */
  reason: string;
}

/**
 * 通知开关的状态（spec 同上）：只在三个时点发——页面挂载时问一次、用户开一次、
 * 用户关一次——每次都把四个事实整组重发，所以两端不可能各记一半。
 *
 * 只有远控 Web 页会收到：它是唯一跑在浏览器里、有 Service Worker 与通知权限的
 * 宿主。其余四端没有对应物，也不渲染那个菜单项。
 */
export interface UpdatePushStateMessage
  extends HostToWebviewMessageBase,
    PushState {
  command: "pushState";
}

export interface UpdateBackgroundTasksMessage extends HostToWebviewMessageBase {
  command: "updateBackgroundTasks";
  tasks: BackgroundTaskSummary[];
}

export interface UpdateWorkflowRunsMessage extends HostToWebviewMessageBase {
  command: "updateWorkflowRuns";
  runs: SerializableWorkflowRun[];
}

// ===== 桌面端开发服务器（docs/specs/desktop/desktop-dev-servers.md）=====
//
// 服务状态由宿主托管、按会话工作根归属，webview 只做呈现与转发。三份数据都
// 走同一条快照/追加通道：devServersChange 整表替换、devServerLogAppend 追加
// 尾部（晚到 = 新事实，故不进 ReplyAttribution）。

export type DevServerStatus =
  | "starting"
  | "running"
  | "failed"
  | "exited"
  | "stopped";

/** 一条 launch.json 配置对应的服务实例。 */
export interface DevServerEntry {
  /** 宿主生成的稳定 id（工作根 + 名字），跨重启不变。 */
  id: string;
  name: string;
  /** 会话工作根（不是进程 cwd）——webview 据此只显示本会话的服务。 */
  workdir: string;
  status: DevServerStatus;
  /** 实际监听端口（避让后可能与配置不同）。 */
  port?: number;
  /** launch.json 里声明的端口，用于「已改用 5174」这类提示。 */
  configuredPort?: number;
  /** 本次启动时刻（毫秒）。 */
  startedAt?: number;
  /** 失败原因（人类可读一句话）。 */
  error?: string;
}

/** 静态发现给出的候选，尚未写进 launch.json。 */
export interface DevServerCandidate {
  name: string;
  /** 框架标识（next / vite / nuxt / … / unknown）。 */
  framework: string;
  port: number;
  runtimeExecutable: string;
  runtimeArgs: string[];
  /** 有值 = 该候选不可用，值是不可用原因码。 */
  blockedReason?: DevServerBlockedReason;
}

export type DevServerBlockedReason =
  | "runner-not-allowed"
  | "shell-metachar"
  | "port-out-of-range"
  | "name-duplicate"
  | "cwd-outside-workdir";

export interface DevServerLogLine {
  line: string;
  stream: "stdout" | "stderr";
  timestamp: number;
}

export interface DevServersChangeMessage extends HostToWebviewMessageBase {
  command: "devServersChange";
  /** 全部工作根的服务（webview 按 `entry.workdir` 过滤）。 */
  servers: DevServerEntry[];
  /** 每个工作根下被跳过的坏配置条目数（卡片底部「N 条配置不可用」）。 */
  unavailableByWorkdir?: Record<string, number>;
}

export interface DevServerLogAppendMessage extends HostToWebviewMessageBase {
  command: "devServerLogAppend";
  serverId: string;
  lines: DevServerLogLine[];
}

export interface DesktopDevServerLogsResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServerLogsResult";
  requestId: string;
  serverId: string;
  lines: DevServerLogLine[];
}

export interface DesktopDevServerStartResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServerStartResult";
  requestId: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface DesktopDevServerStopResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServerStopResult";
  requestId: string;
  id: string;
  ok: boolean;
  error?: string;
}

export interface DesktopDevServerStopAllResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServerStopAllResult";
  requestId: string;
  ok: boolean;
  error?: string;
}

export interface DesktopDevServersDiscoverResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServersDiscoverResult";
  requestId: string;
  candidates: DevServerCandidate[];
  /** launch.json 里被跳过的坏条目数（灰字提示用）。 */
  unavailableCount: number;
}

export interface DesktopDevServerAddResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopDevServerAddResult";
  requestId: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface UpdateSelectionMessage extends HostToWebviewMessageBase {
  command: "updateSelection";
  selection: SelectionInfo;
}

export interface UpdatePermissionModeMessage extends HostToWebviewMessageBase {
  command: "updatePermissionMode";
  mode: PermissionMode;
}

export interface UpdateWorkdirMessage extends HostToWebviewMessageBase {
  command: "updateWorkdir";
  /**
   * 这条会话的工作目录，webview 用它把 read/write/edit 标题里的绝对路径相对化
   * （`utils/messageUtils.ts` 的 `toRelativePath`），也用它解析正文里点到的
   * 相对路径。桌面端发「会动」的那个（`onWorkdirChange`，bash 里 `cd` 会漂）；
   * 远控 Web 页发注册表的 `sessionCwd`（「不动」的那个，与 `@file` 拼接同一份
   * 事实）—— 这一端只拿它相对化**绝对**路径做显示，`cd` 漂移不会指错文件。
   * 缺省（老宿主 / 刚删光会话）：页面回落为原样显示绝对路径。
   */
  workdir?: string;
}

export interface DesktopGitBranchesMessage extends HostToWebviewMessageBase {
  command: "desktopGitBranches";
  /** The workdir this branch list was queried for — replies are keyed by it
   *  so the webview never shows a previous directory's result after a switch
   *  (render-time keying, #2073). Required: the desktop host echoes the
   *  requested workdir on every reply. */
  workdir: string;
  result?: GitBranchesResult;
}

/** Ack for desktopCreateWorktree — clears the webview's "worktree 创建中"
 * state on both success and failure. */
export interface DesktopWorktreeCreatedMessage
  extends HostToWebviewMessageBase {
  command: "desktopWorktreeCreated";
}

export interface DesktopForwardPortResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopForwardPortResult";
  requestId: string;
  error?: unknown;
  url?: string;
}

export interface DesktopFileContentMessage extends HostToWebviewMessageBase {
  command: "desktopFileContent";
  fileView: FileViewState;
}

/**
 * A plugin mod's panel changed **metadata** (spec `ecosystem/plugin-mods.md`
 * 「架构约束」). No tree: the tree is pulled by the surface — `stale` means this
 * pane's tree is out of date and the surface should ask for it with
 * `modPanelRender`. `closed` retires the tab.
 *
 * A push, not a reply: the mod runs in the CLI process and can mark itself
 * stale whenever its own hooks say so, so there is no request to attribute
 * this to.
 */
export interface DesktopModPanelUpdateMessage extends HostToWebviewMessageBase {
  command: "desktopModPanelUpdate";
  payload: ModPanelUpdatePayload;
}

/** Reply to `modPanelRender` — the tree the surface asked this pane for. */
export interface DesktopModPanelRenderMessage extends HostToWebviewMessageBase {
  command: "desktopModPanelRender";
  /** The webview tab this tree belongs to (`mod:<modId>:<paneId>`) — the
   *  attribution key. A reply can only ever land on its own tab, so a slow one
   *  for a pane that was closed in the meantime is dropped rather than painted
   *  somewhere else. Ordering *within* a tab is decided by `revision`. */
  tabId: string;
  /** Incremented on every successful render; a reply older than the displayed
   *  revision is dropped. */
  revision: number;
  /** `null` when the mod rendered nothing (empty pane). */
  tree: ModPanelTree | null;
  /** Render failure; `tree` is then the last successful frame (possibly null). */
  error?: string;
}

/**
 * Reply to `modBandRender` — the trees for the band above the composer (spec
 * `ecosystem/plugin-mods.md`「状态带、状态行与提示」). One entry per mod that
 * registers `ui.render`; `tree: null` means that mod's band takes no space.
 *
 * A snapshot of the whole band list rather than per-tab replies: order follows
 * the mod load order, and `revision` (per mod) lets the webview drop a frame
 * that is older than what it already shows.
 */
export interface DesktopModBandMessage extends HostToWebviewMessageBase {
  command: "desktopModBand";
  bands: ModBandRenderResult[];
}

/**
 * Reply to `modPromptHintRender` — the one line a mod wants on the composer row
 * (spec `ecosystem/plugin-mods.md`「`PromptHint`：输入框那行提示」).
 *
 * Plain text, not a tree: the site is a single truncated line, so the host reads
 * the text out of whatever the mod rendered and ships that. `text: ""` means no
 * mod had anything to say — the surface then renders nothing at all.
 *
 * `requestId` is the attribution key: flipping the draft between empty and
 * non-empty can put two requests in flight, and the surface keeps the newest.
 */
export interface DesktopModPromptHintMessage extends HostToWebviewMessageBase {
  command: "desktopModPromptHint";
  requestId: string;
  text: string;
}

/**
 * A mod set or cleared its line under the composer (`$.ui.status`). A push, not
 * a reply: nothing asked for it, so there is nothing to attribute it to.
 */
export interface DesktopModStatusMessage extends HostToWebviewMessageBase {
  command: "desktopModStatus";
  payload: ModStatusPayload;
}

/** A mod asked for a transient notice (`$.ui.toast`). A push. */
export interface DesktopModToastMessage extends HostToWebviewMessageBase {
  command: "desktopModToast";
  payload: ModToastPayload;
}

/**
 * A mod wants a draft in this pane's composer (`$.prompt.fill`; spec
 * `ecosystem/plugin-mods.md`「把草稿填进输入框」).
 *
 * The only mod message that expects an answer: the webview fills the input and
 * replies with `modPromptFillResult` (`{ requestId, filled }`). It must answer
 * either way — silence reads as `{ isFilled: false }` after the limit, and a
 * dialog holding the keys is exactly the case where a mod has to be told "no".
 */
export interface DesktopModPromptFillMessage extends HostToWebviewMessageBase {
  command: "desktopModPromptFill";
  payload: ModPromptFillRequest;
}

/**
 * A mod wants to read this pane's composer (`$.prompt.read`; spec
 * `ecosystem/plugin-mods.md`「输入框里现在有什么」).
 *
 * The mirror image of `desktopModPromptFill`: the webview answers with
 * `modPromptReadResult` (`{ requestId, text, cursor }`), and must answer either
 * way — silence reads as an empty draft after the limit.
 */
export interface DesktopModPromptReadMessage extends HostToWebviewMessageBase {
  command: "desktopModPromptRead";
  payload: ModPromptReadRequest;
}

/**
 * A mod wants text on the clipboard (`$.ui.copy`; spec「剪贴板」). The
 * webview writes it and answers `modCopyResult`; a refusal is a normal answer.
 */
export interface DesktopModCopyMessage extends HostToWebviewMessageBase {
  command: "desktopModCopy";
  payload: ModCopyRequest;
}

/**
 * A mod wants ghost text above this pane's composer (`$.prompt.suggest`; spec
 * `ecosystem/plugin-mods.md`「输入框里的建议与焦点」).
 *
 * Answers with `modPromptSuggestResult` (`{ requestId, isShown }`), and must
 * answer either way — silence reads as `{ isShown: false }` after the limit. The
 * suggestion never touches the draft: only Tab puts it in.
 */
export interface DesktopModPromptSuggestMessage
  extends HostToWebviewMessageBase {
  command: "desktopModPromptSuggest";
  payload: ModPromptSuggestRequest;
}

/**
 * The answer to one `modPromptEdit` the composer reported (spec
 * `ecosystem/plugin-mods.md`「输入框里的建议与焦点」).
 *
 * The host answers every report, rewritten or not — leaving it unanswered would
 * let the composer drift from what the mods believe is in it. `requestId` is the
 * one the webview generated, so a late answer to an older edit can be dropped.
 */
export interface DesktopModPromptEditResultMessage
  extends HostToWebviewMessageBase {
  command: "modPromptEditResult";
  requestId: string;
  text: string;
  cursor: number;
}

/**
 * One line under a tool call (`$.ui.notice`; spec「工具行下面的一行」). A push:
 * `text: null` removes the line, and nothing is replayed on re-attach.
 */
export interface DesktopModNoticeMessage extends HostToWebviewMessageBase {
  command: "desktopModNotice";
  payload: ModNoticePayload;
}

/** One row of a directory listing for the file panel's tree. */
export interface FileTreeEntry {
  /** Base name only — the panel joins it onto the directory it listed. */
  name: string;
  /** "dir" rows expand in place, "file" rows open in the panel. */
  type: "dir" | "file";
}

/**
 * Reply to `desktopListDirectory` — one level of the file panel's tree
 * (spec desktop-file-panel.md「文件面板工作区目录树」scenario 3). The host sends
 * the level it was asked for, nothing more: expansion is lazy, so the payload
 * is always a single directory's direct children.
 *
 * Ordering, the junk deny-list (`.git`/`.DS_Store`/…), the dir-before-file sort
 * and the per-level cap are all decided host-side; the webview renders
 * `entries` as given and shows 「还有 total - entries.length 项未显示」 when
 * `total` exceeds it.
 */
export interface DesktopDirEntriesMessage extends HostToWebviewMessageBase {
  command: "desktopDirEntries";
  /** The directory this level belongs to — the attribution key. The tree keys
   *  results by path (not by request id): a reply always describes exactly one
   *  directory, so a late one may fill that directory's cache but can never
   *  land on another row. */
  path: string;
  entries?: FileTreeEntry[];
  /** Entry count after junk filtering, before the per-level cap. */
  total?: number;
  /** Readable failure (missing / unreadable / outside the session root). */
  error?: string;
}

/** Reply to `desktopSaveFile` — the file panel's save result (desktop only).
 *  `conflict` means the disk copy no longer matches the hash the panel read, so
 *  nothing was written: the user must choose overwrite or reload. */
export interface DesktopFileSaveResultMessage extends HostToWebviewMessageBase {
  command: "desktopFileSaveResult";
  requestId: string;
  status: "saved" | "conflict" | "denied" | "error";
  /** Human-readable reason for denied/error/conflict, shown in the panel. */
  message?: string;
  /** New hash of the file on disk (on success), or the current disk hash when
   *  the save was refused as a conflict. */
  contentHash?: string;
}

/** Reply to desktopPreviewFile — the loopback URL re-hosting the .html file
 *  for the preview pane, or `error` when the file can't be previewed (the
 *  webview then falls back to the file panel, spec desktop-preview.md
 *  「本地 HTML 文件预览」 scenario 4). */
export interface DesktopPreviewFileResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopPreviewFileResult";
  requestId: string;
  url?: string;
  error?: string;
}

/** Reply to `desktopPreviewSource` — the file's text for the preview pane's
 *  source view (spec desktop-preview.md「HTML 预览的源码视图」). Read through the
 *  same host-side path the file panel uses, so a remote session's file reads over
 *  that session's host instead of the local disk. `truncated` is the host's
 *  verdict (2 MB / 2000 lines), never the pane's own guess. */
export interface DesktopPreviewSourceResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopPreviewSourceResult";
  requestId: string;
  path: string;
  content?: string;
  truncated?: boolean;
  error?: string;
}

export interface UpdateQueueMessage extends HostToWebviewMessageBase {
  command: "updateQueue";
  queue: QueuedMessage[];
}

export interface UpdateQueuedMessageMissingMessage
  extends HostToWebviewMessageBase {
  command: "updateQueuedMessageMissing";
}

export interface UpdateCommandRunningMessage extends HostToWebviewMessageBase {
  command: "updateCommandRunning";
  running: boolean;
}

export interface RewindCheckpointsMessage extends HostToWebviewMessageBase {
  command: "rewindCheckpoints";
  checkpoints?: Array<{
    messageId: string;
    time: string;
    isMeta: boolean;
    content: string;
    [key: string]: unknown;
  }>;
}

/** Reply to a `rewindToMessage` request: whether the truncation happened.
 *
 * Truncation is destructive but it carries **no message list** — the webview
 * holds the anchor (`messageId` it asked for) and the list it is displaying, so
 * it cuts its own copy with the same rule the host uses (keep everything before
 * the **last** occurrence of `messageId`). Re-sending the list would cost a
 * full snapshot per rewind. `ok: false` means nothing was truncated and the
 * list must be left untouched.
 *
 * `inputContent` is the **rewound message's own draft**, handed back so the
 * user can edit it and send again (`commands/rewind-command.md` 场景 9). The
 * desktop host and the IDE hosts do not need it here — they keep the draft
 * themselves (`inputDrafts` / `inputContent`) and replay it in the next
 * snapshot. The remote page has no host-draft channel (the shim answers
 * `updateInputContent` locally: 「草稿只留在本机浏览器里」), so for that host
 * this field is the only carrier; absent means "the host does not send one"
 * and the webview leaves the input alone. */
export interface RewindResultMessage extends HostToWebviewMessageBase {
  command: "rewindResult";
  requestId: string;
  messageId: string;
  ok: boolean;
  inputContent?: string;
  error?: string;
}

/**
 * Fork 的回执（spec `ui/message-actions.md` 故事 3）。两个入口共用这一条：
 * 操作条上的 Fork 带切点，输入框里的 `/branch` 不带（spec
 * commands/branch-command.md「在界面里也能整段另开一条」）。
 *
 * 只回答「这次 Fork 成没成」：新会话的首屏、会话 id、草稿都走既有的「换了一条
 * 会话」那套消息（`updateCurrentSession` / `setInitialState`），这里不重复
 * 携带，免得两处快照互相打架。`messageId` 原样带回，方便失败时定位到哪一条
 * （`/branch` 没有切点，这个键就缺席）。`title` 只在成功时带：它是页面上那句「已
 * 复制为「X」」里唯一的变量，页面自己拿不到新会话的标题。
 */
export interface ForkResultMessage extends HostToWebviewMessageBase {
  command: "forkResult";
  requestId: string;
  messageId?: string;
  ok: boolean;
  title?: string;
  error?: string;
}

export interface BtwStreamMessage extends HostToWebviewMessageBase {
  command: "btwStream";
  question: string;
  /** Echo of the `askBtw` request that produced this chunk (see spec
   *  commands/btw-command.md「Webview 端继续提问」). */
  requestId?: string;
  type?: string;
  content?: string;
}

export interface BtwResponseMessage extends HostToWebviewMessageBase {
  command: "btwResponse";
  question: string;
  requestId?: string;
  answer?: string;
}

export interface BtwErrorMessage extends HostToWebviewMessageBase {
  command: "btwError";
  question: string;
  requestId?: string;
  error?: unknown;
}

export interface StartStreamingMessage extends HostToWebviewMessageBase {
  command: "startStreaming";
}

export interface EndStreamingMessage extends HostToWebviewMessageBase {
  command: "endStreaming";
}

export interface EnsureUIResetMessage extends HostToWebviewMessageBase {
  command: "ensureUIReset";
}

/**
 * 首次启动 / 会话恢复的进度文案（spec `ui/stdio-transport.md`「首次启动的进度
 * 文案」）：加载动画下方那一行「正在下载 Node.js 运行时…」。
 *
 * 宿主决定文案（阶段 id → 文案的映射在宿主与 CLI 共用的常量表里），webview 只
 * 负责显示，不做文案拼装——它不知道这台机器是本地、SSH 还是 WSL。
 *
 * `text: null` = 这条阶段流结束了，文案立刻消失：加载态可能还在（工具依赖下载
 * 失败就是这种情况——只降级、不阻断启动），所以清空必须能独立于加载态下发。
 *
 * 广播语义（非请求-响应）：后到覆盖先到，消费侧不需要过期判断——晚到的阶段本来
 * 就是更新的事实，阶段之间也没有并列关系（同一时刻只有一行）。归属靠 base 的
 * `paneId`：桌面端只推给此刻正在等这个连接的恢复分屏。
 */
export interface LoadingStageMessage extends HostToWebviewMessageBase {
  command: "loadingStage";
  text: string | null;
}

export interface UpdateSessionsMessage extends HostToWebviewMessageBase {
  command: "updateSessions";
  sessions: SessionMetadata[];
}

export interface UpdateCurrentSessionMessage extends HostToWebviewMessageBase {
  command: "updateCurrentSession";
  session?: SessionMetadata;
}

/** Reply to a `renameSession` request (spec session-management.md「会话自定义标题
 *  （重命名）」/ desktop-sessions.md 同故事): the host relays the rename to the
 *  session's owning host and reports the outcome. The webview applied the title
 *  optimistically, so `ok: false` means "roll back and surface `error`". */
export interface SessionRenamedMessage extends HostToWebviewMessageBase {
  command: "sessionRenamed";
  requestId: string;
  sessionId: string;
  title: string;
  ok: boolean;
  error?: string;
}

/**
 * 回复「保存 / 删除 SSH 连接」请求（spec desktop/desktop-remote.md 场景 5/29–31）。
 *
 * 校验在宿主侧也做一遍（表单能拼出的东西宿主才存），失败原因直接回给弹窗就
 * 地显示，所以弹窗保持打开；成功时新列表随后由 `desktopWorkdirState` 推下来。
 */
export interface DesktopSshConnectionResultMessage
  extends HostToWebviewMessageBase {
  command: "desktopSshConnectionResult";
  requestId: string;
  /** 保存成功时回带条目 id（新建时宿主生成），删除成功时回带被删的 id。 */
  id?: string;
  ok: boolean;
  error?: string;
}

export interface ShowConfirmationMessage extends HostToWebviewMessageBase {
  command: "showConfirmation";
  confirmationId: string;
  toolName: string;
  confirmationType: string;
  toolInput?: Record<string, unknown>;
  planContent?: string;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  /** Edit/Write only: directory of an out-of-Safe-Zone target, when the host
   *  wants the dialog to offer adding it to the session Safe Zone. */
  outsideSafeZoneDirectory?: string;
  /** Write only: 被覆盖文件的原文。确认卡出现在执行之前、拿不到工具结果里的
   *  structuredPatch，宿主又不碰文件系统，所以由 SDK 读一次盘带下来；
   *  新建文件 / 读不到 / 文件过大时没有这个字段。 */
  oldContent?: string;
}

/** 撤销一张还开着的审批卡 —— 那条待审批请求已经被**别处**答完了（手机上那一页、
 *  另一个宿主窗口），或者它随会话一起没了。宿主侧判据是 CLI 推来的
 *  `permissionResolved`（同一条请求只有一份，审批卡却每个客户端各挂一份），
 *  见 spec `ui/confirm-ui.md`「同一条审批只有一份，谁答都算数」。
 *
 *  只针对一条请求：webview 按 `confirmationId` 从待确认队列里摘掉那一张，别的
 *  卡原地不动。收到一条自己队列里没有的 id 是正常情况（本端自己点的批准/拒绝
 *  已经摘过这张卡，那条通知随即到达），幂等。 */
export interface HideConfirmationMessage extends HostToWebviewMessageBase {
  command: "hideConfirmation";
  confirmationId: string;
}

/** Desktop /plan display: the host pushes the current plan file contents to
 *  the shared Plan pane (opened on first delivery, like ExitPlanMode plans). */
export interface PlanContentMessage extends HostToWebviewMessageBase {
  command: "planContent";
  content: string;
}

/** The agent wrote the plan file (spec plan-mode.md「计划文件更新后刷新计划面板」):
 *  the host pushes the fresh contents so an already-open Plan pane updates live.
 *  Unlike `planContent` this never opens the pane — a closed panel stays closed. */
export interface PlanFileUpdatedMessage extends HostToWebviewMessageBase {
  command: "planFileUpdated";
  content: string;
}

export interface ConfigurationResponseMessage extends HostToWebviewMessageBase {
  command: "configurationResponse";
  configurationData: ConfigurationData;
}

/** Reply to getProjectSettings / setBuiltinPluginEnabled（项目设置视图 SDD 开关）. */
export interface ProjectSettingsMessage extends HostToWebviewMessageBase {
  command: "projectSettings";
  enabledPlugins: Record<string, boolean>;
  /** 归属键：本回复对应的项目工作目录（host 端以请求所用 workdir 恒回带）。
   *  消费侧据此丢弃切目录/切会话后才落地的慢回复（过期即弃），并以此作为
   *  缓存键（SessionUiStore projectSettings 快照按 workdir 维度存放）。 */
  workdir: string;
}

/** Settings page hooks read-only view: scope-scoped settings.json hooks. */
export interface HooksConfigResponseMessage extends HostToWebviewMessageBase {
  command: "hooksConfigResponse";
  /** 归属键：回复所属的配置作用域（host 端以 `scope ?? "user"` 恒回带），
   *  消费侧据此丢弃切 Tab 前发出的慢回复。 */
  scope: "user" | "project";
  hooks?: Record<string, unknown>;
}

/** Settings page MCP read-only view: scope-scoped mcp.json servers config. */
export interface McpConfigResponseMessage extends HostToWebviewMessageBase {
  command: "mcpConfigResponse";
  /** 归属键：同 hooksConfigResponse.scope。 */
  scope: "user" | "project";
  mcpServers: Record<string, unknown>;
}

export interface SetInitialStateMessage extends HostToWebviewMessageBase {
  command: "setInitialState";
  messages: Message[];
  /** 首屏那一页之前还有更早的消息（spec ui/message-rendering-system.md「首屏一页，
   *  上翻按需取更早」）。缺席按 false 处理：老宿主没有这个字段，页面就不提供上翻，
   *  行为与加分页之前一致。 */
  hasEarlier?: boolean;
  /** 同 `UpdateMessagesMessage.truncated`：转录超过上限，更早那段读不出来。 */
  truncated?: boolean;
  /** 只允许 rewind 路径置真：宿主已按同一条规则本地切完自己的缓存，因此这一份
   *  快照只更新其余字段，让 webview 保留它刚切好的列表，省掉整份列表的重传。
   *  切会话 / 新建会话 / 恢复完成**不得**使用 —— 那些场景 webview 的列表本来
   *  就不对，必须靠 `messages` 覆盖。 */
  keepMessages?: boolean;
  tasks: Task[];
  backgroundTasks: BackgroundTaskSummary[];
  workflowRuns: SerializableWorkflowRun[];
  isStreaming: boolean;
  isCommandRunning: boolean;
  isCompacting?: boolean;
  isTaskListCollapsed?: boolean;
  isRestoring?: boolean;
  sessions: SessionMetadata[];
  session?: SessionMetadata;
  currentSession?: SessionMetadata;
  /** 仅插件端（VSCE/JetBrains）随快照携带；desktop 走窗口级
   *  configurationResponse（分屏下 root 实例不消费带 paneId 的快照，而渲染设置页
   *  的正是 root）。 */
  configurationData?: ConfigurationData;
  /** 会话作用域快照：desktop 把「本 pane 的会话状态」打上 paneId 下发。窗口级
   *  数据（主题偏好 / 更新通道 / 系统通知设置）**不得**放进这里，一律走未打标签的
   *  窗口级广播 desktopThemeChange / desktopThemeSource / desktopUpdateChannel /
   *  desktopNotificationSettings。 */
  pendingConfirmations: ConfirmationRequest[];
  pendingConfirmation?: ConfirmationRequest;
  selection?: SelectionInfo;
  inputContent?: string;
  permissionMode?: PermissionMode;
  attachedImages?: AttachedImage[];
  queuedMessages: QueuedMessage[];
  /** 会话列表的两类标记（远控 Web 页专用，见 `SessionListStatus`）：与
   *  `updateSessionStatus` 的同一对值，只是搭快照的便车一次上屏。其余宿主不携带
   *  —— 缺席时 webview 保留自己手里的那一份（不清空）。 */
  sessionStatus?: SessionListStatus;
  /** 默认视图档位（settings.json 顶层 `viewMode`；远控 Web 页专用）。那一页没有
   *  设置页、也没有 `configurationData`，它的「更多」菜单是唯一的设置入口，值只能
   *  搭这份快照下来（shim 的 `pullSnapshot` 单独向宿主要 `getViewMode`）。其余四端
   *  走 `configurationData.viewMode`，不携带这个字段。注意它**不属于** `session`：
   *  这是机器级偏好，换会话不该被当成「会话变了」。 */
  viewMode?: ViewMode;
  isAuthenticated: boolean;
  /** 凭据形态（同 `authStatusResponse.credential`）；缺失 = 旧宿主，回落 isAuthenticated。 */
  credential?: AccountCredential;
  workdir?: string;
}

export interface DesktopThemeChangeMessage extends HostToWebviewMessageBase {
  command: "desktopThemeChange";
  effective: EffectiveTheme;
}

/** Desktop theme preference change broadcast (source 设置变更后同步各实例)。 */
export interface DesktopThemeSourceMessage extends HostToWebviewMessageBase {
  command: "desktopThemeSource";
  source: ThemeSource;
}

/** Desktop update channel change broadcast (设置页开关变更后同步各实例)。 */
export interface DesktopUpdateChannelMessage extends HostToWebviewMessageBase {
  command: "desktopUpdateChannel";
  channel: UpdateChannel;
}

/** Desktop notification settings broadcast（设置页「桌面端设置」「系统通知」分组：
 *  三类等级 + 提示音 + 「通知时提醒我」）。**全量快照**：webviewReady 后随其它
 *  窗口级状态推一次，每次 setNotificationSettings 后再推；未打 paneId。插件端宿主
 *  不发——webview 据缺席不渲染该分组（spec desktop-notifications.md 故事 3 场景 9）。 */
export interface DesktopNotificationSettingsMessage
  extends HostToWebviewMessageBase {
  command: "desktopNotificationSettings";
  levels: NotificationLevels;
  sound: NotificationSound;
  /** 「通知时提醒我」：关着就不闪任务栏 / 弹 Dock（故事 3 场景 6）。 */
  drawAttention: boolean;
}

/** Desktop keep-awake settings broadcast（设置页「桌面端设置」「保持电脑唤醒」三行：
 *  总开关 + 工作时保持 + 电池上也保持）。**全量快照**：webviewReady 后随其它窗口级
 *  状态推一次，每次 setKeepAwakeSettings 后再推；未打 paneId（渲染设置页的是 root
 *  实例）。插件端宿主不发——webview 据缺席不渲染这三行（spec desktop-keep-awake.md
 *  边界「设置落点是桌面端本地偏好」）。 */
export interface DesktopKeepAwakeSettingsMessage
  extends HostToWebviewMessageBase {
  command: "desktopKeepAwakeSettings";
  /** 总开关（默认关）：关着时另外两项不生效，设置页把它们置灰。 */
  enabled: boolean;
  /** 工作时保持（默认开）。 */
  whileWorking: boolean;
  /** 电池供电时也保持（默认开）。 */
  onBattery: boolean;
}

/** 长时间保活结束后的提示（spec desktop-keep-awake.md 故事 4）。host 只在保活
 *  ≥10 分钟且最长无输入 ≥10 分钟、期间没睡过、且没有别的来源仍在占用时才发。 */
export interface KeepAwakeEndedMessage extends HostToWebviewMessageBase {
  command: "keepAwakeEnded";
  /** 这次保持了多少分钟（四舍五入，至少 1）。 */
  minutes: number;
  /** 提示挂回哪个会话；缺席 = 那时已对应不上，当前视图显示即可。 */
  sessionId?: string;
}

/** Action a toast's button triggers when clicked (host-side semantics). Only
 *  一种语义：「聚焦后台会话」（后台会话确认 toast 的「查看」按钮）。更新下载/重启
 *  早已由账户卡片 S0–S3 按钮状态机接管，未登录 GitHub 下载页的 toast 也随
 *  updateChecker 一并删除（2026-09-09/2026-09-10 拍板），故动作变体只剩这一种。
 *  设置写盘失败**不带动作**：失败原因是权限/磁盘/远端连接，打开 settings.json
 *  帮不上忙，真正的补救是界面已经回滚到生效值（2026-11-04 拍板）。 */
export type ToastAction = {
  type: "focusSession";
  host: string;
  sessionId: string;
};

/** Toast 语义类型（与 packages/webview/src/types/index.ts 同步）：**只有设置页
 *  结果型提示标注**（spec desktop-settings「设置页反馈语义」，
 *  2026-09-10 设计师拍板）——成功/失败/信息配 soft 底 + 同色 icon/text（不只靠色）。
 *  **缺省（其余应用级提示）= 中性**：默认底色、不渲染语义图标（缺省不得回退为
 *  某个彩色语义）。 */
export type ToastKind = "success" | "info" | "error";

/** Toast 显示位置（与 packages/webview/src/types/index.ts 同步）——由宿主**显式**
 *  声明这条提示显示在哪个位置；不以「是否带 action」隐式推断（将来可能有带按钮
 *  的应用级 toast）：
 *  - `"top"`（缺省）：应用级全局提示 → 桌面端顶部居中 toast 条（锚定内容列、
 *    语义图标、落下动效）；
 *  - `"bottomRight"`：后台会话确认提示（「会话「…」需要确认」，带「查看」按钮）→
 *    **保持改动前的右下角 VS Code 风格通知形态，不并入顶部新形态**。 */
export type ToastPosition = "top" | "bottomRight";

/** A non-modal in-app toast (desktop host only). position "top"（缺省）渲染为顶部
 *  居中 toast 条；"bottomRight" 渲染为右下角通知栈；两栈可同屏共存。 */
export interface UpdateToast {
  id: string;
  message: string;
  position?: ToastPosition;
  type?: ToastKind;
  actionLabel?: string;
  action?: ToastAction;
  /** The toast's action is being performed — render a loading state instead of
   *  the action button (e.g. opening a download page while the browser launches). */
  loading?: boolean;
}

export interface ShowToastMessage extends HostToWebviewMessageBase {
  command: "showToast";
  toast: UpdateToast;
}

/**
 * 插件变更已落盘、尚未应用（spec ecosystem/plugin.md「插件变更提示」，
 * 2026-09-23 起）：桌面端改由 webview 弹一个**强引导**确认框——顶部轻提示会被
 * 用户忽略，插件装完不运行 `/reload-plugins` 就不生效。无载荷；用户点「立即
 * 重新加载」后 webview 回发既有的 `reloadPlugins` 命令，宿主走与斜杠命令同一条
 * 就地重载路径。
 *
 * 一次性事件，不是状态：不落任何持久标识，收到即弹（重复收到不叠加）。
 */
export interface PluginChangePendingMessage extends HostToWebviewMessageBase {
  command: "pluginChangePending";
}

export interface DesktopTogglePanelMessage extends HostToWebviewMessageBase {
  command: "desktopTogglePanel";
  kind: DesktopPanelKind;
}

export interface ShowDialogMessage extends HostToWebviewMessageBase {
  command: "showDialog";
  dialogType: string;
}

export interface ConfigurationUpdatedMessage extends HostToWebviewMessageBase {
  command: "configurationUpdated";
}

export interface StatusResponseMessage extends HostToWebviewMessageBase {
  command: "statusResponse";
  configurationData?: ConfigurationData;
}

/**
 * Reply to the webview's `getContextBreakdown` request (the `/context` panel).
 *
 * The host forwards the breakdown its own agent built; `breakdown` and `error`
 * are mutually exclusive. A failure is reported as a message rather than an
 * empty panel because a panel showing 0% would read as "your context is
 * empty" instead of "the query failed" (spec commands/context-command.md
 * 场景 6: 旧版本 CLI 没有这条 RPC 时必须显示失败并可重试).
 */
export interface ContextBreakdownResponseMessage
  extends HostToWebviewMessageBase {
  command: "contextBreakdownResponse";
  requestId: string;
  breakdown?: ContextBreakdown;
  error?: string;
}

/**
 * Reply to the webview's `remoteControl` request (the `/remote-control`
 * dialog): the host asked its own `wave --stdio` child what the outbound relay
 * link looks like, and forwards the child's snapshot verbatim.
 *
 * Exactly one of the two fields is set: a snapshot when the child answered, a
 * message when the RPC itself failed. The two are different situations and the
 * dialog says so differently — a failing relay is a snapshot with
 * `state: "error"` (built by the service and worth reading), while an RPC
 * failure means this process has no relay link at all, almost always because
 * `enableRemoteControl` is off (the child's own error text says which key to
 * set, so it is forwarded verbatim rather than paraphrased here).
 */
export interface RemoteControlResponseMessage extends HostToWebviewMessageBase {
  command: "remoteControlResponse";
  requestId: string;
  snapshot?: RemoteControlSnapshot;
  error?: string;
}

export interface ConfigurationErrorMessage extends HostToWebviewMessageBase {
  command: "configurationError";
  error: unknown;
}

export interface FocusInputMessage extends HostToWebviewMessageBase {
  command: "focusInput";
}

/**
 * 宿主判键之后转发的一条操作。name 目前有：`history-search`、
 * `open-permission-mode`。
 */
export interface TriggerShortcutMessage extends HostToWebviewMessageBase {
  command: "triggerShortcut";
  name: string;
}

export interface ScrollToBottomMessage extends HostToWebviewMessageBase {
  command: "scrollToBottom";
}

export interface AppendMessageMessage extends HostToWebviewMessageBase {
  command: "appendMessage";
  message: Message;
}

/**
 * 丢弃一条已经渲染出来的消息：产生它的流式尝试正文中途断连，宿主改为非流式
 * 重发（规格：流式响应正文中途断连时降级为非流式重发）。属于命令事件——host
 * 主动推送、无请求-响应配对，因此不需要归属键。
 */
export interface DiscardMessageMessage extends HostToWebviewMessageBase {
  command: "discardMessage";
  messageId: string;
}

export interface CompactionStateChangeMessage extends HostToWebviewMessageBase {
  command: "compactionStateChange";
  isCompacting: boolean;
}

export interface CompactionContentUpdateMessage
  extends HostToWebviewMessageBase {
  command: "compactionContentUpdate";
  /** Delta of newly produced compaction text — the webview appends it to the
   * tail it renders (spec: ui/stdio-transport.md「流式通知纯增量负载」场景 7). */
  content: string;
}

export interface UpdateStreamingContentMessage
  extends HostToWebviewMessageBase {
  command: "updateStreamingContent";
  messageId: string;
  chunk: string;
  stage?: StreamingStage;
}

export interface UpdateStreamingReasoningMessage
  extends HostToWebviewMessageBase {
  command: "updateStreamingReasoning";
  messageId: string;
  chunk: string;
  stage?: "end" | "streaming";
}

export interface UpdateToolBlockMessage extends HostToWebviewMessageBase {
  command: "updateToolBlock";
  params: ToolBlockUpdateCallbackParams;
}

export interface UpdateNoticeBlockMessage extends HostToWebviewMessageBase {
  command: "updateNoticeBlock";
  level: NoticeLevel;
  content: string;
}

export interface AuthStatusResponseMessage extends HostToWebviewMessageBase {
  command: "authStatusResponse";
  isAuthenticated: boolean;
  /**
   * 凭据形态（spec desktop-account.md「认证方式」）。发送入口禁用判据、欢迎页
   * 登录 CTA 都读它——**「有没有 SSO token」不等于「有没有凭据」**：key 写在
   * `settings.json` 的 `env` 里同样能发消息。缺失 = 旧宿主，消费方回落
   * `isAuthenticated`（见 sso-auth.md 场景 5 / 8）。
   */
  credential?: AccountCredential;
  /** Authenticated account (desktop host forwards it for the account card). */
  user?: { id: string; email?: string } | null;
  /**
   * 服务地址（CLI 侧 `getAuthStatus` 解析后回传，宿主只缓存/转发）。webview 的
   * 唯一来源：企业控制台 / 帮助文档按钮（serverUrl + `/docs/`）与桌面端
   * 「接收 Beta 版更新」开关的可用性都由它驱动。未登录或查询失败时宿主可省略
   * （保持上一次的值，不视为"无服务地址"）。
   */
  serverUrl?: string;
}

/** Reply to a getAgentsContent request (settings UI AGENTS.md editor). */
export interface AgentsContentResponseMessage extends HostToWebviewMessageBase {
  command: "agentsContentResponse";
  /** "user" reads ~/.wave/AGENTS.md, "project" reads <workdir>/AGENTS.md,
   *  "local" reads <workdir>/AGENTS.local.md (fallback CLAUDE.local.md). */
  scope: "user" | "project" | "local";
  content: string;
  /** 文件是否存在。false = 还没有这个文件（编辑器允许写，保存即新建）。 */
  exists: boolean;
  /** 本次读取是否成功。false 时 `content` 不代表文件内容——**不得**当成「文件为空」，
   *  编辑器必须显示失败态并禁止保存（否则一次保存就把磁盘上的文件覆盖成空）。 */
  readable: boolean;
  /** 内容 hash（写入时的并发校验基准）；`null` = 当时文件不存在（`exists: false`）。 */
  hash: string | null;
  /** 读失败原因（`readable: false` 时由宿主填写，用于区分失败与空文件）。 */
  error?: string;
}

/** Reply to a setAgentsContent request (settings UI AGENTS.md editor). */
export interface AgentsContentSavedMessage extends HostToWebviewMessageBase {
  command: "agentsContentSaved";
  scope: "user" | "project" | "local";
  ok: boolean;
  error?: string;
  /** 磁盘内容与请求携带的 `expectedHash` 不一致（文件在编辑期间被外部改过）⇒ 拒绝
   *  写入。webview 不得静默丢弃用户草稿：重新读取该档并给出可读提示。 */
  conflict?: boolean;
}

/**
 * Context-window usage push (percentage of the current context window consumed,
 * 0–100). Sent by the host when usage changes (message stream, compaction,
 * session switch).
 *
 * 一份快照同时喂两处：输入框那颗环只读 `percent`，对话信息栏的上下文卡读三样
 * （百分比摘要、用量条、`tokens / window` 那一行）—— **同一个对象**，所以两处
 * 不可能一个显示 42%、另一个显示别的分母算出来的数。
 *
 * `tokens` / `window` 可缺：老宿主只发 `percent`（VS Code 那条 webviewReady
 * 重放也仍然只有百分比，它搭的是 `getMessages` 回包）。缺字段 = 「这一份没说」，
 * 卡照常画百分比、只是不画 tokens 行。
 */
export interface ContextUsageMessage
  extends HostToWebviewMessageBase,
    ContextUsage {
  command: "contextUsage";
}

export interface LoginResponseMessage extends HostToWebviewMessageBase {
  command: "loginResponse";
  success: boolean;
  /** Authenticated account (desktop host forwards it for the account card). */
  user?: { id: string; email?: string } | null;
}

export interface LogoutResponseMessage extends HostToWebviewMessageBase {
  command: "logoutResponse";
  success: boolean;
}

/**
 * 套餐两根额度条的四个数 + 到期日（codechat `GET /api/v1/account` → `billing.plan`）。
 * 窗口口径与计费闸口同源：滚动月跟套餐开通日、自然周为周一，下界再与开通时刻取较晚——
 * 这些都在服务端算好，客户端只渲染。限额三态：`null` = 不限制（不画条）、
 * `0` = 该维度不可用（不画条）、正数 = 限额。
 */
export interface AccountBillingPlanUsage {
  monthUsed: number;
  /** 滚动月限额；null = 不限制（不画条），0 = 该维度不可用. */
  monthLimit: number | null;
  weekUsed: number;
  /** 自然周限额；null = 不限制（不画条），0 = 该维度不可用. */
  weekLimit: number | null;
  /** 套餐到期日（YYYY-MM-DD）. */
  expireDate: string;
  /**
   * 本周窗口的重置时刻（unix 秒，服务端 `x-codechat-quota-weekly-reset`，下周一
   * 00:00 北京时间）。条上 hover 的气泡据此算「多少天多少小时后重置」。
   * 缺失 = 服务端没给（旧后端 / 私有化），气泡不出现，条本身照常渲染。
   */
  weekResetAt?: number;
  /** 本月窗口的重置时刻（unix 秒，`x-codechat-quota-monthly-reset`；滚动月跟开通日）. */
  monthResetAt?: number;
}

/** 计费降级原因（codechat `BillingDegradeReason`）：客户端据此选结论行文案. */
export type AccountBillingDegradeReason =
  | "month"
  | "week"
  | "enterprise"
  | "no_plan"
  | "dimension_unavailable";

/** 计费阻断码（codechat `BillingCode`）：客户端按 code 复用 proxy 402 的同一句文案. */
export type AccountBillingCode =
  | "EXPIRED_NO_API"
  | "USER_QUOTA_ZERO"
  | "TEAM_QUOTA_ZERO";

/**
 * 计费结论（codechat 形态甲：闸口镜像）。判定由后端 `getBillingVerdict` 下发——与 proxy
 * 扣费**同一份代码**；客户端只渲染、**不自行判断「走套餐还是走 API」**。`plan` 子对象：
 * 有生效套餐 = 四数 + 到期日；无生效套餐但有**未作废**的已到期订单 = 仅 `{ expireDate }`；
 * 从未购买、或订单已全部作废 = null（作废不是到期，`status='active'` 与生效分支同谓词）。
 * `blocked` 自 2026-11-27 起也带同一个 `plan`（缺陷单 3525819196034816）：卡片据此在「套餐用量」
 * 维度说套餐事实、在「积分余额」维度说 proxy 402 那一句，不再让一句积分文案同时挂两个维度。
 */
export type AccountBillingInfo =
  | { mode: "plan"; plan: AccountBillingPlanUsage }
  | {
      mode: "api";
      reason: AccountBillingDegradeReason;
      plan: AccountBillingPlanUsage | { expireDate: string } | null;
    }
  | {
      mode: "blocked";
      code: AccountBillingCode;
      /**
       * 套餐事实，与 `mode: "api"` 同口径：四数 = 套餐触顶那一支；`{ expireDate }` = 无生效套餐
       * 但存在未作废的已到期订单；`null` = 从未购买。缺失 = 老服务端（两端不同机发布），
       * 消费方按「没有套餐事实」处理（见 docs/specs/desktop/desktop-account.md 场景 8）。
       */
      plan?: AccountBillingPlanUsage | { expireDate: string } | null;
    };

/**
 * 积分额度的生效层（codechat `apiQuota.scope`）：`department` = 读数属于**所在部门
 * 共享池**，`user` = 个人（含未分配、走团队共用池的 `limit = null`）。只影响文案
 * （两行标签 + `USER_QUOTA_ZERO` 那句），**不是新的 `AccountBillingCode`**。
 */
export type AccountQuotaScope = "user" | "department";

/** API 积分额度 (codechat `GET /api/v1/account` → `apiQuota`). */
export interface AccountApiQuotaInfo {
  /** 额度上限（积分）；null = 不限额. */
  limit: number | null;
  /** 已用积分. */
  used: number;
  /**
   * 读数所属的层（2026-11-26 后端新增）；缺失 = 老服务端 / 旧版 CLI，消费方按
   * `"user"` 渲染。响应头里没有这个字段，映射时必须沿用上次已知值。
   */
  scope?: AccountQuotaScope;
}

/**
 * 桌面端应用更新状态（spec desktop-account.md「账户卡片 ·
 * 更新按钮状态机 S0–S3」）。宿主把 electron-updater 事件映射为快照并随
 * `desktopAccountInfo` 下发；webview 侧据此渲染卡片更新按钮与重启确认框。
 * **只有下载完成才下发**：下载中与下载失败都不带该字段（卡片不出现按钮）。
 */
export interface AccountUpdateInfo {
  /** 新版本已下载完成、可重启（下载中宿主不下发）。 */
  available: boolean;
  /** 新版本号（宿主从 `UpdateInfo.version` 带回，随快照下发）。 */
  version?: string;
  /** 本次更新的变更记录（宿主已按「已装版本」过滤 + 按版本倒序，每项一段）。
   *  缺失 / 空数组 = 没有可展示的记录，重启确认框不渲染记录块
   *  （spec desktop-distribution.md「更新内容（Release Notes）」场景 5–6）。 */
  releaseNotes?: Array<{ version: string; note: string }>;
}

/**
 * 当前生效的凭据形态（spec desktop-account.md「账户卡片 · 认证方式」）。
 *
 * 由 CLI 侧按 SDK `resolveGatewayConfig` 的同一套优先级算出：**企业账号（SSO
 * token）> 自定义网关（`WAVE_API_KEY`，`WAVE_BASE_URL` 可选）> 无凭据**。webview
 * 与宿主**都不得**自己读配置文件或 env 推断——组织托管 / 远端下发 / OS 环境变量
 * 这三层只有会话进程看得全。
 */
export type AccountCredentialKind = "sso" | "gateway" | "none";

export interface AccountCredential {
  /** 当前生效的那一份。`sso` 与 `gateway` 都算「有可用凭据」。 */
  kind: AccountCredentialKind;
  /**
   * 已配置的自定义网关（`host` = `baseURL` 的 host；null = 只配了 key、`baseURL`
   * 缺省 ⇒ 走 SDK 默认端点）。
   *
   * - `kind: "gateway"` 时它就是当前生效的网关；
   * - `kind: "sso"` 且存在时，它是**退出登录后会落到的那份**（卡片据此在「退出
   *   登录」项上写明后果）；
   * - null / 缺失 = 本机没有网关凭据（`kind: "none"` 时必然如此）。
   */
  gateway?: { host: string | null } | null;
}

/**
 * 桌面侧边栏账户卡片快照 (spec desktop-account.md「账户卡片」). Window-global like
 * showToast — the sidebar renders on the root webview instance only, so the
 * host never pane-tags it. Auth/usage follow the focused pane's host.
 */
export interface DesktopAccountInfoMessage extends HostToWebviewMessageBase {
  command: "desktopAccountInfo";
  /** SSO 登录态（= `credential.kind === "sso"`）。保留兼容；卡片/门控读 `credential`。 */
  isAuthenticated: boolean;
  /** 凭据形态；缺失 = 旧宿主，消费方回落 `isAuthenticated`。 */
  credential?: AccountCredential;
  user?: { id: string; email?: string } | null;
  /** 套餐两根额度条 + 到期日 + 计费结论；null = 无（未购买/未登录）。 */
  billing?: AccountBillingInfo | null;
  apiQuota?: AccountApiQuotaInfo | null;
  /** 应用更新状态（S0–S3 按钮状态机输入）；未下发/available=false = 无按钮。 */
  update?: AccountUpdateInfo | null;
}

// ---- Host-only commands (consumed outside the ChatApp switch). ----

/**
 * macOS 窗口全屏状态推送 (spec desktop-shell.md「macOS 隐藏标题栏」场景 7).
 * Window-global: fullscreen hides the system traffic lights, so the webview
 * collapses its traffic-light clearance (window-row gutter / collapsed-header
 * spacer) until leaving fullscreen.
 */
export interface DesktopFullScreenMessage extends HostToWebviewMessageBase {
  command: "desktopFullScreen";
  fullScreen: boolean;
}

export interface DesktopPanesMessage extends HostToWebviewMessageBase {
  command: "desktopPanes";
  panes: DesktopPaneInfo[];
  rowHeights?: [number, number];
  focusedPaneId?: string;
}

export interface DesktopSessionTreeMessage extends HostToWebviewMessageBase {
  command: "desktopSessionTree";
  groups: DesktopSessionGroup[];
}

export interface DesktopWorkdirStateMessage extends HostToWebviewMessageBase {
  command: "desktopWorkdirState";
  workdir?: string;
  host: string;
  hosts: string[];
  /**
   * 主机选择器的完整选项（含显示名与分组顺序，见 `DesktopHostOption`）。
   * 缺省 = 旧宿主：渲染端按 `local` + `hosts` 自行拼出「本地 / SSH 主机」两组。
   */
  hostOptions?: DesktopHostOption[];
  /**
   * 本机保存的 SSH 连接条目（连接库）。`hosts` 是它们的 id 列表，保留给旧
   * 渲染端；弹窗编辑要用到 name/host/port/key 这些字段，所以另发一份完整条目。
   * 缺省 = 旧宿主（连接库还不存在的版本）。
   */
  sshConnections?: DesktopSshConnection[];
  recentWorkdirs: string[];
}

export interface McpServersResponseMessage extends HostToWebviewMessageBase {
  command: "mcpServersResponse";
  servers: unknown[];
  /**
   * 这份列表属于**哪条会话**（spec desktop/desktop-session-rail.md 场景 27–29）。
   *
   * 快照语义、不是「过期即弃」的回复：MCP 集合是会话维度的（项目级 MCP 读
   * `<会话起点目录>/.mcp.json`，同一台主机上不同项目 / 不同工作树各不相同），
   * 消费方把它按会话存进快照、渲染期只读当前会话那一格。宿主没绑会话（或插件端
   * 的老形态）时不带——那批消费方本来也不画对话信息栏这根列。
   */
  sessionId?: string;
}

export interface SubagentConfigurationsResponseMessage
  extends HostToWebviewMessageBase {
  command: "subagentConfigurationsResponse";
  configurations: unknown[];
}

export interface SkillMetadataResponseMessage extends HostToWebviewMessageBase {
  command: "skillMetadataResponse";
  skills: unknown[];
}

export interface HooksResponseMessage extends HostToWebviewMessageBase {
  command: "hooksResponse";
  /** 归属键：回复所属的配置作用域（host 端以请求 scope 恒回带），消费侧
   *  （useSettingsList attributionKey）据此丢弃切 Tab 前发出的慢回复。 */
  scope: "user" | "project" | "plugin";
  hooks: Record<string, unknown[]>;
  /** 该 scope 钩子所在 settings.json 路径（删除确认框展示用），可空 */
  configPath?: string | null;
}

export interface McpConfigPathsResponseMessage
  extends HostToWebviewMessageBase {
  command: "mcpConfigPathsResponse";
  userPath: string | null;
  projectPath: string | null;
}

export interface HistoryResponseMessage extends HostToWebviewMessageBase {
  command: "historyResponse";
  /** 归属键：请求生成的 id（requestHistory/searchHistory 原样带回）。历史
   *  弹窗按 debounce 连续发查询，晚到的旧查询回复会被 requestId 比对丢弃
   *  （过期即弃，fileSuggestionsResponse 同款范例）。 */
  requestId: string;
  history: SessionMetadata[];
}

// ---- MessageInput-owned replies (consumed outside the ChatApp switch). ----

/** Reply to a requestFileSuggestions query (@ 提及文件建议). MessageInput
 *  keeps the latest request's id and drops replies whose requestId does not
 *  match — 过期即弃（一次性查询归属键的标准范例）。 */
export interface FileSuggestionsResponseMessage
  extends HostToWebviewMessageBase {
  command: "fileSuggestionsResponse";
  requestId: string;
  suggestions: unknown[];
}

export interface FileSuggestionsErrorMessage extends HostToWebviewMessageBase {
  command: "fileSuggestionsError";
  requestId: string;
  error: unknown;
}

// ---- IDE 上下文提及（@terminal / @problems，spec ui/ide-context-mentions.md）----
//
// 只在插件端（VS Code / JetBrains）成立：webview 在发送那一刻向宿主取
// 一次内容，把结果拼进用户消息正文，之后历史重放不再访问 IDE。宿主只负责「读
// 数据」（两端 IDE API 本就不同），标题、排序、上限、转义清理都在共享 webview
// 里做——同一套格式逻辑不写两遍（TS + Kotlin）。

/** webview 能 @ 出来的 IDE 上下文类别。 */
export type IdeContextProvider = "terminal" | "problems";

/** 一条诊断。宿主只报 ERROR/WARNING 级，行/列按 1 起算。 */
export interface IdeContextProblem {
  /** 1 起的行号 */
  line: number;
  /** 1 起的列号 */
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  /** 诊断来源（tsc / eslint …），可缺 */
  source?: string;
}

/** 单个类别的读取结果。ok=false 时 `reason` 是给用户看的可读原因
 *  （没有活动终端 / 没有活动编辑器 / 内部 API 不可用），webview 据此在消息
 *  里写一行说明——失败不中断发送，也不弹窗。 */
export interface IdeContextResult {
  provider: IdeContextProvider;
  ok: boolean;
  /** terminal：活动终端最后一条命令及其输出（原始文本，未清理转义） */
  terminalText?: string;
  /** problems：该文件的诊断条目（webview 负责排序、截断、格式化） */
  problems?: IdeContextProblem[];
  /** problems：诊断所属文件（仓库相对路径优先） */
  filePath?: string;
  /** ok=false 时的可读原因 */
  reason?: string;
}

/** Reply to `requestIdeContext`. 归属键 requestId：一次发送一笔请求，超时或
 *  用户连发时晚到的旧回复即弃（fileSuggestionsResponse 同款范例）。 */
export interface IdeContextResponseMessage extends HostToWebviewMessageBase {
  command: "ideContextResponse";
  requestId: string;
  results: IdeContextResult[];
}

export interface SlashCommandsResponseMessage extends HostToWebviewMessageBase {
  command: "slashCommandsResponse";
  commands: Array<{
    id: string;
    name: string;
    description?: string;
    /** Source tag of a skill-backed command (内置/用户/项目/插件). Skill rows
     *  only — plain/custom/plugin commands omit it. */
    skillSource?: "builtin" | "user" | "project" | "plugin";
    /** 选中即执行：宿主自己处理的本地 UI 指令（打开弹窗/设置页/面板），选中后
     *  把 `/名字` 发回宿主，而不是把命令名插进输入框等用户补参数。技能命令、
     *  磁盘自定义命令、插件命令与需要补参数的 `/btw` 都不带它。
     *
     *  这条判据随命令一起下发——三个宿主各自维护自己的本地指令表，webview 不再
     *  另存一份命令名名单（它们必然是两份，加命令时漏同步就让指令落进「插入文本」
     *  分支）。 */
    runOnSelect?: boolean;
    /** 参数提示（`[path]`、`<file>` 这类）：选中命令插进输入框后，前端把它画成
     *  跟在 `/命令 ` 后面的灰字，用户一打字就撤。空/缺省 = 什么都不画。
     *
     *  来源是命令作者写的 `argument-hint`（技能/插件/自定义命令的 frontmatter），
     *  宿主本地指令里只有需要用户补参数的 `/btw` 带它。 */
    argumentHint?: string;
  }>;
}

export interface SlashCommandsErrorMessage extends HostToWebviewMessageBase {
  command: "slashCommandsError";
  error: unknown;
}

export interface UploadSuccessMessage extends HostToWebviewMessageBase {
  command: "uploadSuccess";
  uploadedFiles: string[];
}

export interface UploadErrorMessage extends HostToWebviewMessageBase {
  command: "uploadError";
  error: unknown;
}

/** Remote directory listing reply for the desktop workdir browser. */
export interface DesktopRemoteDirListMessage extends HostToWebviewMessageBase {
  command: "desktopRemoteDirList";
  requestId: string;
  resolvedPath?: string;
  dirs?: string[];
  error?: unknown;
}

/**
 * Reply to `desktopListResumeSessions`：桌面端 `/resume` 的会话列表。
 *
 * 来源是**当前对话所属主机**磁盘上的会话文件（该主机全部项目目录），包含桌面端
 * 从未创建、因而不在会话索引里的会话（CLI / 其它客户端写的）——每条带真实
 * `workdir`，选中后据此恢复。`error` 非空表示该主机不可达或读取失败：此时
 * webview 关闭选择器（host 另行 toast 提示），不得把它当作"没有历史会话"的空
 * 列表渲染。
 */
export interface DesktopResumeSessionsMessage extends HostToWebviewMessageBase {
  command: "desktopResumeSessions";
  requestId: string;
  sessions?: SessionMetadata[];
  error?: unknown;
}

/** Reply to selectPluginMarketFolder：设置页插件市场「新建市场 → 本地路径」的
 *  系统目录选择器结果。用户取消时 path 缺省（webview 视为未选择、不添加市场）。 */
export interface PluginMarketFolderSelectedMessage
  extends HostToWebviewMessageBase {
  command: "pluginMarketFolderSelected";
  requestId: string;
  path?: string;
}

/** What deleting a worktree session would throw away (uncommitted files and
 *  commits the base branch does not have). `null` = the worktree could not be
 *  inspected (host unreachable, not a repo, already gone) — the caller falls
 *  back to a generic warning instead of claiming the worktree is clean. */
export interface DesktopWorktreeChangesMessage
  extends HostToWebviewMessageBase {
  command: "desktopWorktreeChanges";
  requestId: string;
  sessionId: string;
  changes: { files: number; commits: number } | null;
}

/**
 * 创作集（Artifacts 画廊）：账号级数据，桌面端独有。
 *
 * 归属键一律 `requestId`（页面可反复刷新、分享弹层可反复开关、成员检索按输入
 * 连续查询），晚到的旧回复按 requestId 丢弃。
 */
export type ArtifactShareMode = "owner" | "users" | "org";

export interface ArtifactGalleryItem {
  slug: string;
  title: string;
  rel: "mine" | "shared";
  updatedAt?: string;
  favicon?: string;
  /** 发布者账号；`rel = shared` 时是分享者。服务端未返回时缺省。 */
  ownerEmail?: string;
  /** 分享范围；`rel = shared` 的行由对方管理，通常缺省。 */
  shareMode?: ArtifactShareMode;
  /** 指定成员账号（`shareMode = users` 时才有）。 */
  sharedEmails?: string[];
}

export interface ArtifactMemberCandidate {
  userId: string;
  email: string;
}

export interface ArtifactVersionOption {
  version: number;
  label?: string | null;
  title?: string | null;
}

/** 创作集列表回复（`desktopArtifactsList`）。 */
export interface DesktopArtifactsListMessage extends HostToWebviewMessageBase {
  command: "desktopArtifactsList";
  requestId: string;
  items?: ArtifactGalleryItem[];
  error?: string;
  /** 401/403：页面渲染「请先登录」，不得当成空列表。 */
  authRequired?: boolean;
}

/** 单个创作的分享状态回显（`desktopArtifactShareView`）。 */
export interface DesktopArtifactShareViewMessage
  extends HostToWebviewMessageBase {
  command: "desktopArtifactShareView";
  requestId: string;
  slug: string;
  mode?: ArtifactShareMode;
  pinnedVersion?: number | null;
  sharedUsers?: ArtifactMemberCandidate[];
  versions?: ArtifactVersionOption[];
  error?: string;
  authRequired?: boolean;
  notFound?: boolean;
}

/** 保存分享范围的结果（`desktopArtifactShareSave`）。 */
export interface DesktopArtifactShareSaveMessage
  extends HostToWebviewMessageBase {
  command: "desktopArtifactShareSave";
  requestId: string;
  slug: string;
  mode?: ArtifactShareMode;
  userIds?: string[];
  pinnedVersion?: number | null;
  error?: string;
  authRequired?: boolean;
  notFound?: boolean;
}

/** 成员检索结果（`desktopArtifactMembersSearch`），供分享弹层勾选。 */
export interface DesktopArtifactMembersMessage
  extends HostToWebviewMessageBase {
  command: "desktopArtifactMembersSearch";
  requestId: string;
  members?: ArtifactMemberCandidate[];
  error?: string;
  authRequired?: boolean;
}

/** 永久删除结果（`desktopArtifactDelete`）：服务端整篇硬删除，成功后该行不再存在。 */
export interface DesktopArtifactDeleteMessage extends HostToWebviewMessageBase {
  command: "desktopArtifactDelete";
  requestId: string;
  slug: string;
  ok?: boolean;
  error?: string;
  authRequired?: boolean;
  notFound?: boolean;
}

// ---- Contract gaps (commands hosts really send / the webview really
// consumes, previously missing from the union). Registered so the fixtures
// package stays the single authoritative contract (先例坑：新 host→webview
// 消息必须先进 webview-fixtures). ----

/**
 * One selectable model. `supportsVision` is resolved by the agent from the
 * model's declarative `capabilities` (opt-out: unset means supported), so the
 * picker only renders the badge — it never re-derives capability rules.
 */
export interface ConfiguredModel {
  /** Model id, same shape as the `model` key / `models` map key in settings.json. */
  name: string;
  /** Whether the model can read images. */
  supportsVision: boolean;
}

/** Reply to getConfiguredModels — the model picker's candidate list. */
export interface ConfiguredModelsMessage extends HostToWebviewMessageBase {
  command: "configuredModels";
  models: ConfiguredModel[];
  currentModel?: string;
}

/** Full MCP server status push (connect/disconnect refresh). Snapshot
 *  semantics, not reply-to: SettingsMcpView renders every server it is given
 *  and groups by each server's own `scope` field, so no attribution key beyond
 *  paneId.
 *
 *  `sessionId`（2026-12-16 加）：对话信息栏的连接器卡按会话存这份列表
 *  （spec desktop/desktop-session-rail.md 场景 27–29）—— 推送不带归属时，
 *  切会话就会把上一个会话的服务器留在卡里。设置页那一路不读它。 */
export interface McpServersUpdateMessage extends HostToWebviewMessageBase {
  command: "mcpServersUpdate";
  servers: unknown[];
  /** 这份列表属于哪条会话；宿主没有绑会话时不带。 */
  sessionId?: string;
}

/**
 * 桌面端没把授权页交到浏览器手里：SSH 远程主机的回环回调端口转发不出去
 * （spec ecosystem/mcp.md 场景 37）。设置页那一行据此**立刻**把粘贴框展开，
 * 而不是对着「等待授权完成…」等满 5 分钟。
 *
 * 这是 `openExternal{ kind: "mcp-auth" }` 的**回复**（webview 请宿主打开，宿主
 * 回一句「打不开」），归属键 `serverName` 落在 `ReplyAttribution` 里：同一个面板
 * 里别的服务器不受影响，而 `url` 让消费方丢掉「针对上一条授权地址」的迟到回复。
 */
export interface McpAuthForwardFailedMessage extends HostToWebviewMessageBase {
  command: "mcpAuthForwardFailed";
  serverName: string;
  /** 这次没能打开的授权地址（与 status 里的 `auth.url` 比对，过期即弃）。 */
  url: string;
  /** 为什么转发不成（已经是可以直接显示给用户的中文）。 */
  error?: string;
}

/** Settings tab open push (VS Code): workdir + optional nav key so
 *  /mcp、/agents 等斜杠命令打开设置页可预选 tab. Early posts are dropped
 *  by VS Code before the webview's listener registers — the host re-serves
 *  the cached state on the webview's `settingsReady` handshake (#2044). */
export interface SettingsStateMessage extends HostToWebviewMessageBase {
  command: "settingsState";
  workdir?: string;
  nav?: string;
}

/** IDE selection toolbar → insert a code-selection context tag into the
 *  chat input (VS Code sends on the ➕ action). */
export interface AddSelectionToInputMessage extends HostToWebviewMessageBase {
  command: "addSelectionToInput";
  selection: SelectionInfo;
}

/** IDE settings page「新建/编辑」→ close settings tab and prefill the chat
 *  input draft (ChatApp loadDraft). */
export interface PrefillPromptMessage extends HostToWebviewMessageBase {
  command: "prefillPrompt";
  prompt: string;
}

/** Reply to `deleteSession`（远控 Web 页「会话」列表的行级删除）。
 *
 *  `worktreeRemoval` 是「工作树现在有没有删完」：`pending` = 目录**正在后台删**，
 *  回执不等它（Windows 上带 node_modules 的工作树是分钟级，等它只会让每次删除都
 *  报 20 秒假超时）；`none` = 这次没带 `removeWorktree`，或电脑侧定位不到工作树。
 *  后者配合 `worktreeRemoved: false` 才是「确实没跟着删掉」——两者含义不同，页面
 *  必须分开措辞（spec remote/remote-web.md「手机端的会话列表与删除」场景 8 / 11）。 */
export interface SessionDeletedMessage extends HostToWebviewMessageBase {
  command: "sessionDeleted";
  requestId: string;
  sessionId: string;
  ok: boolean;
  /** 只有当请求带了 `removeWorktree` 且真的删掉了目录时才是 true。 */
  worktreeRemoved?: boolean;
  /** 工作树是否还在后台删（老电脑不认识这个字段 ⇒ 一律按 `none` 读）。 */
  worktreeRemoval?: "none" | "pending";
  error?: string;
}

/** Reply to `getSessionWorktreeChanges`：删除确认卡要说的话所需的两个计数。
 *
 *  `changes === null` 是**「读不到」**，不是「没有改动」——页面按「降级泛警告」
 *  处理，绝不把它当成干净的 worktree 而静默删除（与桌面端同一份语义，见
 *  `worktreeDeleteWarning`）。 */
export interface SessionWorktreeChangesMessage
  extends HostToWebviewMessageBase {
  command: "sessionWorktreeChanges";
  requestId: string;
  sessionId: string;
  changes: { files: number; commits: number } | null;
  error?: string;
}

/** Reply to `getRecentWorkdirs`（远控 Web 页「新建会话」弹窗的最近目录）。
 *
 * 这份列表**跟着机器走**（`~/.wave/recent-workdirs.json`），不是页面自己记的：
 * 会话被删光之后它是唯一还记得旧目录的来源（spec core/recent-workdirs.md）。
 * 同一份数据桌面端按主机各读各的，两端因此看到同一个列表。 */
export interface RecentWorkdirsMessage extends HostToWebviewMessageBase {
  command: "recentWorkdirsResponse";
  requestId: string;
  dirs: string[];
  /** 读失败（旧版电脑没有这个方法 / 通道拒绝）：`dirs` 按空表处理。 */
  error?: string;
}

/**
 * 远控 Web 页点图片路径取图（回复 `getImagePreview`，spec
 * remote/remote-web.md「点消息里的图片路径看原图」）。
 *
 * 页面自己没有文件系统、消息里的图片字节也在过中继前被剥掉了，所以看图只能是
 * 一次「向宿主要」。`dataUrl` 与 `error` 互斥：要么给图，要么给一句人能看懂
 * 的拒绝理由（宿主原文——不是图片 / 太大 / 这台机器没装图像处理库）。
 */
export interface ImagePreviewResponseMessage extends HostToWebviewMessageBase {
  command: "imagePreviewResponse";
  /** 归属键：请求生成的 id 原样带回（一次点击一笔请求，晚到的旧回复即弃）。 */
  requestId: string;
  /** `data:` URL，宿主已按单帧预算压过。 */
  dataUrl?: string;
  /** 原图超过单帧预算，宿主压过（页面据此可提示「这是缩过的」）。 */
  scaled?: boolean;
  /** 失败原因（人也看得懂的那一版）。 */
  error?: string;
}

/**
 * 工作流里单个 agent 的活动日志尾部（spec
 * `multi-agent/workflow.md`「查看单个 agent 的执行详情」）。
 *
 * 运行中的 agent 每 1.5 秒被重读一次，而用户可以在这 1.5 秒里换到另一个
 * agent（甚至另一个 run），所以回复必须能被认出来是「哪一笔请求的」——
 * `requestId` 由页面生成、宿主原样带回。
 */
export interface WorkflowAgentActivityMessage extends HostToWebviewMessageBase {
  command: "workflowAgentActivity";
  requestId: string;
  runId: string;
  agentIndex: number;
  /** 活动日志的尾部（宿主已按 8 KiB 截断）；读不到时是空串。 */
  activity: string;
}

/** Reply to a requestHistory / searchHistory query that failed. */
export interface HistoryErrorMessage extends HostToWebviewMessageBase {
  command: "historyError";
  error: unknown;
}

export type HostToWebviewMessage =
  | UpdateMessagesMessage
  | EarlierMessagesMessage
  | TranscriptOutlineMessage
  | MessagePageMessage
  | UpdateTasksMessage
  | UpdateSessionStatusMessage
  | UpdatePushStateMessage
  | UpdateBackgroundTasksMessage
  | UpdateWorkflowRunsMessage
  | DevServersChangeMessage
  | DevServerLogAppendMessage
  | DesktopDevServerLogsResultMessage
  | DesktopDevServerStartResultMessage
  | DesktopDevServerStopResultMessage
  | DesktopDevServerStopAllResultMessage
  | DesktopDevServersDiscoverResultMessage
  | DesktopDevServerAddResultMessage
  | UpdateSelectionMessage
  | UpdatePermissionModeMessage
  | UpdateWorkdirMessage
  | DesktopGitBranchesMessage
  | DesktopWorktreeCreatedMessage
  | DesktopForwardPortResultMessage
  | DesktopFileContentMessage
  | DesktopModPanelUpdateMessage
  | DesktopModPanelRenderMessage
  | DesktopModBandMessage
  | DesktopModPromptHintMessage
  | DesktopModStatusMessage
  | DesktopModToastMessage
  | DesktopModPromptFillMessage
  | DesktopModPromptReadMessage
  | DesktopModPromptSuggestMessage
  | DesktopModPromptEditResultMessage
  | DesktopModCopyMessage
  | DesktopModNoticeMessage
  | DesktopDirEntriesMessage
  | DesktopFileSaveResultMessage
  | DesktopPreviewFileResultMessage
  | DesktopPreviewSourceResultMessage
  | UpdateQueueMessage
  | UpdateQueuedMessageMissingMessage
  | UpdateCommandRunningMessage
  | RewindCheckpointsMessage
  | RewindResultMessage
  | ForkResultMessage
  | BtwStreamMessage
  | BtwResponseMessage
  | BtwErrorMessage
  | StartStreamingMessage
  | EndStreamingMessage
  | EnsureUIResetMessage
  | LoadingStageMessage
  | UpdateSessionsMessage
  | UpdateCurrentSessionMessage
  | SessionRenamedMessage
  | DesktopSshConnectionResultMessage
  | ShowConfirmationMessage
  | HideConfirmationMessage
  | PlanContentMessage
  | PlanFileUpdatedMessage
  | ConfigurationResponseMessage
  | ProjectSettingsMessage
  | HooksConfigResponseMessage
  | McpConfigResponseMessage
  | SetInitialStateMessage
  | DesktopThemeChangeMessage
  | DesktopThemeSourceMessage
  | DesktopUpdateChannelMessage
  | DesktopNotificationSettingsMessage
  | DesktopKeepAwakeSettingsMessage
  | KeepAwakeEndedMessage
  | ShowToastMessage
  | PluginChangePendingMessage
  | DesktopTogglePanelMessage
  | ShowDialogMessage
  | ConfigurationUpdatedMessage
  | StatusResponseMessage
  | ContextBreakdownResponseMessage
  | ConfigurationErrorMessage
  | FocusInputMessage
  | TriggerShortcutMessage
  | ScrollToBottomMessage
  | AppendMessageMessage
  | DiscardMessageMessage
  | CompactionStateChangeMessage
  | UpdateStreamingContentMessage
  | UpdateStreamingReasoningMessage
  | UpdateToolBlockMessage
  | UpdateNoticeBlockMessage
  | AuthStatusResponseMessage
  | AgentsContentResponseMessage
  | AgentsContentSavedMessage
  | ContextUsageMessage
  | LoginResponseMessage
  | LogoutResponseMessage
  | DesktopAccountInfoMessage
  | DesktopFullScreenMessage
  | DesktopPanesMessage
  | DesktopSessionTreeMessage
  | DesktopWorkdirStateMessage
  | McpServersResponseMessage
  | SubagentConfigurationsResponseMessage
  | SkillMetadataResponseMessage
  | HooksResponseMessage
  | McpConfigPathsResponseMessage
  | HistoryResponseMessage
  | HistoryErrorMessage
  | ConfiguredModelsMessage
  | McpServersUpdateMessage
  | McpAuthForwardFailedMessage
  | SettingsStateMessage
  | AddSelectionToInputMessage
  | PrefillPromptMessage
  | FileSuggestionsResponseMessage
  | FileSuggestionsErrorMessage
  | IdeContextResponseMessage
  | SlashCommandsResponseMessage
  | SlashCommandsErrorMessage
  | RecentWorkdirsMessage
  | ImagePreviewResponseMessage
  | WorkflowAgentActivityMessage
  | UploadSuccessMessage
  | UploadErrorMessage
  | DesktopRemoteDirListMessage
  | DesktopWorktreeChangesMessage
  | SessionDeletedMessage
  | SessionWorktreeChangesMessage
  | PluginMarketFolderSelectedMessage
  | DesktopResumeSessionsMessage
  | RemoteControlResponseMessage
  | DesktopArtifactsListMessage
  | DesktopArtifactShareViewMessage
  | DesktopArtifactShareSaveMessage
  | DesktopArtifactMembersMessage
  | DesktopArtifactDeleteMessage;

/**
 * Reply-to 消息归属键注册表（契约锁，见文件头部「归属契约」）。
 *
 * key = command，value = 该响应必须携带的归属字段名。注册表中的每一条都会被
 * 下方的编译期断言校验：union 对应成员若把归属键声明为可选（或漏掉），类型
 * 检查在 `_replyAttributionLocked` 处直接报错。
 *
 * 快照/广播与命令事件类消息不进本表（它们没有请求-响应配对，晚到 = 新事实）。
 */
type ReplyAttribution = {
  // 作用域查询：作用域字段作归属键（渲染期键控过滤或过期即弃均可）。
  desktopGitBranches: "workdir";
  projectSettings: "workdir";
  hooksConfigResponse: "scope";
  mcpConfigResponse: "scope";
  agentsContentResponse: "scope";
  agentsContentSaved: "scope";
  // 四视图钩子列表：scope 作归属键（useSettingsList 与 fetchKey 比对，
  // 切 Tab 前的慢回复即弃）。
  hooksResponse: "scope";
  // 一次性查询：历史弹窗 debounce 连续查询，requestId 比对弃旧回复。
  historyResponse: "requestId";
  // 问题文本作键（宿主一定会回填）；同一会话重复问同一句时，回包上另带
  // 可选的 requestId 精确区分，webview 优先按它归位（spec
  // commands/btw-command.md「Webview 端继续提问」）。
  btwStream: "question";
  btwResponse: "question";
  btwError: "question";
  // 一次性查询：请求生成 id，回复原样带回（MessageInput requestIdRef 范例）。
  desktopForwardPortResult: "requestId";
  // MCP 授权页打不开的回复：按服务器归属，`url` 供消费方判过期。
  mcpAuthForwardFailed: "serverName";
  // 开发服务器的一次性操作：请求生成 id，回复原样带回（同一服务可反复启停，
  // 晚到的失败横幅必须落在它那一次请求上）。
  desktopDevServerStartResult: "requestId";
  desktopDevServerStopResult: "requestId";
  desktopDevServerStopAllResult: "requestId";
  desktopDevServerLogsResult: "requestId";
  desktopDevServersDiscoverResult: "requestId";
  desktopDevServerAddResult: "requestId";
  // 手机页上滑翻更早：请求生成 id，回复原样带回。用户在顶部停留会连续请求多页，
  // 且「翻更早」与「重连补差」共用同一条会话列表，晚到的旧页必须按 requestId 丢弃
  // （否则会把上一页 prepend 到已经翻走的位置上）。
  // 本地 HTML 预览：请求生成 id，回复原样带回（webview 比对 requestId 弃旧
  // 回复；失败回复触发文件面板回退）。
  desktopPreviewFileResult: "requestId";
  // 预览面板「查看源码」：同一个 tab 可以反复切换（读源码 → 回预览 → 再读），
  // 晚到的旧回复必须按 requestId 丢弃，否则会把上一版内容贴回刚切换的视图。
  desktopPreviewSourceResult: "requestId";
  // 文件面板保存：一次编辑可重试多次（覆盖保存 / 失败重试），晚到的旧结果必须按
  // requestId 丢弃，否则会把上一次失败的横幅贴回已经存好的文件。
  desktopFileSaveResult: "requestId";
  // 文件树列目录：归属键是**目录路径**而不是 requestId。同一层可以有多笔在途
  // 请求（展开→折叠→再展开），回复永远只描述它那一个目录，晚到的最多把该目录
  // 的缓存填上，落不到别的行；用 requestId 反而要求 UI 记住每一行的 id。
  desktopDirEntries: "path";
  desktopRemoteDirList: "requestId";
  // 删除确认：请求生成 id，回复原样带回（同一会话可反复开关对话框）。
  desktopWorktreeChanges: "requestId";
  // 目录选择器：请求生成 id，回复原样带回（同会话可反复打开弹窗）。
  pluginMarketFolderSelected: "requestId";
  // `/resume` 会话列表：请求生成 id，回复原样带回（连续敲 /resume、或主机慢时
  // 晚到的旧列表即弃）。
  desktopResumeSessions: "requestId";
  fileSuggestionsResponse: "requestId";
  // 发送前取 IDE 上下文内容（@terminal / @problems）：一次发送一笔请求，超时或
  // 连发时晚到的旧回复按 requestId 丢弃。
  ideContextResponse: "requestId";
  // 会话重命名：请求生成 id，回复原样带回（同一会话可反复改名；晚到的旧回复
  // 已被乐观更新消费，必须按 requestId 丢弃）。
  sessionRenamed: "requestId";
  // 连接库的保存/删除：请求生成 id，回复原样带回（同一个弹窗可反复保存、同一行
  // 可反复删除，晚到的旧回复必须按 requestId 丢弃，否则会把上一次的失败原因贴回
  // 已经关掉又重开的弹窗）。
  desktopSshConnectionResult: "requestId";
  // `/remote-control` 弹窗：打开期间轮询状态、连接/断开后还会再查一次，同一
  // requestId 通道上会有多笔在途请求 —— 只认最新一笔，晚到的旧快照即弃（否则
  // 「刚连上」会被一秒前的 "off" 覆盖回去）。
  remoteControlResponse: "requestId";
  // 回滚：请求生成 id，回复原样带回（同一会话可反复回滚，晚到的旧回复即弃）。
  rewindResult: "requestId";
  // Fork：一次点击一笔请求，同一会话可连续从不同消息 Fork —— 晚到的旧回执必须
  // 按 requestId 丢弃，否则会把刚点下去那颗按钮的「在飞」提前放开。
  forkResult: "requestId";
  // `/context` 面板：面板可反复开关，且每次打开重新取数 —— 晚到的旧回复必须按
  // requestId 丢弃，否则会替刚打开的面板贴上上一次的构成。
  contextBreakdownResponse: "requestId";
  // 会话用量：pane 可反复刷新，取数途中还能切会话 —— 晚到的旧快照必须按
  // requestId 丢弃，否则会把上一场会话的用量贴到这一次上。
  // 手机页会话列表的行级动作：删除 / 删除前读工作树改动。两笔都是「一次点击一笔
  // 请求」，但同一行可以被反复操作（关掉确认卡再点一次、换一行再点），晚到的旧回复
  // 必须按 requestId 丢弃，否则会替另一行收起卡片或贴上别人的改动数字。
  sessionDeleted: "requestId";
  sessionWorktreeChanges: "requestId";
  // 创作集：页面可反复刷新、弹层可反复开关、成员检索按输入连续查询，晚到的旧回复
  // 一律按 requestId 丢弃。
  desktopArtifactsList: "requestId";
  desktopArtifactShareView: "requestId";
  desktopArtifactShareSave: "requestId";
  desktopArtifactMembersSearch: "requestId";
  desktopArtifactDelete: "requestId";
  // 远控页「新建会话」的最近目录：弹窗每打开一次问一次，晚到的旧回复不得盖掉
  // 新的一次（列表本身很短，这里只要求归属键在）。
  recentWorkdirsResponse: "requestId";
  // 远控页点图片路径取图：一次点击一笔请求，同一张图可被反复点、也可以连着点
  // 好几张，晚到的旧回复必须按 requestId 丢弃（否则会把上一张图弹在当前这张上）。
  imagePreviewResponse: "requestId";
  // agent 活动日志尾部：1.5 秒一次轮询，中途可以换 agent / 换 run，晚到的旧
  // 回复必须按 requestId 丢弃（否则会把上一个 agent 的活动贴到刚选中的这个上）。
  workflowAgentActivity: "requestId";
  // 上翻取更早：请求生成 id 原样带回。用户停在顶部会连续翻页，且「翻更早」与
  // 「重连补差 / 整表替换」共用同一份列表，晚到的旧页必须按 requestId 丢弃
  // （否则会把上一页 prepend 到已经翻走的位置上）。
  earlierMessages: "requestId";
  // 大纲索引：打开会话、补页后、rewind 后各问一次，晚到的旧索引必须按 requestId
  // 丢弃（否则刚 rewind 掉的问句会借着上一份索引回到刻度里）。
  transcriptOutline: "requestId";
  // 大纲跳转取页：连点几个刻度会有多笔在途，且它要与上翻取页互不覆盖——晚到的
  // 旧页必须按 requestId 丢弃（否则「点了 A 停在 B」）。
  messagePage: "requestId";
  // mod 面板的树（spec ecosystem/plugin-mods.md「架构约束」）：归属键是**tab**
  // 而不是 requestId。同一个 pane 可以有多笔在途请求（stale 连着来），回复只描述
  // 它自己那个 pane，晚到的最多被 revision 判旧丢掉，落不到别的 tab 上；用
  // requestId 反而要求 webview 记住每一次请求的 id。
  desktopModPanelRender: "tabId";
  // 输入框那行提示：草稿态连着来回时两笔请求会在途，只认最新那一笔的回包。
  desktopModPromptHint: "requestId";
  // `prompt.edit` 的改写回执：输入框每变一次上报一笔，晚到的旧回执必须按
  // requestId 丢掉，否则会把上一次的改写套回用户刚打的字上。
  modPromptEditResult: "requestId";
};

// ---- 编译期断言：注册表中的每条响应命令，union 成员必须必填其归属键。 ----
// 探测语义：归属键的索引访问类型不得含 undefined（optional 或显式
// `| undefined` 都算未满足）。
type UnionMemberByCommand<C extends string> = Extract<
  HostToWebviewMessage,
  { command: C }
>;
type ReplyAttributionSatisfied = {
  [C in keyof ReplyAttribution & string]: UnionMemberByCommand<C> extends {
    [K in ReplyAttribution[C]]: infer V;
  }
    ? undefined extends V
      ? never
      : true
    : never;
};
// 某条注册的响应漏带/弱化归属键（optional 或显式 `| undefined`）时，
// Satisfied 对应键退化为 never，下方 satisfies 报
// 「Type 'true' is not assignable to type 'never'」——从 fixtures 契约层
// 拦下回归。逐键 satisfies 而非整体索引：never 会被 `true | never` union
// 吸收，整体检查恒绿（probe 验证过的坑）。
export const replyAttributionLocked = {
  desktopGitBranches: true,
  projectSettings: true,
  hooksConfigResponse: true,
  mcpConfigResponse: true,
  agentsContentResponse: true,
  agentsContentSaved: true,
  hooksResponse: true,
  historyResponse: true,
  btwStream: true,
  btwResponse: true,
  btwError: true,
  desktopForwardPortResult: true,
  mcpAuthForwardFailed: true,
  desktopDevServerStartResult: true,
  desktopDevServerStopResult: true,
  desktopDevServerStopAllResult: true,
  desktopDevServerLogsResult: true,
  desktopDevServersDiscoverResult: true,
  desktopDevServerAddResult: true,
  desktopPreviewFileResult: true,
  desktopPreviewSourceResult: true,
  desktopFileSaveResult: true,
  desktopDirEntries: true,
  desktopRemoteDirList: true,
  desktopWorktreeChanges: true,
  pluginMarketFolderSelected: true,
  desktopResumeSessions: true,
  fileSuggestionsResponse: true,
  ideContextResponse: true,
  sessionRenamed: true,
  desktopSshConnectionResult: true,
  remoteControlResponse: true,
  rewindResult: true,
  forkResult: true,
  contextBreakdownResponse: true,
  sessionDeleted: true,
  sessionWorktreeChanges: true,
  desktopArtifactsList: true,
  desktopArtifactShareView: true,
  desktopArtifactShareSave: true,
  desktopArtifactMembersSearch: true,
  desktopArtifactDelete: true,
  recentWorkdirsResponse: true,
  imagePreviewResponse: true,
  workflowAgentActivity: true,
  earlierMessages: true,
  transcriptOutline: true,
  messagePage: true,
  desktopModPanelRender: true,
  desktopModPromptHint: true,
  modPromptEditResult: true,
} satisfies {
  [C in keyof ReplyAttribution & string]: ReplyAttributionSatisfied[C];
};
