/**
 * TypeScript type definitions for the Wave AI Chat webview
 *
 * This file contains all the interfaces and types used throughout the React webview,
 * providing type safety and better development experience.
 */

// IDE 上下文提及的类别（webview-fixtures 是宿主↔webview 契约的单一来源）
import type {
  AccountCredential,
  IdeContextProvider,
} from "wave-webview-fixtures";
// Import message structures and session types from wave-agent-sdk
import type {
  Message,
  MessageBlock,
  TextBlock,
  NoticeBlock,
  ToolBlock,
  ImageBlock,
  CompactBlock,
  ReasoningBlock,
  ModPanelTree,
  PermissionMode,
  AskUserQuestion,
  AskUserQuestionInput,
  AskUserQuestionOption,
  Task,
  TaskStatus,
  TaskNotificationBlock,
  McpServerStatus,
  McpServerConfig,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  WorkflowAgentState,
  SubagentConfiguration,
  SkillMetadata,
  UserPreferenceKey,
  UserPreferenceSource,
  TranscriptOutlineEntry,
  ViewMode,
} from "wave-agent-sdk/types";
import type { SessionMetadata, SessionData } from "wave-agent-sdk/types";
import type { ToolBlockUpdateCallbackParams } from "wave-agent-sdk/types";
// Type-only, same as AccountCard's: the four PushState facts belong to the
// host → webview contract (webview-fixtures is their definition) and are only
// borrowed here to type ChatHeaderProps — no runtime import survives the
// compile, and webview-fixtures sits in devDependencies.
import type { ConfiguredModel, PushState } from "wave-webview-fixtures";
// Type-only: NavKey is defined in the SettingsPage component module; erased at
// compile time so the type-level cycle (SettingsPage imports ConfigurationData
// from here) never becomes a runtime import.
import type { NavKey } from "../components/SettingsPage";

// 桌面端开发服务器的载荷类型：契约层（webview-fixtures）是唯一来源，这里只转出
// 给组件用，避免每个组件各自 `import from "wave-webview-fixtures"`。
export type {
  DevServerBlockedReason,
  DevServerCandidate,
  DevServerEntry,
  DevServerLogLine,
  DevServerStatus,
} from "wave-webview-fixtures";

export type {
  Message,
  MessageBlock,
  TextBlock,
  NoticeBlock,
  ToolBlock,
  ImageBlock,
  CompactBlock,
  ReasoningBlock,
  TaskNotificationBlock,
  SessionData,
  SessionMetadata,
  PermissionMode,
  AskUserQuestion,
  AskUserQuestionInput,
  AskUserQuestionOption,
  Task,
  TaskStatus,
  McpServerStatus,
  McpServerConfig,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  WorkflowAgentState,
  SubagentConfiguration,
  SkillMetadata,
  ToolBlockUpdateCallbackParams,
  UserPreferenceKey,
  UserPreferenceSource,
  ViewMode,
};

// Slash command types
export interface SlashCommand {
  id: string;
  name: string;
  description: string;
  /** Source of a skill-backed command（内置/用户/项目/插件）。仅技能命令由 host
   *  下发该字段，弹窗据此渲染来源标签；系统/插件/自定义命令无此字段。 */
  skillSource?: "builtin" | "user" | "project" | "plugin";
  /** 选中即执行：宿主自己处理的本地 UI 指令（打开弹窗/设置页/面板），选中后把
   *  `/名字` 发回宿主；不带则把命令名插到输入框里等用户补参数。由 host 随命令下发，
   *  webview 不维护命令名名单（见 webview-fixtures 的 SlashCommandsResponseMessage）。 */
  runOnSelect?: boolean;
  /** 参数提示（`[path]` 这类）。选中命令插进输入框后，输入框里以灰字显示在
   *  `/命令 ` 后面，用户一打字就消失；空/缺省 = 不显示。由 host 随命令下发。 */
  argumentHint?: string;
}

// File mention types for @ file suggestion feature

/**
 * Represents a file or directory item in the suggestion dropdown
 */
export interface FileItem {
  /** Full absolute path to the file or directory */
  path: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** File or directory name without path */
  name: string;
  /** File extension (without dot) - empty string for directories */
  extension: string;
  /** VS Code file icon class name */
  icon: string;
  /** Flag to distinguish files vs directories */
  isDirectory: boolean;
  /**
   * 非文件条目：IDE 上下文（@终端 / @问题）。有值时 `path` 是 `ide:<id>`
   * 这类占位值，选中后插入上下文标签而不是文件引用（spec
   * `ui/ide-context-mentions.md`）。条目本身由 webview 本地生成，宿主不下发。
   */
  ideContext?: IdeContextProvider;
  /**
   * 非文件条目：子代理（`@` 显式点名，spec `multi-agent/subagent.md`
   * 「用户故事：显式子代理调用」）。有值时 `path` 是 `agent:<名称>` 占位值、
   * `name` 是子代理名，选中后插入 `[@agent:<名称>]` 标签。与 `ideContext`
   * 同一形制 —— **由宿主下发**：哪些子代理可用是宿主/会话的事实，webview 不
   * 维护名单。`agentDescription` 是条目第二行的说明（子代理定义的 description）。
   */
  agentName?: string;
  /** 子代理条目第二行的说明文案，仅 `agentName` 有值时出现。 */
  agentDescription?: string;
}

/**
 * State for file mention suggestions
 */
export interface FileSuggestionState {
  /** Whether the file mention dropdown is active */
  isActive: boolean;
  /** Array of file suggestions to display */
  suggestions: FileItem[];
  /** Currently selected suggestion index */
  selectedIndex: number;
  /** Text being typed after @ symbol for filtering */
  filterText: string;
  /** Position for dropdown placement */
  position: { top: number; left: number };
  /** Loading state for API requests */
  isLoading: boolean;
}

// VS Code API type

/**
 * Interface for the VS Code webview API
 */
export interface VsCodeApi {
  postMessage: (msg: unknown) => void;
  getState: () => unknown;
  setState: (state: unknown) => void;
}

// Host-injected globals. Declared here (not in index.tsx) so the augmentation
// reaches every compilation unit that imports types — the tests tsconfig only
// pulls in src files reachable from test imports, never index.tsx itself.
declare global {
  interface Window {
    /** Provided by every host: VS Code runtime, JetBrains bridge, Electron preload. */
    acquireVsCodeApi(): VsCodeApi;
    /** Set by the Electron preload (packages/desktop); undefined in plugin hosts. */
    waveHostType?: string;
    /**
     * Set by the phone page's browser shim (packages/webview/remote/shim.js).
     * plugin hosts leave `waveHostType` unset too, so this flag — not the absence of
     * a host type — is what tells the shared UI it is running inside the phone
     * page (a phone must not be shown a QR it cannot scan).
     */
    waveRemotePage?: boolean;
    /** Host platform, set by the Electron preload (process.platform: "darwin"/
     *  "win32"/"linux"); undefined in plugin hosts and browser previews. */
    wavePlatform?: string;
    /** file:// URL of the element-picker preload, exposed by the Electron preload. */
    wavePickerPreloadPath?: string;
  }
}

// VS Code webview message types

/**
 * Base interface for messages sent between webview and extension
 */
export interface WebviewMessage {
  /** Command identifier */
  command: string;
  /** Additional command parameters */
  [key: string]: unknown;
}

// File upload related message types

/**
 * File data for upload
 */
export interface UploadFileData {
  /** File name */
  name: string;
  /** File size in bytes */
  size: number;
  /** MIME type */
  type: string;
  /** File content as ArrayBuffer */
  data: ArrayBuffer;
}

/**
 * Basic file info for upload request
 */
export interface UploadFileInfo {
  /** File name */
  name: string;
  /** File size in bytes */
  size: number;
  /** MIME type */
  type: string;
}

// History types
export interface HistoryItem {
  prompt: string;
  timestamp: number;
  workdir?: string;
}

export interface HistorySearchState {
  isActive: boolean;
  items: HistoryItem[];
  selectedIndex: number;
  filterText: string;
  position: { top: number; left: number };
  isLoading: boolean;
}

// Component props
/**
 * 打开设置页时带上的「某台 MCP 服务器」上下文（会话侧栏连接器卡那一行）。
 *
 * 设置页据此选中这台服务器的来源 Tab 并描一下那一行（spec ecosystem/mcp.md 场景
 * 36）；不带它的入口（`/mcp`、设置页导航）行为不变。
 */
/** MCP 服务器的来源档（设置页三个 Tab 的 key，也是 `McpServerStatus.scope`）。 */
export type McpServerScope = "user" | "project" | "plugin";

export interface McpSettingsFocus {
  name: string;
  /** 缺失按 `project` 判，与设置页列表分组同一条回退。 */
  scope?: McpServerScope;
}

