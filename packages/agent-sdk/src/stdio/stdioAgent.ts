/**
 * StdioAgent — host-side typed wrapper around a JSON-RPC client that mirrors
 * the Agent API (shared by the VS Code extension and the desktop app).
 *
 * In the single-shared-process architecture, all sessions share one transport
 * client. The NotificationRouter dispatches incoming notifications to the
 * appropriate StdioAgent via `handleNotification()`. The agent no longer
 * subscribes directly to the client.
 *
 * All session-scoped requests carry `this.sessionId` on the JSON-RPC envelope
 * so the server can route them to the right Agent.
 *
 * `destroy()` only unregisters from the router and sends the destroy request;
 * it does NOT dispose the shared client.
 *
 * The client dependency is the structural `RpcClient` surface (request/notify/
 * onNotification) so both hosts keep their own transports: vscode's
 * `StdioClient` (spawn + hostLog) and desktop's `JsonRpcClient` subclasses
 * (StdioClient / SocketClient).
 */

import type {
  Message,
  NoticeLevel,
  NoticeScope,
  Task,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  QueuedMessage,
  McpServerStatus,
  PermissionMode,
  PermissionDecision,
  ToolPermissionContext,
  ToolBlockUpdateCallbackParams,
  SlashCommandInfo,
  HostSurface,
  McpServerConfig,
  SubagentConfiguration,
  SkillMetadata,
  ContextBreakdown,
  ContextUsage,
  RemoteControlSnapshot,
  ConfiguredModel,
  ServerNotificationMethod,
  CompletionSnippet,
  NextEditExcerpt,
  NextEditHistoryEntry,
  NextEditRegion,
  NextEditSuggestion,
  MessageWindow,
  MessageWindowResult,
  MessageThreadSummary,
  TranscriptOutlineEntry,
  TranscriptExportArchive,
  UserImage,
  ModBandRenderResult,
  ModPanelEventPayload,
  ModPanelEventResult,
  ModPanelRenderResult,
  ModPaneLayout,
  ModPaneViewPayload,
  ModSurfaceMetrics,
  ModPanelUpdatePayload,
  ModPromptFillRequest,
  ModPromptReadRequest,
  ModPromptSuggestRequest,
  ModCopyRequest,
  ModNoticePayload,
  ModStatusPayload,
  ModSessionUsage,
  ModToastPayload,
} from "../types/index.js";
import type { BtwAskOptions, BtwHistoryTurn } from "../types/btw.js";
import type { RpcClient } from "./rpcClient.js";
import type { NotificationRouter } from "./notificationRouter.js";
import type { HostEntrypoint } from "../constants/telemetry.js";

// ── Params / Results ─────────────────────────────────────────────

export interface InitializeParams {
  workdir?: string;
  restoreSessionId?: string;
  apiKey?: string;
  baseURL?: string;
  serverUrl?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
  permissionMode?: PermissionMode;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  pluginDirs?: string[];
  mcpServers?: Record<string, McpServerConfig>;
  worktreeName?: string;
  isNewWorktree?: boolean;
  /**
   * Which host this session belongs to → the `app.entrypoint` attribute
   * (docs/specs/enterprise/opentelemetry.md「宿主入口标识」). Declared by the
   * host that spawns this process; omitted, records simply carry no entrypoint.
   */
  entrypoint?: HostEntrypoint;
}

export interface InitializeResult {
  sessionId: string;
  /**
   * Where the session is *now*. A re-attached session that bash-`cd`'d inside a
   * turn reports the drifted directory here — correct for "the directory the
   * user is looking at", wrong for anything that means "this conversation's
   * project" (use `sessionCwd` for that).
   */
  currentWorkdir: string;
  /**
   * The session's stable root: the cwd it was created in (the worktree path for
   * a worktree session). Set on every reply; hosts must prefer it over
   * `currentWorkdir` whenever the value keys something durable (session
   * grouping, project-scoped config, `@file` scope) — see StdioAgent.sessionCwd.
   */
  sessionCwd?: string;
  /**
   * The working tree the session works in right now — the same value as
   * `sessionCwd` until the session relocates into (or out of) a worktree via
   * EnterWorktree / ExitWorktree. Diff panel, file-panel tree root and `@file`
   * search read this; identity reads `sessionCwd`.
   */
  workspaceRoot?: string;
  /**
   * The main repository root, present only when `sessionCwd` is itself a linked
   * git worktree — the same derivation `listDaemonSessions` reports per row. A
   * worktree conversation belongs to the repo it was forked from, so this wins
   * over `sessionCwd` as a grouping key.
   */
  repoRoot?: string;
  /**
   * The worktree this session was created in, when it was: what a host needs to
   * remove the checkout and its branch later. Present only for worktree
   * sessions — same derivation and same fields as `listDaemonSessions` rows.
   *
   * `branch` is the branch the worktree was **created** on (what removal may
   * delete), not the worktree's current HEAD — an in-session `git checkout`
   * moves that to a branch the user owns. It is absent for a hook-based
   * worktree, whose removal belongs to the `WorktreeRemove` hook.
   */
  worktree?: {
    path: string;
    branch?: string;
    repoRoot: string;
    hookBased?: boolean;
  };
  permissionMode: PermissionMode;
  latestTotalTokens: number;
}

/**
 * Session-level overrides only. 用户偏好（语言 / 上下文长度 / 自动记忆开关与频率）
 * **不得**经本层下发——它们写用户级 `~/.wave/settings.json` 并由实时重载生效；
 * 覆盖层优先级高于 settings.json，会把实时值永久遮蔽（docs/specs/core/agent-config.md
 * 「分层职责」）。
 */
export interface UpdateConfigParams {
  apiKey?: string;
  baseURL?: string;
  serverUrl?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
}

// ── Callbacks (mirror AgentCallbacks) ────────────────────────────

