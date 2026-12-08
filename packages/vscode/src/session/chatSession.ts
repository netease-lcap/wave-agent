import * as vscode from "vscode";
import type {
  Message,
  PermissionDecision,
  ToolPermissionContext,
  PermissionMode,
  Task,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  QueuedMessage,
  McpServerStatus,
  ToolBlockUpdateCallbackParams,
  NoticeLevel,
  BtwAskOptions,
  ModPanelUpdatePayload,
  ModStatusPayload,
  ModToastPayload,
  ModPromptFillRequest,
  ModPromptReadRequest,
  ModPromptSuggestRequest,
  ModCopyRequest,
  ModNoticePayload,
  ModPaneLayout,
  ModSurfaceMetrics,
  ModPanelRenderResult,
  ModBandRenderResult,
  ModPanelEventPayload,
  ModPaneViewPayload,
  ContextUsage,
} from "wave-agent-sdk/host";
import { StdioClient } from "../stdio/stdioClient";
import {
  StdioAgent,
  MESSAGE_PAGE_SIZE,
  type InitializeParams,
  type MessageWindowResult,
  type StdioAgentCallbacks,
  type NotificationRouter,
  type TranscriptOutlineEntry,
} from "wave-agent-sdk/host";

export interface ChatSessionCallbacks {
  onTasksChange: (tasks: Task[]) => void;
  onBackgroundTasksChange?: (tasks: BackgroundTaskSummary[]) => void;
  onWorkflowRunsChange?: (runs: SerializableWorkflowRun[]) => void;
  onSessionIdChange: (sessionId: string) => void;
  onStreamingChange: (isStreaming: boolean) => void;
  onContextUsage?: (usage: ContextUsage) => void;
  onCompactionStateChange?: (isCompacting: boolean) => void;
  onCompactionContentUpdate?: (content: string) => void;
  /** Full plan-file content after the model writes it (spec: 计划文件更新后刷新计划面板). */
  onPlanFileUpdated?: (content: string) => void;
  onQueueChange: (queue: QueuedMessage[]) => void;
  onCommandRunningChange: (running: boolean) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onWorkdirChange: (workdir: string) => void;
  onToolPermissionRequest: (
    context: ToolPermissionContext,
    requestId: string,
  ) => Promise<PermissionDecision | undefined>;
  /**
   * 这条请求已经被**别处**答完了（手机上那一页 / 另一个宿主窗口）：宿主撤掉
   * 还开着的那张卡，不再回包。见 spec ui/confirm-ui.md「同一条审批只有一份，
   * 谁答都算数」。
   */
  onToolPermissionResolved?: (requestId: string) => void;
  onError: (error: unknown) => void;
  onMcpServersChange?: (servers: McpServerStatus[]) => void;
  // Incremental update callbacks for streaming optimization
  onUserMessageAdded?: (message: Message) => void;
  onAssistantMessageAdded?: (message: Message) => void;
  /** Drop an already-rendered message: the streamed attempt it came from died
   * mid-body and was re-issued without streaming. */
  onAssistantMessageDiscarded?: (messageId: string) => void;
  onStreamingContentUpdate?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onStreamingReasoningUpdate?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onToolBlockUpdate?: (params: ToolBlockUpdateCallbackParams) => void;
  onNoticeAdded?: (notice: { level: NoticeLevel; content: string }) => void;
  /** The compact summary block the server appended to its display stream; the
   * host forwards it so the webview appends it — the host itself keeps nothing. */
  onCompactBlockAdded?: (message: Message) => void;
  /** Full-list push — only used by the compact fallback below (an old CLI whose
   * notification carries no `message`, so the list had to be re-pulled). */
  onMessagesReplaced?: (messages: Message[]) => void;
  onBtwContent?: (params: {
    question: string;
    content: string;
    type: "thinking" | "content";
  }) => void;
  /**
   * 插件 mod 的那几条推送（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）：
   * 面板元信息、状态行、短暂提示、`$.ui.notice` 贴在工具行下面的那一行，以及
   * `$.prompt.fill` / `$.prompt.read` / `$.ui.copy` 三条要界面作答的请求。宿主
   * 只转发给 webview，自己不存树 —— 树由 webview 拿到 `stale` 后自己来拉。
   */
  onModPanelUpdate?: (payload: ModPanelUpdatePayload) => void;
  onModStatus?: (payload: ModStatusPayload) => void;
  onModToast?: (payload: ModToastPayload) => void;
  onModPromptFill?: (payload: ModPromptFillRequest) => void;
  onModPromptRead?: (payload: ModPromptReadRequest) => void;
  onModCopy?: (payload: ModCopyRequest) => void;
  /** 工具行下面那一行：只推不拉，webview 按 `toolUseId` 落一份、`text: null` 撤掉。 */
  onModNotice?: (payload: ModNoticePayload) => void;
  /**
   * 某个 mod 想把一条建议摆进这个面板的输入框（spec `ecosystem/plugin-mods.md`
   * 「输入框里的建议与焦点」）。摆不摆得上只有输入框知道，所以界面收到后要用
   * `session.resolveModPromptSuggest` 回执，不回会被按 `{ isShown: false }` 收尾。
   */
  onModPromptSuggest?: (payload: ModPromptSuggestRequest) => void;
}

