import * as vscode from "vscode";
import type {
  SessionMetadata,
  ToolPermissionContext,
  PermissionDecision,
  CompletionSnippet,
  NextEditExcerpt,
  NextEditHistoryEntry,
  NextEditRegion,
  NextEditSuggestion,
} from "wave-agent-sdk/host";
import {
  EDIT_TOOL_NAME,
  WRITE_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
  isShellToolName,
} from "wave-agent-sdk/host";
import { ChatSession } from "./session/chatSession";
import { ConfigurationService } from "./services/configurationService";
import { FileService } from "./services/fileService";
import { SessionService } from "./services/sessionService";
import { SelectionService } from "./services/selectionService";
import { PluginService } from "./services/pluginService";
import { WebviewManager } from "./session/webviewManager";
import {
  MessageHandler,
  type MessageHandlerContext,
} from "./session/messageHandler";
import { StdioClient } from "./stdio/stdioClient";
import { NotificationRouter } from "wave-agent-sdk/host";
import type { StartupStage } from "wave-agent-sdk/host";
import { startupStageText } from "wave-agent-sdk/host";
import { ensureCliUpToDate, setExtensionPath } from "./stdio/binaryResolver";
import { adoptLoginPathIntoEnv } from "./stdio/loginPath";
import { recordStartupStage } from "./stdio/startupStage";
import { hostLog } from "./hostLog";

export class ChatProvider implements vscode.WebviewViewProvider {
  private static formatConfigError(error: unknown): string {
    const field = (error as Record<string, unknown>).field;
    switch (field) {
      case "model":
        return "请设置主模型（Model）配置";
      case "fastModel":
        return "请设置快速模型（Fast Model）配置";
      default:
        return (error as Error).message || String(error);
    }
  }
  public static readonly viewType = "waveChatView";
  private context: vscode.ExtensionContext;

  private sidebarSession: ChatSession;
  private tabSessions: Map<string, ChatSession> = new Map();
  private windowSessions: Map<string, ChatSession> = new Map();

  private configService: ConfigurationService;
  private fileService!: FileService;
  private sessionService!: SessionService;
  private selectionService: SelectionService;
  private pluginService!: PluginService;
  private webviewManager: WebviewManager;
  private messageHandler!: MessageHandler;
  private sharedClient: StdioClient | undefined;
  private notificationRouter: NotificationRouter | undefined;
  private outputChannel: vscode.OutputChannel;
  private initPromise: Promise<void>;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.configService = new ConfigurationService();
    this.selectionService = new SelectionService(context);
    this.outputChannel = vscode.window.createOutputChannel("CodeWave IDE");

    this.webviewManager = new WebviewManager(context, {
      onMessage: async (message, viewType, windowId) => {
        // Gate on init so services/messageHandler exist before dispatch.
        await this.initPromise.catch(() => {});
        if (!this.messageHandler) {
          console.error(
            "[Wave] Shared client not initialized; dropping message:",
            message,
          );
          return;
        }
        await this.messageHandler.handleMessage(message, viewType, windowId);
      },
      onTabDispose: (tabId) => {
        console.log(
          `标签页面板被关闭 - 销毁 agent 和清理资源，TabID: ${tabId}`,
        );
        const session = this.tabSessions.get(tabId);
        if (session) {
          // 销毁失败也要把登记项摘掉（否则同 Tab 再打开会拿到一个已死的会话），
          // 失败记日志，别让它变成未处理的 rejection。
          session.destroy().then(
            () => {
              this.tabSessions.delete(tabId);
            },
            (err) => {
              console.error("销毁会话失败:", err);
              this.tabSessions.delete(tabId);
            },
          );
        }
      },
      onWindowDispose: (windowId) => {
        console.log(
          `窗口面板被关闭 - 销毁 agent 和清理资源，窗口ID: ${windowId}`,
        );
        const session = this.windowSessions.get(windowId);
        if (session) {
          session.destroy().then(
            () => {
              this.windowSessions.delete(windowId);
            },
            (err) => {
              console.error("销毁会话失败:", err);
              this.windowSessions.delete(windowId);
            },
          );
        }
      },
      onSettingsMessage: async (message) => {
        // A freshly created settings webview reports settingsReady once its page
        // has mounted and can receive messages. VS Code drops a settingsState
        // posted before that (see webviewManager.postSettingsMessage), so re-serve
        // the cached state — otherwise the nav is lost and /mcp、/agents、/skills、
        // /hooks 斜杠命令打开设置页无法选中对应选项卡.
        const command = (message as { command?: string }).command;
        if (command === "settingsReady") {
          this.webviewManager.resendSettingsState();
          return;
        }
        // Settings tab messages hit the shared services only; gate on init so
        // configService/utilityClient exist before dispatch.
        await this.initPromise.catch(() => {});
        if (!this.messageHandler) {
          console.error(
            "[Wave] Shared client not initialized; dropping settings message:",
            message,
          );
          return;
        }
        await this.messageHandler.handleSettingsMessage(message);
      },
    });