export interface StdioAgentCallbacks {
  onUserMessageAdded?: (message: Message) => void;
  onAssistantMessageAdded?: (message: Message) => void;
  /**
   * A message the host already rendered must be dropped from its view: the
   * streamed attempt it came from failed mid-body and was re-issued without
   * streaming (spec: 流式响应正文中途断连时降级为非流式重发).
   */
  onAssistantMessageDiscarded?: (messageId: string) => void;
  onAssistantContentUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onAssistantReasoningUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onToolBlockUpdated?: (params: ToolBlockUpdateCallbackParams) => void;
  /**
   * A line for the human, never for the model — an error (`level: "error"`)
   * or a hook's status narration (`level: "info"`). `scope` tells the two
   * kinds of error apart: `"turn"` = the error that ended the turn; absent or
   * `"event"` = a non-blocking error the turn continued past (a hook that
   * failed, a compaction that failed). Absent when the CLI sent none.
   *
   * Two caveats on `scope: "turn"`. (a) It is set when the error terminated
   * the AI inner loop — a Stop hook's block may ask the loop to continue, so
   * the turn might not be over yet, and if the continuation succeeds the host
   * still receives this turn-scoped error notice (the conservative direction,
   * on purpose). (b) A user abort (AbortError) ends the turn but is not a
   * failure: its notice carries no `scope`. It also arrives after
   * `abortMessage()` has already dispatched the next queued message, so a
   * host must not attribute it to a turn.
   */
  onNoticeAdded?: (notice: {
    level: NoticeLevel;
    content: string;
    scope?: NoticeScope;
  }) => void;
  /**
   * `message` is the compact message the CLI appended to its display stream;
   * hosts append it incrementally instead of pulling the full list. Absent
   * when talking to a CLI that predates the field — the host then falls back
   * to `getMessages`.
   */
  onCompactBlockAdded?: (content: string, message?: Message) => void;
  onCompactionStateChange?: (isCompacting: boolean) => void;
  /** Delta of newly produced compaction text — hosts append it to the tail
   * they render, and its size is independent of the already-streamed length
   * (spec: ui/stdio-transport.md「流式通知纯增量负载」场景 7). */
  onCompactionContentUpdate?: (content: string) => void;
  /** Full plan-file content after the model writes it (spec: 计划文件更新后刷新计划面板). */
  onPlanFileUpdated?: (content: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  /** 上下文用量（percent + 同一份快照里的 tokens/window，见 `ContextUsage`）。 */
  onContextUsage?: (usage: ContextUsage) => void;
  /** 额度响应头（`x-codechat-quota-*`，每次模型调用都带），原样透传、不解析
   *  （spec: docs/specs/desktop/desktop-account.md「额度响应头」）。 */
  onQuotaHeaders?: (headers: Record<string, string>) => void;
  /**
   * A plugin mod panel's new snapshot (spec `ecosystem/plugin-mods.md`). Full
   * tree + monotonic `revision`; drop anything older than what is on screen.
   */
  onModPanelUpdate?: (payload: ModPanelUpdatePayload) => void;
  /**
   * A mod set or cleared its line under the composer (`$.ui.status`; spec
   * 状态带、状态行与提示). `text: null` clears.
   */
  onModStatus?: (payload: ModStatusPayload) => void;
  /** A mod asked for a transient notice (`$.ui.toast`). */
  onModToast?: (payload: ModToastPayload) => void;
  /**
   * A mod wants a draft in the composer (`$.prompt.fill`; spec
   * `ecosystem/plugin-mods.md`「把草稿填进输入框」). The host answers with the
   * `modPromptFillResult` RPC; no answer inside the limit reads as
   * `{ isFilled: false }`.
   */
  onModPromptFill?: (payload: ModPromptFillRequest) => void;
  /**
   * A mod wants to read the composer (`$.prompt.read`; spec「输入框里现在有什
   * 么」). The host answers with the `modPromptReadResult` RPC; no answer inside
   * the limit reads as an empty draft.
   */
  onModPromptRead?: (payload: ModPromptReadRequest) => void;
  /**
   * A mod wants ghost text above the composer (`$.prompt.suggest`; spec「输入框
   * 里的建议与焦点」). The host answers with the `modPromptSuggestResult` RPC; no
   * answer inside the limit reads as `{ isShown: false }`.
   */
  onModPromptSuggest?: (payload: ModPromptSuggestRequest) => void;
  /**
   * A mod wants text on the clipboard (`$.ui.copy`; spec「剪贴板」). The
   * host answers with the `modCopyResult` RPC.
   */
  onModCopy?: (payload: ModCopyRequest) => void;
  /** One line under a tool call (`$.ui.notice`; `text: null` removes it). */
  onModNotice?: (payload: ModNoticePayload) => void;
  onCommandRunningChange?: (running: boolean) => void;
  onQueuedMessagesChange?: (messages: QueuedMessage[]) => void;
  onTasksChange?: (tasks: Task[]) => void;
  onBackgroundTasksChange?: (tasks: BackgroundTaskSummary[]) => void;
  onSessionIdChange?: (sessionId: string) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onMcpServersChange?: (servers: McpServerStatus[]) => void;
  onWorkdirChange?: (workdir: string) => void;
  /**
   * The session's workspace moved (EnterWorktree / ExitWorktree like
   * `onWorkdirChange`, but never for a Bash `cd`) — the surfaces that show "the
   * project the user is looking at" follow this one.
   */
  onWorkspaceRootChange?: (workspaceRoot: string) => void;
  onNotificationMessageAdded?: (params: {
    taskId: string;
    taskType: string;
    status: string;
    summary: string;
    message?: Message;
  }) => void;
  onPermissionRequest?: (
    requestId: string,
    context: ToolPermissionContext,
  ) => void;
  /**
   * That request is no longer pending — somebody answered it (possibly another
   * client of the same process: the desktop window, the plugin, the phone) or
   * it went away with its session. The host drops whatever it is showing for
   * `requestId`; it must not answer again.
   */
  onPermissionResolved?: (requestId: string) => void;
  onBtwContent?: (params: {
    question: string;
    content: string;
    type: "thinking" | "content";
    /** Echoed back so the host can attribute the chunk to the turn that asked. */
    requestId?: string;
  }) => void;
}

// ── StdioAgent ───────────────────────────────────────────────────

/**
 * `AgentBridge.destroy` refuses (rather than racing) while a config-reload
 * rebuild owns the session: "Session X is being reconfigured (config reload in
 * progress), retry shortly". That window is bounded, so the request is worth
 * retrying — and the message is the only signal the refusal travels with.
 */
function isRetryableDestroyRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("is being reconfigured");
}