export interface ChatAppProps {
  vscode: VsCodeApi;
  host?: DesktopHostProps;
  /**
   * Desktop split-view: the paneId this instance renders. When set, the message
   * listener filters host pushes by paneId and outgoing commands carry it back.
   * Undefined for the plugin hosts and for a single-pane desktop layout.
   */
  paneId?: string;
  /**
   * Desktop split-view: the first pane of the top row (window's left edge).
   * When the window-level sidebar is collapsed it shows the expand button and
   * (macOS hidden titlebar) reserves the traffic-light clearance — both read
   * from DesktopChromeContext. Only that pane carries them, so DesktopShell
   * marks it explicitly instead of threading ready-made ReactNodes.
   */
  firstPane?: boolean;
  /**
   * Desktop split-view: extra actions rendered at the right edge of the chat
   * header's button row (pane close button). Kept out of the shared header's
   * own JSX so split-view concerns stay in the desktop layer.
   */
  headerActions?: React.ReactNode;
  /**
   * Desktop pane layout: the root instance's settings opener, threaded through
   * DesktopShell. Pane-scoped instances render no settings view of their own
   * (their render branch only emits the chat container), so /config、/agents、
   * /skills、/mcp 斜杠命令 must delegate to the root instance whose shell
   * renders the full-page settings (spec agent-config.md scenario 5).
   */
  onOpenSettingsFromPane?: (nav?: NavKey, mcpFocus?: McpSettingsFocus) => void;
  /**
   * Desktop pane layout: the root instance's plugin-market opener, threaded
   * through DesktopShell (same reason as onOpenSettingsFromPane) — the market
   * full page is rendered by DesktopShell over the pane rows, so `/plugin`
   * typed inside a pane must delegate to the root instance
   * (spec ecosystem/plugin.md 场景 4).
   */
  onOpenPluginMarketFromPane?: () => void;
  /**
   * Desktop pane layout: a settings-page「新建/编辑」prefill draft handed down
   * from the root instance (which renders the full-page settings but, in pane
   * mode, no MessageInput of its own). DesktopShell threads the request only to
   * the pane-scoped ChatApp whose paneId === targetPaneId (captured from the
   * host's focused pane at click time). The receiving ChatApp loadDrafts the
   * prompt once its input is mounted and reports back via onPrefillApplied.
   * Undefined/null = no pending request. Root single-layout instances never
   * receive this prop — they write their own input via the plain effect.
   */
  prefillRequest?: PrefillDraftRequest | null;
  /** 收到 pane ChatApp 已写入输入框的回执（携带 nonce，root 据此清 pending）。 */
  onPrefillApplied?: (nonce: number) => void;
}

/**
 * 设置页「新建/编辑」→ 关闭设置页并把提示词预填进 AI 对话框（desktop）；编辑
 * 操作额外携带 openFile，随请求一起落到目标 ChatApp 后在会话视图右侧文件面板
 * 打开对应配置文件（对齐消息中 read/edit/write 工具路径点击同款面板）。
 * 无 pane 单布局下 root ChatApp 自带 MessageInput 与文件面板，直接写本地 ref；
 * 桌面 pane 布局（FR-032）下设置页挂在 root 实例而输入框/面板在 pane-scoped
 * ChatApp —— root 在点击瞬间捕获 targetPaneId，请求经 DesktopShell 下行给匹配 pane。
 */
export interface PrefillDraftRequest {
  /** 预填提示词全文（设置页各「新建/编辑」模板生成，调用方不动）。 */
  prompt: string;
  /** 请求序号，每次点击递增：pane ChatApp 的 effect 以 nonce 变化识别新请求。 */
  nonce: number;
  /**
   * 编辑操作要打开的配置文件路径（desktop 右侧文件面板 / IDE 自身编辑器）。
   * undefined = 纯预填（「新建」等无文件场景）。
   */
  openFile?: string;
  /**
   * Desktop pane 布局下点击瞬间的目标 pane id（host.focusedPaneId 兜底
   * panes[0]，与 host 侧「无 paneId RPC 落到 focused pane」同一锚点）。
   * undefined = 无 pane 单布局，由 root 自己的 effect 写入本地输入框。
   */
  targetPaneId?: string;
}

/**
 * One split-view pane in the desktop layout (FR-032). Panes are organized into
 * at most two rows (top/bottom); within a row order = left→right. `sessionId`
 * is undefined while the pane's session is still being resolved.
 */
export interface DesktopPane {
  paneId: string;
  sessionId?: string;
  /**
   * Host this pane is bound to ('local', an SSH host name, or `wsl:<distro>`),
   * pushed via `desktopPanes`. Drives per-pane remote behavior (panels off,
   * localhost links to the system browser).
   */
  host?: string;
  /**
   * Display name of the same host (`Ubuntu (WSL)`, an SSH host name, 本地), from
   * the host — the renderer must never parse `host`'s internal encoding.
   * Absent (old host) = fall back to `host`.
   */
  hostLabel?: string;
  /**
   * Width ratio across the pane row (0–1), maintained by the host. Absent
   * means the pane takes an equal share of the row. Ratios of the panes that
   * are currently **visible** always sum to 1; a parked pane carries the ratio
   * it had before it was parked, so the host can put it back verbatim.
   */
  width?: number;
  /** Pane row: 0 = top (default when absent), 1 = bottom. */
  row?: 0 | 1;
  /**
   * 让位收起（spec desktop/desktop-split-pane.md「窗口变窄时分屏让位」）：窗口或
   * 聊天区（含预览面板）放不下这个分屏时，宿主把它暂时收起来，而不是把整行撑出
   * 横向滚动条。被收起的分屏**不渲染**，但会话、比例与所在行都由宿主保留，窗口
   * 变宽后自动放回。与用户关闭分屏的区别：关闭是从布局里移除，永远不会回来。
   * 缺省（老宿主 / 正常显示）= 可见。
   */
  parked?: boolean;
  /**
   * 这条会话有没有产生过任何消息（宿主口径）。渲染端据此区分「新会话」与「被
   * `/rewind` 打回第一条 / `/clear` 后列表为空的老会话」——后者不能再走新会话
   * 规则。缺省（老宿主不下发）= 退回「列表空即新会话」的旧判据。
   */
  hasContent?: boolean;
  /**
   * 这条会话的稳定工作目录（宿主口径，`sessionCwd`）：Bash 里 `cd` 不会改变它。
   * 会话身份 / 归属 / 会话文件定位用它。缺省（老宿主不下发）= 退回 `currentWorkdir`。
   */
  sessionCwd?: string;
  /**
   * 这条会话当前的工作根（宿主口径，`workspaceRoot`）：起点同 `sessionCwd`，
   * agent 用 EnterWorktree/ExitWorktree 切工作树时随之切换；Bash 里 `cd` 不会改变它。
   * 文件面板目录树的根、差异面板的数据源、`@` 文件搜索的锚点用它
   * （`.wave/rules/workdir.md`）。缺省（老宿主不下发）= 退回 `sessionCwd`。
   */
  workspaceRoot?: string;
  /**
   * 会话起点本身是一个 linked git worktree 时（勾 worktree 新建 / 恢复的会话，
   * 会话目录就是那个工作树），这里是它 fork 出来的主仓；否则不下发。环境卡的
   * 「文件夹」行拿它当起点目录（spec desktop/desktop-session-rail.md 场景 39）。
   * 缺省（老宿主不下发）= 起点退回 `sessionCwd`。
   */
  repoRoot?: string;
}

/** Options for opening a session in a new pane. */
export interface OpenPaneOptions {
  /** Gap index (0..target-row pane count) to insert at — from a sidebar drop. */
  insertionIndex?: number;
  /** Target row; default is the focused pane's row. */
  row?: 0 | 1;
  /**
   * Split the single row into two and put the new pane alone in the fresh
   * row ('above' = new row on top). Ignored when two rows already exist.
   */
  newRow?: "above" | "below";
}

/**
 * 会话重命名的结果（spec session-management.md「会话自定义标题（重命名）」）：
 * 提交是乐观的，`ok: false` 表示宿主写盘/远端主机失败，调用方必须把标题回滚为
 * 原标题并展示 `error`（不得静默回滚）。
 */
export interface RenameSessionResult {
  ok: boolean;
  error?: string;
}

/**
 * 提交会话重命名。`title` 是新的自定义标题，`previousTitle` 供失败回滚使用。
 */
export type RenameSessionHandler = (
  sessionId: string,
  title: string,
  previousTitle: string,
) => Promise<RenameSessionResult>;

// Desktop host support — injected when running inside packages/desktop (Electron).
// window.waveHostType === 'desktop' selects the DesktopApp root in index.tsx.

/**
 * One selectable host in the picker. The desktop host owns the order, the labels
 * and the disabled flag; the renderer groups consecutive entries by `kind` and
 * never derives anything from `id` (WSL ids are `wsl:<distro>`).
 */
export interface DesktopHostOption {
  id: string;
  label: string;
  kind: "local" | "ssh" | "wsl";
  /** Not selectable (WSL 1 distros today) — rendered disabled with `hint` as the reason. */
  disabled?: boolean;
  hint?: string;
}

/**
 * 本机保存的一条 SSH 连接（spec desktop/desktop-remote.md 场景 5）。
 *
 * `id` 是主机身份（分屏、会话索引、最近目录都用它），`host` 才是交给 ssh 的
 * 目标 —— 可以是 `user@hostname`，也可以是 `~/.ssh/config` 里的别名。连接库
 * 由宿主维护，应用从不写用户的 ssh 配置文件。
 */
export interface DesktopSshConnection {
  id: string;
  name: string;
  host: string;
  port?: number;
  identityFile?: string;
}

/** 连接表单提交的内容（`id` 有值 = 编辑已有条目）。 */
export interface DesktopSshConnectionInput {
  id?: string;
  name?: string;
  host?: string;
  port?: number | string;
  identityFile?: string;
}