export class ChatSession {
  public agent: StdioAgent | undefined;
  /**
   * 上下文用量百分比，随 `getMessages` 回包刷新。
   *
   * 这是**状态**不是消息内容（spec ui/message-rendering-system.md「宿主不保留
   * 消息内容，用的时候现取」判据：宿主只记 state，不记消息本身），webview 重建
   * 之后要靠它把用量环补回来。
   */
  public contextUsagePercent: number | undefined;
  public tasks: Task[] = [];
  public backgroundTasks: BackgroundTaskSummary[] = [];
  public workflowRuns: SerializableWorkflowRun[] = [];
  public sessionId: string | undefined;
  public isStreaming: boolean = false;
  public isCommandRunning: boolean = false;
  /** True while a compaction LLM call is in flight; blocks in-place clearChat/restoreSession. */
  public isCompacting: boolean = false;
  public isInitializing: boolean = false;
  public inputContent: string = "";
  public messageQueue: QueuedMessage[] = [];
  /**
   * 会话还没建起来时用户选过的权限档位。
   *
   * `setPermissionMode` 只能打在活的会话上，没有会话时以前是静默丢弃：新对话里
   * 先切「跳过权限确认」、再发第一条消息，会话却按配置默认档建起来（用户上报的
   * 现象）。这里记着，`initialize` 落地后补上。
   */
  private pendingPermissionMode: PermissionMode | undefined;
  public pendingConfirmations: Map<
    string,
    {
      /** `undefined` = 这条请求已经被别处答完了，本端不再回包。 */
      resolve: (decision?: PermissionDecision) => void;
      /** 机器侧的请求 id：`permissionResolved` 按它找到这张卡。 */
      requestId: string;
      toolName: string;
      confirmationType: string;
      toolInput: unknown;
      planContent?: string;
      suggestedPrefix?: string;
      hidePersistentOption?: boolean;
      warning?: string;
      permissionMode?: PermissionMode;
      outsideSafeZoneDirectory?: string;
      /** Write 覆盖已有文件时的原文（确认卡渲染真实差异用）。 */
      oldContent?: string;
    }
  > = new Map();

  // Throttled incremental update fields
  private streamingContentUpdateTimer: NodeJS.Timeout | undefined;
  private pendingStreamingContentUpdate:
    | { messageId: string; chunk: string }
    | undefined;
  private streamingReasoningUpdateTimer: NodeJS.Timeout | undefined;
  private pendingStreamingReasoningUpdate:
    | { messageId: string; chunk: string }
    | undefined;

  constructor(
    public readonly viewType: "sidebar" | "tab" | "window",
    public readonly windowId: string | undefined,
    private callbacks: ChatSessionCallbacks,
  ) {}