export class StdioAgent {
  // ── Cached state (synchronous access) ──
  public sessionId: string | undefined;
  public currentWorkdir: string | undefined;
  /**
   * Initialize-time cwd — the session's stable root. Unlike
   * `currentWorkdir` it is never overwritten by the workdirChange
   * notification (bash cd), so @file search and the /status workdir stay
   * anchored to the project root.
   *
   * Re-attaching a session that is still running elsewhere (a daemon session
   * left behind by another client or an earlier window) is the case the
   * distinction exists for: the process there may have `cd`'d away long ago, so
   * the reply carries the root separately instead of reusing its live cwd.
   */
  public sessionCwd: string | undefined;
  /**
   * The working tree the session works in right now: starts at `sessionCwd`
   * and follows the session's own relocations (EnterWorktree / ExitWorktree),
   * never a Bash `cd`. Surfaces that show "the project the user is looking at"
   * — diff panel, file-panel tree root, `@` file search — read this; durable
   * identity (sidebar grouping, project-scoped config, session files) keeps
   * reading `sessionCwd`.
   */
  public workspaceRoot: string | undefined;
  /**
   * The main repository root when `sessionCwd` is a linked git worktree, else
   * undefined. Grouping a worktree conversation under the repo it was forked
   * from must not depend on the host having an index entry for it — a session
   * picked off disk (`/resume`) has none.
   */
  public sessionRepoRoot: string | undefined;
  /**
   * The worktree this session was created in, as the engine derived it from the
   * session root. Hosts that keep their own worktree record (the desktop index)
   * use this as the fallback for a session they never created — a `/resume`
   * pick off disk — so deleting that session still removes its worktree.
   */
  public sessionWorktree: InitializeResult["worktree"] | undefined;
  public latestTotalTokens = 0;
  /**
   * Context-usage percentage reported with the most recent getMessages pull.
   * A host whose webview was re-created long after the last token change gets
   * no contextUsage notification, so it replays this on webviewReady instead.
   */
  public contextUsagePercent: number | undefined;
  public permissionMode: PermissionMode | undefined;
  /**
   * Totals for the thread behind this list (message count, first user body,
   * newest timestamp), refreshed on every `getMessages()` pull — the pulled
   * list itself cannot answer any of them, and it is discarded after the call.
   */
  public threadSummary: MessageThreadSummary | undefined;
  public queuedMessages: QueuedMessage[] = [];
  public tasks: Task[] = [];
  public backgroundTasks: BackgroundTaskSummary[] = [];
  public isStreaming = false;
  public isCommandRunning = false;
  public isCompacting = false;

  private client: RpcClient;
  private router: NotificationRouter;
  private callbacks: StdioAgentCallbacks;

  constructor(
    client: RpcClient,
    router: NotificationRouter,
    callbacks: StdioAgentCallbacks,
  ) {
    this.client = client;
    this.router = router;
    this.callbacks = callbacks;
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  async initialize(params: InitializeParams): Promise<InitializeResult> {
    const result = (await this.client.request(
      "initialize",
      params,
    )) as InitializeResult;
    this.sessionId = result.sessionId;
    this.currentWorkdir = result.currentWorkdir;
    // The reply's own root wins: a re-attached live session reports its current
    // (possibly cd-drifted) cwd as `currentWorkdir`, and only `sessionCwd`
    // can say which project the conversation belongs to.
    this.sessionCwd = result.sessionCwd ?? result.currentWorkdir;
    // Older daemons do not send `workspaceRoot`; the session root is then the
    // best available answer (same value they would report, minus worktree
    // relocations).
    this.workspaceRoot = result.workspaceRoot ?? this.sessionCwd;
    this.sessionRepoRoot = result.repoRoot;
    this.sessionWorktree = result.worktree;
    this.permissionMode = result.permissionMode;
    this.latestTotalTokens = result.latestTotalTokens;
    // A fresh session has no usage yet; don't let a previous session's
    // percentage survive into this agent.
    this.contextUsagePercent = undefined;
    // Register with the router so subsequent notifications are routed here
    this.router.register(this.sessionId, this);
    return result;
  }

  /**
   * Tear the session's agent down in the engine.
   *
   * "Best effort" only covers a peer that is already gone — then the agent (and
   * everything it spawned) died with it. A refusal from a *live* engine is a
   * different thing: `AgentBridge.destroy` refuses while a config-reload rebuild
   * owns the session, and every caller of this method has already dropped its
   * own reference to the agent (pool entry, router entry, sidebar index), so
   * accepting the refusal leaves a live agent — and its MCP process tree —
   * unreachable until the process exits (issue #2758; spec ecosystem/mcp.md
   * 边界情况「销毁请求被拒必须有兜底」). Retry across the rebuild window, then
   * throw so the host can log the leak instead of hiding it.
   */
  async destroy(): Promise<void> {
    if (this.sessionId) {
      this.router.unregister(this.sessionId);
    }
    // NOTE: do NOT dispose the shared client — other sessions may still use it
    const deadline = Date.now() + 10_000;
    let delay = 250;
    for (;;) {
      try {
        await this.client.request("destroy", undefined, this.sessionId);
        return;
      } catch (error) {
        if (!isRetryableDestroyRefusal(error)) {
          // Process may have already exited; best-effort
          return;
        }
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 2000);
      }
    }
  }

  async restoreSession(sessionId: string): Promise<void> {
    await this.client.request("restoreSession", { sessionId }, this.sessionId);
  }

  /**
   * Set this session's custom title (spec session-management.md「会话自定义标题
   * （重命名）」). The title is appended to the session's own JSONL file as a
   * reserved `custom-title` entry, so every host reading that file sees it.
   */
  async renameSession(title: string): Promise<void> {
    await this.client.request(
      "renameSession",
      {
        sessionId: this.sessionId,
        // The session file lives under the session root; a cwd drifted by `cd`
        // inside a turn must not address it (see sessionCwd).
        workdir: this.sessionCwd ?? this.currentWorkdir,
        title,
      },
      this.sessionId,
    );
  }

  async updateConfig(
    params: UpdateConfigParams,
  ): Promise<{ sessionId: string }> {
    const oldSessionId = this.sessionId;
    const result = (await this.client.request(
      "updateConfig",
      params,
      this.sessionId,
    )) as { sessionId: string };
    // If sessionId changed, re-register with the router
    if (oldSessionId && result.sessionId !== oldSessionId) {
      this.router.unregister(oldSessionId);
      this.sessionId = result.sessionId;
      this.router.register(this.sessionId, this);
      // Sync the host session state: the bridge may have downgraded to a
      // fresh session (session file missing on recreate). Without this the
      // host keeps the destroyed sessionId and every later request fails
      // with "Session not found".
      this.callbacks.onSessionIdChange?.(this.sessionId);
    }
    return result;
  }