export interface DesktopHostProps {
  type: "desktop";
  /** Current host: 'local', a saved SSH connection id, or `wsl:<distro>` (the focused pane's host). */
  host: string;
  /** All selectable SSH host ids (the saved connections' ids), excluding 本地. */
  hosts: string[];
  /**
   * Full picker option list in display order (本地 → WSL 发行版 → SSH 主机),
   * with labels, groups and the disabled flag owned by the host
   * (spec desktop/desktop-wsl.md scenarios 1/2). Absent (old host) = build the
   * 本地 + SSH 主机 groups from `host`/`hosts`.
   */
  hostOptions?: DesktopHostOption[];
  /** 连接库的完整条目（表单要回填名称/主机/端口/私钥，菜单只要 label）。 */
  sshConnections?: DesktopSshConnection[];
  workdir?: string;
  recentWorkdirs: string[];
  onSelectWorkdir: () => void;
  /** `host` scopes the recents lookup to a specific host (defaults to the current one). */
  onSelectRecentWorkdir: (path: string, host?: string) => void;
  onRemoveRecentWorkdir: (path: string, host?: string) => void;
  /** Switch the focused pane's host (本地 or an SSH connection). */
  onSelectHost: (host: string) => void;
  /**
   * 保存一条 SSH 连接（新建/编辑同一条命令，spec 场景 5/30）。宿主校验后回
   * `desktopSshConnectionResult`（requestId 比对弃旧）。
   */
  onSaveSshConnection: (
    input: DesktopSshConnectionInput,
    requestId: string,
  ) => void;
  /** 删除一条 SSH 连接（spec 场景 31）；宿主回同一条响应。 */
  onDeleteSshConnection: (id: string, requestId: string) => void;
  /** Select a remote workdir by absolute path; validated with `test -d` on the host. */
  onSelectRemotePath: (path: string, host: string) => void;
  /**
   * List the subdirectories of a remote path (remote directory browser,
   * spec scenario 20). The host replies with a requestId-matched
   * `desktopRemoteDirList` message.
   */
  onListRemoteDir: (path: string, host: string, requestId: string) => void;
  /**
   * Sidebar session tree (FR-020): one group per recent directory with all of
   * its sessions. Pushed via the `desktopSessionTree` message.
   */
  sessionTree: DesktopSessionGroup[];
  /** Open a historical session; switches workdir first when needed. */
  onSelectSession: (workdir: string, sessionId: string) => void;
  /** Delete a session from the index; also removes worktree+branch if applicable. */
  onDeleteSession: (sessionId: string) => void;
  /**
   * Rename a session (spec session-management.md「会话自定义标题（重命名）」).
   * The caller applies the new title optimistically to the sessions list; the
   * owner posts the `renameSession` request and rolls back to `previousTitle`
   * when the host reports a failure.
   */
  onRenameSession: RenameSessionHandler;
  /**
   * Ask what deleting this worktree session would destroy (uncommitted files,
   * unmerged commits). The host answers with a requestId-matched
   * `desktopWorktreeChanges` message; the confirmation dialog stays
   * unconfirmable until it arrives.
   */
  onRequestWorktreeChanges: (sessionId: string, requestId: string) => void;
  /**
   * Open a session in a new pane (the row menu's 并排打开, or drag
   * one into the chat area). When the session is already shown, the host
   * focuses that pane instead. `opts` picks the target row / insertion gap /
   * a fresh second row; omitted options mean "append at the right end of the
   * focused pane's row".
   */
  onOpenPane: (
    workdir: string,
    sessionId: string,
    opts?: OpenPaneOptions,
  ) => void;
  /**
   * Split-view panes (FR-032) grouped into up to two rows, pushed via
   * `desktopPanes`. Empty until the first layout push; the layout renders a
   * single pane in that case.
   */
  panes?: DesktopPane[];
  /**
   * Row height ratios [top, bottom] (sum ≈ 1), pushed via `desktopPanes`.
   * Present only while two rows exist; absent = single row fills the area.
   */
  rowHeights?: number[];
  /** The pane that receives sidebar clicks / 新对话, pushed via `desktopPanes`. */
  focusedPaneId?: string | null;
}

/** One directory group in the desktop sidebar session tree (FR-020). */
export interface DesktopSessionGroup {
  /** Host the group's sessions run on ('local' or an SSH host name) — the group key is (host, workdir). */
  host: string;
  /** Display name for the group header (`Ubuntu (WSL)`, an SSH host name). Absent = fall back to `host`. */
  hostLabel?: string;
  workdir: string;
  sessions: DesktopSessionEntry[];
  /** True when the host probed this group's directory and found it gone — 标题行尾的
   *  「新建对话」不渲染（desktop-sessions.md「侧栏分组标题上直接新建对话」场景 5）。
   *  按**分组目录**（workdir）判，不是组内会话的 cwd；探测不到（远端主机）时留空。 */
  folderMissing?: boolean;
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
  /** True when the host probed the session's directory and found it gone —
   *  行上标「目录缺失」，点击仍然进入会话（desktop-sessions.md「会话目录缺失
   *  后的恢复（换文件夹继续）」）。宿主探测失败（主机不可达）时必须留空。 */
  folderMissing?: boolean;
}

/**
 * The resolved theme applied to the DOM via the `data-theme` attribute (FR-018).
 * The desktop host resolves the OS appearance (or the user's fixed preference)
 * to one of these before reaching the renderer.
 */
export type EffectiveTheme = "light" | "dark";

/** Desktop theme preference (设置页「全局设置」三态选择，仅 desktop 有 UI)。 */
export type ThemeSource = "system" | "light" | "dark";

/** Desktop update channel (设置页「全局设置」「接收 Beta 版更新」开关，仅
 *  desktop 有 UI)。stable = codechat 正式下载 feed，beta = desktop-beta feed。 */
export type UpdateChannel = "stable" | "beta";

/** 系统通知的类别（设置页「桌面端设置」「系统通知」分组的三行，仅 desktop 有 UI）：
 *  permission = 权限审批请求（Bash / Edit 等工具需要批准），question = AskUserQuestion
 *  向用户提问，idle = 回合完成。镜像自 `packages/desktop/src/main/notificationService.ts`
 *  （webview 不能 import desktop 包——浏览器 bundle），改一处要改两处。见 spec
 *  desktop/desktop-notifications.md「通知等级与声音可调」。 */
export type NotificationChannel = "permission" | "question" | "idle";

/** 某类通知的提醒等级：banner = 弹系统通知，mark = 仅标记（不弹窗；角标 / 闪烁由
 *  host 侧 `notificationService.ts` 的注意力信号层实现，spec 故事 4），off = 完全
 *  不提醒。`mark` 只属于确认类：回合完成（idle）不计角标、也不触发闪烁 / 弹跳，
 *  只有「弹窗提醒」「关闭」两档（spec 故事 3 场景 1）。镜像同上。 */
export type NotificationLevel = "banner" | "mark" | "off";

/** 提示音两档：system = 系统提示音，none = 静音（spec 故事 3 场景 5；与 CC 桌面端
 *  同名偏好同取值）。镜像同上。 */
export type NotificationSound = "system" | "none";

/** 三类通知各自的等级。host 下发的是全量快照（`desktopNotificationSettings` 广播），
 *  webview 上送的是局部补丁（`setNotificationSettings.levels`）。 */
export type NotificationLevels = Record<NotificationChannel, NotificationLevel>;

/**
 * 桌面端保活三开关（spec desktop-keep-awake.md；host 的 `desktopKeepAwakeSettings`
 * 广播下发全量快照）。总开关默认关，关着时另外两项不生效、设置页把它们置灰。
 */
export interface DesktopKeepAwakeSettings {
  enabled: boolean;
  whileWorking: boolean;
  onBattery: boolean;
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

/** Toast 语义类型（与 packages/webview-fixtures/src/types.ts 同步）：**只有设置页
 *  结果型提示标注**（spec desktop-settings「设置页反馈语义」，
 *  2026-09-10 设计师拍板）——成功/失败/信息配 soft 底 + 同色 icon/text（不只靠色）。
 *  **缺省（其余应用级提示）= 中性**：默认底色、不渲染语义图标（缺省不得回退为
 *  某个彩色语义）。 */
export type ToastKind = "success" | "info" | "error";

/** Toast 显示位置（与 packages/webview-fixtures/src/types.ts 同步）——由宿主**显式**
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
   *   the action button (e.g. opening a download page while the browser launches). */
  loading?: boolean;
}

// Pushed by the desktop main process in response to `desktopReady` and after
// every workdir/host change (message command: 'desktopWorkdirState').
export interface DesktopWorkdirState {
  workdir?: string;
  /** Current host ('local', a connection id, or `wsl:<distro>`) — the focused pane's host. */
  host: string;
  /** All selectable SSH host ids (the saved connections), 本地 excluded. */
  hosts: string[];
  /**
   * Full picker option list (order/labels/groups/disabled) supplied by the host;
   * absent = old host, the picker rebuilds 本地 + SSH 主机 from `host`/`hosts`.
   */
  hostOptions?: DesktopHostOption[];
  /** 连接库条目（弹窗表单回填用）；缺省 = 旧宿主，没有编辑能力。 */
  sshConnections?: DesktopSshConnection[];
  recentWorkdirs: string[];
}

export interface MessageListProps {
  messages: Message[];
  /**
   * 「回到最新」入口要渲染到哪里：ChatApp 里那个紧贴输入区上沿的零高度锚点
   * `.jump-to-bottom-anchor`。那颗按钮属于「输入框上方」这一层，不参与消息流的
   * 布局 —— 住在滚动内容里时它的位置会随内容高度走（聚焦视图收起一轮折叠卡就
   * 压到折叠卡上）。portal 到锚点后，CSS 用 `bottom: 100%` 贴在它上沿。
   * 缺席 = 不渲染（锚点还没挂载）。
   */
  jumpToBottomHost?: HTMLElement | null;
  queuedMessages?: QueuedMessage[];
  /** 聚焦视图：把每一轮的工具活动收成一行摘要（spec ui/focus-view.md）。
   * 纯显示层开关，消息与分页都不受影响。 */
  focusView?: boolean;
  /**
   * 聚焦视图里展开着的折叠卡（key 见 utils/focusItems 的 foldKey）。
   * 状态存在页面层（ChatApp 的 useSessionKeyedSet）、按会话分桶：切走再回来仍然
   * 展开，刷新与关掉聚焦视图才回到全部收起（spec ui/focus-view.md 场景 4）。
   * 放在列表组件里不行 —— ChatApp 按会话 id 重挂载本组件，切一次就没了。
   */
  expandedFolds: ReadonlySet<string>;
  /** 点折叠卡：展开 / 收起那一张（先松开钉底由列表自己做）。 */
  onToggleFold: (key: string) => void;
  /** 大纲点到的刻度落在被折起来的活动里：把这些卡一起展开（spec 场景 8）。 */
  onExpandFolds: (keys: readonly string[]) => void;