  public async initialize(
    restoreSessionId: string | undefined,
    sharedClient: StdioClient,
    router: NotificationRouter,
  ) {
    if (this.isInitializing) {
      return;
    }

    this.isInitializing = true;
    try {
      console.log(
        `正在初始化 ${this.viewType} 视图的智能体...`,
        this.windowId ? `窗口ID: ${this.windowId}` : "",
      );

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workdir = workspaceFolder?.uri.fsPath;

      if (workdir) {
        console.log(`设置智能体工作目录为: ${workdir}`);
      }

      const agentCallbacks: StdioAgentCallbacks = {
        onCompactBlockAdded: (content: string, message?: Message) => {
          // Compaction only folds the API context; the display stream just gained
          // the summary block, so forward it like any other new message — the
          // host keeps nothing (spec ui/message-rendering-system.md「宿主不保留
          // 消息内容」场景 2).
          if (message) {
            this.callbacks.onCompactBlockAdded?.(message);
            return;
          }
          // Older CLI without the field on the wire: the summary is already in
          // the server's display stream, so re-pull the list and push it. The
          // reply is used and dropped — no cache is refreshed, because there is
          // no cache to refresh.
          void this.getMessages().then((messages) => {
            this.callbacks.onMessagesReplaced?.(messages);
          });
        },
        onCompactionStateChange: (isCompacting: boolean) => {
          this.isCompacting = isCompacting;
          this.callbacks.onCompactionStateChange?.(isCompacting);
        },
        onCompactionContentUpdate: (content: string) => {
          this.callbacks.onCompactionContentUpdate?.(content);
        },
        onPlanFileUpdated: (content: string) => {
          this.callbacks.onPlanFileUpdated?.(content);
        },
        onUserMessageAdded: (message: Message) => {
          this.callbacks.onUserMessageAdded?.(message);
        },
        onAssistantMessageAdded: (message: Message) => {
          this.callbacks.onAssistantMessageAdded?.(message);
        },
        onAssistantMessageDiscarded: (messageId: string) => {
          this.callbacks.onAssistantMessageDiscarded?.(messageId);
        },
        onAssistantContentUpdated: (params) => {
          this.throttledStreamingContentUpdate(
            params.messageId,
            params.chunk,
            params.stage,
          );
        },
        onAssistantReasoningUpdated: (params) => {
          this.throttledStreamingReasoningUpdate(
            params.messageId,
            params.chunk,
            params.stage,
          );
        },
        onToolBlockUpdated: (params) => {
          this.callbacks.onToolBlockUpdate?.(params);
        },
        onNoticeAdded: ({ level, content }) => {
          this.callbacks.onNoticeAdded?.({ level, content });
        },
        onTasksChange: (tasks: Task[]) => {
          this.tasks = tasks;
          this.callbacks.onTasksChange(tasks);
        },
        onBackgroundTasksChange: (tasks: BackgroundTaskSummary[]) => {
          this.backgroundTasks = tasks;
          this.callbacks.onBackgroundTasksChange?.(tasks);
          void this.refreshWorkflowRuns();
        },
        onSessionIdChange: (sessionId: string) => {
          this.sessionId = sessionId;
          this.callbacks.onSessionIdChange(sessionId);
        },
        onPermissionModeChange: (mode: PermissionMode) => {
          this.callbacks.onPermissionModeChange(mode);
        },
        onWorkdirChange: (workdir: string) => {
          this.callbacks.onWorkdirChange(workdir);
        },
        onLoadingChange: (loading: boolean) => {
          this.isStreaming = loading;
          this.callbacks.onStreamingChange(loading);
        },
        onContextUsage: (usage: ContextUsage) => {
          // 整份透传：宿主只是转发的管道，拆字段就等于在这里立了第二套形状。
          this.callbacks.onContextUsage?.(usage);
        },
        onCommandRunningChange: (running: boolean) => {
          this.isCommandRunning = running;
          this.callbacks.onCommandRunningChange(running);
        },
        onQueuedMessagesChange: (messages: QueuedMessage[]) => {
          this.messageQueue = messages;
          this.callbacks.onQueueChange(messages);
        },
        onMcpServersChange: (servers: McpServerStatus[]) => {
          this.callbacks.onMcpServersChange?.(servers);
        },
        onNotificationMessageAdded: (params) => {
          if (params.message) {
            this.callbacks.onAssistantMessageAdded?.(params.message);
          }
        },
        onPermissionRequest: (requestId, context) => {
          this.callbacks
            .onToolPermissionRequest(context, requestId)
            .then((decision) => {
              // `undefined` = 别处（手机那页）答完了：那条 `permissionResponse`
              // 已经由答话方发过，这里再发一次只会是一条 requestId 已消失的帧。
              if (decision) {
                this.agent?.sendPermissionResponse(requestId, decision);
              }
            })
            // 弹窗侧失败（例如面板在这一问期间被关掉）必须留下痕迹：不接住就是
            // 一条未处理的 rejection，而这条链背后的模型正停在等待批准上。
            .catch((err) => {
              console.error("处理工具授权请求失败:", err);
            });
        },
        onPermissionResolved: (requestId) => {
          this.callbacks.onToolPermissionResolved?.(requestId);
        },
        onBtwContent: (params) => {
          this.callbacks.onBtwContent?.(params);
        },
        // 插件 mod 的这几条推送（spec「在 IDE 插件里画」）：宿主只转发，不缓存。
        onModPanelUpdate: (payload) => {
          this.callbacks.onModPanelUpdate?.(payload);
        },
        onModStatus: (payload) => {
          this.callbacks.onModStatus?.(payload);
        },
        onModToast: (payload) => {
          this.callbacks.onModToast?.(payload);
        },
        onModPromptFill: (payload) => {
          this.callbacks.onModPromptFill?.(payload);
        },
        onModPromptRead: (payload) => {
          this.callbacks.onModPromptRead?.(payload);
        },
        onModCopy: (payload) => {
          this.callbacks.onModCopy?.(payload);
        },
        onModNotice: (payload) => {
          this.callbacks.onModNotice?.(payload);
        },
        onModPromptSuggest: (payload) => {
          this.callbacks.onModPromptSuggest?.(payload);
        },
      };

      this.agent = new StdioAgent(sharedClient, router, agentCallbacks);

      const initParams: InitializeParams = {
        workdir,
        restoreSessionId,
        // 会话由本窗口的 `wave --stdio` 子进程承载 → 遥测里的 app.entrypoint
        // （docs/specs/enterprise/opentelemetry.md「宿主入口标识」）。
        entrypoint: "vscode",
        // 模型不进覆盖层：由底栏模型选择器经 `getConfiguredModels` / `setModel`
        // RPC 管理。用户偏好（language / autoMemory*）也不经此下发——它们落在
        // 用户级 ~/.wave/settings.json 并由 SDK 实时重载生效（spec agent-config
        // 「设置实时重载」；覆盖层会永久遮蔽 settings.json 的实时值）。
      };

      // 「这条会话是恢复出来的」：恢复的档位来源是它自己的（CLI 选项 > 配置
      // 默认档），会话落地前选的那一档只补给**新**会话。下面「会话文件不见了」
      // 的重试其实是新会话，所以清掉这个标记。
      let restored = Boolean(restoreSessionId);

      try {
        await this.agent.initialize(initParams);
      } catch (createError) {
        // If session not found, retry without restoreSessionId (new session)
        if (
          createError instanceof Error &&
          createError.message.startsWith("Session not found:")
        ) {
          console.log(
            `${this.viewType} 会话文件不存在，以新会话模式重新初始化`,
          );
          restored = false;
          await this.agent.initialize({
            ...initParams,
            restoreSessionId: undefined,
          });
        } else {
          throw createError;
        }
      }

      // 同步 sessionId 从 agent 到 ChatSession
      // 因为 MessageManager 构造函数中设置 sessionId 不会触发 onSessionIdChange 回调
      if (
        this.agent &&
        this.agent.sessionId &&
        this.sessionId !== this.agent.sessionId
      ) {
        this.sessionId = this.agent.sessionId;
        this.callbacks.onSessionIdChange(this.sessionId);
      }

      // 用户在会话落地之前选过的档位补上（见 pendingPermissionMode）：新会话
      // 否则会按配置默认档跑第一条消息。恢复出来的会话有自己的档位来源，不吃
      // 这份选择。
      if (this.pendingPermissionMode) {
        const mode = this.pendingPermissionMode;
        this.pendingPermissionMode = undefined;
        if (!restored && this.agent?.sessionId) {
          await this.agent.setPermissionMode(mode);
        }
      }

      console.log(`${this.viewType} 智能体初始化成功`);
    } catch (error) {
      console.error(`初始化 ${this.viewType} 智能体失败:`, error);
      this.callbacks.onError(error);
    } finally {
      this.isInitializing = false;
    }
  }