  // ── Messages ──────────────────────────────────────────────────

  async sendMessage(
    text: string,
    images?: UserImage[],
    force?: boolean,
  ): Promise<void> {
    await this.client.request(
      "sendMessage",
      { text, images, force },
      this.sessionId,
    );
  }

  async bang(command: string): Promise<void> {
    await this.client.request("bang", { command }, this.sessionId);
  }

  /**
   * Interrupt the running turn. Queued input survives unless the caller asks
   * for it to be dropped too — hosts use `{ clearQueue: true, resumeQueue:
   * false }` for "this conversation is being replaced" paths (clear chat,
   * restore session, config rebuild), not for a plain Stop.
   */
  async abortMessage(options?: {
    clearQueue?: boolean;
    resumeQueue?: boolean;
  }): Promise<void> {
    await this.client.request("abortMessage", options, this.sessionId);
  }

  async clearMessages(): Promise<void> {
    await this.client.request("clearMessages", undefined, this.sessionId);
  }

  async compact(customInstructions?: string): Promise<void> {
    await this.client.request(
      "compact",
      { customInstructions },
      this.sessionId,
    );
  }

  /**
   * 「从这条消息 Fork」（spec ui/message-actions.md）：复制转录到该消息**所在
   * 那一轮结束**为止；不给切点就是从末尾派生，与 CLI 的 `/branch` 同一个操作。
   *
   * `mode` 决定派生之后当前这条会话怎么办（见 `Agent.branchSession`）：桌面端与
   * 远控页不传，由宿主按自己的会话承载能力决定；只有一条会话槽位的宿主显式传
   * `"interrupt"`。
   *
   * 返回新会话的 id 与标题；空对话、或 `"switch"` 档正在跑一轮时是 null。
   */
  async branchSession(
    upToMessageId?: string,
    mode?: "switch" | "interrupt" | "detach",
    /**
     * 派生会话的**会话起点**（`SessionWorkdir`）：宿主为它另建了一棵 worktree
     * 时传这个新目录，缺省则沿用本会话的会话起点（spec
     * `commands/branch-command.md`「派生不继承源会话的 worktree 归属」）。
     */
    workdir?: string,
  ): Promise<{ sessionId: string; title: string } | null> {
    return (await this.client.request(
      "branchSession",
      workdir === undefined
        ? { upToMessageId, mode }
        : { upToMessageId, mode, workdir },
      this.sessionId,
    )) as { sessionId: string; title: string } | null;
  }

  async rewindToMessage(messageId: string): Promise<{ inputContent: string }> {
    return (await this.client.request(
      "rewindToMessage",
      { messageId },
      this.sessionId,
    )) as { inputContent: string };
  }

  async askBtw(question: string, options?: BtwAskOptions): Promise<string> {
    const params: {
      question: string;
      history?: BtwHistoryTurn[];
      requestId?: string;
      segmentId?: string;
    } = { question };
    if (options?.history && options.history.length > 0) {
      params.history = options.history;
    }
    if (options?.requestId) params.requestId = options.requestId;
    if (options?.segmentId) params.segmentId = options.segmentId;
    return (await this.client.request(
      "askBtw",
      params,
      this.sessionId,
    )) as string;
  }

  /**
   * 丢弃一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景 6）：
   * 引擎侧释放该段冻结的父对话前缀，并中止仍在途的那一轮。关闭面板时调用；迟到
   * 的回包由界面按 `requestId` 丢弃。
   */
  async closeBtw(segmentId: string): Promise<void> {
    await this.client.request("closeBtw", { segmentId }, this.sessionId);
  }

  async removeQueuedMessage(index: number): Promise<void> {
    await this.client.request("deleteQueuedMessage", { index }, this.sessionId);
  }

  async updateQueuedMessageById(
    id: string,
    patch: {
      content?: string;
      images?: UserImage[];
      type?: "message" | "bang";
    },
  ): Promise<boolean> {
    const result = (await this.client.request(
      "updateQueuedMessage",
      { id, text: patch.content, images: patch.images },
      this.sessionId,
    )) as { ok: boolean };
    return result?.ok ?? false;
  }

  async removeQueuedMessageById(id: string): Promise<void> {
    await this.client.request(
      "deleteQueuedMessageById",
      { id },
      this.sessionId,
    );
  }

  /**
   * 取整份列表（= 最近一次压缩 + 它之后的消息）。**不留缓存**：这份数组只在
   * 调用方手里活一次（宿主推给渲染进程、导出读完即走），这之后宿主对消息内容
   * 零状态（spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候
   * 现取」）。
   *
   * 顺带刷新两项**状态**（不是消息内容，宿主可以留着）：`threadSummary`
   * （标题与统计）与 `contextUsagePercent`（用量环）。
   */
  async getMessages(): Promise<Message[]>;
  /**
   * 带参数取数（`since` 重连补差 / `before` + `limit` 按页往回翻）。回包是分页结
   * 果（`messages` / `hasMore` / `anchorLost`），上面那两项状态照样刷新——首屏那
   * 一页也走这条路，宿主拿标题与用量环只靠它。
   */
  async getMessages(window: MessageWindow): Promise<MessageWindowResult>;
  async getMessages(
    window?: MessageWindow,
  ): Promise<Message[] | MessageWindowResult> {
    const result = (await this.client.request(
      "getMessages",
      window,
      this.sessionId,
    )) as MessageWindowResult;
    if (result.threadSummary) {
      this.threadSummary = result.threadSummary;
    }
    // Assigned even when absent: a fresh session's first pull carries no usage,
    // and the host replays whatever is here on webviewReady — keeping the last
    // session's number would paint the ring with someone else's usage.
    this.contextUsagePercent = result.contextUsagePercent;
    return window ? result : result.messages;
  }

  /**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每条
   * 带文本用户消息的 id 与文本首段，按出现顺序。
   *
   * 与 `getMessages` 不同，它不刷新 `threadSummary` / `contextUsagePercent`——那两
   * 项状态属于消息取数，索引只回答「有哪些问句」。
   */
  async getTranscriptOutline(): Promise<TranscriptOutlineEntry[]> {
    return (await this.client.request(
      "getTranscriptOutline",
      undefined,
      this.sessionId,
    )) as TranscriptOutlineEntry[];
  }