  isStreaming?: boolean;
  isCompacting?: boolean;
  /** Compaction tail, accumulated from the per-frame deltas the host sends
   * (`compactionContentUpdate`); its last 30 characters render after the
   * "正在压缩对话" hint (same tail style as the CLI loading indicator). Cleared
   * when compaction ends. */
  compactionStream?: string;
  vscode: VsCodeApi;
  onRewindToMessage?: (messageId: string) => void;
  /**
   * 从这条消息 Fork 出一条新会话（spec `ui/message-actions.md` 故事 3）。
   *
   * 只在「以正文收尾的助手回复」正文下方出现，形状与回滚那颗同一套盒子。
   * 缺席 = 这个宿主没有这条能力，按钮不渲染。
   */
  onForkFromMessage?: (messageId: string) => void;
  /**
   * Fork 此刻不可点：一条 Fork 请求还在飞（连点会生出两条会话）。置灰，而不是
   * 点了没反应。本会话正在生成回复**不再**是置灰的理由（spec
   * ui/message-actions.md 故事 3 场景 8）：派生之后原对话那一轮停不停由宿主按
   * 自己的会话承载能力决定。
   */
  forkDisabled?: boolean;
  /** 把这一轮正在前台跑的工具转到后台（CLI 的 Ctrl-B 在界面上的入口）。 */
  onBackgroundCurrentTask?: () => void;
  /** 打开后台任务面并定位到某个任务（已后台化的工具行上的入口，见
   *  multi-agent/task-background-execution.md「从工具行进入后台任务详情」）。 */
  onOpenBackgroundTask?: (taskId: string) => void;
  /** 该任务是否还在本会话的任务列表里：不在就不给入口（重开会话后的历史消息）。 */
  hasBackgroundTask?: (taskId: string) => boolean;
  workdir?: string;
  /** Desktop host only: open a localhost URL in the preview pane. */
  onOpenPreview?: (url: string) => void;
  /** Desktop host only: open a file in the file panel instead of the OS. */
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void;
  /**
   * 卡头动作要发一条消息（`FindingsCard` 的「应用修复」/「重新审查」）：走的
   * 是与用户自己敲一条消息完全相同的链路，不新增宿主能力。缺席 = 这两个动作不
   * 渲染（没有输入区可发消息的宿主）。
   */
  onSendMessage?: (text: string) => void;
  /** Desktop host only, and only when the session's files live on this machine
   * (`local` / WSL): hand a delivered path to the OS default application. See
   * `MessageProps.onOpenFileExternal`. */
  onOpenFileExternal?: (path: string) => void;
  /** 这一页之前还有更早的消息：滚到顶时自动要下一页（spec ui/message-rendering-system.md
   *  「首屏一页，上翻按需取更早」）。缺席 = 不提供上翻。 */
  hasEarlier?: boolean;
  /** 上一页还没回来：顶部触发不再叠加请求。 */
  isLoadingEarlier?: boolean;
  /**
   * 会话转录超过宿主能读的上限（SDK 的 `TRANSCRIPT_BYTES_MAX`）：已经取到的这一
   * 段之前的历史读不出来。到顶时不再有「取更早」可发，列表顶端改为说明一句
   * 「更早的消息无法显示」，别让用户以为是自己滚错了。
   */
  earlierTruncated?: boolean;
  /**
   * 要一页更早的，锚点是当前已加载的第一条；调用方负责发请求与去重。
   * `limit` 是这一页要多少条：上翻一页用 `MESSAGE_PAGE_SIZE`，填窗（内容撑不满
   * 视口、要一次多取几页的量）传 `FILL_PAGE_SIZE`。不传 = 宿主按默认页大小给。
   */
  onLoadEarlier?: (before: string, limit?: number) => void;
  /**
   * 整条会话的用户消息索引（宿主 `getTranscriptOutline` 的回包）：大纲用它把刻度
   * 铺满整份转录，而不是只画已加载的那一页（spec ui/transcript-outline.md 场景 9 /
   * 16）。缺席或为空 = 老宿主 / 新会话，退回到「只画已加载的」那一档（场景 20）。
   */
  outlineEntries?: readonly TranscriptOutlineEntry[];
  /** 正在为这条消息取页：它的刻度上给出进行中指示（场景 17）。 */
  pendingJumpId?: string;
  /** 取页失败（锚点已被删掉、重试也没成）：那一格停一次可感知的失败提示（场景 17）。 */
  failedJumpId?: string;
  /** 点了还没加载进窗口的刻度：先向宿主取那一页（场景 17）。 */
  onJumpToMessage?: (id: string) => void;
  /** 窗口停在历史里（这一页之后还有内容）：底部入口改成「回到最新一页」（场景 18）。 */
  hasLater?: boolean;
  /** 「回到最新一页」：重新取尾页并整表替换，而不是在历史窗口里滚到底。 */
  onReturnToLatest?: () => void;
  /**
   * 插件贴在工具块下面的一行，按 tool_use id 索引（`$.ui.notice`；spec
   * ecosystem/plugin-mods.md「工具行下面的一行」）。缺席 = 没有插件在贴。
   */
  modNotices?: Record<string, string>;
  /**
   * 待确认卡（spec ui/confirm-ui.md「确认卡长在消息流里」）：作为消息流的
   * **最后一行**渲染在虚拟行之后，随列表一起滚。缺席 = 没有待确认。
   *
   * 它不走虚拟行那一套（不做行测量、不进 focusItems、不进大纲与折叠分组）：
   * 它永远在最后一行且只有一张，直接挂在列里的流内节点上就够，也省掉「可变高
   * 的自滚区被测量」这类麻烦。
   */
  confirmationRow?: React.ReactNode;
  /**
   * 当前这张卡的 id：换了 id（队列里前一条答完、下一条接上来）列表要跟着滚到
   * 新卡；同一 id 的重渲染不动滚动位置（spec 场景 4）。
   */
  pendingConfirmationId?: string;
}

export interface MessageProps {
  message: Message;
  isQueued?: boolean;
  vscode: VsCodeApi;
  onRewindToMessage?: (messageId: string) => void;
  /**
   * 把这一轮正在前台跑的工具转到后台（与 CLI 的 Ctrl-B 同一条命令）。
   *
   * 只在助手消息上、且这条消息里确有 `Bash` / `Agent` 的未收尾工具块时出现。
   * 远控页同样提供——手机键盘没有 Ctrl/Cmd+B。
   */
  onBackgroundCurrentTask?: () => void;
  /** 从这条消息 Fork 出一条新会话（spec `ui/message-actions.md` 故事 3）。 */
  onForkFromMessage?: (messageId: string) => void;
  /**
   * Fork 此刻不可点：一条 Fork 请求还在飞（连点会生出两条会话）。置灰，而不是
   * 点了没反应。本会话正在生成回复**不再**是置灰的理由（spec
   * ui/message-actions.md 故事 3 场景 8）：派生之后原对话那一轮停不停由宿主按
   * 自己的会话承载能力决定。
   */
  forkDisabled?: boolean;
  /**
   * 这条消息下面要不要出「消息操作条」（复制 / Fork / 时间）。
   *
   * 由列表算：它要求「这条是这一轮最后一条回复、且这一轮已经结束」，单条消息
   * 看不见邻居（spec `ui/message-actions.md` 故事 1 场景 3/4、故事 4 场景 1）。
   */
  showReplyActions?: boolean;
  /** 打开后台任务面并定位到某个任务（已后台化的工具行上的入口）。 */
  onOpenBackgroundTask?: (taskId: string) => void;
  /** 该任务是否还在本会话的任务列表里：不在就不给入口。 */
  hasBackgroundTask?: (taskId: string) => boolean;
  /**
   * 是不是列表里的最后一条消息。后台按钮只长在最后一条上：前台任务只可能属于
   * 正在生成的这一轮，历史消息不该出现一个作用对象已经变了的入口。
   */
  isLastMessage?: boolean;
  workdir?: string;
  /** Desktop host only: open a localhost URL in the preview pane. */
  onOpenPreview?: (url: string) => void;
  /** Desktop host only: open a file in the file panel instead of the OS. */
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void;
  /**
   * 卡头动作要发一条消息（`FindingsCard` 的「应用修复」/「重新审查」）：走的是
   * 与用户自己敲一条消息完全相同的链路，不新增宿主能力。缺席 = 这两个动作不渲染
   * （没有输入区可发消息的宿主）。
   */
  onSendMessage?: (text: string) => void;
  /**
   * Desktop host only, and only when the session's files live on this machine
   * (`local` / WSL): hand the path to the OS default application.
   *
   * Absent means "there is no local file to open here" — an SSH session or the
   * remote-control page — so a delivered path that needs the OS opener gets no
   * click affordance at all (spec core/send-user-file-tool.md 用户故事
   * 「非本机会话不给「其它」档点击」).
   */
  onOpenFileExternal?: (path: string) => void;
  /** 工具块下面那一行（`$.ui.notice`），按 tool_use id 索引。 */
  modNotices?: Record<string, string>;
}

// Image attachment types (uses base64 data directly)
export interface AttachedImage {
  /** Unique identifier for the image (for UI management) */
  id: string;
  /** Base64 data URL (e.g., "data:image/png;base64,iVBORw0...") */
  data: string;
  /** MIME type of the image */
  mimeType: string;
  /** Original filename if available */
  filename?: string;
  /** File size in bytes */
  size?: number;
}