  public async sendMessage(
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
    force: boolean = false,
  ) {
    if (!this.agent) {
      throw new Error("智能体未初始化");
    }

    let processedImages: Array<{ path: string; mimeType: string }> | undefined;
    if (images && images.length > 0) {
      processedImages = images.map((image) => ({
        path: image.data,
        mimeType: image.mediaType,
      }));
    }

    // Prompt history and force-abort are handled server-side by agentBridge

    if (text.startsWith("!")) {
      await this.agent.bang(text.slice(1));
    } else {
      await this.agent.sendMessage(text, processedImages, force);
    }
  }

  public async deleteQueuedMessage(index: number) {
    if (!this.agent) return;
    await this.agent.removeQueuedMessage(index);
  }

  public async updateQueuedMessage(
    id: string,
    text: string,
    images?: Array<{ path: string; mimeType: string }>,
  ): Promise<boolean> {
    if (!this.agent) return false;
    return this.agent.updateQueuedMessageById(id, { content: text, images });
  }

  public async deleteQueuedMessageById(id: string): Promise<void> {
    if (!this.agent) return;
    await this.agent.removeQueuedMessageById(id);
  }

  public async abortMessage() {
    if (this.agent) {
      await this.agent.abortMessage();
    }
  }

  /** 原地清空；返回清空后的整份列表（回包），宿主不存它。 */
  public async clearChat(): Promise<Message[]> {
    let messages: Message[] = [];
    if (this.agent) {
      this.inputContent = "";
      await this.agent.clearMessages();
      messages = await this.getMessages();
    }
    await this.clearQueue();
    return messages;
  }

  public async compact(customInstructions?: string) {
    if (this.agent) {
      await this.agent.compact(customInstructions);
    }
  }

  /**
   * Drop whatever is still queued because this conversation is being replaced
   * (clear chat / restore session / config rebuild) — not because the user
   * pressed Stop: a plain interrupt keeps the queue and drains it afterwards
   * (core/agent-lifecycle.md 中断只中止当前轮).
   */
  private async clearQueue() {
    if (this.agent && this.agent.queuedMessages.length > 0) {
      await this.agent.abortMessage({ clearQueue: true, resumeQueue: false });
    } else if (this.messageQueue.length > 0) {
      this.messageQueue = [];
      this.callbacks.onQueueChange(this.messageQueue);
    }
  }

  /**
   * 恢复历史会话。列表不在这里取：调用方随后按首屏那一页现取（`getInitialPage`），
   * 回滚/恢复到一个很长的会话时不必整份构造一遍（spec
   * ui/message-rendering-system.md「宿主不保留消息内容」场景 1）。
   */
  public async restoreSession(sessionId: string): Promise<void> {
    if (this.agent) {
      this.inputContent = "";
      await this.agent.restoreSession(sessionId);
    }
    await this.clearQueue();
  }

  /**
   * 重建 agent（保留会话）——插件启停 / 登录登出后让新配置生效的必需步骤。
   * 模型不从覆盖层下发（由底栏模型选择器经 setModel RPC 管理），用户偏好走
   * settings.json 实时重载，故载荷为空。
   */
  public async updateConfig() {
    if (this.agent) {
      const currentSessionId = this.sessionId;
      console.log(
        `[updateConfig] ${this.viewType} 开始更新配置，sessionId: ${currentSessionId}`,
      );

      // 重置 streaming 状态
      if (this.isStreaming) {
        this.isStreaming = false;
        this.callbacks.onStreamingChange(false);
      }

      // Server-side destroy + recreate with restored session
      await this.agent.updateConfig({});
      console.log(
        `[updateConfig] ${this.viewType} 配置更新完成，sessionId: ${this.sessionId}`,
      );
    } else {
      console.log(
        `[updateConfig] ${this.viewType} agent 为 undefined，跳过更新`,
      );
    }
    await this.clearQueue();
  }