  /**
   * `/export` for a host that writes an archive: the CLI child reads **its own**
   * session transcript (a remote session's lives on the remote disk, which the
   * desktop main process cannot open) and answers with the readable version,
   * the manifest and the raw transcript bytes.
   *
   * Unlike `Agent.exportTranscript()` (which returns the parsed thread for the
   * CLI's own text renderer), this crosses the wire — hence `Archive` in the
   * name: the caller gets the packed pieces, not the message list.
   */
  async exportTranscriptArchive(params: {
    appVersion?: string;
    platform?: string;
  }): Promise<TranscriptExportArchive> {
    return (await this.client.request(
      "exportTranscript",
      params,
      this.sessionId,
    )) as TranscriptExportArchive;
  }

  async listRewindCheckpoints(): Promise<{
    checkpoints: Array<{ id: string; content: string }>;
  }> {
    return (await this.client.request(
      "listRewindCheckpoints",
      undefined,
      this.sessionId,
    )) as { checkpoints: Array<{ id: string; content: string }> };
  }

  async getConfiguredModels(): Promise<{
    models: ConfiguredModel[];
    currentModel: string | undefined;
  }> {
    return (await this.client.request(
      "getConfiguredModels",
      undefined,
      this.sessionId,
    )) as { models: ConfiguredModel[]; currentModel: string | undefined };
  }

  async setModel(model: string): Promise<void> {
    await this.client.request("setModel", { model }, this.sessionId);
  }

  /**
   * Requests one inline (ghost-text) completion for a cursor context. Both
   * editor hosts call this directly instead of building their own model client:
   * the session owns the model configuration and the gateway credentials, and a
   * new request supersedes this session's previous one inside the CLI.
   */
  async getCompletion(params: {
    prefix: string;
    suffix: string;
    language?: string;
    filePath?: string;
    snippets?: CompletionSnippet[];
  }): Promise<{ text: string; model: string }> {
    return (await this.client.request(
      "getCompletion",
      params,
      this.sessionId,
    )) as { text: string; model: string };
  }

  /**
   * Requests one next-edit suggestion for the editor's current window
   * (spec ui/next-edit-suggestion.md). `suggestion: null` means "no change
   * suggested"; a suggestion with an empty `text` means "delete those lines".
   */
  async getNextEdit(params: {
    edits: NextEditHistoryEntry[];
    region: NextEditRegion;
    excerpt: NextEditExcerpt;
    language?: string;
    filePath?: string;
  }): Promise<{ suggestion: NextEditSuggestion | null; model: string }> {
    return (await this.client.request(
      "getNextEdit",
      params,
      this.sessionId,
    )) as { suggestion: NextEditSuggestion | null; model: string };
  }

  // ── Plugin mods ───────────────────────────────────────────────

  /**
   * 把面板里的一次交互交回给 mod（spec `ecosystem/plugin-mods.md`）。
   *
   * 宿主只负责运这一趟：mod 的代码与它的状态都在 CLI 进程里，宿主没有
   * 任何可以本地判断的东西。返回值只有 `ui.focus` 用得上 —— 插件接没接这一下
   * 方向键、接到哪个控件，surface 据此决定换焦点还是滚正文。
   */
  async sendModPanelEvent(
    payload: ModPanelEventPayload,
  ): Promise<Partial<ModPanelEventResult>> {
    return (await this.client.request(
      "modPanelEvent",
      payload,
      this.sessionId,
    )) as Partial<ModPanelEventResult>;
  }

  /**
   * 要一棵面板的树（spec「架构约束」：树由 surface 拉取）。
   *
   * surface 收到 `modPanelUpdate` 的 `stale` 后自己发起，宿主不缓存树 ——
   * 每一次请求都会真的跑一次 mod 的 `ui.render`。`layout` 是「这一端把它摆在哪」
   * （spec「在 IDE 插件里画」）：只有画它的那一端知道，所以随请求一起上来。
   */
  async renderModPanel(
    modId: string,
    paneId: string,
    layout: ModPaneLayout = {},
  ): Promise<ModPanelRenderResult> {
    return (await this.client.request(
      "modPanelRender",
      { modId, paneId, ...layout },
      this.sessionId,
    )) as ModPanelRenderResult;
  }

  /**
   * 要输入框上方那条带的树（spec「状态带、状态行与提示」）。
   *
   * 与 `renderModPanel` 同一条纪律：surface 自己发起、宿主不缓存，每次调用都
   * 真的跑一遍每个 mod 的 `ui.render`。
   */
  async renderModBand(
    metrics: ModSurfaceMetrics = {},
  ): Promise<ModBandRenderResult[]> {
    return (await this.client.request(
      "modBandRender",
      { ...metrics },
      this.sessionId,
    )) as ModBandRenderResult[];
  }

  /**
   * 输入框那行提示（spec「`PromptHint`：输入框那行提示」）。
   *
   * 第四个渲染站点、单实例：`props` 是这一端输入框的事实（有没有草稿、是不是正
   * 在跑），随请求一起上来；`metrics` 是它量到的版面。回空串就是「这行不显示」。
   */
  async renderModPromptHint(
    props: { isDraft?: boolean; isWorking?: boolean } = {},
    metrics: ModSurfaceMetrics = {},
  ): Promise<string> {
    return (await this.client.request(
      "modPromptHintRender",
      { ...props, ...metrics },
      this.sessionId,
    )) as string;
  }

  /**
   * 告诉引擎「这一端摊开的是哪个面板、键盘在哪个」（spec「面板的显示与焦点」）。
   *
   * `$.ui.panes()` 的 `isShown` / `isFocused` 就靠这条通道 —— 这两个是**这一端
   * 的事实**，只有 surface 知道。全量快照、不是增量：`null` 表示没显示任何面板 /
   * 键盘回到输入框。切换 tab、点进面板正文、`Esc` 把键盘交回输入框各报一次。
   */
  async setModPaneView(view: ModPaneViewPayload): Promise<void> {
    await this.client.request(
      "modPaneView",
      { shown: view.shown, focused: view.focused },
      this.sessionId,
    );
  }

  /** 当前所有 mod 面板的快照（宿主重连后补画面板用）。 */
  async getModPanels(): Promise<ModPanelUpdatePayload[]> {
    return (await this.client.request(
      "getModPanels",
      {},
      this.sessionId,
    )) as ModPanelUpdatePayload[];
  }