export interface MessageInputProps {
  onSendMessage: (
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
  ) => void;
  isStreaming: boolean;
  /**
   * 有一张待确认卡正挂在消息流里（spec ui/confirm-ui.md「确认卡长在消息流里」
   * 场景 3）。待确认期间本轮仍在跑（`isStreaming` 为真），但输入框是常驻可用的，
   * 右边那颗键要是「停止」就变成「打好的字没地方发」；这时显示「发送」，中止本轮
   * 交给卡内「拒绝」与输入框 Esc。
   */
  hasPendingConfirmation?: boolean;
  onAbortMessage: () => void;
  onSubmitQueuedEdit?: (
    id: string,
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
  ) => void;
  editingQueuedId?: string | null;
  onCancelQueuedEdit?: () => void;
  shouldClearInput?: boolean;
  onInputCleared?: () => void;
  vscode: VsCodeApi;
  // Selection props
  selection?: SelectionInfo;
  inputContent?: string;
  /**
   * The session this input belongs to. Tagged on every updateInputContent so
   * the host routes drafts per conversation; on change the input flushes the
   * outgoing session's draft and applies the incoming one.
   */
  sessionId?: string;
  permissionMode?: PermissionMode;
  /**
   * 底栏左侧模型选择器的候选清单（宿主下发；空 = 不渲染选择器）。
   * 能力标识随条目一起来（`ConfiguredModel.supportsVision`），webview 不自己
   * 推断——见 user memory「判据一律取自宿主下发字段」。
   */
  models?: ConfiguredModel[];
  /** 当前会话使用的模型（选择器回显这一项）。 */
  currentModel?: string;
  /** 选择器选中某模型（宿主负责落盘与生效）。 */
  onSelectModel?: (model: string) => void;
  initialAttachedImages?: AttachedImage[];
  /** Optional slot rendered at the top-left of the input box (desktop workdir selector). */
  workdirSelector?: React.ReactNode;
  /** Optional /rewind popup rendered above the input box, anchored to .input-wrapper. */
  rewindPopup?: React.ReactNode;
  /** Optional /btw side-question panel rendered above the input box, anchored to .input-wrapper. */
  btwPopup?: React.ReactNode;
  /** Disable the whole input area (e.g. desktop host without a workdir, or an
   *  unauthenticated user — see sso-auth.md「未认证时发送入口禁用」). */
  disabled?: boolean;
  /** Placeholder of the empty input (`data-placeholder`). Callers pass the
   *  *reason* while `disabled` is set (e.g. 「请先登录后再发送消息」); defaults
   *  to the slash-command hint. */
  placeholder?: string;
  /** Desktop split-view pane this input belongs to; tagged on upload requests
   *  so the host can route uploadSuccess back to the originating pane. */
  paneId?: string;
  /**
   * 草稿态或忙碌态变了（已节流）就回一手：ChatApp 拿它向宿主拉一次提示。
   *
   * 为什么由输入框发起：草稿在它自己的 state 里，ChatApp 拿不到；而拉取时机
   * 只该由看得见草稿的那一层决定。回包仍走 ChatApp（宿主推
   * `desktopModPromptHint`），所以这里只管发、不管存。
   */
  onRequestModHint?: (props: { isDraft: boolean; isWorking: boolean }) => void;
}

/**
 * Props for the attached images component
 */
export interface AttachedImagesProps {
  images: AttachedImage[];
  onRemove: (imageId: string) => void;
}

/**
 * Props for the file suggestion dropdown component
 */
export interface FileSuggestionDropdownProps {
  suggestions: FileItem[];
  isVisible: boolean;
  selectedIndex: number;
  onSelect: (file: FileItem) => void;
  onClose: () => void;
  /** Anchor for the absolutely-positioned popup. Omit it to render the list
      in normal flow instead (the parent panel lays it out, e.g. the file-panel
      search popover, whose panel owns the surface). */
  position?: { top: number; left: number };
  filterText: string;
  isLoading?: boolean;
  /** Which way the dropdown expands from its anchor: "up" (message input,
      the default) or "down" (panel-top search bars). */
  direction?: "up" | "down";
  /** Skip the built-in click-outside-to-close listener (the parent owns
      dismiss, e.g. the file-panel search popover). */
  disableClickOutside?: boolean;
}

/** Desktop conversation-level side panels. VSCE/JetBrains hosts never render these. */
export type DesktopPanelKind =
  | "preview"
  | "diff"
  | "terminal"
  | "file"
  | "plan"
  | "tasks"
  // Plugin MODS (spec ecosystem/plugin-mods.md): one tab per pane a mod opened.
  | "mod";

/**
 * The file a desktop file **tab** shows (spec desktop-file-panel.md「文件以一级
 * Tab 排列」). One file per first-level tab: the tab itself is the identity, so
 * there is no inner tab strip and no inner file id.
 */
export interface OpenFileTab {
  path: string;
  /** Lines to jump to (1-based) from the opener, kept on the tab so re-opening
   *  it restores the same position (tab story scenario 9). */
  startLine?: number;
  endLine?: number;
  fileView?: FileViewState;
  /** The host reported this file gone from disk (deleted/moved): the tab stays
   *  and says so — silently dropping it would look like the user's own close
   *  (tab story scenario 13). */
  deleted?: boolean;
  /** markdown files only: rendered preview (default) or source text. Kept on the
   *  tab so switching away and back — and the host re-reading the file — never
   *  flips it (spec desktop-file-panel.md「文件面板 markdown 预览与源码切换」). */
  markdownView?: "preview" | "source";
}

/**
 * One open panel tab in the desktop panel slot. Multi-instance kinds (preview /
 * diff / file) may open several tabs at once; single-instance kinds (terminal /
 * plan) are unique per conversation, and the handlers activate the existing tab
 * instead of adding a second one. Per-tab payload state (URL / file) travels on
 * the tab so each instance keeps its own content.
 */
export interface PanelTab {
  /** Instance id (unique within the conversation), e.g. `preview-3`. */
  id: string;
  kind: DesktopPanelKind;
  /** preview tab: the URL it shows; undefined = blank tab. */
  previewUrl?: string;
  /** preview tab: the guest page's title (from the webview's
   *  page-title-updated event), shown on the tab like a regular browser tab. */
  previewTitle?: string;
  /** preview tab: absolute local/remote path of a previewed .html file —
   *  the identity for same-file tab dedup and the auto-reload match key
   *  (spec desktop-preview.md「本地 HTML 文件预览」). Absent for URL tabs. */
  previewFilePath?: string;
  /** file tab: the file this tab shows. Absent ⇒ the file **list** form (at
   *  most one such tab, labelled 「文件」). */
  file?: OpenFileTab;
  /** mod tab: the plugin mod that owns this pane (`<plugin>:<stem>`). */
  modId?: string;
  /** mod tab: the mod's own pane id — one mod may open several. */
  modPaneId?: string;
  /** mod tab: the tab label the mod asked for (`$.ui.open({title})`). */
  modTitle?: string;
  /** mod tab: revision of the frame currently on screen (from the last
   *  `desktopModPanelRender` reply); a reply with a smaller one is dropped. */
  modRevision?: number;
  /** mod tab: the element tree, already validated by the host. `undefined` =
   *  the first frame is still on its way (the surface has asked for it), as
   *  opposed to `null` = the mod rendered nothing. */
  modTree?: ModPanelTree | null;
  /** mod tab: compile / validation / hook failure, shown instead of the tree. */
  modError?: string;
  /** tasks tab: a one-shot request to jump straight into this task's detail
   *  (a transcript tool row or the Workflow row opened it — spec
   *  multi-agent/task-background-execution.md「从工具行进入后台任务详情」).
   *  Consumed by the pane and cleared right after, so restoring the tab later
   *  (session switch) still lands on the list. */
  tasksFocus?: BackgroundTasksFocus;
}

/**
 * State of the desktop file panel (one per conversation): which file is open,
 * its content, and read status. The host pushes a snapshot after every
 * openFile request via the `desktopFileContent` message; `loading` is set
 * locally when the panel opens and cleared/overwritten when the reply lands.
 */
export interface FileViewState {
  /** Absolute path of the file being viewed. */
  path: string;
  /** 'local' or the SSH host name the file lives on. */
  host: string;
  /** True while the host is reading the file (nothing loaded yet). */
  loading?: boolean;
  /** User-facing error when the file could not be read (no content). */
  error?: string;
  /** The read failed because the path is gone from disk — a state, not an
   *  error: the tab stays, shows 「文件已不存在」 and offers to close itself
   *  (spec desktop-file-panel.md 场景 13). Always comes with `error`. */
  missing?: boolean;
  /** File content, present for text/markdown files. */
  content?: string;
  /** Lines to jump to (1-based) — from read tool offset/limit or a selection. */
  startLine?: number;
  endLine?: number;
  /** Text read was truncated (line or byte cap). */
  truncated?: boolean;
  /** Total line count on disk, for the truncated hint. */
  totalLines?: number;
  /** Base64 data URL for remote images, inlined in the panel. */
  imageBase64?: string;
  /** sha256 of the file's full bytes — the token a save sends back so the host
   *  can refuse to overwrite a file that changed underneath the draft. Absent ⇒
   *  the panel never read the whole file, so it can't be edited. */
  contentHash?: string;
  /** Host-decided editability (local session + inside the workdir + complete
   *  text content). The webview must not re-derive this: what counts as
   *  writable is the host's call, not a rule duplicated in the UI. */
  editable?: boolean;
  /** In-panel draft; `undefined` ⇒ the read-only viewer is showing. */
  draft?: string;
  /** A save request is in flight (toolbar buttons disabled). */
  saving?: boolean;
  /** The disk copy changed while the draft was open (agent write/edit, or an
   *  external editor). The draft stays; the user chooses overwrite or reload. */
  diskChanged?: boolean;
  /** Last save failure (draft kept, editable again after retry). */
  saveError?: string;
}