  public async getSlashCommands() {
    if (this.agent) {
      // `vscode`: 让服务端把本入口的宿主本地命令一起下发（spec
      // ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
      return await this.agent.getSlashCommands("vscode");
    }
    return [];
  }

  public async getSubagentConfigurations() {
    if (this.agent) {
      return await this.agent.getSubagentConfigurations();
    }
    return [];
  }

  public async getSkillMetadata() {
    if (this.agent) {
      return await this.agent.getSkillMetadata();
    }
    return [];
  }

  /**
   * 一次性取整份列表（= 最近一次压缩 + 它之后的消息）。
   *
   * 回包就是这次调用的全部产出：宿主把它交给界面后**不写任何字段、不留引用**
   * （spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」
   * 场景 9 —— VS Code 每个聊天面板都不留当前会话的数组，SDK 客户端那次 pull
   * 的数组用完即弃）。
   *
   * 只顺带记下用量百分比：SDK 在无参取数时刷新 `agent.contextUsagePercent`，
   * 那是**状态**（webview 重建后要把用量环补回来），不是消息内容。
   */
  /**
   * 首屏那一页（spec ui/message-rendering-system.md「首屏一页，上翻按需取更早」）：
   * 最近 `MESSAGE_PAGE_SIZE` 条，外加「还有没有更早」。宿主不留这一页。
   */
  public async getInitialPage(): Promise<{
    messages: Message[];
    hasEarlier: boolean;
    /** 转录超过上限、更早那段读不出来（`TRANSCRIPT_BYTES_MAX`）。 */
    truncated: boolean;
  }> {
    const page = (await this.getMessagePage({
      limit: MESSAGE_PAGE_SIZE,
    })) as MessageWindowResult | undefined;
    return {
      messages: page?.messages ?? [],
      hasEarlier: page?.hasMore === true,
      truncated: page?.truncated === true,
    };
  }

  /**
   * 上翻一页更早的：SDK 从转录读（压缩之前的历史也读得到），回包直接转给界面，
   * 宿主一个字段都不存。
   */
  public async getEarlierPage(
    before: string,
    limit?: number,
  ): Promise<{
    messages: Message[];
    hasMore: boolean;
    anchorLost: boolean;
    /** 转录超过上限，读到截断点就到底了（见 `MessageWindowResult.truncated`）。 */
    truncated: boolean;
  }> {
    const page = (await this.getMessagePage({
      before,
      limit: limit ?? MESSAGE_PAGE_SIZE,
    })) as MessageWindowResult | undefined;
    return {
      messages: page?.messages ?? [],
      hasMore: page?.hasMore === true,
      anchorLost: page?.anchorLost === true,
      truncated: page?.truncated === true,
    };
  }

  /**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每条
   * 带文本用户消息的 id 与文本首段。只读快照。
   */
  public async getTranscriptOutline(): Promise<TranscriptOutlineEntry[]> {
    if (!this.agent) return [];
    return this.agent.getTranscriptOutline();
  }

  /**
   * 大纲点了一条还没加载的刻度（场景 17）：从锚点往后取一页，锚点含在这一页里。
   * `hasLater` 随回包一起给——页面据此判断窗口是不是停在了历史里。
   * 不带 `from` = 尾页（「回到最新一页」，场景 18）：页面主动要一次首屏那一页。
   */
  public async getMessagePageFrom(from?: string): Promise<{
    messages: Message[];
    hasMore: boolean;
    hasLater: boolean;
    anchorLost: boolean;
    truncated: boolean;
  }> {
    const page = (await this.getMessagePage({
      ...(from === undefined ? {} : { from }),
      limit: MESSAGE_PAGE_SIZE,
    })) as MessageWindowResult | undefined;
    return {
      messages: page?.messages ?? [],
      hasMore: page?.hasMore === true,
      hasLater: page?.hasLater === true,
      anchorLost: page?.anchorLost === true,
      truncated: page?.truncated === true,
    };
  }

  private async getMessagePage(window: {
    before?: string;
    from?: string;
    limit?: number;
  }): Promise<Message[] | MessageWindowResult> {
    if (!this.agent) return [];
    const page = await this.agent.getMessages(window);
    this.contextUsagePercent = this.agent.contextUsagePercent;
    return page;
  }

  public async getMessages(): Promise<Message[]> {
    if (!this.agent) {
      return [];
    }
    const messages = await this.agent.getMessages();
    this.contextUsagePercent = this.agent.contextUsagePercent;
    return messages;
  }