    this.sidebarSession = this.createChatSession("sidebar");

    // Spawn the shared stdio client asynchronously (runs the `wave -v`
    // upgrade check before spawning) and build the services/messageHandler
    // that depend on it. All client-touching entry points await initPromise.
    this.initPromise = this.init();

    console.log("创建了 ChatProvider");

    // Register as webview provider for sidebar
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider("waveChat", this),
    );

    // Listen for workspace folder changes
    const workspaceChangeListener =
      vscode.workspace.onDidChangeWorkspaceFolders((event) => {
        console.log("工作区文件夹已更改:", {
          added: event.added.map((f) => f.uri.fsPath),
          removed: event.removed.map((f) => f.uri.fsPath),
        });
      });

    this.context.subscriptions.push(workspaceChangeListener);

    // Listen for selection changes - removed auto-sync
    /*
        this.selectionService.onSelectionChange((selection) => {
            this.webviewManager.postMessage({
                command: 'updateSelection',
                selection
            });
        });
        */
  }

  /**
   * Spawn the shared stdio client. The CLI bundled inside the extension is
   * copied to ~/.wave/cli/vscode by the extension host runtime on first use
   * (no system Node/npm required); re-copying is decided by content bytes,
   * not version. Services/MessageHandler are constructed AFTER the client
   * spawn so they capture the live client — this is what avoids the
   * "StdioClient is disposed" dangling-reference failure that the old
   * post-init reinit path had.
   */
  private async init(): Promise<void> {
    try {
      // The login-shell probe was fired at activation; wait for it here, before
      // any binary resolution and before the very first spawn. StdioClient
      // spawns the CLI with `{ ...process.env }`, and every Bash tool,
      // background task, `!` command, MCP server and hook below that child
      // inherits it (spec `core/bash-tools.md`「登录 shell 环境注入」场景 1/2).
      // Bounded by the SDK module's timeout + retry budget and never rejecting:
      // a failed probe just logs once and the child starts with the inherited
      // environment (场景 3). Normally resolves instantly because activation
      // already started it.
      await adoptLoginPathIntoEnv();

      // Locate the CLI bundled inside the extension (dist/wave-cli).
      setExtensionPath(this.context.extensionPath);
      const binaryPath = await ensureCliUpToDate();

      this.sharedClient = new StdioClient(
        binaryPath,
        ["--stdio"],
        undefined,
        (data) => this.outputChannel.appendLine(`[wave-stdio] ${data}`),
      );
      this.notificationRouter = new NotificationRouter(this.sharedClient);
      this.notificationRouter.attach();
      // Open browser when auth URL is received (global — no sessionId).
      this.notificationRouter.registerGlobal("authUrl", (params) => {
        const p = params as { url: string };
        if (p.url) {
          vscode.env.openExternal(vscode.Uri.parse(p.url));
        }
      });
      // CLI 侧启动阶段（下载工具依赖、启动会话）同样是没有 sessionId 的全局通知
      // （spec ui/stdio-transport.md「首次启动的进度文案」）：转成一行文字推给界面，
      // 并记进宿主缓存——它常常早于 webview 挂载，那时推出去没人收。
      this.notificationRouter.registerGlobal("startupStage", (params) => {
        const stage = (params as { stage?: string })?.stage;
        if (typeof stage !== "string") return;
        recordStartupStage(stage as StartupStage);
        this.webviewManager.postMessage({
          command: "loadingStage",
          text: startupStageText(stage as StartupStage),
        });
      });
      // 进程级一次性提示（spec enterprise/server-managed-config.md「私有化未授权时
      // 给出一次性提示」）：三类共用一条通道——私有化未授权、SSO 会话过期、
      // 配置文件不再可解析。都是进程级、无 sessionId 的通知。
      // 文案由 SDK 给定（授权闸门那句是服务端原文），宿主不自造第二条；SDK 已去重
      // （同一件事在下一个轮询里不会再发），这里只负责展示成编辑器的错误通知。
      this.notificationRouter.registerGlobal("hostNotice", (params) => {
        const message = (params as { message?: string })?.message;
        if (typeof message !== "string" || !message.trim()) return;
        void vscode.window.showErrorMessage(message);
      });

      // 用户偏好（语言/上下文长度/自动记忆）落点为用户级 ~/.wave/settings.json，
      // 经该共享客户端（= 会话所在进程）读写，宿主 globalState 不再是第二真源。
      this.configService.attachClient(this.sharedClient);

      // Build the services + messageHandler against the (possibly
      // upgraded) client so they never hold a stale reference.
      this.fileService = new FileService(this.sharedClient);
      this.sessionService = new SessionService(this.sharedClient);
      this.pluginService = new PluginService(this.sharedClient);
      this.messageHandler = new MessageHandler(
        this.configService,
        this.fileService,
        this.sessionService,
        this.pluginService,
        this.sharedClient,
        this.createMessageHandlerContext(),
      );
    } catch (err) {
      console.error("[Wave] Failed to initialize shared client:", err);
      this.outputChannel.appendLine(
        `[Wave] Failed to initialize shared client: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
      hostLog.error("[Wave] Failed to initialize shared client:", err);
      vscode.window.showErrorMessage(
        err instanceof Error
          ? err.message
          : "无法启动 wave CLI。请检查网络连接后重试。",
      );
    }
  }

  /**
   * Builds the MessageHandler context (see init). Extracted as an instance
   * method so the chat webview → openSettings(nav) forwarding can be covered by
   * a unit test without instantiating a full ChatProvider (whose constructor
   * spawns the CLI).
   */
  private createMessageHandlerContext(): MessageHandlerContext {
    return {
      getChatSession: (viewType, windowId) =>
        this.getChatSession(viewType, windowId),
      postMessage: (message, viewType, windowId) =>
        this.webviewManager.postMessage(message, viewType, windowId),
      initializeAgent: (viewType, windowId, restoreSessionId) =>
        this.initializeAgent(viewType, windowId, restoreSessionId),
      listSessions: (viewType, windowId) =>
        this.listSessions(viewType, windowId),
      updateAllSessionsConfig: async () => {
        // Serial: updateConfig destroys + recreates the agent in the bridge;
        // concurrent calls on the same sessionId would delete each other's
        // entry and leave it permanently missing ("Session not found" on
        // every later request). Await + catch so failures are logged here
        // instead of becoming unhandled rejections.
        const sessions = [
          this.sidebarSession,
          ...this.tabSessions.values(),
          ...this.windowSessions.values(),
        ];
        let failed = false;
        for (const session of sessions) {
          try {
            await session.updateConfig();
          } catch (error) {
            failed = true;
            console.error(`[Wave] ${session.viewType} 更新配置失败:`, error);
          }
        }
        if (failed) {
          vscode.window.showErrorMessage(
            "部分会话配置更新失败，请重载窗口后重试。",
          );
        }
      },
      getVersion: () => this.context.extension.packageJSON?.version || "",
      openPlanPreview: (key, content) => this.openPlanPreview(key, content),
      openSettings: (nav) => this.openSettings(nav),
      postSettingsMessage: (message) =>
        this.webviewManager.postSettingsMessage(message),
      closeSettings: () => this.webviewManager.disposeSettingsPanel(),
    };
  }

  public async addToWave() {
    const selection = this.selectionService.getSelection();
    if (!selection || selection.isEmpty) {
      vscode.window.showInformationMessage("请先在编辑器中选择一段代码");
      return;
    }

    // Ensure chat view is visible
    await this.focusView();

    // Send selection to webview
    this.webviewManager.postMessage({
      command: "addSelectionToInput",
      selection,
    });
  }

  private createChatSession(
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
  ): ChatSession {
    return new ChatSession(viewType, windowId, {
      onTasksChange: (tasks) => {
        this.webviewManager.postMessage(
          { command: "updateTasks", tasks },
          viewType,
          windowId,
        );
      },
      onBackgroundTasksChange: (tasks) => {
        this.webviewManager.postMessage(
          { command: "updateBackgroundTasks", tasks },
          viewType,
          windowId,
        );
      },
      onWorkflowRunsChange: (runs) => {
        this.webviewManager.postMessage(
          { command: "updateWorkflowRuns", runs },
          viewType,
          windowId,
        );
      },
      onSessionIdChange: (sessionId) => {
        this.handleSessionIdChange(sessionId, viewType, windowId).catch((err) =>
          console.error(
            `Error handling session ID change for ${viewType}:`,
            err,
          ),
        );
      },
      onStreamingChange: (isStreaming) => {
        this.webviewManager.postMessage(
          { command: isStreaming ? "startStreaming" : "endStreaming" },
          viewType,
          windowId,
        );
      },
      onContextUsage: (usage) => {
        // 整份转发：环读 percent、上下文卡读 tokens / window，同一个对象出去。
        this.webviewManager.postMessage(
          { command: "contextUsage", ...usage },
          viewType,
          windowId,
        );
      },
      onCompactionStateChange: (isCompacting) => {
        this.webviewManager.postMessage(
          { command: "compactionStateChange", isCompacting },
          viewType,
          windowId,
        );
      },
      onCompactionContentUpdate: (content) => {
        this.webviewManager.postMessage(
          { command: "compactionContentUpdate", content },
          viewType,
          windowId,
        );
      },
      onPlanFileUpdated: (content) => {
        // Plan panel live refresh (spec: 计划文件更新后刷新计划面板): the model
        // wrote the plan file. postPlanContent only reaches an already-open
        // panel, so a closed preview stays closed.
        this.webviewManager.postPlanContent(
          this.planPanelKey(viewType, windowId),
          content,
        );
      },
      onCommandRunningChange: (running) => {
        this.webviewManager.postMessage(
          { command: "updateCommandRunning", running },
          viewType,
          windowId,
        );
      },
      onQueueChange: (queue) => {
        this.webviewManager.postMessage(
          { command: "updateQueue", queue },
          viewType,
          windowId,
        );
      },
      onPermissionModeChange: (mode) => {
        this.webviewManager.postMessage(
          { command: "updatePermissionMode", mode },
          viewType,
          windowId,
        );
      },
      onWorkdirChange: (workdir) => {
        this.webviewManager.postMessage(
          { command: "updateWorkdir", workdir },
          viewType,
          windowId,
        );
      },
      onToolPermissionRequest: (context, requestId) => {
        return this.handleToolPermissionRequest(
          context,
          requestId,
          viewType,
          windowId,
        );
      },
      onToolPermissionResolved: (requestId) => {
        this.handleToolPermissionResolved(requestId, viewType, windowId);
      },
      onError: (error) => {
        const isConfigError =
          error &&
          typeof error === "object" &&
          "name" in error &&
          error.name === "ConfigurationError";
        if (isConfigError) {
          vscode.window.showErrorMessage(ChatProvider.formatConfigError(error));
        } else {
          vscode.window.showErrorMessage(`智能体错误: ` + error);
        }
      },
      onMcpServersChange: (servers) => {
        this.webviewManager.postMessage(
          { command: "mcpServersUpdate", servers },
          viewType,
          windowId,
        );
      },
      // Incremental update callbacks for streaming optimization
      onUserMessageAdded: (message) => {
        this.webviewManager.postMessage(
          { command: "appendMessage", message },
          viewType,
          windowId,
        );
      },
      onAssistantMessageAdded: (message) => {
        this.webviewManager.postMessage(
          { command: "appendMessage", message },
          viewType,
          windowId,
        );
      },
      onAssistantMessageDiscarded: (messageId) => {
        this.webviewManager.postMessage(
          { command: "discardMessage", messageId },
          viewType,
          windowId,
        );
      },
      // The compact summary block arrives as an ordinary message; append it
      // instead of re-pushing the whole list (spec: 压缩走增量通道).
      onCompactBlockAdded: (message) => {
        this.webviewManager.postMessage(
          { command: "appendMessage", message },
          viewType,
          windowId,
        );
      },
      // Compact fallback only (old CLI whose notification carries no message):
      // the session re-pulled the list, so replace the webview's copy.
      onMessagesReplaced: (messages) => {
        this.webviewManager.postMessage(
          { command: "updateMessages", messages },
          viewType,
          windowId,
        );
      },
      onStreamingContentUpdate: (params) => {
        this.webviewManager.postMessage(
          { command: "updateStreamingContent", ...params },
          viewType,
          windowId,
        );
      },
      onStreamingReasoningUpdate: (params) => {
        this.webviewManager.postMessage(
          { command: "updateStreamingReasoning", ...params },
          viewType,
          windowId,
        );
      },
      onToolBlockUpdate: (params) => {
        this.webviewManager.postMessage(
          { command: "updateToolBlock", params },
          viewType,
          windowId,
        );
      },
      onNoticeAdded: ({ level, content }) => {
        this.webviewManager.postMessage(
          { command: "updateNoticeBlock", level, content },
          viewType,
          windowId,
        );
      },
      onBtwContent: (params) => {
        this.webviewManager.postMessage(
          { command: "btwStream", ...params },
          viewType,
          windowId,
        );
      },
      // 插件 mod（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）：消息名与
      // 桌面端共用一套（`desktopMod*`，历史原因），webview 侧按同一条协议消费 ——
      // 那边不区分是哪个宿主推来的，只认「这一帧属于哪条会话」。不带 `paneId`：
      // 插件端的 webview 与这条会话一一对应，`postMessage` 已经按视图投递了。
      onModPanelUpdate: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModPanelUpdate", payload },
          viewType,
          windowId,
        );
      },
      onModStatus: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModStatus", payload },
          viewType,
          windowId,
        );
      },
      onModToast: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModToast", payload },
          viewType,
          windowId,
        );
      },
      onModPromptFill: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModPromptFill", payload },
          viewType,
          windowId,
        );
      },
      onModPromptRead: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModPromptRead", payload },
          viewType,
          windowId,
        );
      },
      onModCopy: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModCopy", payload },
          viewType,
          windowId,
        );
      },
      // `$.ui.notice`（spec「工具行下面的一行」）：消息名与桌面端一致，同一份
      // webview 按这个名字收；插件端没有 pane，也就没有 paneId 可带。
      onModNotice: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModNotice", payload },
          viewType,
          windowId,
        );
      },
      // `$.prompt.suggest`（spec ecosystem/plugin-mods.md「输入框里的建议与焦
      // 点」）：消息名与桌面端一致，同一份 webview 按这个名字收。插件端没有
      // pane，也就没有 paneId 可带。
      onModPromptSuggest: (payload) => {
        this.webviewManager.postMessage(
          { command: "desktopModPromptSuggest", payload },
          viewType,
          windowId,
        );
      },
    });
  }

  // Implement WebviewViewProvider interface for sidebar
  public resolveWebviewView(
    webviewView: vscode.WebviewView,
  ): void | Thenable<void> {
    console.log("解析侧边栏webview视图");
    this.webviewManager.setSidebarView(webviewView);

    // Set sidebar visible context
    vscode.commands.executeCommand(
      "setContext",
      "waveChatSidebarVisible",
      true,
    );
  }

  private async initializeAgent(
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
    restoreSessionId?: string,
  ) {
    const session = this.getChatSession(viewType, windowId);
    if (session.isInitializing) {
      return;
    }

    // Wait for the shared client (and the `wave -v` upgrade check) to finish
    // before touching the client or its dependent services.
    await this.initPromise;

    try {
      await session.initialize(
        restoreSessionId,
        this.sharedClient!,
        this.notificationRouter!,
      );
    } catch (error) {
      console.error(`初始化 ${viewType} 智能体失败:`, error);
      const isConfigError =
        error &&
        typeof error === "object" &&
        "name" in error &&
        error.name === "ConfigurationError";
      if (isConfigError) {
        vscode.window.showErrorMessage(ChatProvider.formatConfigError(error));
      } else {
        vscode.window.showErrorMessage(
          `初始化 ${viewType} AI 智能体失败: ` + error,
        );
      }
    }
  }

  private getChatSession(
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
  ): ChatSession {
    if (viewType === "sidebar") {
      return this.sidebarSession;
    } else if (viewType === "tab" && windowId) {
      if (!this.tabSessions.has(windowId)) {
        this.tabSessions.set(windowId, this.createChatSession("tab", windowId));
      }
      return this.tabSessions.get(windowId)!;
    } else if (viewType === "window" && windowId) {
      if (!this.windowSessions.has(windowId)) {
        this.windowSessions.set(
          windowId,
          this.createChatSession("window", windowId),
        );
      }
      return this.windowSessions.get(windowId)!;
    } else {
      throw new Error(
        `Invalid view type or missing windowId: ${viewType}, ${windowId}`,
      );
    }
  }

  /**
   * Focus the appropriate chat view and send focus message to webview
   */
  public async focusView() {
    console.log("聚焦聊天视图...");

    // Check for active views in order of priority: window > tab > sidebar

    // 1. Check for active window panels first
    const windowPanels = this.webviewManager.getAllWindowPanels();
    if (windowPanels.size > 0) {
      const windowPanel = windowPanels.values().next().value;
      if (windowPanel) {
        console.log("聚焦窗口视图");
        windowPanel.reveal(vscode.ViewColumn.Active);
        windowPanel.webview.postMessage({ command: "focusInput" });
        return;
      }
    }

    // 2. Check for tab panels
    const tabPanels = this.webviewManager.getAllTabPanels();
    if (tabPanels.size > 0) {
      const tabPanel = tabPanels.values().next().value;
      if (tabPanel) {
        console.log("聚焦标签页视图");
        tabPanel.reveal(vscode.ViewColumn.Active);
        tabPanel.webview.postMessage({ command: "focusInput" });
        return;
      }
    }

    // 3. Check for sidebar
    const sidebarView = this.webviewManager.getSidebarView();
    if (sidebarView) {
      console.log("聚焦侧边栏视图");
      await vscode.commands.executeCommand(
        "workbench.view.extension.waveChatView",
      );
      setTimeout(() => {
        sidebarView.webview.postMessage({ command: "focusInput" });
      }, 100);
      return;
    }

    // 4. No views are open, create a new tab view
    console.log("未找到活动视图，创建新的标签页视图");
    await this.createOrShowChatPanel("tab");
  }

  public async createOrShowChatPanel(
    mode: "sidebar" | "tab" | "window" = "tab",
  ) {
    console.log(`调用了 createOrShowChatPanel，模式: ${mode}`);

    if (mode === "sidebar") {
      if (!this.sidebarSession.agent) {
        await this.initializeAgent("sidebar");
      }
      await vscode.commands.executeCommand(
        "workbench.view.extension.waveChatView",
      );
      return;
    }

    if (mode === "window") {
      const windowId = `window_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      this.webviewManager.createWindowPanel(
        ChatProvider.viewType + "_window",
        `CodeWave IDE: 代码智聊`,
        windowId,
      );
      await this.initializeAgent("window", windowId);
      await vscode.commands.executeCommand(
        "workbench.action.moveEditorToNewWindow",
      );
      return;
    }

    // Tab mode: always create a new tab
    const tabId = `tab_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const columnToShowIn = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;
    this.webviewManager.createTabPanel(
      ChatProvider.viewType,
      "CodeWave IDE: 代码智聊",
      tabId,
      columnToShowIn || vscode.ViewColumn.One,
    );
    await this.initializeAgent("tab", tabId);
  }

  private async listSessions(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const sessionsWithContent = await this.sessionService.getSessionsList();
      this.webviewManager.postMessage(
        {
          command: "updateSessions",
          sessions: sessionsWithContent,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 会话列表失败:`, error);

      const isDirectoryNotFound =
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT";

      if (isDirectoryNotFound) {
        this.webviewManager.postMessage(
          {
            command: "updateSessions",
            sessions: [],
          },
          viewType,
          windowId,
        );
      } else {
        vscode.window.showErrorMessage("获取会话列表失败: " + error);
      }
    }
  }

  private async handleToolPermissionRequest(
    context: ToolPermissionContext,
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ): Promise<PermissionDecision | undefined> {
    const session = this.getChatSession(viewType || "tab", windowId);

    return new Promise((resolve) => {
      const confirmationId = `confirmation_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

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

      session.pendingConfirmations.set(confirmationId, {
        resolve,
        requestId,
        toolName: context.toolName,
        confirmationType: confirmationType,
        toolInput: context.toolInput,
        planContent: context.planContent,
        suggestedPrefix: context.suggestedPrefix,
        hidePersistentOption: context.hidePersistentOption,
        warning: context.warning,
        permissionMode: context.permissionMode,
        outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
        oldContent: context.oldContent,
      });

      // ExitPlanMode: the full plan renders in a dedicated plan-preview panel opened beside the
      // chat panel (claudePlanPreview equivalent), so the shared confirmation dialog stays
      // compact and planContent is not forwarded into the chat webview (JB strips it the same
      // way; see docs/specs/core/plan-mode.md).
      if (
        context.toolName === EXIT_PLAN_MODE_TOOL_NAME &&
        context.planContent
      ) {
        this.openPlanPreview(
          this.planPanelKey(viewType, windowId),
          context.planContent,
        );
      }

      this.webviewManager.postMessage(
        {
          command: "showConfirmation",
          confirmationId: confirmationId,
          toolName: context.toolName,
          confirmationType: confirmationType,
          toolInput: context.toolInput,
          planContent:
            context.toolName === EXIT_PLAN_MODE_TOOL_NAME
              ? undefined
              : context.planContent,
          suggestedPrefix: context.suggestedPrefix,
          hidePersistentOption: context.hidePersistentOption,
          warning: context.warning,
          permissionMode: context.permissionMode,
          outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
          oldContent: context.oldContent,
        },
        viewType,
        windowId,
      );
    });
  }

  /**
   * 这条请求已经被**别处**答完了（`permissionResolved`）：撤掉本端的卡。
   *
   * 插件端同样能开远程控制（设置页「远程控制」），所以手机上的审批会落到
   * 同一个 `wave --stdio` 子进程；请求只有一份、卡却每个客户端各挂一份，不在
   * 这里撤，用户回到编辑器就压着几张已经答过的卡。收尾与本端自己答话
   * （`messageHandler` 的 `confirmationResponse`）一致，只差没有答复要发：
   * 删掉待确认记录、撤卡、把那条 promise 用 `undefined` 了结。
   */
  private handleToolPermissionResolved(
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ): void {
    const session = this.getChatSession(viewType || "tab", windowId);
    for (const [confirmationId, pending] of session.pendingConfirmations) {
      if (pending.requestId !== requestId) continue;
      session.pendingConfirmations.delete(confirmationId);
      pending.resolve(undefined);
      this.webviewManager.postMessage(
        { command: "hideConfirmation", confirmationId },
        viewType,
        windowId,
      );
    }
  }

  private async handleSessionIdChange(
    sessionId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.getChatSession(viewType || "tab", windowId);
    if (session.agent) {
      this.webviewManager.postMessage(
        {
          command: "updateCurrentSession",
          session: {
            id: sessionId,
            sessionType: "main",
            workdir: session.agent.currentWorkdir,
            lastActiveAt: new Date(),
            latestTotalTokens: session.agent.latestTotalTokens,
          } as SessionMetadata,
        },
        viewType,
        windowId,
      );
      await this.listSessions(viewType, windowId);
    }
  }

  /** Plan-preview panel key — one panel per chat session (viewType + windowId).
   *  Shared by the ExitPlanMode flow, the /plan command, and the live refresh
   *  (spec: 计划文件更新后刷新计划面板) so all three address the same panel. */
  private planPanelKey(viewType?: string, windowId?: string): string {
    return `plan_${viewType || "tab"}_${windowId || "sidebar"}`;
  }

  /** Opens (or refreshes) the plan-preview panel for a session key with the
   *  given plan markdown — shared by the ExitPlanMode flow and the /plan
   *  command (claudePlanPreview equivalent; see docs/specs/core/plan-mode.md). */
  private openPlanPreview(key: string, content: string) {
    this.webviewManager.getOrCreatePlanPanel(key);
    this.webviewManager.postPlanContent(key, content);
  }

  /**
   * Opens (or focuses) the editor-area settings tab (wave.openSettings command
   * + the chat webview's "openSettings" message; spec 场景 10). The settings
   * panel is independent of any chat session — it serves config/AGENTS.md via
   * the shared configService/utilityClient (messageHandler.handleSettingsMessage).
   * The project workdir is pushed on open so the 记忆 view's project-scope
   * AGENTS.md editor knows which project it targets (settings-preview-entry
   * reads the settingsState message). nav（"subagents" | "skills" | "personalization"）随
   * settingsState 下发，/agents、/skills、/memory 斜杠命令据此选中对应选项卡。
   */
  public async openSettings(nav?: string) {
    const panel = this.webviewManager.getOrCreateSettingsPanel();
    panel.reveal(vscode.ViewColumn.Active);
    // nav 随 settingsState 下发（webviewManager 缓存之）。当面板刚被创建时页面
    // 尚未加载完，本次 post 会被丢弃——settings webview 挂载后报 settingsReady，
    // host 经 resendSettingsState() 重发缓存的 settingsState 确保 nav 不丢。
    this.webviewManager.postSettingsMessage({
      command: "settingsState",
      workdir: this.getSettingsWorkdir(),
      ...(nav ? { nav } : {}),
    });
  }

  /**
   * Runs one inline (ghost-text) completion for the editor.
   *
   * The completion model and the gateway credentials are resolved inside the
   * session that owns them (the CLI), so this only picks a session to ask and
   * forwards the cursor context. Best-effort by design: no session yet, a CLI
   * that failed to start and a model error all collapse into `undefined`, which
   * the editor reads as "no suggestion" — completion must never surface an
   * error into the buffer.
   */
  public async requestInlineCompletion(params: {
    prefix: string;
    suffix: string;
    language: string;
    filePath: string;
    snippets?: CompletionSnippet[];
  }): Promise<string | undefined> {
    await this.initPromise.catch(() => {});
    const client = this.sharedClient;
    const sessionId = this.completionSessionId();
    if (!client || !sessionId) {
      return undefined;
    }

    try {
      const result = (await client.request(
        "getCompletion",
        params,
        sessionId,
      )) as {
        text?: string;
      };
      return result?.text;
    } catch (error) {
      hostLog.error("[Wave] Inline completion request failed:", error);
      return undefined;
    }
  }

  /**
   * Runs one next-edit suggestion for the editor (spec ui/next-edit-suggestion.md).
   *
   * Same session-scoped shape as completion: the model, the switch and the
   * credentials live inside the CLI. `suggestion: null` means "no change
   * suggested" — including when the capability is switched off, in which case
   * the CLI answers without a model call.
   */
  public async requestNextEdit(params: {
    edits: NextEditHistoryEntry[];
    region: NextEditRegion;
    excerpt: NextEditExcerpt;
    language: string;
    filePath: string;
  }): Promise<{ suggestion: NextEditSuggestion | null } | undefined> {
    await this.initPromise.catch(() => {});
    const client = this.sharedClient;
    const sessionId = this.completionSessionId();
    if (!client || !sessionId) {
      return undefined;
    }

    try {
      const result = (await client.request(
        "getNextEdit",
        params,
        sessionId,
      )) as { suggestion?: NextEditSuggestion | null } | undefined;
      return { suggestion: result?.suggestion ?? null };
    } catch (error) {
      hostLog.error("[Wave] Next edit request failed:", error);
      return undefined;
    }
  }

  /**
   * Reports what happened to the last inline suggestion: `displayed` when the
   * editor rendered it, `accepted` when the user took it.
   *
   * Fire-and-forget on purpose: a lost report costs one data point, while
   * awaiting it would put telemetry on the keystroke path. Like the request
   * itself, this is best-effort — no session or a failed call is silent.
   */
  public reportCompletionOutcome(outcome: "displayed" | "accepted"): void {
    const client = this.sharedClient;
    const sessionId = this.completionSessionId();
    if (!client || !sessionId) return;

    void client
      .request("reportCompletionOutcome", { outcome }, sessionId)
      .catch(() => {});
  }

  /**
   * The next-edit twin of `reportCompletionOutcome`. Kept separate all the way
   * down to the metric so a rewrite never lands in completion's acceptance rate
   * (spec ui/next-edit-suggestion.md 故事 7).
   */
  public reportNextEditOutcome(outcome: "displayed" | "accepted"): void {
    const client = this.sharedClient;
    const sessionId = this.completionSessionId();
    if (!client || !sessionId) return;

    void client
      .request("reportNextEditOutcome", { outcome }, sessionId)
      .catch(() => {});
  }

  /**
   * The session whose model configuration answers completion. The sidebar
   * session is the default chat; a tab/window session is used when the sidebar
   * has not created one yet (completion has no session of its own on purpose —
   * a second source of model configuration is exactly what the spec forbids).
   */
  private completionSessionId(): string | undefined {
    if (this.sidebarSession.sessionId) {
      return this.sidebarSession.sessionId;
    }
    for (const session of [
      ...this.tabSessions.values(),
      ...this.windowSessions.values(),
    ]) {
      if (session.sessionId) {
        return session.sessionId;
      }
    }
    return undefined;
  }

  private getSettingsWorkdir(): string | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) {
      return folder.uri.fsPath;
    }
    // No workspace folder (single-file window): fall back to the sidebar
    // session root so project AGENTS.md edits still target a real project.
    return (
      this.sidebarSession.agent?.sessionCwd ||
      this.sidebarSession.agent?.currentWorkdir
    );
  }

  /**
   * Clean up resources when extension deactivates
   */
  public async destroy() {
    console.log("ChatProvider 正在清理资源...");

    try {
      await this.sidebarSession.destroy();
      for (const session of this.tabSessions.values()) {
        await session.destroy();
      }
      this.tabSessions.clear();
      for (const session of this.windowSessions.values()) {
        await session.destroy();
      }
      this.windowSessions.clear();
    } catch (error) {
      console.error("销毁智能体时出错:", error);
    }

    // Wait for init to complete (best-effort) before disposing the shared
    // client so we don't race with init() still assigning sharedClient/router.
    await this.initPromise.catch(() => {});

    this.sharedClient?.dispose();

    this.webviewManager.dispose();

    console.log("ChatProvider 资源清理完成");
  }
}