/** Header panel-toggle control: which panels are checked + toggle callback. */
export interface PanelToggleProps {
  /** Currently checked panels. */
  checked: DesktopPanelKind[];
  /** Toggle one panel's checked state. */
  onToggle: (kind: DesktopPanelKind) => void;
  /** Panels that can't be toggled right now (e.g. no workdir for diff/terminal). */
  disabled?: DesktopPanelKind[];
}

/** Header panel control: expand/collapse the right-hand panel. Collapsing only
 *  hides the slot — the open tabs, their active tab and the dragged width all
 *  survive, and the next expand restores them. */
/**
 * 对话顶栏里一颗「开 / 关」双向 toggle 的形状（右侧面板、对话信息栏共用）。
 *
 * `expanded` 只表示**用户偏好**：这一刻屏上有没有它由布局另行决定（面板被用户
 * 收起、对话信息栏在窄窗里放不下都会自动让出位置），所以按钮不因为「这一刻看不见」
 * 就变成另一档 —— 再点一下仍然是关。
 */
export interface HeaderToggleProps {
  expanded: boolean;
  onToggle: () => void;
  /**
   * 偏好开着、但**这一刻列不在屏上**时的说明（`expanded` 仍是 true，按钮仍可点
   * —— 再点一下就是关掉偏好）。只有对话信息栏会传，有两种理由：窄窗里列自动让位，
   * 或整块收起时（预览全屏）。两种情形下点 ⓘ 屏幕上都不会有任何变化，需要一句话
   * 把「没反应」和「坏了」分开。
   */
  blockedHint?: string;
}

/**
 * Web Push 通知开关（spec remote/remote-pwa.md「锁屏也能知道——会话等着我、或者跑完了」）。
 *
 * 只有远控 Web 页会传：它是唯一跑在浏览器里、有 Service Worker 与通知权限的宿主，
 * 开关的两端（浏览器订阅 + 中继登记）都由页面侧的 shim 持有。其余四端没有对应物，
 * 缺省时更多菜单不渲染该入口。
 *
 * `state` 是页面**当前**的事实而不是乐观猜测——每次动作后 shim 都整组重发一次，
 * 所以菜单文案永远跟着事实走（见 fixtures 的 `PushState`）。
 */
export interface PushNotificationControl {
  state: PushState;
  /** 用户点「开启通知」：申请权限 → 订阅 → 在中继登记。 */
  onEnable: () => void;
  /** 用户点「关闭通知」：先在中继注销，再退掉浏览器订阅。 */
  onDisable: () => void;
}

export interface ChatHeaderProps {
  onNewSession: () => void;
  newSessionDisabled?: boolean;
  onAbortMessage: () => void;
  messages: Message[];
  sessions: SessionMetadata[];
  currentSession?: SessionMetadata;
  onSessionSelect: (sessionId: string) => void;
  sessionsLoading: boolean;
  /**
   * 会话列表的「待确认 / 运行中」标记。只有远控 Web 页会传（它没有侧栏，会话列表
   * 是唯一能标记状态的地方）；其余四端传 undefined，列表照旧只渲染标题与时间。
   * 见 spec remote/remote-web.md「待确认只在它自己的对话里弹，对话状态在会话列表标
   * 出来」。
   */
  sessionStatus?: SessionListStatus;
  onOpenSettings: () => void;
  onOpenEnterpriseConsole: () => void;
  onOpenHelpDocs: () => void;
  onLogin: () => void;
  onLogout: () => void;
  isAuthenticated: boolean;
  /** 凭据形态（头部「更多」菜单的三态用，见 utils/credential）。 */
  credential?: AccountCredential;
  // Desktop host: session new/list buttons live in DesktopSidebar instead.
  hideSessionButtons?: boolean;
  /**
   * Remote Web page (the fifth host): its one session entry. The pair above stays
   * hidden there — both of them are wrong for a control surface (`clearChat` is
   * unimplemented on that page, and "history" is the disk list it cannot open) —
   * and this opens the list of sessions the serving process holds right now
   * (spec remote-control「Web 页作为第五种宿主」场景 9).
   */
  sessionSwitchButton?: boolean;
  /**
   * Remote Web page only: 顶栏「会话」按钮打开的是**整页列表**（
   * `RemoteSessionListPage`），不再是借来的下拉（spec remote/remote-web.md「手机端的
   * 会话列表与删除」场景 1）。传了它，这个按钮就只调它、并且不再渲染
   * `SessionListPopup`；不传（插件端 / 桌面端）则一个字都不变——那边的「下拉」是指针
   * 设备上的好形态，缺的是手机要的行级动作与触控热区，不是同一个问题的两种答案。
   */
  onOpenSessionPage?: () => void;
  /**
   * Remote Web page (the fifth host) only: the 「切换电脑」 entry in the more
   * menu (its first item). One home-screen icon serves every machine, so the
   * page needs a way back to the machine list from a live session; the command
   * routes to the page shim (the fifth router), not to any local host (spec
   * remote/remote-machine.md「机器列表与切换」场景 5). It lives in the menu, not
   * in the header, because changing machines is a low-frequency action.
   */
  onSwitchMachine?: () => void;
  /**
   * Remote Web page (the fifth host) only: the Web Push notification switch
   * (spec remote-control「锁屏也能知道」场景 6/7). Present ⇒ the more menu
   * renders 通知 entry; absent (the four local hosts) ⇒ it does not. The page
   * is the only host that can hold a browser subscription, so there is nothing
   * for the others to switch.
   */
  pushNotifications?: PushNotificationControl;
  // Desktop host: the more button + menu live in DesktopSidebar instead.
  hideMoreButton?: boolean;
  /** Open the history popup without the header button — `/resume` routes
   *  through the same list in the same scope (plugin hosts). */
  sessionListOpen?: boolean;
  onSessionListClose?: () => void;
  // Desktop host: conversation-level panel expand/collapse control.
  panelToggle?: HeaderToggleProps;
  // Desktop host: show/hide the session rail. 这是它**唯一**的入口：不在列里
  // （列一收起按钮就跟着没了），也不在设置页（同一个开关两个入口，用户第一反应
  // 是「这两颗什么关系」；同族的右侧面板也只在顶栏有开合，设置页没有复本）。
  railToggle?: HeaderToggleProps;
  /** Optional slot at the header's left edge (desktop sidebar expand button). */
  leading?: React.ReactNode;
  /** macOS hidden-titlebar (desktop + sidebar collapsed): reserve the leftmost
   *  ~76px for the system traffic lights and make that band a window drag
   *  region (spec「macOS 隐藏标题栏」场景 3). */
  macTrafficSpacer?: boolean;
  /**
   * macOS hidden-titlebar + 对话区只有一个分屏：整条顶栏即窗口拖拽区
   * （spec「macOS 隐藏标题栏」场景 9）。多个分屏时不传——那时顶栏是分屏重排的
   * 拖拽手柄，两种手势互斥（Electron 的 app-region drag 会吞掉指针事件，
   * 与 HTML5 draggable 不能共存），按分屏数量二选一。
   */
  windowDrag?: boolean;
  /** Extra actions at the right edge of the button row (desktop pane close). */
  headerActions?: React.ReactNode;
  /**
   * Rename the current session in place (spec session-management.md「会话重命名入
   * 口：CLI 与插件端」场景 7/8): 点击头部标题即就地编辑，Enter/blur 保存，
   * Esc 回滚。三端共用头部，因此三端一起获得该入口。缺省时不提供就地编辑。
   */
  onRenameSession?: RenameSessionHandler;
}

// Matches wave-agent-sdk's QueuedMessage type
export interface QueuedMessage {
  id?: string;
  type?: "message" | "bang";
  content: string;
  images?: Array<{ path: string; mimeType: string }>;
  longTextMap?: Record<string, string>;
  // Legacy alias for backward compat
  text?: string;
}

export interface QueuedMessageListProps {
  queuedMessages: QueuedMessage[];
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  onEdit: (id: string) => void;
  onSend: (id: string) => void;
  onDelete: (id: string) => void;
  editingQueuedId: string | null;
  vscode: VsCodeApi;
}