  private throttledStreamingContentUpdate(
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ) {
    // If stage is 'end', fire immediately to ensure finalization is not delayed
    if (stage === "end") {
      if (this.streamingContentUpdateTimer) {
        clearTimeout(this.streamingContentUpdateTimer);
        this.streamingContentUpdateTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (this.pendingStreamingContentUpdate) {
        this.callbacks.onStreamingContentUpdate?.({
          ...this.pendingStreamingContentUpdate,
          stage: "streaming",
        });
        this.pendingStreamingContentUpdate = undefined;
      }
      this.callbacks.onStreamingContentUpdate?.({ messageId, chunk, stage });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (this.pendingStreamingContentUpdate) {
      this.pendingStreamingContentUpdate.chunk += chunk;
    } else {
      this.pendingStreamingContentUpdate = { messageId, chunk };
    }

    // leading edge: fire the current delta immediately, then reset pending so
    // the trailing edge only carries chunks arriving within this window
    // (otherwise the leading chunk would be appended twice by the reducer).
    if (!this.streamingContentUpdateTimer) {
      this.callbacks.onStreamingContentUpdate?.({
        ...this.pendingStreamingContentUpdate,
        stage,
      });
      this.pendingStreamingContentUpdate = undefined;
      // trailing edge: fire the concatenated delta after 16ms cooldown (~60fps)
      this.streamingContentUpdateTimer = setTimeout(() => {
        if (this.pendingStreamingContentUpdate) {
          this.callbacks.onStreamingContentUpdate?.({
            ...this.pendingStreamingContentUpdate,
            stage: "streaming",
          });
          this.pendingStreamingContentUpdate = undefined;
        }
        this.streamingContentUpdateTimer = undefined;
      }, 16);
    }
  }

  private throttledStreamingReasoningUpdate(
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ) {
    // If stage is 'end', fire immediately to ensure finalization is not delayed
    if (stage === "end") {
      if (this.streamingReasoningUpdateTimer) {
        clearTimeout(this.streamingReasoningUpdateTimer);
        this.streamingReasoningUpdateTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (this.pendingStreamingReasoningUpdate) {
        this.callbacks.onStreamingReasoningUpdate?.({
          ...this.pendingStreamingReasoningUpdate,
          stage: "streaming",
        });
        this.pendingStreamingReasoningUpdate = undefined;
      }
      this.callbacks.onStreamingReasoningUpdate?.({ messageId, chunk, stage });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (this.pendingStreamingReasoningUpdate) {
      this.pendingStreamingReasoningUpdate.chunk += chunk;
    } else {
      this.pendingStreamingReasoningUpdate = { messageId, chunk };
    }

    // leading edge: fire the current delta immediately, then reset pending so
    // the trailing edge only carries chunks arriving within this window
    // (otherwise the leading chunk would be appended twice by the reducer).
    if (!this.streamingReasoningUpdateTimer) {
      this.callbacks.onStreamingReasoningUpdate?.({
        ...this.pendingStreamingReasoningUpdate,
        stage,
      });
      this.pendingStreamingReasoningUpdate = undefined;
      // trailing edge: fire the concatenated delta after 16ms cooldown (~60fps)
      this.streamingReasoningUpdateTimer = setTimeout(() => {
        if (this.pendingStreamingReasoningUpdate) {
          this.callbacks.onStreamingReasoningUpdate?.({
            ...this.pendingStreamingReasoningUpdate,
            stage: "streaming",
          });
          this.pendingStreamingReasoningUpdate = undefined;
        }
        this.streamingReasoningUpdateTimer = undefined;
      }, 16);
    }
  }

  public async setPermissionMode(mode: PermissionMode) {
    // 会话还没就绪（`initialize` 还在等 `wave --stdio` 起来，输入框早已可用）：
    // 先记着这次选择，等会话落地再补上，别静默丢掉。
    if (!this.agent?.sessionId) {
      this.pendingPermissionMode = mode;
      return;
    }
    await this.agent.setPermissionMode(mode);
  }

  /**
   * `/rewind`：截断由 CLI 完成，边界不在宿主手里（宿主没有数组可截断，也不去
   * 定位锚点），完成后无条件重拉整份列表并把它交回调用方推送 —— spec
   * ui/message-rendering-system.md「宿主不保留消息内容」场景 6。
   */
  public async rewindToMessage(messageId: string): Promise<void> {
    if (!this.agent) {
      throw new Error("智能体未初始化");
    }

    const { inputContent } = await this.agent.rewindToMessage(messageId);
    this.inputContent = inputContent;
    // 不在这里重拉：回滚后的列表由调用方按首屏那一页现取（`handleWebviewReady`）。
    // 回滚到一个很早的消息时，整份列表正是首屏不该再构造一遍的那份东西。
  }

  /**
   * Fork 新会话：转录截断与复制全在 SDK 里（`branchSessionTranscript`），
   * 宿主只拿到一个新的 sessionId —— 列表不在这里取，切会话后
   * `onSessionIdChange` 会让 webview 重推首屏（与 `restoreSession` 同一口径）。
   *
   * `upToMessageId` 缺省 = 从末尾整段复制（输入框里的 `/branch`，spec
   * commands/branch-command.md「在界面里也能整段另开一条」）；给了就是操作条上那颗
   * Fork。两条入口在 SDK 里是同一次调用。
   *
   * 草稿不带过去：新会话是新的一段上下文，上一段没发出去的草稿跟它无关
   * （spec ui/message-actions.md 故事 3「Fork 之后输入框里的草稿清空」）。
   */
  public async branchSession(
    upToMessageId?: string,
  ): Promise<{ sessionId: string; title: string }> {
    if (!this.agent) {
      throw new Error("智能体未初始化");
    }

    // 插件端只有一条会话槽位：换会话就是同一个 agent 换绑 sessionId，所以正在
    // 跑一轮时只能先把它中断（spec ui/message-actions.md 故事 3 场景 8）。
    const created = await this.agent.branchSession(upToMessageId, "interrupt");
    if (!created) {
      // `"interrupt"` 档下「正在回复」不再是失败（spec ui/message-actions.md
      // 故事 3 场景 8）：剩下这一种是空对话。
      throw new Error("这条会话还没有可复制的消息");
    }
    this.inputContent = "";
    await this.clearQueue();
    return created;
  }

  public async askBtw(
    question: string,
    options?: BtwAskOptions,
  ): Promise<string> {
    if (!this.agent) {
      throw new Error("智能体未初始化");
    }
    return await this.agent.askBtw(question, options);
  }

  /**
   * 关闭一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景 6）：
   * 引擎侧丢弃该段冻结的父对话前缀，并中止仍在途的那一轮。
   */
  public async closeBtw(segmentId: string): Promise<void> {
    await this.agent?.closeBtw(segmentId);
  }

  /**
   * 用户在输入框里做完一次编辑（spec `ecosystem/plugin-mods.md`「输入框里的建
   * 议与焦点」）。与其余 mod 通道方向相反：宿主先说话，答案是插件改写后的草稿；
   * 没有 mod 接这条钩子时，答案就是「把这次编辑应用上去」——所以界面拿到回包
   * 直接回填即可，不必自己再算一遍。
   *
   * `undefined` = 这条会话还没有 agent（初始化中 / 已销毁），调用方回原样。
   */
  public async dispatchPromptEdit(event: {
    key?: unknown;
    text: string;
    cursor: number;
    start: number;
    end: number;
    inputText: string;
  }): Promise<{ text: string; cursor: number } | undefined> {
    if (!this.agent) return undefined;
    return await this.agent.promptEdit(event);
  }

  /**
   * 回答一次 `$.prompt.suggest`（spec 同节）：建议摆没摆上只有输入框知道。会话
   * 已经不认这个 `requestId`（超时已按 `{ isShown: false }` 收尾）时是空操作。
   */
  public async resolveModPromptSuggest(
    requestId: string,
    isShown: boolean,
  ): Promise<void> {
    await this.agent?.resolveModPromptSuggest(requestId, isShown);
  }

  public async destroy() {
    if (this.streamingContentUpdateTimer) {
      clearTimeout(this.streamingContentUpdateTimer);
      this.streamingContentUpdateTimer = undefined;
    }
    if (this.streamingReasoningUpdateTimer) {
      clearTimeout(this.streamingReasoningUpdateTimer);
      this.streamingReasoningUpdateTimer = undefined;
    }

    if (this.agent) {
      try {
        await this.agent.destroy();
      } catch (error) {
        console.error(`销毁 ${this.viewType} agent 时出错:`, error);
      }
      this.agent = undefined;
    }

    this.contextUsagePercent = undefined;
    this.tasks = [];
    this.inputContent = "";
    this.sessionId = undefined;
    this.pendingConfirmations.clear();
    this.isStreaming = false;
    this.isCommandRunning = false;
    this.isCompacting = false;
    this.pendingStreamingContentUpdate = undefined;
    this.pendingStreamingReasoningUpdate = undefined;
    this.messageQueue = [];
  }

  // MCP server management
  public async getMcpServers(): Promise<McpServerStatus[]> {
    if (!this.agent) {
      return [];
    }
    return await this.agent.getMcpServers();
  }

  public async getBackgroundTaskOutput(taskId: string): Promise<{
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null> {
    if (!this.agent) {
      return null;
    }
    return await this.agent.getBackgroundTaskOutput(taskId);
  }

  public async stopBackgroundTask(taskId: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return await this.agent.stopBackgroundTask(taskId);
  }

  public async backgroundCurrentTask(): Promise<void> {
    if (!this.agent) {
      return;
    }
    await this.agent.backgroundCurrentTask();
  }

  private async refreshWorkflowRuns(): Promise<void> {
    const runs = await this.getWorkflowRuns();
    this.workflowRuns = runs;
    this.callbacks.onWorkflowRunsChange?.(runs);
  }

  public async getWorkflowRuns(): Promise<SerializableWorkflowRun[]> {
    if (!this.agent) {
      return [];
    }
    return await this.agent.getWorkflowRuns();
  }

  public async getWorkflowAgentActivity(
    runId: string,
    agentIndex: number,
  ): Promise<string> {
    if (!this.agent) {
      return "";
    }
    const result = await this.agent.getWorkflowAgentActivity(runId, agentIndex);
    return result.activity;
  }

  // ── 插件 mod 面板（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）──────
  // 与桌面端走同一套 RPC：树由 webview 自己来要（宿主不缓存），交互原样退回
  // CLI 进程里那个 mod。`layout` 只说「这一端把面板摆在哪」，由 webview 量出来
  // 的宽度决定，进 `e.props.placement` / `e.viewport`。

  public async renderModPanel(
    modId: string,
    paneId: string,
    layout: ModPaneLayout = {},
  ): Promise<ModPanelRenderResult | null> {
    if (!this.agent) {
      return null;
    }
    return await this.agent.renderModPanel(modId, paneId, layout);
  }

  public async renderModBand(
    metrics: ModSurfaceMetrics = {},
  ): Promise<ModBandRenderResult[]> {
    if (!this.agent) {
      return [];
    }
    return await this.agent.renderModBand(metrics);
  }

  public async renderModPromptHint(
    props: { isDraft?: boolean; isWorking?: boolean } = {},
    metrics: ModSurfaceMetrics = {},
  ): Promise<string> {
    if (!this.agent) {
      return "";
    }
    return await this.agent.renderModPromptHint(props, metrics);
  }

  /** 当前所有 mod 面板的快照（webview 重建后补画面板用，spec「生命周期」）。 */
  public async getModPanels(): Promise<ModPanelUpdatePayload[]> {
    if (!this.agent) {
      return [];
    }
    return await this.agent.getModPanels();
  }

  public async sendModPanelEvent(payload: ModPanelEventPayload): Promise<void> {
    if (!this.agent) {
      return;
    }
    await this.agent.sendModPanelEvent(payload);
  }

  /**
   * 报「这一端摊开的是哪个 mod 面板、键盘在哪个」（spec「面板的显示与焦点」）：
   * 全量快照原样转交，引擎只存一组、后报的生效。
   */
  public async setModPaneView(view: ModPaneViewPayload): Promise<void> {
    await this.agent?.setModPaneView(view);
  }

  public async resolveModPromptFill(
    requestId: string,
    filled: boolean,
  ): Promise<void> {
    await this.agent?.resolveModPromptFill(requestId, filled);
  }

  public async resolveModPromptRead(
    requestId: string,
    text: string,
    cursor: number,
  ): Promise<void> {
    await this.agent?.resolveModPromptRead(requestId, text, cursor);
  }

  public async resolveModCopy(
    requestId: string,
    isCopied: boolean,
    reason?: string,
  ): Promise<void> {
    await this.agent?.resolveModCopy(requestId, isCopied, reason);
  }

  public async connectMcpServer(serverName: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.connectMcpServer(serverName);
  }

  public async disconnectMcpServer(serverName: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.disconnectMcpServer(serverName);
  }

  public async removeMcpServer(
    scope: "user" | "project",
    serverName: string,
  ): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.removeMcpServer(scope, serverName);
  }

  /** Finish an MCP authorization with a pasted callback URL / code. */
  public async completeMcpAuthorization(
    serverName: string,
    value: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.agent) {
      return { ok: false, error: "智能体未初始化" };
    }
    return this.agent.completeMcpAuthorization(serverName, value);
  }

  /** Re-authenticate an MCP server: drop the refused token, then dial again. */
  public async reauthorizeMcpServer(serverName: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.reauthorizeMcpServer(serverName);
  }

  /** Clear this machine's authentication for one MCP server. */
  public async clearMcpAuthorization(serverName: string): Promise<{
    ok: boolean;
    revoked: boolean;
    kept: number;
    note?: string;
    error?: string;
  }> {
    if (!this.agent) {
      return { ok: false, revoked: false, kept: 0, error: "智能体未初始化" };
    }
    return this.agent.clearMcpAuthorization(serverName);
  }

  public async getUserMcpConfigPath(): Promise<string | null> {
    if (!this.agent) {
      return null;
    }
    const paths = await this.agent.getMcpConfigPaths();
    return paths.userPath;
  }

  public async getProjectMcpConfigPath(): Promise<string | null> {
    if (!this.agent) {
      return null;
    }
    const paths = await this.agent.getMcpConfigPaths();
    return paths.projectPath;
  }

  public async deleteSkill(name: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.deleteSkill(name);
  }

  public async deleteSubagent(name: string): Promise<boolean> {
    if (!this.agent) {
      return false;
    }
    return this.agent.deleteSubagent(name);
  }

  public async getHooksByScope(scope: "user" | "project" | "plugin"): Promise<{
    hooks: Partial<Record<string, unknown[]>>;
    configPath: string | null;
  }> {
    if (!this.agent) {
      return { hooks: {}, configPath: null };
    }
    return this.agent.getHooksByScope(scope);
  }

  public async deleteHook(
    scope: "user" | "project",
    hookName: string,
  ): Promise<void> {
    if (!this.agent) {
      return;
    }
    await this.agent.deleteHook(scope, hookName);
  }
}