  /**
   * 回答一次 `$.prompt.fill`（spec「把草稿填进输入框」）。
   *
   * 收到 `modPromptFill` 通知后由宿主调用，告诉 CLI 那边的 mod 文本落没落地。
   * 会话已经不认这个 `requestId`（超时已作答）时什么也不会发生。
   */
  async resolveModPromptFill(
    requestId: string,
    filled: boolean,
  ): Promise<void> {
    await this.client.request(
      "modPromptFillResult",
      { requestId, filled },
      this.sessionId,
    );
  }

  /**
   * 回答一次 `$.prompt.suggest`（spec「输入框里的建议与焦点」）。
   *
   * 只有 surface 知道建议摆没摆上（输入框可能正忙、可能没挂上）。会话已经不
   * 认这个 `requestId`（超时已按 `{ isShown: false }` 作答）时什么也不会发生。
   */
  async resolveModPromptSuggest(
    requestId: string,
    isShown: boolean,
  ): Promise<void> {
    await this.client.request(
      "modPromptSuggestResult",
      { requestId, isShown },
      this.sessionId,
    );
  }

  /**
   * 用户在输入框里做完一次编辑（spec「输入框里的建议与焦点」）。
   *
   * 与其余几条反向：这次是**宿主先说话**，返回的是插件改写后的草稿。没有 mod
   * 注册这条钩子时，命中的是引擎自己的「应用这次编辑」，代价就是一趟 RPC。
   */
  async promptEdit(event: {
    key?: unknown;
    text: string;
    cursor: number;
    start: number;
    end: number;
    inputText: string;
  }): Promise<{ text: string; cursor: number }> {
    return (await this.client.request("promptEdit", event, this.sessionId)) as {
      text: string;
      cursor: number;
    };
  }

  /**
   * 回答一次 `$.prompt.read`（spec「输入框里现在有什么」）。
   *
   * 宿主得把输入框**此刻**的内容与光标位置报回来；会话已经不认这个
   * `requestId`（超时已按空草稿作答）时什么也不会发生。
   */
  async resolveModPromptRead(
    requestId: string,
    text: string,
    cursor: number,
  ): Promise<void> {
    await this.client.request(
      "modPromptReadResult",
      { requestId, text, cursor },
      this.sessionId,
    );
  }

  /**
   * 回答一次 `$.ui.copy`（spec「剪贴板」）。
   *
   * 写不进去也是答案：`isCopied: false` 带一句 `reason`（`no-clipboard` /
   * `refused`），mod 据此换一种交付方式，不当异常处理。
   */
  async resolveModCopy(
    requestId: string,
    isCopied: boolean,
    reason?: string,
  ): Promise<void> {
    await this.client.request(
      "modCopyResult",
      { requestId, isCopied, ...(reason ? { reason } : {}) },
      this.sessionId,
    );
  }