// Chat state management
export interface ChatState {
  messages: Message[];
  tasks: Task[];
  backgroundTasks: BackgroundTaskSummary[];
  workflowRuns: SerializableWorkflowRun[];
  isTaskListCollapsed: boolean;
  isQueueCollapsed: boolean;
  editingQueuedId: string | null;
  isStreaming: boolean;
  // Compaction in progress — shows the temporary 「正在压缩对话」 block (the
  // thinking-block shape) at the end of the message list until the real compact
  // block lands.
  isCompacting: boolean;
  // Session restore in progress (desktop): the pane switched optimistically to
  // the target session and shows the sweep loading animation over the message
  // + input area while the host connects and replays the transcript.
  isRestoring: boolean;
  /**
   * 加载态下方那一行进度文案（spec ui/stdio-transport.md「首次启动的进度文案」）。
   * `null` = 没有阶段在进行（或这次启动的每一步都太快、全部低于显示阈值）。
   * 由宿主推 `loadingStage` 决定，webview 只显示、不拼装。
   */
  loadingStage: string | null;
  isCommandRunning: boolean;
  shouldClearInput: boolean;
  sessions: SessionMetadata[];
  currentSession?: SessionMetadata;
  sessionsLoading: boolean;
  pendingConfirmations: ConfirmationRequest[];
  /**
   * 会话列表的状态标记（远控 Web 页是唯一消费者；其余宿主各有自己的会话行呈现）。
   * 每次重新对齐（冷启动 / 切会话 / 重连 / 重挂 / 回前台）都按当前值重读——它与
   * `pendingConfirmations` 是同一条口径下的两件事：**弹哪张卡是会话级的**（只弹
   * 当前这条会话的），**标记是进程级的**（每条对话一行，见 spec remote/remote-web.md
   * 「待确认只在它自己的对话里弹，对话状态在会话列表标出来」）。
   */
  sessionStatus: SessionListStatus;
  /**
   * 这台机器上最近打开过的工作目录（远控 Web 页「新建会话」弹窗用；其余宿主
   * 不读它）。来自宿主的 `getRecentWorkdirs`（`~/.wave/recent-workdirs.json`），
   * MRU 顺序——**跟机器走**，不是页面自己记的：会话全删光之后，它是新建会话时
   * 唯一还记得旧目录的来源（spec core/recent-workdirs.md）。
   */
  recentWorkdirs: string[];
  queuedMessages: QueuedMessage[];
  // Auth state
  isAuthenticated: boolean;
  /**
   * 凭据形态（spec desktop/desktop-account.md「账户卡片 · 认证方式」）：
   * sso / gateway / none 三态，由宿主按 SDK `resolveGatewayConfig` 的同一套优先级
   * 算出后下发。**webview 不得自己读配置或 env 推断**（组织托管 / 远端下发 / OS
   * 环境变量三层只有会话进程看得全）。
   *
   * 缺席 = 旧版宿主（尚未接线）：消费方一律走 `resolveCredentialKind` /
   * `hasUsableCredential`（`../utils/credential`）回落到 `isAuthenticated`，
   * 不要直接读这个字段判「能不能用」。
   */
  credential?: AccountCredential;
  // Whether the initial state (incl. auth status) has been received from the
  // backend. The welcome page is withheld until this is true so the login CTA
  // doesn't flash for logged-in users before setInitialState arrives.
  initialized: boolean;
  // 本条视图的权威快照（setInitialState）是否已落地。`initialized` 会被
  // authStatusResponse 提前置真（宿主 pushInitialState 先发认证再发快照），此后
  // 到 setInitialState 之前是一个「输入区已挂载、状态还是空的」的窗口——预填提示词
  // 在这个窗口里写进输入框，会被紧随其后的快照按 inputContent 重置成空（线上缺陷：
  // 设置页「新增钩子」跳回会话首屏看不到预填文本，切走再切回才有）。所以只能拿
  // 这个只在 SET_INITIAL_STATE 里翻转的标记当「输入框可安全写入」的判据。
  initialStateReceived: boolean;
  // Agent working directory, used to render tool file paths as relative.
  workdir?: string;
  // Dialog state
  activeDialog:
    | "status"
    | "context"
    | "tasks"
    // 远控 Web 页顶栏「新建对话」重绑的弹窗（initialize 建新会话，非 clearChat）。
    | "remoteNewSession"
    | null;
  configurationData?: ConfigurationData;
  configurationError?: string;
  // Project-scoped settings (read from .wave/settings.json merged config via
  // stdio RPC). Holds the merged enabledPlugins map for the 项目设置 view.
  projectSettings?: { enabledPlugins: Record<string, boolean> };
  // Mirror of the last accepted projectSettings reply: the value plus the
  // workdir it belongs to (host 归属键原样带回；键控快照在 SessionUiStore)。
  // The 项目设置 view keys the cached toggle state to this directory so
  // switching sessions/projects forces a fresh read instead of showing
  // another project's state.
  projectSettingsWorkdir?: string;
  // Permission mode state
  permissionMode?: PermissionMode;
  // Attached images state
  attachedImages?: AttachedImage[];
  // Input state
  inputContent?: string;
  // Selection state
  selection?: SelectionInfo;
}

export interface ConfirmationRequest {
  confirmationId: string;
  toolName: string;
  confirmationType: string;
  toolInput?: Record<string, unknown>;
  planContent?: string;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  permissionMode?: PermissionMode;
  warning?: string;
  /**
   * Absolute path of the directory holding an out-of-Safe-Zone target
   * (Edit/Write only). When present the dialog offers adding it to the
   * session Safe Zone.
   */
  outsideSafeZoneDirectory?: string;
  /**
   * Write 覆盖已有文件时的原文（SDK 在弹卡前读好带下来）。确认卡显示真实差异
   * 靠它 —— 工具还没执行，`structuredPatch` 还不存在。新建文件时没有。
   */
  oldContent?: string;
}

export interface ConfirmationDecision {
  behavior: "allow" | "deny";
  newPermissionMode?: string;
  newPermissionRule?: string;
  newAdditionalDirectory?: string;
  message?: string;
}

/**
 * 会话列表的状态标记（远控 Web 页专用，spec remote/remote-web.md「待确认只在它
 * 自己的对话里弹，对话状态在会话列表标出来」）：哪些对话在等确认、哪些正在生成、
 * 哪些前台空着但后台还有活在跑。
 * 三个 id 集合分别来自宿主的两次重读（`waiting` 来自 `listPendingPermissions`，
 * `running` 与 `background` 同出 `listDaemonSessions`），不是每会话元数据上的
 * 字段——它们描述的是「进程级事实」，而不是某条会话自己的属性。
 */
export interface SessionListStatus {
  /** 有待确认请求的会话 id（含当前会话；列表对每条都渲染，2026-12-16 起）。 */
  waiting: string[];
  /** 正在生成的会话 id（含当前会话）。 */
  running: string[];
  /** 前台空闲、但还有后台任务在跑的会话 id（同一份注册表读出来的，见「有后台任务
   *  在跑」那条标记）。缺席 = 宿主不说。 */
  background?: string[];
  /** 建在 linked worktree 里的会话 id：删除确认卡据此说工作树那段警告、把按钮写成
   *  「删除会话与工作树」。改动计数不在这里——那是按需现读的。缺席 = 宿主不说 = 按
   *  「不是 worktree」处理（旧宿主的行为）。 */
  worktrees?: string[];
}

export interface ConfirmationDialogProps {
  confirmation: ConfirmationRequest;
  onConfirm: (confirmationId: string, decision?: ConfirmationDecision) => void;
  onReject: (confirmationId: string) => void;
}

// Configuration management types

/**
 * 用户偏好配置（设置页载荷）。**只含落 `~/.wave/settings.json` 的偏好键**：
 * **对话模型**经底栏模型选择器走宿主 RPC，不在这个信封里；补全模型
 * （`completionModel`）是配置文件里的用户偏好键，故在这个信封里——它的候选清单
 * 才复用对话模型的 `getConfiguredModels`（spec ui/code-completion.md 故事 4）。
 */
export interface ConfigurationData {
  /** Preferred language for agent communication */
  language?: string;
  /** Per-model input context window in K tokens (e.g. 200 = 200K), 16–1000 */
  contextLength?: number;
  /** Whether auto-memory extraction is enabled */
  autoMemoryEnabled?: boolean;
  /** Auto-memory extraction turn frequency, 1–100 */
  autoMemoryFrequency?: number;
  /**
   * 行内补全使用的模型（settings.json 顶层 `completionModel`）。未设置时回退到
   * 快速模型（spec ui/code-completion.md 故事 4 场景 1）；下拉的未设置态用显式项
   * 「未设置（跟随快速模型）」表达。
   */
  completionModel?: string;
  /** 是否启用行内补全（settings.json 顶层 `completionEnabled`，缺省为开）。 */
  completionEnabled?: boolean;
  /**
   * 是否启用下一步编辑建议（settings.json 顶层 `nextEditEnabled`，缺省为**关**；
   * 它会改写用户已写下的代码，故先关闭、由用户显式开启）。
   */
  nextEditEnabled?: boolean;
  /**
   * 是否启用企业知识库（settings.json 顶层 `enableKnowledgeBase`，缺省为**关**；
   * 开启后 AI 可用三个检索工具回答本企业文档，spec core/agent-config.md
   * 「企业知识库开关」）。
   */
  enableKnowledgeBase?: boolean;
  /**
   * 是否把七个核心工具（`Read` / `Glob` / `Grep` / `Bash` / `PowerShell` /
   * `Write` / `Edit`）收进 REPL（Code Mode）的脚本（settings.json 顶层
   * `enableReplCoreTools`，缺省为**开**）。总开关 `enableRepl` 不进设置页
   * （spec core/repl-tool.md 边界说明「设置页只露二级开关」）。
   */
  enableReplCoreTools?: boolean;
  /**
   * 默认视图档位（settings.json 顶层 `viewMode`，缺省 `"focus"`）：`"verbose"`
   * 才是完整转录。这是**持久默认**——`/focus` 命令改的是当前会话的临时覆盖、
   * 不落盘（spec ui/focus-view.md 场景 1 的两层模型）。
   */
  viewMode?: ViewMode;
  /**
   * 每个用户偏好键的来源层：用户级 `~/.wave/settings.json` 是用户偏好的**落点**，
   * 但生效值可能来自更高层（`remote` = 企业下发的组织配置，`env` = 机器环境变量）。
   * 设置为 `remote` 的键，设置页显示生效值 + 置灰 + 「由组织配置管理」；`env` 与
   * `user` 仍可编辑；`default` = 谁都没提供（显示「未设置」态）。
   */
  preferenceSources?: Partial<Record<UserPreferenceKey, UserPreferenceSource>>;
}

// Plugin related types
export interface PluginInfo {
  id: string;
  name: string;
  description?: string;
  version?: string;
  /** 市场检出目录内该插件的清单版本（spec ecosystem/plugin A-010）：来源为独立
   *  Git 仓库等无法就地读取清单时不展示。 */
  latestVersion?: string;
  enabled?: boolean;
  installed?: boolean;
  marketplace?: string;
  /** 当前工程里的安装作用域（宿主按当前 workdir 推导；未在当前工程启用时缺失，
   *  UI 显示「未知」）。 */
  scope?: PluginScope;
  /** 该插件由组织的托管配置下发（spec ecosystem/plugin A-024）：行内作用域显示
   *  「托管」、卸载入口不可用。判据只看下发值，本机不落标记。
   *  注意它**不等于**「启停按钮不可点」——auto_install 档装好后成员仍可自行停用，
   *  那种情况 managed 为 true 而 locked 为空。 */
  managed?: boolean;
  /** 组织钉死了启用状态（托管 required 档）：启停按钮置灰，悬浮给出原因。
   *  与 managed 分开下发，是为了让「组织在管」和「不许改」成为两件事。 */
  locked?: boolean;
}