  // ── Permissions ───────────────────────────────────────────────

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.client.request("setPermissionMode", { mode }, this.sessionId);
  }

  /** Returns cached permission mode (updated via notification). */
  getPermissionMode(): PermissionMode | undefined {
    return this.permissionMode;
  }

  /**
   * Reads the session's current plan file (path + contents). Used by the
   * /plan command to display the plan when already in plan mode; the CLI side
   * awaits the path if it is still being generated after setPermissionMode.
   */
  async getPlanFile(): Promise<{
    path: string | null;
    content: string | null;
  }> {
    return (await this.client.request(
      "getPlanFile",
      undefined,
      this.sessionId,
    )) as { path: string | null; content: string | null };
  }

  sendPermissionResponse(
    requestId: string,
    decision: PermissionDecision,
  ): void {
    this.client.notify(
      "permissionResponse",
      { requestId, decision },
      this.sessionId,
    );
  }

  async getBackgroundTaskOutput(taskId: string): Promise<{
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null> {
    const result = (await this.client.request(
      "getBackgroundTaskOutput",
      { taskId },
      this.sessionId,
    )) as {
      output: {
        stdout: string;
        stderr: string;
        status: string;
        outputPath?: string;
        type: string;
        exitCode?: number;
      } | null;
    };
    return result.output;
  }

  async stopBackgroundTask(taskId: string): Promise<boolean> {
    const result = (await this.client.request(
      "stopBackgroundTask",
      { taskId },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async backgroundCurrentTask(): Promise<void> {
    await this.client.request(
      "backgroundCurrentTask",
      undefined,
      this.sessionId,
    );
  }

  async getWorkflowRuns(): Promise<SerializableWorkflowRun[]> {
    const result = (await this.client.request(
      "getWorkflowRuns",
      undefined,
      this.sessionId,
    )) as { runs: SerializableWorkflowRun[] };
    return result?.runs ?? [];
  }

  async stopWorkflowRun(runId: string): Promise<boolean> {
    const result = (await this.client.request(
      "stopWorkflowRun",
      { runId },
      this.sessionId,
    )) as { success: boolean };
    return result?.success ?? false;
  }

  /**
   * Tail of one agent's activity log (spec `multi-agent/workflow.md`
   * 「查看单个 agent 的执行详情」). Missing run/index/file answers with an empty
   * tail instead of an error.
   */
  async getWorkflowAgentActivity(
    runId: string,
    agentIndex: number,
  ): Promise<{ activity: string }> {
    const result = (await this.client.request(
      "getWorkflowAgentActivity",
      { runId, agentIndex },
      this.sessionId,
    )) as { activity?: string };
    return { activity: result?.activity ?? "" };
  }

  // ── Additional directories ────────────────────────────────────

  /**
   * Directories this session may read/write outside its workdir — the
   * `permissions.additionalDirectories` entries plus any granted for the
   * session only, deduplicated. Exactly what the system prompt lists and what
   * the Safe Zone check uses.
   */
  async getAdditionalDirectories(): Promise<string[]> {
    const result = (await this.client.request(
      "getAdditionalDirectories",
      undefined,
      this.sessionId,
    )) as { directories: string[] };
    return result.directories;
  }

  // ── MCP ───────────────────────────────────────────────────────

  async getMcpServers(): Promise<McpServerStatus[]> {
    const result = (await this.client.request(
      "getMcpServers",
      undefined,
      this.sessionId,
    )) as { servers: McpServerStatus[] };
    return result.servers;
  }

  async connectMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "connectMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async disconnectMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "disconnectMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  /**
   * Finish an MCP authorization with a pasted callback URL / code (see
   * `Agent.completeMcpAuthorization`).
   */
  async completeMcpAuthorization(
    serverName: string,
    value: string,
  ): Promise<{ ok: boolean; error?: string }> {
    return (await this.client.request(
      "completeMcpAuthorization",
      { serverName, value },
      this.sessionId,
    )) as { ok: boolean; error?: string };
  }

  /** Re-authenticate an MCP server (drop the refused token, then dial). */
  async reauthorizeMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "reauthorizeMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  /** Clear this machine's authentication for one MCP server. */
  async clearMcpAuthorization(serverName: string): Promise<{
    ok: boolean;
    revoked: boolean;
    kept: number;
    note?: string;
    error?: string;
  }> {
    return (await this.client.request(
      "clearMcpAuthorization",
      { serverName },
      this.sessionId,
    )) as {
      ok: boolean;
      revoked: boolean;
      kept: number;
      note?: string;
      error?: string;
    };
  }

  async getMcpConfigPaths(): Promise<{
    userPath: string | null;
    projectPath: string | null;
  }> {
    const result = (await this.client.request(
      "getMcpConfigPaths",
      undefined,
      this.sessionId,
    )) as { userPath: string | null; projectPath: string | null };
    return result;
  }

  async removeMcpServer(
    scope: "user" | "project",
    serverName: string,
  ): Promise<boolean> {
    const result = (await this.client.request(
      "removeMcpServer",
      { scope, serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async deleteSkill(name: string): Promise<boolean> {
    const result = (await this.client.request(
      "deleteSkill",
      { name },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async deleteSubagent(name: string): Promise<boolean> {
    const result = (await this.client.request(
      "deleteSubagent",
      { name },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async getHooksByScope(scope: "user" | "project" | "plugin"): Promise<{
    hooks: Partial<Record<string, unknown[]>>;
    configPath: string | null;
  }> {
    const result = (await this.client.request(
      "getHooksByScope",
      { scope },
      this.sessionId,
    )) as {
      hooks: Partial<Record<string, unknown[]>>;
      configPath: string | null;
    };
    return result;
  }

  async deleteHook(scope: "user" | "project", hookName: string): Promise<void> {
    await this.client.request(
      "deleteHook",
      { scope, hookName },
      this.sessionId,
    );
  }

  // ── Commands ──────────────────────────────────────────────────

  /**
   * The slash-command popup's rows. Pass `surface` (which front end is asking)
   * to also get that host's local commands — the machine keeps the one table
   * and filters it per request (spec ui/slash-commands.md 「弹窗里的宿主命令只有
   * 一份表」). Omitting it returns the agent's own commands only.
   */
  async getSlashCommands(surface?: HostSurface): Promise<SlashCommandInfo[]> {
    const result = (await this.client.request(
      "getSlashCommands",
      surface ? { surface } : undefined,
      this.sessionId,
    )) as { commands: SlashCommandInfo[] };
    return result.commands;
  }

  async getSubagentConfigurations(): Promise<SubagentConfiguration[]> {
    const result = (await this.client.request(
      "getSubagentConfigurations",
      undefined,
      this.sessionId,
    )) as { configurations: SubagentConfiguration[] };
    return result.configurations;
  }

  async getSkillMetadata(): Promise<SkillMetadata[]> {
    const result = (await this.client.request(
      "getSkillMetadata",
      undefined,
      this.sessionId,
    )) as { skills: SkillMetadata[] };
    return result.skills;
  }

  /**
   * `/context` 的报告数据（spec `commands/context-command.md`）。宿主的上下文
   * 面板与 CLI 的 `/context` 读同一份，避免两端各算一遍口径不一致。
   */
  async getContextBreakdown(): Promise<ContextBreakdown> {
    return (await this.client.request(
      "getContextBreakdown",
      undefined,
      this.sessionId,
    )) as ContextBreakdown;
  }

  /**
   * 会话用量快照（spec `ecosystem/plugin-mods.md`「会话用量」）：与 mod 的
   * `$.session.usage()` 同一份数据源，只读。
   *
   * 字段原样过线——宿主与 webview 都不改名、不做单位换算（`startedAt` 是毫秒，
   * `context.percent` 已经是百分数）。要换算就该在 SDK 里换算，否则两端会各自
   * 猜一遍口径。
   */
  async getSessionUsage(): Promise<ModSessionUsage> {
    return (await this.client.request(
      "getSessionUsage",
      undefined,
      this.sessionId,
    )) as ModSessionUsage;
  }

  // ── Remote control ────────────────────────────────────────────
  //
  // The outbound relay link that serves a paired phone. It belongs to the
  // process this agent's client speaks to — the `wave --stdio` child — not to
  // the session, so the three calls carry no session semantics: the envelope
  // still needs `this.sessionId` (the server routes every request by it), but
  // the bridge answers from the process-wide controller.
  //
  // All three return the same snapshot, taken *after* the action, so a caller
  // never needs a second round trip. `connect` is asynchronous by nature (the
  // relay has not answered yet when it returns), which is why the snapshot can
  // legitimately come back as `connecting`.

  async remoteControlStatus(): Promise<RemoteControlSnapshot> {
    return (await this.client.request(
      "remoteControlStatus",
      undefined,
      this.sessionId,
    )) as RemoteControlSnapshot;
  }

  /** `name` is an optional label for this machine, shown on the phone. */
  async remoteControlConnect(name?: string): Promise<RemoteControlSnapshot> {
    return (await this.client.request(
      "remoteControlConnect",
      { name },
      this.sessionId,
    )) as RemoteControlSnapshot;
  }

  async remoteControlDisconnect(): Promise<RemoteControlSnapshot> {
    return (await this.client.request(
      "remoteControlDisconnect",
      undefined,
      this.sessionId,
    )) as RemoteControlSnapshot;
  }

  // ── Notification dispatch (called by NotificationRouter) ──────

  handleNotification(method: ServerNotificationMethod, params: unknown): void {
    switch (method) {
      case "userMessageAdded": {
        const p = params as { message: Message };
        if (p.message) this.callbacks.onUserMessageAdded?.(p.message);
        break;
      }
      case "assistantMessageAdded": {
        const p = params as { message: Message };
        if (p.message) this.callbacks.onAssistantMessageAdded?.(p.message);
        break;
      }
      case "assistantMessageDiscarded": {
        const p = params as { messageId: string };
        if (p.messageId) {
          this.callbacks.onAssistantMessageDiscarded?.(p.messageId);
        }
        break;
      }
      case "assistantContentUpdated":
        this.callbacks.onAssistantContentUpdated?.(
          params as {
            messageId: string;
            chunk: string;
            stage: "streaming" | "end";
          },
        );
        break;
      case "assistantReasoningUpdated":
        this.callbacks.onAssistantReasoningUpdated?.(
          params as {
            messageId: string;
            chunk: string;
            stage: "streaming" | "end";
          },
        );
        break;
      case "toolBlockUpdated":
        this.callbacks.onToolBlockUpdated?.(
          params as ToolBlockUpdateCallbackParams,
        );
        break;
      case "noticeAdded": {
        const p = params as {
          level: NoticeLevel;
          content: string;
          scope?: NoticeScope;
        };
        this.callbacks.onNoticeAdded?.({
          level: p.level,
          content: p.content,
          ...(p.scope === undefined ? {} : { scope: p.scope }),
        });
        break;
      }
      case "compactBlockAdded": {
        const p = params as { content: string; message?: Message };
        this.callbacks.onCompactBlockAdded?.(p.content, p.message);
        break;
      }
      case "compactionStateChange": {
        const p = params as { isCompacting: boolean };
        this.isCompacting = p.isCompacting;
        this.callbacks.onCompactionStateChange?.(p.isCompacting);
        break;
      }
      case "compactionContentUpdate": {
        const p = params as { content: string };
        this.callbacks.onCompactionContentUpdate?.(p.content);
        break;
      }
      case "planFileUpdated": {
        const p = params as { content: string };
        this.callbacks.onPlanFileUpdated?.(p.content);
        break;
      }
      case "loadingChange": {
        const p = params as {
          loading: boolean;
          latestTotalTokens: number;
        };
        if (p.latestTotalTokens !== undefined) {
          this.latestTotalTokens = p.latestTotalTokens;
        }
        this.isStreaming = p.loading;
        this.callbacks.onLoadingChange?.(p.loading);
        break;
      }
      case "contextUsage": {
        // 整份转交，不在这一层拆字段：环与卡片要的是同一个对象（percent 与
        // tokens/window 同源），拆开再拼就给了两条链路各自演化回去的机会。
        this.callbacks.onContextUsage?.(params as ContextUsage);
        break;
      }
      case "quotaHeaders": {
        const p = params as { headers?: Record<string, string> };
        if (p.headers) this.callbacks.onQuotaHeaders?.(p.headers);
        break;
      }
      case "modPanelUpdate": {
        this.callbacks.onModPanelUpdate?.(params as ModPanelUpdatePayload);
        break;
      }
      case "modStatusUpdate": {
        this.callbacks.onModStatus?.(params as ModStatusPayload);
        break;
      }
      case "modToast": {
        this.callbacks.onModToast?.(params as ModToastPayload);
        break;
      }
      case "modPromptFill": {
        // The only mod push that expects an answer: the host replies with the
        // `modPromptFillResult` RPC (spec「把草稿填进输入框」).
        this.callbacks.onModPromptFill?.(params as ModPromptFillRequest);
        break;
      }
      case "modPromptSuggest": {
        // Same round trip as `modPromptFill` (spec「输入框里的建议与焦点」): the
        // surface decides whether the ghost text can go up, and answers through
        // the `modPromptSuggestResult` RPC.
        this.callbacks.onModPromptSuggest?.(params as ModPromptSuggestRequest);
        break;
      }
      case "modPromptRead": {
        // The same round trip as `modPromptFill`, opposite direction; the answer
        // is the `modPromptReadResult` RPC (spec「输入框里现在有什么」).
        this.callbacks.onModPromptRead?.(params as ModPromptReadRequest);
        break;
      }
      case "modCopy": {
        this.callbacks.onModCopy?.(params as ModCopyRequest);
        break;
      }
      case "modNotice": {
        this.callbacks.onModNotice?.(params as ModNoticePayload);
        break;
      }
      case "commandRunningChange": {
        const p = params as { running: boolean };
        this.isCommandRunning = p.running;
        this.callbacks.onCommandRunningChange?.(p.running);
        break;
      }
      case "queuedMessagesChange": {
        const p = params as { messages: QueuedMessage[] };
        this.queuedMessages = p.messages;
        this.callbacks.onQueuedMessagesChange?.(p.messages);
        break;
      }
      case "tasksChange": {
        const p = params as { tasks: Task[] };
        this.tasks = p.tasks;
        this.callbacks.onTasksChange?.(p.tasks);
        break;
      }
      case "backgroundTasksChange": {
        const p = params as { tasks: BackgroundTaskSummary[] };
        this.backgroundTasks = p.tasks;
        this.callbacks.onBackgroundTasksChange?.(p.tasks);
        break;
      }
      case "sessionIdChange": {
        const p = params as { sessionId: string };
        this.sessionId = p.sessionId;
        this.callbacks.onSessionIdChange?.(p.sessionId);
        break;
      }
      case "permissionModeChange": {
        const p = params as { mode: PermissionMode };
        this.permissionMode = p.mode;
        this.callbacks.onPermissionModeChange?.(p.mode);
        break;
      }
      case "mcpServersChange": {
        const p = params as { servers: McpServerStatus[] };
        this.callbacks.onMcpServersChange?.(p.servers);
        break;
      }
      case "workdirChange": {
        const p = params as { workdir: string };
        this.currentWorkdir = p.workdir;
        this.callbacks.onWorkdirChange?.(p.workdir);
        break;
      }
      case "workspaceRootChange": {
        const p = params as { workspaceRoot: string };
        this.workspaceRoot = p.workspaceRoot;
        this.callbacks.onWorkspaceRootChange?.(p.workspaceRoot);
        break;
      }
      case "notificationMessageAdded":
        this.callbacks.onNotificationMessageAdded?.(
          params as {
            taskId: string;
            taskType: string;
            status: string;
            summary: string;
            message?: Message;
          },
        );
        break;
      case "permissionRequest": {
        const p = params as {
          requestId: string;
          context: ToolPermissionContext;
        };
        this.callbacks.onPermissionRequest?.(p.requestId, p.context);
        break;
      }
      case "permissionResolved": {
        const p = params as { requestId: string };
        this.callbacks.onPermissionResolved?.(p.requestId);
        break;
      }
      case "btwContent": {
        const p = params as {
          question: string;
          content: string;
          type: "thinking" | "content";
          requestId?: string;
        };
        if (p) this.callbacks.onBtwContent?.(p);
        break;
      }
    }
  }
}