/** 已注册插件市场（宿主 listMarketplaces 下发的 KnownMarketplace 子集：设置页
 *  只需名称与内置标记——`name` 既是内部标识也是 UI 展示文案，设置页不展示/编辑
 *  来源地址）。 */
export interface MarketplaceInfo {
  name: string;
  /** 宿主 KnownMarketplace.isBuiltin：内置官方市场（「管理插件市场」弹窗里该行只标
   *  「官方」、不提供移除，spec ecosystem/plugin 场景 16）。旧宿主可不带。 */
  isBuiltin?: boolean;
}

export type PluginScope = "user" | "project" | "local";

export interface SelectionInfo {
  filePath: string;
  fileName: string;
  startLine: number;
  endLine: number;
  lineCount: number;
  selectedText: string;
  isEmpty: boolean;
}

/**
 * Props for the status info dialog component
 */
export interface StatusDialogProps {
  onClose: () => void;
}

/**
 * Props for the `/context` panel. `busy` = the agent is mid-turn right now: the
 * numbers on screen are then necessarily stale, and the footer says so instead
 * of offering "send a message to refresh".
 */
export interface ContextDialogProps extends StatusDialogProps {
  busy?: boolean;
}

/**
 * 后台任务面上的一次性定位请求（桌面端面板 tab 与插件端 / 远控页的对话框共用）。
 * 带 `taskId` 直接进那条任务的详情；`{ list: true }` 是「回到列表」—— 信息栏卡底
 * 那行「N 个已完成」用它，点下去不该停在用户上次看的那条详情里。
 */
export type BackgroundTasksFocus = { taskId: string } | { list: true };

export interface BackgroundTaskManagerProps {
  onClose: () => void;
  /** 打开时直接进入这个任务的详情（工具行入口），或回到列表；任务不在列表里则停在列表。 */
  focus?: BackgroundTasksFocus | null;
  /** 定位已应用：上层把请求清掉，避免下次挂载又跳一次。 */
  onFocusConsumed?: () => void;
}

export type ChatAction =
  | { type: "SET_MESSAGES"; payload: Message[] }
  | {
      // 上翻取更早：把一页更早的消息接在列表前面（不是替换）。id 会去重——
      // 页与页之间可能重叠一条（锚点是排他的，但压缩重建保留轮次会让同 id 出现
      // 两次），重复的那条只留一份。
      type: "PREPEND_MESSAGES";
      payload: Message[];
    }
  | { type: "SET_TASKS"; payload: Task[] }
  | { type: "SET_BACKGROUND_TASKS"; payload: BackgroundTaskSummary[] }
  | { type: "SET_WORKFLOW_RUNS"; payload: SerializableWorkflowRun[] }
  | { type: "TOGGLE_TASK_LIST_COLLAPSE" }
  | { type: "SET_TASK_LIST_COLLAPSED"; payload: boolean }
  | { type: "TOGGLE_QUEUE_COLLAPSE" }
  | { type: "START_STREAMING" }
  | { type: "END_STREAMING" }
  | { type: "SET_COMPACTING"; payload: boolean }
  | {
      /** 首次启动 / 恢复的进度文案；`null` 清空（阶段流结束，加载态可能还在）。 */
      type: "SET_LOADING_STAGE";
      payload: string | null;
    }
  | { type: "INPUT_CLEARED" }
  | { type: "SET_SESSIONS"; payload: SessionMetadata[] }
  | { type: "SET_SESSION_STATUS"; payload: SessionListStatus }
  | { type: "SET_RECENT_WORKDIRS"; payload: string[] }
  | { type: "SET_CURRENT_SESSION"; payload: SessionMetadata | undefined }
  | {
      /** 会话自定义标题（乐观更新 + 失败回滚，spec session-management.md「会话
       *  自定义标题（重命名）」）：按 sessionId 改写 sessions 列表里对应条目，
       *  并在当前会话匹配时一并更新 currentSession。 */
      type: "RENAME_SESSION";
      payload: { sessionId: string; title: string };
    }
  | { type: "SET_SESSIONS_LOADING"; payload: boolean }
  | { type: "SHOW_CONFIRMATION"; payload: ConfirmationRequest }
  | { type: "HIDE_CONFIRMATION"; payload: string }
  | {
      type: "SHOW_DIALOG";
      payload: {
        // Derived from the state field it writes — the two were separate literal
        // lists until it bit (a new dialog type compiled here but not there).
        type: NonNullable<ChatState["activeDialog"]>;
      };
    }
  | { type: "HIDE_DIALOG" }
  | { type: "SET_AUTHENTICATED"; payload: boolean }
  /** 凭据形态更新（authStatusResponse 携带）。与 SET_AUTHENTICATED 分开：登录态
   *  布尔与凭据形态都来自同一次查询，但网关形态下 isAuthenticated 恒为 false，
   *  拿它当「形态变了」的触发条件会漏更新。 */
  | { type: "SET_CREDENTIAL"; payload: AccountCredential | undefined }
  | { type: "SET_CONFIGURATION_ERROR"; payload: string | undefined }
  | { type: "SET_CONFIGURATION_DATA"; payload: ConfigurationData }
  | {
      type: "SET_PROJECT_SETTINGS";
      payload: {
        enabledPlugins: Record<string, boolean>;
        /** Workdir the reply was read for (stamped by the caller) */
        workdir?: string;
      };
    }
  | { type: "UPDATE_SELECTION"; payload: SelectionInfo | undefined }
  | { type: "SET_PERMISSION_MODE"; payload: PermissionMode }
  | { type: "SET_COMMAND_RUNNING"; payload: boolean }
  | { type: "SET_WORKDIR"; payload: string }
  | { type: "SET_QUEUED_MESSAGES"; payload: QueuedMessage[] }
  | { type: "SET_EDITING_QUEUED_ID"; payload: string | null }
  | {
      type: "SET_INITIAL_STATE";
      payload: {
        messages: Message[];
        /** 「这次没有列表可给」：宿主拉不到消息（恢复还在路上 / 现取失败），
         *  这份快照只更新其余字段，保留 webview 手里那份列表（绝不推空列表 ——
         *  那会被读成「这条会话没了」）。切会话 / 新建会话 / 恢复完成必须为假：
         *  那些场景 webview 的列表本来就不对，必须靠 `messages` 覆盖。 */
        keepMessages?: boolean;
        tasks?: Task[];
        isStreaming: boolean;
        isCommandRunning?: boolean;
        isCompacting?: boolean;
        isRestoring?: boolean;
        isTaskListCollapsed?: boolean;
        sessions: SessionMetadata[];
        currentSession?: SessionMetadata;
        configurationData: ConfigurationData;
        pendingConfirmations: ConfirmationRequest[];
        /** 会话列表的两类标记（冷启动快照里一起给全，见 `ChatState.sessionStatus`）。
         *  缺席 = 该宿主没有这两组数据（或那份快照早于本字段），此时保留现值而不是
         *  清成空集——宁可按上一份标记多标一会儿，也不给出一个比事实更安静的画面。 */
        sessionStatus?: SessionListStatus;
        selection?: SelectionInfo;
        inputContent?: string;
        permissionMode?: PermissionMode;
        attachedImages?: AttachedImage[];
        queuedMessages?: QueuedMessage[];
        isAuthenticated?: boolean;
        /** 凭据形态，与 isAuthenticated 同源同一次查询（缺席 = 旧宿主）。 */
        credential?: AccountCredential;
        workdir?: string;
        backgroundTasks?: BackgroundTaskSummary[];
        workflowRuns?: SerializableWorkflowRun[];
      };
    }
  // Incremental update actions for streaming optimization
  | { type: "APPEND_MESSAGE"; payload: Message }
  | { type: "REMOVE_MESSAGE"; payload: { messageId: string } }
  | {
      /** rewind：把列表截断到 `messageId` **最后一次出现之前**。与服务端同一条
       *  规则（压缩后同 id 会重复出现，用户看到的是最后一次那份），因此两边本地
       *  各自切完的结果一致。锚点不在列表里时 no-op —— 等宿主的下一次快照。 */
      type: "TRUNCATE_MESSAGES";
      payload: { messageId: string };
    }
  | {
      /** 宿主把**被回滚那条消息自己的草稿**交回来（`rewindResult.inputContent`）。
       *  桌面端与 IDE 端的草稿本来就在宿主手里、随下一次快照回放，用不到这条；
       *  远控页没有宿主草稿通道（shim 对 `updateInputContent` 是本地应答），所以
       *  只能随回执带回。落进 `state.inputContent` 后由 `MessageInput` 按
       *  `renderDraftContent` 把引用标记还原成标签并聚焦（spec
       *  commands/rewind-command.md 场景 9）。 */
      type: "SET_INPUT_CONTENT";
      payload: { content: string };
    }
  | {
      type: "UPDATE_STREAMING_CONTENT";
      payload: { messageId: string; chunk: string; stage: "streaming" | "end" };
    }
  | {
      type: "UPDATE_STREAMING_REASONING";
      payload: { messageId: string; chunk: string; stage: "streaming" | "end" };
    }
  | { type: "UPDATE_TOOL_BLOCK"; payload: ToolBlockUpdateCallbackParams }
  | {
      type: "APPEND_NOTICE_BLOCK";
      payload: { level: NoticeBlock["level"]; content: string };
    };
